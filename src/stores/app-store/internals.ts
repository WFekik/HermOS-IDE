/**
 * Store internals: cross-tab sync, localStorage persistence, undo
 * tombstones, dock-scope persistence, pending conversations, UI message/
 * tool-call/permission/question types, background-command reconciliation,
 * streamed-segment mutation helpers, preference loaders, and the
 * per-conversation mutation/snapshot registries consumed by the store.
 * Everything here is exported for app-store.ts (and re-exported publicly).
 */
import { toast } from "sonner";
import { apiGet } from "@/lib/api-client";
import type {
  AgentMode,
  AgentPresetDTO,
  AttachmentDTO,
  BackgroundCommandStatusItem,
  ConversationDTO,
  MessageDTO,
  ProviderId,
  ToolCall,
} from "@/lib/types";
import { PERMISSION_APPROVAL_TTL_MS } from "@/lib/permissions-core";
import { isTauri, getWorkspaceRoot } from "@/lib/tauri";
import {
  type DockTab,
  LAUNCHER_TAB_ID,
  baseFileName,
  browserDockTabId,
  createBrowserDockTab,
  createDockTabForPanel,
  createFileDockTab,
  createMediaDockTab,
  createSubagentDockTab,
  isMediaFilePath,
  mergeScopedDockTabs,
  panelDockTabId,
  removeDockTab,
  tabToRightPanelTab,
  upsertDockTab,
} from "@/lib/dock-tabs";
import { parsePartialJson } from "@/lib/utils";
import { DEFAULT_CONTEXT_CONFIG, type ContextConfig } from "@/lib/ai/context-budget";
import { DEFAULT_SECURITY_SETTINGS, type SecuritySettings } from "@/lib/security-types";
import {
  type ConversationWidth,
  type ThemeColorConfig,
  DEFAULT_LIGHT_THEME,
  DEFAULT_DARK_THEME,
} from "@/lib/color-theme";
import {
  type SupportedLanguage,
  DEFAULT_LANGUAGE,
  LANGUAGES,
  applyLanguageDocumentDir,
  t,
  tOr,
} from "@/lib/i18n";
import {
  contextConfigSchema,
  isValidFontSize,
  sanitizeContextPatch,
  isValidThemePatch,
  isValidRedactionRegex,
  safeSetItem,
} from "@/lib/settings-manifest";
import { DEFAULT_FONT_SIZE, FONT_SIZE_MIN, FONT_SIZE_MAX, FONT_SIZE_KEY } from "@/lib/font";
import type { AppState } from "../app-store";

export const SECURITY_SETTINGS_KEY = "hermos_security_settings_v1";

export let tabSyncChannel: BroadcastChannel | null = null;
export function getTabSyncChannel(): BroadcastChannel | null {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null;
  if (!tabSyncChannel) {
    try {
      tabSyncChannel = new BroadcastChannel("hermos_tab_sync");
    } catch {
      tabSyncChannel = null;
    }
  }
  return tabSyncChannel;
}

export function broadcastTabSync(
  type:
    | "refresh_conversations"
    | "refresh_plugins"
    | "refresh_skills"
    | "refresh_mcp"
    | "refresh_workspaces"
    | "refresh_integrations",
): void {
  try {
    getTabSyncChannel()?.postMessage({ type });
  } catch {}
}

export function loadSecuritySettings(): SecuritySettings {
  if (typeof window === "undefined") return { ...DEFAULT_SECURITY_SETTINGS };
  try {
    const raw = window.localStorage.getItem(SECURITY_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SECURITY_SETTINGS };
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_SECURITY_SETTINGS };
    }
    const record = parsed as Record<string, unknown>;
    // Allowlist merge — never spread untrusted storage keys over defaults.
    return {
      autoScrubSecrets:
        typeof record.autoScrubSecrets === "boolean"
          ? record.autoScrubSecrets
          : DEFAULT_SECURITY_SETTINGS.autoScrubSecrets,
      customRedactionRegex:
        typeof record.customRedactionRegex === "string"
          ? record.customRedactionRegex
          : DEFAULT_SECURITY_SETTINGS.customRedactionRegex,
    };
  } catch {
    return { ...DEFAULT_SECURITY_SETTINGS };
  }
}

/* ---------------------------------------------------------------------------
 * Lazy conversations
 *
 * Conversations are created client-side as "pending" placeholders and only
 * persisted (POST /api/conversations) when the first message is sent — so
 * switching projects or clicking "New conversation" never produces empty DB
 * rows, and an unsent draft survives navigating away and back.
 * ------------------------------------------------------------------------- */

/** Client-side placeholder id prefix for conversations that are not yet persisted. */
export const PENDING_CONVERSATION_PREFIX = "pending-";

/* ---------------------------------------------------------------------------
 * Undo tombstones
 *
 * Stale in-flight fetches (refreshMessages started before an undo finished,
 * late subagent_report events) can resurrect just-deleted messages: the
 * server rows they carry still contain the undone ids, and the merge logic
 * re-appends them. Tombstones remember undone ids per conversation for a
 * short window so every ingestion path can drop them deterministically.
 * ------------------------------------------------------------------------- */

export const UNDO_TOMBSTONE_TTL_MS = 120_000;
export const undoTombstones = new Map<string, { ids: Set<string>; at: number }>();

/** Record message ids removed by an undo so late arrivals can't resurrect them. */
export function addUndoTombstones(conversationId: string, ids: string[]): void {
  if (!conversationId || ids.length === 0) return;
  const prev = undoTombstones.get(conversationId);
  const merged = new Set(prev?.ids ?? []);
  for (const id of ids) merged.add(id);
  undoTombstones.set(conversationId, { ids: merged, at: Date.now() });
}

/** True when a message id was removed by a recent undo in this conversation. */
export function isUndoneMessage(conversationId: string, id: string): boolean {
  const entry = undoTombstones.get(conversationId);
  if (!entry) return false;
  if (Date.now() - entry.at > UNDO_TOMBSTONE_TTL_MS) {
    undoTombstones.delete(conversationId);
    return false;
  }
  return entry.ids.has(id);
}

/** Draft storage key used while no conversation is active at all (fresh boot). */
export const FRESH_DRAFT_KEY = "__fresh__";
export const GLOBAL_DOCK_CONV_KEY = "__global__";
export const OFFICE_FILE_EXT_RE = /\.(pptx|docx|xlsx|xlsm|csv|tsv|pdf)$/i;

export function convDockScopeKey(conversationId?: string | null): string {
  return conversationId && conversationId.trim() ? conversationId : GLOBAL_DOCK_CONV_KEY;
}

export interface DockScopeSnapshot {
  openDockTabs: DockTab[];
  activeDockTabId: string | null;
  selectedProjectId: string | null;
  activeConversationId: string | null;
  dockProjectTabsByProject: Record<string, DockTab[]>;
  dockActiveProjectTabByProject: Record<string, string | null>;
  dockConvTabsByConversation: Record<string, DockTab[]>;
  dockActiveConvTabByConversation: Record<string, string | null>;
}

export function persistDockToScopeMaps(
  s: DockScopeSnapshot,
  tabsOverride?: DockTab[],
  activeIdOverride?: string | null,
) {
  const tabs = tabsOverride ?? s.openDockTabs;
  const activeId = activeIdOverride !== undefined ? activeIdOverride : s.activeDockTabId;
  const activeTab =
    activeId && activeId !== LAUNCHER_TAB_ID ? tabs.find((t) => t.id === activeId) : undefined;
  const convKey = convDockScopeKey(s.activeConversationId);
  const convTabs = tabs.filter((t) => t.scope === "conversation");

  let nextConvActive =
    activeTab?.scope === "conversation"
      ? activeTab.id
      : activeId === LAUNCHER_TAB_ID
        ? null
        : (s.dockActiveConvTabByConversation[convKey] ?? null);
  if (nextConvActive && !convTabs.some((t) => t.id === nextConvActive)) {
    nextConvActive = null;
  }

  const dockConvTabsByConversation: Record<string, DockTab[]> = {
    ...s.dockConvTabsByConversation,
    [convKey]: convTabs,
  };
  const dockActiveConvTabByConversation: Record<string, string | null> = {
    ...s.dockActiveConvTabByConversation,
    [convKey]: nextConvActive,
  };

  let dockProjectTabsByProject = s.dockProjectTabsByProject;
  let dockActiveProjectTabByProject = s.dockActiveProjectTabByProject;
  if (s.selectedProjectId) {
    const projectTabs = tabs.filter((t) => t.scope === "project");
    let nextProjActive =
      activeTab?.scope === "project"
        ? activeTab.id
        : activeId === LAUNCHER_TAB_ID
          ? null
          : (s.dockActiveProjectTabByProject[s.selectedProjectId] ?? null);
    if (nextProjActive && !projectTabs.some((t) => t.id === nextProjActive)) {
      nextProjActive = null;
    }
    dockProjectTabsByProject = {
      ...s.dockProjectTabsByProject,
      [s.selectedProjectId]: projectTabs,
    };
    dockActiveProjectTabByProject = {
      ...s.dockActiveProjectTabByProject,
      [s.selectedProjectId]: nextProjActive,
    };
  }

  return {
    dockProjectTabsByProject,
    dockActiveProjectTabByProject,
    dockConvTabsByConversation,
    dockActiveConvTabByConversation,
  };
}

export function pruneConversationDockTabs(
  s: Pick<AppState, "openDockTabs" | "activeDockTabId" | "rightPanelTab" | "selectedProjectId" | "dockActiveProjectTabByProject">,
  deletedIds: ReadonlySet<string>,
  activeDeleted: boolean,
): Partial<AppState> {
  const nextTabs = s.openDockTabs.filter((t) => {
    if (activeDeleted && t.scope === "conversation") return false;
    if (t.sessionKey?.startsWith("conv:") && deletedIds.has(t.sessionKey.slice(5))) return false;
    return true;
  });
  if (nextTabs.length === s.openDockTabs.length) return {};
  const stillExists =
    s.activeDockTabId === LAUNCHER_TAB_ID ||
    (s.activeDockTabId != null && nextTabs.some((t) => t.id === s.activeDockTabId));
  const savedProjActive = s.selectedProjectId
    ? s.dockActiveProjectTabByProject[s.selectedProjectId]
    : null;
  const nextActiveId = stillExists
    ? s.activeDockTabId
    : savedProjActive && nextTabs.some((t) => t.id === savedProjActive)
      ? savedProjActive
      : (nextTabs[0]?.id ?? LAUNCHER_TAB_ID);
  const nextActiveTab =
    nextActiveId && nextActiveId !== LAUNCHER_TAB_ID
      ? nextTabs.find((t) => t.id === nextActiveId)
      : undefined;
  return {
    openDockTabs: nextTabs,
    activeDockTabId: nextActiveId,
    ...(nextActiveTab
      ? { rightPanelTab: tabToRightPanelTab(nextActiveTab, s.rightPanelTab) }
      : {}),
  };
}

export function restoreConversationDockState(
  s: DockScopeSnapshot & { rightPanelTab: RightPanelTab },
  targetConvId: string,
  nextTab: RightPanelTab,
  savedTab?: RightPanelTab,
) {
  const projectTabs = s.openDockTabs.filter((t) => t.scope === "project");
  const convKey = convDockScopeKey(targetConvId);
  const convTabs = s.dockConvTabsByConversation[convKey] ?? [];
  let merged = mergeScopedDockTabs(projectTabs, convTabs);

  const convActiveId = s.dockActiveConvTabByConversation[convKey];
  const projActiveId = s.selectedProjectId ? s.dockActiveProjectTabByProject[s.selectedProjectId] : null;
  let nextActiveDockId: string | null = null;

  if (convActiveId && merged.some((t) => t.id === convActiveId)) {
    nextActiveDockId = convActiveId;
  } else if (savedTab) {
    const matchId =
      savedTab === "browser" ? browserDockTabId(`conv:${targetConvId}`) : panelDockTabId(savedTab);
    const existingMatch =
      merged.find((t) => t.id === matchId) ??
      (savedTab === "browser" ? merged.find((t) => t.kind === "browser") : undefined);
    if (existingMatch) {
      nextActiveDockId = existingMatch.id;
    } else {
      const created =
        savedTab === "browser"
          ? createBrowserDockTab({ sessionKey: `conv:${targetConvId}` })
          : createDockTabForPanel(savedTab);
      merged = upsertDockTab(merged, created);
      nextActiveDockId = created.id;
    }
  } else if (projActiveId && merged.some((t) => t.id === projActiveId)) {
    nextActiveDockId = projActiveId;
  } else if (
    s.activeDockTabId &&
    (s.activeDockTabId === LAUNCHER_TAB_ID || merged.some((t) => t.id === s.activeDockTabId))
  ) {
    nextActiveDockId = s.activeDockTabId;
  } else {
    const fallbackMatch =
      merged.find((t) => t.id === panelDockTabId(nextTab)) ??
      (nextTab === "browser" ? merged.find((t) => t.kind === "browser") : undefined);
    nextActiveDockId = fallbackMatch?.id ?? merged[0]?.id ?? LAUNCHER_TAB_ID;
  }

  const activeTab =
    nextActiveDockId && nextActiveDockId !== LAUNCHER_TAB_ID
      ? merged.find((t) => t.id === nextActiveDockId)
      : undefined;
  return {
    openDockTabs: merged,
    activeDockTabId: nextActiveDockId,
    rightPanelTab: activeTab ? tabToRightPanelTab(activeTab, nextTab) : nextTab,
  };
}

export function isPendingConversationId(id: string | null | undefined): boolean {
  return !!id && id.startsWith(PENDING_CONVERSATION_PREFIX);
}

export interface PendingConversationSeed {
  title?: string;
  preset?: AgentPresetDTO;
  provider?: ProviderId;
  model?: string;
  mode?: AgentMode;
  systemPrompt?: string;
  workspaceId?: string;
}

/** A lazily-created conversation that exists only client-side until first send materializes it. */
export interface PendingConversation extends ConversationDTO {
  createOpts?: PendingConversationSeed;
  /** When false, entering this chat must not adopt a draft typed in the fresh state. */
  adoptFresh?: boolean;
}

export const PENDING_CONVERSATIONS_KEY = "hermos:pending-conversations";
export const COMPOSER_DRAFTS_KEY = "hermos:composer-drafts";
export const ACTIVE_CONVERSATION_KEY = "hermos:active-conversation";
export const QUEUED_MESSAGES_KEY = "hermos:queued-messages";
export const MAX_STORED_DRAFTS = 20;

export interface QueuedUserMessage {
  id: string;
  conversationId: string;
  text: string;
  attachmentIds?: string[];
  attachmentMetas?: AttachmentDTO[];
  createdAt: string;
}

export function loadQueuedMessages(): Record<string, QueuedUserMessage[]> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(QUEUED_MESSAGES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, QueuedUserMessage[]> = {};
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [convId, items] of Object.entries(parsed)) {
      if (!convId || !Array.isArray(items)) continue;
      const valid = items.filter(
        (q): q is QueuedUserMessage =>
          q &&
          typeof q.id === "string" &&
          typeof q.conversationId === "string" &&
          typeof q.text === "string" &&
          (!q.createdAt || new Date(q.createdAt).getTime() > cutoff),
      );
      if (valid.length > 0) out[convId] = valid.slice(0, 20);
    }
    return out;
  } catch {
    return {};
  }
}

export function saveQueuedMessages(map: Record<string, QueuedUserMessage[]>): void {
  if (typeof window === "undefined") return;
  try {
    const nonEmpty: Record<string, QueuedUserMessage[]> = {};
    for (const [k, v] of Object.entries(map)) {
      if (v && v.length > 0) nonEmpty[k] = v.slice(0, 20);
    }
    if (Object.keys(nonEmpty).length === 0) {
      window.localStorage.removeItem(QUEUED_MESSAGES_KEY);
    } else {
      window.localStorage.setItem(QUEUED_MESSAGES_KEY, JSON.stringify(nonEmpty));
    }
  } catch {}
}

export function loadActiveConversationId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(ACTIVE_CONVERSATION_KEY);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function saveActiveConversationId(id: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (!id) window.localStorage.removeItem(ACTIVE_CONVERSATION_KEY);
    else window.localStorage.setItem(ACTIVE_CONVERSATION_KEY, id);
  } catch {}
}

export function loadPendingConversations(): PendingConversation[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(PENDING_CONVERSATIONS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    // Drop entries older than 7 days — abandoned drafts shouldn't haunt forever.
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    return arr.filter(
      (p): p is PendingConversation =>
        p &&
        typeof p.id === "string" &&
        p.id.startsWith(PENDING_CONVERSATION_PREFIX) &&
        typeof p.title === "string" &&
        (!p.createdAt || new Date(p.createdAt).getTime() > cutoff),
    ).slice(0, 20);
  } catch (e) {
    console.warn("[store] pending conversations load failed", e instanceof Error ? e.message : e);
    return [];
  }
}

export function savePendingConversations(list: PendingConversation[]): void {
  if (typeof window === "undefined") return;
  try {
    if (list.length === 0) window.localStorage.removeItem(PENDING_CONVERSATIONS_KEY);
    else window.localStorage.setItem(PENDING_CONVERSATIONS_KEY, JSON.stringify(list.slice(0, 20)));
  } catch (e) {
    console.warn("[store] pending conversations save failed", e instanceof Error ? e.message : e);
  }
}

export function loadComposerDrafts(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(COMPOSER_DRAFTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (Object.keys(out).length >= MAX_STORED_DRAFTS) break;
      if (typeof v === "string" && v.trim().length > 0) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveComposerDrafts(map: Record<string, string>): void {
  if (typeof window === "undefined") return;
  try {
    const entries = Object.entries(map).filter(([, v]) => v.trim().length > 0);
    if (entries.length === 0) window.localStorage.removeItem(COMPOSER_DRAFTS_KEY);
    else {
      const trimmed = Object.fromEntries(entries.slice(-MAX_STORED_DRAFTS));
      window.localStorage.setItem(COMPOSER_DRAFTS_KEY, JSON.stringify(trimmed));
    }
  } catch {}
}

export interface LiveToolCall {
  id: string;
  name: string;
  args: string; // accumulated JSON arg delta
  parsedArgs?: Record<string, unknown>;
  result?: unknown;
  ok?: boolean;
  status: "running" | "done" | "error";
  /** Real-time command output (stdout/stderr) accumulated during execution. */
  liveOutput?: string;
}

export interface CompactionProgressState {
  compactionId: string;
  active: boolean;
  via: "command" | "auto" | "overflow";
  phase: "pruning" | "summarizing";
  droppedCount?: number;
  tokensBefore?: number;
  tokensAfter?: number;
  summaryText: string;
  startedAt: number;
  error?: string;
}

export interface RuntimeContextWindowEntry {
  contextWindow: number;
  maxInputTokens?: number;
}

export interface ActiveRuntimeContextEntry extends RuntimeContextWindowEntry {
  provider: string;
  model: string;
}

/** Sequential segment of an assistant message (thinking, text, or tool_call). */
export type MessageSegment =
  | { kind: "thinking"; id: string; content: string }
  | { kind: "text"; id: string; content: string }
  | { kind: "tool_call"; id: string; toolCallId: string };

/** Augmented message used in the UI with live tool-call tracking. */
export interface UIMessage extends MessageDTO {
  liveToolCalls?: LiveToolCall[];
  /** True when promptTokens is estimated rather than provider-measured. */
  promptTokensEstimated?: boolean;
  /** Chronological segments (thinking/text/tool_call) for ordered rendering. */
  segments?: MessageSegment[];
  streaming?: boolean;
  thinking?: string;
  error?: string;
}

export const BG_SHELL_TOOL_NAMES = new Set(["run_command", "run_terminal", "terminal", "command_run"]);

export function extractToolCommandStr(tc: LiveToolCall): string | null {
  const args = tc.parsedArgs ?? parsePartialJson(tc.args);
  if (!args || typeof args !== "object") return null;
  const raw =
    (args as { command?: unknown; CommandLine?: unknown }).command ??
    (args as { CommandLine?: unknown }).CommandLine;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

/** Reconcile running/background shell tool calls inside UI messages against server state. */
export function reconcileMessagesWithBgCommands(
  messages: UIMessage[],
  running: BackgroundCommandStatusItem[],
  recentCompleted: BackgroundCommandStatusItem[],
  conversationId?: string,
): UIMessage[] {
  if (messages.length === 0) return messages;
  let anyMsgChanged = false;
  const nextMessages = messages.map((msg) => {
    const tcs = msg.liveToolCalls;
    if (!tcs || tcs.length === 0) return msg;
    const convFilter = conversationId;
    let anyTcChanged = false;
    const nextTcs = tcs.map((tc) => {
      if (!BG_SHELL_TOOL_NAMES.has(tc.name)) return tc;
      const resObj =
        tc.result !== undefined && typeof tc.result === "object" && tc.result !== null
          ? (tc.result as Record<string, unknown>)
          : null;
      const isMarkedRunning =
        tc.status === "running" ||
        resObj?.running === true ||
        resObj?.status === "running";
      if (!isMarkedRunning) return tc;

      const cmdId =
        typeof resObj?.commandId === "string" && resObj.commandId.length > 0
          ? resObj.commandId
          : null;
      const cmdStr = cmdId ? null : extractToolCommandStr(tc);

      const isStillRunning = cmdId
        ? running.some((r) => r.commandId === cmdId || r.execId === cmdId)
        : cmdStr
          ? running.some((r) => r.command.trim() === cmdStr)
          : false;
      if (isStillRunning) return tc;

      const matchedCompleted = cmdId
        ? recentCompleted.find((c) => c.commandId === cmdId || c.execId === cmdId)
        : cmdStr
          ? recentCompleted.find(
              (c) =>
                c.command.trim() === cmdStr &&
                (!convFilter || !c.conversationId || c.conversationId === convFilter),
            )
          : undefined;

      if (matchedCompleted) {
        anyTcChanged = true;
        return {
          ...tc,
          status: matchedCompleted.status === "failed" ? ("error" as const) : ("done" as const),
          ok: matchedCompleted.status !== "failed",
          result: {
            ...(resObj ?? {}),
            status: matchedCompleted.status,
            running: false,
            ...(matchedCompleted.exitCode !== undefined
              ? { exitCode: matchedCompleted.exitCode }
              : {}),
            commandId: matchedCompleted.commandId,
            ...(matchedCompleted.stdoutTail && !resObj?.stdout
              ? { stdout: matchedCompleted.stdoutTail }
              : {}),
            ...(matchedCompleted.stderrTail && !resObj?.stderr
              ? { stderr: matchedCompleted.stderrTail }
              : {}),
          },
        };
      }

      if (tc.status !== "running" && cmdId !== null) {
        anyTcChanged = true;
        return {
          ...tc,
          result: {
            ...(resObj ?? {}),
            status: "stopped",
            running: false,
          },
        };
      }
      return tc;
    });
    if (!anyTcChanged) return msg;
    anyMsgChanged = true;
    return { ...msg, liveToolCalls: nextTcs };
  });
  return anyMsgChanged ? nextMessages : messages;
}

export function buildReconciledBgState(
  s: Pick<AppState, "activeConversationId" | "messages" | "messagesByConversation">,
  running: BackgroundCommandStatusItem[],
  recentCompleted: BackgroundCommandStatusItem[],
  serverBootId: string | null,
) {
  const reconciledMessages = reconcileMessagesWithBgCommands(
    s.messages,
    running,
    recentCompleted,
    s.activeConversationId ?? undefined,
  );
  let nextByConv = s.messagesByConversation;
  for (const [cid, list] of Object.entries(s.messagesByConversation)) {
    const updated = reconcileMessagesWithBgCommands(list, running, recentCompleted, cid);
    if (updated !== list) {
      if (nextByConv === s.messagesByConversation) {
        nextByConv = { ...s.messagesByConversation };
      }
      nextByConv[cid] = updated;
    }
  }
  return {
    backgroundCommands: {
      running,
      recentCompleted,
      hydrated: true,
      serverBootId,
    },
    ...(reconciledMessages !== s.messages ? { messages: reconciledMessages } : {}),
    ...(nextByConv !== s.messagesByConversation ? { messagesByConversation: nextByConv } : {}),
  };
}

export type RightPanelTab =
  | "files"
  | "artifacts"
  | "outline"
  | "mcp"
  | "plugins"
  | "skills"
  | "terminal"
  | "browser"
  | "office"
  | "subagents"
  | "git"
  | "problems";

export interface ComposerDraft {
  text: string;
}

/** User workspace list entry surfaced in the workspace switcher. */
export interface WorkspaceListItem {
  id: string;
  name: string;
  isActive: boolean;
  updatedAt?: string;
  /** Absolute filesystem path to the workspace root (desktop only). */
  rootDir?: string;
}

/**
 * Git DTOs for the git panel. Leaf types (GitFileStatus, GitFileChange) are
 * single-sourced from lib/git.ts — the canonical server-side definitions the
 * /api/git/* routes serialize. Aggregate/UI types below are compile-time tied
 * to their server counterparts so drift fails `tsc`.
 */
export type { GitFileStatus, GitFileChange } from "@/lib/git";
import type {
  GitBranch as ServerGitBranch,
  GitStatus as ServerGitStatus,
  GitWorktree as ServerGitWorktree,
} from "@/lib/git";

export interface GitCommit {
  /** Full commit hash. */
  hash: string;
  /** Abbreviated hash (first 7–8 chars). */
  shortHash: string;
  /** First line of the commit message. */
  message: string;
  /** Author name/email (optional — backend may omit). */
  author?: string;
  /** ISO date string. */
  date?: string;
}

/** UI branch entry: superset of the server shape (`remote` arrives optional). */
export interface GitBranch {
  name: string;
  current: boolean;
  remote?: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  /** ISO date of the branch tip commit (optional). */
  lastCommit?: string;
}

/** UI worktree entry: superset of the server shape ({ path, branch, head, bare }). */
export interface GitWorktree {
  /** Absolute or workspace-relative path to the worktree directory. */
  path: string;
  /** Branch checked out in this worktree. */
  branch: string;
  head?: string;
  bare?: boolean;
  /** True for the main worktree (the workspace root). */
  isMain?: boolean;
  isLocked?: boolean;
}

export interface GitStatus {
  isRepo: boolean;
  /** Current branch name (empty when HEAD is detached). */
  branch?: string;
  /** Commits ahead of upstream. */
  ahead?: number;
  /** Commits behind upstream. */
  behind?: number;
  staged?: import("@/lib/git").GitFileChange[];
  modified?: import("@/lib/git").GitFileChange[];
  untracked?: import("@/lib/git").GitFileChange[];
  commits?: GitCommit[];
  branches?: GitBranch[];
  worktrees?: GitWorktree[];
  /** Full unified-diff text (all unstaged + staged changes). */
  diff?: string;
}

// Compile-time drift guards: any breaking change to the canonical server
// shapes in lib/git.ts must be reconciled here or these fail to compile.
export type AssertServerGitBranchCompatible = ServerGitBranch extends GitBranch ? true : never;
export type AssertServerGitWorktreeCompatible = ServerGitWorktree extends GitWorktree ? true : never;
export type AssertServerGitStatusCompatible = Omit<
  ServerGitStatus,
  "clean"
> extends Pick<GitStatus, "branch" | "ahead" | "behind" | "staged" | "modified" | "untracked">
  ? true
  : never;

/** Named workspace snapshot used by Keep/Undo to restore state after edits. */
export interface Checkpoint {
  id: string;
  conversationId: string;
  label: string;
  fileCount: number;
  createdAt: string;
}

/** State configuration for the Keep/Undo file changes bar. */

/** Subagent lifecycle statuses. */
export type SubagentStatus =
  | "pending"
  | "running"
  | "awaiting_permission"
  | "completed"
  | "failed"
  | "cancelled";

/** Pending tool-approval raised by a subagent. */
export interface SubagentPendingPermission {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  action: string | null;
  target: string;
  createdAt: number;
}

export interface SubagentPartialToolCall {
  id: string;
  name: string;
  arguments?: string;
  status?: "running" | "done" | "error";
}

export interface SubagentPartial {
  content: string;
  thinking?: string;
  toolCalls?: SubagentPartialToolCall[];
}

export type SubagentStreamEvent =
  | { type: "snapshot" | "update"; conversationId: string; subagents: Subagent[] }
  | { type: "partial"; conversationId: string; sessionId: string; partial: SubagentPartial | null };

export type ChatLayoutMode = "normal" | "compact" | "collapsed";

export interface BrowserActivityState {
  active: boolean;
  source: "agent" | "subagent" | null;
  tool?: string | null;
  url?: string | null;
  conversationId?: string | null;
  sessionKey?: string | null;
  parentConversationId?: string | null;
}

/** One browser tool call shown in the Browser panel's activity popover. */
export interface BrowserActivityStep {
  id: string;
  tool: string;
  url?: string | null;
  at: number;
  done: boolean;
}

export interface PreBrowserLayoutSnapshot {
  sidebarCollapsed: boolean;
  layout: number[];
}

export interface EditorCursorPosition {
  line: number;
  col: number;
}

export interface Subagent {
  id: string;
  userId?: string;
  conversationId: string;
  name: string;
  task: string;
  systemPrompt?: string | null;
  status: SubagentStatus;
  progress?: number | null;
  result?: string | null;
  error?: string | null;
  partial?: SubagentPartial | null;
  pendingPermission?: SubagentPendingPermission | null;
  /** Context telemetry mirrored from the worker for the panel context ring. */
  contextWindow?: number;
  maxInputTokens?: number;
  promptTokens?: number;
  promptTokensEstimated?: boolean;
  completionTokens?: number;
  cacheReads?: number;
  cacheWrites?: number;
  compactionCount?: number;
  createdAt: string;
  updatedAt: string;
}

/** State tracking for in-flight Office document generation. */
export interface OfficeGenState {
  generating: boolean;
  /** Last generation's output path (cleared on next generation). */
  lastPath: string | null;
  /** Last generation's document type (for the progress label). */
  lastType: "presentation" | "document" | "pdf" | null;
}

export type PermissionDecision = "allow-once" | "always-allow" | "deny";

export interface PermissionPromptState {
  /** Unique id for this prompt (used to dedupe + auto-dismiss timers). */
  id: string;
  /** Conversation ID that triggered the prompt (if known). */
  conversationId?: string;
  /** Permission action key, e.g. "file.write" / "command.run". */
  action: string;
  /** Human-readable target, e.g. "src/math.ts" or "cat src/math.ts". */
  target: string;
  /** Tool-call id that triggered the prompt (for backend correlation). */
  toolCallId?: string;
  /** Optional tool name (e.g. "edit_file", "run_command"). */
  toolName?: string;
  /** Set when the request comes from a background subagent. */
  subagentId?: string;
  subagentName?: string;
  /** Created timestamp — used by the UI to render a countdown. */
  createdAt: number;
  /** Server-provided auto-deny window; absent/null means no expiration. */
  ttlMs?: number | null;
}

export interface QuestionItemState {
  question: string;
  options?: string[];
  isMultiSelect?: boolean;
}

export interface QuestionPromptState {
  id: string;
  toolCallId: string;
  conversationId: string;
  questions: QuestionItemState[];
  question?: string;
  options?: string[];
  isMultiSelect?: boolean;
  createdAt: number;
}

export const DEFAULT_SYSTEM_PROMPT = "";
export const LEGACY_DEFAULT_SYSTEM_PROMPT =
  "You are HermOS, a highly realistic, strict, and powerful agentic IDE assistant. Be concise, precise, and correct. Avoid hallucinations, mock/placeholder code, stubs, and AI slop. Use modern stacks (Next.js, React, Vite, Node.js) for building new projects instead of basic HTML/JS/CSS. If the user makes incorrect assumptions, point them out and offer honest, correct paths forward.";


/** Maximum open editor tabs before LRU eviction. */
export const MAX_OPEN_TABS = 10;

/** Cap live command output buffering to prevent unbounded memory growth. */
export const MAX_LIVE_OUTPUT_CHARS = 200_000;

/**
 * Resolve which message owns a live tool call: prefer the exact `toolCallId`
 * match, fall back to the streaming message, then to the last assistant
 * message. Single source of truth for the 5 tool-call mutators below.
 */
export function resolveToolCallTarget(
  msgs: UIMessage[],
  streamingId: string | undefined | null,
  toolCallId: string,
): string | undefined {
  const exact = msgs.find((m) => m.liveToolCalls?.some((t) => t.id === toolCallId))?.id;
  if (exact) return exact;
  if (streamingId && msgs.some((m) => m.id === streamingId)) return streamingId;
  const lastResort = [...msgs].reverse().find((m) => m.role === "assistant")?.id;
  if (lastResort && process.env.NODE_ENV !== "production") {
    // Last-resort branch (no toolCallId match, no streamingId): misattributes
    // when two assistant messages exist. Log so conversation-switch races
    // (eff8da1 scenario) stay visible in dev.
    console.debug(`[store] resolveToolCallTarget last-resort for ${toolCallId} → ${lastResort}`);
  }
  return lastResort;
}
/** Cap streamed thinking/text segments to prevent unbounded buffering. */
export const MAX_SEGMENT_CHARS = 500_000;
export const TRUNC_PREFIX = "...[truncated]\n";

/**
 * Update a single message by ID without iterating or rebuilding unchanged elements.
 * Checks the tail first (O(1) for active streaming messages), then scans backwards.
 */
export function updateMessageById(
  msgs: UIMessage[],
  messageId: string,
  updater: (msg: UIMessage) => UIMessage,
): UIMessage[] {
  const len = msgs.length;
  if (len === 0) return msgs;
  let idx = -1;
  if (msgs[len - 1].id === messageId) {
    idx = len - 1;
  } else {
    for (let i = len - 2; i >= 0; i--) {
      if (msgs[i].id === messageId) {
        idx = i;
        break;
      }
    }
  }
  if (idx === -1) return msgs;
  const prev = msgs[idx];
  const next = updater(prev);
  if (next === prev) return msgs;
  const updated = msgs.slice();
  updated[idx] = next;
  return updated;
}

export function applySegmentTextToMsg(msg: UIMessage, delta: string): UIMessage {
  const segments = (msg.segments ?? []).slice();
  const tail = segments[segments.length - 1];
  if (tail && tail.kind === "text") {
    let next = tail.content + delta;
    if (next.length > MAX_SEGMENT_CHARS) next = TRUNC_PREFIX + next.slice(-MAX_SEGMENT_CHARS);
    segments[segments.length - 1] = { kind: "text", id: tail.id, content: next };
  } else {
    let content = delta;
    if (content.length > MAX_SEGMENT_CHARS) content = content.slice(-MAX_SEGMENT_CHARS);
    segments.push({ kind: "text", id: nextSegId(), content });
  }
  let nextContent = (msg.content ?? "") + delta;
  if (nextContent.length > MAX_SEGMENT_CHARS) {
    nextContent = TRUNC_PREFIX + nextContent.slice(-MAX_SEGMENT_CHARS);
  }
  return { ...msg, segments, content: nextContent, streaming: true };
}

export function applySegmentThinkingToMsg(msg: UIMessage, delta: string): UIMessage {
  const segments = (msg.segments ?? []).slice();
  const tail = segments[segments.length - 1];
  if (tail && tail.kind === "thinking") {
    let next = tail.content + delta;
    if (next.length > MAX_SEGMENT_CHARS) next = TRUNC_PREFIX + next.slice(-MAX_SEGMENT_CHARS);
    segments[segments.length - 1] = { kind: "thinking", id: tail.id, content: next };
  } else {
    let content = delta;
    if (content.length > MAX_SEGMENT_CHARS) content = content.slice(-MAX_SEGMENT_CHARS);
    segments.push({ kind: "thinking", id: nextSegId(), content });
  }
  let nextThinking = (msg.thinking ?? "") + delta;
  if (nextThinking.length > MAX_SEGMENT_CHARS) {
    nextThinking = TRUNC_PREFIX + nextThinking.slice(-MAX_SEGMENT_CHARS);
  }
  return { ...msg, segments, thinking: nextThinking };
}

export function mergeCompactionSummaryMessage(
  msgs: UIMessage[],
  streamingMessageId: string | null,
  msg: MessageDTO,
): UIMessage[] {
  if (msgs.some((m) => m.id === msg.id)) return msgs;
  const summaryDate = new Date(msg.createdAt).getTime();
  const adjusted = msgs.map((m) => {
    if (m.streaming || m.id === streamingMessageId) {
      const mDate = new Date(m.createdAt).getTime();
      if (mDate <= summaryDate) {
        return { ...m, createdAt: new Date(summaryDate + 10).toISOString() };
      }
    }
    return m;
  });
  const updated = [...adjusted, { ...msg, streaming: false }];
  updated.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  return updated;
}

export let segIdCounter = 0;
export function nextSegId(): string {
  segIdCounter += 1;
  return `seg-${Date.now().toString(36)}-${segIdCounter.toString(36)}`;
}

/* localStorage preference persistence helpers. */

export const RECENT_COMMANDS_KEY = "hermos:recent-commands";
export const FILE_WATCH_KEY = "hermos:file-watch-enabled";
export const DENSITY_KEY = "hermos:density";
export const LANGUAGE_KEY = "hermos:language";
export const CONVERSATION_WIDTH_KEY = "hermos:conversation-width";
export const LIGHT_THEME_KEY = "hermos:light-theme";
export const DARK_THEME_KEY = "hermos:dark-theme";
export const CONTEXT_CONFIG_KEY = "hermos:context-config";
export const SYSTEM_PROMPT_KEY = "hermos:system-prompt";
export const MAX_RECENT_COMMANDS = 5;

export function normalizeSystemPrompt(value: string | null | undefined): string {
  if (!value) return "";
  return value === LEGACY_DEFAULT_SYSTEM_PROMPT ? "" : value;
}

export function loadSystemPrompt(): string {
  if (typeof window === "undefined") return DEFAULT_SYSTEM_PROMPT;
  try {
    return normalizeSystemPrompt(window.localStorage.getItem(SYSTEM_PROMPT_KEY));
  } catch {
    return DEFAULT_SYSTEM_PROMPT;
  }
}

export function loadRecentCommands(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_COMMANDS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x): x is string => typeof x === "string" && x.length > 0)
      .slice(0, MAX_RECENT_COMMANDS);
  } catch {
    return [];
  }
}

export function loadFileWatchEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(FILE_WATCH_KEY);
    if (raw === null) return true; // default: enabled
    return raw === "1" || raw === "true";
  } catch {
    return true;
  }
}

export function loadDensity(): "comfortable" | "compact" {
  if (typeof window === "undefined") return "comfortable";
  try {
    const raw = window.localStorage.getItem(DENSITY_KEY);
    if (raw === "compact") return "compact";
    return "comfortable";
  } catch {
    return "comfortable";
  }
}

export function loadFontSize(): number {
  if (typeof window === "undefined") return DEFAULT_FONT_SIZE;
  try {
    const raw = window.localStorage.getItem(FONT_SIZE_KEY);
    if (raw === null) return DEFAULT_FONT_SIZE;
    const n = parseInt(raw, 10);
    if (n >= FONT_SIZE_MIN && n <= FONT_SIZE_MAX) return n;
    return DEFAULT_FONT_SIZE;
  } catch {
    return DEFAULT_FONT_SIZE;
  }
}

export function loadLanguage(): SupportedLanguage {
  if (typeof window === "undefined") return DEFAULT_LANGUAGE;
  try {
    const raw = window.localStorage.getItem(LANGUAGE_KEY);
    if (raw && Object.hasOwn(LANGUAGES, raw)) return raw as SupportedLanguage;
    return DEFAULT_LANGUAGE;
  } catch {
    return DEFAULT_LANGUAGE;
  }
}

export function loadConversationWidth(): ConversationWidth {
  if (typeof window === "undefined") return "default";
  try {
    const raw = window.localStorage.getItem(CONVERSATION_WIDTH_KEY);
    if (raw === "narrow" || raw === "wide" || raw === "default") return raw;
    return "default";
  } catch {
    return "default";
  }
}

export function loadLightThemeConfig(): ThemeColorConfig {
  if (typeof window === "undefined") return { ...DEFAULT_LIGHT_THEME };
  try {
    const raw = window.localStorage.getItem(LIGHT_THEME_KEY);
    if (!raw) return { ...DEFAULT_LIGHT_THEME };
    const parsed = JSON.parse(raw);
    return {
      preset: typeof parsed.preset === "string" ? parsed.preset : DEFAULT_LIGHT_THEME.preset,
      background: typeof parsed.background === "string" ? parsed.background : DEFAULT_LIGHT_THEME.background,
      foreground: typeof parsed.foreground === "string" ? parsed.foreground : DEFAULT_LIGHT_THEME.foreground,
      accent: typeof parsed.accent === "string" ? parsed.accent : DEFAULT_LIGHT_THEME.accent,
    };
  } catch {
    return { ...DEFAULT_LIGHT_THEME };
  }
}

export function loadDarkThemeConfig(): ThemeColorConfig {
  if (typeof window === "undefined") return { ...DEFAULT_DARK_THEME };
  try {
    const raw = window.localStorage.getItem(DARK_THEME_KEY);
    if (!raw) return { ...DEFAULT_DARK_THEME };
    const parsed = JSON.parse(raw);
    return {
      preset: typeof parsed.preset === "string" ? parsed.preset : DEFAULT_DARK_THEME.preset,
      background: typeof parsed.background === "string" ? parsed.background : DEFAULT_DARK_THEME.background,
      foreground: typeof parsed.foreground === "string" ? parsed.foreground : DEFAULT_DARK_THEME.foreground,
      accent: typeof parsed.accent === "string" ? parsed.accent : DEFAULT_DARK_THEME.accent,
    };
  } catch {
    return { ...DEFAULT_DARK_THEME };
  }
}

function pickContextValue<K extends keyof ContextConfig>(
  parsed: Record<string, unknown>,
  key: K,
): ContextConfig[K] {
  const result = contextConfigSchema.shape[key].safeParse(parsed[key]);
  return result.success ? (result.data as ContextConfig[K]) : DEFAULT_CONTEXT_CONFIG[key];
}

export function loadContextConfig(): ContextConfig {
  if (typeof window === "undefined") return { ...DEFAULT_CONTEXT_CONFIG };
  try {
    const raw = window.localStorage.getItem(CONTEXT_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_CONTEXT_CONFIG };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return { ...DEFAULT_CONTEXT_CONFIG };
    const record = parsed as Record<string, unknown>;
    // Legacy blobs stored absolute token counts; those cannot be mapped onto a
    // percentage and are intentionally ignored so every key falls back to the
    // model-relative default.
    return {
      pruneProtectPercent: pickContextValue(record, "pruneProtectPercent"),
      compactionBufferPercent: pickContextValue(record, "compactionBufferPercent"),
      outputTokenCapPercent: pickContextValue(record, "outputTokenCapPercent"),
      tailTurns: pickContextValue(record, "tailTurns"),
    };
  } catch {
    return { ...DEFAULT_CONTEXT_CONFIG };
  }
}

/** In-flight materializations of pending conversations (dedupes rapid double-sends). */
export const ensureRealConversationInFlight = new Map<string, Promise<string | null>>();
/** Approval ids with a resolution POST in flight — blocks double-click duplicate submits. */
export const permissionResolutionsInFlight = new Set<string>();
/** Question ids with a resolution POST in flight — coalesces concurrent submits and blocks stale recovery overwrites. */
export const questionResolutionsInFlight = new Map<string, Promise<boolean>>();
export const questionMutationGenByConv = new Map<string, number>();

export function bumpQuestionMutationGen(convId?: string | null): void {
  const key = convId ?? "__global__";
  questionMutationGenByConv.set(key, (questionMutationGenByConv.get(key) ?? 0) + 1);
}

export function getQuestionMutationGen(convId: string): number {
  return (
    (questionMutationGenByConv.get(convId) ?? 0) +
    (questionMutationGenByConv.get("__global__") ?? 0)
  );
}

/** In-flight conversation snapshot GETs — dedupes rapid switches and parallel refreshes. */
export const conversationSnapshotInFlight = new Map<string, Promise<{ conversation: ConversationDTO }>>();

/** Per-conversation mutation counter — invalidates in-flight refreshMessages started before an edit/undo/cancel. */
export const conversationMutationSeq = new Map<string, number>();

/** Message IDs observed from server snapshots per conversation (distinguishes deleted rows from optimistic local rows). */
export const seenOnServerIdsByConv = new Map<string, Set<string>>();

/** Queued message IDs cancelled/stopped while their POST /api/agents/chat/queue was still in-flight. */
export const cancelledQueueIds = new Set<string>();

export function getConversationMutationSeq(conversationId: string): number {
  return conversationMutationSeq.get(conversationId) ?? 0;
}

export function bumpConversationMutation(conversationId: string): void {
  if (!conversationId) return;
  conversationMutationSeq.set(conversationId, (conversationMutationSeq.get(conversationId) ?? 0) + 1);
  conversationSnapshotInFlight.delete(conversationId);
}

/** True when a real (non-error, non-empty) assistant reply follows `messageId` in `msgs`. */
export function hasRealAssistantResponseAfter(msgs: UIMessage[], messageId: string): boolean {
  const idx = msgs.findIndex((m) => m.id === messageId);
  if (idx < 0) return false;
  return msgs
    .slice(idx + 1)
    .some((m) => m.role === "assistant" && !m.error && (m.content ?? "").trim().length > 0);
}

export function truncateConversationMessages(
  get: () => AppState,
  set: (fn: (s: AppState) => Partial<AppState> | AppState) => void,
  messageId: string,
  inclusive: boolean,
  conversationId?: string,
): void {
  const convId = conversationId ?? get().activeConversationId ?? "";
  const current =
    (convId ? get().messagesByConversation[convId] : undefined) ??
    (convId === (get().activeConversationId ?? "") ? get().messages : []);
  const idx = current.findIndex((m) => m.id === messageId);
  if (idx === -1) return;
  const sliceEnd = inclusive ? idx + 1 : idx;
  const droppedIds = current.slice(sliceEnd).map((m) => m.id);
  if (convId) {
    if (droppedIds.length > 0) addUndoTombstones(convId, droppedIds);
    bumpConversationMutation(convId);
  }
  const droppedSet = new Set(droppedIds);
  set((s) => {
    const list =
      (convId ? s.messagesByConversation[convId] : undefined) ??
      (convId === (s.activeConversationId ?? "") ? s.messages : []);
    const i = list.findIndex((m) => m.id === messageId);
    if (i === -1) return s;
    const truncated = list.slice(0, inclusive ? i + 1 : i);
    const nextQueued = convId
      ? (s.queuedMessagesByConversation[convId] ?? []).filter((q) => !droppedSet.has(q.id))
      : [];
    const nextQueuedMap = { ...s.queuedMessagesByConversation };
    if (convId) {
      if (nextQueued.length > 0) nextQueuedMap[convId] = nextQueued;
      else delete nextQueuedMap[convId];
    }
    return {
      ...(convId === (s.activeConversationId ?? "") ? { messages: truncated } : {}),
      messagesByConversation: convId
        ? { ...s.messagesByConversation, [convId]: truncated }
        : s.messagesByConversation,
      queuedMessagesByConversation: nextQueuedMap,
    };
  });
  saveQueuedMessages(get().queuedMessagesByConversation);
}

export function fetchConversationSnapshot(
  conversationId: string,
): Promise<{ conversation: ConversationDTO }> {
  const existing = conversationSnapshotInFlight.get(conversationId);
  if (existing) return existing;
  const request = Promise.resolve(
    apiGet<{ conversation: ConversationDTO }>(
      `/api/conversations/${encodeURIComponent(conversationId)}`,
    ),
  ).finally(() => {
    if (conversationSnapshotInFlight.get(conversationId) === request) {
      conversationSnapshotInFlight.delete(conversationId);
    }
  });
  conversationSnapshotInFlight.set(conversationId, request);
  return request;
}

/**
 * Field-level equivalence for tool-call lists. Callers reuse the previous
 * array when nothing changed so memoized message rows skip re-rendering.
 */
export function toolCallsEquivalent(
  a: LiveToolCall[] | undefined,
  b: LiveToolCall[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.args !== y.args ||
      x.status !== y.status ||
      x.parsedArgs !== y.parsedArgs ||
      x.result !== y.result ||
      x.ok !== y.ok ||
      x.liveOutput !== y.liveOutput
    ) {
      return false;
    }
  }
  return true;
}

/** Drop prompts whose server-side approval already passed its TTL. */
export function pruneExpiredPrompts(
  prompts: PermissionPromptState[],
  now: number,
): PermissionPromptState[] {
  // Subagent prompts carry a much longer server TTL — honor it per entry.
  return prompts.filter((p) => isPromptLive(p, now));
}

/** True while the server-side approval behind a prompt is still open. */
export function isPromptLive(
  prompt: PermissionPromptState | undefined,
  now: number,
): prompt is PermissionPromptState {
  if (!prompt) return false;
  const ttl = prompt.ttlMs !== undefined ? prompt.ttlMs : PERMISSION_APPROVAL_TTL_MS;
  if (ttl === null || !Number.isFinite(ttl)) return true;
  return now - prompt.createdAt < ttl;
}

/** True while the active conversation is actively streaming or driving the browser. */
export function isConversationLayoutBusy(
  s: Pick<AppState, "activeConversationId" | "streamingStateByConversation" | "isStreaming" | "browserActivity">,
): boolean {
  const streaming = s.activeConversationId
    ? Boolean(s.streamingStateByConversation[s.activeConversationId]?.isStreaming)
    : s.isStreaming;
  return streaming || s.browserActivity.active;
}
