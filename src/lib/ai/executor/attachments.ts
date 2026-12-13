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
          (a as { type: string }).type.startsWith("image/")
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

  let totalBase64Bytes = 0;
  const MAX_TOTAL_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB image budget per request

  for (const row of rows) {
    if (!row.type.startsWith("image/")) continue;
    try {
      if (row.size > MAX_TOTAL_IMAGE_BYTES) continue;
      // Async read — never block the event loop on image I/O.
      const buf = await fsPromises.readFile(row.path);
      if (totalBase64Bytes + buf.length > MAX_TOTAL_IMAGE_BYTES) break;
      totalBase64Bytes += buf.length;
      imageMap.set(row.id, { mediaType: row.type, base64: buf.toString("base64") });
    } catch { /* file not found */ }
  }
  return imageMap;
}

export function formatAttachmentPreview(a: ResolvedAttachment, buf: Buffer | null): string {
  if (!buf) return `[Attachment "${a.name}" — ${formatBytes(a.size)} — could not be read]`;
  const type = a.type.toLowerCase();
  if (type.startsWith("image/")) {
    return `[Image: "${a.name}" (${a.type}, ${formatBytes(a.size)}) — described inline below if the model supports vision, otherwise omitted]`;
  }
  if (type.startsWith("text/") || type.includes("json") || type.includes("xml") || type.includes("yaml") || type.includes("javascript") || type.includes("typescript")) {
    const text = buf.toString("utf-8").slice(0, MAX_ATTACHMENT_PREVIEW_CHARS);
    return `[File: "${a.name}" (${formatBytes(a.size)})\n\`\`\`\n${text}\n\`\`\`${buf.length > MAX_ATTACHMENT_PREVIEW_CHARS ? "\n...[truncated]" : ""}]`;
  }
  return `[Attachment: "${a.name}" (${a.type}, ${formatBytes(a.size)})]`;
}

/** Extract text preview from attachment for non-multimodal model representations. */
export function extractAttachmentPreview(a: ResolvedAttachment): string {
  return formatAttachmentPreview(a, getAttachmentBuffer(a));
}

export async function extractAttachmentPreviewAsync(a: ResolvedAttachment): Promise<string> {
  return formatAttachmentPreview(a, await getAttachmentBufferAsync(a));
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
