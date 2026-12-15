import type { AgentMode } from "@/lib/types";
import { browserSubagentScopeKey, clearBrowserUseSession } from "./subagent-permissions";
import { cancelPendingApproval } from "../permissions-prompt";

export type SubagentStatus =
  | "pending"
  | "running"
  | "thinking"
  | "tool_exec"
  | "awaiting_permission"
  | "completing"
  | "completed"
  | "failed"
  | "cancelled";

/** Terminal statuses never transition again on their own (only an explicit revive). */
export function isTerminalSubagentStatus(status: SubagentStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

/** Live permission request raised by a subagent and shown to the user. */
export interface SubagentPendingPermission {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  action: string | null;
  target: string;
  createdAt: number;
  /** Auto-deny window, or null for indefinite (no expiration). */
  ttlMs: number | null;
}

export interface SubagentSessionMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  thinking?: string;
  toolCallId?: string;
  /**
   * Epoch-ms append time, stamped centrally by appendMessage. Rendered as a
   * `[YYYY-MM-DD HH:mm]` marker on user/tool turns (wire + compaction
   * transcripts) so long-running workers keep a sense of elapsed time.
   */
  createdAt?: number;
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  /**
   * Provider-measured token usage for the turn that produced this message
   * (last usage frame wins). Accounting metadata only — never sent on the wire.
   */
  measuredUsage?: {
    promptTokens?: number;
    completionTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

/** Live streaming tool-call summary carried in `SubagentPartial`. */
export interface SubagentPartialToolCall {
  id: string;
  name: string;
  status?: "streaming" | "running" | "completed" | "error";
}

/** Live token-streamed partial turn before durable commit via `appendMessage`. */
export interface SubagentPartial {
  content: string;
  thinking?: string;
  toolCalls?: SubagentPartialToolCall[];
}

export interface SubagentSession {
  id: string;
  parentConversationId: string;
  userId: string;
  name: string;
  task: string;
  systemPrompt: string;
  allowedTools: string[];
  status: SubagentStatus;
  messages: SubagentSessionMessage[];
  report?: SubagentReport;
  error?: string;
  revives: number;
  partial?: SubagentPartial;
  /** Parent agent mode at spawn — the worker enforces the same mode gates (architect = read-only). */
  agentMode: AgentMode;
  /** Timestamp when the current execution run was kicked off (spawn or revive). */
  lastRunStartedAt?: number;
  /** Non-null while the worker is blocked on a user permission decision. */
  pendingPermission?: SubagentPendingPermission;
  /** UI language for localized thinking and reporting. */
  uiLanguage?: string;
  /**
   * Set when a transcript rollback discarded this session's work. The session
   * is kept (so the delivery watcher can tell "rolled back" from "evicted")
   * but it must never be reported again: its transcript is gone, and a
   * "removed before completing" note would make the agent redo the work the
   * user just discarded.
   */
  rolledBack?: boolean;
  /**
   * Provider-measured token totals accumulated across all iterations
   * (sum of per-message measuredUsage). Observable via session subscribers
   * for spend attribution; never sent on the wire.
   */
  totalMeasuredUsage?: {
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  /** Model context window resolved for this run (drives the context ring). */
  contextWindow?: number;
  /** Parent run's context-governance settings, inherited at spawn. */
  contextConfig?: Partial<import("@/lib/ai/context-budget").ContextConfig>;
  /** MCP server allowlist inherited from the parent run (undefined = all connected). */
  allowedMcpServerIds?: string[];
  /** Effective input budget after output/compaction reserves. */
  maxInputTokens?: number;
  /** Prompt tokens of the most recent model request (measured when reported). */
  lastPromptTokens?: number;
  /** True while lastPromptTokens is a local estimate, not provider usage. */
  lastPromptTokensEstimated?: boolean;
  /** How many auto-compactions have been applied to this session's history. */
  compactionCount?: number;
  createdAt: number;
  completedAt?: number;
  provider: string;
  model: string;
  checkpointId?: string;
  thinkingLevel?: string;
  /** Optional max iterations cap for this subagent session (default: uncapped / HERMOS_MAX_SUBAGENT_ITERATIONS). */
  maxIterations?: number;
  formattedResultCache?: { messageCount: number; text: string | undefined };
}

export interface SubagentReport {
  summary: string;
  findings: Array<{ file?: string; action: string; evidence: string }>;
  conclusion: string;
}

// Persist registry, subscribers, and aborts on globalThis across Next.js HMR reloads and warm restarts.
const g = globalThis as typeof globalThis & {
  __subagentRegistry?: Map<string, SubagentSession>;
  __subagentEvictionCbs?: Set<(session: SubagentSession) => void>;
  __subagentDeletionCbs?: Set<(session: SubagentSession) => void>;
  __subagentUpdateSubs?: Map<string, Set<(sessionId: string) => void>>;
  __subagentPartialSubs?: Map<string, Set<(sessionId: string) => void>>;
  __subagentWakeSubs?: Map<string, Set<() => void>>;
  __subagentSessionAborts?: Map<string, AbortController>;
  __userPermissionSubs?: Map<string, Set<(sessionId: string, conversationId: string) => void>>;
  __subagentSweepTimer?: ReturnType<typeof setInterval>;
};
if (!g.__subagentRegistry) g.__subagentRegistry = new Map<string, SubagentSession>();
const registry = g.__subagentRegistry;
const MAX_PER_CONVERSATION = 10;
const SESSION_TTL_MS = 3_600_000;

function genId(): string {
  return `sa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// Listener sets live on globalThis too: an HMR reload of a dependent module
// (e.g. subagent-queue.ts) must not double-register against a surviving set.
if (!g.__subagentEvictionCbs) g.__subagentEvictionCbs = new Set();
if (!g.__subagentDeletionCbs) g.__subagentDeletionCbs = new Set();
const evictedCbs = g.__subagentEvictionCbs;
const deletedCbs = g.__subagentDeletionCbs;

export function onSubagentEvicted(listener: (session: SubagentSession) => void): () => void {
  evictedCbs.add(listener);
  return () => {
    evictedCbs.delete(listener);
  };
}

export function onSubagentDeleted(listener: (session: SubagentSession) => void): () => void {
  deletedCbs.add(listener);
  return () => {
    deletedCbs.delete(listener);
  };
}

function notifyEvicted(session: SubagentSession): void {
  for (const fn of evictedCbs) {
    try { fn(session); } catch { /* ignore listener errors */ }
  }
}

function notifyDeleted(session: SubagentSession): void {
  for (const fn of deletedCbs) {
    try { fn(session); } catch { /* ignore listener errors */ }
  }
}

export function createSession(
  userId: string,
  conversationId: string,
  opts: {
    name: string;
    task: string;
    systemPrompt: string;
    allowedTools: string[];
    provider: string;
    model: string;
    checkpointId?: string;
    thinkingLevel?: string;
    agentMode?: AgentMode;
    maxIterations?: number;
    uiLanguage?: string;
    contextConfig?: Partial<import("@/lib/ai/context-budget").ContextConfig>;
    allowedMcpServerIds?: string[];
  },
): SubagentSession {
  const existing = listSessionsByConversation(conversationId);
  if (existing.length >= MAX_PER_CONVERSATION) {
    // Sort terminal sessions (completed/failed/cancelled) first, then by createdAt ascending (oldest first)
    existing.sort((a, b) => {
      const isTerminalA = isTerminalSubagentStatus(a.status);
      const isTerminalB = isTerminalSubagentStatus(b.status);
      if (isTerminalA !== isTerminalB) return isTerminalA ? -1 : 1;
      return a.createdAt - b.createdAt;
    });
    for (let i = 0; i < existing.length - MAX_PER_CONVERSATION + 1; i++) {
      const evicted = existing[i];
      // Mark as failed BEFORE deleting so any awaitSubagents() polling this session
      // sees a terminal state and resolves its promise instead of hanging forever.
      if (!isTerminalSubagentStatus(evicted.status)) {
        evicted.status = "failed";
        evicted.error = "Evicted: session cap reached";
        evicted.completedAt = evicted.completedAt ?? Date.now();
      }
      // Abort any still-running worker so it does not linger as a zombie.
      abortSession(evicted.id);
      clearBrowserUseSession(browserSubagentScopeKey(evicted.userId, evicted.id));
      notifyEvicted(evicted);
      publish(evicted.id, evicted.userId, conversationId);
      registry.delete(evicted.id);
    }
  }

  const now = Date.now();
  const session: SubagentSession = {
    id: genId(),
    parentConversationId: conversationId,
    userId,
    name: opts.name.slice(0, 120),
    task: opts.task.slice(0, 32_000),
    systemPrompt: opts.systemPrompt.slice(0, 16_000),
    allowedTools: opts.allowedTools,
    status: "pending",
    messages: [],
    revives: 0,
    createdAt: now,
    provider: opts.provider,
    model: opts.model,
    checkpointId: opts.checkpointId,
    thinkingLevel: opts.thinkingLevel,
    maxIterations: opts.maxIterations,
    agentMode: opts.agentMode ?? "agent",
    uiLanguage: opts.uiLanguage,
    // Strip explicit undefineds so spread-merges into defaults stay honest.
    contextConfig: opts.contextConfig
      ? (Object.fromEntries(
          Object.entries(opts.contextConfig).filter(([, v]) => v !== undefined),
        ) as SubagentSession["contextConfig"])
      : undefined,
    allowedMcpServerIds: opts.allowedMcpServerIds,
  };
  registry.set(session.id, session);
  return session;
}

/**
 * Public, ACL-checked lookup. Returns null if the session doesn't
 * exist or doesn't belong to `userId`.
 */
export function getSession(userId: string, id: string): SubagentSession | null {
  const s = registry.get(id);
  if (!s || s.userId !== userId) return null;
  return s;
}

/**
 * Internal lookup that bypasses the per-user ACL check. Used by the
 * subagent worker (which is operating on a session it created and
 * already knows the userId of) and by `awaitSubagents` which also
 * already filters by userId after retrieval.
 */
export function internalGet(id: string): SubagentSession | null {
  return registry.get(id) ?? null;
}

export function getSessions(
  userId: string,
  conversationId: string,
): SubagentSession[] {
  return listSessionsByConversation(conversationId)
    .filter((s) => s.userId === userId)
    .sort((a, b) => b.createdAt - a.createdAt);
}

type SubagentSubscriber = (sessionId: string) => void;
type PartialSubscriber = (sessionId: string) => void;
type WakeSubscriber = () => void;

function subKey(userId: string, conversationId: string): string {
  return `${userId}:${conversationId}`;
}

function getOrInitGlobalMap<K, V>(prop: keyof typeof g): Map<K, V> {
  if (!g[prop]) (g as Record<string, unknown>)[prop as string] = new Map<K, V>();
  return g[prop] as unknown as Map<K, V>;
}

function createKeyedChannel<Args extends unknown[]>(
  prop: keyof typeof g,
): {
  subscribe: (key: string, listener: (...args: Args) => void) => () => void;
  publish: (key: string, ...args: Args) => void;
  clearKey: (key: string) => void;
} {
  const map = getOrInitGlobalMap<string, Set<(...args: Args) => void>>(prop);
  return {
    subscribe(key, listener) {
      let set = map.get(key);
      if (!set) {
        set = new Set();
        map.set(key, set);
      }
      set.add(listener);
      return () => {
        const cur = map.get(key);
        if (!cur) return;
        cur.delete(listener);
        if (cur.size === 0) map.delete(key);
      };
    },
    publish(key, ...args) {
      const set = map.get(key);
      if (!set) return;
      for (const fn of set) {
        try { fn(...args); } catch { /* ignore subscriber errors */ }
      }
    },
    clearKey(key) {
      map.delete(key);
    },
  };
}

const updateChannel = createKeyedChannel<[sessionId: string]>("__subagentUpdateSubs");
const partialChannel = createKeyedChannel<[sessionId: string]>("__subagentPartialSubs");
const wakeChannel = createKeyedChannel<[]>("__subagentWakeSubs");

/** Subscribe to subagent updates for a conversation. Returns an unsubscribe function. */
export function subscribeSubagentUpdates(
  userId: string,
  conversationId: string,
  listener: SubagentSubscriber,
): () => void {
  return updateChannel.subscribe(subKey(userId, conversationId), listener);
}

function publish(sessionId: string, userId: string, conversationId: string): void {
  updateChannel.publish(subKey(userId, conversationId), sessionId);
}

export function updateSession(id: string, patch: Partial<SubagentSession>): void {
  const s = registry.get(id);
  if (!s) return;
  // Strip id to prevent accidental clobber.
  const { id: _ignored, ...rest } = patch as Partial<SubagentSession> & { id?: string };
  void _ignored;
  Object.assign(s, rest);
  publish(id, s.userId, s.parentConversationId);
}

export function appendProgress(id: string, _entry: string): void {
  const s = registry.get(id);
  if (!s) return;
  publish(id, s.userId, s.parentConversationId);
}

export function appendMessage(id: string, msg: SubagentSessionMessage): void {
  const s = registry.get(id);
  if (!s) return;
  msg.createdAt ??= Date.now();
  s.messages.push(msg);
  publish(id, s.userId, s.parentConversationId);
}

/**
 * Dedicated subscriber channel for token-level partial updates. Kept separate
 * from the full-snapshot `subscribeSubagentUpdates` so the executor can push
 * a partial every content chunk WITHOUT forcing the SSE endpoint to re-serialize
 * the entire subagent history each tick.
 */

/** Subscribe to live partial-stream updates for a conversation. */
export function subscribeSubagentPartials(
  userId: string,
  conversationId: string,
  listener: PartialSubscriber,
): () => void {
  return partialChannel.subscribe(subKey(userId, conversationId), listener);
}

/**
 * Publish the evolving draft of the subagent's current turn. Content is passed
 * cleaned (tool-call blocks already stripped) so the panel shows flowing prose
 * instead of raw DSML artifacts mid-generation.
 */
export function streamSubagentPartial(
  id: string,
  content: string,
  thinking?: string,
  toolCalls?: SubagentPartialToolCall[],
): void {
  const s = registry.get(id);
  if (!s) return;
  s.partial = {
    content,
    thinking: thinking?.trim() ? thinking : undefined,
    ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
  };
  partialChannel.publish(subKey(s.userId, s.parentConversationId), id);
}

/**
 * Dedicated subscriber channel for the "wake" event: emitted once every deferred
 * subagent for a conversation has been delivered to the main conversation. The
 * frontend listens on the subagents SSE route and responds by launching the
 * sentinel `autoWake` chat run that synthesizes the final answer.
 */

/** Subscribe to wake events for a conversation (e.g. the SSE route). */
export function subscribeSubagentWake(
  userId: string,
  conversationId: string,
  listener: WakeSubscriber,
): () => void {
  return wakeChannel.subscribe(subKey(userId, conversationId), listener);
}

export function publishSubagentWake(userId: string, conversationId: string): void {
  wakeChannel.publish(subKey(userId, conversationId));
}

/** Drop the live draft when the turn is committed to `messages`. */
export function clearSubagentPartial(id: string): void {
  const s = registry.get(id);
  if (!s || !s.partial) return;
  s.partial = undefined;
  publish(id, s.userId, s.parentConversationId);
}

/**
 * Dedicated channel for permission requests: emitted the moment a subagent
 * blocks on a user decision. The channel is user-scoped (not
 * conversation-scoped) — a worker may run in a background conversation, and
 * its approval must reach the user no matter which conversation is on screen.
 */
type UserPermissionSubscriber = (sessionId: string, conversationId: string) => void;
const userPermissionChannel = createKeyedChannel<[sessionId: string, conversationId: string]>("__userPermissionSubs");

/** Subscribe to permission requests across all of a user's conversations. */
export function subscribeUserSubagentPermissions(
  userId: string,
  listener: UserPermissionSubscriber,
): () => void {
  return userPermissionChannel.subscribe(userId, listener);
}

export function publishSubagentPermission(
  userId: string,
  conversationId: string,
  sessionId: string,
): void {
  userPermissionChannel.publish(userId, sessionId, conversationId);
}

/** Sessions of a user that are currently blocked on a permission decision. */
export function getPendingPermissionSessions(userId: string): SubagentSession[] {
  const out: SubagentSession[] = [];
  for (const s of registry.values()) {
    if (s.userId !== userId) continue;
    if (!s.pendingPermission || s.status !== "awaiting_permission") continue;
    out.push(s);
  }
  return out;
}

export function deleteSession(userId: string, id: string): boolean {
  const s = registry.get(id);
  if (!s || s.userId !== userId) return false;
  const deleted = registry.delete(id);
  if (deleted) {
    abortSession(id);
    // Cancel any pending permission so a deleted session can't leave a ghost
    // "awaiting approval" prompt behind (M-10).
    if (s.pendingPermission?.approvalId) {
      try {
        cancelPendingApproval(s.pendingPermission.approvalId);
      } catch {
        /* best-effort */
      }
    }
    clearBrowserUseSession(browserSubagentScopeKey(userId, id));
    notifyDeleted(s);
    publish(id, userId, s.parentConversationId);
  }
  return deleted;
}

/**
 * Abort controllers for in-flight subagent workers. Kept OUTSIDE the session
 * object so sessions stay plain-serializable (the registry is served to the
 * frontend). Aborting lets long tool waits (e.g. a blocking `run_command`)
 * resolve immediately when the session is deleted instead of stalling until
 * their full timeout window elapses.
 */
const sessionAborts = getOrInitGlobalMap<string, AbortController>("__subagentSessionAborts");

export function registerSessionAbort(id: string, controller: AbortController): void {
  sessionAborts.set(id, controller);
}

export function unregisterSessionAbort(id: string, controller: AbortController): void {
  // Only unregister OUR controller — a revive may have registered a newer
  // worker's controller under the same id; deleting it blindly would orphan
  // that worker's abort (deletion could never cancel its tool waits).
  if (sessionAborts.get(id) === controller) sessionAborts.delete(id);
}

export function abortSession(id: string): void {
  const c = sessionAborts.get(id);
  if (c) c.abort();
  sessionAborts.delete(id);
}

/** Remove all subagent sessions and SSE subscribers for a conversation. */
export function clearConversationSubagents(userId: string, conversationId: string): void {
  const key = subKey(userId, conversationId);
  updateChannel.clearKey(key);
  partialChannel.clearKey(key);
  wakeChannel.clearKey(key);
  for (const [id, s] of [...registry]) {
    if (s.parentConversationId === conversationId && s.userId === userId) {
      // Cancel pending approvals so cleared sessions don't ghost-prompt (M-10).
      if (s.pendingPermission?.approvalId) {
        try {
          cancelPendingApproval(s.pendingPermission.approvalId);
        } catch {
          /* best-effort */
        }
      }
      abortSession(id);
      clearBrowserUseSession(browserSubagentScopeKey(userId, id));
      registry.delete(id);
      notifyDeleted(s);
    }
  }
}

/**
 * Roll back the background work a transcript rollback discarded.
 *
 * A subagent belongs to the discarded state when it was started at/after the
 * rollback point, or when its report was posted at/after it (that report was
 * deleted with the rest of the tail). Everything else survives: it was part
 * of the state the user kept.
 *
 * Rolled-back sessions are flagged instead of deleted so the delivery watcher
 * can tell them apart from an evicted worker — reporting them would make the
 * agent redo the discarded work. Returns the rolled-back and surviving ids.
 */
export function clearSubagentsRolledBack(
  userId: string,
  conversationId: string,
  cutoffMs: number,
): { rolledBack: string[]; surviving: string[] } {
  const rolledBack: string[] = [];
  const surviving: string[] = [];
  for (const [id, s] of [...registry]) {
    if (s.userId !== userId || s.parentConversationId !== conversationId) continue;
    const runStart = s.lastRunStartedAt ?? s.createdAt;
    const startedAfter = runStart >= cutoffMs;
    // A still-running worker has no report yet — it belongs to the state the
    // user kept as long as it started before the rollback point.
    const reportedAfter = s.completedAt !== undefined && s.completedAt >= cutoffMs;
    if (!startedAfter && !reportedAfter) {
      surviving.push(id);
      continue;
    }
    s.rolledBack = true;
    // Cancel pending approval so rolled-back sessions don't ghost-prompt (M-10).
    if (s.pendingPermission?.approvalId) {
      try {
        cancelPendingApproval(s.pendingPermission.approvalId);
      } catch {
        /* best-effort */
      }
    }
    s.pendingPermission = undefined;
    // Terminal state + timestamp: without it the session keeps its status
    // ("running") and no completedAt, so the TTL sweep never reclaims it and
    // the whole transcript stays in memory.
    if (!isTerminalSubagentStatus(s.status)) {
      s.status = "failed";
      s.error = "Rolled back by transcript undo";
    }
    s.completedAt = s.completedAt ?? Date.now();
    abortSession(id);
    publish(id, s.userId, s.parentConversationId);
    rolledBack.push(id);
  }
  return { rolledBack, surviving };
}

function listSessionsByConversation(conversationId: string): SubagentSession[] {
  const out: SubagentSession[] = [];
  for (const s of registry.values()) {
    if (s.parentConversationId === conversationId) out.push(s);
  }
  return out;
}

if (!g.__subagentSweepTimer) {
  g.__subagentSweepTimer = setInterval(() => {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [id, s] of [...registry]) {
      if (s.completedAt && s.completedAt < cutoff) {
        abortSession(id);
        clearBrowserUseSession(browserSubagentScopeKey(s.userId, id));
        s.formattedResultCache = undefined;
        notifyDeleted(s);
        registry.delete(id);
      }
    }
  }, 300_000);
  g.__subagentSweepTimer.unref();
}
