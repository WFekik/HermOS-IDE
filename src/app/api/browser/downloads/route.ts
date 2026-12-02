import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import {
  withErrorHandler,
  parseJson,
  ok,
  apiError,
  unauthorized,
} from "@/app/api/_lib/helpers";
import {
  browserDownload,
  copyDownloadToWorkspace,
  getBrowserDownloadDir,
  listBrowserDownloads,
  openBrowserDownload,
  revealBrowserDownload,
} from "@/lib/browser";
import { getActiveWorkspace } from "@/lib/workspace";
import { resolveRequestBrowserKey } from "@/app/api/browser/_lib";
import { z } from "zod";

export const dynamic = "force-dynamic";

const BROWSER_RATE = { capacity: 40, refillPerSec: 8 };

const postSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("download"),
    target: z.string().trim().min(1).max(500),
    fileName: z.string().trim().min(1).max(180).optional(),
  }),
  z.object({
    action: z.literal("copy_to_workspace"),
    fileName: z.string().trim().min(1).max(180),
    destPath: z.string().trim().min(1).max(300).optional(),
  }),
  z.object({
    action: z.literal("open"),
    fileName: z.string().trim().min(1).max(180),
  }),
  z.object({
    action: z.literal("reveal"),
    fileName: z.string().trim().min(1).max(180).optional(),
  }),
  z.object({
    action: z.literal("open_folder"),
    fileName: z.string().trim().min(1).max(180).optional(),
  }),
]);

export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `browser:${user.id}`, BROWSER_RATE);
  if (limited) return limited;

  const sessionKey = resolveRequestBrowserKey(req, user.id);
  const downloadsDir = getBrowserDownloadDir(sessionKey);
  const downloads = await listBrowserDownloads(sessionKey);
  return ok({ downloadsDir, downloads });
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `browser:${user.id}`, BROWSER_RATE);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);
  const parsed = postSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid download payload.", 400, { details: parsed.error.flatten() });
  }

  const sessionKey = resolveRequestBrowserKey(req, user.id, body);
  if (parsed.data.action === "download") {
    const r = await browserDownload(parsed.data.target, parsed.data.fileName, sessionKey);
    if (!r.ok) {
      return apiError(
        r.error || "Download failed.",
        422,
        "snapshot" in r && r.snapshot ? { snapshot: r.snapshot } : undefined,
      );
    }
    return ok({
      ok: true,
      fileName: r.fileName,
      filePath: r.filePath,
      downloadsDir: r.downloadsDir,
      sizeBytes: r.sizeBytes,
    });
  }

  if (parsed.data.action === "open") {
    const opened = await openBrowserDownload(sessionKey, parsed.data.fileName);
    if (!opened.ok) {
      const status = /not found/i.test(opened.error) ? 404 : 400;
      return apiError(opened.error, status);
    }
    return ok({ ok: true, fileName: opened.fileName, filePath: opened.filePath });
  }

  if (parsed.data.action === "reveal" || parsed.data.action === "open_folder") {
    const revealed = await revealBrowserDownload(sessionKey, parsed.data.fileName);
    if (!revealed.ok) {
      const status = /not found/i.test(revealed.error) ? 404 : 400;
      return apiError(revealed.error, status);
    }
    return ok({
      ok: true,
      filePath: revealed.filePath,
      downloadsDir: revealed.downloadsDir,
    });
  }

  const ws = await getActiveWorkspace(user.id);
  if (!ws) {
    return apiError("No active workspace selected.", 400);
  }
  const copied = await copyDownloadToWorkspace(
    sessionKey,
    parsed.data.fileName,
    ws.rootDir,
    parsed.data.destPath,
  );
  if (!copied.ok) return apiError(copied.error, 400);
  return ok({ ok: true, destPath: copied.destPath });
});
