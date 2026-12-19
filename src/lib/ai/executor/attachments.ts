/**
 * Attachment resolution: DB lookup, byte/preview extraction, and vision image resolution for message history.
 */
import { db } from "@/lib/db";
import { existsSync, readFileSync } from "fs";
import { promises as fsPromises } from "fs";
import type { LoadedMessage } from "../executor";

/** Helper: resolve attachment IDs from the DB and return file info + bytes. */
export interface ResolvedAttachment {
  id: string;
  name: string;
  type: string;
  size: number;
  /** Full file path on disk. */
  path: string;
  /** File bytes (lazily loaded on first access via getBytes()). */
  _buffer?: Buffer;
}

export async function resolveAttachments(
  ids: string[],
  userId: string,
  conversationId: string,
): Promise<ResolvedAttachment[]> {
  if (!ids || ids.length === 0) return [];
  const rows = await db.attachment.findMany({
    where: { id: { in: ids }, conversationId, userId },
  });
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    type: r.type,
    size: r.size,
    path: r.path,
  }));
}

export async function getAttachmentBufferAsync(a: ResolvedAttachment): Promise<Buffer | null> {
  try {
    return await fsPromises.readFile(a.path);
  } catch {
    return null;
  }
}

export function getAttachmentBuffer(a: ResolvedAttachment): Buffer | null {
  try {
    if (existsSync(a.path)) {
      return readFileSync(a.path);
    }
  } catch {
    /* disk read failure — attachment unavailable */
  }
  return null;
}

/** Reasonable limit for inlined preview text extracted from text-like attachments. */
export const MAX_ATTACHMENT_PREVIEW_CHARS = 50000;

/** Maximum cumulative raw image bytes sent inline per model request. */
export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

/** Maximum binary Office/PDF attachment size eligible for automatic text extraction. */
const MAX_DOCUMENT_EXTRACT_BYTES = 25 * 1024 * 1024;

/** Raster image MIME types accepted by standard vision APIs (excludes SVG, BMP, TIFF, ICO, HEIC). */
export const INLINE_VISION_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

function normalizeMimeType(raw: string): string {
  const base = raw.toLowerCase().split(";", 1)[0].trim();
  return base === "image/jpg" ? "image/jpeg" : base;
}

export function isInlineVisionImageType(raw: string): boolean {
  return INLINE_VISION_MIME_TYPES.has(normalizeMimeType(raw));
}

const TEXT_LIKE_SUBSTRINGS = [
  "json",
  "xml",
  "yaml",
  "yml",
  "javascript",
  "typescript",
  "toml",
  "sql",
  "graphql",
  "csv",
  "tsv",
  "markdown",
  "x-sh",
  "shell",
  "x-python",
];

const OFFICE_OR_PDF_EXT_RE = /\.(pdf|docx|xlsx|xlsm|pptx|csv|tsv)$/i;
const OFFICE_OR_PDF_MIME_RE =
  /application\/pdf|wordprocessingml|spreadsheetml|presentationml|ms-excel|ms-powerpoint|msword/i;
const TEXT_FALLBACK_EXT_RE =
  /\.(toml|sql|graphql|gql|md|mdx|txt|log|csv|tsv|env|ini|cfg|conf|sh|bash|zsh|ps1|bat|cmd|py|rb|go|rs|java|kt|c|h|cc|cpp|hpp|cs|php|svg)$/i;

function isTextLikeAttachment(type: string, name: string): boolean {
  const mime = normalizeMimeType(type);
  // Office/PDF containers are binary documents, never text-like previews.
  if (isOfficeOrPdfAttachment(mime, name)) return false;
  if (mime === "image/svg+xml") return true;
  if (mime.startsWith("text/")) return true;
  if (TEXT_LIKE_SUBSTRINGS.some((tok) => mime.includes(tok))) return true;
  if (mime === "application/octet-stream" && TEXT_FALLBACK_EXT_RE.test(name)) {
    return true;
  }
  return false;
}

function isOfficeOrPdfAttachment(type: string, name: string): boolean {
  return OFFICE_OR_PDF_EXT_RE.test(name) || OFFICE_OR_PDF_MIME_RE.test(type);
}

/**
 * Resolve image attachments from LoadedMessage[] into a map of
 * attachment ID → { mediaType, base64 } so message builders can
 * inject actual image content blocks for vision-capable models.
 */
export type ResolvedImageData = Map<string, { mediaType: string; base64: string }>;

export async function resolveHistoryImages(
  history: LoadedMessage[],
  userId: string,
  conversationId: string,
): Promise<ResolvedImageData> {
  const imageMap: ResolvedImageData = new Map();
  const allIds = new Set<string>();

  // Only inspect recent user messages (last 2 user turns) to avoid blowing up TPM limits
  // and re-transmitting megabytes of historical images on every single tool iteration.
  const userMessages = history.filter((m) => m.role === "user" && m.attachments);
  const recentUserMessages = userMessages.slice(-2);

  for (const m of recentUserMessages) {
    try {
      if (typeof m.attachments !== "string" || m.attachments.length === 0) continue;
      const parsed: unknown = JSON.parse(m.attachments);
      if (!Array.isArray(parsed)) continue;
      for (const a of parsed) {
        if (
          a !== null &&
          typeof a === "object" &&
          typeof (a as { id?: unknown }).id === "string" &&
          typeof (a as { type?: unknown }).type === "string" &&
          isInlineVisionImageType((a as { type: string }).type)
        ) {
          allIds.add((a as { id: string }).id);
        }
      }
    } catch { /* ignore malformed JSON */ }
  }
  if (allIds.size === 0) return imageMap;
  // Deterministic newest-first order so the 5 MB budget keeps the most
  // recent images regardless of DB return order.
  const rows = await db.attachment.findMany({
    where: { id: { in: Array.from(allIds) }, conversationId, userId },
    orderBy: { createdAt: "desc" },
  });

  let totalImageBytes = 0;

  for (const row of rows) {
    if (!isInlineVisionImageType(row.type)) continue;
    try {
      if (row.size > MAX_INLINE_IMAGE_BYTES) continue;
      // Async read — never block the event loop on image I/O.
      const buf = await fsPromises.readFile(row.path);
      if (buf.length > MAX_INLINE_IMAGE_BYTES) continue;
      if (totalImageBytes + buf.length > MAX_INLINE_IMAGE_BYTES) break;
      totalImageBytes += buf.length;
      imageMap.set(row.id, { mediaType: normalizeMimeType(row.type), base64: buf.toString("base64") });
    } catch { /* file not found */ }
  }
  return imageMap;
}

export function formatAttachmentPreview(a: ResolvedAttachment, buf: Buffer | null): string {
  if (!buf) return `[Attachment "${a.name}" — ${formatBytes(a.size)} — could not be read]`;
  const type = a.type.toLowerCase();
  if (isTextLikeAttachment(type, a.name)) {
    const sliceBytes = MAX_ATTACHMENT_PREVIEW_CHARS * 4;
    const truncatedByBytes = buf.length > sliceBytes;
    const decoded = buf.subarray(0, sliceBytes).toString("utf-8");
    const text = decoded.slice(0, MAX_ATTACHMENT_PREVIEW_CHARS);
    const isTruncated = truncatedByBytes || decoded.length > MAX_ATTACHMENT_PREVIEW_CHARS;
    return `[File: "${a.name}" (${formatBytes(a.size)})\n\`\`\`\n${text}\n\`\`\`${isTruncated ? "\n...[truncated]" : ""}]`;
  }
  if (type.startsWith("image/")) {
    if (!isInlineVisionImageType(type)) {
      return `[Image: "${a.name}" (${a.type}, ${formatBytes(a.size)}) — format not supported inline by vision APIs; convert to PNG, JPEG, GIF, or WebP to inspect visually]`;
    }
    if (a.size > MAX_INLINE_IMAGE_BYTES || buf.length > MAX_INLINE_IMAGE_BYTES) {
      return `[Image: "${a.name}" (${a.type}, ${formatBytes(a.size)}) — exceeds the ${formatBytes(MAX_INLINE_IMAGE_BYTES)} inline vision limit and was omitted; share a resized copy to inspect visually]`;
    }
    return `[Image: "${a.name}" (${a.type}, ${formatBytes(a.size)}) — described inline below if the model supports vision, otherwise omitted]`;
  }
  if (isOfficeOrPdfAttachment(type, a.name)) {
    return `[Attachment: "${a.name}" (${a.type}, ${formatBytes(a.size)}) — uploaded outside the workspace root, so workspace tools (read_doc/office_inspect) cannot access it directly. Share a copy inside the workspace or paste its text for full inspection.]`;
  }
  return `[Attachment: "${a.name}" (${a.type}, ${formatBytes(a.size)}) — binary attachment uploaded outside the workspace root; preview is unavailable]`;
}

/** Extract text preview from attachment for non-multimodal model representations. */
export function extractAttachmentPreview(a: ResolvedAttachment): string {
  return formatAttachmentPreview(a, getAttachmentBuffer(a));
}

export async function extractAttachmentPreviewAsync(a: ResolvedAttachment): Promise<string> {
  const buf = await getAttachmentBufferAsync(a);
  if (
    buf &&
    !isTextLikeAttachment(a.type.toLowerCase(), a.name) &&
    isOfficeOrPdfAttachment(a.type.toLowerCase(), a.name) &&
    buf.length <= MAX_DOCUMENT_EXTRACT_BYTES
  ) {
    try {
      const { extractOfficeText } = await import("@/lib/office/ooxml-viewer");
      const extracted = await extractOfficeText(a.path);
      if (extracted.type !== "unknown" && extracted.text.trim().length > 0) {
        const isTruncated = extracted.text.length > MAX_ATTACHMENT_PREVIEW_CHARS;
        const text = extracted.text.slice(0, MAX_ATTACHMENT_PREVIEW_CHARS);
        return `[Document: "${a.name}" (${a.type}, ${formatBytes(a.size)})\n\`\`\`\n${text}\n\`\`\`${isTruncated ? "\n...[truncated]" : ""}]`;
      }
    } catch {
      /* fall through to actionable placeholder */
    }
  }
  return formatAttachmentPreview(a, buf);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

// Some models occasionally repeat the same prose line
// ("Now let me enhance …") 4-6 times word-for-word before emitting a
// tool call. This helper collapses runs of identical trimmed lines.
export function collapseDuplicateLines(text: string): string {
  if (!text || text.length < 2) return text;
  let prevTrimmed: string | null = null;
  let start = 0;
  // Single pass: build output, collapsing consecutive duplicate trimmed lines.
  // Avoids allocating the full split array — pushes directly to out[].
  const out: string[] = [];
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === "\n") {
      const line = text.slice(start, i);
      const trimmed = line.trim();
      if (!(trimmed && trimmed === prevTrimmed)) {
        out.push(line);
      }
      prevTrimmed = trimmed || null;
      start = i + 1;
    }
  }
  // If no duplicates were found, out.length will equal the line count.
  // Inlining the common case (no duplicates) here instead of branching:
  return out.join("\n");
}
