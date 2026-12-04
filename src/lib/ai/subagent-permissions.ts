import { extractRunCommand } from "@/lib/workspace";
import type { PermissionAction } from "@/lib/permissions";

const MAX_SESSION_BROWSER_GRANTS = 500;
const g = globalThis as typeof globalThis & {
  __subagentBrowserUseGrants?: Set<string>;
};
if (!g.__subagentBrowserUseGrants) g.__subagentBrowserUseGrants = new Set<string>();
const browserUseSessionGrants = g.__subagentBrowserUseGrants;

/** Formats a human-readable target summary for a pending permission prompt. */
export function buildPermissionTarget(
  toolName: string,
  action: PermissionAction | null,
  args: Record<string, unknown>,
): string {
  const getStr = (key: string): string => {
    const v = args[key];
    return typeof v === "string" ? v : "";
  };
  switch (toolName) {
    case "run_command": {
      const cmd = extractRunCommand(args);
      if (action === "command.outside_workspace") return `run OUTSIDE WORKSPACE \`${cmd}\``;
      return `run \`${cmd}\``;
    }
    case "edit_file":
      return `edit \`${getStr("path")}\``;
    case "write_file":
      return `write \`${getStr("path")}\``;
    case "read_file":
      return `read \`${getStr("path")}\``;
    case "list_directory":
      return `list \`${getStr("path")}\``;
    case "browser_open":
      return `open \`${getStr("url")}\``;
    case "browser_click":
      return `click \`${getStr("ref") || getStr("selector")}\``;
    case "browser_hover":
      return `hover \`${getStr("ref") || getStr("selector")}\``;
    case "browser_type":
      return `type into \`${getStr("ref") || getStr("selector")}\``;
    case "browser_select":
      return `select in \`${getStr("ref") || getStr("selector")}\``;
    case "browser_press":
      return `press \`${getStr("key")}\``;
    case "browser_scroll":
      return getStr("toElement") ? `scroll to \`${getStr("toElement")}\`` : `scroll ${getStr("direction") || "down"}`;
    case "browser_download":
      return `download via \`${getStr("ref") || getStr("selector")}\``;
    case "browser_screenshot":
    case "browser_extract":
    case "browser_go_back":
    case "browser_go_forward":
    case "browser_reload":
    case "browser_wait":
    case "browser_console":
    case "browser_errors":
    case "browser_close":
    case "browser_tabs":
      return `use browser (${toolName.replace("browser_", "")})`;
    case "web_search":
      return `search \`${getStr("query")}\``;
    case "http_fetch":
      return `fetch \`${getStr("url")}\``;
    case "mcp_call":
      return `mcp call \`${getStr("server")}/${getStr("tool")}\``;
    default:
      return action ?? toolName;
  }
}

export function browserConversationScopeKey(userId: string, conversationId: string): string {
  return `conv:${userId || "default"}:${conversationId}`;
}

export function browserSubagentScopeKey(userId: string, sessionId: string): string {
  return `sa:${userId || "default"}:${sessionId}`;
}

/** Records a session-level `browser.use` approval so subsequent browser calls do not re-prompt. */
export function grantBrowserUseSession(scopeKey: string): void {
  if (!scopeKey) return;
  if (!browserUseSessionGrants.has(scopeKey) && browserUseSessionGrants.size >= MAX_SESSION_BROWSER_GRANTS) {
    const oldest = browserUseSessionGrants.values().next().value;
    if (oldest !== undefined) browserUseSessionGrants.delete(oldest);
  }
  browserUseSessionGrants.add(scopeKey);
}

/** Returns true if `browser.use` was approved for any of the given scope keys in this session. */
export function hasBrowserUseSession(...scopeKeys: Array<string | undefined>): boolean {
  for (const key of scopeKeys) {
    if (key && browserUseSessionGrants.has(key)) return true;
  }
  return false;
}

/** Clears session-level `browser.use` grants matching a conversation or subagent id. */
export function clearBrowserUseSessionForConversation(conversationId: string): void {
  if (!conversationId) return;
  const suffix = `:${conversationId}`;
  for (const key of browserUseSessionGrants) {
    if (key.endsWith(suffix)) browserUseSessionGrants.delete(key);
  }
}

/** Clears all session-level `browser.use` grants for a user (e.g. when permission rules are updated). */
export function clearBrowserUseSessionForUser(userId: string): void {
  const uid = userId || "default";
  const convPrefix = `conv:${uid}:`;
  const saPrefix = `sa:${uid}:`;
  for (const key of browserUseSessionGrants) {
    if (key.startsWith(convPrefix) || key.startsWith(saPrefix)) {
      browserUseSessionGrants.delete(key);
    }
  }
}

/** Clears a specific session-level `browser.use` grant. */
export function clearBrowserUseSession(scopeKey: string): void {
  if (scopeKey) browserUseSessionGrants.delete(scopeKey);
}

export function __clearBrowserUseSessionsForTests(): void {
  browserUseSessionGrants.clear();
}
