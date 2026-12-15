import { NextRequest } from "next/server";
import path from "path";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { apiError, notFound, enforceLoopbackRequest } from "@/app/api/_lib/helpers";
import {
  statRegularFile,
  buildStatEtag,
  matchesIfNoneMatch,
  parseByteRange,
  fileReadStream,
} from "@/app/api/_lib/http-cache";
import { UPLOADS_ROOT } from "@/lib/paths";
import { isAbsoluteInsideBase } from "@/lib/workspace/paths";

export const dynamic = "force-dynamic";

/**
 * GET /api/attachments/[id]
 *
 * Streams the raw attachment bytes so the frontend can display images, PDFs,
 * and downloadable files inline with HTTP conditional caching and byte ranges.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const blocked = enforceLoopbackRequest(req);
  if (blocked) return blocked;
  let user;
  try {
    user = await requireUser();
  } catch {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
  }

  const limited = await withRateLimit(req, `attachments:${user.id}`, { capacity: 60, refillPerSec: 1 });
  if (limited) return limited;

  const id = (await params).id;

  const attachment = await db.attachment.findUnique({
    where: { id },
    include: { conversation: { select: { userId: true } } },
  });
  if (!attachment || !attachment.conversation || attachment.conversation.userId !== user.id) {
    return notFound();
  }

  const filePath = attachment.path;

  // Defense-in-depth: Ensure filePath is strictly contained in UPLOADS_ROOT
  // before any existence check, so out-of-root paths never leak existence.
  const absPath = path.resolve(/* turbopackIgnore: true */ filePath ?? "");
  const absUploads = path.resolve(/* turbopackIgnore: true */ UPLOADS_ROOT);
  if (!filePath || !isAbsoluteInsideBase(absPath, absUploads)) {
    return apiError("Access denied: Attachment path outside uploads root.", 403);
  }

  const stat = await statRegularFile(filePath);
  if (!stat) {
    return apiError("Attachment file not found on disk.", 404);
  }

  // Executable-in-browser MIME families (html/xml/svg) are served as
  // downloads with a sandbox CSP so their scripts can never run in the app
  // origin; everything else stays inline (images/PDFs display in-chat).
  const riskyInline = /(text\/html|application\/xhtml\+xml|text\/xml|application\/xml|image\/svg\+xml)/i.test(attachment.type || "");
  const disposition = riskyInline
    ? `attachment; filename="${encodeURIComponent(attachment.name)}"`
    : `inline; filename="${encodeURIComponent(attachment.name)}"`;

  const etag = buildStatEtag(`att:${id}`, stat);
  const lastModified = stat.mtime.toUTCString();
  const cacheControl = riskyInline ? "private, max-age=86400" : "private, max-age=31536000, immutable";

  if (matchesIfNoneMatch(req.headers.get("if-none-match"), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Last-Modified": lastModified,
        "Cache-Control": cacheControl,
        ...(riskyInline ? {} : { "Accept-Ranges": "bytes" }),
      },
    });
  }

  const baseHeaders: Record<string, string> = {
    "Content-Type": attachment.type || "application/octet-stream",
    "Content-Disposition": disposition,
    "X-Content-Type-Options": "nosniff",
    ETag: etag,
    "Last-Modified": lastModified,
    "Cache-Control": cacheControl,
    ...(riskyInline
      ? { "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-popups" }
      : { "Accept-Ranges": "bytes" }),
  };

  if (!riskyInline) {
    const range = parseByteRange(req.headers.get("range"), stat.size);
    if (range) {
      if (!range.ok) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${stat.size}` },
        });
      }
      const chunkLen = range.end - range.start + 1;
      return new Response(fileReadStream(filePath, { start: range.start, end: range.end }), {
        status: 206,
        headers: {
          ...baseHeaders,
          "Content-Length": String(chunkLen),
          "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}`,
        },
      });
    }
  }

  const body = stat.size === 0 ? new Uint8Array(0) : fileReadStream(filePath);
  return new Response(body, {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Length": String(stat.size),
    },
  });
}