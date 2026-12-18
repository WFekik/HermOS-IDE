import path from "path";

/**
 * Per-conversation continuation cursors for read_file.
 *
 * Models routinely issue a follow-up read with only `limit` when they mean
 * "read the next chunk". Without a cursor that call restarts at line 1,
 * wastes the context window on duplicate content, and makes the model give
 * up on ranged reads. Keying by conversation keeps concurrent conversations
 * and parent/child subagents independent.
 */
const cursors = new Map<string, Map<string, number>>();

function cursorKey(rootDir: string, rel: string): string {
  const abs = path.resolve(rootDir, rel);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

export function getReadCursor(conversationId: string, rootDir: string, rel: string): number | undefined {
  return cursors.get(conversationId)?.get(cursorKey(rootDir, rel));
}

export function setReadCursor(conversationId: string, rootDir: string, rel: string, nextOffset: number): void {
  let perConversation = cursors.get(conversationId);
  if (!perConversation) {
    perConversation = new Map();
    cursors.set(conversationId, perConversation);
  }
  perConversation.set(cursorKey(rootDir, rel), nextOffset);
}

export function clearReadCursor(conversationId: string, rootDir: string, rel: string): void {
  const perConversation = cursors.get(conversationId);
  if (!perConversation) return;
  perConversation.delete(cursorKey(rootDir, rel));
  if (perConversation.size === 0) cursors.delete(conversationId);
}

export function clearConversationReadCursors(conversationId: string): void {
  cursors.delete(conversationId);
}
