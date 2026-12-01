import { NextRequest } from "next/server";
import { readFile } from "fs/promises";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { withErrorHandler, apiError, unauthorized } from "@/app/api/_lib/helpers";
import { resolveBrowserDownloadPath } from "@/lib/browser";
import { resolveRequestBrowserKey } from "@/app/api/browser/_lib";

export const dynamic = "force-dynamic";

const BROWSER_RATE = { capacity: 40, refillPerSec: 8 };

export const GET = withErrorHandler(
  async (req: NextRequest, ctx: { params: Promise<{ file: string }> }) => {
    let user;
    try {
      user = await requireUser();
    } catch {
      return unauthorized();
    }
    const limited = await withRateLimit(req, `browser:${user.id}`, BROWSER_RATE);
    if (limited) return limited;

    const { file } = await ctx.params;
    let decoded: string;
    try {
      decoded = decodeURIComponent(file);
    } catch {
      return apiError("Malformed download filename.", 400);
    }

    const sessionKey = resolveRequestBrowserKey(req, user.id);
    const resolved = await resolveBrowserDownloadPath(sessionKey, decoded);
    if (!resolved.ok) {
      return apiError(resolved.error, 404);
    }

    const buf = await readFile(resolved.filePath);
    const safeDispositionName = resolved.fileName.replace(/["\\\r\n]/g, "_");
    return new Response(buf, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${safeDispositionName}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  },
);
