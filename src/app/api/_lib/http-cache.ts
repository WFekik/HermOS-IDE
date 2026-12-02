import { createHash } from "crypto";
import fs from "fs/promises";
import { createReadStream, type ReadStream, type Stats } from "fs";

export const MEDIA_AND_DOC_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".jfif": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".pdf": "application/pdf",
  ".html": "text/html",
  ".htm": "text/html",
  ".xhtml": "application/xhtml+xml",
  ".xml": "application/xml",
  ".xsl": "application/xml",
  ".xslt": "application/xml",
};

export const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".jfif": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
};

export async function statRegularFile(filePath: string): Promise<Stats | null> {
  try {
    const stat = await fs.stat(/* turbopackIgnore: true */ filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

/** Build a deterministic strong ETag scoped by path/id, file size, mtime, and optional variant. */
export function buildStatEtag(
  scopeKey: string,
  stat: Pick<Stats, "size" | "mtimeMs">,
  variant?: string,
): string {
  const pathDigest = createHash("sha1")
    .update(variant ? `${scopeKey}\0${variant}` : scopeKey)
    .digest("base64url")
    .slice(0, 12);
  return `"${pathDigest}-${stat.size.toString(36)}-${Math.trunc(stat.mtimeMs).toString(36)}"`;
}

/** Match an HTTP `If-None-Match` header against a target ETag (weak comparison per RFC 9110). */
export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//i, "");
  const target = normalize(etag);
  for (const part of trimmed.split(",")) {
    if (normalize(part) === target) return true;
  }
  return false;
}

export type ParsedByteRange =
  | { ok: true; start: number; end: number }
  | { ok: false };

/** Parse a single HTTP `Range: bytes=...` header against `totalSize`. */
export function parseByteRange(
  rangeHeader: string | null,
  totalSize: number,
): ParsedByteRange | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return { ok: false };
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return { ok: false };
  if (totalSize <= 0) return { ok: false };

  let start: number;
  let end: number;
  if (!rawStart) {
    const suffixLen = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return { ok: false };
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(rawStart, 10);
    end = rawEnd ? Number.parseInt(rawEnd, 10) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return { ok: false };
    if (start >= totalSize || start < 0 || end < start) return { ok: false };
    end = Math.min(end, totalSize - 1);
  }
  return { ok: true, start, end };
}

/** Stream a file (or byte slice) as a Web `ReadableStream` without buffering the whole file in heap. */
export function fileReadStream(
  filePath: string,
  opts?: { start?: number; end?: number },
): ReadableStream<Uint8Array> {
  let nodeStream: ReadStream | null = null;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream = createReadStream(/* turbopackIgnore: true */ filePath, opts);
      nodeStream.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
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
      nodeStream?.destroy();
      nodeStream = null;
    },
  });
}
