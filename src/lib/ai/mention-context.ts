/**
 * Delimiter around the @mention context the executor prepends to a user turn.
 * The block is model input (file contents, skill instructions, MCP tool
 * schemas); the transcript strips it so chat shows only what the user wrote.
 */
export const MENTION_CONTEXT_OPEN = "<mention_context>";
export const MENTION_CONTEXT_CLOSE = "</mention_context>";

export function wrapMentionContext(contextBlock: string, message: string): string {
  return `${MENTION_CONTEXT_OPEN}\n${contextBlock}\n${MENTION_CONTEXT_CLOSE}\n\n${message}`;
}

// Anchored and greedy: the context block is always prepended, and matching to
// the LAST closing tag keeps file contents that contain the literal tag text.
const MENTION_CONTEXT_RE = /^\s*<mention_context>[\s\S]*<\/mention_context>\s*/;

export function stripMentionContext(content: string): string {
  return content.replace(MENTION_CONTEXT_RE, "");
}
