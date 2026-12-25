import { NextRequest, NextResponse } from "next/server";
import path from "path";
import fs from "fs/promises";
import crypto from "crypto";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { resolveWorkspace, ensureDefaultWorkspace, safePath } from "@/lib/workspace";
import { apiError, unauthorized, withErrorHandler } from "@/app/api/_lib/helpers";
import { parseByteRange, fileReadStream } from "@/app/api/_lib/http-cache";
import { notifyOfficeFileMutated } from "@/lib/office/xml-utils";

export const dynamic = "force-dynamic";

const MAX_OFFICE_FILE_BYTES = 100 * 1024 * 1024;
const SMALL_FILE_READ_THRESHOLD = 256 * 1024;

const OFFICE_MIME_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
};

function sanitizeContentDispositionFilename(rawName: string): {
  ascii: string;
  encoded: string;
} {
  const base = path.basename(rawName).replace(/[\r\n"]/g, "_") || "document";
  const ascii = base.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(base).replace(/['()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return { ascii, encoded };
}

export const GET = withErrorHandler(async (req: NextRequest): Promise<Response> => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  const limited = await withRateLimit(req, `office-file:${user.id}`, {
    capacity: 40,
    refillPerSec: 40 / 60,
  });
  if (limited) return limited;

  const searchParams = req.nextUrl.searchParams;
  const docPath = searchParams.get("path") || "";
  if (!docPath) {
    return apiError("Missing path parameter.", 400);
  }
  if (docPath.includes("\u0000")) {
    return apiError("Invalid path.", 400);
  }

  const requestedWsId = searchParams.get("workspaceId") || undefined;
  const ws = (await resolveWorkspace(user.id, requestedWsId)) ?? (await ensureDefaultWorkspace(user.id));

  const abs = safePath(user.id, ws.name, docPath, ws.rootDir);
  if (!abs) {
    return apiError("Access denied.", 403);
  }

  const ext = path.extname(abs).toLowerCase();
  const mimeType = OFFICE_MIME_TYPES[ext];
  if (!mimeType) {
    return apiError("Unsupported office file type.", 403);
  }

  const stat = await fs.stat(abs).catch(() => null);
  if (!stat || !stat.isFile()) {
    return apiError("Document not found.", 404);
  }
  if (stat.size > MAX_OFFICE_FILE_BYTES) {
    return apiError("Office file exceeds maximum preview size.", 413);
  }

  const updatedAtMs = Math.round(stat.mtimeMs);
  const etag = `W/"${stat.size.toString(36)}-${updatedAtMs.toString(36)}"`;
  const lastModified = new Date(stat.mtimeMs).toUTCString();
  const rangeHeader = req.headers.get("range");
  const ifNoneMatch = req.headers.get("if-none-match");

  if (!rangeHeader && ifNoneMatch && ifNoneMatch === etag) {
    return new NextResponse(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Last-Modified": lastModified,
        "X-Updated-At": String(updatedAtMs),
        "Cache-Control": "private, max-age=0, must-revalidate",
      },
    });
  }

  const downloadParam = searchParams.get("download");
  const dispositionParam = searchParams.get("disposition");
  const isAttachment =
    downloadParam === "1" ||
    downloadParam === "true" ||
    dispositionParam === "attachment" ||
    ext !== ".pdf";
  const dispMode =
    dispositionParam === "inline" && ext === ".pdf"
      ? "inline"
      : isAttachment
      ? "attachment"
      : "inline";

  const { ascii, encoded } = sanitizeContentDispositionFilename(path.basename(abs));
  const baseHeaders: Record<string, string> = {
    "Content-Type": mimeType,
    "Content-Disposition": `${dispMode}; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    "Accept-Ranges": "bytes",
    ETag: etag,
    "Last-Modified": lastModified,
    "X-Updated-At": String(updatedAtMs),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Content-Security-Policy": "frame-ancestors 'self'",
    "Cache-Control": "private, max-age=0, must-revalidate",
  };

  const parsedRange = parseByteRange(rangeHeader, stat.size);
  if (parsedRange && !parsedRange.ok) {
    return new NextResponse(null, {
      status: 416,
      headers: {
        ...baseHeaders,
        "Content-Range": `bytes */${stat.size}`,
      },
    });
  }

  if (parsedRange) {
    const chunkLen = parsedRange.end - parsedRange.start + 1;
    const headers = new Headers({
      ...baseHeaders,
      "Content-Length": String(chunkLen),
      "Content-Range": `bytes ${parsedRange.start}-${parsedRange.end}/${stat.size}`,
    });
    const stream = fileReadStream(abs, { start: parsedRange.start, end: parsedRange.end });
    return new NextResponse(stream, { status: 206, headers });
  }

  if (stat.size <= SMALL_FILE_READ_THRESHOLD) {
    const bytes = await fs.readFile(abs);
    const headers = new Headers({
      ...baseHeaders,
      "Content-Length": String(bytes.byteLength),
    });
    return new NextResponse(new Uint8Array(bytes), { status: 200, headers });
  }

  const headers = new Headers({
    ...baseHeaders,
    "Content-Length": String(stat.size),
  });
  const stream = fileReadStream(abs);
  return new NextResponse(stream, { status: 200, headers });
});

const WRITABLE_OFFICE_EXTS = new Set([".docx", ".pptx", ".pdf"]);

function hasValidMagicBytes(ext: string, buf: Buffer): boolean {
  if (ext === ".pdf") {
    return buf.length >= 5 && buf.subarray(0, 5).toString("latin1") === "%PDF-";
  }
  if (ext === ".docx" || ext === ".pptx") {
    return (
      buf.length >= 4 &&
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      buf[2] === 0x03 &&
      buf[3] === 0x04
    );
  }
  return false;
}

export const PUT = withErrorHandler(async (req: NextRequest): Promise<Response> => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  const limited = await withRateLimit(req, `office-file-write:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  const searchParams = req.nextUrl.searchParams;
  const docPath = searchParams.get("path") || "";
  if (!docPath || docPath.includes("\u0000")) {
    return apiError("Invalid path.", 400);
  }

  const requestedWsId = searchParams.get("workspaceId") || undefined;
  const ws =
    (await resolveWorkspace(user.id, requestedWsId)) ??
    (await ensureDefaultWorkspace(user.id));

  const abs = safePath(user.id, ws.name, docPath, ws.rootDir);
  if (!abs) {
    return apiError("Access denied.", 403);
  }

  const ext = path.extname(abs).toLowerCase();
  if (!WRITABLE_OFFICE_EXTS.has(ext)) {
    return apiError("Binary saving is only supported for .docx, .pptx, and .pdf files.", 400);
  }

  const stat = await fs.stat(abs).catch(() => null);
  if (!stat || !stat.isFile()) {
    return apiError("Document not found.", 404);
  }

  const expectedHeader = req.headers.get("x-expected-updated-at");
  if (expectedHeader !== null) {
    const trimmedExpected = expectedHeader.trim();
    if (!/^\d+$/.test(trimmedExpected)) {
      return apiError("Invalid x-expected-updated-at header.", 400);
    }
    const expectedMs = Number.parseInt(trimmedExpected, 10);
    const currentMs = Math.round(stat.mtimeMs);
    if (expectedMs > 0 && currentMs !== expectedMs) {
      return apiError(
        "Document was modified on disk (for example by the agent). Reload before saving.",
        409,
      );
    }
  }

  const contentLen = Number.parseInt(req.headers.get("content-length") || "", 10);
  if (Number.isFinite(contentLen) && contentLen > MAX_OFFICE_FILE_BYTES) {
    return apiError("Office file exceeds maximum save size.", 413);
  }

  let buf: Buffer;
  if (req.body) {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_OFFICE_FILE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return apiError("Office file exceeds maximum save size.", 413);
      }
      chunks.push(value);
    }
    buf = Buffer.concat(chunks, total);
  } else {
    buf = Buffer.from(await req.arrayBuffer());
  }
  if (buf.byteLength === 0) {
    return apiError("Empty document payload.", 400);
  }
  if (buf.byteLength > MAX_OFFICE_FILE_BYTES) {
    return apiError("Office file exceeds maximum save size.", 413);
  }
  if (!hasValidMagicBytes(ext, buf)) {
    return apiError(`Invalid ${ext.toUpperCase()} file signature.`, 400);
  }

  const tmpPath = path.join(
    path.dirname(abs),
    `.${path.basename(abs)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  try {
    await fs.writeFile(tmpPath, buf);
    await fs.rename(tmpPath, abs);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }

  notifyOfficeFileMutated(abs);
  const nextStat = await fs.stat(abs).catch(() => stat);
  return NextResponse.json({
    ok: true,
    size: nextStat.size,
    updatedAt: Math.round(nextStat.mtimeMs),
  });
});
