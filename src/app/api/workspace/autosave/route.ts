import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import {
  getActiveWorkspace,
  ensureDefaultWorkspace,
  writeFileWs,
  FileConflictError,
  MAX_FILE_BYTES,
} from "@/lib/workspace";
import { z } from "zod";
import {
  withErrorHandler,
  parseJson,
  apiError,
  unauthorized,
  ok,
} from "@/app/api/_lib/helpers";
import { byteCappedContent, noNulBytes } from "@/lib/validation";

/**
 * POST /api/workspace/autosave  body { path, content, expectedHash?, expectedMtimeMs? }
 *
 * Lightweight autosave — writes the file quickly with optional optimistic
 * concurrency check (`409` on disk conflict), no audit log or checkpoint flood.
 */
export const dynamic = "force-dynamic";

const autosaveSchema = z
  .object({
    path: z.string().trim().min(1).max(300).refine(noNulBytes, { message: "Invalid path." }),
    content: byteCappedContent(MAX_FILE_BYTES),
    expectedHash: z.string().trim().min(1).max(128).optional(),
    expectedMtimeMs: z.number().finite().nonnegative().optional(),
  })
  .refine((d) => noNulBytes(d.content), {
    message: "Content cannot contain NUL bytes",
    path: ["content"],
  });

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  const limited = await withRateLimit(req, `ws-autosave:${user.id}`, {
    capacity: 120,
    refillPerSec: 120 / 60,
  });
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (body === null) {
    return apiError("Invalid JSON body.", 400);
  }
  const parsed = autosaveSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, {
      details: parsed.error.flatten(),
    });
  }

  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);

  try {
    const r = await writeFileWs(
      user.id,
      ws.name,
      parsed.data.path,
      parsed.data.content,
      ws.rootDir,
      {
        expectedHash: parsed.data.expectedHash,
        expectedMtimeMs: parsed.data.expectedMtimeMs,
      },
    );
    return ok({
      ok: true,
      path: r.path,
      bytes: r.bytes,
      hash: r.hash,
      mtimeMs: r.mtimeMs,
    });
  } catch (e) {
    if (e instanceof FileConflictError) {
      return apiError(e.message, 409, {
        code: "FILE_CONFLICT",
        path: e.path,
        diskHash: e.diskHash,
        diskMtimeMs: e.diskMtimeMs,
        diskContent: e.diskContent,
      });
    }
    const msg = e instanceof Error ? e.message : "autosave failed";
    if (
      msg === "Invalid path." ||
      msg.startsWith("Content too large") ||
      msg.startsWith("Refusing to save")
    ) {
      return apiError(msg, 400);
    }
    return apiError(msg, 500);
  }
});
