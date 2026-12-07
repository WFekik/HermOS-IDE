/**
 * User-role turns the executor injects to wake the model after a background
 * command finishes. They are model input, not conversation content, so every
 * transcript renderer must hide them.
 */
const INTERNAL_BG_CMD_PREFIX_RE =
  /^\[System:\s*Background command (?:completed|finished)\]|^\[Background command completed:/i;

export function isInternalBackgroundCommandMessage(content: string): boolean {
  return INTERNAL_BG_CMD_PREFIX_RE.test((content ?? "").trimStart());
}
