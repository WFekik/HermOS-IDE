"use client";

import { create } from "zustand";
import { toast } from "sonner";
import { apiGet, apiPost, apiPatch, apiDelete, ApiRequestError } from "@/lib/api-client";
import type {
  AgentMode,
  AgentPresetDTO,
  AttachmentDTO,
  BackgroundCommandStatusItem,
  ConversationDTO,
  McpServerDTO,
  MessageDTO,
  PluginDTO,
  ProviderId,
  ProviderInfo,
  ProviderKeyDTO,
  ToolCall,
  TodoItemDTO,
  UserDTO,
  CreateMcpServerRequest,
  SaveKeyRequest,
  TerminalRequest,
  TerminalResponse,
} from "@/lib/types";
import type { PendingQuestionDTO } from "@/lib/question-prompt";
import { PERMISSION_APPROVAL_TTL_MS } from "@/lib/permissions-core";
import { parsePendingApproval } from "@/lib/permission-prompt-events";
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
import { DEFAULT_CONTEXT_CONFIG, type ContextConfig } from "@/lib/ai/context";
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
  isValidFontSize,
  sanitizeContextPatch,
  isValidThemePatch,
  isValidRedactionRegex,
  safeSetItem,
} from "@/lib/settings-manifest";

const SECURITY_SETTINGS_KEY = "hermos_security_settings_v1";

const DEFAULT_LOCAL_USER: UserDTO = {
  id: "desktop-user",
  email: "desktop@hermos.local",
  name: "Local Developer",
  role: "admin",
  provider: "local",
};

let tabSyncChannel: BroadcastChannel | null = null;
function getTabSyncChannel(): BroadcastChannel | null {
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

function loadSecuritySettings(): SecuritySettings {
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

const UNDO_TOMBSTONE_TTL_MS = 120_000;
const undoTombstones = new Map<string, { ids: Set<string>; at: number }>();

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
const FRESH_DRAFT_KEY = "__fresh__";
const GLOBAL_DOCK_CONV_KEY = "__global__";
const OFFICE_FILE_EXT_RE = /\.(pptx|docx|xlsx|xlsm|csv|tsv|pdf)$/i;

function convDockScopeKey(conversationId?: string | null): string {
  return conversationId && conversationId.trim() ? conversationId : GLOBAL_DOCK_CONV_KEY;
}

interface DockScopeSnapshot {
  openDockTabs: DockTab[];
  activeDockTabId: string | null;
  selectedProjectId: string | null;
  activeConversationId: string | null;
  dockProjectTabsByProject: Record<string, DockTab[]>;
  dockActiveProjectTabByProject: Record<string, string | null>;
  dockConvTabsByConversation: Record<string, DockTab[]>;
  dockActiveConvTabByConversation: Record<string, string | null>;
}

function persistDockToScopeMaps(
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

function pruneConversationDockTabs(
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

function restoreConversationDockState(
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

interface PendingConversationSeed {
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

const PENDING_CONVERSATIONS_KEY = "hermos:pending-conversations";
const COMPOSER_DRAFTS_KEY = "hermos:composer-drafts";
const ACTIVE_CONVERSATION_KEY = "hermos:active-conversation";
const QUEUED_MESSAGES_KEY = "hermos:queued-messages";
const MAX_STORED_DRAFTS = 20;

export interface QueuedUserMessage {
  id: string;
  conversationId: string;
  text: string;
  attachmentIds?: string[];
  attachmentMetas?: AttachmentDTO[];
  createdAt: string;
}

function loadQueuedMessages(): Record<string, QueuedUserMessage[]> {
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

function saveQueuedMessages(map: Record<string, QueuedUserMessage[]>): void {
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

function loadActiveConversationId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(ACTIVE_CONVERSATION_KEY);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  } catch {
    return null;
  }
}

function saveActiveConversationId(id: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (!id) window.localStorage.removeItem(ACTIVE_CONVERSATION_KEY);
    else window.localStorage.setItem(ACTIVE_CONVERSATION_KEY, id);
  } catch {}
}

function loadPendingConversations(): PendingConversation[] {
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

function savePendingConversations(list: PendingConversation[]): void {
  if (typeof window === "undefined") return;
  try {
    if (list.length === 0) window.localStorage.removeItem(PENDING_CONVERSATIONS_KEY);
    else window.localStorage.setItem(PENDING_CONVERSATIONS_KEY, JSON.stringify(list.slice(0, 20)));
  } catch (e) {
    console.warn("[store] pending conversations save failed", e instanceof Error ? e.message : e);
  }
}

function loadComposerDrafts(): Record<string, string> {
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

function saveComposerDrafts(map: Record<string, string>): void {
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

const BG_SHELL_TOOL_NAMES = new Set(["run_command", "run_terminal", "terminal", "command_run"]);

function extractToolCommandStr(tc: LiveToolCall): string | null {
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

function buildReconciledBgState(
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
type AssertServerGitBranchCompatible = ServerGitBranch extends GitBranch ? true : never;
type AssertServerGitWorktreeCompatible = ServerGitWorktree extends GitWorktree ? true : never;
type AssertServerGitStatusCompatible = Omit<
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

interface AppState {
  /* Auth */
  currentUser: UserDTO | null;
  authLoading: boolean;
  authChecked: boolean;

  /* Catalog (immutable) */
  providers: ProviderInfo[];

  /* BYOK */
  providerKeys: ProviderKeyDTO[];

  /* Conversations */
  conversations: ConversationDTO[];
  activeConversationId: string | null;
  messages: UIMessage[];

  /** Per-conversation message cache across all loaded conversations. */
  messagesByConversation: Record<string, UIMessage[]>;

  /** Queued-turn IDs answered in the last run to avoid re-sending. */
  queuedAnsweredByConversation: Record<string, string[]>;
  /** Mid-run queued user messages per conversation (persisted across refresh). */
  queuedMessagesByConversation: Record<string, QueuedUserMessage[]>;

  /* Streaming */
  isStreaming: boolean;
  streamingMessageId: string | null;
  streamError: string | null;
  rateLimitRetry: {
    retryAfterMs: number;
    attempt: number;
    maxAttempts: number;
    conversationId: string;
    startedAt: number;
  } | null;

  /** Per-conversation streaming state for parallel conversation streams. */
  streamingStateByConversation: Record<
    string,
    { isStreaming: boolean; streamingMessageId: string | null }
  >;

  /* Right panel & dynamic dock */
  rightPanelOpen: boolean;
  rightPanelTab: RightPanelTab;
  openDockTabs: DockTab[];
  activeDockTabId: string | null;
  dockProjectTabsByProject: Record<string, DockTab[]>;
  dockActiveProjectTabByProject: Record<string, string | null>;
  dockConvTabsByConversation: Record<string, DockTab[]>;
  dockActiveConvTabByConversation: Record<string, string | null>;
  openDockTab: (
    tab: DockTab,
    opts?: { focus?: boolean; openPanel?: boolean; conversationId?: string | null },
  ) => void;
  closeDockTab: (tabId: string) => void;
  setActiveDockTab: (tabId: string) => void;
  openNewBrowserTab: (initialUrl?: string) => string;
  openFileDockTab: (filePath: string) => void;
  openMediaDockTab: (opts: {
    key?: string;
    src: string;
    title: string;
    filePath?: string;
    mimeType?: string;
    sizeBytes?: number;
    scope?: "project" | "conversation";
  }) => string;
  openSubagentDockTab: (subagentId: string, name?: string | null) => void;
  openLauncherTab: () => void;
  upsertBrowserDockTab: (opts: {
    sessionKey?: string | null;
    url?: string | null;
    title?: string | null;
    busy?: boolean;
    actorSource?: "user" | "agent" | "subagent" | null;
    conversationId?: string | null;
    closed?: boolean;
    autoFocus?: boolean;
  }) => void;
  activeArtifactPath: string | null;
  artifactsList: string[];
  artifactsByConversation: Record<string, string[]>;
  activeArtifactByConversation: Record<string, string | null>;
  rightPanelTabByConversation: Record<string, RightPanelTab>;
  /** Left sidebar collapsed to a narrow rail (shows icons only). */
  sidebarCollapsed: boolean;
  /** Selected project/workspace ID in the sidebar (null = show all). */
  selectedProjectId: string | null;
  /** Set of workspace IDs whose project group is collapsed in the sidebar. */
  collapsedProjects: string[];

  /* Settings */
  settingsOpen: boolean;
  settingsTab: string;

  /* Composer / model state */
  composerMode: AgentMode;
  selectedProvider: ProviderId;
  selectedModel: string;
  systemPrompt: string;
  enabledTools: string[];
  composerDraft: string;
  /** Unsent composer drafts keyed by conversation id ("__fresh__" = no active conversation). */
  composerDrafts: Record<string, string>;
  /** Conversations created lazily client-side; not persisted until the first message is sent. */
  pendingConversations: PendingConversation[];
  thinkingLevel: string;
  thinkingExpanded: Record<string, boolean>;
  scrollPositions: Record<string, number>;

  /* Catalogs */
  mcpServers: McpServerDTO[];
  plugins: PluginDTO[];
  skills: PluginDTO[];
  agentPresets: AgentPresetDTO[];

  /* Browser & chat layout */
  browserAgentActive: boolean;
  browserActivity: BrowserActivityState;
  chatLayoutMode: ChatLayoutMode;
  preBrowserLayout: PreBrowserLayoutSnapshot | null;
  userPinnedChatLayout: boolean;
  browserAutoFocusDismissed: boolean;
  chatPeekOpen: boolean;
  setBrowserAgentActive: (active: boolean) => void;
  setBrowserActivity: (activity: BrowserActivityState | Partial<BrowserActivityState> | null) => void;
  /** Append a step from the activity SSE stream, keyed by browser scope. */
  recordBrowserActivityStep: (step: {
    scopeKey?: string | null;
    runId?: string | null;
    tool?: string | null;
    url?: string | null;
    active: boolean;
  }) => void;
  browserActivityTrails: Record<string, BrowserActivityStep[]>;
  browserActivityRunIds: Record<string, string>;
  lastBrowserActivityScope: string | null;
  /** Scopes whose agent browser run is currently active (lock is per scope). */
  browserAgentScopes: Record<string, true>;
  setBrowserScopeActive: (scope: string, active: boolean) => void;
  focusBrowserPanel: (opts?: {
    mode?: Exclude<ChatLayoutMode, "normal">;
    currentLayout?: number[];
    collapseSidebar?: boolean;
    tab?: RightPanelTab;
    sessionKey?: string | null;
  }) => void;
  restoreChatLayout: () => void;
  toggleChatCollapsed: (opts?: { currentLayout?: number[] }) => void;
  setChatLayoutMode: (
    mode: ChatLayoutMode,
    opts?: { currentLayout?: number[]; pin?: boolean },
  ) => void;
  setChatPeekOpen: (open: boolean) => void;
  setUserPinnedChatLayout: (pinned: boolean) => void;

  /* Active code editor cursor position (for StatusBar indicator) */
  editorCursor: EditorCursorPosition | null;
  setEditorCursor: (cursor: EditorCursorPosition | null) => void;

  /* Loading flags */
  loadingConversations: boolean;
  loadingMessages: boolean;

  /* Theme (ephemeral UI state; persistence lives in the theme provider) */
  commandOpen: boolean;

  /* Keyboard shortcuts overlay */
  shortcutsOpen: boolean;

  /* Find-in-files overlay (⌘⇧F) — global workspace grep modal */
  findInFilesOpen: boolean;
  setFindInFilesOpen: (v: boolean) => void;
  toggleFindInFilesOpen: () => void;

  /** Workspace-relative paths open as editor tabs (capped by LRU eviction). */
  openFiles: string[];
  /** Per-project open files. Keyed by workspaceId. */
  openFilesByProject: Record<string, string[]>;
  /** The path of the currently-visible tab. null when no tab is open. */
  activeFileTab: string | null;
  /** Per-project active file tab. Keyed by workspaceId. */
  activeFileTabByProject: Record<string, string | null>;
  /** Open or focus a file tab, evicting the oldest non-active tab if at cap. */
  openFileTab: (path: string) => void;
  /** Close a file tab and focus the adjacent remaining tab if active. */
  closeFileTab: (path: string) => void;
  /** Focus an already-open tab. No-op if the path isn't in openFiles. */
  setActiveFileTab: (path: string) => void;
  /** Close every open tab. */
  closeAllFileTabs: () => void;
  /** Workspace-relative paths with unsaved editor drafts. Set by FileEditor; read by the tab bar (dirty dot + close guard). */
  dirtyFileTabs: string[];
  /** Mark or unmark a tab as dirty. No-op when the state already matches. */
  setFileTabDirty: (path: string, dirty: boolean) => void;

  /** Whether the editor auto-refreshes open files via file-watch SSE. */
  fileWatchEnabled: boolean;
  setFileWatchEnabled: (v: boolean) => void;
  toggleFileWatchEnabled: () => void;
  /** Connection status of the workspace file-watch EventSource stream. */
  fileWatchConnected: boolean;
  setFileWatchConnected: (v: boolean) => void;

  /** UI density: comfortable (default) or compact. Persisted to localStorage. */
  density: "comfortable" | "compact";
  /** UI font size in px (12-18, default 15 — see DEFAULT_FONT_SIZE in @/lib/font). Persisted to localStorage. */
  fontSize: number;
  /** Display language. Persisted to localStorage. */
  language: SupportedLanguage;
  setDensity: (d: "comfortable" | "compact") => void;
  setFontSize: (s: number) => void;
  setLanguage: (lang: SupportedLanguage) => void;

  /** Conversation max-width (default | narrow | wide). Persisted to localStorage. */
  conversationWidth: ConversationWidth;
  setConversationWidth: (w: ConversationWidth) => void;

  /** Light theme customization config. Persisted to localStorage. */
  lightThemeConfig: ThemeColorConfig;
  /** Dark theme customization config. Persisted to localStorage. */
  darkThemeConfig: ThemeColorConfig;
  setLightThemeConfig: (cfg: Partial<ThemeColorConfig>) => void;
  setDarkThemeConfig: (cfg: Partial<ThemeColorConfig>) => void;
  resetThemeConfig: (mode: "light" | "dark") => void;

  /** Enterprise-tunable context retention config. Persisted to localStorage. */
  contextConfig: ContextConfig;
  setContextConfig: (cfg: Partial<ContextConfig>) => void;

  /** Security, Privacy & Secret Redaction settings (Cursor & Antigravity grade). Persisted to localStorage. */
  securitySettings: SecuritySettings;
  setSecuritySettings: (cfg: Partial<SecuritySettings>) => void;

  /** Fetch and reconcile server-authoritative security settings. */
  refreshSecuritySettings: () => Promise<void>;

  /** Whether the dual-pane split editor is currently open. */
  splitEditorOpen: boolean;
  /** File path displayed in the right pane of the split editor. */
  splitEditorFile: string | null;
  /** Focused pane in the split editor ("left" | "right"). */
  splitEditorActive: "left" | "right";
  /** Open or close the split editor. Clears splitEditorFile on close. */
  setSplitEditorOpen: (v: boolean) => void;
  /** Toggle the split editor open/closed. */
  toggleSplitEditor: () => void;
  /** Set the right-pane file in the split editor and track it in openFiles. */
  setSplitEditorFile: (path: string | null) => void;
  /** Set which side of the split editor currently has focus. */
  setSplitEditorActive: (side: "left" | "right") => void;

  /** Trim details when middle messages were dropped to fit the context window. */
  contextTrimmed: { dropped: number; keptTokens: number; activePromptTokens?: number } | null;
  setContextTrimmed: (info: { dropped: number; keptTokens: number; activePromptTokens?: number } | null) => void;
  /** Per-conversation live compaction streaming progress. */
  compactionByConversation: Record<string, CompactionProgressState | null>;
  /** Runtime-detected context windows keyed by `${provider}:${model}`. */
  runtimeContextWindows: Record<string, RuntimeContextWindowEntry>;
  /** Most recent runtime-detected model context window per conversation (supports "auto" selection). */
  activeRuntimeContextByConversation: Record<string, ActiveRuntimeContextEntry>;
  /** The checkpoint created before the latest agent run (so Undo can revert to it). */
  preTurnCheckpointId: string | null;
  setPreTurnCheckpoint: (id: string | null) => void;

  /** Recent command palette command IDs (capped at 5, persisted in localStorage). */
  recentCommands: string[];
  /** Push a command id onto the recent-commands list (deduped, capped at 5). */
  pushRecentCommand: (id: string) => void;
  /** Clear the recent-commands list (used by logout). */
  clearRecentCommands: () => void;

  activeTodosByConversation: Record<string, TodoItemDTO[]>;
  /** Recent workspace checkpoints for the active conversation. */
  checkpoints: Checkpoint[];
  checkpointsLoading: boolean;
  refreshCheckpoints: (conversationId: string) => Promise<void>;
  /** Creates a workspace checkpoint snapshot labelled with `label`. */
  createCheckpoint: (
    conversationId: string,
    label: string,
    toolCallIds?: string[],
  ) => Promise<Checkpoint | null>;

  /* Subagents (per active conversation + normalized lookup by id) */
  subagents: Subagent[];
  subagentsById: Record<string, Subagent>;
  subagentPartialsById: Record<string, SubagentPartial>;
  subagentsLoading: boolean;
  subagentsError: string | null;
  subagentsConversationId: string | null;
  activeSubagentId: string | null;
  setActiveSubagentId: (id: string | null) => void;
  refreshSubagents: (conversationId: string) => Promise<void>;
  /** Set subagents directly from SSE data (no API call). */
  setSubagents: (conversationId: string, list: Subagent[]) => void;
  /** Store-action replacement for direct setState in subagents panel (HMR-safe). */
  setSubagentsForConversation: (conversationId: string, list: Subagent[]) => void;
  /** Apply snapshot, update, or partial events from the multiplexed SSE stream. */
  applySubagentStreamEvent: (evt: SubagentStreamEvent) => void;
  prepareSubagentsStream: (conversationId: string) => void;
  clearSubagentsForPending: () => void;
  createSubagent: (
    conversationId: string,
    name: string,
    task: string,
    systemPrompt?: string,
  ) => Promise<Subagent | null>;
  deleteSubagent: (id: string) => Promise<void>;
  stopSubagent: (id: string) => Promise<void>;
  setThinkingLevel: (level: string) => void;
  setThinkingExpanded: (id: string, open: boolean) => void;
  saveScrollPosition: (conversationId: string, pos: number) => void;
  /** True while a checkpoint is being created (for the TaskProgress indicator). */
  checkpointCreating: boolean;

  /** State tracking for in-flight Office document generation and active Real View file. */
  officeGenerating: boolean;
  officeLastPath: string | null;
  officeLastType: "presentation" | "document" | "pdf" | null;
  activeOfficePath: string | null;
  officeRefreshNonce: number;
  setOfficeGenerating: (
    generating: boolean,
    opts?: { path?: string; type?: "presentation" | "document" | "pdf" },
  ) => void;
  setActiveOfficePath: (path: string | null) => void;
  triggerOfficeRefresh: () => void;

  /** Live and recently completed workspace background commands (server-reconciled). */
  backgroundCommands: {
    running: BackgroundCommandStatusItem[];
    recentCompleted: BackgroundCommandStatusItem[];
    hydrated: boolean;
    serverBootId: string | null;
  };
  fetchBackgroundCommands: (conversationId?: string) => Promise<void>;
  stopBackgroundCommand: (commandId?: string, conversationId?: string) => Promise<boolean>;
  stopAllBackgroundCommands: (conversationId?: string) => Promise<number>;
  clearRecentBackgroundCommands: () => Promise<void>;
  reconcileBackgroundCommandUpdate: (command: BackgroundCommandStatusItem) => void;

  /* Editing a sent user message — when set, the composer is in edit mode */
  editingMessageId: string | null;

  /** Pending tool-call permission prompt requiring user decision. */
  permissionPrompt: PermissionPromptState | null;
  /** Displayed (head) prompt per conversation. */
  permissionPromptsByConversation: Record<string, PermissionPromptState>;
  /** Additional prompts queued behind the head, oldest first. */
  permissionPromptQueue: Record<string, PermissionPromptState[]>;
  /**
   * Store a prompt. Returns true when it was newly accepted (displayed or
   * queued) and false for duplicate deliveries that changed nothing.
   */
  setPermissionPrompt: (prompt: PermissionPromptState | null, conversationId?: string) => boolean;
  resolvePermissionPrompt: (id: string, decision: PermissionDecision, opts?: { silent?: boolean }) => Promise<void>;

  /** Pending agent question prompt requiring user answer. */
  questionPrompt: QuestionPromptState | null;
  questionPromptsByConversation: Record<string, QuestionPromptState>;
  setQuestionPrompt: (prompt: QuestionPromptState | null, conversationId?: string) => void;
  resolveQuestionPrompt: (
    id: string,
    payload: {
      answers?: Array<{
        questionIndex?: number;
        question?: string;
        selectedOptions?: string[];
        text?: string;
      }>;
      selectedOptions?: string[];
      text?: string;
    },
  ) => Promise<boolean>;
  /** Best-effort recovery of a pending agent question after a page refresh. */
  recoverQuestionPrompt: (conversationId: string) => Promise<void>;
  /** Best-effort recovery of a pending tool permission prompt after a page refresh. */
  recoverPermissionPrompt: (conversationId: string) => Promise<void>;

  /** Server-side conversation search with client fallback on 404. */
  searchConversations: (q: string) => Promise<ConversationDTO[] | null>;

  /** Bulk conversation selection mode and selected conversation IDs. */
  bulkSelectMode: boolean;
  selectedConversationIds: Set<string>;
  bulkDeleting: boolean;
  setBulkSelectMode: (v: boolean) => void;
  toggleConversationSelected: (id: string) => void;
  setConversationSelected: (id: string, selected: boolean) => void;
  selectAllConversations: () => void;
  clearSelectedConversations: () => void;
  /** Bulk-delete conversations with single-delete fallback. */
  bulkDeleteConversations: (ids: string[]) => Promise<number>;

  /** Workspaces owned by the current user and active workspace state. */
  workspaces: WorkspaceListItem[];
  activeWorkspace: WorkspaceListItem | null;
  workspacesLoading: boolean;
  refreshWorkspaces: () => Promise<void>;
  /** Switch active workspace and refresh workspace/git status. */
  switchWorkspace: (
    workspaceId: string,
    name?: string,
    opts?: { skipAutoSelectConversation?: boolean },
  ) => Promise<boolean>;
  renameWorkspace: (workspaceId: string, newName: string) => Promise<boolean>;
  deleteWorkspace: (workspaceId: string) => Promise<boolean>;

  /** Per-workspace git status shared by the top bar and Git panel. */
  gitStatus: GitStatus | null;
  gitStatusLoading: boolean;
  gitStatusError: string | null;
  refreshGitStatus: () => Promise<void>;

  /** UI request flag to trigger the OpenFolderDialog across panel tabs. */
  openFolderDialogRequested: boolean;
  requestOpenFolderDialog: () => void;
  clearOpenFolderDialogRequest: () => void;

  hydrate: () => Promise<void>;
  /**
   * Apply persisted localStorage prefs (appearance, context, security,
   * recents) to the store. Called once from <Providers> in a layout effect
   * before paint: SSR and the first client render both use the compiled
   * defaults above, so hydration never mismatches, and stored values land
   * before anything paints (no flash). Idempotent — safe to re-run.
   */
  hydrateAppearance: () => void;
  refreshAuth: () => Promise<void>;
  refreshConversations: () => Promise<void>;
  refreshMessages: (conversationId: string) => Promise<void>;
  refreshProviderKeys: () => Promise<void>;
  refreshMcpServers: () => Promise<void>;
  refreshPlugins: () => Promise<void>;
  refreshSkills: () => Promise<void>;
  refreshPresets: () => Promise<void>;
  refreshProviders: () => Promise<void>;

  logout: () => Promise<void>;

  selectConversation: (id: string) => Promise<void>;
  createConversation: (opts?: {
    title?: string;
    preset?: AgentPresetDTO;
    provider?: ProviderId;
    model?: string;
    mode?: AgentMode;
    systemPrompt?: string;
    workspaceId?: string;
  }) => Promise<ConversationDTO | null>;
  /**
   * Ensure a conversation id refers to a persisted DB row — lazily materializes
   * a pending conversation on first message. Returns the real id, or null when
   * there is nothing to send into.
   */
  ensureRealConversation: (conversationId?: string) => Promise<string | null>;
  renameConversation: (id: string, title: string) => Promise<boolean>;
  togglePin: (id: string) => Promise<boolean>;
  deleteConversation: (id: string) => Promise<boolean>;

  /* streaming mutations */
  appendDelta: (messageId: string, delta: string, conversationId?: string) => void;
  setThinking: (messageId: string, content: string, conversationId?: string) => void;
  resetThinking: (messageId: string, conversationId?: string) => void;
  startToolCall: (toolCallId: string, name: string, conversationId?: string) => void;
  appendToolCallArgs: (toolCallId: string, delta: string, conversationId?: string) => void;
  finishToolCall: (toolCallId: string, result: unknown, ok: boolean, conversationId?: string) => void;
  endToolCall: (toolCallId: string, conversationId?: string) => void;
  /** Append real-time command output to a running tool call's card. */
  appendCommandOutput: (toolCallId: string, text: string, running: boolean, conversationId?: string) => void;

  /** Segment-aware streaming mutations updating chronological message segments. */
  appendSegmentText: (messageId: string, delta: string, conversationId?: string) => void;
  appendSegmentThinking: (messageId: string, delta: string, conversationId?: string) => void;
  pushSegmentToolCall: (messageId: string, toolCallId: string, conversationId?: string) => void;
  /** Flush buffered text, thinking, and compaction deltas in a single Zustand store update per frame. */
  flushStreamingBatch: (batch: {
    text?: Array<{ id: string; text: string; convId: string }>;
    thinking?: Array<{ id: string; thinking: string; convId: string }>;
    compaction?: Array<{
      convId: string;
      compactionId: string;
      delta: string;
      phase?: "pruning" | "summarizing";
    }>;
  }) => void;
  startCompaction: (
    conversationId: string,
    info: {
      compactionId: string;
      via: "command" | "auto" | "overflow";
      phase?: "pruning" | "summarizing";
      droppedCount?: number;
      tokensBefore?: number;
    },
  ) => void;
  appendCompactionDelta: (
    conversationId: string,
    compactionId: string,
    delta: string,
    phase?: "pruning" | "summarizing",
  ) => void;
  finishCompaction: (
    conversationId: string,
    compactionId: string,
    result?: {
      via?: "command" | "auto" | "overflow";
      dropped?: number;
      keptTokens?: number;
      activePromptTokens?: number;
      tokensBefore?: number;
      tokensAfter?: number;
      summaryMessage?: MessageDTO;
      error?: string;
    },
  ) => void;
  clearCompaction: (conversationId: string) => void;

  applyUsage: (
    messageId: string,
    tokensIn: number,
    tokensOut: number,
    model: string,
    provider: string,
    conversationId?: string,
    promptTokens?: number,
    cacheWrites?: number,
    cacheReads?: number,
    /** True when `promptTokens` is a live estimate (see ChatStreamEvent.usage.estimated). */
    estimated?: boolean,
    /** Server-resolved model context window limit. */
    contextWindow?: number,
    /** Server-resolved max input tokens limit (when distinct from contextWindow). */
    maxInputTokens?: number,
  ) => void;
  clearMessageUsage: (messageId: string, conversationId?: string) => void;
  setStreaming: (v: boolean, conversationId?: string) => void;
  setStreamingMessageId: (id: string | null, conversationId?: string) => void;
  setStreamError: (e: string | null) => void;
  setRateLimitRetry: (
    data: {
      retryAfterMs: number;
      attempt: number;
      maxAttempts: number;
      conversationId: string;
      startedAt: number;
    } | null,
  ) => void;
  finalizeStreamingMessage: (messageId: string, conversationId?: string) => void;
  appendAssistantPlaceholder: (messageId: string, conversationId?: string) => void;
  appendUserMessage: (msg: MessageDTO, conversationId?: string) => void;
  insertCompactionSummary: (msg: MessageDTO, conversationId?: string) => void;
  appendAssistantError: (messageId: string, message: string, conversationId?: string) => void;
  /** Record queued-turn ids the just-finished run answered (done event). */
  markQueuedAnswered: (conversationId: string, ids: string[]) => void;
  /** Clear a conversation's answered-id report once the fallback consumed it. */
  clearQueuedAnswered: (conversationId: string) => void;
  /** Enqueue a user message into a running loop (optimistic append + DB persist + fallback tracking). */
  queueUserMessage: (
    conversationId: string,
    text: string,
    attachmentIds?: string[],
    attachmentMetas?: AttachmentDTO[],
  ) => Promise<boolean>;
  /** Cancel a still-pending queued user message. */
  cancelQueuedMessage: (conversationId: string, messageId: string) => Promise<boolean>;
  /** Edit a still-pending queued user message without interrupting the running stream. */
  editQueuedMessage: (conversationId: string, messageId: string, newContent: string) => Promise<boolean>;
  /** Drop pending queued fallback markers for a conversation (e.g. on explicit user stop). */
  clearQueuedMessages: (conversationId: string) => void;

  /* UI controls */
  setRightPanelOpen: (v: boolean) => void;
  setRightPanelTab: (t: RightPanelTab) => void;
  setActiveArtifactPath: (path: string | null, conversationId?: string) => void;
  setArtifactsList: (paths: string[], conversationId?: string) => void;
  addArtifact: (path: string, conversationId?: string) => void;
  removeArtifact: (path: string, conversationId?: string) => void;
  loadConversationArtifacts: (conversationId: string) => Promise<void>;
  generateConversationTitle: (conversationId: string, opts?: { force?: boolean }) => Promise<string | null>;
  setSettingsOpen: (v: boolean) => void;
  setSettingsTab: (t: string) => void;
  setCommandOpen: (v: boolean) => void;
  setShortcutsOpen: (v: boolean) => void;
  toggleShortcutsOpen: () => void;
  setEditingMessageId: (id: string | null) => void;
  setComposerMode: (m: AgentMode) => void;
  setSelectedProvider: (p: ProviderId) => void;
  setSelectedModel: (m: string) => void;
  /** Apply provider/model selection and persist to active conversation. */
  applyChatModelSelection: (p: ProviderId, m: string) => Promise<void>;
  toggleSidebar: () => void;
  selectProject: (id: string | null) => Promise<void>;
  toggleProjectCollapse: (id: string) => void;
  setSystemPrompt: (s: string) => void;
  setEnabledTools: (t: string[]) => void;
  setComposerDraft: (s: string) => void;

  /* Message actions: copy / regenerate / edit / branch */
  /** Remove a single message (rollback for a failed optimistic append). */
  removeMessage: (messageId: string, conversationId?: string, opts?: { tombstone?: boolean }) => void;
  removeMessageAndAfter: (messageId: string, conversationId?: string) => void;
  /** Remove all messages strictly AFTER messageId, keeping the target itself. */
  removeMessagesAfter: (messageId: string, conversationId?: string) => void;
  updateMessageContent: (messageId: string, content: string, conversationId?: string) => void;
  persistMessageEdit: (
    conversationId: string,
    messageId: string,
    content: string,
  ) => Promise<boolean>;
  branchConversation: (messageId: string) => Promise<string | null>;
  findPrecedingUserMessage: (messageId: string) => UIMessage | null;

  /* MCP */
  createMcpServer: (req: CreateMcpServerRequest) => Promise<McpServerDTO | null>;
  updateMcpServer: (
    id: string,
    patch: Partial<CreateMcpServerRequest> & { description?: string | null },
  ) => Promise<McpServerDTO | null>;
  deleteMcpServer: (id: string) => Promise<boolean>;
  connectMcpServer: (id: string) => Promise<boolean>;
  disconnectMcpServer: (id: string) => Promise<void>;

  /* Plugins */
  installPlugin: (p: Partial<PluginDTO> & { name: string }) => Promise<PluginDTO | null>;
  configurePlugin: (id: string, config: Record<string, unknown>) => Promise<PluginDTO | null>;
  togglePlugin: (id: string, enabled: boolean) => Promise<boolean>;
  deletePlugin: (id: string) => Promise<boolean>;

  /* BYOK */
  saveProviderKey: (req: SaveKeyRequest) => Promise<void>;
  removeProviderKey: (provider: ProviderId) => Promise<void>;
  testProviderKey: (provider: ProviderId) => Promise<{ ok: boolean; latencyMs?: number; error?: string }>;

  /* Terminal */
  runTerminal: (req: TerminalRequest, opts?: { signal?: AbortSignal }) => Promise<TerminalResponse | null>;

  /* Hydration of selected provider/model defaults from active conversation */
  syncSelectionFromActive: () => void;
}

const DEFAULT_SYSTEM_PROMPT = "";
const LEGACY_DEFAULT_SYSTEM_PROMPT =
  "You are HermOS, a highly realistic, strict, and powerful agentic IDE assistant. Be concise, precise, and correct. Avoid hallucinations, mock/placeholder code, stubs, and AI slop. Use modern stacks (Next.js, React, Vite, Node.js) for building new projects instead of basic HTML/JS/CSS. If the user makes incorrect assumptions, point them out and offer honest, correct paths forward.";

// Single source lives in @/lib/font (server-safe); re-exported here for compat.
export { DEFAULT_FONT_SIZE, FONT_SIZE_MIN, FONT_SIZE_MAX, FONT_SIZE_KEY } from "@/lib/font";
import { DEFAULT_FONT_SIZE, FONT_SIZE_MIN, FONT_SIZE_MAX, FONT_SIZE_KEY } from "@/lib/font";

/** Maximum open editor tabs before LRU eviction. */
const MAX_OPEN_TABS = 10;

/** Cap live command output buffering to prevent unbounded memory growth. */
const MAX_LIVE_OUTPUT_CHARS = 200_000;

/**
 * Resolve which message owns a live tool call: prefer the exact `toolCallId`
 * match, fall back to the streaming message, then to the last assistant
 * message. Single source of truth for the 5 tool-call mutators below.
 */
function resolveToolCallTarget(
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
const MAX_SEGMENT_CHARS = 500_000;
const TRUNC_PREFIX = "...[truncated]\n";

/**
 * Update a single message by ID without iterating or rebuilding unchanged elements.
 * Checks the tail first (O(1) for active streaming messages), then scans backwards.
 */
function updateMessageById(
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

function applySegmentTextToMsg(msg: UIMessage, delta: string): UIMessage {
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

function applySegmentThinkingToMsg(msg: UIMessage, delta: string): UIMessage {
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

function mergeCompactionSummaryMessage(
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

let segIdCounter = 0;
function nextSegId(): string {
  segIdCounter += 1;
  return `seg-${Date.now().toString(36)}-${segIdCounter.toString(36)}`;
}

/* localStorage preference persistence helpers. */

const RECENT_COMMANDS_KEY = "hermos:recent-commands";
const FILE_WATCH_KEY = "hermos:file-watch-enabled";
const DENSITY_KEY = "hermos:density";
const LANGUAGE_KEY = "hermos:language";
const CONVERSATION_WIDTH_KEY = "hermos:conversation-width";
const LIGHT_THEME_KEY = "hermos:light-theme";
const DARK_THEME_KEY = "hermos:dark-theme";
const CONTEXT_CONFIG_KEY = "hermos:context-config";
const SYSTEM_PROMPT_KEY = "hermos:system-prompt";
const MAX_RECENT_COMMANDS = 5;

function normalizeSystemPrompt(value: string | null | undefined): string {
  if (!value) return "";
  return value === LEGACY_DEFAULT_SYSTEM_PROMPT ? "" : value;
}

function loadSystemPrompt(): string {
  if (typeof window === "undefined") return DEFAULT_SYSTEM_PROMPT;
  try {
    return normalizeSystemPrompt(window.localStorage.getItem(SYSTEM_PROMPT_KEY));
  } catch {
    return DEFAULT_SYSTEM_PROMPT;
  }
}

function loadRecentCommands(): string[] {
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

function loadFileWatchEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(FILE_WATCH_KEY);
    if (raw === null) return true; // default: enabled
    return raw === "1" || raw === "true";
  } catch {
    return true;
  }
}

function loadDensity(): "comfortable" | "compact" {
  if (typeof window === "undefined") return "comfortable";
  try {
    const raw = window.localStorage.getItem(DENSITY_KEY);
    if (raw === "compact") return "compact";
    return "comfortable";
  } catch {
    return "comfortable";
  }
}

function loadFontSize(): number {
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

function loadLanguage(): SupportedLanguage {
  if (typeof window === "undefined") return DEFAULT_LANGUAGE;
  try {
    const raw = window.localStorage.getItem(LANGUAGE_KEY);
    if (raw && Object.hasOwn(LANGUAGES, raw)) return raw as SupportedLanguage;
    return DEFAULT_LANGUAGE;
  } catch {
    return DEFAULT_LANGUAGE;
  }
}

function loadConversationWidth(): ConversationWidth {
  if (typeof window === "undefined") return "default";
  try {
    const raw = window.localStorage.getItem(CONVERSATION_WIDTH_KEY);
    if (raw === "narrow" || raw === "wide" || raw === "default") return raw;
    return "default";
  } catch {
    return "default";
  }
}

function loadLightThemeConfig(): ThemeColorConfig {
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

function loadDarkThemeConfig(): ThemeColorConfig {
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

function loadContextConfig(): ContextConfig {
  if (typeof window === "undefined") return { ...DEFAULT_CONTEXT_CONFIG };
  try {
    const raw = window.localStorage.getItem(CONTEXT_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_CONTEXT_CONFIG };
    const parsed = JSON.parse(raw);
    return {
      pruneProtectTokens: typeof parsed.pruneProtectTokens === "number" && parsed.pruneProtectTokens >= 1000 ? parsed.pruneProtectTokens : DEFAULT_CONTEXT_CONFIG.pruneProtectTokens,
      compactionBuffer: typeof parsed.compactionBuffer === "number" && parsed.compactionBuffer >= 1000 ? parsed.compactionBuffer : DEFAULT_CONTEXT_CONFIG.compactionBuffer,
      outputTokenCap: typeof parsed.outputTokenCap === "number" && parsed.outputTokenCap >= 1000 ? parsed.outputTokenCap : DEFAULT_CONTEXT_CONFIG.outputTokenCap,
      tailTurns: typeof parsed.tailTurns === "number" && parsed.tailTurns >= 1 && parsed.tailTurns <= 10 ? parsed.tailTurns : DEFAULT_CONTEXT_CONFIG.tailTurns,
    };
  } catch {
    return { ...DEFAULT_CONTEXT_CONFIG };
  }
}

/** In-flight materializations of pending conversations (dedupes rapid double-sends). */
const ensureRealConversationInFlight = new Map<string, Promise<string | null>>();
/** Approval ids with a resolution POST in flight — blocks double-click duplicate submits. */
const permissionResolutionsInFlight = new Set<string>();
/** Question ids with a resolution POST in flight — coalesces concurrent submits and blocks stale recovery overwrites. */
const questionResolutionsInFlight = new Map<string, Promise<boolean>>();
const questionMutationGenByConv = new Map<string, number>();

function bumpQuestionMutationGen(convId?: string | null): void {
  const key = convId ?? "__global__";
  questionMutationGenByConv.set(key, (questionMutationGenByConv.get(key) ?? 0) + 1);
}

function getQuestionMutationGen(convId: string): number {
  return (
    (questionMutationGenByConv.get(convId) ?? 0) +
    (questionMutationGenByConv.get("__global__") ?? 0)
  );
}
let securitySettingsSeq = 0;

/** In-flight conversation snapshot GETs — dedupes rapid switches and parallel refreshes. */
const conversationSnapshotInFlight = new Map<string, Promise<{ conversation: ConversationDTO }>>();

/** Per-conversation mutation counter — invalidates in-flight refreshMessages started before an edit/undo/cancel. */
const conversationMutationSeq = new Map<string, number>();

/** Message IDs observed from server snapshots per conversation (distinguishes deleted rows from optimistic local rows). */
const seenOnServerIdsByConv = new Map<string, Set<string>>();

/** Queued message IDs cancelled/stopped while their POST /api/agents/chat/queue was still in-flight. */
const cancelledQueueIds = new Set<string>();

function getConversationMutationSeq(conversationId: string): number {
  return conversationMutationSeq.get(conversationId) ?? 0;
}

function bumpConversationMutation(conversationId: string): void {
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

function truncateConversationMessages(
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

/** Deduplicates concurrent hydrate() invocations (e.g., React StrictMode double-mount). */
let hydrateInFlight: Promise<void> | null = null;

/** Monotonic guard so slow workspace switches never clobber a newer selectConversation(). */
let selectConversationSeq = 0;

/** Coalesces concurrent git status refreshes into at most one follow-up fetch. */
let gitRefreshInFlight: Promise<void> | null = null;
let gitRefreshQueued = false;

function fetchConversationSnapshot(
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
function toolCallsEquivalent(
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
function pruneExpiredPrompts(
  prompts: PermissionPromptState[],
  now: number,
): PermissionPromptState[] {
  // Subagent prompts carry a much longer server TTL — honor it per entry.
  return prompts.filter((p) => isPromptLive(p, now));
}

/** True while the server-side approval behind a prompt is still open. */
function isPromptLive(
  prompt: PermissionPromptState | undefined,
  now: number,
): prompt is PermissionPromptState {
  if (!prompt) return false;
  const ttl = prompt.ttlMs !== undefined ? prompt.ttlMs : PERMISSION_APPROVAL_TTL_MS;
  if (ttl === null || !Number.isFinite(ttl)) return true;
  return now - prompt.createdAt < ttl;
}

/** True while the active conversation is actively streaming or driving the browser. */
function isConversationLayoutBusy(
  s: Pick<AppState, "activeConversationId" | "streamingStateByConversation" | "isStreaming" | "browserActivity">,
): boolean {
  const streaming = s.activeConversationId
    ? Boolean(s.streamingStateByConversation[s.activeConversationId]?.isStreaming)
    : s.isStreaming;
  return streaming || s.browserActivity.active;
}

export const useAppStore = create<AppState>((set, get) => ({
  currentUser: DEFAULT_LOCAL_USER,
  authLoading: false,
  authChecked: true,
  providers: [],
  providerKeys: [],

  conversations: [],
  activeConversationId: null,
  messages: [],
  messagesByConversation: {},
  queuedAnsweredByConversation: {},
  queuedMessagesByConversation: {},

  isStreaming: false,
  streamingMessageId: null,
  streamError: null,
  rateLimitRetry: null,
  streamingStateByConversation: {},

  rightPanelOpen: false,
  rightPanelTab: "files",
  openDockTabs: [createDockTabForPanel("files")],
  activeDockTabId: panelDockTabId("files"),
  dockProjectTabsByProject: {},
  dockActiveProjectTabByProject: {},
  dockConvTabsByConversation: {},
  dockActiveConvTabByConversation: {},
  activeArtifactPath: null,
  artifactsList: [],
  artifactsByConversation: {},
  activeArtifactByConversation: {},
  rightPanelTabByConversation: {},
  activeTodosByConversation: {},
  sidebarCollapsed: true,
  selectedProjectId: null,
  collapsedProjects: [],

  settingsOpen: false,
  settingsTab: "providers",

  composerMode: "agent",
  selectedProvider: "puter",
  selectedModel: "auto",
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  enabledTools: [],
  composerDraft: "",
  composerDrafts: {},
  pendingConversations: [],
  thinkingLevel: "default",
  thinkingExpanded: {},
  scrollPositions: {},

  mcpServers: [],
  plugins: [],
  skills: [],
  agentPresets: [],

  browserAgentActive: false,
  browserActivity: {
    active: false,
    source: null,
    tool: null,
    url: null,
    conversationId: null,
    sessionKey: null,
    parentConversationId: null,
  },
  browserActivityTrails: {},
  browserActivityRunIds: {},
  lastBrowserActivityScope: null,
  browserAgentScopes: {},
  setBrowserScopeActive: (scope, active) =>
    set((s) => {
      if (active) {
        if (s.browserAgentScopes[scope]) return {};
        return { browserAgentScopes: { ...s.browserAgentScopes, [scope]: true } };
      }
      if (!s.browserAgentScopes[scope]) return {};
      const next = { ...s.browserAgentScopes };
      delete next[scope];
      return { browserAgentScopes: next };
    }),
  chatLayoutMode: "normal",
  preBrowserLayout: null,
  userPinnedChatLayout: false,
  browserAutoFocusDismissed: false,
  chatPeekOpen: false,
  editorCursor: null,
  setEditorCursor: (cursor) => set({ editorCursor: cursor }),
  setBrowserAgentActive: (active) =>
    set((s) => ({
      browserAgentActive: active,
      browserActivity: active
        ? {
            ...s.browserActivity,
            active: true,
            source: s.browserActivity.source ?? "agent",
          }
        : {
            active: false,
            source: null,
            tool: null,
            url: null,
            conversationId: null,
            sessionKey: null,
            parentConversationId: null,
          },
    })),
  setBrowserActivity: (activity) =>
    set((s) => {
      if (!activity) {
        return {
          browserAgentActive: false,
          browserActivity: {
            active: false,
            source: null,
            tool: null,
            url: null,
            conversationId: null,
            sessionKey: null,
            parentConversationId: null,
          },
        };
      }
      const next: BrowserActivityState = {
        active: activity.active ?? s.browserActivity.active,
        source:
          activity.source !== undefined
            ? activity.source
            : activity.active
              ? (s.browserActivity.source ?? "agent")
              : null,
        tool: activity.tool !== undefined ? activity.tool : s.browserActivity.tool ?? null,
        url: activity.url !== undefined ? activity.url : s.browserActivity.url ?? null,
        conversationId:
          activity.conversationId !== undefined
            ? activity.conversationId
            : s.browserActivity.conversationId ?? null,
        sessionKey:
          activity.sessionKey !== undefined
            ? activity.sessionKey
            : s.browserActivity.sessionKey ?? null,
        parentConversationId:
          activity.parentConversationId !== undefined
            ? activity.parentConversationId
            : s.browserActivity.parentConversationId ?? null,
      };
      if (!next.active) {
        next.source = null;
        next.tool = null;
        next.url = null;
        next.conversationId = null;
        next.sessionKey = null;
        next.parentConversationId = null;
      }
      return {
        browserAgentActive: next.active,
        browserActivity: next,
      };
    }),
  recordBrowserActivityStep: ({ scopeKey, runId, tool, url, active }) =>
    set((s) => {
      if (!scopeKey) return {};
      const previousRunId = s.browserActivityRunIds[scopeKey];
      const runChanged = Boolean(runId) && runId !== previousRunId;
      const base = runChanged ? [] : s.browserActivityTrails[scopeKey] ?? [];
      const nextRunIds = runId
        ? { ...s.browserActivityRunIds, [scopeKey]: runId }
        : s.browserActivityRunIds;
      const commit = (steps: BrowserActivityStep[]) => ({
        browserActivityTrails: { ...s.browserActivityTrails, [scopeKey]: steps },
        browserActivityRunIds: nextRunIds,
        lastBrowserActivityScope: scopeKey,
      });

      if (!active) {
        if (base.length === 0) return runChanged ? commit([]) : { lastBrowserActivityScope: scopeKey };
        const last = base[base.length - 1];
        return commit(last.done ? base : [...base.slice(0, -1), { ...last, done: true }]);
      }
      if (!tool) return runChanged ? commit([]) : {};

      const step: BrowserActivityStep = {
        // A monotonic-ish unique id: the trail is capped, so its length is not
        // stable enough to key React rows.
        id: `${runId ?? "run"}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}:${tool}`,
        tool,
        url: url ?? null,
        at: Date.now(),
        done: false,
      };
      const last = base[base.length - 1];
      const steps =
        last && last.tool === tool && (last.url ?? null) === step.url
          ? [...base.slice(0, -1), { ...last, at: Date.now(), done: false }]
          : [
              ...base.map((st) => (st.done ? st : { ...st, done: true })),
              step,
            ];
      return commit(steps.slice(-100));
    }),
  focusBrowserPanel: (opts) =>
    set((s) => {
      const targetMode = opts?.mode ?? "compact";
      const tab = opts?.tab ?? "browser";
      const snapshot: PreBrowserLayoutSnapshot = s.preBrowserLayout ?? {
        sidebarCollapsed: s.sidebarCollapsed,
        layout: opts?.currentLayout ?? [s.sidebarCollapsed ? 4 : 24, 52, 24],
      };
      const targetSessionKey =
        tab === "browser"
          ? opts?.sessionKey !== undefined
            ? opts.sessionKey
            : s.activeConversationId
              ? `conv:${s.activeConversationId}`
              : undefined
          : undefined;
      const dockTab =
        tab === "browser"
          ? createBrowserDockTab({ sessionKey: targetSessionKey })
          : createDockTabForPanel(tab);
      const nextDockTabs = upsertDockTab(s.openDockTabs, dockTab);
      return {
        preBrowserLayout: snapshot,
        chatLayoutMode: targetMode,
        chatPeekOpen: false,
        browserAutoFocusDismissed: false,
        rightPanelOpen: true,
        rightPanelTab: tab,
        openDockTabs: nextDockTabs,
        activeDockTabId: dockTab.id,
        ...persistDockToScopeMaps(s, nextDockTabs, dockTab.id),
        ...(s.activeConversationId
          ? {
              rightPanelTabByConversation: {
                ...s.rightPanelTabByConversation,
                [s.activeConversationId]: tab,
              },
            }
          : {}),
        ...(targetMode === "collapsed" || opts?.collapseSidebar
          ? { sidebarCollapsed: true }
          : {}),
      };
    }),
  restoreChatLayout: () =>
    set((s) => ({
      chatLayoutMode: "normal",
      chatPeekOpen: false,
      userPinnedChatLayout: isConversationLayoutBusy(s),
      ...(s.preBrowserLayout
        ? { sidebarCollapsed: s.preBrowserLayout.sidebarCollapsed }
        : {}),
      preBrowserLayout: null,
    })),
  toggleChatCollapsed: (opts) =>
    set((s) => {
      if (s.chatLayoutMode === "collapsed") {
        return {
          chatLayoutMode: "normal",
          chatPeekOpen: false,
          userPinnedChatLayout: isConversationLayoutBusy(s),
          ...(s.preBrowserLayout
            ? { sidebarCollapsed: s.preBrowserLayout.sidebarCollapsed }
            : {}),
          preBrowserLayout: null,
        };
      }
      const snapshot: PreBrowserLayoutSnapshot = s.preBrowserLayout ?? {
        sidebarCollapsed: s.sidebarCollapsed,
        layout: opts?.currentLayout ?? [s.sidebarCollapsed ? 4 : 24, 52, 24],
      };
      return {
        preBrowserLayout: snapshot,
        chatLayoutMode: "collapsed",
        chatPeekOpen: false,
        userPinnedChatLayout: true,
        rightPanelOpen: true,
      };
    }),
  setChatLayoutMode: (mode, opts) =>
    set((s) => {
      const pinPatch =
        opts?.pin !== undefined ? { userPinnedChatLayout: opts.pin } : {};
      if (mode === "normal") {
        return {
          chatLayoutMode: "normal",
          chatPeekOpen: false,
          preBrowserLayout: null,
          ...pinPatch,
        };
      }
      const snapshot: PreBrowserLayoutSnapshot = s.preBrowserLayout ?? {
        sidebarCollapsed: s.sidebarCollapsed,
        layout: opts?.currentLayout ?? [s.sidebarCollapsed ? 4 : 24, 52, 24],
      };
      return {
        preBrowserLayout: snapshot,
        chatLayoutMode: mode,
        chatPeekOpen: mode === "collapsed" ? s.chatPeekOpen : false,
        ...pinPatch,
      };
    }),
  setChatPeekOpen: (open) => set({ chatPeekOpen: open }),
  setUserPinnedChatLayout: (pinned) => set({ userPinnedChatLayout: pinned }),

  loadingConversations: false,
  loadingMessages: false,
  commandOpen: false,
  shortcutsOpen: false,
  findInFilesOpen: false,

  editingMessageId: null,
  permissionPrompt: null,
  permissionPromptsByConversation: {},
  permissionPromptQueue: {},
  questionPrompt: null,
  questionPromptsByConversation: {},

  /* Open file tabs (workspace panel) — empty until the user opens a file */
  openFiles: [],
  openFilesByProject: {},
  activeFileTab: null,
  activeFileTabByProject: {},
  dirtyFileTabs: [],

  /* File watch — enabled by default; the editor opens an EventSource on
     /api/workspace/watch while a file is open. The user can toggle this
     from the editor header (Eye / EyeOff button). */
  fileWatchEnabled: true,
  fileWatchConnected: false,

  /* Appearance — compiled defaults here so SSR and the first client render
     agree (no hydration mismatch). Stored values are applied by
     hydrateAppearance() in a layout effect before paint. */
  density: "comfortable",
  fontSize: DEFAULT_FONT_SIZE,
  conversationWidth: "default",
  lightThemeConfig: { ...DEFAULT_LIGHT_THEME },
  darkThemeConfig: { ...DEFAULT_DARK_THEME },
  language: DEFAULT_LANGUAGE,

  /* Context governance — default; stored values applied by hydrateAppearance(). */
  contextConfig: { ...DEFAULT_CONTEXT_CONFIG },

  /* Security, Privacy & Secret Redaction settings — defaults; stored values
     applied by hydrateAppearance(). */
  securitySettings: { ...DEFAULT_SECURITY_SETTINGS },

  /* Split editor — closed by default. The user opens it via the
     "Split editor" button in the editor header or the ⌘\ shortcut. */
  splitEditorOpen: false,
  splitEditorFile: null,
  splitEditorActive: "left",

  /* Context-trimmed indicator — null until the backend emits a
     `context_trimmed` SSE event for the active conversation. */
  contextTrimmed: null,
  compactionByConversation: {},
  runtimeContextWindows: {},
  activeRuntimeContextByConversation: {},
  preTurnCheckpointId: null,

  /* Recent commands (command palette) — empty until hydrateAppearance()
     restores them. The palette pushes a command id onto this list whenever
     the user runs a command. */
  recentCommands: [],

  /* Checkpoints */
  checkpoints: [],
  checkpointsLoading: false,

  /* Subagents (per active conversation) — empty until refreshed */
  subagents: [],
  subagentsById: {},
  subagentPartialsById: {},
  subagentsLoading: false,
  subagentsError: null,
  subagentsConversationId: null,
  activeSubagentId: null,
  checkpointCreating: false,

  /* Office generation — idle until the Office panel opens or edits a file */
  officeGenerating: false,
  officeLastPath: null,
  officeLastType: null,
  activeOfficePath: null,
  officeRefreshNonce: 0,

  /* Background commands — unhydrated until polled or pushed via SSE */
  backgroundCommands: {
    running: [],
    recentCompleted: [],
    hydrated: false,
    serverBootId: null,
  },

  /* Bulk-select */
  bulkSelectMode: false,
  selectedConversationIds: new Set<string>(),
  bulkDeleting: false,

  /* Workspaces (switcher) — empty until the first hydrate / switcher open. */
  workspaces: [],
  activeWorkspace: null,
  workspacesLoading: false,

  /* Git status — null until the first refresh succeeds (or sets isRepo=false). */
  gitStatus: null,
  gitStatusLoading: false,
  gitStatusError: null,

  /* Open-folder dialog request — false until the ProjectSelector
     sets it. The WorkspacePanel consumes it on mount. */
  openFolderDialogRequested: false,

  hydrateAppearance: () => {
    if (typeof window === "undefined") return;
    const language = loadLanguage();
    set({
      fileWatchEnabled: loadFileWatchEnabled(),
      density: loadDensity(),
      fontSize: loadFontSize(),
      conversationWidth: loadConversationWidth(),
      lightThemeConfig: loadLightThemeConfig(),
      darkThemeConfig: loadDarkThemeConfig(),
      language,
      contextConfig: loadContextConfig(),
      securitySettings: loadSecuritySettings(),
      recentCommands: loadRecentCommands(),
      systemPrompt: loadSystemPrompt(),
    });
    applyLanguageDocumentDir(language);
  },

  hydrate: async () => {
    if (hydrateInFlight) return hydrateInFlight;
    const run = (async () => {
      const savedLang = loadLanguage();
      if (savedLang !== get().language) {
        get().setLanguage(savedLang);
      } else {
        applyLanguageDocumentDir(get().language);
      }
      await get().refreshAuth();
      if (!get().currentUser) return;
      // Restore lazily-created conversations and unsent drafts from a previous
      // session before any component reads them.
      set({
        pendingConversations: loadPendingConversations(),
        composerDrafts: loadComposerDrafts(),
        queuedMessagesByConversation: loadQueuedMessages(),
      });
      // Critical path first: the shell needs conversations + providers to paint.
      // Everything else defers to idle so a cold SQLite DB (WAL setup +
      // first-boot migrate) isn't hit with a 10-way query stampede before
      // first paint.
      await Promise.all([
        get().refreshProviders(),
        get().refreshConversations(),
      ]);

      // Restore the last active conversation across refresh / hard refresh so
      // the user does not land on an empty chat screen when reloading.
      const savedConvId = loadActiveConversationId();
      if (savedConvId && !get().activeConversationId) {
        if (isPendingConversationId(savedConvId)) {
          if (get().pendingConversations.some((p) => p.id === savedConvId)) {
            await get().selectConversation(savedConvId);
          } else {
            saveActiveConversationId(null);
          }
        } else {
          await get().selectConversation(savedConvId);
        }
      }

      const deferred = () => {
        void get().refreshProviderKeys().catch(() => {});
        void get().refreshMcpServers().catch(() => {});
        void get().refreshPlugins().catch(() => {});
        void get().refreshSkills().catch(() => {});
        void get().refreshPresets().catch(() => {});
        void get().refreshWorkspaces().catch(() => {});
        void get().refreshGitStatus().catch(() => {});
        void get().refreshSecuritySettings().catch(() => {});
      };
      if (
        typeof window !== "undefined" &&
        typeof (window as unknown as { requestIdleCallback?: unknown }).requestIdleCallback === "function"
      ) {
        // Idle timeout so a saturated main thread can't starve the deferred
        // batch forever (same pattern as providers.tsx).
        window.requestIdleCallback(deferred, { timeout: 5000 });
      } else if (typeof window !== "undefined") {
        window.setTimeout(deferred, 0);
      } else {
        deferred();
      }

      // Cross-tab synchronization listener
      const ch = getTabSyncChannel();
      if (ch && !ch.onmessage) {
        ch.onmessage = (event) => {
          const type = event.data?.type;
          if (type === "refresh_conversations") {
            void get().refreshConversations().catch(() => {});
            // Another tab may have materialized a pending conversation — reload
            // ours so this tab doesn't re-create the same chat on send.
            set({ pendingConversations: loadPendingConversations() });
          }
          if (type === "refresh_plugins") void get().refreshPlugins().catch(() => {});
          if (type === "refresh_skills") void get().refreshSkills().catch(() => {});
          if (type === "refresh_mcp") void get().refreshMcpServers().catch(() => {});
          if (type === "refresh_integrations") {
            void get().refreshMcpServers().catch(() => {});
            void get().refreshPlugins().catch(() => {});
            void get().refreshSkills().catch(() => {});
          }
          if (type === "refresh_workspaces") void get().refreshWorkspaces().catch(() => {});
        };
      }
      // Desktop: fetch active workspace root via Tauri.
      // NOTE: workspaces load in the deferred batch above, so on a cold boot
      // activeWorkspace may still be null here and this is a no-op — the
      // workspaces refresh carries the server-side rootDir instead. This only
      // patches the warm-boot case where the store already has an active id.
      if (isTauri()) {
        const activeWs = get().activeWorkspace;
        if (activeWs?.id) {
          getWorkspaceRoot(activeWs.id)
            .then((rootDir) => {
              if (rootDir) {
                set((s) => ({
                  workspaces: s.workspaces.map((w) =>
                    w.id === activeWs.id ? { ...w, rootDir } : w
                  ),
                  activeWorkspace: s.activeWorkspace?.id === activeWs.id
                    ? { ...s.activeWorkspace!, rootDir }
                    : s.activeWorkspace,
                }));
              }
            })
            .catch(() => {});
        }
      }
    })();
    hydrateInFlight = run;
    try {
      await run;
    } finally {
      if (hydrateInFlight === run) {
        hydrateInFlight = null;
      }
    }
  },

  refreshAuth: async () => {
    try {
      const data = await apiGet<{ user: UserDTO | null }>("/api/auth/me");
      const user = data?.user ?? DEFAULT_LOCAL_USER;
      set({ currentUser: user, authChecked: true, authLoading: false });
    } catch (e) {
      console.warn("[store] refreshAuth failed, using local fallback", e instanceof Error ? e.message : e);
      set({ currentUser: DEFAULT_LOCAL_USER, authChecked: true, authLoading: false });
    }
  },

  logout: async () => {
    // Settle any pending permission approvals server-side (deny) before
    // dropping the cards, so awaiting closures don't hang forever across a
    // re-login.
    const pendingPrompts = [
      ...Object.values(get().permissionPromptsByConversation),
      ...Object.values(get().permissionPromptQueue).flat(),
    ];
    for (const p of pendingPrompts) {
      void get().resolvePermissionPrompt(p.id, "deny");
    }
    const singlePrompt = get().permissionPrompt;
    if (singlePrompt && !pendingPrompts.some((p) => p.id === singlePrompt.id)) {
      void get().resolvePermissionPrompt(singlePrompt.id, "deny");
    }
    set({
      conversations: [],
      messages: [],
      activeConversationId: null,
      providerKeys: [],
      mcpServers: [],
      plugins: [],
      skills: [],
      agentPresets: [],
      // Clear bulk-select on logout
      bulkSelectMode: false,
      selectedConversationIds: new Set<string>(),
      bulkDeleting: false,
      // Close ephemeral overlays so they don't survive a re-login.
      findInFilesOpen: false,

      // Close open file tabs on logout
      openFiles: [],
      openFilesByProject: {},
      activeFileTab: null,
      activeFileTabByProject: {},
      // Reset split editor on logout
      splitEditorOpen: false,
      splitEditorFile: null,
      splitEditorActive: "left",
      // Reset file-watch connection state
      fileWatchConnected: false,
      // Clear the context-trimmed indicator so the next user starts fresh.
      contextTrimmed: null,
      // Clear the recent-commands list so the next user starts fresh.
      recentCommands: [],
      // Clear checkpoints so the next user starts clean.
      checkpoints: [],
      // Clear background task states on logout
      subagents: [],
      subagentsById: {},
      subagentPartialsById: {},
      subagentsConversationId: null,
      subagentsError: null,
      checkpointCreating: false,
      browserAgentActive: false,
      browserActivity: {
        active: false,
        source: null,
        tool: null,
        url: null,
        conversationId: null,
      },
      browserActivityTrails: {},
      browserActivityRunIds: {},
      lastBrowserActivityScope: null,
      browserAgentScopes: {},
      chatLayoutMode: "normal",
      preBrowserLayout: null,
      userPinnedChatLayout: false,
      browserAutoFocusDismissed: false,
      chatPeekOpen: false,
      editorCursor: null,
      officeGenerating: false,
      officeLastPath: null,
      officeLastType: null,
      activeOfficePath: null,
      preTurnCheckpointId: null,
      backgroundCommands: {
        running: [],
        recentCompleted: [],
        hydrated: false,
        serverBootId: null,
      },
      // Clear workspaces and git status
      workspaces: [],
      activeWorkspace: null,
      workspacesLoading: false,
      gitStatus: null,
      gitStatusLoading: false,
      gitStatusError: null,
      // Clear pending open-folder dialog requests
      openFolderDialogRequested: false,

      // Clear per-conversation caches and streaming state so no data from
      // the previous session leaks into the next one.
      messagesByConversation: {},
      streamingStateByConversation: {},
      artifactsList: [],
      activeArtifactPath: null,
      artifactsByConversation: {},
      activeArtifactByConversation: {},
      rightPanelTabByConversation: {},
      openDockTabs: [createDockTabForPanel("files")],
      activeDockTabId: panelDockTabId("files"),
      dockProjectTabsByProject: {},
      dockActiveProjectTabByProject: {},
      dockConvTabsByConversation: {},
      dockActiveConvTabByConversation: {},
      activeTodosByConversation: {},
      queuedAnsweredByConversation: {},
      queuedMessagesByConversation: {},
      compactionByConversation: {},
      activeRuntimeContextByConversation: {},
      // Drop lazy conversations and unsent drafts from the previous session.
      pendingConversations: [],
      composerDrafts: {},
      isStreaming: false,
      streamingMessageId: null,
      // Drop any pending permission/question prompts.
      permissionPrompt: null,
      permissionPromptsByConversation: {},
      permissionPromptQueue: {},
      questionPrompt: null,
      questionPromptsByConversation: {},
      // Reset composer + message-edit state.
      composerDraft: "",
      editingMessageId: null,
      rateLimitRetry: null,
      streamError: null,
    });
    try {
      window.localStorage.removeItem(PENDING_CONVERSATIONS_KEY);
      window.localStorage.removeItem(COMPOSER_DRAFTS_KEY);
      window.localStorage.removeItem(ACTIVE_CONVERSATION_KEY);
      window.localStorage.removeItem(QUEUED_MESSAGES_KEY);
    } catch {}
    seenOnServerIdsByConv.clear();
    conversationMutationSeq.clear();
    conversationSnapshotInFlight.clear();
    cancelledQueueIds.clear();
  },

  refreshWorkspaces: async () => {
    set({ workspacesLoading: true });
    try {
      // Fetch active workspace and workspace list in parallel
      const [infoRes, listRes] = await Promise.all([
        apiGet<{ workspace: { id: string; name: string; isActive?: boolean; rootDir?: string } | null }>(
          "/api/workspace",
        ).catch(() => null),
        apiPost<{ workspaces: Array<{ id: string; name: string; isActive?: boolean; updatedAt?: string; rootDir?: string }> }>(
          "/api/workspace",
          { action: "list" },
        ).catch(() => null),
      ]);
      const active = infoRes?.workspace ?? null;
      const list: WorkspaceListItem[] = (listRes?.workspaces ?? []).map((w) => ({
        id: w.id,
        name: w.name,
        isActive: active ? w.id === active.id : !!w.isActive,
        updatedAt: w.updatedAt,
        rootDir: w.rootDir,
      }));
      // If the active workspace isn't in the list (race), append it.
      const activeItem: WorkspaceListItem | null = active
        ? list.find((w) => w.id === active.id) ?? {
            id: active.id,
            name: active.name,
            isActive: true,
            rootDir: active.rootDir,
          }
        : list.find((w) => w.isActive) ?? null;
      set({ workspaces: list, activeWorkspace: activeItem, workspacesLoading: false });
    } catch (e) {
      console.warn("[HermOS] refreshWorkspaces failed:", e);
      set({ workspacesLoading: false });
    }
  },

  switchWorkspace: async (workspaceId, name, opts) => {
    // Switch workspace with fallback to open-by-name on 404/405
    let switched = false;
    let rootDir: string | undefined;
    try {
      const res = await apiPost<{ workspace: { id: string; name: string; isActive: boolean; rootDir?: string } }>("/api/workspace/switch", { workspaceId });
      switched = true;
      rootDir = res.workspace?.rootDir;
    } catch (e) {
      if (e instanceof ApiRequestError && (e.status === 404 || e.status === 405)) {
        let fallbackName = name;
        if (!fallbackName) {
          const w = get().workspaces.find((x) => x.id === workspaceId);
          if (!w) return false;
          fallbackName = w.name;
        }
        try {
          const res = await apiPost<{ workspace: { id: string; name: string; isActive: boolean; rootDir?: string } }>("/api/workspace", { action: "open", name: fallbackName });
          switched = true;
          rootDir = res.workspace?.rootDir;
        } catch {
          switched = false;
        }
      } else {
        switched = false;
      }
    }
    if (switched) {
      const s = get();
      const prevId = s.selectedProjectId;
      const updatedOpenFilesByProject = prevId
        ? { ...s.openFilesByProject, [prevId]: s.openFiles }
        : s.openFilesByProject;
      const updatedActiveFileTabByProject = prevId
        ? { ...s.activeFileTabByProject, [prevId]: s.activeFileTab }
        : s.activeFileTabByProject;

      // Restore target project's open files and active file tab
      const targetFiles = updatedOpenFilesByProject[workspaceId] ?? [];
      const savedTab = updatedActiveFileTabByProject[workspaceId] ?? null;
      const targetTab =
        targetFiles.length > 0
          ? savedTab && targetFiles.includes(savedTab)
            ? savedTab
            : targetFiles[0]
          : null;
      const targetWorkspace = s.workspaces.find((w) => w.id === workspaceId);
      const persistedDock = persistDockToScopeMaps(s);
      const hasSavedProjectTabs = Object.prototype.hasOwnProperty.call(
        persistedDock.dockProjectTabsByProject,
        workspaceId,
      );
      const targetProjectDockTabs = hasSavedProjectTabs
        ? persistedDock.dockProjectTabsByProject[workspaceId]
        : [createDockTabForPanel("files")];
      const currentConvDockTabs = s.openDockTabs.filter((t) => t.scope === "conversation");
      const mergedDockTabs = mergeScopedDockTabs(targetProjectDockTabs, currentConvDockTabs);
      const savedProjDockActive = persistedDock.dockActiveProjectTabByProject[workspaceId] ?? null;
      const nextActiveDockId =
        savedProjDockActive && mergedDockTabs.some((t) => t.id === savedProjDockActive)
          ? savedProjDockActive
          : s.activeDockTabId &&
              (s.activeDockTabId === LAUNCHER_TAB_ID || mergedDockTabs.some((t) => t.id === s.activeDockTabId))
            ? s.activeDockTabId
            : (mergedDockTabs[0]?.id ?? LAUNCHER_TAB_ID);
      const nextActiveDockTab =
        nextActiveDockId && nextActiveDockId !== LAUNCHER_TAB_ID
          ? mergedDockTabs.find((t) => t.id === nextActiveDockId)
          : undefined;
      set((cur) => ({
        workspaces: cur.workspaces.map((w) => ({
          ...w,
          isActive: w.id === workspaceId,
        })),
        activeWorkspace: targetWorkspace ? { ...targetWorkspace, rootDir } : cur.activeWorkspace,
        selectedProjectId: workspaceId,
        openFilesByProject: updatedOpenFilesByProject,
        activeFileTabByProject: updatedActiveFileTabByProject,
        openFiles: targetFiles,
        activeFileTab: targetTab,
        gitStatus: null,
        gitStatusError: null,
        activeOfficePath: null,
        openDockTabs: mergedDockTabs,
        activeDockTabId: nextActiveDockId,
        ...(nextActiveDockTab
          ? { rightPanelTab: tabToRightPanelTab(nextActiveDockTab, cur.rightPanelTab) }
          : {}),
        dockProjectTabsByProject: persistedDock.dockProjectTabsByProject,
        dockActiveProjectTabByProject: persistedDock.dockActiveProjectTabByProject,
        dockConvTabsByConversation: persistedDock.dockConvTabsByConversation,
        dockActiveConvTabByConversation: persistedDock.dockActiveConvTabByConversation,
      }));
      const convs = get().conversations;
      const activeId = get().activeConversationId;
      const activePending = isPendingConversationId(activeId)
        ? get().pendingConversations.find((p) => p.id === activeId)
        : undefined;
      // The active pending chat already belongs to the target workspace —
      // keep it (and its unsent draft) instead of rebinding.
      if (!(activePending && activePending.workspaceId === workspaceId)) {
        const localActive = activeId ? convs.find((c) => c.id === activeId) : undefined;
        // Resolve active conversation workspace binding server-side if not in
        // memory. Pending ids have no DB row — skip the lookup for them.
        let activeConv = localActive;
        if (!localActive && activeId && !activePending) {
          try {
            const data = await apiGet<{ conversation: ConversationDTO }>(
              `/api/conversations/${encodeURIComponent(activeId)}`,
            );
            activeConv = data?.conversation ?? undefined;
          } catch {
            // Server error — treat as unattached (falls through below).
          }
        }
        if (!activeConv || activeConv.workspaceId !== workspaceId) {
          if (opts?.skipAutoSelectConversation) {
            // Caller will bind active conversation directly
          } else {
            // Bind most recently updated conversation for this workspace
            let matchingConv = convs.find((c) => c.workspaceId === workspaceId);
            if (!matchingConv) {
              try {
                const data = await apiGet<{ conversations: ConversationDTO[] }>(
                  "/api/conversations",
                  { query: { workspaceId, limit: "1" } },
                );
                matchingConv = data?.conversations?.[0];
              } catch {
                // Server error — fall through to createConversation below.
              }
            }
            if (matchingConv) {
              void get().selectConversation(matchingConv.id);
            } else {
              // No conversation for this workspace yet — bind a lazily-created
              // pending one instead of writing an empty row to the DB. It only
              // materializes once the user actually sends a message.
              void get()
                .createConversation({ workspaceId })
                .then((created) => {
                  if (!created) set({ activeConversationId: null, messages: [] });
                });
            }
          }
        }
      }
      void get().refreshWorkspaces();
      void get().refreshGitStatus();
    }
    return switched;
  },

  renameWorkspace: async (workspaceId, newName) => {
    try {
      const res = await apiPost<{ workspace: WorkspaceListItem }>("/api/workspace", {
        action: "rename", workspaceId, newName,
      });
      const updated = res.workspace;
      set((s) => ({
        workspaces: s.workspaces.map((w) => w.id === workspaceId ? { ...w, name: updated.name } : w),
        activeWorkspace: s.activeWorkspace?.id === workspaceId ? { ...s.activeWorkspace, name: updated.name } : s.activeWorkspace,
      }));
      return true;
    } catch (e) {
      console.warn("[HermOS] renameWorkspace failed:", e);
      return false;
    }
  },

  deleteWorkspace: async (workspaceId) => {
    try {
      await apiPost("/api/workspace", { action: "delete", workspaceId });
      const s = get();
      const isActive = s.activeWorkspace?.id === workspaceId;
      set((s) => {
        const { [workspaceId]: _tab, ...restTabs } = s.activeFileTabByProject;
        const { [workspaceId]: _files, ...restFiles } = s.openFilesByProject;
        return {
          workspaces: s.workspaces.filter((w) => w.id !== workspaceId),
          activeWorkspace: s.activeWorkspace?.id === workspaceId ? null : s.activeWorkspace,
          selectedProjectId: s.selectedProjectId === workspaceId ? null : s.selectedProjectId,
          activeFileTabByProject: restTabs,
          openFilesByProject: restFiles,
          activeOfficePath: isActive ? null : s.activeOfficePath,
        };
      });
      if (isActive) {
        void get().refreshWorkspaces();
      }
      return true;
    } catch (e) {
      console.warn("[HermOS] deleteWorkspace failed:", e);
      return false;
    }
  },

  refreshGitStatus: async () => {
    if (gitRefreshInFlight) {
      gitRefreshQueued = true;
      return gitRefreshInFlight;
    }

    const execute = async (): Promise<void> => {
      set({ gitStatusLoading: true });
      try {
        const data = await apiGet<{ isRepo: boolean; status: ServerGitStatus | null }>(
          "/api/git/status",
        );
        const status = data?.status ?? null;
        // Merge isRepo into the status object so the panel can check it.
        const merged = data?.isRepo
          ? (status ? { ...status, isRepo: true } : null)
          : { isRepo: false };
        set({
          gitStatus: merged,
          gitStatusLoading: false,
          gitStatusError: null,
        });
      } catch (e) {
        // Graceful fallback when git endpoints are unavailable (404/405)
        if (e instanceof ApiRequestError && (e.status === 404 || e.status === 405)) {
          set({
            gitStatus: null,
            gitStatusLoading: false,
            gitStatusError: "Git unavailable",
          });
        } else {
          set({
            gitStatus: null,
            gitStatusLoading: false,
            gitStatusError: e instanceof ApiRequestError ? e.message : "Failed to load git status",
          });
        }
      }
    };

    const run = (async () => {
      try {
        await execute();
        while (gitRefreshQueued) {
          gitRefreshQueued = false;
          await execute();
        }
      } finally {
        gitRefreshInFlight = null;
        gitRefreshQueued = false;
      }
    })();

    gitRefreshInFlight = run;
    return run;
  },

  requestOpenFolderDialog: () => set({ openFolderDialogRequested: true }),
  clearOpenFolderDialogRequest: () => set({ openFolderDialogRequested: false }),

  refreshProviders: async () => {
    try {
      const data = await apiGet<{ providers: ProviderInfo[] }>("/api/providers");
      set({ providers: data?.providers ?? [] });
    } catch (e) {
      console.error("[store] refreshProviders failed:", e);
    }
  },

  refreshProviderKeys: async () => {
    try {
      const data = await apiGet<{ keys: ProviderKeyDTO[] }>("/api/providers/keys");
      set({ providerKeys: data?.keys ?? [] });
    } catch (e) {
      console.warn("[HermOS] refreshProviderKeys failed:", e);
    }
  },

  refreshConversations: async () => {
    set({ loadingConversations: true });
    try {
      let data: { conversations: ConversationDTO[] } | undefined;
      try {
        data = await apiGet<{ conversations: ConversationDTO[] }>("/api/conversations");
      } catch {
        // Retry once after a brief pause in case a reload/hard-refresh raced
        // with server warmup or connection reset.
        await new Promise((r) => setTimeout(r, 80));
        data = await apiGet<{ conversations: ConversationDTO[] }>("/api/conversations");
      }
      const convs = data?.conversations ?? [];
      const runningPatch: Record<string, { isStreaming: boolean; streamingMessageId: string | null }> = {};
      for (const c of convs) {
        if (c.isAgentRunning) {
          runningPatch[c.id] = {
            isStreaming: true,
            streamingMessageId: get().streamingStateByConversation[c.id]?.streamingMessageId ?? null,
          };
        }
      }
      set((s) => ({
        conversations: convs,
        loadingConversations: false,
        streamingStateByConversation: {
          ...s.streamingStateByConversation,
          ...runningPatch,
        },
        isStreaming: s.activeConversationId && runningPatch[s.activeConversationId] ? true : s.isStreaming,
      }));
    } catch (e) {
      console.warn("[HermOS] refreshConversations failed:", e);
      set({ loadingConversations: false });
    }
  },

  refreshMessages: async (conversationId: string) => {
    const startMutationSeq = getConversationMutationSeq(conversationId);
    if (get().activeConversationId === conversationId) {
      set({ loadingMessages: true });
    }
    try {
      // The backend returns the full conversation with messages embedded.
      const data = await fetchConversationSnapshot(conversationId);
      // If an undo/edit/cancel mutated this conversation while the snapshot GET
      // was in-flight, drop the stale response so it can never clobber local state.
      if (getConversationMutationSeq(conversationId) !== startMutationSeq) {
        if (get().activeConversationId === conversationId) {
          set({ loadingMessages: false });
        }
        return;
      }
      const isRunning = data?.conversation?.isAgentRunning ?? false;
      const curStreamingState = get().streamingStateByConversation[conversationId];
      if (isRunning && !curStreamingState?.isStreaming) {
        get().setStreaming(true, conversationId);
      } else if (!isRunning && curStreamingState?.isStreaming && !curStreamingState?.streamingMessageId) {
        get().setStreaming(false, conversationId);
      }
      // Drop tombstoned ids: a fetch started before an undo finished still
      // carries the just-deleted rows — without this they resurrect as
      // duplicates the moment the stale response resolves.
      const rawServerList = data?.conversation?.messages ?? [];
      let seenOnServer = seenOnServerIdsByConv.get(conversationId);
      if (!seenOnServer) {
        seenOnServer = new Set<string>();
        seenOnServerIdsByConv.set(conversationId, seenOnServer);
      }
      const prevSeenOnServer = new Set(seenOnServer);
      for (const sm of rawServerList) seenOnServer.add(sm.id);
      const list = rawServerList.filter(
        (m) => m.role !== "tool" && !isUndoneMessage(conversationId, m.id),
      );
      // Restore assistant live tool calls from persisted data
      const withToolCalls = list.map((m) => {
        const msg: UIMessage = { ...m, streaming: false };
        if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
          msg.liveToolCalls = m.toolCalls.map((tc: any) => {
            let parsedArgs = tc.args;
            let argsStr = "";
            if (typeof tc.args === "string") {
              argsStr = tc.args;
              try {
                parsedArgs = JSON.parse(tc.args);
              } catch {
                parsedArgs = {};
              }
            } else if (tc.args && typeof tc.args === "object") {
              parsedArgs = tc.args;
              argsStr = JSON.stringify(tc.args);
            } else {
              argsStr = JSON.stringify(tc.args ?? {});
              parsedArgs = tc.args ?? {};
            }
            return {
              id: tc.id || `tc-${Math.random()}`,
              name: tc.name,
              args: argsStr,
              parsedArgs,
              // Server status is free-form: preserve the LiveToolCall states,
              // surface explicit cancellation as error (never as completed),
              // default everything else (incl. undefined) to done.
              status: (tc.status === "running" || tc.status === "error"
                ? tc.status
                : tc.status === "cancelled" || tc.status === "canceled"
                  ? "error"
                  : "done") as LiveToolCall["status"],
              result: tc.result,
            };
          });
        }
        return msg;
      });

      let insertedConv = false;
      set((s) => {
        const existing = s.messagesByConversation[conversationId] ?? (conversationId === s.activeConversationId ? s.messages : []);
        const seen = new Set<string>();
        const merged: UIMessage[] = [];

        const localByServerId = new Map(existing.map((e) => [e.id, e]));
        const matchedLocalIds = new Set<string>();

        const localAssistantMsgs = existing.filter((e) => e.role === "assistant" && e.liveToolCalls?.length);

        for (const m of withToolCalls) {
          if (seen.has(m.id)) continue;
          seen.add(m.id);
          let local = localByServerId.get(m.id);
          
          if (!local && m.role === "assistant") {
            // Match assistant message by matching tool call ID or position
            local = localAssistantMsgs.find(
              (l) => !matchedLocalIds.has(l.id) && l.liveToolCalls?.some((ltc) => m.toolCalls?.some((stc) => stc.id === ltc.id))
            );
          }

          if (local) {
            matchedLocalIds.add(local.id);
            // Merge liveToolCalls: preserve all local liveToolCalls and their details/results without dropping any
            const serverTcMap = new Map((m.liveToolCalls || []).map((t) => [t.id, t]));
            const mergedTc: LiveToolCall[] = [];
            const seenTcIds = new Set<string>();

            // Preserve all local tool calls in their original chronological order, updating with server results if available
            if (local.liveToolCalls && local.liveToolCalls.length > 0) {
              for (const ltc of local.liveToolCalls) {
                seenTcIds.add(ltc.id);
                const stc = serverTcMap.get(ltc.id);
                if (stc) {
                  mergedTc.push({
                    ...stc,
                    ...ltc,
                    result: ltc.result !== undefined ? ltc.result : stc.result,
                    status: ltc.status !== "running" ? ltc.status : (stc.status ?? ltc.status),
                    // Precedence: non-empty local args win (streamed deltas are
                    // freshest); empty-string local ("") falls back to server
                    // args. Explicit length check — `||` would also work but
                    // hides the empty-string intent.
                    args: ltc.args !== undefined && ltc.args !== "" ? ltc.args : (stc.args ?? ltc.args),
                    parsedArgs: ltc.parsedArgs ?? stc.parsedArgs,
                  });
                } else {
                  mergedTc.push(ltc);
                }
              }
            }

            // Append any server tool calls not yet present locally
            if (m.liveToolCalls && m.liveToolCalls.length > 0) {
              for (const stc of m.liveToolCalls) {
                if (!seenTcIds.has(stc.id)) {
                  seenTcIds.add(stc.id);
                  mergedTc.push(stc);
                }
              }
            }
            const mergedLive = mergedTc.length > 0 ? mergedTc : (local.liveToolCalls ?? m.liveToolCalls);
            merged.push({
              ...m,
              content: (m.content && m.content.trim().length > 0) ? m.content : (local.content || m.content),
              thinking: (m.thinking && m.thinking.trim().length > 0) ? m.thinking : (local.thinking ?? m.thinking),
              streaming: local.streaming ?? false,
              segments: (local.segments && local.segments.length > 0) ? local.segments : (m.segments ?? local.segments),
              // The DB default is 0 for rows written without a measured run
              // time; keep the client-measured value instead of clobbering it
              // (otherwise completed turns relabel to "Worked for 0ms").
              latencyMs: (m.latencyMs ?? 0) > 0 ? m.latencyMs : local.latencyMs,
              liveToolCalls: toolCallsEquivalent(mergedLive, local.liveToolCalls)
                ? local.liveToolCalls
                : mergedLive,
            });
          } else if (m.role === "user") {
            // Match local user message by content to preserve local state
            const localUser = existing.find(
              (e) =>
                e.role === "user" &&
                e.content === m.content &&
                !matchedLocalIds.has(e.id),
            );
            if (localUser) {
              matchedLocalIds.add(localUser.id);
              // Use the server id for stable keying, but keep local state.
              merged.push({ ...localUser, id: m.id });
            } else {
              merged.push(m);
            }
          } else {
            merged.push(m);
          }
        }
        // Preserve local-only messages not yet persisted — except tombstoned
        // ones or rows previously seen from the server that were deleted
        // server-side (undo/edit/cancel in another tab or request).
        for (const local of existing) {
          if (
            !seen.has(local.id) &&
            !matchedLocalIds.has(local.id) &&
            !isUndoneMessage(conversationId, local.id) &&
            (local.streaming || !prevSeenOnServer.has(local.id))
          ) {
            merged.push(local);
          }
        }
        const detectedArtifacts: string[] = [];
        for (const m of merged) {
          const calls: any[] = [];
          if (Array.isArray(m.liveToolCalls)) calls.push(...m.liveToolCalls);
          if (Array.isArray(m.toolCalls)) calls.push(...m.toolCalls);
          else if (typeof m.toolCalls === "string") {
            try {
              const parsed = JSON.parse(m.toolCalls);
              if (Array.isArray(parsed)) calls.push(...parsed);
            } catch {}
          }
          for (const tc of calls) {
            const isArtifactCreateOrWrite = tc.name === "create_artifact" || tc.name === "write_file" || tc.name === "write_to_file";
            const isArtifactEdit = tc.name === "edit_file" || tc.name === "multi_edit";
            const r = typeof tc.result === "object" && tc.result ? (tc.result as Record<string, unknown>) : undefined;
            const args = typeof tc.args === "object" && tc.args ? tc.args : (tc.parsedArgs ?? {});
            const pathVal = (r?.path ?? args?.path ?? args?.targetFile ?? args?.TargetFile ?? r?.targetFile ?? "") as string;
            const isArtifactEditHit = isArtifactEdit && r?.isArtifact === true && !!pathVal;
            if (
              (isArtifactCreateOrWrite && pathVal && (pathVal.endsWith(".md") || pathVal.endsWith(".markdown") || pathVal.includes("artifact") || pathVal.includes("implementation_plan") || pathVal.includes("walkthrough"))) ||
              isArtifactEditHit
            ) {
              detectedArtifacts.push(pathVal);
            }
          }
        }

        const currentConvArtifacts = s.artifactsByConversation[conversationId] ?? [];
        const mergedArtifacts = Array.from(new Set([...currentConvArtifacts, ...detectedArtifacts]));

        // Prune queued items that now have a real assistant response after them
        // (or were dropped from the server transcript once settled).
        const currentQueued = s.queuedMessagesByConversation[conversationId] ?? [];
        const remainingQueued = currentQueued.filter((q) => {
          if (isUndoneMessage(conversationId, q.id)) return false;
          if (hasRealAssistantResponseAfter(merged, q.id)) return false;
          if (!isRunning && !seen.has(q.id)) {
            const ageMs = Date.now() - (Date.parse(q.createdAt) || 0);
            if (ageMs > 10_000) return false;
          }
          return true;
        });
        const queuedChanged = remainingQueued.length !== currentQueued.length;

        const patch: Partial<AppState> = {
          messagesByConversation: {
            ...s.messagesByConversation,
            [conversationId]: merged,
          },
          artifactsByConversation: {
            ...s.artifactsByConversation,
            [conversationId]: mergedArtifacts,
          },
          ...(queuedChanged
            ? {
                queuedMessagesByConversation:
                  remainingQueued.length > 0
                    ? { ...s.queuedMessagesByConversation, [conversationId]: remainingQueued }
                    : (() => {
                        const { [conversationId]: _q, ...rest } = s.queuedMessagesByConversation;
                        return rest;
                      })(),
              }
            : {}),
        };

        if (data?.conversation && !s.conversations.some((c) => c.id === conversationId)) {
          const { messages: _loadedMsgs, ...convMeta } = data.conversation;
          patch.conversations = [convMeta, ...s.conversations];
          insertedConv = true;
        }

        if (conversationId === s.activeConversationId) {
          patch.loadingMessages = false;
          patch.messages = merged;
          patch.artifactsList = mergedArtifacts;
          const currentActive = s.activeArtifactByConversation[conversationId];
          const nextActive = currentActive && mergedArtifacts.includes(currentActive)
            ? currentActive
            : (mergedArtifacts[0] ?? null);
          patch.activeArtifactPath = nextActive;
          patch.activeArtifactByConversation = {
            ...s.activeArtifactByConversation,
            [conversationId]: nextActive,
          };
        }

        return patch;
      });
      if (insertedConv && conversationId === get().activeConversationId) {
        get().syncSelectionFromActive();
      }
      saveQueuedMessages(get().queuedMessagesByConversation);
    } catch (e) {
      console.warn("[HermOS] refreshMessages failed for", conversationId, ":", e);
      if (e instanceof ApiRequestError && e.status === 404) {
        if (loadActiveConversationId() === conversationId) {
          saveActiveConversationId(null);
        }
        set((s) => ({
          ...(conversationId === s.activeConversationId
            ? { activeConversationId: null, messages: [], loadingMessages: false }
            : {}),
        }));
        return;
      }
      set((s) => ({
        ...(conversationId === s.activeConversationId ? { loadingMessages: false } : {}),
        messagesByConversation: {
          ...s.messagesByConversation,
          [conversationId]: s.messagesByConversation[conversationId] ?? (conversationId === s.activeConversationId ? s.messages : []),
        },
      }));
    }
  },

  refreshMcpServers: async () => {
    try {
      const data = await apiGet<{ servers: McpServerDTO[] }>("/api/mcp/servers");
      set({ mcpServers: data?.servers ?? [] });
    } catch (e) {
      console.error("[store] refreshMcpServers failed:", e);
    }
  },

  refreshPlugins: async () => {
    try {
      const data = await apiGet<{ plugins: PluginDTO[] }>("/api/plugins");
      // Filter plugins and exclude internal system rows
      set({ plugins: (data?.plugins ?? []).filter((p) => p.type === "plugin" && !p.name.startsWith("__")) });
    } catch (e) {
      console.error("[store] refreshPlugins failed:", e);
    }
  },

  refreshSkills: async () => {
    try {
      const data = await apiGet<{ skills?: PluginDTO[]; plugins?: PluginDTO[] }>("/api/skills");
      const raw = data?.skills ?? data?.plugins ?? [];
      set({
        skills: raw.filter(
          (p) => (p.type === "skill" || data?.skills !== undefined) && !p.name.startsWith("__"),
        ),
      });
    } catch (e) {
      console.error("[store] refreshSkills failed:", e);
    }
  },

  refreshPresets: async () => {
    try {
      const data = await apiGet<{ presets: AgentPresetDTO[] }>("/api/agents/presets");
      set({ agentPresets: data?.presets ?? [] });
    } catch (e) {
      console.error("[store] refreshPresets failed:", e);
    }
  },

  selectConversation: async (id: string) => {
    const mySeq = ++selectConversationSeq;
    const prevId = get().activeConversationId;
    const prevDraft = get().composerDraft;

    // Cache previous conversation messages and streaming state
    if (prevId && prevId !== id) {
      set((s) => ({
        messagesByConversation: {
          ...s.messagesByConversation,
          [prevId]: s.messages,
        },
        streamingStateByConversation: {
          ...s.streamingStateByConversation,
          [prevId]: {
            isStreaming: s.isStreaming,
            streamingMessageId: s.streamingMessageId,
          },
        },
        artifactsByConversation: {
          ...s.artifactsByConversation,
          [prevId]: s.artifactsList,
        },
        activeArtifactByConversation: {
          ...s.activeArtifactByConversation,
          [prevId]: s.activeArtifactPath,
        },
        rightPanelTabByConversation: {
          ...s.rightPanelTabByConversation,
          [prevId]: s.rightPanelTab,
        },
      }));
    }

    // Stash the unsent draft and leaving conversation dock tabs when switching conversations
    if (prevId !== id) {
      set((s) => {
        const drafts = { ...s.composerDrafts, [prevId ?? FRESH_DRAFT_KEY]: prevDraft };
        const persistedDock = persistDockToScopeMaps(s);
        return {
          composerDrafts: drafts,
          chatLayoutMode: "normal",
          chatPeekOpen: false,
          preBrowserLayout: null,
          userPinnedChatLayout: false,
          browserAutoFocusDismissed: false,
          dockProjectTabsByProject: persistedDock.dockProjectTabsByProject,
          dockActiveProjectTabByProject: persistedDock.dockActiveProjectTabByProject,
          dockConvTabsByConversation: persistedDock.dockConvTabsByConversation,
          dockActiveConvTabByConversation: persistedDock.dockActiveConvTabByConversation,
        };
      });
      saveComposerDrafts(get().composerDrafts);
    }

    // Pending conversations have no DB row — restore their draft locally and
    // skip every server round-trip.
    if (isPendingConversationId(id)) {
      const targetWsId = get().pendingConversations.find((p) => p.id === id)?.workspaceId;
      if (targetWsId && targetWsId !== get().selectedProjectId) {
        await get().switchWorkspace(targetWsId, undefined, { skipAutoSelectConversation: true });
        if (selectConversationSeq !== mySeq) return;
      }
      // Adopt text typed while no conversation existed at all, so clicking
      // "New conversation" after typing in a fresh session brings the text back.
      let draft = get().composerDrafts[id] ?? "";
      if (!draft.trim()) {
        const adoptFresh = get().pendingConversations.find((p) => p.id === id)?.adoptFresh;
        if (adoptFresh !== false) {
          const fresh = get().composerDrafts[FRESH_DRAFT_KEY] ?? "";
          if (fresh.trim()) {
            draft = fresh;
            set((s) => {
              const { [FRESH_DRAFT_KEY]: _f, ...rest } = s.composerDrafts;
              return { composerDrafts: rest };
            });
            saveComposerDrafts(get().composerDrafts);
          }
        }
      }
      const curState = get();
      const savedTab = curState.rightPanelTabByConversation[id];
      const nextTab = savedTab ?? curState.rightPanelTab;
      const dockRestored = restoreConversationDockState(curState, id, nextTab, savedTab);
      set({
        activeConversationId: id,
        contextTrimmed: null,
        preTurnCheckpointId: null,
        activeSubagentId: null,
        subagents: [],
        subagentsById: {},
        subagentPartialsById: {},
        subagentsConversationId: id,
        rateLimitRetry: null,
        editingMessageId: null,
        messages: [],
        isStreaming: false,
        streamingMessageId: null,
        permissionPrompt: null,
        questionPrompt: null,
        composerDraft: draft,
        artifactsList: [],
        activeArtifactPath: null,
        ...dockRestored,
      });
      saveActiveConversationId(id);
      return;
    }

    // Switch project if target conversation belongs to a different workspace
    const targetConv = get().conversations.find((c) => c.id === id);
    const targetWsId = targetConv?.workspaceId;
    if (targetWsId && targetWsId !== get().selectedProjectId) {
      await get().switchWorkspace(targetWsId, undefined, { skipAutoSelectConversation: true });
      if (selectConversationSeq !== mySeq) return;
    }

    set({ activeConversationId: id });
    saveActiveConversationId(id);
    // Reset conversation-scoped transient state
    set({
      contextTrimmed: null,
      preTurnCheckpointId: null,
      activeSubagentId: null,
      rateLimitRetry: null,
      editingMessageId: null,
    });

    const curState = get();
    const cached = curState.messagesByConversation[id];
    const streamingState = curState.streamingStateByConversation[id];
    const convArtifacts = curState.artifactsByConversation[id] ?? [];
    const convActiveArtifact = curState.activeArtifactByConversation[id] ?? (convArtifacts[0] ?? null);
    const savedTab = curState.rightPanelTabByConversation[id];
    const nextTab = savedTab ?? curState.rightPanelTab;
    const dockRestored = restoreConversationDockState(curState, id, nextTab, savedTab);
    set({
      messages: cached ?? [],
      isStreaming: streamingState?.isStreaming ?? false,
      streamingMessageId: streamingState?.streamingMessageId ?? null,
      composerDraft: curState.composerDrafts[id] ?? "",
      permissionPrompt: curState.permissionPromptsByConversation[id] ?? null,
      questionPrompt: curState.questionPromptsByConversation[id] ?? null,
      artifactsList: convArtifacts,
      activeArtifactPath: convActiveArtifact,
      ...dockRestored,
    });
    void get().loadConversationArtifacts(id);

    // Dismiss any active toast notifications for this conversation since the user has now focused it
    const activePerm = get().permissionPromptsByConversation[id];
    if (activePerm?.id && typeof toast?.dismiss === "function") {
      toast.dismiss(`perm-${activePerm.id}`);
    }
    const activeQuest = get().questionPromptsByConversation[id];
    if (activeQuest?.id && typeof toast?.dismiss === "function") {
      toast.dismiss(`quest-${activeQuest.id}`);
    }

    // Refresh from server in background for up-to-date data (skip only when a
    // live client SSE stream in this tab is actively feeding deltas; after a
    // refresh with a background server run, streamingMessageId is null so we
    // must still fetch persisted messages immediately).
    const convStreaming = get().streamingStateByConversation[id];
    const hasLiveClientStream = Boolean(convStreaming?.isStreaming && convStreaming?.streamingMessageId);
    if (!hasLiveClientStream) {
      void get().refreshMessages(id);
    }
    get().syncSelectionFromActive();
    void get().refreshCheckpoints(id);
    void get().refreshSubagents(id);
    // Recover a pending agent question (e.g. after a page refresh) so the
    // answer can still be submitted before the server-side TTL expires.
    void get().recoverQuestionPrompt(id);
    void get().recoverPermissionPrompt(id);
  },

  syncSelectionFromActive: () => {
    const { conversations, activeConversationId } = get();
    const c = conversations.find((x) => x.id === activeConversationId);
    if (!c) return;
    const tl = get().thinkingLevel ?? "default";
    const convPrompt = normalizeSystemPrompt(c.systemPrompt);
    set({
      selectedProvider: c.provider,
      selectedModel: c.model,
      composerMode: c.mode,
      systemPrompt: convPrompt || loadSystemPrompt() || DEFAULT_SYSTEM_PROMPT,
      thinkingLevel: tl,
    });
  },

  createConversation: async (opts) => {
    try {
      const wsId = opts?.workspaceId ?? get().selectedProjectId ?? get().activeWorkspace?.id ?? undefined;
      // Lazy creation (opencode-style sessions): "New conversation" never
      // writes a DB row. Reuse an existing pending conversation for the
      // workspace so repeated clicks return to the same chat — preserving any
      // unsent draft — instead of accumulating empty conversations.
      if (!opts?.preset && !opts?.title) {
        const reusable = get().pendingConversations.find(
          (p) => (p.workspaceId ?? undefined) === wsId,
        );
        if (reusable) {
          await get().selectConversation(reusable.id);
          return reusable;
        }
      }
      const now = new Date().toISOString();
      const pending: PendingConversation = {
        id: `${PENDING_CONVERSATION_PREFIX}${crypto.randomUUID()}`,
        title: opts?.title ?? "New conversation",
        provider: opts?.provider ?? get().selectedProvider,
        model: opts?.model ?? get().selectedModel,
        mode: opts?.mode ?? get().composerMode,
        systemPrompt: opts?.systemPrompt ?? get().systemPrompt,
        pinned: false,
        workspaceId: wsId ?? null,
        createdAt: now,
        updatedAt: now,
        createOpts: opts ? { ...opts } : undefined,
        // Plain "New conversation" adopts a draft typed in the fresh state;
        // titled/preset creations start clean.
        adoptFresh: !opts?.title && !opts?.preset,
      };
      set((s) => ({ pendingConversations: [pending, ...s.pendingConversations] }));
      savePendingConversations(get().pendingConversations);
      await get().selectConversation(pending.id);
      return pending;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to create conversation";
      set({ streamError: msg });
      return null;
    }
  },

  ensureRealConversation: async (conversationId) => {
    const id = conversationId ?? get().activeConversationId;
    if (!id) return null;
    // Already persisted — nothing to do.
    if (!isPendingConversationId(id)) return id;
    const inflight = ensureRealConversationInFlight.get(id);
    if (inflight) return inflight;
    const exec = (async () => {
      try {
        const pending = get().pendingConversations.find((p) => p.id === id);
        if (!pending) {
          try {
            await get().refreshConversations();
          } catch (e) {
            console.warn("[store] ensureRealConversation refresh failed", e instanceof Error ? e.message : e);
          }
          return null;
        }
        const opts = pending.createOpts;
        const body: Record<string, unknown> = {
          title: opts?.title ?? pending.title ?? "New conversation",
          provider: opts?.provider ?? pending.provider,
          model: opts?.model ?? pending.model,
          mode: opts?.mode ?? pending.mode,
          systemPrompt: opts?.systemPrompt ?? pending.systemPrompt,
          workspaceId:
            opts?.workspaceId ??
            pending.workspaceId ??
            get().selectedProjectId ??
            get().activeWorkspace?.id ??
            undefined,
        };
        if (opts?.preset) {
          body.provider = opts.preset.provider;
          body.model = opts.preset.model;
          body.systemPrompt = opts.preset.systemPrompt;
          body.mode = "agent";
          if (opts.preset.tools) body.enabledTools = opts.preset.tools;
        }
        const res = await apiPost<{ conversation: ConversationDTO }>("/api/conversations", body);
        const created = res.conversation;
        set((s) => {
          const isActive = s.activeConversationId === id;
          const { [id]: _d, ...restDrafts } = s.composerDrafts;
          return {
            conversations: [created, ...s.conversations],
            pendingConversations: s.pendingConversations.filter((p) => p.id !== id),
            activeConversationId: isActive ? created.id : s.activeConversationId,
            // First message clears the composer draft.
            composerDraft: isActive ? "" : s.composerDraft,
            composerDrafts: restDrafts,
            messages: isActive ? [] : s.messages,
          };
        });
        savePendingConversations(get().pendingConversations);
        saveComposerDrafts(get().composerDrafts);
        if (get().activeConversationId === created.id) {
          saveActiveConversationId(created.id);
        }
        broadcastTabSync("refresh_conversations");
        return created.id;
      } catch (e) {
        const msg = e instanceof ApiRequestError ? e.message : "Failed to create conversation";
        set({ streamError: msg });
        return null;
      } finally {
        ensureRealConversationInFlight.delete(id);
      }
    })();
    ensureRealConversationInFlight.set(id, exec);
    return exec;
  },

  renameConversation: async (id, title) => {
    // Pending conversations aren't persisted — update the local placeholder only.
    if (isPendingConversationId(id)) {
      set((s) => ({
        pendingConversations: s.pendingConversations.map((c) =>
          c.id === id ? { ...c, title } : c,
        ),
      }));
      savePendingConversations(get().pendingConversations);
      return true;
    }
    try {
      const res = await apiPatch<{ conversation: ConversationDTO }>(
        `/api/conversations/${encodeURIComponent(id)}`,
        { title },
      );
      const updated = res.conversation;
      set((s) => ({
        conversations: s.conversations.map((c) => (c.id === id ? updated : c)),
      }));
      broadcastTabSync("refresh_conversations");
      return true;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to rename conversation";
      set({ streamError: msg });
      toast.error(msg);
      return false;
    }
  },

  togglePin: async (id) => {
    if (isPendingConversationId(id)) return false; // nothing persisted to pin
    const conv = get().conversations.find((c) => c.id === id);
    if (!conv) return false;
    try {
      const res = await apiPatch<{ conversation: ConversationDTO }>(
        `/api/conversations/${encodeURIComponent(id)}`,
        { pinned: !conv.pinned },
      );
      const updated = res.conversation;
      set((s) => ({ conversations: s.conversations.map((c) => (c.id === id ? updated : c)) }));
      broadcastTabSync("refresh_conversations");
      return true;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to update pin state";
      set({ streamError: msg });
      toast.error(msg);
      return false;
    }
  },

  deleteConversation: async (id) => {
    // Pending conversations have no DB row — just drop the local placeholder.
    if (isPendingConversationId(id)) {
      set((s) => {
        const isActive = s.activeConversationId === id;
        const { [id]: _d, ...restDrafts } = s.composerDrafts;
        const { [id]: _dc, ...restDockConv } = s.dockConvTabsByConversation;
        const { [id]: _dca, ...restDockConvActive } = s.dockActiveConvTabByConversation;
        return {
          pendingConversations: s.pendingConversations.filter((p) => p.id !== id),
          activeConversationId: isActive ? null : s.activeConversationId,
          messages: isActive ? [] : s.messages,
          composerDrafts: restDrafts,
          dockConvTabsByConversation: restDockConv,
          dockActiveConvTabByConversation: restDockConvActive,
          ...pruneConversationDockTabs(s, new Set([id]), isActive),
        };
      });
      savePendingConversations(get().pendingConversations);
      saveComposerDrafts(get().composerDrafts);
      if (get().activeConversationId === null) {
        saveActiveConversationId(null);
      }
      return true;
    }
    try {
      await apiDelete(`/api/conversations/${encodeURIComponent(id)}`);
      // Drop the toasts that pointed at this conversation — their "Review"
      // action would navigate to a conversation that no longer exists.
      const targetPrompts = [
        ...(get().permissionPromptsByConversation[id] ? [get().permissionPromptsByConversation[id]] : []),
        ...(get().permissionPromptQueue[id] ?? []),
      ];
      for (const p of targetPrompts) {
        if (typeof toast?.dismiss === "function") toast.dismiss(`perm-${p.id}`);
      }
      const targetQuest = get().questionPromptsByConversation[id];
      if (targetQuest && typeof toast?.dismiss === "function") {
        toast.dismiss(`quest-${targetQuest.id}`);
      }
      bumpQuestionMutationGen(id);
      set((s) => {
        const { [id]: _m, ...restMessages } = s.messagesByConversation;
        const { [id]: _ss, ...restStreaming } = s.streamingStateByConversation;
        const { [id]: _td, ...restTodos } = s.activeTodosByConversation;
        const { [id]: _th, ...restThinking } = s.thinkingExpanded;
        const { [id]: _sc, ...restScroll } = s.scrollPositions;
        const { [id]: _cd, ...restDrafts } = s.composerDrafts;
        const { [id]: _pp, ...restPerms } = s.permissionPromptsByConversation;
        const { [id]: _pq, ...restPermQueue } = s.permissionPromptQueue;
        const { [id]: _qp, ...restQuests } = s.questionPromptsByConversation;
        const { [id]: _art, ...restArtifacts } = s.artifactsByConversation;
        const { [id]: _aart, ...restActiveArtifacts } = s.activeArtifactByConversation;
        const { [id]: _rpt, ...restRightPanelTabs } = s.rightPanelTabByConversation;
        const { [id]: _dc, ...restDockConv } = s.dockConvTabsByConversation;
        const { [id]: _dca, ...restDockConvActive } = s.dockActiveConvTabByConversation;
        const { [id]: _cmp, ...restCompaction } = s.compactionByConversation;
        const { [id]: _arc, ...restActiveRuntime } = s.activeRuntimeContextByConversation;
        const { [id]: _qm, ...restQueued } = s.queuedMessagesByConversation;
        const { [id]: _qa, ...restQueuedAns } = s.queuedAnsweredByConversation;
        const isActive = s.activeConversationId === id;
        const clearBrowser = isActive || s.browserActivity.conversationId === id;
        return {
          conversations: s.conversations.filter((c) => c.id !== id),
          activeConversationId: isActive ? null : s.activeConversationId,
          messages: isActive ? [] : s.messages,
          artifactsList: isActive ? [] : s.artifactsList,
          activeArtifactPath: isActive ? null : s.activeArtifactPath,
          checkpoints: isActive ? [] : s.checkpoints,
          subagents: isActive ? [] : s.subagents,
          subagentsById: isActive ? {} : s.subagentsById,
          subagentPartialsById: isActive ? {} : s.subagentPartialsById,
          questionPrompt: isActive ? null : s.questionPrompt,
          permissionPrompt: isActive ? null : s.permissionPrompt,
          ...(clearBrowser
            ? {
                browserAgentActive: false,
                browserActivity: {
                  active: false,
                  source: null,
                  tool: null,
                  url: null,
                  conversationId: null,
                  sessionKey: null,
                  parentConversationId: null,
                },
              }
            : {}),
          artifactsByConversation: restArtifacts,
          activeArtifactByConversation: restActiveArtifacts,
          rightPanelTabByConversation: restRightPanelTabs,
          dockConvTabsByConversation: restDockConv,
          dockActiveConvTabByConversation: restDockConvActive,
          ...pruneConversationDockTabs(s, new Set([id]), isActive),
          permissionPromptsByConversation: restPerms,
          permissionPromptQueue: restPermQueue,
          questionPromptsByConversation: restQuests,
          messagesByConversation: restMessages,
          streamingStateByConversation: restStreaming,
          activeTodosByConversation: restTodos,
          thinkingExpanded: restThinking,
          scrollPositions: restScroll,
          composerDrafts: restDrafts,
          compactionByConversation: restCompaction,
          activeRuntimeContextByConversation: restActiveRuntime,
          queuedMessagesByConversation: restQueued,
          queuedAnsweredByConversation: restQueuedAns,
        };
      });
      saveQueuedMessages(get().queuedMessagesByConversation);
      seenOnServerIdsByConv.delete(id);
      bumpConversationMutation(id);
      broadcastTabSync("refresh_conversations");
      if (get().activeConversationId === null) {
        saveActiveConversationId(null);
      }
      return true;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to delete conversation";
      set({ streamError: msg });
      toast.error(msg);
      return false;
    }
  },

  appendAssistantPlaceholder: (messageId, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      // Dedup against active and cached messages
      if (msgs.some((m) => m.id === messageId)) return s;
      if (convId === s.activeConversationId && s.messages.some((m) => m.id === messageId)) {
        return s;
      }
      const placeholder: UIMessage = {
        id: messageId,
        role: "assistant",
        content: "",
        createdAt: new Date().toISOString(),
        streaming: true,
        liveToolCalls: [],
        segments: [],
      };
      const updated = [...msgs, placeholder];
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  appendUserMessage: (msg, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      // Dedup user messages by ID
      if (msgs.some((m) => m.id === msg.id)) return s;

      const updated = [...msgs, { ...msg, streaming: false }];
      updated.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  insertCompactionSummary: (msg, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const updated = mergeCompactionSummaryMessage(msgs, s.streamingMessageId, msg);
      if (updated === msgs) return s;

      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  appendDelta: (messageId, delta, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const updated = updateMessageById(msgs, messageId, (m) => {
        let nextContent = (m.content ?? "") + delta;
        if (nextContent.length > MAX_SEGMENT_CHARS) {
          nextContent = TRUNC_PREFIX + nextContent.slice(-MAX_SEGMENT_CHARS);
        }
        return { ...m, content: nextContent };
      });
      if (updated === msgs) return s;
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch as Partial<AppState>;
    });
  },

  setThinking: (messageId, content, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const updated = updateMessageById(msgs, messageId, (m) => ({
        ...m,
        thinking: (m.thinking ?? "") + content,
      }));
      if (updated === msgs) return s;
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  resetThinking: (messageId, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const updated = updateMessageById(msgs, messageId, (msg) => {
        const segments = (msg.segments ?? []).slice();
        const tail = segments[segments.length - 1];
        if (tail && tail.kind === "thinking") segments.pop();
        return { ...msg, thinking: "", segments };
      });
      if (updated === msgs) return s;
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  startToolCall: (toolCallId, name, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const streamingId = s.streamingStateByConversation[convId]?.streamingMessageId ?? s.streamingMessageId;
      const targetId = resolveToolCallTarget(msgs, streamingId, toolCallId);
      if (!targetId) return s;
      const updated = updateMessageById(msgs, targetId, (m) => {
        const existing = m.liveToolCalls ?? [];
        if (existing.some((t) => t.id === toolCallId)) return m;
        const live: LiveToolCall = {
          id: toolCallId,
          name,
          args: "",
          status: "running",
        };
        return { ...m, liveToolCalls: [...existing, live] };
      });
      if (updated === msgs) return s;
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  appendToolCallArgs: (toolCallId, delta, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const streamingId = s.streamingStateByConversation[convId]?.streamingMessageId ?? s.streamingMessageId;
      const targetId = resolveToolCallTarget(msgs, streamingId, toolCallId);
      if (!targetId) return s;
      const updated = updateMessageById(msgs, targetId, (m) => {
        const calls = (m.liveToolCalls ?? []).map((t) => {
          if (t.id === toolCallId) {
            const nextArgs = t.args + delta;
            return {
              ...t,
              args: nextArgs,
              parsedArgs: safeParseArgs(nextArgs),
            };
          }
          return t;
        });
        return { ...m, liveToolCalls: calls };
      });
      if (updated === msgs) return s;
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  finishToolCall: (toolCallId, result, ok, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const streamingId = s.streamingStateByConversation[convId]?.streamingMessageId ?? s.streamingMessageId;
      const targetId = resolveToolCallTarget(msgs, streamingId, toolCallId);
      if (!targetId) return s;

      let detectedArtifactPath: string | null = null;
      let detectedTodos: TodoItemDTO[] | null = null;
      let detectedTodosCompleted = false;
      let detectedTodoClear = false;
      const updated = updateMessageById(msgs, targetId, (m) => {
        const calls = (m.liveToolCalls ?? []).map((t) => {
          if (t.id !== toolCallId) return t;
          const parsed = safeParseArgs(t.args);
          const r = typeof result === "object" && result ? (result as Record<string, unknown>) : undefined;
          const filePath = (r?.path ?? parsed?.path ?? parsed?.TargetFile ?? r?.targetFile ?? "") as string;
          const isArtifactCreateOrWrite = t.name === "create_artifact" || t.name === "write_file" || t.name === "write_to_file";
          const isArtifactEditHit = (t.name === "edit_file" || t.name === "multi_edit") && r?.isArtifact === true && !!filePath;
          if (ok && ((isArtifactCreateOrWrite && filePath && (filePath.endsWith(".md") || filePath.endsWith(".markdown") || filePath.includes("artifact") || filePath.includes("implementation_plan") || filePath.includes("walkthrough"))) || isArtifactEditHit)) {
            detectedArtifactPath = filePath;
          }
          if (ok && t.name === "todo_clear") {
            detectedTodoClear = true;
          }
          if (ok && r?.todos && Array.isArray(r.todos)) {
            detectedTodos = r.todos as TodoItemDTO[];
            const list = r.todos as Array<{ status?: unknown }>;
            detectedTodosCompleted =
              list.length > 0 && list.every((t) => t.status === "completed");
          }
          const isRunning = r?.status === "running" || r?.running === true;
          return {
            ...t,
            result,
            ok,
            status: isRunning ? ("running" as const) : (ok ? ("done" as const) : ("error" as const)),
            parsedArgs: parsed,
          };
        });
        return { ...m, liveToolCalls: calls };
      });
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      if (detectedArtifactPath) {
        const convArtifacts = s.artifactsByConversation[convId] ?? [];
        const nextConvArtifacts = Array.from(new Set([detectedArtifactPath, ...convArtifacts]));
        patch.artifactsByConversation = {
          ...s.artifactsByConversation,
          [convId]: nextConvArtifacts,
        };
        patch.activeArtifactByConversation = {
          ...s.activeArtifactByConversation,
          [convId]: detectedArtifactPath,
        };
        if (convId === s.activeConversationId) {
          patch.artifactsList = nextConvArtifacts;
          patch.activeArtifactPath = detectedArtifactPath;
          patch.rightPanelTab = "artifacts";
          patch.rightPanelOpen = true;
          patch.rightPanelTabByConversation = {
            ...s.rightPanelTabByConversation,
            [convId]: "artifacts",
          };
        }
      }
      if (detectedTodos) {
        if (detectedTodosCompleted) {
          // Clear completed todos matching backend auto-clear behavior
          const cleared = { ...(s.activeTodosByConversation ?? {}) };
          delete cleared[convId];
          patch.activeTodosByConversation = cleared;
        } else {
          patch.activeTodosByConversation = {
            ...(s.activeTodosByConversation ?? {}),
            [convId]: detectedTodos,
          };
        }
      } else if (detectedTodoClear) {
        const rested = { ...(s.activeTodosByConversation ?? {}) };
        delete rested[convId];
        patch.activeTodosByConversation = rested;
      }
      return patch;
    });
  },

  endToolCall: (toolCallId, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const streamingId = s.streamingStateByConversation[convId]?.streamingMessageId ?? s.streamingMessageId;
      const targetId = resolveToolCallTarget(msgs, streamingId, toolCallId);
      if (!targetId) return s;
      const updated = updateMessageById(msgs, targetId, (m) => {
        const calls = (m.liveToolCalls ?? []).map((t) =>
          t.id === toolCallId
            ? {
                ...t,
                status: t.status === "running" ? ("done" as const) : t.status,
                parsedArgs: t.parsedArgs ?? safeParseArgs(t.args),
              }
            : t,
        );
        return { ...m, liveToolCalls: calls };
      });
      if (updated === msgs) return s;
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  appendCommandOutput: (toolCallId, text, running, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const streamingId = s.streamingStateByConversation[convId]?.streamingMessageId ?? s.streamingMessageId;
      const targetId = resolveToolCallTarget(msgs, streamingId, toolCallId);
      if (!targetId) return s;
      const updated = updateMessageById(msgs, targetId, (m) => {
        const calls = (m.liveToolCalls ?? []).map((t) => {
          if (t.id !== toolCallId) return t;
          const next = (t.liveOutput ?? "") + text;
          const capped =
            next.length > MAX_LIVE_OUTPUT_CHARS
              ? TRUNC_PREFIX + next.slice(-MAX_LIVE_OUTPUT_CHARS)
              : next;
          return { ...t, liveOutput: capped };
        });
        const finalCalls = !running
          ? calls.map((t) =>
              t.id === toolCallId && t.status === "running"
                ? { ...t, status: "done" as const }
                : t,
            )
          : calls;
        return { ...m, liveToolCalls: finalCalls };
      });
      if (updated === msgs) return s;
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  /* Segment-aware streaming: maintains interleaved thinking, text, and tool call segments in message state. */

  appendSegmentText: (messageId, delta, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const updated = updateMessageById(msgs, messageId, (msg) => applySegmentTextToMsg(msg, delta));
      if (updated === msgs) return s;
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  appendSegmentThinking: (messageId, delta, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const updated = updateMessageById(msgs, messageId, (msg) => applySegmentThinkingToMsg(msg, delta));
      if (updated === msgs) return s;
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  pushSegmentToolCall: (messageId, toolCallId, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const updated = updateMessageById(msgs, messageId, (msg) => {
        const segments = (msg.segments ?? []).slice();
        if (segments.some((seg) => seg.kind === "tool_call" && seg.toolCallId === toolCallId)) {
          return msg;
        }
        segments.push({
          kind: "tool_call",
          id: nextSegId(),
          toolCallId,
        });
        return { ...msg, segments };
      });
      if (updated === msgs) return s;
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  flushStreamingBatch: ({ text, thinking, compaction }) => {
    if (
      (!text || text.length === 0) &&
      (!thinking || thinking.length === 0) &&
      (!compaction || compaction.length === 0)
    ) {
      return;
    }
    set((s) => {
      let nextByConv = s.messagesByConversation;
      let nextActiveMsgs = s.messages;
      let nextCompaction = s.compactionByConversation;
      let changed = false;

      const applyForConv = (
        convId: string,
        messageId: string,
        updater: (msg: UIMessage) => UIMessage,
      ) => {
        const current =
          nextByConv[convId] ?? (convId === s.activeConversationId ? nextActiveMsgs : []);
        const updated = updateMessageById(current, messageId, updater);
        if (updated === current) return;
        changed = true;
        if (nextByConv === s.messagesByConversation) {
          nextByConv = { ...s.messagesByConversation };
        }
        nextByConv[convId] = updated;
        if (convId === s.activeConversationId) {
          nextActiveMsgs = updated;
        }
      };

      if (thinking) {
        for (const item of thinking) {
          if (item.thinking) {
            applyForConv(item.convId, item.id, (m) => applySegmentThinkingToMsg(m, item.thinking));
          }
        }
      }
      if (text) {
        for (const item of text) {
          if (item.text) {
            applyForConv(item.convId, item.id, (m) => applySegmentTextToMsg(m, item.text));
          }
        }
      }
      if (compaction) {
        for (const item of compaction) {
          if (!item.delta && !item.phase) continue;
          const cur = nextCompaction[item.convId];
          let nextSummary = ((cur && cur.compactionId === item.compactionId ? cur.summaryText : "") || "") + item.delta;
          if (nextSummary.length > MAX_SEGMENT_CHARS) {
            nextSummary = TRUNC_PREFIX + nextSummary.slice(-MAX_SEGMENT_CHARS);
          }
          changed = true;
          if (nextCompaction === s.compactionByConversation) {
            nextCompaction = { ...s.compactionByConversation };
          }
          nextCompaction[item.convId] = {
            compactionId: item.compactionId || cur?.compactionId || `compact-${Date.now()}`,
            active: true,
            via: cur?.via ?? "auto",
            phase: item.phase ?? cur?.phase ?? "summarizing",
            droppedCount: cur?.droppedCount,
            tokensBefore: cur?.tokensBefore,
            summaryText: nextSummary,
            startedAt: cur?.startedAt ?? Date.now(),
          };
        }
      }

      if (!changed) return s;
      const patch: Partial<AppState> = {};
      if (nextByConv !== s.messagesByConversation) patch.messagesByConversation = nextByConv;
      if (nextActiveMsgs !== s.messages) patch.messages = nextActiveMsgs;
      if (nextCompaction !== s.compactionByConversation) patch.compactionByConversation = nextCompaction;
      return patch;
    });
  },

  startCompaction: (conversationId, info) => {
    set((s) => ({
      compactionByConversation: {
        ...s.compactionByConversation,
        [conversationId]: {
          compactionId: info.compactionId,
          active: true,
          via: info.via,
          phase: info.phase ?? "summarizing",
          droppedCount: info.droppedCount,
          tokensBefore: info.tokensBefore,
          summaryText: "",
          startedAt: Date.now(),
        },
      },
    }));
  },

  appendCompactionDelta: (conversationId, compactionId, delta, phase) => {
    if (!delta && !phase) return;
    set((s) => {
      const cur = s.compactionByConversation[conversationId];
      if (!cur || (compactionId && cur.compactionId !== compactionId)) {
        return {
          compactionByConversation: {
            ...s.compactionByConversation,
            [conversationId]: {
              compactionId: compactionId || `compact-${Date.now()}`,
              active: true,
              via: cur?.via ?? "auto",
              phase: phase ?? cur?.phase ?? "summarizing",
              summaryText: delta,
              startedAt: cur?.startedAt ?? Date.now(),
            },
          },
        };
      }
      let nextSummary = cur.summaryText + delta;
      if (nextSummary.length > MAX_SEGMENT_CHARS) {
        nextSummary = TRUNC_PREFIX + nextSummary.slice(-MAX_SEGMENT_CHARS);
      }
      return {
        compactionByConversation: {
          ...s.compactionByConversation,
          [conversationId]: {
            ...cur,
            active: true,
            phase: phase ?? cur.phase,
            summaryText: nextSummary,
          },
        },
      };
    });
  },

  finishCompaction: (conversationId, compactionId, result) => {
    set((s) => {
      const cur = s.compactionByConversation[conversationId];
      if (cur && compactionId && cur.compactionId !== compactionId) {
        return s;
      }
      const patch: Partial<AppState> = {
        compactionByConversation: {
          ...s.compactionByConversation,
          [conversationId]: null,
        },
      };
      if (conversationId === s.activeConversationId && result && (result.dropped !== undefined || result.keptTokens !== undefined)) {
        patch.contextTrimmed = {
          dropped: result.dropped ?? 0,
          keptTokens: result.keptTokens ?? 0,
          activePromptTokens: result.activePromptTokens,
        };
      }
      if (result?.summaryMessage) {
        const msgs = s.messagesByConversation[conversationId] ?? (conversationId === s.activeConversationId ? s.messages : []);
        const updated = mergeCompactionSummaryMessage(msgs, s.streamingMessageId, result.summaryMessage);
        if (updated !== msgs) {
          patch.messagesByConversation = { ...s.messagesByConversation, [conversationId]: updated };
          if (conversationId === s.activeConversationId) patch.messages = updated;
        }
      }
      return patch;
    });
  },

  clearCompaction: (conversationId) => {
    set((s) => {
      if (!s.compactionByConversation[conversationId]) return s;
      return {
        compactionByConversation: {
          ...s.compactionByConversation,
          [conversationId]: null,
        },
      };
    });
  },

  applyUsage: (
      messageId,
      tokensIn,
      tokensOut,
      model,
      provider,
      conversationId?,
      promptTokens?,
      cacheWrites?,
      cacheReads?,
      estimated?,
      contextWindow?,
      maxInputTokens?,
    ) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const updated = updateMessageById(msgs, messageId, (m) => ({
        ...m,
        tokensIn,
        tokensOut,
        promptTokens,
        cacheWrites,
        cacheReads,
        model,
        provider,
        promptTokensEstimated: estimated ?? false,
      }));
      const patch: Partial<AppState> = {};
      if (updated !== msgs) {
        patch.messagesByConversation = { ...s.messagesByConversation, [convId]: updated };
        if (convId === s.activeConversationId) patch.messages = updated;
      }
      if (typeof contextWindow === "number" && contextWindow > 0) {
        const runtimeKey = `${provider}:${model}`;
        const prevRuntime = s.runtimeContextWindows[runtimeKey];
        if (
          !prevRuntime ||
          prevRuntime.contextWindow !== contextWindow ||
          prevRuntime.maxInputTokens !== maxInputTokens
        ) {
          patch.runtimeContextWindows = {
            ...s.runtimeContextWindows,
            [runtimeKey]: {
              contextWindow,
              ...(typeof maxInputTokens === "number" && maxInputTokens > 0
                ? { maxInputTokens }
                : {}),
            },
          };
        }
        const prevConvRuntime = s.activeRuntimeContextByConversation[convId];
        if (
          convId &&
          (!prevConvRuntime ||
            prevConvRuntime.provider !== provider ||
            prevConvRuntime.model !== model ||
            prevConvRuntime.contextWindow !== contextWindow ||
            prevConvRuntime.maxInputTokens !== maxInputTokens)
        ) {
          patch.activeRuntimeContextByConversation = {
            ...s.activeRuntimeContextByConversation,
            [convId]: {
              provider,
              model,
              contextWindow,
              ...(typeof maxInputTokens === "number" && maxInputTokens > 0
                ? { maxInputTokens }
                : {}),
            },
          };
        }
        const provIdx = s.providers.findIndex((p) => p.id === provider);
        if (provIdx >= 0) {
          const prov = s.providers[provIdx];
          const mIdx = prov.models.findIndex((m) => m.id === model);
          if (mIdx >= 0) {
            const currentM = prov.models[mIdx];
            if (currentM.contextWindow !== contextWindow) {
              const updatedModels = [...prov.models];
              updatedModels[mIdx] = { ...currentM, contextWindow };
              const updatedProviders = [...s.providers];
              updatedProviders[provIdx] = { ...prov, models: updatedModels };
              patch.providers = updatedProviders;
            }
          }
        }
      }
      if (Object.keys(patch).length === 0) return s;
      return patch;
    });
  },

  clearMessageUsage: (messageId, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const updated = updateMessageById(msgs, messageId, (m) => ({
        ...m,
        tokensIn: undefined,
        tokensOut: undefined,
        promptTokens: undefined,
        cacheWrites: undefined,
        cacheReads: undefined,
        latencyMs: undefined,
        provider: undefined,
      }));
      if (updated === msgs) return s;
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  finalizeStreamingMessage: (messageId, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const now = Date.now();
      const updated = updateMessageById(msgs, messageId, (m) => ({
        ...m,
        streaming: false,
        // Client-measured run time so the turn header can show
        // "Worked for Xs" immediately. Only fills when absent — the
        // server-measured value arriving via refresh wins later.
        latencyMs:
          (m.latencyMs ?? 0) > 0
            ? m.latencyMs
            : Math.max(0, now - (Date.parse(m.createdAt) || now)),
        toolCalls: (m.liveToolCalls ?? []).map((t) => ({
          id: t.id,
          name: t.name,
          args: t.parsedArgs ?? safeParseArgs(t.args) ?? {},
        })) as ToolCall[],
      }));
      if (updated === msgs) return s;
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  appendAssistantError: (messageId, message, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const msgs = s.messagesByConversation[convId] ?? (convId === s.activeConversationId ? s.messages : []);
      const existingUpdated = updateMessageById(msgs, messageId, (m) => ({
        ...m,
        error: message,
        streaming: false,
      }));
      if (existingUpdated !== msgs) {
        const patch: Partial<AppState> = {
          messagesByConversation: { ...s.messagesByConversation, [convId]: existingUpdated },
        };
        if (convId === s.activeConversationId) patch.messages = existingUpdated;
        return patch;
      }
      const err: UIMessage = {
        id: messageId,
        role: "assistant",
        content: "",
        error: message,
        streaming: false,
        createdAt: new Date().toISOString(),
      };
      const updated = [...msgs, err];
      const patch: Partial<AppState> = {
        messagesByConversation: { ...s.messagesByConversation, [convId]: updated },
      };
      if (convId === s.activeConversationId) patch.messages = updated;
      return patch;
    });
  },

  markQueuedAnswered: (conversationId, ids) => {
    if (!ids || ids.length === 0) return;
    const idSet = new Set(ids);
    set((s) => {
      const prevQueued = s.queuedMessagesByConversation[conversationId] ?? [];
      const nextQueued = prevQueued.filter((q) => !idSet.has(q.id));
      const nextQueuedMap = { ...s.queuedMessagesByConversation };
      if (nextQueued.length > 0) nextQueuedMap[conversationId] = nextQueued;
      else delete nextQueuedMap[conversationId];
      return {
        queuedMessagesByConversation: nextQueuedMap,
        queuedAnsweredByConversation: {
          ...s.queuedAnsweredByConversation,
          [conversationId]: Array.from(
            new Set([...(s.queuedAnsweredByConversation[conversationId] ?? []), ...ids]),
          ),
        },
      };
    });
    saveQueuedMessages(get().queuedMessagesByConversation);
  },

  clearQueuedAnswered: (conversationId) => {
    set((s) => ({
      queuedAnsweredByConversation: {
        ...s.queuedAnsweredByConversation,
        [conversationId]: [],
      },
    }));
  },

  queueUserMessage: async (conversationId, text, attachmentIds, attachmentMetas) => {
    const messageId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const queuedItem: QueuedUserMessage = {
      id: messageId,
      conversationId,
      text,
      ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
      ...(attachmentMetas && attachmentMetas.length > 0 ? { attachmentMetas } : {}),
      createdAt,
    };

    get().appendUserMessage(
      {
        id: messageId,
        role: "user",
        content: text,
        createdAt,
        ...(attachmentMetas && attachmentMetas.length > 0 ? { attachments: attachmentMetas } : {}),
      },
      conversationId,
    );
    set((s) => ({
      queuedMessagesByConversation: {
        ...s.queuedMessagesByConversation,
        [conversationId]: [...(s.queuedMessagesByConversation[conversationId] ?? []), queuedItem],
      },
    }));
    saveQueuedMessages(get().queuedMessagesByConversation);

    try {
      await apiPost("/api/agents/chat/queue", {
        conversationId,
        message: text,
        messageId,
        ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
      });
      if (cancelledQueueIds.delete(messageId)) {
        void apiDelete("/api/agents/chat/queue", {
          body: { conversationId, messageId },
        }).catch(() => {});
        return false;
      }
      return true;
    } catch {
      cancelledQueueIds.delete(messageId);
      set((s) => {
        const remaining = (s.queuedMessagesByConversation[conversationId] ?? []).filter(
          (q) => q.id !== messageId,
        );
        const nextMap = { ...s.queuedMessagesByConversation };
        if (remaining.length > 0) nextMap[conversationId] = remaining;
        else delete nextMap[conversationId];
        return { queuedMessagesByConversation: nextMap };
      });
      saveQueuedMessages(get().queuedMessagesByConversation);
      get().removeMessage(messageId, conversationId, { tombstone: true });
      toast.error(tOr("failed_queue_message", "Failed to queue message", get().language));
      return false;
    }
  },

  cancelQueuedMessage: async (conversationId, messageId) => {
    cancelledQueueIds.add(messageId);
    const prevQueue = get().queuedMessagesByConversation[conversationId] ?? [];
    set((s) => {
      const remaining = (s.queuedMessagesByConversation[conversationId] ?? []).filter(
        (q) => q.id !== messageId,
      );
      const nextMap = { ...s.queuedMessagesByConversation };
      if (remaining.length > 0) nextMap[conversationId] = remaining;
      else delete nextMap[conversationId];
      return {
        queuedMessagesByConversation: nextMap,
        editingMessageId: s.editingMessageId === messageId ? null : s.editingMessageId,
      };
    });
    saveQueuedMessages(get().queuedMessagesByConversation);
    try {
      await apiDelete("/api/agents/chat/queue", {
        body: { conversationId, messageId },
      });
      cancelledQueueIds.delete(messageId);
      get().removeMessage(messageId, conversationId, { tombstone: true });
      return true;
    } catch (e) {
      cancelledQueueIds.delete(messageId);
      if (e instanceof ApiRequestError && e.status === 409) {
        toast.info(
          tOr(
            "queued_already_processing",
            "Queued message is already being processed",
            get().language,
          ),
        );
        void get().refreshMessages(conversationId);
        return false;
      }
      // Restore queue marker on transient network failure so fallback isn't lost.
      if (prevQueue.some((q) => q.id === messageId)) {
        set((s) => ({
          queuedMessagesByConversation: {
            ...s.queuedMessagesByConversation,
            [conversationId]: prevQueue,
          },
        }));
        saveQueuedMessages(get().queuedMessagesByConversation);
      }
      toast.error(tOr("failed_cancel_queued_message", "Failed to cancel queued message", get().language));
      return false;
    }
  },

  editQueuedMessage: async (conversationId, messageId, newContent) => {
    try {
      await apiPatch("/api/agents/chat/queue", {
        conversationId,
        messageId,
        message: newContent,
      });
      get().updateMessageContent(messageId, newContent, conversationId);
      set((s) => ({
        queuedMessagesByConversation: {
          ...s.queuedMessagesByConversation,
          [conversationId]: (s.queuedMessagesByConversation[conversationId] ?? []).map((q) =>
            q.id === messageId ? { ...q, text: newContent } : q,
          ),
        },
        editingMessageId: s.editingMessageId === messageId ? null : s.editingMessageId,
        composerDraft: "",
      }));
      saveQueuedMessages(get().queuedMessagesByConversation);
      return true;
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 409) {
        set((s) => {
          const remaining = (s.queuedMessagesByConversation[conversationId] ?? []).filter(
            (q) => q.id !== messageId,
          );
          const nextMap = { ...s.queuedMessagesByConversation };
          if (remaining.length > 0) nextMap[conversationId] = remaining;
          else delete nextMap[conversationId];
          return {
            queuedMessagesByConversation: nextMap,
            editingMessageId: s.editingMessageId === messageId ? null : s.editingMessageId,
          };
        });
        saveQueuedMessages(get().queuedMessagesByConversation);
        toast.info(
          tOr(
            "queued_already_processing",
            "Queued message is already being processed",
            get().language,
          ),
        );
        return false;
      }
      toast.error(tOr("failed_save_edit", "Failed to save edit", get().language));
      return false;
    }
  },

  clearQueuedMessages: (conversationId) => {
    const items = get().queuedMessagesByConversation[conversationId] ?? [];
    for (const item of items) cancelledQueueIds.add(item.id);
    set((s) => {
      const nextMap = { ...s.queuedMessagesByConversation };
      delete nextMap[conversationId];
      const nextAnswered = { ...s.queuedAnsweredByConversation };
      delete nextAnswered[conversationId];
      return {
        queuedMessagesByConversation: nextMap,
        queuedAnsweredByConversation: nextAnswered,
      };
    });
    saveQueuedMessages(get().queuedMessagesByConversation);
  },

  setStreaming: (v, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const patch: Partial<AppState> = {
        streamingStateByConversation: {
          ...s.streamingStateByConversation,
          [convId]: { ...s.streamingStateByConversation[convId], isStreaming: v },
        },
      };
      // Resync global streaming flag with active conversation
      patch.isStreaming =
        convId === s.activeConversationId
          ? v
          : (s.streamingStateByConversation[s.activeConversationId ?? ""]?.isStreaming ?? false);
      return patch;
    });
  },
  setStreamingMessageId: (id, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId ?? "";
      const patch: Partial<AppState> = {
        streamingStateByConversation: {
          ...s.streamingStateByConversation,
          [convId]: { ...s.streamingStateByConversation[convId], streamingMessageId: id },
        },
      };
      if (convId === s.activeConversationId) patch.streamingMessageId = id;
      else patch.streamingMessageId =
        s.streamingStateByConversation[s.activeConversationId ?? ""]?.streamingMessageId ?? null;
      return patch;
    });
  },
  setStreamError: (e) => set({ streamError: e }),
  setRateLimitRetry: (data) => set({ rateLimitRetry: data }),

  setRightPanelOpen: (v) =>
    set((s) => {
      if (v) {
        return { rightPanelOpen: true, browserAutoFocusDismissed: false };
      }
      const busyOrBrowser = isConversationLayoutBusy(s) || s.rightPanelTab === "browser";
      return {
        rightPanelOpen: false,
        ...(s.chatLayoutMode !== "normal"
          ? {
              chatLayoutMode: "normal" as const,
              chatPeekOpen: false,
              ...(s.preBrowserLayout
                ? { sidebarCollapsed: s.preBrowserLayout.sidebarCollapsed }
                : {}),
              preBrowserLayout: null,
            }
          : {}),
        ...(busyOrBrowser
          ? { browserAutoFocusDismissed: true, userPinnedChatLayout: true }
          : {}),
      };
    }),
  setRightPanelTab: (t) =>
    set((s) => {
      const targetTab =
        t === "browser"
          ? createBrowserDockTab({
              sessionKey: s.activeConversationId ? `conv:${s.activeConversationId}` : undefined,
            })
          : createDockTabForPanel(t);
      const nextTabs = upsertDockTab(s.openDockTabs, targetTab);
      const patch: Partial<AppState> = {
        rightPanelTab: t,
        rightPanelOpen: true,
        openDockTabs: nextTabs,
        activeDockTabId: targetTab.id,
        ...(t === "browser"
          ? { browserAutoFocusDismissed: false }
          : isConversationLayoutBusy(s)
            ? { userPinnedChatLayout: true }
            : {}),
        ...persistDockToScopeMaps(s, nextTabs, targetTab.id),
      };
      if (s.activeConversationId) {
        patch.rightPanelTabByConversation = {
          ...s.rightPanelTabByConversation,
          [s.activeConversationId]: t,
        };
      }
      return patch;
    }),
  openDockTab: (tab, opts) =>
    set((s) => {
      const focus = opts?.focus !== false;
      const openPanel = opts?.openPanel ?? focus;
      const targetConvId =
        opts?.conversationId !== undefined ? opts.conversationId : s.activeConversationId;
      const isBackgroundConv =
        tab.scope === "conversation" && targetConvId && targetConvId !== s.activeConversationId;

      if (isBackgroundConv) {
        const convKey = convDockScopeKey(targetConvId);
        const existingConvTabs = s.dockConvTabsByConversation[convKey] ?? [];
        const nextConvTabs = upsertDockTab(existingConvTabs, tab);
        return {
          dockConvTabsByConversation: {
            ...s.dockConvTabsByConversation,
            [convKey]: nextConvTabs,
          },
          ...(focus
            ? {
                dockActiveConvTabByConversation: {
                  ...s.dockActiveConvTabByConversation,
                  [convKey]: tab.id,
                },
              }
            : {}),
        };
      }

      const nextTabs = upsertDockTab(s.openDockTabs, tab);
      const nextActiveId = focus ? tab.id : s.activeDockTabId;
      const nextRightTab = focus ? tabToRightPanelTab(tab, s.rightPanelTab) : s.rightPanelTab;
      const patch: Partial<AppState> = {
        openDockTabs: nextTabs,
        activeDockTabId: nextActiveId,
        rightPanelTab: nextRightTab,
        ...(openPanel ? { rightPanelOpen: true } : {}),
        ...persistDockToScopeMaps(s, nextTabs, nextActiveId),
      };
      if (focus && s.activeConversationId) {
        patch.rightPanelTabByConversation = {
          ...s.rightPanelTabByConversation,
          [s.activeConversationId]: nextRightTab,
        };
      }
      return patch;
    }),
  closeDockTab: (tabId) =>
    set((s) => {
      const closingTab = s.openDockTabs.find((t) => t.id === tabId);
      const { tabs: nextTabs, nextActiveId } = removeDockTab(
        s.openDockTabs,
        s.activeDockTabId,
        tabId,
      );
      const activeTab =
        nextActiveId && nextActiveId !== LAUNCHER_TAB_ID
          ? nextTabs.find((t) => t.id === nextActiveId)
          : undefined;
      const nextRightTab = activeTab ? tabToRightPanelTab(activeTab, s.rightPanelTab) : s.rightPanelTab;
      const closedFile = closingTab?.kind === "file" ? closingTab.filePath : undefined;
      const nextOpenFiles = closedFile ? s.openFiles.filter((p) => p !== closedFile) : s.openFiles;
      const nextDirtyFiles = closedFile
        ? s.dirtyFileTabs.filter((p) => p !== closedFile)
        : s.dirtyFileTabs;
      const nextActiveFileTab =
        activeTab?.kind === "file" && activeTab.filePath
          ? activeTab.filePath
          : closedFile && s.activeFileTab === closedFile
            ? (nextOpenFiles[0] ?? null)
            : s.activeFileTab;
      const nextSplitOpen = closedFile && s.splitEditorFile === closedFile ? false : s.splitEditorOpen;
      const nextSplitFile = closedFile && s.splitEditorFile === closedFile ? null : s.splitEditorFile;
      const closingBrowser = closingTab?.kind === "browser";
      return {
        openDockTabs: nextTabs,
        activeDockTabId: nextActiveId,
        rightPanelTab: nextRightTab,
        openFiles: nextOpenFiles,
        dirtyFileTabs: nextDirtyFiles,
        activeFileTab: nextActiveFileTab,
        splitEditorOpen: nextSplitOpen,
        splitEditorFile: nextSplitFile,
        ...(closingBrowser && isConversationLayoutBusy(s)
          ? { browserAutoFocusDismissed: true, userPinnedChatLayout: true }
          : {}),
        ...(activeTab?.kind === "subagent" && activeTab.subagentId
          ? { activeSubagentId: activeTab.subagentId }
          : {}),
        ...persistDockToScopeMaps(s, nextTabs, nextActiveId),
      };
    }),
  setActiveDockTab: (tabId) =>
    set((s) => {
      if (tabId === LAUNCHER_TAB_ID) {
        return {
          activeDockTabId: LAUNCHER_TAB_ID,
          rightPanelOpen: true,
          ...(isConversationLayoutBusy(s) ? { userPinnedChatLayout: true } : {}),
        };
      }
      const tab = s.openDockTabs.find((t) => t.id === tabId);
      if (!tab) return {};
      const nextRightTab = tabToRightPanelTab(tab, s.rightPanelTab);
      const patch: Partial<AppState> = {
        activeDockTabId: tab.id,
        rightPanelTab: nextRightTab,
        rightPanelOpen: true,
        ...(tab.kind === "browser"
          ? { browserAutoFocusDismissed: false }
          : isConversationLayoutBusy(s)
            ? { userPinnedChatLayout: true }
            : {}),
        ...persistDockToScopeMaps(s, s.openDockTabs, tab.id),
      };
      if (s.activeConversationId) {
        patch.rightPanelTabByConversation = {
          ...s.rightPanelTabByConversation,
          [s.activeConversationId]: nextRightTab,
        };
      }
      if (tab.kind === "subagent" && tab.subagentId) {
        patch.activeSubagentId = tab.subagentId;
      }
      if (tab.kind === "file" && tab.filePath) {
        patch.activeFileTab = tab.filePath;
        if (!s.openFiles.includes(tab.filePath)) {
          patch.openFiles = [...s.openFiles, tab.filePath];
        }
      }
      return patch;
    }),
  openNewBrowserTab: (initialUrl) => {
    const suffix =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10);
    const sessionKey = `tab-${suffix}`;
    const cleanUrl = initialUrl?.trim() || undefined;
    const tab = createBrowserDockTab({
      sessionKey,
      initialUrl: cleanUrl,
      url: cleanUrl,
      actorSource: "user",
    });
    get().openDockTab(tab, { focus: true, openPanel: true });
    return tab.id;
  },
  openMediaDockTab: (opts) => {
    const tab = createMediaDockTab(opts);
    get().openDockTab(tab, { focus: true, openPanel: true });
    return tab.id;
  },
  openFileDockTab: (filePath) => {
    if (OFFICE_FILE_EXT_RE.test(filePath)) {
      get().openFileTab(filePath);
      return;
    }
    if (isMediaFilePath(filePath)) {
      get().openMediaDockTab({
        key: `file:${filePath}`,
        src: `/api/workspace/file?raw=true&path=${encodeURIComponent(filePath)}`,
        title: baseFileName(filePath),
        filePath,
        scope: "project",
      });
      return;
    }
    const tab = createFileDockTab(filePath);
    get().openFileTab(filePath);
    get().openDockTab(tab, { focus: true, openPanel: true });
  },
  openSubagentDockTab: (subagentId, name) => {
    const tab = createSubagentDockTab(subagentId, name);
    set({ activeSubagentId: subagentId });
    get().openDockTab(tab, { focus: true, openPanel: true });
  },
  openLauncherTab: () => set({ activeDockTabId: LAUNCHER_TAB_ID, rightPanelOpen: true }),
  upsertBrowserDockTab: (opts) =>
    set((s) => {
      const targetConvId =
        opts.conversationId !== undefined ? opts.conversationId : s.activeConversationId;
      const isCurrentConv = !targetConvId || targetConvId === s.activeConversationId;
      const targetId = browserDockTabId(opts.sessionKey);

      if (opts.closed) {
        if (isCurrentConv) {
          const { tabs: nextTabs, nextActiveId } = removeDockTab(
            s.openDockTabs,
            s.activeDockTabId,
            targetId,
          );
          const nextActiveTab =
            nextActiveId && nextActiveId !== LAUNCHER_TAB_ID
              ? nextTabs.find((t) => t.id === nextActiveId)
              : undefined;
          return {
            openDockTabs: nextTabs,
            activeDockTabId: nextActiveId,
            rightPanelTab: nextActiveTab
              ? tabToRightPanelTab(nextActiveTab, s.rightPanelTab)
              : s.rightPanelTab,
            ...persistDockToScopeMaps(s, nextTabs, nextActiveId),
          };
        }
        const convKey = convDockScopeKey(targetConvId);
        const prevConvTabs = s.dockConvTabsByConversation[convKey] ?? [];
        const { tabs: nextConvTabs, nextActiveId } = removeDockTab(
          prevConvTabs,
          s.dockActiveConvTabByConversation[convKey] ?? null,
          targetId,
        );
        return {
          dockConvTabsByConversation: {
            ...s.dockConvTabsByConversation,
            [convKey]: nextConvTabs,
          },
          dockActiveConvTabByConversation: {
            ...s.dockActiveConvTabByConversation,
            [convKey]: nextActiveId === LAUNCHER_TAB_ID ? null : nextActiveId,
          },
        };
      }

      const convKey = convDockScopeKey(targetConvId);
      const sourceTabs = isCurrentConv
        ? s.openDockTabs
        : (s.dockConvTabsByConversation[convKey] ?? []);
      const existing = sourceTabs.find((t) => t.id === targetId);
      const mergedUrl = opts.url !== undefined ? opts.url : existing?.url;
      const mergedTitle =
        opts.title !== undefined
          ? opts.title
          : opts.url !== undefined
            ? undefined
            : existing?.title;
      const tab = createBrowserDockTab({
        sessionKey: opts.sessionKey,
        url: mergedUrl,
        initialUrl: existing?.initialUrl,
        title: mergedTitle,
        busy: opts.busy !== undefined ? opts.busy : existing?.busy,
        actorSource: opts.actorSource !== undefined ? opts.actorSource : existing?.actorSource,
      });

      if (!isCurrentConv) {
        const nextConvTabs = upsertDockTab(sourceTabs, tab);
        return {
          dockConvTabsByConversation: {
            ...s.dockConvTabsByConversation,
            [convKey]: nextConvTabs,
          },
          ...(opts.autoFocus
            ? {
                dockActiveConvTabByConversation: {
                  ...s.dockActiveConvTabByConversation,
                  [convKey]: tab.id,
                },
              }
            : {}),
        };
      }

      const nextTabs = upsertDockTab(s.openDockTabs, tab);
      const nextActiveId = opts.autoFocus ? tab.id : s.activeDockTabId;
      const patch: Partial<AppState> = {
        openDockTabs: nextTabs,
        ...persistDockToScopeMaps(s, nextTabs, nextActiveId),
      };
      if (opts.autoFocus) {
        patch.activeDockTabId = tab.id;
        patch.rightPanelTab = "browser";
        patch.rightPanelOpen = true;
        if (s.activeConversationId) {
          patch.rightPanelTabByConversation = {
            ...s.rightPanelTabByConversation,
            [s.activeConversationId]: "browser",
          };
        }
      }
      return patch;
    }),
  setActiveArtifactPath: (path, conversationId?) => {
    set((s) => {
      const convId = conversationId ?? s.activeConversationId;
      const patch: Partial<AppState> = {};
      if (convId) {
        patch.activeArtifactByConversation = {
          ...s.activeArtifactByConversation,
          [convId]: path,
        };
      }
      if (!convId || convId === s.activeConversationId) {
        patch.activeArtifactPath = path;
      }
      return patch;
    });
  },
  setArtifactsList: (paths, conversationId?) => {
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const p of paths) {
      if (!p) continue;
      const key = p.replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, "").replace(/\\/g, "/").split("/").pop()?.toLowerCase() || p;
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(p);
      }
    }
    set((s) => {
      const convId = conversationId ?? s.activeConversationId;
      const patch: Partial<AppState> = {};
      if (convId) {
        patch.artifactsByConversation = {
          ...s.artifactsByConversation,
          [convId]: unique,
        };
      }
      if (!convId || convId === s.activeConversationId) {
        patch.artifactsList = unique;
      }
      return patch;
    });
  },
  addArtifact: (path, conversationId?) =>
    set((s) => {
      const convId = conversationId ?? s.activeConversationId;
      const key = (path ?? "").replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, "").replace(/\\/g, "/").split("/").pop()?.toLowerCase() || path;
      const targetList = convId ? (s.artifactsByConversation[convId] ?? []) : s.artifactsList;
      const filtered = targetList.filter((p) => {
        const k = p.replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, "").replace(/\\/g, "/").split("/").pop()?.toLowerCase() || p;
        return k !== key;
      });
      const nextList = [path, ...filtered];
      const patch: Partial<AppState> = {
        rightPanelTab: "artifacts",
        rightPanelOpen: true,
      };
      if (convId) {
        patch.artifactsByConversation = {
          ...s.artifactsByConversation,
          [convId]: nextList,
        };
        patch.activeArtifactByConversation = {
          ...s.activeArtifactByConversation,
          [convId]: path,
        };
      }
      if (!convId || convId === s.activeConversationId) {
        const artTab = createDockTabForPanel("artifacts");
        const nextTabs = upsertDockTab(s.openDockTabs, artTab);
        patch.artifactsList = nextList;
        patch.activeArtifactPath = path;
        patch.rightPanelTab = "artifacts";
        patch.rightPanelOpen = true;
        patch.openDockTabs = nextTabs;
        patch.activeDockTabId = artTab.id;
        Object.assign(patch, persistDockToScopeMaps(s, nextTabs, artTab.id));
        if (convId) {
          patch.rightPanelTabByConversation = {
            ...s.rightPanelTabByConversation,
            [convId]: "artifacts",
          };
        }
      }
      return patch;
    }),
  removeArtifact: (path, conversationId?) =>
    set((s) => {
      const convId = conversationId ?? s.activeConversationId;
      const targetKey = (path ?? "").replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, "").replace(/\\/g, "/").split("/").pop()?.toLowerCase() || path;
      const targetList = convId ? (s.artifactsByConversation[convId] ?? []) : s.artifactsList;
      const nextList = targetList.filter((p) => {
        const k = p.replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, "").replace(/\\/g, "/").split("/").pop()?.toLowerCase() || p;
        return k !== targetKey;
      });
      const currentActive = convId ? (s.activeArtifactByConversation[convId] ?? s.activeArtifactPath) : s.activeArtifactPath;
      const activeKey = (currentActive ?? "").replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, "").replace(/\\/g, "/").split("/").pop()?.toLowerCase();
      const nextActive =
        activeKey === targetKey
          ? nextList.length > 0
            ? nextList[0]
            : null
          : currentActive;
      const patch: Partial<AppState> = {};
      if (convId) {
        patch.artifactsByConversation = {
          ...s.artifactsByConversation,
          [convId]: nextList,
        };
        patch.activeArtifactByConversation = {
          ...s.activeArtifactByConversation,
          [convId]: nextActive,
        };
      }
      if (!convId || convId === s.activeConversationId) {
        patch.artifactsList = nextList;
        patch.activeArtifactPath = nextActive;
      }
      return patch;
    }),
  loadConversationArtifacts: async (conversationId: string) => {
    if (isPendingConversationId(conversationId)) return;
    try {
      const res = await apiGet<{ artifacts?: Array<{ name: string; path: string }> }>(
        `/api/conversations/${encodeURIComponent(conversationId)}/artifacts`,
      );
      if (Array.isArray(res?.artifacts)) {
        const paths = res.artifacts.map((a) => a.path || a.name);
        set((s) => {
          const currentActive = s.activeArtifactByConversation[conversationId];
          const nextActive = currentActive && paths.includes(currentActive)
            ? currentActive
            : (paths[0] ?? null);
          const patch: Partial<AppState> = {
            artifactsByConversation: {
              ...s.artifactsByConversation,
              [conversationId]: paths,
            },
            activeArtifactByConversation: {
              ...s.activeArtifactByConversation,
              [conversationId]: nextActive,
            },
          };
          if (conversationId === s.activeConversationId) {
            patch.artifactsList = paths;
            patch.activeArtifactPath = nextActive;
          }
          return patch;
        });
      }
    } catch (e) {
      console.warn("[HermOS] loadConversationArtifacts failed:", e);
    }
  },
  generateConversationTitle: async (conversationId: string, opts?: { force?: boolean }) => {
    if (isPendingConversationId(conversationId)) return null;
    try {
      const res = await apiPost<{ title: string }>(
        `/api/conversations/${encodeURIComponent(conversationId)}/generate-title`,
        { force: opts?.force ?? false },
      );
      if (res?.title) {
        set((s) => ({
          conversations: s.conversations.map((c) =>
            c.id === conversationId ? { ...c, title: res.title } : c,
          ),
        }));
        broadcastTabSync("refresh_conversations");
        return res.title;
      }
    } catch (e) {
      console.warn("[HermOS] generateConversationTitle failed:", e);
    }
    return null;
  },
  toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
  selectProject: async (id) => {
    if (!id) {
      // Deselect project — keep current workspace but stop filtering.
      set({ selectedProjectId: null });
      return;
    }
    // switchWorkspace now sets selectedProjectId, saves/restores file tabs,
    // clears old conversations, and auto-creates a new one.
    await get().switchWorkspace(id);
  },
  toggleProjectCollapse: (id) =>
    set((s) => ({
      collapsedProjects: s.collapsedProjects.includes(id)
        ? s.collapsedProjects.filter((x) => x !== id)
        : [...s.collapsedProjects, id],
    })),
  setSettingsOpen: (v) => set({ settingsOpen: v }),
  setSettingsTab: (t) => set({ settingsTab: t, settingsOpen: true }),
  setCommandOpen: (v) => set({ commandOpen: v }),
  setShortcutsOpen: (v) => set({ shortcutsOpen: v }),
  toggleShortcutsOpen: () => set((s) => ({ shortcutsOpen: !s.shortcutsOpen })),
  setFindInFilesOpen: (v) => set({ findInFilesOpen: v }),
  toggleFindInFilesOpen: () => set((s) => ({ findInFilesOpen: !s.findInFilesOpen })),

  openFileTab: (path) => {
    if (OFFICE_FILE_EXT_RE.test(path)) {
      set((s) => {
        const officeTab = createDockTabForPanel("office");
        const nextTabs = upsertDockTab(s.openDockTabs, officeTab);
        return {
          activeOfficePath: path,
          officeRefreshNonce: s.officeRefreshNonce + 1,
          rightPanelTab: "office",
          rightPanelOpen: true,
          openDockTabs: nextTabs,
          activeDockTabId: officeTab.id,
          ...persistDockToScopeMaps(s, nextTabs, officeTab.id),
        };
      });
      return;
    }
    if (isMediaFilePath(path)) {
      get().openMediaDockTab({
        key: `file:${path}`,
        src: `/api/workspace/file?raw=true&path=${encodeURIComponent(path)}`,
        title: baseFileName(path),
        filePath: path,
        scope: "project",
      });
      return;
    }
    set((s) => {
      if (s.openFiles.includes(path)) {
        return { activeFileTab: path };
      }
      // Cap at MAX_OPEN_TABS — evict the oldest non-active tab (LRU).
      let next = s.openFiles.slice();
      if (next.length >= MAX_OPEN_TABS) {
        const victimIdx = next.findIndex(
          (p) => p !== s.activeFileTab && p !== s.splitEditorFile,
        );
        if (victimIdx >= 0) {
          next.splice(victimIdx, 1);
        } else {
          // All tabs are active (impossible since activeFileTab is one path)
          // — fall back to dropping the first one.
          next = next.slice(1);
        }
      }
      next.push(path);
      return { openFiles: next, activeFileTab: path };
    });
  },

  closeFileTab: (path) =>
    set((s) => {
      if (!s.openFiles.includes(path)) {
        // If the closed tab was somehow active, drop it too.
        return s.activeFileTab === path ? { activeFileTab: null } : s;
      }
      const next = s.openFiles.filter((p) => p !== path);
      const dirtyFileTabs = s.dirtyFileTabs.filter((p) => p !== path);
      // Focus adjacent tab when active tab is closed
      let nextActive = s.activeFileTab;
      if (s.activeFileTab === path) {
        if (next.length === 0) {
          nextActive = null;
        } else {
          const closedIdx = s.openFiles.indexOf(path);
          const clampIdx = Math.min(closedIdx, next.length - 1);
          nextActive = next[clampIdx] ?? next[0] ?? null;
        }
      }
      // Close split editor if split file tab was closed
      if (s.splitEditorFile === path) {
        return {
          openFiles: next,
          activeFileTab: nextActive,
          dirtyFileTabs,
          splitEditorOpen: false,
          splitEditorFile: null,
          splitEditorActive: "left",
        };
      }
      return { openFiles: next, activeFileTab: nextActive, dirtyFileTabs };
    }),

  setActiveFileTab: (path) =>
    set((s) => {
      if (!s.openFiles.includes(path)) return s;
      return { activeFileTab: path };
    }),

  closeAllFileTabs: () =>
    set({
      openFiles: [],
      openFilesByProject: {},
      activeFileTab: null,
      activeFileTabByProject: {},
      splitEditorOpen: false,
      splitEditorFile: null,
      splitEditorActive: "left",
      dirtyFileTabs: [],
    }),

  setFileTabDirty: (path, dirty) =>
    set((s) => {
      const has = s.dirtyFileTabs.includes(path);
      if (dirty && !has) return { dirtyFileTabs: [...s.dirtyFileTabs, path] };
      if (!dirty && has) return { dirtyFileTabs: s.dirtyFileTabs.filter((p) => p !== path) };
      return s;
    }),

  setFileWatchEnabled: (v) => {
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem(FILE_WATCH_KEY, v ? "1" : "0");
      }
    } catch {
      // ignore quota / private mode errors
    }
    set({ fileWatchEnabled: v });
  },
  toggleFileWatchEnabled: () => {
    const next = !get().fileWatchEnabled;
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem(FILE_WATCH_KEY, next ? "1" : "0");
      }
    } catch {
      // ignore
    }
    set({ fileWatchEnabled: next });
  },
  setFileWatchConnected: (v) => set({ fileWatchConnected: v }),

  setDensity: (d) => {
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem(DENSITY_KEY, d);
      }
    } catch { /* ignore */ }
    set({ density: d });
  },
  setFontSize: (s) => {
    if (!isValidFontSize(s)) {
      console.warn(`[settings] refusing out-of-range fontSize: ${JSON.stringify(s)}`);
      return;
    }
    safeSetItem(FONT_SIZE_KEY, String(s));
    set({ fontSize: s });
  },
  setLanguage: (lang) => {
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem(LANGUAGE_KEY, lang);
      }
    } catch { /* ignore */ }
    applyLanguageDocumentDir(lang);
    set({ language: lang });
  },
  setConversationWidth: (w) => {
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem(CONVERSATION_WIDTH_KEY, w);
      }
    } catch { /* ignore */ }
    set({ conversationWidth: w });
  },
  setLightThemeConfig: (cfg) => {
    if (!isValidThemePatch(cfg as Record<string, unknown>)) {
      console.warn("[settings] refusing theme patch with invalid hex");
      return;
    }
    const next = { ...get().lightThemeConfig, ...cfg };
    safeSetItem(LIGHT_THEME_KEY, JSON.stringify(next));
    set({ lightThemeConfig: next });
  },
  setDarkThemeConfig: (cfg) => {
    if (!isValidThemePatch(cfg as Record<string, unknown>)) {
      console.warn("[settings] refusing theme patch with invalid hex");
      return;
    }
    const next = { ...get().darkThemeConfig, ...cfg };
    safeSetItem(DARK_THEME_KEY, JSON.stringify(next));
    set({ darkThemeConfig: next });
  },
  resetThemeConfig: (mode) => {
    if (mode === "light") {
      try {
        if (typeof window !== "undefined") {
          window.localStorage.setItem(LIGHT_THEME_KEY, JSON.stringify(DEFAULT_LIGHT_THEME));
        }
      } catch { /* ignore */ }
      set({ lightThemeConfig: { ...DEFAULT_LIGHT_THEME } });
    } else {
      try {
        if (typeof window !== "undefined") {
          window.localStorage.setItem(DARK_THEME_KEY, JSON.stringify(DEFAULT_DARK_THEME));
        }
      } catch { /* ignore */ }
      set({ darkThemeConfig: { ...DEFAULT_DARK_THEME } });
    }
  },
  setContextConfig: (cfg) => {
    // Unknown keys are stripped (forward-compat); out-of-range known keys
    // reject the whole patch so misconfigurations stay visible.
    const clean = sanitizeContextPatch(cfg);
    if (!clean) {
      console.warn("[settings] refusing out-of-range contextConfig patch");
      return;
    }
    const next = { ...get().contextConfig, ...clean };
    safeSetItem(CONTEXT_CONFIG_KEY, JSON.stringify(next));
    set({ contextConfig: next });
  },
  setSecuritySettings: (cfg) => {
    // Validate regex before optimistic apply — invalid patterns never touch
    // state (caller shows inline error instead of a silent revert).
    if (cfg.customRedactionRegex !== undefined && !isValidRedactionRegex(cfg.customRedactionRegex)) {
      console.warn("[settings] refusing invalid customRedactionRegex");
      return;
    }
    securitySettingsSeq += 1;
    const mySeq = securitySettingsSeq;
    const next = { ...get().securitySettings, ...cfg };
    set({ securitySettings: next });
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem(SECURITY_SETTINGS_KEY, JSON.stringify(next));
      }
    } catch { /* ignore */ }
    apiPatch<{ settings: SecuritySettings }>("/api/security/settings", cfg)
      .then((res) => {
        if (res?.settings && mySeq === securitySettingsSeq) set({ securitySettings: res.settings });
      })
      .catch(() => {
        if (mySeq === securitySettingsSeq) void get().refreshSecuritySettings();
      });
  },

  refreshSecuritySettings: async () => {
    const mySeq = securitySettingsSeq;
    try {
      const data = await apiGet<{ settings: SecuritySettings }>("/api/security/settings");
      if (data?.settings && mySeq === securitySettingsSeq) {
        set({ securitySettings: data.settings });
        try {
          if (typeof window !== "undefined") {
            window.localStorage.setItem(SECURITY_SETTINGS_KEY, JSON.stringify(data.settings));
          }
        } catch { /* ignore */ }
      }
    } catch {
      /* keep local cache when the server is unreachable */
    }
  },

  setSplitEditorOpen: (v) => {
    if (v) {
      // Opening the split: keep the current activeFileTab on the left,
      // clear any previous right-side file, default focus to the left.
      set({ splitEditorOpen: true, splitEditorFile: null, splitEditorActive: "left" });
    } else {
      // Closing the split: drop the right-side file and reset focus.
      set({ splitEditorOpen: false, splitEditorFile: null, splitEditorActive: "left" });
    }
  },
  toggleSplitEditor: () => {
    const next = !get().splitEditorOpen;
    if (next) {
      set({ splitEditorOpen: true, splitEditorFile: null, splitEditorActive: "left" });
    } else {
      set({ splitEditorOpen: false, splitEditorFile: null, splitEditorActive: "left" });
    }
  },
  setSplitEditorFile: (path) => {
    if (path === null) {
      set({ splitEditorFile: null });
      return;
    }
    // Push the path into openFiles (without making it the active tab)
    // so it appears in the tab bar with an "R" badge.
    set((s) => {
      if (s.openFiles.includes(path)) {
        return { splitEditorFile: path };
      }
      // Cap at MAX_OPEN_TABS — evict the oldest non-active, non-split tab.
      let next = s.openFiles.slice();
      if (next.length >= MAX_OPEN_TABS) {
        const victimIdx = next.findIndex(
          (p) => p !== s.activeFileTab && p !== s.splitEditorFile,
        );
        if (victimIdx >= 0) {
          next.splice(victimIdx, 1);
        } else {
          next = next.slice(1);
        }
      }
      next.push(path);
      return { openFiles: next, splitEditorFile: path };
    });
  },
  setSplitEditorActive: (side) => set({ splitEditorActive: side }),

  setContextTrimmed: (info) => set({ contextTrimmed: info }),

  setPreTurnCheckpoint: (id) => set({ preTurnCheckpointId: id }),

  pushRecentCommand: (id) => {
    const next = [id, ...get().recentCommands.filter((x) => x !== id)].slice(0, MAX_RECENT_COMMANDS);
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem(RECENT_COMMANDS_KEY, JSON.stringify(next));
      }
    } catch {
      // ignore quota / private mode errors
    }
    set({ recentCommands: next });
  },
  clearRecentCommands: () => {
    try {
      if (typeof window !== "undefined") {
        window.localStorage.removeItem(RECENT_COMMANDS_KEY);
      }
    } catch {
      // ignore
    }
    set({ recentCommands: [] });
  },

  refreshCheckpoints: async (conversationId) => {
    set({ checkpointsLoading: true });
    try {
      const data = await apiGet<{ checkpoints?: Checkpoint[] }>(
        "/api/checkpoints",
        { query: { conversationId } },
      );
      const list = (data?.checkpoints ?? []).slice().sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
      set({ checkpoints: list, checkpointsLoading: false });

      // Sync preTurnCheckpointId to latest checkpoint
      if (list.length > 0) {
        const current = get().preTurnCheckpointId;
        if (!current || !list.some((cp) => cp.id === current)) {
          set({ preTurnCheckpointId: list[0].id });
        }
      } else {
        set({ preTurnCheckpointId: null });
      }
    } catch (e) {
      // Fall back to empty checkpoints on error
      if (e instanceof ApiRequestError && (e.status === 404 || e.status === 405)) {
        set({ checkpoints: [], checkpointsLoading: false });
        return;
      }
      set({ checkpoints: [], checkpointsLoading: false });
    }
  },

  createCheckpoint: async (conversationId, label, toolCallIds) => {
    set({ checkpointCreating: true });
    try {
      const body: Record<string, unknown> = { conversationId, label };
      if (toolCallIds && toolCallIds.length > 0) {
        body.toolCallIds = toolCallIds;
      }
      const res = await apiPost<{ checkpoint: Checkpoint }>("/api/checkpoints", body, {
        timeoutMs: 5 * 60_000,
      });
      const created = res.checkpoint;
      set((s) => ({ checkpoints: [created, ...s.checkpoints] }));
      return created;
    } catch (e) {
      console.error("[createCheckpoint] failed:", e);
      // Graceful null return on 404/405 or failure
      if (e instanceof ApiRequestError && (e.status === 404 || e.status === 405)) {
        return null;
      }
      return null;
    } finally {
      set({ checkpointCreating: false });
    }
  },

  /** Set subagents directly from SSE data (no API call). */
  setSubagents: (conversationId, list) => {
    if (get().subagentsConversationId === conversationId) {
      const sorted = list.slice().sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
      set((s) => {
        const subagentsById: Record<string, Subagent> = {};
        const nextPartials: Record<string, SubagentPartial> = {};
        for (const item of sorted) {
          subagentsById[item.id] = item;
          const isTerminal =
            item.status === "completed" || item.status === "failed" || item.status === "cancelled";
          if (!isTerminal && s.subagentPartialsById[item.id]) {
            nextPartials[item.id] = s.subagentPartialsById[item.id];
          }
        }
        return {
          subagents: sorted,
          subagentsById,
          subagentPartialsById: nextPartials,
          subagentsLoading: false,
          subagentsError: null,
        };
      });
    }
  },

  setSubagentsForConversation: (conversationId, list) => {
    const sorted = list.slice().sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    set((s) => {
      const sameConv = s.subagentsConversationId === conversationId;
      const subagentsById: Record<string, Subagent> = {};
      const nextPartials: Record<string, SubagentPartial> = {};
      for (const item of sorted) {
        subagentsById[item.id] = item;
        const isTerminal =
          item.status === "completed" || item.status === "failed" || item.status === "cancelled";
        if (sameConv && !isTerminal && s.subagentPartialsById[item.id]) {
          nextPartials[item.id] = s.subagentPartialsById[item.id];
        }
      }
      return {
        subagents: sorted,
        subagentsById,
        subagentPartialsById: nextPartials,
        subagentsConversationId: conversationId,
        subagentsLoading: false,
        subagentsError: null,
      };
    });
  },

  applySubagentStreamEvent: (evt) => {
    if (evt.type === "snapshot" || evt.type === "update") {
      get().setSubagentsForConversation(evt.conversationId, evt.subagents);
      return;
    }
    if (evt.type === "partial") {
      set((s) => {
        if (s.subagentsConversationId && s.subagentsConversationId !== evt.conversationId) {
          return s;
        }
        const nextPartials = { ...s.subagentPartialsById };
        if (evt.partial) {
          nextPartials[evt.sessionId] = evt.partial;
        } else {
          delete nextPartials[evt.sessionId];
        }
        const existing = s.subagentsById[evt.sessionId];
        if (!existing) {
          return { subagentPartialsById: nextPartials };
        }
        const updatedItem: Subagent = { ...existing, partial: evt.partial };
        return {
          subagentPartialsById: nextPartials,
          subagentsById: { ...s.subagentsById, [evt.sessionId]: updatedItem },
          subagents: s.subagents.map((sa) => (sa.id === evt.sessionId ? updatedItem : sa)),
        };
      });
    }
  },

  prepareSubagentsStream: (conversationId) => {
    set({ subagentsConversationId: conversationId, subagentsLoading: true, subagentsError: null });
  },

  clearSubagentsForPending: () => {
    set({
      subagents: [],
      subagentsById: {},
      subagentPartialsById: {},
      subagentsLoading: false,
      subagentsError: null,
    });
  },

  refreshSubagents: async (conversationId) => {
    // Track target conversation to ignore stale responses
    set({ subagentsLoading: true, subagentsConversationId: conversationId });
    try {
      const data = await apiGet<{ subagents?: Subagent[] }>(
        "/api/agents/subagents",
        { query: { conversationId } },
      );
      const list = (data?.subagents ?? []).slice().sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
      // Only commit if we're still on the same conversation.
      if (get().subagentsConversationId === conversationId) {
        get().setSubagentsForConversation(conversationId, list);
      }
    } catch (e) {
      if (e instanceof ApiRequestError && (e.status === 404 || e.status === 405)) {
        if (get().subagentsConversationId === conversationId) {
          set({
            subagents: [],
            subagentsById: {},
            subagentPartialsById: {},
            subagentsLoading: false,
            subagentsError: "Subagents unavailable",
          });
        }
        return;
      }
      // Suppress persistent error banner on transient 429
      if (e instanceof ApiRequestError && e.status === 429) {
        if (get().subagentsConversationId === conversationId) {
          set({ subagentsLoading: false });
        }
        return;
      }
      if (get().subagentsConversationId === conversationId) {
        set({
          subagentsLoading: false,
          subagentsError:
            e instanceof ApiRequestError ? e.message : "Failed to load subagents",
        });
      }
    }
  },

  createSubagent: async (conversationId, name, task, systemPrompt) => {
    try {
      const body: Record<string, unknown> = {
        conversationId,
        name: name.trim(),
        task: task.trim(),
      };
      if (systemPrompt && systemPrompt.trim()) {
        body.systemPrompt = systemPrompt.trim();
      }
      const res = await apiPost<{ subagent: Subagent }>(
        "/api/agents/subagents",
        body,
      );
      const created = res.subagent;
      set((s) => {
        // Only prepend if we're still on the same conversation.
        if (s.subagentsConversationId !== conversationId) return s;
        return {
          subagents: [created, ...s.subagents],
          subagentsById: { ...s.subagentsById, [created.id]: created },
        };
      });
      return created;
    } catch (e) {
      if (e instanceof ApiRequestError && (e.status === 404 || e.status === 405)) {
        throw new Error("Subagents unavailable");
      }
      throw e;
    }
  },

  deleteSubagent: async (id) => {
    // Optimistic removal so the UI feels instant.
    const prev = get().subagents;
    const prevById = get().subagentsById;
    const prevPartials = get().subagentPartialsById;
    set((s) => {
      const nextById = { ...s.subagentsById };
      delete nextById[id];
      const nextPartials = { ...s.subagentPartialsById };
      delete nextPartials[id];
      return {
        subagents: s.subagents.filter((x) => x.id !== id),
        subagentsById: nextById,
        subagentPartialsById: nextPartials,
        activeSubagentId: s.activeSubagentId === id ? null : s.activeSubagentId,
      };
    });
    try {
      await apiDelete(`/api/agents/subagents/${encodeURIComponent(id)}`);
    } catch (e) {
      set({ subagents: prev, subagentsById: prevById, subagentPartialsById: prevPartials });
      if (e instanceof ApiRequestError && (e.status === 404 || e.status === 405)) {
        throw new Error("Subagents unavailable");
      }
      throw e;
    }
  },

  stopSubagent: async (id) => {
    const approvalId = get().subagentsById[id]?.pendingPermission?.approvalId;
    try {
      await apiPost(`/api/agents/subagents/${encodeURIComponent(id)}/stop`);
    } catch (e) {
      if (e instanceof ApiRequestError && (e.status === 404 || e.status === 405)) {
        throw new Error("Subagents unavailable");
      }
      throw e;
    }
    if (approvalId) {
      try {
        toast.dismiss(`perm-${approvalId}`);
      } catch {
        /* toast may already be gone */
      }
    }
    set((s) => {
      const current = s.subagentsById[id];
      if (!current) return {};
      const cancelled: Subagent = { ...current, status: "cancelled" };
      const nextPartials = { ...s.subagentPartialsById };
      delete nextPartials[id];
      // The server cancelled this subagent's pending approval; drop its card
      // and toast instead of leaving them live forever.
      const nextByConv = { ...s.permissionPromptsByConversation };
      const nextQueue = { ...s.permissionPromptQueue };
      let nextPrompt = s.permissionPrompt;
      for (const [convId, head] of Object.entries(nextByConv)) {
        if (head.subagentId !== id) continue;
        const [promoted, ...rest] = nextQueue[convId] ?? [];
        if (promoted) nextByConv[convId] = promoted;
        else delete nextByConv[convId];
        if (rest.length) nextQueue[convId] = rest;
        else delete nextQueue[convId];
        if (nextPrompt?.id === head.id) nextPrompt = promoted ?? null;
      }
      for (const [convId, queue] of Object.entries(nextQueue)) {
        const kept = queue.filter((p) => p.subagentId !== id);
        if (kept.length) nextQueue[convId] = kept;
        else delete nextQueue[convId];
      }
      return {
        subagents: s.subagents.map((sa) => (sa.id === id ? cancelled : sa)),
        subagentsById: { ...s.subagentsById, [id]: cancelled },
        subagentPartialsById: nextPartials,
        permissionPromptsByConversation: nextByConv,
        permissionPromptQueue: nextQueue,
        permissionPrompt: nextPrompt,
      };
    });
  },

  setActiveSubagentId: (id) => set({ activeSubagentId: id }),

  setOfficeGenerating: (generating, opts) =>
    set((s) => ({
      officeGenerating: generating,
      officeLastPath: opts?.path ?? (generating ? null : s.officeLastPath),
      officeLastType: opts?.type ?? (generating ? null : s.officeLastType),
    })),

  setActiveOfficePath: (path) => set({ activeOfficePath: path }),

  triggerOfficeRefresh: () =>
    set((s) => ({ officeRefreshNonce: s.officeRefreshNonce + 1 })),

  fetchBackgroundCommands: async (conversationId) => {
    try {
      const qs = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : "";
      const res = await apiGet<{
        running?: BackgroundCommandStatusItem[];
        recentCompleted?: BackgroundCommandStatusItem[];
        serverBootId?: string | null;
      }>(`/api/workspace/commands${qs}`);
      const running = Array.isArray(res.running) ? res.running : [];
      const recentCompleted = Array.isArray(res.recentCompleted) ? res.recentCompleted : [];
      const serverBootId = typeof res.serverBootId === "string" ? res.serverBootId : null;
      set((s) => buildReconciledBgState(s, running, recentCompleted, serverBootId));
    } catch (e) {
      console.warn("[store] fetchBackgroundCommands failed:", e instanceof Error ? e.message : e);
    }
  },

  stopBackgroundCommand: async (commandId, conversationId) => {
    try {
      const res = await apiPost<{
        stoppedCount?: number;
        running?: BackgroundCommandStatusItem[];
        recentCompleted?: BackgroundCommandStatusItem[];
        serverBootId?: string | null;
      }>("/api/workspace/commands", {
        action: "stop",
        commandId,
        conversationId,
      });
      const running = Array.isArray(res.running) ? res.running : [];
      const recentCompleted = Array.isArray(res.recentCompleted) ? res.recentCompleted : [];
      const serverBootId = typeof res.serverBootId === "string" ? res.serverBootId : null;
      set((s) => buildReconciledBgState(s, running, recentCompleted, serverBootId));
      return (res.stoppedCount ?? 0) > 0;
    } catch (e) {
      console.warn("[store] stopBackgroundCommand failed:", e instanceof Error ? e.message : e);
      return false;
    }
  },

  stopAllBackgroundCommands: async (conversationId) => {
    try {
      const res = await apiPost<{
        stoppedCount?: number;
        running?: BackgroundCommandStatusItem[];
        recentCompleted?: BackgroundCommandStatusItem[];
        serverBootId?: string | null;
      }>("/api/workspace/commands", {
        action: "stop_all",
        conversationId,
      });
      const running = Array.isArray(res.running) ? res.running : [];
      const recentCompleted = Array.isArray(res.recentCompleted) ? res.recentCompleted : [];
      const serverBootId = typeof res.serverBootId === "string" ? res.serverBootId : null;
      set((s) => buildReconciledBgState(s, running, recentCompleted, serverBootId));
      return res.stoppedCount ?? 0;
    } catch (e) {
      console.warn("[store] stopAllBackgroundCommands failed:", e instanceof Error ? e.message : e);
      return 0;
    }
  },

  clearRecentBackgroundCommands: async () => {
    try {
      const res = await apiPost<{
        running?: BackgroundCommandStatusItem[];
        recentCompleted?: BackgroundCommandStatusItem[];
        serverBootId?: string | null;
      }>("/api/workspace/commands", { action: "clear_recent" });
      set({
        backgroundCommands: {
          running: Array.isArray(res.running) ? res.running : [],
          recentCompleted: Array.isArray(res.recentCompleted) ? res.recentCompleted : [],
          hydrated: true,
          serverBootId: typeof res.serverBootId === "string" ? res.serverBootId : null,
        },
      });
    } catch (e) {
      console.warn("[store] clearRecentBackgroundCommands failed:", e instanceof Error ? e.message : e);
    }
  },

  reconcileBackgroundCommandUpdate: (command) =>
    set((s) => {
      const sameCmd = (c: BackgroundCommandStatusItem) =>
        c.commandId === command.commandId || c.execId === command.execId;
      const existingRunning = s.backgroundCommands.running.find(sameCmd);
      const merged: BackgroundCommandStatusItem = {
        ...command,
        execId: existingRunning?.execId ?? command.execId,
        startedAt: command.startedAt > 0 ? command.startedAt : (existingRunning?.startedAt ?? 0),
        elapsedMs:
          command.elapsedMs > 0
            ? command.elapsedMs
            : existingRunning?.startedAt
              ? Math.max(0, Date.now() - existingRunning.startedAt)
              : (existingRunning?.elapsedMs ?? 0),
      };
      const filteredRunning = s.backgroundCommands.running.filter((c) => !sameCmd(c));
      const filteredRecent = s.backgroundCommands.recentCompleted.filter((c) => !sameCmd(c));
      const nextRunning = merged.status === "running" ? [merged, ...filteredRunning] : filteredRunning;
      const nextRecent =
        merged.status === "running"
          ? filteredRecent
          : [merged, ...filteredRecent].slice(0, 20);
      return buildReconciledBgState(
        s,
        nextRunning,
        nextRecent,
        s.backgroundCommands.serverBootId,
      );
    }),

  setEditingMessageId: (id) => set({ editingMessageId: id }),
  setComposerMode: (m) => set({ composerMode: m }),
  setSelectedProvider: (p) => set({ selectedProvider: p }),
  setSelectedModel: (m) => set({ selectedModel: m }),
  applyChatModelSelection: async (p, m) => {
    set({ selectedProvider: p, selectedModel: m });
    const convId = get().activeConversationId;
    if (!convId) return;
    // Pending conversations aren't persisted — keep the local record in sync
    // so materialization stores the model the user actually selected.
    if (isPendingConversationId(convId)) {
      set((s) => ({
        pendingConversations: s.pendingConversations.map((c) =>
          c.id === convId ? { ...c, provider: p, model: m } : c,
        ),
      }));
      savePendingConversations(get().pendingConversations);
      return;
    }
    try {
      await apiPatch(`/api/conversations/${encodeURIComponent(convId)}`, {
        provider: p,
        model: m,
      });
      await get().refreshConversations();
    } catch {
      /* best-effort — the local selection stays for the next request */
    }
  },
  setSystemPrompt: (s) => {
    const prev = get().systemPrompt;
    safeSetItem(SYSTEM_PROMPT_KEY, s);
    set((st) => {
      const convId = st.activeConversationId;
      if (!convId) return { systemPrompt: s };
      if (isPendingConversationId(convId)) {
        return {
          systemPrompt: s,
          pendingConversations: st.pendingConversations.map((p) =>
            p.id === convId ? { ...p, systemPrompt: s } : p,
          ),
        };
      }
      return {
        systemPrompt: s,
        conversations: st.conversations.map((c) =>
          c.id === convId ? { ...c, systemPrompt: s } : c,
        ),
      };
    });
    const convId = get().activeConversationId;
    if (
      s !== prev &&
      convId &&
      !isPendingConversationId(convId) &&
      get().conversations.some((c) => c.id === convId)
    ) {
      void Promise.resolve(
        apiPatch(`/api/conversations/${encodeURIComponent(convId)}`, {
          systemPrompt: s.trim(),
        }),
      ).catch(() => {});
    }
  },
  setEnabledTools: (t) => set({ enabledTools: t }),
  setComposerDraft: (s) => {
    set((st) => {
      const key = st.activeConversationId ?? FRESH_DRAFT_KEY;
      return {
        composerDraft: s,
        composerDrafts: { ...st.composerDrafts, [key]: s },
      };
    });
    saveComposerDrafts(get().composerDrafts);
  },
  setThinkingLevel: (level) => set({ thinkingLevel: level }),
  setThinkingExpanded: (id, open) => {
    set((s) => ({
      thinkingExpanded: {
        ...s.thinkingExpanded,
        [id]: open,
      },
    }));
  },
  saveScrollPosition: (conversationId, pos) => {
    set((s) => ({
      scrollPositions: {
        ...s.scrollPositions,
        [conversationId]: pos,
      },
    }));
  },

  setPermissionPrompt: (prompt, conversationId?) => {
    let accepted = false;
    set((s) => {
      const nextQueue = { ...s.permissionPromptQueue };
      if (!prompt) {
        // When conversationId is omitted (undefined), clear ALL prompts globally across all sessions.
        if (conversationId === undefined) {
          accepted =
            Object.keys(s.permissionPromptsByConversation).length > 0 ||
            Object.keys(s.permissionPromptQueue).length > 0;
          return {
            permissionPromptsByConversation: {},
            permissionPromptQueue: {},
            permissionPrompt: null,
          };
        }
        // Specific conversation targeted
        const nextByConv = { ...s.permissionPromptsByConversation };
        delete nextByConv[conversationId];
        delete nextQueue[conversationId];
        accepted =
          conversationId in s.permissionPromptsByConversation ||
          (s.permissionPromptQueue[conversationId]?.length ?? 0) > 0;
        return {
          permissionPromptsByConversation: nextByConv,
          permissionPromptQueue: nextQueue,
          permissionPrompt: conversationId === s.activeConversationId ? null : s.permissionPrompt,
        };
      }

      const convId = conversationId ?? prompt.conversationId ?? s.activeConversationId;
      if (!convId) return {};
      const candidate: PermissionPromptState = { ...prompt, conversationId: convId };
      const now = Date.now();
      // An approval the server already auto-denied must not be shown again —
      // the card would count down from zero and fire a pointless deny.
      if (!isPromptLive(candidate, now)) return {};
      const nextByConv = { ...s.permissionPromptsByConversation };
      const storedHead = nextByConv[convId];
      // An expired head must not keep blocking the queue: the server already
      // auto-denied it, so the card is stale and the next request has to be
      // shown instead.
      const head = isPromptLive(storedHead, now) ? storedHead : undefined;
      const storedQueue = nextQueue[convId] ?? [];
      const queued = pruneExpiredPrompts(storedQueue, now);
      if (queued.length) nextQueue[convId] = queued;
      else delete nextQueue[convId];

      if (storedHead?.id === candidate.id) {
        // Duplicate delivery of the displayed prompt (SSE replay / recovery
        // race). An expired head is dropped instead of shown again — the
        // server already auto-denied it.
        if (!head) {
          delete nextByConv[convId];
          accepted = false;
          return {
            permissionPromptsByConversation: nextByConv,
            permissionPromptQueue: nextQueue,
            permissionPrompt:
              convId === s.activeConversationId ? null : s.permissionPrompt,
          };
        }
        if (queued.length === storedQueue.length) return {};
        return { permissionPromptQueue: nextQueue };
      }
      if (queued.some((p) => p.id === candidate.id)) {
        // Duplicate delivery of an already queued prompt.
        if (queued.length === storedQueue.length) return {};
        return { permissionPromptQueue: nextQueue };
      }

      accepted = true;
      if (head) {
        // If a main-agent prompt arrives while a subagent prompt is displayed as head,
        // prioritize the main-agent prompt: main agent turns are blocking and have short
        // review windows (e.g. 2 min), while subagents wait in the background (up to 30 min).
        if (!candidate.subagentId && head.subagentId) {
          nextByConv[convId] = candidate;
          nextQueue[convId] = [head, ...queued];
          return {
            permissionPromptsByConversation: nextByConv,
            permissionPromptQueue: nextQueue,
            permissionPrompt:
              convId === s.activeConversationId || !s.activeConversationId
                ? candidate
                : s.permissionPrompt,
          };
        }
        // A prompt is already on screen — this one waits behind it.
        nextQueue[convId] = [...queued, candidate];
        return { permissionPromptQueue: nextQueue };
      }
      if (storedHead) delete nextByConv[convId];
      nextByConv[convId] = candidate;
      return {
        permissionPromptsByConversation: nextByConv,
        permissionPromptQueue: nextQueue,
        permissionPrompt:
          convId === s.activeConversationId || !s.activeConversationId
            ? candidate
            : s.permissionPrompt,
      };
    });
    return accepted;
  },

  resolvePermissionPrompt: async (id, decision, opts) => {
    if (permissionResolutionsInFlight.has(id)) return;
    const snapshot = get();
    const byConvEntry = Object.entries(snapshot.permissionPromptsByConversation).find(([, p]) => p.id === id);
    const current =
      byConvEntry?.[1] ??
      Object.values(snapshot.permissionPromptQueue).flat().find((p) => p.id === id) ??
      (snapshot.permissionPrompt?.id === id ? snapshot.permissionPrompt : undefined);
    if (!current) return;
    const convId = current.conversationId ?? byConvEntry?.[0] ?? snapshot.activeConversationId;

    // Map store decision strings to the API's PermissionDecision format.
    const apiDecision =
      decision === "allow-once"
        ? "allow"
        : decision === "always-allow"
          ? "always_allow"
          : "deny";

    permissionResolutionsInFlight.add(id);
    try {
      await apiPost("/api/permissions/pending", { id, decision: apiDecision });
    } catch (e) {
      // 404 means the server already settled this approval (TTL/stop) — drop
      // the local card too, but tell the user: their decision was not applied.
      // Anything else keeps the card so the user can retry.
      if (e instanceof ApiRequestError && e.status === 404) {
        if (!opts?.silent) {
          toast.error(t("permission_already_settled", get().language));
        }
      } else {
        toast.error(t("permission_decision_failed", get().language));
        return;
      }
    } finally {
      permissionResolutionsInFlight.delete(id);
    }

    if (current.toolCallId && apiDecision === "deny") {
      const toolCallId = current.toolCallId;
      set((s) => {
        const targetConv = convId ?? s.activeConversationId;
        if (!targetConv) return {};
        const msgs =
          s.messagesByConversation[targetConv] ??
          (targetConv === s.activeConversationId ? s.messages : []);
        let changed = false;
        const updated = msgs.map((m) => {
          if (!m.liveToolCalls) return m;
          // Only the message that owns the denied call may change — rebuilding
          // every message would invalidate the memoized rows for nothing.
          if (!m.liveToolCalls.some((t) => t.id === toolCallId)) return m;
          changed = true;
          const calls = m.liveToolCalls.map((t) =>
            t.id === toolCallId
              ? {
                  ...t,
                  status: "error" as const,
                  result: { error: "Permission denied by user." },
                }
              : t,
          );
          return { ...m, liveToolCalls: calls };
        });
        if (!changed) return {};
        return {
          messagesByConversation: { ...s.messagesByConversation, [targetConv]: updated },
          ...(targetConv === s.activeConversationId ? { messages: updated } : {}),
        };
      });
    }

    set((s) => {
      const nextByConv = { ...s.permissionPromptsByConversation };
      const nextQueue = { ...s.permissionPromptQueue };
      let headRemoved = false;
      for (const key of Object.keys(nextByConv)) {
        if (nextByConv[key]?.id === id) {
          delete nextByConv[key];
          if (key === convId) headRemoved = true;
        }
      }
      for (const key of Object.keys(nextQueue)) {
        const filtered = nextQueue[key].filter((p) => p.id !== id);
        if (filtered.length) nextQueue[key] = filtered;
        else delete nextQueue[key];
      }

      let promoted: PermissionPromptState | null = null;
      if (headRemoved && convId) {
        const queued = pruneExpiredPrompts(nextQueue[convId] ?? [], Date.now());
        if (queued.length) {
          // If any queued prompt is a main-agent prompt (!p.subagentId), promote it first.
          const mainIdx = queued.findIndex((p) => !p.subagentId);
          const promoteIdx = mainIdx !== -1 ? mainIdx : 0;
          promoted = queued[promoteIdx];
          nextByConv[convId] = promoted;
          const remaining = queued.filter((_, i) => i !== promoteIdx);
          if (remaining.length) nextQueue[convId] = remaining;
          else delete nextQueue[convId];
        } else {
          delete nextQueue[convId];
        }
      }

      return {
        permissionPromptsByConversation: nextByConv,
        permissionPromptQueue: nextQueue,
        permissionPrompt:
          convId && convId === s.activeConversationId
            ? (nextByConv[convId] ?? null)
            : s.permissionPrompt?.id === id
              ? promoted
              : s.permissionPrompt,
      };
    });
    // The toast that pointed at this approval has served its purpose.
    if (typeof toast?.dismiss === "function") toast.dismiss(`perm-${id}`);
  },

  setQuestionPrompt: (prompt, conversationId?) => {
    set((s) => {
      if (!prompt) {
        if (conversationId === undefined) {
          bumpQuestionMutationGen(null);
          return {
            questionPromptsByConversation: {},
            questionPrompt: null,
          };
        }
        if (conversationId) bumpQuestionMutationGen(conversationId);
        const nextByConv = { ...s.questionPromptsByConversation };
        if (conversationId) delete nextByConv[conversationId];
        return {
          questionPromptsByConversation: nextByConv,
          questionPrompt: conversationId === s.activeConversationId || !conversationId ? null : s.questionPrompt,
        };
      }
      const convId = conversationId ?? prompt.conversationId ?? s.activeConversationId;
      if (convId) bumpQuestionMutationGen(convId);
      const nextByConv = { ...s.questionPromptsByConversation };
      if (convId) {
        nextByConv[convId] = { ...prompt, conversationId: convId };
      }
      return {
        questionPromptsByConversation: nextByConv,
        questionPrompt: convId === s.activeConversationId || !s.activeConversationId ? prompt : s.questionPrompt,
      };
    });
  },

  resolveQuestionPrompt: async (id, answer) => {
    const inFlight = questionResolutionsInFlight.get(id);
    if (inFlight) return inFlight;

    const snapshot = get();
    const byConvEntry = Object.entries(snapshot.questionPromptsByConversation).find(([, p]) => p.id === id);
    const current =
      byConvEntry?.[1] ??
      (snapshot.questionPrompt?.id === id ? snapshot.questionPrompt : undefined);
    if (!current) return false;
    const convId = current.conversationId ?? byConvEntry?.[0] ?? snapshot.activeConversationId;

    const clearResolvedPrompt = () => {
      bumpQuestionMutationGen(convId);
      set((s) => {
        const nextByConv = { ...s.questionPromptsByConversation };
        if (convId) delete nextByConv[convId];
        for (const k of Object.keys(nextByConv)) {
          if (nextByConv[k]?.id === id) delete nextByConv[k];
        }
        const clearActive =
          s.questionPrompt?.id === id ||
          Boolean(convId && s.activeConversationId === convId && s.questionPrompt?.conversationId === convId);
        return {
          questionPromptsByConversation: nextByConv,
          questionPrompt: clearActive ? null : s.questionPrompt,
        };
      });
      if (typeof toast?.dismiss === "function") toast.dismiss(`quest-${id}`);
    };

    const run: Promise<boolean> = (async () => {
      try {
        await apiPost("/api/agents/questions/pending", { id, ...answer });
        clearResolvedPrompt();
        return true;
      } catch (e) {
        // Entry already resolved server-side (timeout/stop) — settle locally.
        if (e instanceof ApiRequestError && e.status === 404) {
          clearResolvedPrompt();
          return true;
        }
        // Transient failure — keep the card so the answer is not lost.
        toast.error(
          tOr(
            "question_submit_failed",
            "Failed to submit your answer. Please try again.",
            get().language,
          ),
        );
        return false;
      }
    })();

    questionResolutionsInFlight.set(id, run);
    void run
      .finally(() => {
        if (questionResolutionsInFlight.get(id) === run) {
          questionResolutionsInFlight.delete(id);
        }
      })
      .catch(() => {});
    return run;
  },

  recoverQuestionPrompt: async (conversationId: string) => {
    const snap = get();
    const existingForConv = snap.questionPromptsByConversation[conversationId];
    const existingLegacy = snap.questionPrompt;
    if (
      existingForConv ||
      (existingLegacy && (!existingLegacy.conversationId || existingLegacy.conversationId === conversationId))
    ) {
      return;
    }
    const genBefore = getQuestionMutationGen(conversationId);
    try {
      const data = await apiGet<{ pending: PendingQuestionDTO[] }>(
        "/api/agents/questions/pending",
      );
      const match = data?.pending?.find((p) => p.conversationId === conversationId);
      if (
        !match ||
        questionResolutionsInFlight.has(match.id) ||
        getQuestionMutationGen(conversationId) !== genBefore ||
        get().questionPromptsByConversation[conversationId]
      ) {
        return;
      }
      const rawCreatedAt = match.createdAt as unknown;
      const createdAt =
        typeof rawCreatedAt === "number" && Number.isFinite(rawCreatedAt)
          ? rawCreatedAt
          : typeof rawCreatedAt === "string" && Number.isFinite(Date.parse(rawCreatedAt))
            ? Date.parse(rawCreatedAt)
            : Date.now();
      const qObj: QuestionPromptState = {
        id: match.id,
        toolCallId: match.toolCallId,
        conversationId: match.conversationId,
        questions: match.questions,
        question: match.questions[0]?.question,
        options: match.questions[0]?.options ?? [],
        isMultiSelect: match.questions[0]?.isMultiSelect ?? false,
        createdAt,
      };
      set((s) => ({
        questionPromptsByConversation: {
          ...s.questionPromptsByConversation,
          [conversationId]: qObj,
        },
        questionPrompt:
          conversationId === s.activeConversationId || !s.activeConversationId
            ? qObj
            : s.questionPrompt,
      }));
    } catch (e) {
      console.warn("[HermOS] recoverQuestionPrompt failed for", conversationId, ":", e);
    }
  },

  recoverPermissionPrompt: async (conversationId: string) => {
    const before = get();
    // Only skip when THIS conversation already has a prompt; a prompt from
    // another conversation must never block recovery (parallel sessions).
    const now = Date.now();
    const liveHead = isPromptLive(before.permissionPromptsByConversation[conversationId], now);
    const liveQueue = pruneExpiredPrompts(before.permissionPromptQueue[conversationId] ?? [], now);
    if (liveHead || liveQueue.length > 0) {
      return;
    }
    try {
      const data = await apiGet<{ pending: unknown[] }>("/api/permissions/pending");
      // Oldest first so queued prompts resolve in request order.
      const matches = (data?.pending ?? [])
        .map((raw) => parsePendingApproval(raw))
        .filter((p): p is NonNullable<typeof p> => p !== null)
        .filter((p) => p.conversationId === conversationId)
        .reverse();
      for (const match of matches) {
        get().setPermissionPrompt(
          {
            id: match.approvalId,
            conversationId: match.conversationId,
            action: match.action,
            target: match.target,
            toolCallId: match.toolCallId,
            toolName: match.toolName,
            subagentId: match.subagentId,
            subagentName: match.subagentName,
            createdAt: match.createdAt,
            ttlMs: match.ttlMs,
          },
          conversationId,
        );
      }
    } catch (e) {
      console.warn("[HermOS] recoverPermissionPrompt failed for", conversationId, ":", e);
    }
  },

  searchConversations: async (q) => {
    const query = q.trim();
    if (!query) return get().conversations;
    // Require >=3 characters for server-side search
    if (query.length < 3) return null;
    try {
      const data = await apiGet<{ conversations: ConversationDTO[] }>(
        "/api/conversations/search",
        { query: { q: query } },
      );
      return data?.conversations ?? [];
    } catch (e) {
      // Fall back to client-side search on failure
      if (e instanceof ApiRequestError && (e.status === 404 || e.status === 405)) {
        return null;
      }
      return null;
    }
  },

  setBulkSelectMode: (v) => {
    if (!v) {
      // Clear selection when exiting bulk mode
      set({ bulkSelectMode: false, selectedConversationIds: new Set<string>() });
    } else {
      set({ bulkSelectMode: true });
    }
  },

  toggleConversationSelected: (id) => {
    set((s) => {
      const next = new Set(s.selectedConversationIds);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { selectedConversationIds: next };
    });
  },

  setConversationSelected: (id, selected) => {
    set((s) => {
      const next = new Set(s.selectedConversationIds);
      if (selected) next.add(id);
      else next.delete(id);
      return { selectedConversationIds: next };
    });
  },

  selectAllConversations: () => {
    set((s) => ({
      selectedConversationIds: new Set(s.conversations.map((c) => c.id)),
    }));
  },

  clearSelectedConversations: () => {
    set({ selectedConversationIds: new Set<string>() });
  },

  bulkDeleteConversations: async (ids) => {
    if (ids.length === 0) return 0;
    set({ bulkDeleting: true });
    let deleted = 0;
    try {
      // Try bulk delete endpoint with fallback to single-delete route
      try {
        const res = await fetch("/api/conversations/bulk", {
          method: "DELETE",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ids }),
          credentials: "include",
        });
        if (!res.ok) {
          let message = `Bulk delete failed (${res.status})`;
          try {
            const env = (await res.json()) as { error?: string };
            if (env?.error) message = env.error;
          } catch {
            // not JSON — keep the generic message
          }
          throw new ApiRequestError(message, undefined, res.status);
        }
        deleted = ids.length;
      } catch {
        // Fallback: delete conversations sequentially
        const results = await Promise.all(
          ids.map(async (id) => {
            try {
              await apiDelete(`/api/conversations/${encodeURIComponent(id)}`);
              return true;
            } catch {
              return false;
            }
          }),
        );
        deleted = results.filter(Boolean).length;
      }

      // Clean up local conversation state and refresh
      const idSet = new Set(ids);
      for (const id of ids) {
        const targetPrompts = [
          ...(get().permissionPromptsByConversation[id] ? [get().permissionPromptsByConversation[id]] : []),
          ...(get().permissionPromptQueue[id] ?? []),
        ];
        for (const p of targetPrompts) {
          if (typeof toast?.dismiss === "function") toast.dismiss(`perm-${p.id}`);
        }
        const targetQuest = get().questionPromptsByConversation[id];
        if (targetQuest && typeof toast?.dismiss === "function") {
          toast.dismiss(`quest-${targetQuest.id}`);
        }
        bumpQuestionMutationGen(id);
      }
      set((s) => {
        // Build cleaned versions of all per-conversation maps in one pass.
        const cleanMap = <V>(rec: Record<string, V>): Record<string, V> => {
          const out: Record<string, V> = {};
          for (const k of Object.keys(rec)) {
            if (!idSet.has(k)) out[k] = rec[k];
          }
          return out;
        };
        const activeDeleted = Boolean(s.activeConversationId && idSet.has(s.activeConversationId));
        const clearBrowser =
          activeDeleted ||
          (s.browserActivity.conversationId != null && idSet.has(s.browserActivity.conversationId));
        return {
          conversations: s.conversations.filter((c) => !idSet.has(c.id)),
          activeConversationId: activeDeleted ? null : s.activeConversationId,
          messages: activeDeleted ? [] : s.messages,
          artifactsList: activeDeleted ? [] : s.artifactsList,
          activeArtifactPath: activeDeleted ? null : s.activeArtifactPath,
          checkpoints: activeDeleted ? [] : s.checkpoints,
          subagents: activeDeleted ? [] : s.subagents,
          subagentsById: activeDeleted ? {} : s.subagentsById,
          subagentPartialsById: activeDeleted ? {} : s.subagentPartialsById,
          subagentsConversationId: activeDeleted ? null : s.subagentsConversationId,
          activeSubagentId: activeDeleted ? null : s.activeSubagentId,
          ...(clearBrowser
            ? {
                browserAgentActive: false,
                browserActivity: {
                  active: false,
                  source: null,
                  tool: null,
                  url: null,
                  conversationId: null,
                  sessionKey: null,
                  parentConversationId: null,
                },
              }
            : {}),
          ...pruneConversationDockTabs(s, idSet, activeDeleted),
          selectedConversationIds: new Set<string>(),
          bulkSelectMode: false,
          messagesByConversation: cleanMap(s.messagesByConversation),
          streamingStateByConversation: cleanMap(s.streamingStateByConversation),
          artifactsByConversation: cleanMap(s.artifactsByConversation),
          activeArtifactByConversation: cleanMap(s.activeArtifactByConversation),
          rightPanelTabByConversation: cleanMap(s.rightPanelTabByConversation),
          dockConvTabsByConversation: cleanMap(s.dockConvTabsByConversation),
          dockActiveConvTabByConversation: cleanMap(s.dockActiveConvTabByConversation),
          activeTodosByConversation: cleanMap(s.activeTodosByConversation),
          thinkingExpanded: cleanMap(s.thinkingExpanded),
          scrollPositions: cleanMap(s.scrollPositions),
          compactionByConversation: cleanMap(s.compactionByConversation),
          activeRuntimeContextByConversation: cleanMap(s.activeRuntimeContextByConversation),
          queuedMessagesByConversation: cleanMap(s.queuedMessagesByConversation),
          queuedAnsweredByConversation: cleanMap(s.queuedAnsweredByConversation),
          permissionPromptsByConversation: cleanMap(s.permissionPromptsByConversation),
          permissionPromptQueue: cleanMap(s.permissionPromptQueue),
          questionPromptsByConversation: cleanMap(s.questionPromptsByConversation),
          permissionPrompt:
            s.permissionPrompt?.conversationId && idSet.has(s.permissionPrompt.conversationId)
              ? null
              : s.permissionPrompt,
          questionPrompt:
            s.questionPrompt?.conversationId && idSet.has(s.questionPrompt.conversationId)
              ? null
              : s.questionPrompt,
        };
      });

      // Best-effort refresh so the sidebar reflects the server-side truth.
      saveQueuedMessages(get().queuedMessagesByConversation);
      for (const id of ids) {
        seenOnServerIdsByConv.delete(id);
        bumpConversationMutation(id);
      }
      if (get().activeConversationId === null) {
        saveActiveConversationId(null);
      }
      void get().refreshConversations();
      return deleted;
    } finally {
      set({ bulkDeleting: false });
    }
  },

  findPrecedingUserMessage: (messageId) => {
    const msgs = get().messages;
    const idx = msgs.findIndex((m) => m.id === messageId);
    if (idx <= 0) return null;
    for (let i = idx - 1; i >= 0; i--) {
      if (msgs[i].role === "user") return msgs[i];
    }
    return null;
  },

  removeMessage: (messageId, conversationId?, opts?) => {
    const convId = conversationId ?? get().activeConversationId ?? "";
    if (convId) {
      if (opts?.tombstone) addUndoTombstones(convId, [messageId]);
      bumpConversationMutation(convId);
    }
    set((s) => {
      // Remove message from target conversation
      const targetConvId = conversationId ?? s.activeConversationId ?? "";
      const isActive = !targetConvId || targetConvId === s.activeConversationId;

      // Clean messages from active list (when targeting active conv) and per-conversation cache
      const filteredActive = isActive ? s.messages.filter((m) => m.id !== messageId) : s.messages;
      const activeChanged = isActive && filteredActive.length !== s.messages.length;

      const prevConvList = targetConvId ? (s.messagesByConversation[targetConvId] ?? []) : [];
      const filteredConv = prevConvList.filter((m) => m.id !== messageId);
      const convChanged = filteredConv.length !== prevConvList.length;

      if (!activeChanged && !convChanged) return s;

      return {
        messages: activeChanged ? filteredActive : s.messages,
        messagesByConversation: convChanged && targetConvId
          ? { ...s.messagesByConversation, [targetConvId]: filteredConv }
          : s.messagesByConversation,
      };
    });
  },

  removeMessageAndAfter: (messageId, conversationId?) => {
    truncateConversationMessages(get, set, messageId, false, conversationId);
  },

  removeMessagesAfter: (messageId, conversationId?) => {
    truncateConversationMessages(get, set, messageId, true, conversationId);
  },

  updateMessageContent: (messageId, content, conversationId?) => {
    const convId = conversationId ?? get().activeConversationId ?? "";
    if (convId) bumpConversationMutation(convId);
    set((s) => {
      const targetConvId = conversationId ?? s.activeConversationId ?? "";
      const list =
        (targetConvId ? s.messagesByConversation[targetConvId] : undefined) ??
        (targetConvId === (s.activeConversationId ?? "") ? s.messages : []);
      const updated = list.map((m) =>
        m.id === messageId ? { ...m, content } : m,
      );
      return {
        ...(targetConvId === (s.activeConversationId ?? "") ? { messages: updated } : {}),
        messagesByConversation: targetConvId
          ? { ...s.messagesByConversation, [targetConvId]: updated }
          : s.messagesByConversation,
      };
    });
  },

  persistMessageEdit: async (conversationId, messageId, content) => {
    // Persist edited message content to server
    try {
      await apiPatch(
        `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`,
        { content },
      );
      return true;
    } catch (e) {
      // Endpoint not ready yet — keep the optimistic local update.
      if (e instanceof ApiRequestError && (e.status === 404 || e.status === 405)) {
        return false;
      }
      // Other errors: keep local-only but signal that the server rejected it.
      return false;
    }
  },

  branchConversation: async (messageId) => {
    const state = get();
    const srcConvId = state.activeConversationId;
    if (!srcConvId) return null;
    try {
      // Server-side clone (conversation row + message prefix) in one
      // transaction — the branched history is durable immediately, so a
      // reload shows the full transcript.
      const res = await apiPost<{ conversation: ConversationDTO }>(
        `/api/conversations/${encodeURIComponent(srcConvId)}/branch`,
        { messageId },
      );
      const created = res.conversation;
      set((s) => ({ conversations: [created, ...s.conversations] }));
      broadcastTabSync("refresh_conversations");
      await get().selectConversation(created.id);
      return created.id;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to branch conversation";
      set({ streamError: msg });
      toast.error(msg);
      return null;
    }
  },

  createMcpServer: async (req) => {
    try {
      const res = await apiPost<{ server: McpServerDTO }>("/api/mcp/servers", req);
      // Refresh MCP server list from backend
      await get().refreshMcpServers();
      broadcastTabSync("refresh_mcp");
      return res.server;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to create MCP server";
      set({ streamError: msg });
      toast.error(msg);
      return null;
    }
  },

  updateMcpServer: async (id, patch) => {
    try {
      const res = await apiPatch<{ server: McpServerDTO }>(
        `/api/mcp/servers/${encodeURIComponent(id)}`,
        patch,
      );
      const updated = res.server;
      set((s) => ({ mcpServers: s.mcpServers.map((x) => (x.id === id ? updated : x)) }));
      broadcastTabSync("refresh_mcp");
      return updated;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to update MCP server";
      set({ streamError: msg });
      toast.error(msg);
      return null;
    }
  },

  deleteMcpServer: async (id) => {
    try {
      await apiDelete(`/api/mcp/servers/${encodeURIComponent(id)}`);
      set((s) => ({ mcpServers: s.mcpServers.filter((x) => x.id !== id) }));
      broadcastTabSync("refresh_mcp");
      return true;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to remove MCP server";
      set({ streamError: msg });
      toast.error(msg);
      return false;
    }
  },

  connectMcpServer: async (id) => {
    try {
      const res = await apiPost<{ server: McpServerDTO }>(
        `/api/mcp/servers/${encodeURIComponent(id)}/connect`,
        {},
        { timeoutMs: 5 * 60_000 },
      );
      const updated = res.server;
      set((s) => ({ mcpServers: s.mcpServers.map((x) => (x.id === id ? updated : x)) }));
      broadcastTabSync("refresh_mcp");
      if (updated.status === "error") {
        toast.error(updated.lastError || `Failed to connect ${updated.name}`);
        return false;
      }
      return true;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to connect MCP server";
      set((s) => ({
        streamError: msg,
        mcpServers: s.mcpServers.map((x) =>
          x.id === id ? { ...x, status: "error" as const, lastError: msg } : x,
        ),
      }));
      toast.error(msg);
      return false;
    }
  },

  disconnectMcpServer: async (id) => {
    // Optimistically mark disconnected locally, then reconcile with server.
    set((s) => ({
      mcpServers: s.mcpServers.map((x) =>
        x.id === id ? { ...x, status: "disconnected" as const, tools: [] } : x,
      ),
    }));
    try {
      await apiPost(`/api/mcp/servers/${encodeURIComponent(id)}/disconnect`, {});
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to disconnect MCP server";
      toast.error(msg);
    }
    await get().refreshMcpServers();
    broadcastTabSync("refresh_mcp");
  },

  installPlugin: async (p) => {
    try {
      const body = {
        name: p.name,
        description: p.description ?? "",
        type: p.type ?? ("plugin" as const),
        source: p.source ?? "marketplace",
        manifest: p.manifest,
      };
      const res = await apiPost<{ plugin: PluginDTO }>("/api/plugins", body);
      await get().refreshPlugins();
      await get().refreshSkills();
      broadcastTabSync("refresh_integrations");
      return res.plugin;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to install plugin";
      set({ streamError: msg });
      toast.error(msg);
      return null;
    }
  },

  configurePlugin: async (id, config) => {
    try {
      const res = await apiPatch<{ plugin: PluginDTO }>(
        `/api/plugins/${encodeURIComponent(id)}/config`,
        { config },
      );
      const updated = res.plugin;
      set((s) => ({
        plugins: s.plugins.map((x) => (x.id === id ? updated : x)),
        skills: s.skills.map((x) => (x.id === id ? updated : x)),
      }));
      broadcastTabSync("refresh_integrations");
      return updated;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to save configuration";
      set({ streamError: msg });
      toast.error(msg);
      return null;
    }
  },

  togglePlugin: async (id, enabled) => {
    try {
      const res = await apiPost<{ plugin: PluginDTO }>(
        `/api/plugins/${encodeURIComponent(id)}/toggle`,
        { enabled },
      );
      const updated = res.plugin;
      set((s) => ({
        plugins: s.plugins.map((x) => (x.id === id ? updated : x)),
        skills: s.skills.map((x) => (x.id === id ? updated : x)),
      }));
      broadcastTabSync("refresh_integrations");
      return true;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to toggle plugin";
      set({ streamError: msg });
      toast.error(msg);
      return false;
    }
  },

  deletePlugin: async (id) => {
    try {
      await apiDelete(`/api/plugins/${encodeURIComponent(id)}`);
      set((s) => ({
        plugins: s.plugins.filter((x) => x.id !== id),
        skills: s.skills.filter((x) => x.id !== id),
      }));
      broadcastTabSync("refresh_integrations");
      return true;
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : "Failed to delete plugin";
      set({ streamError: msg });
      toast.error(msg);
      return false;
    }
  },

  saveProviderKey: async (req) => {
    const res = await apiPost<{ key: ProviderKeyDTO }>("/api/providers/keys", req);
    const saved = res.key;
    set((s) => {
      const others = s.providerKeys.filter((k) => k.provider !== req.provider);
      return { providerKeys: [...others, saved] };
    });
  },

  removeProviderKey: async (provider) => {
    await apiDelete(`/api/providers/keys/${encodeURIComponent(provider)}`);
    set((s) => ({ providerKeys: s.providerKeys.filter((k) => k.provider !== provider) }));
  },

  testProviderKey: async (provider) => {
    try {
      const res = await apiPost<{ ok: boolean; latencyMs?: number; error?: string }>(
        "/api/providers/test",
        { provider },
        { timeoutMs: 2 * 60_000 },
      );
      return res ?? { ok: false, error: "No response" };
    } catch (e) {
      return {
        ok: false,
        error: e instanceof ApiRequestError ? e.message : "Test failed",
      };
    }
  },

  runTerminal: async (req, opts?: { signal?: AbortSignal }) => {
    try {
      // Execute terminal command with 10-minute timeout. Caller may abort
      // via AbortSignal (Stop button) — abort surfaces as ApiRequestError.
      const res = await apiPost<TerminalResponse>("/api/terminal/run", req, {
        timeoutMs: 10 * 60_000,
        signal: opts?.signal,
      });
      return res;
    } catch (e) {
      return {
        ok: false,
        stdout: "",
        stderr: e instanceof ApiRequestError ? e.message : "Terminal request failed",
        exitCode: 1,
        command: req.command,
        blocked: false,
      };
    }
  },
}));

import { safeParsePartial as safeParseArgs } from "@/lib/safe-json";

export { DEFAULT_SYSTEM_PROMPT };

