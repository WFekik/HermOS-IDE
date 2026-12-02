import { NextRequest, NextResponse } from "next/server";
import path from "path";
import fs from "fs/promises";
import { createReadStream } from "fs";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { resolveWorkspace, ensureDefaultWorkspace, safePath } from "@/lib/workspace";
import { apiError, unauthorized, withErrorHandler } from "@/app/api/_lib/helpers";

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

function parseByteRange(
  rangeHeader: string | null,
  totalSize: number,
): { start: number; end: number } | "invalid" | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return "invalid";
  if (totalSize === 0) return "invalid";

  if (!rawStart) {
    const suffixLen = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return "invalid";
    const start = Math.max(0, totalSize - suffixLen);
    return { start, end: totalSize - 1 };
  }

  const start = Number.parseInt(rawStart, 10);
  const end = rawEnd ? Math.min(totalSize - 1, Number.parseInt(rawEnd, 10)) : totalSize - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= totalSize) {
    return "invalid";
  }
  return { start, end };
}

function streamFileRange(absPath: string, start: number, end: number): ReadableStream<Uint8Array> {
  const nodeStream = createReadStream(absPath, { start, end, autoClose: true });
  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on("data", (chunk: Buffer | string) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : new Uint8Array(chunk);
        controller.enqueue(bytes);
      });
      nodeStream.on("end", () => {
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      });
      nodeStream.on("error", (err) => {
        try {
          controller.error(err);
        } catch {
          /* already errored */
        }
      });
    },
    cancel() {
      nodeStream.destroy();
    },
  });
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

  const etag = `W/"${stat.size.toString(36)}-${Math.round(stat.mtimeMs).toString(36)}"`;
  const lastModified = new Date(stat.mtimeMs).toUTCString();
  const rangeHeader = req.headers.get("range");
  const ifNoneMatch = req.headers.get("if-none-match");

  if (!rangeHeader && ifNoneMatch && ifNoneMatch === etag) {
    return new NextResponse(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Last-Modified": lastModified,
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
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Content-Security-Policy": "frame-ancestors 'self'",
    "Cache-Control": "private, max-age=0, must-revalidate",
  };

  const parsedRange = parseByteRange(rangeHeader, stat.size);
  if (parsedRange === "invalid") {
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
    const stream = streamFileRange(abs, parsedRange.start, parsedRange.end);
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
  const stream = streamFileRange(abs, 0, Math.max(0, stat.size - 1));
  return new NextResponse(stream, { status: 200, headers });
});
