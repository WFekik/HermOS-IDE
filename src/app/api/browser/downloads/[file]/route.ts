import { NextRequest } from "next/server";
import { stat } from "fs/promises";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { withErrorHandler, apiError, unauthorized } from "@/app/api/_lib/helpers";
import { fileReadStream } from "@/app/api/_lib/http-cache";
import { resolveBrowserDownloadPath } from "@/lib/browser";
import { resolveRequestBrowserKey, BROWSER_RATE } from "@/app/api/browser/_lib";

export const dynamic = "force-dynamic";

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

    const info = await stat(resolved.filePath);
    const safeDispositionName = resolved.fileName.replace(/["\\\r\n]/g, "_");
    return new Response(fileReadStream(resolved.filePath), {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${safeDispositionName}"`,
        "Content-Length": String(info.size),
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  },
);
