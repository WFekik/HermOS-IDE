/**
 * User-role turns the executor injects for the model: background-command
 * wakes plus format/empty-response/loop nudges. They are model input, not
 * conversation content, so every transcript renderer must hide them.
 */
const INTERNAL_BG_CMD_PREFIX_RE =
  /^\[System:\s*Background command (?:completed|finished)\]|^\[Background command completed:/i;

const INTERNAL_NUDGE_RES: readonly RegExp[] = [
  /^Note: Your previous response did not use the required tool_call format\./i,
  /^Your previous response was empty\./i,
  /^\[SYSTEM ERROR: Output loop detected\./i,
  /^Please proceed and output your response or execute the necessary tools\.$/i,
];

export function isInternalBackgroundCommandMessage(content: string): boolean {
  return INTERNAL_BG_CMD_PREFIX_RE.test((content ?? "").trimStart());
}

export function isInternalAgentMessage(content: string): boolean {
  const trimmed = (content ?? "").trimStart();
  return (
    isInternalBackgroundCommandMessage(trimmed) ||
    INTERNAL_NUDGE_RES.some((re) => re.test(trimmed))
  );
}
