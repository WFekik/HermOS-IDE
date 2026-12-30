/**
 * Subagent worker execution loop: spawns background tasks in isolated reasoning loops,
 * executes permitted tools, and publishes structured completion reports to the parent session.
 */
import {
  stripHtml,
  parseRetryHeader,
  getErrorStatusCode,
  isNetworkError,
  isPermanentDnsError,
  isTransientStreamError,
  isOverloadedError,
  isRateLimitedError,
  retryAttemptLimit,
  retryBackoffMs,
  retryDelayWithinBudget,
  resolveProviderStreamTimeouts,
  normalizeFinishReason,
  withRetry,
} from "@/lib/ai/retry-utils";
import { PROVIDERS, getProvider, isLocalProvider, modelSupportsVision, requiresReasoningEcho, rememberReasoningEchoRequired } from "@/lib/ai/providers";
import { type ProviderId } from "@/lib/types";
import type {
  SubagentSession,
  SubagentSessionMessage,
  SubagentPartialToolCall,
  SubagentReport,
} from "./subagent-session";
import {
  createSession,
  internalGet,
  getSession,
  updateSession,
  appendMessage,
  appendProgress,
  registerSessionAbort,
  unregisterSessionAbort,
  streamSubagentPartial,
  clearSubagentPartial,
  publishSubagentPermission,
  subscribeSubagentUpdates,
  abortSession,
  isTerminalSubagentStatus,
  type SubagentPendingPermission,
} from "./subagent-session";
import {
  enqueueSubagentReport,
  enqueueSubagentMessage,
  unmarkSubagentReportDelivered,
  drainSubagentMailbox,
} from "./subagent-queue";
import { runTool, resolveWs, PUBLIC_BUILTIN_TOOLS, clearConversationReadCursors } from "@/lib/ai/tools";
import { parseImageDataUrl } from "@/lib/ai/vision-attachments";
import { modeToolDenyReason } from "@/lib/ai/mode-policy";
import type { ToolCtx } from "@/lib/ai/tool-registry";
import type { AgentMode } from "@/lib/types";
import {
  getCompletedCommand,
  acknowledgeCompletedCommand,
  stopRunningCommand,
  resolveCommandSafety,
  extractRunCommand,
  ensureAgentTempDir,
} from "@/lib/workspace";
import { ensureHermosTempDir } from "@/lib/paths";
import { beginBrowserControlScope, endBrowserControlScope, stopBrowserControl } from "@/lib/browser";
import {
  evaluateToolPermission,
  getPermissions,
  applyAlwaysAllowToConfig,
  actionForTool,
  isReadOnlyTool,
  isWriteTool,
  type PermissionAction,
  type PermissionMode,
} from "@/lib/permissions";
import {
  buildPermissionTarget,
  browserConversationScopeKey,
  browserSubagentScopeKey,
  grantBrowserUseSession,
  hasBrowserUseSession,
  clearBrowserUseSession,
} from "@/lib/ai/subagent-permissions";
import {
  createPendingApproval,
  cancelPendingApproval,
  resolvePendingApproval,
  type PermissionDecision,
} from "@/lib/permissions-prompt";
import { SUBAGENT_PERMISSION_APPROVAL_TTL_MS } from "@/lib/permissions-core";
import { languageDisplayName } from "@/lib/detect-language";
import type { SupportedLanguage } from "@/lib/i18n";
import { raceWithAbort } from "@/lib/question-prompt";
import { audit } from "@/app/api/_lib/helpers";
import {
  configureRequestBody,
  parseSseReasoningChunk,
  sanitizeRejectedReasoningParams,
  buildProviderHeaders,
  refreshRequestId,
  getBodyMaxTokens,
  setBodyMaxTokens,
  extractOpenAIUsage,
  extractAnthropicUsage,
  extractUsageFromBody,
  createResponsesTextDedup,
  isResponsesRequired,
  probeShouldFailoverProtocol,
  markResponsesRequired,
  clearResponsesRequired,
  buildResponsesRequestBody,
  resolveProviderUrls,
  describeProviderError,
  isPermanentProviderFailure,
  ANTHROPIC_SDK_DEFAULT_MAX_TOKENS,
  FALLBACK_OUTPUT_TOKEN_CAP,
  type MeasuredUsage,
} from "@/lib/ai/provider-payloads";
import {
  resolveReasoningPlan,
  normalizeThinkingLevel,
  modelRejectsReasoning,
  hostRejectsReasoning,
  type ReasoningPlan,
} from "@/lib/reasoning";
import { resolveProviderAuth, type ResolvedProviderAuth } from "@/lib/ai/provider-auth";
import { db } from "@/lib/db";
import { buildDiscoveryBlock } from "./discovery";
import { getIntegrationsVersion } from "@/lib/integrations-cache";
import { ConvergenceDetector } from "./convergence";
import { refreshProviderModels, probeLocalModelContextWindow } from "@/lib/provider-fetch";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import {
  truncateHistory,
  pruneOldToolOutputs,
  estimateTokens,
  estimateMessageTokens,
  toolOutputSignature,
  buildCompactionPrompt,
  extractCompactionSummary,
  formatToolCallsForTranscript,
  formatCompactionSummaryContent,
  buildRetainedFilesBlock,
  resolveRetainedFilesTokenBudget,
  isCompactionMarker,
  runStreamingCompaction,
  selectCompactionTail,
  CompactionIncompleteError,
  COMPACTION_SYSTEM_PROMPT,
} from "@/lib/ai/context";
import { formatCurrentTime, withTimeMarker } from "./message-time";
import {
  hasContextHeadroom,
  resolveEffectiveMaxInputBudget,
  resolveOllamaNumCtx,
  resolveOutputCapTokens,
  resolvePreserveRecentBudget,
  shouldTriggerCompaction,
  DEFAULT_CONTEXT_CONFIG,
} from "@/lib/ai/context-budget";
// Lazy import avoids a circular module init cycle:
// tools.ts -> subagent-executor.ts -> executor.ts -> tool-parsing.ts -> tools.ts
async function loadStreamOllamaNative() {
  const mod = await import("./executor");
  return mod.streamOllamaNative;
}
import type { SecuritySettings } from "@/lib/security-types";
import { getSecuritySettings } from "@/lib/security-settings";
import { scrubHistoryForWire, scrubPromptString } from "@/lib/security-scrub";
import { recoverGroqTpmRateLimit } from "./token-budget";
import { lookupContextWindow } from "@/lib/model-context-windows";
import { peekModelInRegistry } from "@/lib/models-dev";

/** Share of the worker model's window a subagent conclusion may occupy in the parent context. */
const SUBAGENT_REPORT_WINDOW_SHARE = 0.1;

/** Idle timeout between SSE stream chunks before aborting a hung provider connection. */
const SUBAGENT_READ_TIMEOUT_MS = 120_000;

/** Retain at most the last 2 screenshots per session for vision inspection without bloating session DTOs. */
const MAX_SUBAGENT_SCREENSHOTS = 2;

/** Per-session read fingerprints: readKey (`path:startLine-endLine`) → stored-result fingerprint. */
const subagentReadTracker = new Map<string, Map<string, string>>();
/** Per-session latest read per file path (for fragmented-range consolidation nudges). */
const subagentPathReads = new Map<
  string,
  Map<string, { rangeKey: string; fp: string; startLine?: number; endLine?: number }>
>();
/** Fingerprints of tool outputs surviving in the session's last wire view (post-prune). */
const subagentWireSigs = new Map<string, Set<string>>();

/** Cheap positional fingerprint for wire-view membership checks (no crypto). */
function contentFingerprint(s: string): string {
  if (s.length <= 160) return `${s.length}:${s}`;
  const mid = Math.floor(s.length / 2);
  return `${s.length}:${s.slice(0, 64)}:${s.slice(mid, mid + 64)}:${s.slice(-64)}`;
}

/**
 * Decide whether a repeated read_file should carry a system note.
 *
 * Prune-aware: the "do not re-read" note is only truthful while the earlier
 * result is still in the wire view the model sees. Once context pruning
 * cleared it (TOOL_OUTPUT_CLEARED), re-reads are legitimate recovery — the
 * note then permits the call but steers toward one consolidated range read,
 * and fragmented continuation reads after a cleared range pass silently.
 */
export function evaluateSubagentReadNote(input: {
  pathKey: string;
  /** Fingerprint of the stored result for this exact path:range key, if seen before. */
  prevSameRangeFp?: string;
  /** Most recent read of the same file at a DIFFERENT range, when relevant. */
  prevOtherRangeRead?: { rangeKey: string; fp: string; startLine?: number; endLine?: number };
  /** Fingerprints of tool outputs surviving in the current wire view. */
  wireSigs: ReadonlySet<string>;
  /** 0-based offset that continues the current read (from the tool result). */
  nextOffset?: number;
}): string | null {
  const continuation =
    input.nextOffset !== undefined
      ? ` To continue reading, call read_file with offset=${input.nextOffset}.`
      : "";
  if (input.prevSameRangeFp !== undefined) {
    if (input.wireSigs.has(input.prevSameRangeFp)) {
      return `[System Note: You have already inspected this line range of ${input.pathKey}. The content is still in your context. Do not re-read identical ranges.${continuation} Formulate your report or action now.]`;
    }
    return `[System Note: You previously read this range of ${input.pathKey}, but its content was cleared from your context to stay within budget. Re-reading is allowed — read one consolidated range covering everything you still need instead of repeated fragment reads.]`;
  }
  if (input.prevOtherRangeRead && input.wireSigs.has(input.prevOtherRangeRead.fp)) {
    return `[System Note: You already read lines ${input.prevOtherRangeRead.rangeKey} of ${input.pathKey} and it is still in your context. Avoid fragmented re-reads — read a single consolidated range covering all remaining lines you need.]`;
  }
  return null;
}

/** Per-session identical tool+args execution counts (doom-loop guard). */
const subagentDoomTracker = new Map<string, Map<string, number>>();
/** Per-session identical tool-output counts (output-streak doom guard). */
const subagentOutputTracker = new Map<string, Map<string, number>>();
const SUBAGENT_DOOM_BLOCK_THRESHOLD = 5;
/** Cap for images a subagent records into its own transcript (approx bytes). */
const SUBAGENT_IMAGE_BYTE_CAP = 5 * 1024 * 1024;

function subagentToolSignature(name: string, args: unknown): string {
  try {
    const sort = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(sort)
        : v && typeof v === "object"
          ? Object.fromEntries(
              Object.entries(v as Record<string, unknown>)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([k, val]) => [k, sort(val)]),
            )
          : v;
    return `${name}:${JSON.stringify(sort(args) ?? "")}`;
  } catch {
    return `${name}:${String(args ?? "")}`;
  }
}

/** Per-session screenshot/rendered-page dataUrls keyed by toolCallId (never serialized in session DTOs). */
const subagentImages = new Map<string, Map<string, string[]>>();

function recordSubagentImages(sessionId: string, toolCallId: string, dataUrls: string[]): void {
  if (dataUrls.length === 0) return;
  let map = subagentImages.get(sessionId);
  if (!map) {
    map = new Map();
    subagentImages.set(sessionId, map);
  }
  map.set(toolCallId, dataUrls);
  while (map.size > MAX_SUBAGENT_SCREENSHOTS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

type OpenAIContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | OpenAIContentPart[] | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  /** Verbatim thinking text echoed back on assistant messages for reasoning models. */
  reasoning_content?: string;
}

interface StreamChunk {
  type: "content" | "thinking" | "tool_calls" | "tool_call_progress" | "finish" | "tools_rejected" | "usage";
  text?: string;
  reason?: string;
  calls?: Array<{ id: string; name: string; arguments: string }>;
  partialTools?: SubagentPartialToolCall[];
  usage?: MeasuredUsage;
}

export const DEFAULT_SUBAGENT_PROMPT = `You are an HermOS research subagent. Gather ground truth, report precisely.

- SCOPE: answer only what the task requests; never invent paths or extrapolate.
- READ-ONLY: use only your read-only tools. Never try to write files or run commands.
- EVIDENCE: gather 2-4 pieces of evidence before answering; do not stop after one call.
- NO OVERTHINKING: read files <500 lines in one call; for larger files read targeted ranges. Never re-read identical ranges.
- TREES: show directory structures only as fenced \`\`\`tree code blocks, one entry per line — never inline with | separators.
- PROTECT SECRETS: never repeat credential content or API keys in your report.
- REPORT ONLY: 1-sentence headline + 2-5 evidence bullets with exact paths. No preamble.`;

export const DEFAULT_WORKER_SUBAGENT_PROMPT = `You are an HermOS worker subagent. Execute the task precisely, then verify.

- SCOPE: change only what the task requests — no unrequested edits, stubs, or TODOs.
- GROUND TRUTH: base actions on observed tool outputs; inspect before editing.
- NATIVE TOOL CALLS: call function tools directly; never run tool names as shell commands.
- SEQUENTIAL EDITS: apply edits/commands one at a time, character-exact.
- FAIL TO DIAGNOSE: ok:false → read the error, fix root cause, retry.
- VERIFY: run a targeted check/test for your changes (avoid redundant re-reads).
- TREES: show directory structures only as fenced \`\`\`tree code blocks, one entry per line — never inline with | separators.
- PROTECT SECRETS: never print, echo, or write real keys, tokens, or secrets.
- REPORT ONLY: 1-sentence summary, files changed, verification. No preamble.`;

import { cleanContent, parseTextToolCalls, parseNonStreamingResponse, extractUpstreamError, stripThinkingTags } from "@/lib/ai/tool-call-parser";

/** Select subagent prompt based on tool access — workers that can write get the verification-focused prompt. */
function selectSubagentPrompt(allowedTools?: string[], uiLanguage?: string): string {
  const hasWriteAccess = (allowedTools && allowedTools.length > 0)
    ? allowedTools.some(t => isWriteTool(t) && t !== "create_artifact")
    : false;
  const base = hasWriteAccess ? DEFAULT_WORKER_SUBAGENT_PROMPT : DEFAULT_SUBAGENT_PROMPT;
  if (!uiLanguage) {
    return `${base}\n- LANGUAGE: conduct internal thinking/reasoning in the application's selected language, and report in the language used in the task prompt.`;
  }
  const langName = languageDisplayName(uiLanguage as SupportedLanguage);
  return `${base}\n- LANGUAGE: conduct internal thinking/reasoning in ${langName} (${uiLanguage}), and report in the language used in the task prompt.`;
}

/** Worker status writes must never resurrect a session that reached a terminal state. */
function updateSessionIfLive(sessionId: string, patch: Partial<SubagentSession>): void {
  const live = internalGet(sessionId);
  if (!live || isTerminalSubagentStatus(live.status)) return;
  updateSession(sessionId, patch);
}

/** Apply a terminal transition and queue the report for the main agent. */
function finishSubagent(sessionId: string, patch: Partial<SubagentSession>): void {
  const current = internalGet(sessionId);
  // A user cancellation is authoritative: a late worker write must not flip a
  // terminal status back to completed/failed.
  if (current && isTerminalSubagentStatus(current.status)) {
    updateSession(sessionId, { pendingPermission: undefined });
    return;
  }
  // A terminal transition always drops any pending approval marker; the
  // worker's approval wait resolves deny via its own error path.
  updateSession(sessionId, { pendingPermission: undefined, ...patch });
  const live = internalGet(sessionId);
  if (live) enqueueSubagentReport(live.userId, live.parentConversationId, sessionId);
}

/**
 * Stop a live subagent: abort its worker and any running command, release its
 * browser grant, and persist a terminal `cancelled` state so awaiters resolve
 * instead of hanging until timeout.
 */
export function cancelSubagent(
  userId: string,
  id: string,
): { ok: true } | { ok: false; reason: "not_found" | "terminal"; error: string } {
  const session = getSession(userId, id);
  if (!session) {
    return { ok: false, reason: "not_found", error: "Subagent not found (or does not belong to you)." };
  }
  if (isTerminalSubagentStatus(session.status)) {
    return { ok: false, reason: "terminal", error: "Subagent already finished." };
  }

  const approvalId = session.pendingPermission?.approvalId;
  abortSession(id);
  if (approvalId) {
    try {
      cancelPendingApproval(approvalId);
    } catch {
      /* approval may already be resolved */
    }
  }
  try {
    stopRunningCommand(userId, id);
  } catch {
    /* best-effort cleanup */
  }
  clearBrowserUseSession(browserSubagentScopeKey(userId, id));
  // Release the panel lock and kill any browser CLI process this subagent is
  // driving; abortSession alone does not interrupt an awaited browser tool.
  stopBrowserControl(`sa:${id}`);
  finishSubagent(id, {
    status: "cancelled",
    error: "Cancelled by user.",
    completedAt: Date.now(),
  });
  appendProgress(id, "Cancelled by user");
  return { ok: true };
}

/** Tools a subagent must never hold — recursion and parent-only orchestration. */
const SUBAGENT_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "spawn_subagent",
  "get_subagent",
  "message_subagent",
  "ask_question",
  // Todos are scoped to the parent conversation — a worker's write would
  // replace/auto-clear the parent's list.
  "todo_write",
  "todo_read",
]);

/**
 * Max worker iterations — configurable via HERMOS_MAX_SUBAGENT_ITERATIONS.
 * Defaults to Infinity (uncapped) to support autonomous long-horizon multi-step tasks without early cutoff.
 */
export const MAX_SUBAGENT_ITERATIONS: number = (() => {
  const raw = process.env.HERMOS_MAX_SUBAGENT_ITERATIONS;
  if (!raw) return Infinity;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : Infinity;
})();

const g = globalThis as typeof globalThis & {
  __subagentToolLocks?: Map<string, Promise<void>>;
  __subagentToolResolvers?: Map<string, () => void>;
};
if (!g.__subagentToolLocks) g.__subagentToolLocks = new Map<string, Promise<void>>();
if (!g.__subagentToolResolvers) g.__subagentToolResolvers = new Map<string, () => void>();

function getToolLocks(): Map<string, Promise<void>> {
  return g.__subagentToolLocks!;
}
function getToolResolvers(): Map<string, () => void> {
  return g.__subagentToolResolvers!;
}

/** Pauses tool execution for all workers in a conversation (e.g. during checkpoint restore). */
export function pauseConversationToolExecution(conversationId: string): () => void {
  let resolveLock!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveLock = resolve;
  });
  getToolLocks().set(conversationId, promise);
  getToolResolvers().set(conversationId, resolveLock);

  return () => {
    const resolver = getToolResolvers().get(conversationId);
    if (resolver) {
      resolver();
      getToolResolvers().delete(conversationId);
    }
    getToolLocks().delete(conversationId);
  };
}

async function waitForConversationToolLock(conversationId: string): Promise<void> {
  const lock = getToolLocks().get(conversationId);
  if (lock) await lock;
}

/**
 * Resolve the subagent toolset. A subagent mirrors the main agent: every tool
 * in Agent mode, read-only in Architect mode. An explicit `allowedTools` list
 * narrows that set — it can never widen it.
 */
export function resolveSubagentAllowedTools(opts: {
  allowedTools?: string[];
  readOnly?: boolean;
}): string[] {
  const available = PUBLIC_BUILTIN_TOOLS.filter((t) => !SUBAGENT_FORBIDDEN_TOOLS.has(t.name));
  const base = opts.readOnly ? available.filter((t) => isReadOnlyTool(t.name)) : available;
  const requested = opts.allowedTools ?? [];
  if (requested.length === 0) return base.map((t) => t.name);
  const wanted = new Set(requested);
  return base.filter((t) => wanted.has(t.name)).map((t) => t.name);
}

/** Public spawn — fire-and-forget; returns the freshly-created session. */
export function spawnSubagent(
  userId: string,
  conversationId: string,
  opts: {
    name: string;
    task: string;
    systemPrompt?: string;
    allowedTools?: string[];
    readOnly?: boolean;
    provider?: string;
    model?: string;
    checkpointId?: string;
    thinkingLevel?: string;
    agentMode?: AgentMode;
    maxIterations?: number;
    uiLanguage?: string;
    contextConfig?: Partial<import("@/lib/ai/context-budget").ContextConfig>;
    allowedMcpServerIds?: string[];
  },
): { subagentId: string; name: string; status: "running" } {
  const allowedTools = resolveSubagentAllowedTools(opts);
  const session = createSession(userId, conversationId, {
    name: opts.name,
    task: opts.task,
    systemPrompt: opts.systemPrompt || selectSubagentPrompt(allowedTools, opts.uiLanguage),
    allowedTools,
    provider: opts.provider || "",
    model: opts.model || "",
    checkpointId: opts.checkpointId,
    thinkingLevel: opts.thinkingLevel,
    agentMode: opts.agentMode,
    maxIterations: opts.maxIterations,
    uiLanguage: opts.uiLanguage,
    contextConfig: opts.contextConfig,
    allowedMcpServerIds: opts.allowedMcpServerIds,
  });
  // Fire-and-forget with error boundary to prevent awaitSubagents from hanging on early crash.
  runSubagentWorker(session.id).catch((err) => {
    console.error(`[subagent:${session.id}] worker crashed:`, err);
    finishSubagent(session.id, {
      status: "failed",
      error: err instanceof Error ? err.message : "Worker crashed unexpectedly",
      completedAt: Date.now(),
    });
  });
  return { subagentId: session.id, name: session.name, status: "running" };
}

/** Run the focused, single-shot reasoning loop. */
async function runSubagentWorker(sessionId: string, opts?: { resume?: boolean }): Promise<void> {
  const session = internalGet(sessionId);
  if (!session) {
    return;
  }

  const browserRunId = beginBrowserControlScope(`sa:${sessionId}`);
  updateSessionIfLive(sessionId, { status: "thinking" });
  if (!opts?.resume) {
    appendProgress(sessionId, "Subagent started");
    appendMessage(sessionId, { role: "system", content: session.systemPrompt });
    appendMessage(sessionId, { role: "user", content: session.task });
  }

  // Per-session abort signal so long tool waits resolve immediately when cancelled.
  const sessionAbort = new AbortController();
  registerSessionAbort(sessionId, sessionAbort);

  try {
    const initialByok = await resolveProvider(session.userId, session.provider, session.model);
    if (sessionAbort.signal.aborted) return;
    if (!initialByok) {
      finishSubagent(sessionId, {
        status: "failed",
        error: "No provider available for this user.",
        completedAt: Date.now(),
      });
      return;
    }
    let byok = initialByok;
    let modelLimits = await resolveSubagentModelLimits(session.userId, session.provider, byok.model, byok.baseUrl);
    updateSession(sessionId, {
      contextWindow: modelLimits.contextWindow,
      maxInputTokens: resolveEffectiveMaxInputBudget({
        contextWindow: modelLimits.contextWindow,
        maxOutputTokens: modelLimits.maxOutput,
        contextConfig: session.contextConfig,
      }),
    });
    const availableTools = pickTools(session.allowedTools);
    let toolsRejected = false;
    let loadedIntegrationsVersion = getIntegrationsVersion(session.userId);
    // Resolve workspace once: reused as rootDir for lock-key parity and passed
    // through tool ctx so tool calls skip re-resolving per call.
    const toolWs = await resolveWs(session.userId, session.parentConversationId).catch(() => undefined);
    const subagentRootDir = toolWs?.rootDir;
    let discoveryBlock = await buildDiscoveryBlock(session.userId, {
      workspaceDir: subagentRootDir,
      allowedMcpServerIds: session.allowedMcpServerIds,
    });

    // Server-authoritative secret scrubbing so prompts, history, and tools never leak creds.
    const securitySettings = await getSecuritySettings(session.userId);

    // Tracks if loop exited via final-answer break rather than max-iteration or convergence cut.
    let stoppedAfterAnswer = false;
    let lengthContinuations = 0;
    let convergenceBreakReason: string | undefined;
    const convergence = new ConvergenceDetector();
    let disableVisionImages = false;
    // Session-wide provider-measured token totals (sum of per-iteration usage).
    // Seeded from the session so a resumed worker accumulates onto pre-resume
    // spend instead of overwriting it.
    const priorTotals = session.totalMeasuredUsage;
    const totalMeasured = {
      promptTokens: priorTotals?.promptTokens ?? 0,
      completionTokens: priorTotals?.completionTokens ?? 0,
      cacheReadTokens: priorTotals?.cacheReadTokens ?? 0,
      cacheWriteTokens: priorTotals?.cacheWriteTokens ?? 0,
    };
    let sawMeasured = false;
    // Auto-compaction runs only once the context budget fills up, and never
    // re-summarizes the same history twice in a row: after a successful cut we
    // wait for fresh turns before considering it again.
    let messagesAfterLastCompaction = 0;

    const effectiveMaxIterations = session.maxIterations ?? MAX_SUBAGENT_ITERATIONS;
    for (let iter = 0; iter < effectiveMaxIterations; iter++) {
      const live = internalGet(sessionId);
      if (!live || sessionAbort.signal.aborted || live.rolledBack) return;

      const currentIntegrationsVersion = getIntegrationsVersion(session.userId);
      if (currentIntegrationsVersion !== loadedIntegrationsVersion) {
        discoveryBlock = await buildDiscoveryBlock(session.userId, {
          workspaceDir: subagentRootDir,
          allowedMcpServerIds: session.allowedMcpServerIds,
        });
        loadedIntegrationsVersion = currentIntegrationsVersion;
      }

      const mailbox = drainSubagentMailbox(sessionId);
      if (mailbox.length > 0) {
        for (const m of mailbox) appendMessage(sessionId, { role: "user", content: `[Message from main agent]\n\n${m}` });
        appendProgress(sessionId, `Received ${mailbox.length} message(s) from main agent`);
      }

      // Check if a background command started by this subagent has finished
      const completedCmd = getCompletedCommand(session.userId, sessionId);
      if (completedCmd) {
        acknowledgeCompletedCommand(session.userId, sessionId);
        const cmdOk = completedCmd.exitCode === 0;
        const resultContent = `Command: ${completedCmd.command} (${cmdOk ? "completed" : "FAILED"})\nExit code: ${completedCmd.exitCode ?? "unknown"}\n\n--- STDOUT ---\n${completedCmd.stdout}\n${completedCmd.stderr?.trim() ? `--- STDERR ---\n${completedCmd.stderr}\n` : ""}`;
        appendMessage(sessionId, {
          role: "user",
          content: `[System: Background command completed]\n${resultContent}`,
        });
        appendProgress(sessionId, `Background command "${completedCmd.command.slice(0, 30)}" completed`);
      }

      // Auto-compact before the next model call once history reaches the
      // usable-budget threshold. Below the threshold the full history (tool
      // results included) is kept verbatim so the worker never loses track.
      const compactionSystemPrompt =
        scrubPromptString(session.systemPrompt + discoveryBlock + "\n\nCurrent time: " + formatCurrentTime() + ". Bracketed [YYYY-MM-DD HH:mm] prefixes are message timestamps (when each message/tool result occurred).", securitySettings) ?? "";
      const compactionSystemTokens = estimateTokens(compactionSystemPrompt, byok.model);
      const preCompactionTokens =
        compactionSystemTokens +
        live.messages
          .filter((m) => m.role !== "system")
          .reduce((sum, m) => sum + estimateMessageTokens(m, byok.model), 0);
      // Mirror the main agent: prefer the provider-measured value tracked by
      // the last model response when available — the BPE estimate alone
      // overstates real usage and compacts before the context limit.
      const lastMeasuredTokens = live.lastPromptTokensEstimated === false ? (live.lastPromptTokens ?? 0) : 0;
      const triggerTokens = Math.max(preCompactionTokens, lastMeasuredTokens);
      const compactionTrigger = shouldTriggerCompaction({
        currentInputTokens: triggerTokens,
        contextWindow: modelLimits.contextWindow,
        maxOutputTokens: modelLimits.maxOutput,
        systemTokens: compactionSystemTokens,
        contextConfig: session.contextConfig,
      });
      const hasFreshTurns = live.messages.length >= messagesAfterLastCompaction + 4;
      if (compactionTrigger.shouldCompact && hasFreshTurns) {
        const usableBudget = compactionTrigger.budget?.usableInputBudget;
        if (usableBudget && usableBudget > 0) {
          appendProgress(sessionId, "Context budget reached — compacting history");
          try {
            const compacted = await compactSubagentHistory({
              messages: live.messages,
              systemTokens: compactionSystemTokens,
              provider: session.provider,
              model: byok.model,
              byok,
              maxPromptTokens: usableBudget,
              maxTokens: modelLimits.maxOutput,
              contextWindow: modelLimits.contextWindow,
              signal: sessionAbort.signal,
              securitySettings,
              tailTurns: session.contextConfig?.tailTurns,
              contextConfig: session.contextConfig,
            });
            if (compacted) {
              const beforeCount = live.messages.length;
              messagesAfterLastCompaction = compacted.messages.length;
              updateSession(sessionId, {
                messages: compacted.messages,
                compactionCount: (live.compactionCount ?? 0) + 1,
                lastPromptTokens: compacted.promptTokens,
                lastPromptTokensEstimated: true,
              });
              appendProgress(
                sessionId,
                `Context compacted — ${beforeCount} messages → ${compacted.messages.length}`,
              );
            }
          } catch (err) {
            if (sessionAbort.signal.aborted) return;
            console.warn("[subagent] auto-compact failed:", err);
          }
        }
      }

      let currentMessages = internalGet(sessionId)?.messages ?? live.messages;

      updateSessionIfLive(sessionId, { status: "thinking" });
      appendProgress(sessionId, `Iteration ${iter + 1}: thinking`);

      let iterContent = "";
      let iterThinking = "";
      let toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
      let iterPartialTools: SubagentPartialToolCall[] = [];
      // Provider-measured usage for this iteration (last frame wins, mirrors executor.ts).
      let iterMeasured: MeasuredUsage | undefined;
      // Throttle live partial streaming (~60ms) to avoid O(n²) string clean passes on each chunk.
      let lastPartialFlush = 0;
      let partialTimeout: ReturnType<typeof setTimeout> | null = null;
      const flushPartial = () => {
        partialTimeout = null;
        lastPartialFlush = Date.now();
        const live = internalGet(sessionId);
        if (!live || isTerminalSubagentStatus(live.status)) return;
        streamSubagentPartial(sessionId, cleanContent(iterContent), iterThinking, iterPartialTools);
      };
      const schedulePartial = () => {
        const elapsed = Date.now() - lastPartialFlush;
        if (elapsed >= 60) {
          if (partialTimeout) { clearTimeout(partialTimeout); partialTimeout = null; }
          flushPartial();
        } else if (!partialTimeout) {
          partialTimeout = setTimeout(flushPartial, 60 - elapsed);
        }
      };
      const clearPartialTimer = () => {
        if (partialTimeout) { clearTimeout(partialTimeout); partialTimeout = null; }
      };
      const consumeChunk = (chunk: StreamChunk) => {
        if (chunk.type === "tool_calls") {
          toolCalls = chunk.calls ?? [];
        } else if (chunk.type === "tool_call_progress") {
          iterPartialTools = chunk.partialTools ?? [];
          schedulePartial();
        } else if (chunk.type === "content") {
          iterContent += chunk.text ?? "";
          schedulePartial();
        } else if (chunk.type === "thinking") {
          iterThinking += chunk.text ?? "";
          schedulePartial();
        } else if (chunk.type === "usage") {
          iterMeasured = chunk.usage;
          if (chunk.usage) {
            sawMeasured = true;
            totalMeasured.promptTokens += chunk.usage.promptTokens ?? 0;
            totalMeasured.completionTokens += chunk.usage.completionTokens ?? 0;
            totalMeasured.cacheReadTokens += chunk.usage.cacheReadTokens ?? 0;
            totalMeasured.cacheWriteTokens += chunk.usage.cacheWriteTokens ?? 0;
          }
        } else if (chunk.type === "tools_rejected") {
          if (!toolsRejected) {
            toolsRejected = true;
            appendProgress(sessionId, "Provider rejected tool schemas — continuing without tools");
          }
        } else if (chunk.type === "finish") {
          lastFinishReason = normalizeFinishReason(chunk.reason) ?? lastFinishReason;
        }
      };
      // Track upstream finish_reason ("length" = output budget exhausted) to retry truncated outputs.
      let lastFinishReason: string | undefined;
      let budgetRetried = false;
      let budgetMaxTokens: number | undefined;
      // Tracks if reasoning_content must be echoed; upgraded on 4xx when thinking text is present.
      // Ollama's native /api/chat requires assistant `thinking` history replay
      // (mandatory for gpt-oss) and buildOllamaChatRequestBody maps it from
      // reasoning_content.
      let echoReasoning = session.provider === "ollama" || requiresReasoningEcho(byok.baseUrl);
      let echoUpgraded = false;
      let authRefreshed = false;
      let retryWaitedMs = 0;

      for (let attempts = 0; ; attempts++) {
        // Retry attempts must not inherit half-streamed state: stale tool calls
        // from a failed attempt would otherwise be replayed/executed even though
        // the retried stream never emitted them.
        iterContent = "";
        iterThinking = "";
        toolCalls = [];
        iterPartialTools = [];
        iterMeasured = undefined;
        lastFinishReason = undefined;
        try {
          let maxTokens: number | undefined = modelLimits.maxOutput;
          const effectiveContextWindow = modelLimits.contextWindow;

          // Budget retry override: if an earlier attempt hit
          // `finish_reason: "length"` and the models.dev registry documents a
          // higher maxOutput, use that so the retry isn't cut off again.
          if (budgetMaxTokens !== undefined) {
            maxTokens = budgetMaxTokens;
          }

          // Preserve all subagent message fields (toolCalls, toolCallId, thinking)
          // so the model sees its own past tool calls in history and doesn't
          // repeat the same call infinitely. The main executor (executor.ts)
          // preserves these fields — the subagent must do the same.
          interface SubagentTruncationMsg {
            role: string;
            content: string;
            createdAt: Date;
            thinking?: string;
            toolCallId?: string;
            toolCalls?: Array<{ id: string; name: string; arguments: string }>;
          }
          // Re-read the session messages at each attempt: background-command
          // completions or mailbox messages can land between retries.
          currentMessages = internalGet(sessionId)?.messages ?? currentMessages;
          const truncationMsgs: SubagentTruncationMsg[] = currentMessages.map((m) => ({
            role: m.role,
            content: m.content,
            // Unstamped legacy messages stay unstamped (no fabricated "now").
            createdAt: m.createdAt ? new Date(m.createdAt) : (undefined as unknown as Date),
            thinking: m.thinking,
            toolCallId: m.toolCallId,
            toolCalls: m.toolCalls,
          }));
          const estimateMsg = (m: SubagentTruncationMsg): number => estimateMessageTokens(m, byok.model);
          const subagentSystemPrompt =
            scrubPromptString(session.systemPrompt + discoveryBlock + "\n\nCurrent time: " + formatCurrentTime() + ". Bracketed [YYYY-MM-DD HH:mm] prefixes are message timestamps (when each message/tool result occurred).", securitySettings) ?? "";
          const systemTokens = estimateTokens(subagentSystemPrompt, byok.model);
          // Pruning/truncation is a pressure valve, not a routine: while the
          // whole history still fits, every tool result stays verbatim.
          const historyTokens = truncationMsgs.reduce((sum, m) => sum + estimateMsg(m), 0);
          const hasFreeContext = hasContextHeadroom({
            currentInputTokens: historyTokens + systemTokens,
            contextWindow: effectiveContextWindow,
            maxOutputTokens: maxTokens,
            systemTokens,
            contextConfig: session.contextConfig,
          });
          const { messages: prunedMsgs } = hasFreeContext
            ? { messages: truncationMsgs }
            : pruneOldToolOutputs(
                truncationMsgs,
                { ...session.contextConfig, contextWindow: effectiveContextWindow },
                estimateMsg,
              );
          const truncatedRes = truncateHistory(
            prunedMsgs,
            subagentSystemPrompt,
            {
              contextWindow: effectiveContextWindow,
              systemTokens,
              maxOutputTokens: maxTokens,
              contextConfig: session.contextConfig,
              estimateToken: (m) => estimateMsg(m as SubagentTruncationMsg),
            },
          );
          const truncatedMsgs: SubagentSessionMessage[] = scrubHistoryForWire(
            truncatedRes.messages.map((m) => ({
              role: m.role as SubagentSessionMessage["role"],
              content: m.content,
              createdAt: (m as SubagentTruncationMsg).createdAt?.getTime(),
              thinking: (m as SubagentTruncationMsg).thinking,
              toolCallId: (m as SubagentTruncationMsg).toolCallId,
              toolCalls: (m as SubagentTruncationMsg).toolCalls,
            })),
            securitySettings,
          );
          // Record which tool outputs survive into the wire view so the
          // duplicate-read interceptor can tell "still in context" (forbid
          // re-reads) from "cleared by pruning" (re-reads are legitimate).
          subagentWireSigs.set(
            sessionId,
            new Set(
              truncatedMsgs
                .filter((m) => m.role === "tool" && typeof m.content === "string")
                .map((m) => contentFingerprint(m.content as string)),
            ),
          );

          // Live context reading for the panel ring. Provider-measured usage
          // replaces this estimate as soon as the stream reports it.
          if (attempts === 0) {
            updateSession(sessionId, {
              lastPromptTokens: (truncatedRes.keptTokens ?? 0) + systemTokens,
              lastPromptTokensEstimated: true,
            });
          }

          // Normalize thinking level; unknown resolves to "auto" allowing provider default.
          const tl = normalizeThinkingLevel(session.thinkingLevel);
          const promptTokens = (truncatedRes.keptTokens ?? 0) + systemTokens;

          if (maxTokens !== undefined && effectiveContextWindow !== undefined && effectiveContextWindow > 0) {
            const remainingBudget = effectiveContextWindow - promptTokens;
            if (remainingBudget > 0) {
              maxTokens = Math.min(maxTokens, remainingBudget);
            }
          }

          const sessionImageMap = disableVisionImages ? undefined : subagentImages.get(sessionId);
          const supportsVision = !disableVisionImages && modelSupportsVision(session.provider, byok.model);
          const turnKind: "initial" | "tool_followup" = truncatedMsgs.some((m) => m.role === "tool")
            ? "tool_followup"
            : "initial";

          const requestTools = toolsRejected ? [] : availableTools;
          if (session.provider === "anthropic") {
            for await (const chunk of streamAnthropic(
              byok.baseUrl,
              byok.apiKey,
              byok.model,
              subagentSystemPrompt,
              toAnthropicHistory(truncatedMsgs),
              requestTools,
              maxTokens,
              tl,
              sessionAbort.signal,
              sessionImageMap,
              supportsVision,
              turnKind,
            )) {
              consumeChunk(chunk);
            }
          } else {
            const openAIMessages = toOpenAIMessages(
              truncatedMsgs,
              subagentSystemPrompt,
              echoReasoning,
              sessionImageMap,
              supportsVision,
            );
            const hasVisionPayload = supportsVision && Boolean(sessionImageMap && sessionImageMap.size > 0);
            if (session.provider === "ollama") {
              const ollamaNumCtx =
                effectiveContextWindow && effectiveContextWindow > 0
                  ? resolveOllamaNumCtx(
                      effectiveContextWindow,
                      promptTokens + resolveOutputCapTokens(effectiveContextWindow, session.contextConfig),
                    )
                  : undefined;
              const streamOllamaNative = await loadStreamOllamaNative();
              for await (const chunk of streamOllamaNative(
                byok.baseUrl,
                byok.apiKey,
                byok.model,
                openAIMessages,
                undefined,
                sessionAbort.signal,
                undefined,
                requestTools,
                maxTokens,
                session.provider,
                sessionId,
                { initiator: "agent", hasVision: hasVisionPayload, numCtx: ollamaNumCtx },
              )) {
                consumeChunk(chunk as StreamChunk);
              }
            } else {
              for await (const chunk of streamOpenAICompatible(
                byok.baseUrl,
                byok.apiKey,
                byok.model,
                openAIMessages,
                requestTools,
                maxTokens,
                session.provider,
                tl,
                sessionId,
                sessionAbort.signal,
                turnKind,
              )) {
                consumeChunk(chunk);
              }
            }
          }
          // Clear partial timer and flush buffered update immediately.
          clearPartialTimer();
          flushPartial();
          // Clean content: strip redundant tool-call blocks and <think> tags.
          const cleanedContent = cleanContent(iterContent);

          // Text-fallback: parse text tool calls if no native tool calls were
          // returned. Reasoning tags are stripped first so tool syntax written
          // inside a model's thinking channel is never executed.
          if (toolCalls.length === 0 && cleanedContent.length < iterContent.length) {
            const textParsed = parseTextToolCalls(stripThinkingTags(iterContent));
            if (textParsed.length > 0) {
              toolCalls = textParsed;
              iterContent = cleanedContent;
            }
          } else {
            // Strip tool blocks from content to avoid leaking raw fence syntax into stored messages.
            iterContent = cleanedContent;
          }
          // Remember reasoning echo requirement for gateway if retry succeeded.
          if (echoUpgraded && byok) {
            rememberReasoningEchoRequired(byok.baseUrl);
          }

          // Retry truncated output with registry maxOutput if stream ended due to length without tools.
          if (
            lastFinishReason === "length" &&
            toolCalls.length === 0 &&
            !budgetRetried
          ) {
            const reg = await peekModelInRegistry(byok.model, session.provider, { core: true });
            if (
              reg?.maxOutput !== undefined &&
              (maxTokens === undefined || maxTokens < reg.maxOutput)
            ) {
              budgetRetried = true;
              budgetMaxTokens = reg.maxOutput;
              continue; // re-run this attempt with the higher budget
            }
          }

          break; // success, exit retry loop
        } catch (err) {
          clearPartialTimer();
          if (sessionAbort.signal.aborted || internalGet(sessionId)?.rolledBack) {
            return;
          }
          const msg = err instanceof Error ? err.message : typeof err === "string" ? err : String(err);
          const errStatus = getErrorStatusCode(err) ?? 0;
          const is429 = isRateLimitedError(err);

          if (errStatus === 401 && !authRefreshed && byok.refreshAuth) {
            authRefreshed = true;
            const refreshed: ResolvedProviderAuth | null = await byok.refreshAuth().catch(() => null);
            if (refreshed) {
              byok = {
                ...byok,
                baseUrl: cleanBase(refreshed.baseUrl),
                apiKey: refreshed.apiKey,
                refreshAuth: refreshed.refreshAuth,
              };
              modelLimits = await resolveSubagentModelLimits(session.userId, session.provider, byok.model, byok.baseUrl);
              attempts = -1;
              continue;
            }
          }

          if (
            !disableVisionImages &&
            (subagentImages.get(sessionId)?.size ?? 0) > 0 &&
            (errStatus === 400 || errStatus === 413 || errStatus === 422)
          ) {
            disableVisionImages = true;
            attempts = -1;
            continue;
          }

          // Retry with reasoning echo enabled if gateway returns 4xx when past thinking exists.

          if (
            !echoReasoning &&
            byok &&
            errStatus >= 400 &&
            errStatus < 500 &&
            errStatus !== 408 &&
            errStatus !== 429 &&
            currentMessages.some((m) => !!(m.thinking && m.thinking.trim()))
          ) {
            echoReasoning = true;
            echoUpgraded = true;
            attempts = -1; // do not consume the attempt budget
            continue;
          }

          const isTransient = isTransientStreamError(err);
          if (isTransient) {
            // Mirror the main agent's retry ladder: 429s and overloaded
            // providers are expected under shared keys / hot capacity, so
            // wait them out (15 attempts) instead of failing the subagent
            // after a few tries; network drops get 10 attempts.
            const isNet = isNetworkError(err);
            const isOverloaded = isOverloadedError(err);
            const maxAttempts = retryAttemptLimit(is429, isNet, isPermanentDnsError(err), false, isOverloaded);
            if (attempts < maxAttempts - 1) {
              const headerVal = (err as any)?.retryAfter || (err as any)?.headers?.get?.("retry-after") || (err as any)?.headers?.get?.("x-ratelimit-reset");
              const headerMs = (err as any)?.retryAfterMs || parseRetryHeader(headerVal);
              const plannedDelay = retryBackoffMs(attempts, is429 || isOverloaded, headerMs);
              const delayMs = retryDelayWithinBudget(retryWaitedMs, plannedDelay);
              if (delayMs !== null) {
              retryWaitedMs += delayMs;

              const delaySec = Math.max(1, Math.ceil(delayMs / 1000));
              appendProgress(
                sessionId,
                `${is429 ? "Rate limited" : isNet ? "Network connection lost" : "Transient error"} — retrying in ${delaySec}s (attempt ${attempts + 2}/${maxAttempts})`,
              );
              const waited = await sleepWithAbort(delaySec * 1000, sessionAbort.signal);
              if (!waited || !internalGet(sessionId) || sessionAbort.signal.aborted) {
                return; // Session deleted/cancelled
              }
              continue;
              }
            }
            finishSubagent(sessionId, {
              status: "failed",
              error: msg,
              completedAt: Date.now(),
            });
            return;
          }
          finishSubagent(sessionId, {
            status: "failed",
            error: msg,
            completedAt: Date.now(),
          });
          return;
        }
      }

      const convergenceVerdict = convergence.record(
        iterContent,
        toolCalls.map((tc) => ({ name: tc.name, args: tc.arguments })),
      );
      if (convergenceVerdict === "break" && toolCalls.length > 0) {
        convergenceBreakReason = `Stopped repeating loop (${convergence.lastCycleKind ?? "cycle"}, ${convergence.lastConsecutive}x)`;
        clearSubagentPartial(sessionId);
        appendProgress(sessionId, convergenceBreakReason);
        break;
      }

      appendMessage(sessionId, {
        role: "assistant",
        content: iterContent || "",
        thinking: iterThinking || undefined,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        measuredUsage: iterMeasured,
      });
      const measuredPromptTokens = (iterMeasured as MeasuredUsage | undefined)?.promptTokens;
      updateSession(sessionId, {
        ...(sawMeasured ? { totalMeasuredUsage: { ...totalMeasured } } : {}),
        ...(measuredPromptTokens !== undefined
          ? { lastPromptTokens: measuredPromptTokens, lastPromptTokensEstimated: false }
          : {}),
      });
      // Turn committed — drop live partial draft in favor of the durable message.
      clearSubagentPartial(sessionId);

      if (toolCalls.length === 0) {
        // Output truncated by the token budget: continue in a fresh iteration
        // instead of reporting a cut-off answer as final. Bounded per run.
        if (lastFinishReason === "length" && iterContent.trim() && lengthContinuations < 3) {
          lengthContinuations++;
          appendMessage(sessionId, {
            role: "user",
            content:
              "Your previous response was cut off because it exceeded the output limit. Continue exactly from where you stopped — do not repeat anything you already said.",
          });
          continue;
        }
        stoppedAfterAnswer = true;
        updateSessionIfLive(sessionId, { status: "completing" });
        appendProgress(sessionId, "Final answer — building report");
        break;
      }

      updateSessionIfLive(sessionId, { status: "tool_exec" });
      appendProgress(sessionId, `Executing ${toolCalls.length} tool(s)`);

      const toolCtx: ToolCtx = {
        userId: session.userId,
        conversationId: sessionId,
        parentConversationId: session.parentConversationId,
        browserSessionKey: `sa:${sessionId}`,
        provider: session.provider,
        model: session.model,
        thinkingLevel: session.thinkingLevel,
        checkpointId: session.checkpointId,
        signal: sessionAbort.signal,
        rootDir: subagentRootDir,
        workspace: toolWs,
        agentMode: session.agentMode,
        contextConfig: session.contextConfig,
        allowedMcpServerIds: session.allowedMcpServerIds,
      };

      // Screen tools up front and execute sequentially in model-emitted order.
      interface PendingToolCall {
        tc: { id: string; name: string; arguments: string };
        content: string;
        rejected: boolean;
        /** Set only on granted outside-workspace commands. */
        userAllowedOutsideWorkspace?: boolean;
      }
      const ordered: PendingToolCall[] = [];
      // Load permission config once per batch of tool calls.
      let subagentPermConfig = await getPermissions(session.userId);
      for (const tc of toolCalls) {
        if (!availableTools.some((t) => t.function.name === tc.name)) {
          ordered.push({ tc, content: `Error: tool "${tc.name}" is not allowed for this subagent.`, rejected: true });
          continue;
        }

        // Enforce the parent mode's tool wall inside the worker too: the
        // spawn-time toolset clip is the first line, this gate is defense in
        // depth against hallucinated or smuggled calls (architect = read-only,
        // chat = no tools).
        const modeDeny = modeToolDenyReason(session.agentMode, tc.name);
        if (modeDeny) {
          ordered.push({ tc, content: `Error: ${modeDeny}`, rejected: true });
          try {
            await audit(
              session.userId,
              "tool_denied",
              JSON.stringify({
                subagent: sessionId,
                tool: tc.name,
                reason: "mode_blocked",
                mode: session.agentMode,
              }),
            );
          } catch {
            /* ignore audit failures */
          }
          continue;
        }

        // Mirror the main executor's outside-workspace classification: the
        // prompt must say "OUTSIDE WORKSPACE" and an approval must grant the
        // sandbox escape for the actual execution context. Fail closed (treat
        // as outside) when no workspace root resolved.
        let action = actionForTool(tc.name);
        let isOutsideCommand = false;
        // A nested shell's inner command cannot be validated at all: it always
        // needs an explicit per-call confirmation, so a config rule can never
        // unlock it.
        let requiresPerCallApproval = false;
        let outsideCommandPreview = "";
        if (tc.name === "run_command") {
          const parsedCommandArgs = parseArgs(tc.arguments);
          outsideCommandPreview = extractRunCommand(parsedCommandArgs);
          if (!subagentRootDir) {
            isOutsideCommand = true;
          } else {
            const safety = resolveCommandSafety(outsideCommandPreview, subagentRootDir, [
              ensureAgentTempDir(session.userId),
              ensureHermosTempDir(),
            ]);
            if (!safety.ok && safety.isOutsideWorkspace) {
              isOutsideCommand = true;
              requiresPerCallApproval = safety.refusalKind === "nested-shell";
            }
          }
          if (isOutsideCommand) action = "command.outside_workspace";
        }

        // Evaluate permissions for the subagent tool call under the parent's
        // mode: architect hard-denies mutations even if a tool slipped through,
        // and the user's settings remain authoritative for agent mode. The
        // pre-classified `action` is passed through so an outside-workspace
        // command is judged by `command.outside_workspace`, exactly like the
        // main executor.
        let userDecision: PermissionMode = "allow";
        try {
          userDecision = await evaluateToolPermission(
            session.userId,
            tc.name,
            session.agentMode,
            subagentPermConfig,
            action,
          );
        } catch {
          userDecision = "ask"; // fail-closed on errors
        }

        let outcome = resolveSubagentToolPermission(userDecision);
        // An unvalidatable nested shell always needs a per-call confirmation:
        // a config-level "allow" must not silently authorize `bash -c "…"`.
        if (requiresPerCallApproval && outcome === "allow") outcome = "ask";

        const isBrowserCall = tc.name.startsWith("browser_") || action === "browser.use";
        const saBrowserScopeKey = browserSubagentScopeKey(session.userId, sessionId);
        const parentBrowserScopeKey = browserConversationScopeKey(session.userId, session.parentConversationId);
        if (outcome === "ask" && isBrowserCall && hasBrowserUseSession(saBrowserScopeKey, parentBrowserScopeKey)) {
          outcome = "allow";
        }

        if (outcome === "allow") {
          // The main agent persists every tool call in `toolExecution`; a
          // background worker has no such trail, so its executions are audited
          // here — otherwise a subagent's writes leave no trace at all.
          try {
            await audit(
              session.userId,
              "tool_allowed",
              JSON.stringify({
                subagent: sessionId,
                tool: tc.name,
                action,
                target: buildPermissionTarget(tc.name, action, parseArgs(tc.arguments)).slice(0, 500),
              }),
            );
          } catch {
            /* ignore audit failures */
          }
        }

        if (outcome === "deny") {
          ordered.push({ tc, content: `Error: Permission denied for tool "${tc.name}".`, rejected: true });
          try {
            await audit(
              session.userId,
              "tool_denied",
              JSON.stringify({
                subagent: sessionId,
                tool: tc.name,
                action,
                reason: "permission_denied",
              }),
            );
          } catch {
            /* ignore audit failures */
          }
          continue;
        }

        if (sessionAbort.signal.aborted || internalGet(sessionId)?.rolledBack) break;

        if (outcome === "ask") {
          const decision = await awaitSubagentApproval(
            session,
            sessionId,
            tc,
            action,
            sessionAbort.signal,
          );
          try {
            await audit(
              session.userId,
              "tool_permission_decision",
              JSON.stringify({
                subagent: sessionId,
                tool: tc.name,
                action,
                decision,
              }),
            );
          } catch {
            /* ignore audit failures */
          }
          if (sessionAbort.signal.aborted || internalGet(sessionId)?.rolledBack) break;
          if (decision === "always_allow") {
            // Apply the decision to the batch snapshot right away: the
            // pending-approval endpoint persists the rule asynchronously, so
            // waiting for the database write would re-prompt for the next
            // call of the same action.
            subagentPermConfig = applyAlwaysAllowToConfig(subagentPermConfig, action);
          }
          if ((decision === "allow" || decision === "always_allow") && isBrowserCall) {
            grantBrowserUseSession(saBrowserScopeKey);
          }
          if (decision === "deny") {
            ordered.push({
              tc,
              rejected: true,
              content: `Error: Tool "${tc.name}" requires permission approval, which was denied by the user.`,
            });
            continue;
          }
        }

        if (isOutsideCommand) {
          // Forensics: distinguish user-approved outside runs from in-workspace
          // execution (mirrors the main executor's explicit audit).
          try {
            await audit(
              session.userId,
              "command_outside_workspace_allowed",
              JSON.stringify({
                subagent: sessionId,
                tool: tc.name,
                action,
                commandPreview: outsideCommandPreview.slice(0, 500),
                cwd: subagentRootDir,
              }),
            );
          } catch {
            /* ignore audit failures */
          }
        }
        ordered.push({ tc, content: "", rejected: false, userAllowedOutsideWorkspace: isOutsideCommand });
      }
      if (sessionAbort.signal.aborted || internalGet(sessionId)?.rolledBack) return;
      const executed = ordered.filter((x) => !x.rejected);
      if (executed.length > 0) {
        const runOne = async (entry: PendingToolCall) => {
          if (sessionAbort.signal.aborted || internalGet(sessionId)?.rolledBack) return;
          await waitForConversationToolLock(session.parentConversationId);
          if (sessionAbort.signal.aborted || internalGet(sessionId)?.rolledBack) return;

          const tc = entry.tc;
          appendProgress(sessionId, `Tool: ${tc.name}`);
          let content: string;
          try {
            const parsedArgs = parseArgs(tc.arguments);
            // Doom-loop hard stop (parity with main executor): identical
            // tool+args beyond the threshold never executes again.
            const doomSig = subagentToolSignature(tc.name, parsedArgs);
            const sigCounts = subagentDoomTracker.get(sessionId) ?? new Map<string, number>();
            const priorRuns = sigCounts.get(doomSig) ?? 0;
            if (priorRuns >= SUBAGENT_DOOM_BLOCK_THRESHOLD) {
              throw new Error(
                `Blocked: identical tool call repeated ${priorRuns} times (doom-loop guard). Use the previous result or change approach.`,
              );
            }
            sigCounts.set(doomSig, priorRuns + 1);
            subagentDoomTracker.set(sessionId, sigCounts);
            const ctx = {
              ...toolCtx,
              toolCallId: tc.id,
              ...(entry.userAllowedOutsideWorkspace ? { userAllowedOutsideWorkspace: true } : {}),
            };
            const result = await runTool(tc.name, parsedArgs, ctx);

            // Duplicate Read Interceptor: prune-aware annotation of repeated
            // reads — see evaluateSubagentReadNote for the guidance policy.
            if (tc.name === "read_file" && result.ok && typeof result.result === "object" && result.result !== null) {
              const resObj = result.result as Record<string, unknown>;
              const pathKey = String(resObj.path ?? parsedArgs?.path ?? parsedArgs?.TargetFile ?? "");
              if (pathKey) {
                const isRangeRead = typeof resObj.startLine === "number" && typeof resObj.endLine === "number";
                const rangeKey = isRangeRead ? `${resObj.startLine}-${resObj.endLine}` : "full";
                const readKey = `${pathKey}:${rangeKey}`;
                const reads = subagentReadTracker.get(sessionId) ?? new Map<string, string>();
                const pathReads =
                  subagentPathReads.get(sessionId) ??
                  new Map<string, { rangeKey: string; fp: string; startLine?: number; endLine?: number }>();
                const prevPath = pathReads.get(pathKey);
                const startLine = typeof resObj.startLine === "number" ? resObj.startLine : undefined;
                const endLine = typeof resObj.endLine === "number" ? resObj.endLine : undefined;
                // A continuation read (starting after the previous range ends) is
                // progress, not a fragmented re-read — only overlapping ranges
                // earn the consolidation nudge.
                const overlapsPrev =
                  prevPath !== undefined &&
                  prevPath.rangeKey !== rangeKey &&
                  (typeof prevPath.startLine === "number" &&
                  typeof prevPath.endLine === "number" &&
                  startLine !== undefined &&
                  endLine !== undefined
                    ? startLine <= prevPath.endLine && endLine >= prevPath.startLine
                    : true);
                const note = evaluateSubagentReadNote({
                  pathKey,
                  prevSameRangeFp: reads.get(readKey),
                  prevOtherRangeRead: overlapsPrev ? prevPath : undefined,
                  wireSigs: subagentWireSigs.get(sessionId) ?? new Set<string>(),
                  ...(typeof resObj.nextOffset === "number" ? { nextOffset: resObj.nextOffset } : {}),
                });
                if (note) {
                  const existing = typeof resObj.note === "string" ? resObj.note : "";
                  resObj.note = existing ? `${existing}\n\n${note}` : note;
                }
                // Fingerprint the exact serialization formatResult will store,
                // so wire-view membership checks compare like with like.
                const fp = contentFingerprint(JSON.stringify(resObj, null, 2));
                reads.set(readKey, fp);
                pathReads.set(pathKey, {
                  rangeKey,
                  fp,
                  ...(startLine !== undefined ? { startLine } : {}),
                  ...(endLine !== undefined ? { endLine } : {}),
                });
                subagentReadTracker.set(sessionId, reads);
                subagentPathReads.set(sessionId, pathReads);
              }
            }

            if (isWriteTool(tc.name)) {
              subagentReadTracker.delete(sessionId);
              subagentPathReads.delete(sessionId);
              if (result.ok) {
                // Successful edits are progress: reset doom counters so
                // legitimate verify-after-edit cycles never accumulate.
                subagentDoomTracker.delete(sessionId);
                subagentOutputTracker.delete(sessionId);
              }
            }

            if (
              tc.name === "browser_screenshot" &&
              result.ok &&
              result.result &&
              typeof result.result === "object" &&
              "dataUrl" in result.result &&
              typeof (result.result as { dataUrl?: unknown }).dataUrl === "string"
            ) {
              const dataUrl = (result.result as { dataUrl: string }).dataUrl;
              const parsed = parseImageDataUrl(dataUrl);
              if (parsed && parsed.base64.length * 0.75 <= SUBAGENT_IMAGE_BYTE_CAP) {
                recordSubagentImages(sessionId, tc.id, [dataUrl]);
                content = JSON.stringify({
                  ok: true,
                  screenshotCaptured: true,
                  note: "Screenshot image attached for visual inspection.",
                });
              } else if (!parsed) {
                content = formatResult(result.result);
              } else {
                content = JSON.stringify({ ok: true, screenshotCaptured: false, note: "Screenshot exceeded subagent image byte cap and was not recorded." });
              }
            } else if (
              tc.name === "office_inspect" &&
              result.ok &&
              result.result &&
              typeof result.result === "object" &&
              "renderedPages" in result.result &&
              Array.isArray((result.result as { renderedPages?: unknown }).renderedPages)
            ) {
              const rawObj = result.result as Record<string, unknown>;
              const pages = rawObj.renderedPages as Array<Record<string, unknown>>;
              const urls: string[] = [];
              const sanitizedPages = pages.map((p) => {
                if (p && typeof p === "object" && typeof p.dataUrl === "string") {
                  const parsed = parseImageDataUrl(p.dataUrl);
                  if (parsed && parsed.base64.length * 0.75 <= SUBAGENT_IMAGE_BYTE_CAP) {
                    urls.push(p.dataUrl);
                    const { dataUrl: _omit, ...rest } = p;
                    void _omit;
                    return { ...rest, imageAttached: true };
                  }
                  return p;
                }
              });
              if (urls.length > 0) {
                recordSubagentImages(sessionId, tc.id, urls);
                content = formatResult({ ...rawObj, renderedPages: sanitizedPages });
              } else {
                content = formatResult(result.result);
              }
            } else if (
              tc.name === "computer_observe" &&
              result.ok &&
              result.result &&
              typeof result.result === "object" &&
              "frame" in result.result &&
              (result.result as { frame?: unknown }).frame &&
              typeof (result.result as { frame?: Record<string, unknown> }).frame?.imageDataUrl === "string"
            ) {
              const rawObj = result.result as Record<string, unknown>;
              const frame = rawObj.frame as Record<string, unknown>;
              const imageDataUrl = frame.imageDataUrl as string;
              const parsed = parseImageDataUrl(imageDataUrl);
              if (parsed) {
                const { imageDataUrl: _omit, ...frameMeta } = frame;
                void _omit;
                const skipForNvidia = session.provider === "nvidia";
                const withinCap = !skipForNvidia && parsed.base64.length * 0.75 <= SUBAGENT_IMAGE_BYTE_CAP;
                if (withinCap) {
                  recordSubagentImages(sessionId, tc.id, [imageDataUrl]);
                }
                content = formatResult({
                  ...rawObj,
                  frame: {
                    ...frameMeta,
                    imageAttached: withinCap,
                    note: skipForNvidia
                      ? "Desktop screenshot omitted from inline model payload on NVIDIA NIM (metadata returned)."
                      : withinCap
                        ? "Desktop screenshot attached for visual inspection."
                        : "Desktop screenshot exceeded subagent image byte cap and was not attached.",
                  },
                });
              } else {
                content = formatResult(result.result);
              }
            } else {
              content = formatResult(result.result);
            }
          } catch (toolErr) {
            content = `Tool error: ${toolErr instanceof Error ? toolErr.message : "unknown"}`;
          }
          // Output-streak doom guard: identical results repeated (even with
          // varying arguments) mean no progress — warn, then withhold.
          const outputSig = toolOutputSignature(tc.name, content);
          const outCounts = subagentOutputTracker.get(sessionId) ?? new Map<string, number>();
          const outputCount = (outCounts.get(outputSig) ?? 0) + 1;
          outCounts.set(outputSig, outputCount);
          subagentOutputTracker.set(sessionId, outCounts);
          if (outputCount >= 6) {
            content = `[System] This tool returned an identical result ${outputCount} times. The repeated result is withheld: use the previous result or change approach; do not repeat this call.`;
          } else if (outputCount >= 3) {
            content += `\n\n[System Note: This tool returned an identical result ${outputCount} times. Do not repeat identical calls; use the previous result or change approach.]`;
          }
          entry.content = content;
        };

        // Strictly sequential tool execution in model-emitted order.
        for (const x of executed) {
          if (sessionAbort.signal.aborted || internalGet(sessionId)?.rolledBack) break;
          await runOne(x);
        }
      }
      if (sessionAbort.signal.aborted || internalGet(sessionId)?.rolledBack) return;
      // Append all tool results (rejected and executed) in exact model-emitted order.
      for (const x of ordered) {
        appendMessage(sessionId, { role: "tool", content: x.content, toolCallId: x.tc.id });
      }
      if (convergenceVerdict === "warn") {
        appendProgress(sessionId, "Convergence warning — nudging subagent to change approach");
        appendMessage(sessionId, {
          role: "user",
          content:
            "[System Note: You repeated the same action or response pattern multiple times. Change your approach, address any errors directly, or synthesize your final report now.]",
        });
      }
    }

    // Abort finish if session was deleted, cancelled or rolled back during preceding awaits.
    const preFinish = internalGet(sessionId);
    if (!preFinish || sessionAbort.signal.aborted || preFinish.rolledBack) {
      return;
    }

    // If we exited due to max iterations, still build a report
    const refreshed = internalGet(sessionId);
    if (!refreshed) {
      // Session deleted — mark failed so the parent does not hang.
      finishSubagent(sessionId, {
        status: "failed",
        error: "Session lost during report generation",
        completedAt: Date.now(),
      });
      return;
    }
    const toolResultsCount = refreshed.messages.filter(
      (m) => m.role === "tool" && !isFailedToolResult(m.content ?? ""),
    ).length;
    // Gathered results are delivered even when exiting via iteration budget or convergence cutoff.
    const budgetCut = !stoppedAfterAnswer;
    const { hasFinalAnswer, report } = buildReport(refreshed);
    let finalReport = report;
    if (budgetCut && hasFinalAnswer) {
      const cutNote = convergenceBreakReason
        ? `_Note: ${convergenceBreakReason}; the answer above was captured before cutoff._`
        : `_Note: this subagent hit its iteration budget; the answer above was captured mid-run._`;
      finalReport = {
        ...report,
        conclusion: `${report.conclusion}\n\n${cutNote}`,
      };
    }
    finishSubagent(sessionId, {
      status: "completed",
      ...(hasFinalAnswer ? {} : {
        error: convergenceBreakReason
          ? `${convergenceBreakReason} without producing a final answer (${toolResultsCount} tool result(s) executed).`
          : `Subagent did not produce a final answer (${toolResultsCount} tool result(s) executed). Message it with "continue" to resume.`,
      }),
      report: finalReport,
      completedAt: Date.now(),
    });
    appendProgress(
      sessionId,
      hasFinalAnswer
        ? budgetCut
          ? convergenceBreakReason ?? "Subagent completed (iteration budget reached — partial results delivered)"
          : "Subagent completed"
        : convergenceBreakReason ?? "Subagent completed without a final answer",
    );
  } catch (e) {
    clearSubagentPartial(sessionId);
    if (!sessionAbort.signal.aborted && !internalGet(sessionId)?.rolledBack) {
      finishSubagent(sessionId, {
        status: "failed",
        error: e instanceof Error ? e.message : "Subagent execution failed",
        completedAt: Date.now(),
      });
    }
  } finally {
    endBrowserControlScope(`sa:${sessionId}`, browserRunId);
    // Clean up partial streaming state, abort listeners, cached screenshots, and running commands on exit.
    clearSubagentPartial(sessionId);
    unregisterSessionAbort(sessionId, sessionAbort);
    subagentReadTracker.delete(sessionId);
    subagentPathReads.delete(sessionId);
    clearConversationReadCursors(sessionId);
    subagentWireSigs.delete(sessionId);
    subagentDoomTracker.delete(sessionId);
    subagentOutputTracker.delete(sessionId);
    subagentImages.delete(sessionId);
    try {
      stopRunningCommand(session.userId, sessionId);
    } catch {
      /* ignore cleanup error */
    }
  }
}

/** Resume a terminal subagent with history or queue a message to a live session. */
export function reviveSubagent(
  userId: string,
  subagentId: string,
  message: string,
  opts?: {
    agentMode?: AgentMode;
    contextConfig?: Partial<import("@/lib/ai/context-budget").ContextConfig>;
    allowedMcpServerIds?: string[];
  },
): { ok: boolean; status: "queued" | "resumed"; note: string; error?: string } {
  const session = getSession(userId, subagentId);
  if (!session) {
    return { ok: false, status: "queued", note: "", error: "Subagent not found (or does not belong to you)." };
  }
  if (session.rolledBack) {
    // The transcript this worker belonged to was rolled back — resuming it
    // would redo discarded work.
    return {
      ok: false,
      status: "queued",
      note: "",
      error: "This subagent was discarded by an undo and cannot be resumed.",
    };
  }
  if (!isTerminalSubagentStatus(session.status)) {
    // Live session — may not read it, that is accepted and documented in the note.
    // Architect mode may not steer a running Agent-mode worker: the message
    // would reach a session that still holds write tools and let it modify the
    // workspace, bypassing the read-only wall.
    if (opts?.agentMode === "architect" && session.agentMode !== "architect") {
      return {
        ok: false,
        status: "queued",
        note: "",
        error:
          "Cannot message a running Agent-mode subagent from Architect mode — it could modify the workspace. Wait for it to finish, or switch to Agent mode.",
      };
    }
    enqueueSubagentMessage(subagentId, message);
    return { ok: true, status: "queued", note: "Message queued — the subagent will see it on its next iteration." };
  }
  const revives = session.revives ?? 0;
  if (revives >= 3) {
    return { ok: false, status: "queued", note: "", error: "Subagent already exhausted its resume attempts (3). Spawn a fresh subagent to continue." };
  }
  unmarkSubagentReportDelivered(userId, session.parentConversationId, subagentId);
  // A revived subagent re-runs with the parent's CURRENT mode: the mode wall
  // must hold for the turn that revives it (architect may message a subagent,
  // but the resumed worker still runs read-only).
  const agentMode = opts?.agentMode ?? session.agentMode;
  updateSession(subagentId, {
    status: "pending",
    report: undefined,
    error: undefined,
    completedAt: undefined,
    partial: undefined,
    pendingPermission: undefined,
    agentMode,
    lastRunStartedAt: Date.now(),
    allowedTools: resolveSubagentAllowedTools({
      allowedTools: session.allowedTools,
      readOnly: agentMode === "architect",
    }),
    // Refresh inherited governance from the reviving run when provided.
    ...(opts?.contextConfig ? { contextConfig: opts.contextConfig } : {}),
    ...(opts?.allowedMcpServerIds ? { allowedMcpServerIds: opts.allowedMcpServerIds } : {}),
    revives: revives + 1,
  });
  appendMessage(subagentId, { role: "user", content: `[Continue instruction from main agent]\n\n${message}` });
  appendProgress(subagentId, "Resumed by main agent");
  // Fire-and-forget with the same crash boundary as spawnSubagent.
  runSubagentWorker(subagentId, { resume: true }).catch((err) => {
    console.error(`[subagent:${subagentId}] resumed worker crashed:`, err);
    finishSubagent(subagentId, {
      status: "failed",
      error: err instanceof Error ? err.message : "Worker crashed unexpectedly",
      completedAt: Date.now(),
    });
  });
  return { ok: true, status: "resumed", note: "Subagent resumed — its next report will be delivered to you." };
}

export type SubagentPermissionOutcome = PermissionMode;

/**
 * Resolve a subagent tool call against the user's permission configuration.
 *
 * The user's settings are the only authority: a settings "deny" blocks, an
 * "ask" prompts the user, an "allow" runs. The subagent has no say in it —
 * exactly like the main agent.
 */
export function resolveSubagentToolPermission(userDecision: PermissionMode): SubagentPermissionOutcome {
  return userDecision;
}

/**
 * Block a subagent on a live user approval: registers a pending permission
 * (visible to the parent conversation), flips the session to
 * `awaiting_permission`, and waits for the decision, the approval TTL, or abort.
 */
export async function awaitSubagentApproval(
  session: SubagentSession,
  sessionId: string,
  tc: { id: string; name: string; arguments: string },
  action: PermissionAction | null,
  signal: AbortSignal,
): Promise<PermissionDecision> {
  let parsedArgs: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(tc.arguments || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      parsedArgs = parsed as Record<string, unknown>;
    }
  } catch {
    /* prompt still shows the tool name/target */
  }
  const target = buildPermissionTarget(tc.name, action, parsedArgs);

  const { id: approvalId, promise } = createPendingApproval({
    userId: session.userId,
    conversationId: session.parentConversationId,
    messageId: sessionId,
    toolCallId: tc.id,
    toolName: tc.name,
    action,
    target,
    args: parsedArgs,
    subagent: { id: sessionId, name: session.name },
    ttlMs: SUBAGENT_PERMISSION_APPROVAL_TTL_MS,
  });

  const pending: SubagentPendingPermission = {
    approvalId,
    toolCallId: tc.id,
    toolName: tc.name,
    action,
    target,
    createdAt: Date.now(),
    ttlMs: SUBAGENT_PERMISSION_APPROVAL_TTL_MS,
  };
  updateSessionIfLive(sessionId, { status: "awaiting_permission", pendingPermission: pending });
  appendProgress(sessionId, `Awaiting user approval: ${target}`);
  publishSubagentPermission(session.userId, session.parentConversationId, sessionId);

  try {
    return await raceWithAbort(promise, signal);
  } catch {
    // Aborted while waiting — release the entry so the UI card disappears.
    resolvePendingApproval(session.userId, approvalId, "deny");
    return "deny";
  } finally {
    const live = internalGet(sessionId);
    if (live && live.status === "awaiting_permission") {
      updateSession(sessionId, { status: "tool_exec", pendingPermission: undefined });
    }
  }
}

async function resolveProvider(
  userId: string,
  provider: string,
  requestedModel?: string,
): Promise<{
  baseUrl: string;
  apiKey: string;
  model: string;
  refreshAuth?: ResolvedProviderAuth["refreshAuth"];
} | null> {
  const info = getProvider(provider as ProviderId) ?? PROVIDERS[provider as ProviderId];
  try {
    const auth = await resolveProviderAuth(userId, provider as ProviderId, {
      suppressExchangeError: true,
    });
    if (!auth || !auth.baseUrl) return null;
    const userModels: Array<{ id: string }> = (() => {
      try {
        const parsed = JSON.parse(auth.modelsJson ?? "[]");
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })();

    let model = requestedModel || "auto";
    if (model === "auto") {
      model =
        info?.models?.find((m) => m.id && m.id !== "auto")?.id ||
        userModels.find((m) => m.id && m.id !== "auto")?.id ||
        info?.models?.[0]?.id ||
        userModels[0]?.id ||
        "auto";
    }
    // Keyless server with no saved model list: the sentinel would 404 upstream.
    if (!auth.row && model === "auto") return null;
    return {
      baseUrl: cleanBase(auth.baseUrl),
      apiKey: auth.apiKey,
      model,
      refreshAuth: auth.refreshAuth,
    };
  } catch {
    return null;
  }
}

/**
 * Resolve model context window and output cap once per subagent run:
 * 1) DB `providerKey` stored caps + local runtime probe (Ollama/LM Studio/llama.cpp/vLLM)
 * 2) Static provider catalog
 * 3) models.dev registry (and one-shot Anthropic refresh only if maxOutput still unknown)
 * 4) Model-name suffix heuristic (e.g. `-8k`)
 */
async function resolveSubagentModelLimits(
  userId: string,
  provider: string,
  model: string,
  resolvedBaseUrl?: string,
): Promise<{ contextWindow?: number; maxOutput?: number }> {
  const providerId = provider as ProviderId;
  const staticEntry = (getProvider(providerId) ?? PROVIDERS[providerId])?.models.find((m) => m.id === model);
  let contextWindow: number | undefined = staticEntry?.contextWindow;
  let maxOutput: number | undefined;
  let rowBaseUrl: string | null = null;
  let storedServerCap: number | undefined;
  let storedUserCw: number | undefined;
  let storedSource: string | undefined;

  const applyModelsJson = (rawModels: string | null | undefined) => {
    if (!rawModels) return;
    try {
      const parsed: unknown = JSON.parse(rawModels);
      if (!Array.isArray(parsed)) return;
      const entry = parsed.find(
        (m: unknown) => m && typeof m === "object" && "id" in m && (m as { id: string }).id === model,
      ) as Record<string, unknown> | undefined;
      if (!entry) return;
      if (typeof entry.serverContextWindow === "number" && entry.serverContextWindow > 0) {
        storedServerCap = entry.serverContextWindow;
      }
      if (typeof entry.contextWindow === "number" && entry.contextWindow > 0) {
        storedUserCw = entry.contextWindow;
      }
      if (typeof entry.contextWindowSource === "string") {
        storedSource = entry.contextWindowSource;
      }
      if (typeof entry.maxOutput === "number" && entry.maxOutput > 0) {
        maxOutput = entry.maxOutput;
      }
    } catch {
      /* ignore malformed JSON */
    }
  };

  try {
    const row = await db.providerKey.findUnique({
      where: { userId_provider: { userId, provider: providerId } },
      select: { models: true, baseUrl: true },
    });
    if (row) {
      rowBaseUrl = row.baseUrl ?? null;
      applyModelsJson(row.models);
    }
  } catch {
    /* fall through */
  }

  // Probe live local runtimes when server cap is missing or runtime may have reloaded the model.
  if (isLocalProvider(provider, rowBaseUrl ?? resolvedBaseUrl) && (!storedServerCap || provider === "ollama" || provider === "lmstudio")) {
    try {
      const baseUrl = resolvedBaseUrl || rowBaseUrl;
      if (baseUrl) {
        const probed = await probeLocalModelContextWindow({ provider, baseUrl, modelId: model });
        if (probed?.contextWindow && probed.contextWindow > 0) {
          storedServerCap = probed.contextWindow;
        }
      }
    } catch {
      /* fall through */
    }
  }

  if (storedServerCap !== undefined) {
    contextWindow =
      storedSource === "user" && storedUserCw !== undefined
        ? Math.min(storedUserCw, storedServerCap)
        : storedUserCw !== undefined
          ? Math.min(storedUserCw, storedServerCap)
          : storedServerCap;
  } else if (storedUserCw !== undefined) {
    contextWindow = storedUserCw;
  }

  if (contextWindow === undefined || maxOutput === undefined) {
    const reg = await peekModelInRegistry(model, provider, { core: true });
    if (contextWindow === undefined && reg?.contextWindow && reg.contextWindow > 0) {
      contextWindow = reg.contextWindow;
    }
    if (maxOutput === undefined && reg?.maxOutput && reg.maxOutput > 0) {
      maxOutput = reg.maxOutput;
    }
  }

  if (provider === "anthropic" && maxOutput === undefined) {
    await refreshProviderModels(userId, "anthropic").catch(() => {});
    try {
      const refreshed = await db.providerKey.findUnique({
        where: { userId_provider: { userId, provider: "anthropic" } },
        select: { models: true },
      });
      applyModelsJson(refreshed?.models);
    } catch {
      /* fall through */
    }
  }

  if (contextWindow === undefined) {
    contextWindow = lookupContextWindow(model);
  }
  if (maxOutput !== undefined && contextWindow !== undefined && maxOutput >= contextWindow) {
    maxOutput = undefined;
  }
  return { contextWindow, maxOutput };
}



interface SubagentCompactionResult {
  messages: SubagentSessionMessage[];
  summaryText: string;
  /** Estimated prompt tokens (system + compacted history) after the cut. */
  promptTokens: number;
}

/**
 * Fold older subagent history into an anchored `<context_summary>` while
 * keeping the original task and the most recent turns verbatim. Mirrors the
 * main executor's auto-compaction so long-running workers keep their bearings
 * instead of silently dropping tool results once the budget fills up.
 */
export async function compactSubagentHistory(opts: {
  messages: SubagentSessionMessage[];
  systemTokens: number;
  provider: string;
  model: string;
  byok: { baseUrl: string; apiKey: string; model: string };
  maxPromptTokens: number;
  maxTokens?: number;
  contextWindow?: number;
  signal: AbortSignal;
  securitySettings: SecuritySettings;
  tailTurns?: number;
  contextConfig?: Partial<import("@/lib/ai/context-budget").ContextConfig>;
}): Promise<SubagentCompactionResult | null> {
  const { messages } = opts;
  const anchorIdx = messages.findIndex(
    (m) => m.role === "user" && !isCompactionMarker(m.content),
  );
  let summaryIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user" && isCompactionMarker(messages[i].content)) {
      summaryIdx = i;
      break;
    }
  }

  // Cut indices must match the full runtime history, including its leading
  // system entry. Prior summary markers stay in the window for grouping but
  // are never re-summarized.
  const window = messages.slice();
  if (window.length < 3) return null;

  const estimate = (m: SubagentSessionMessage) => estimateMessageTokens(m, opts.model);
  // Preserve is clamped to post-system headroom (system prompt already
  // consumed part of the budget — never preserve into tokens that don't exist).
  const availableAfterSystem = Math.max(0, opts.maxPromptTokens - opts.systemTokens);
  const preserveTokens = Math.min(
    resolvePreserveRecentBudget(opts.maxPromptTokens),
    Math.floor(availableAfterSystem * 0.45),
  );
  const plannedCut = selectCompactionTail(window, preserveTokens, {
    tailTurns: opts.tailTurns ?? DEFAULT_CONTEXT_CONFIG.tailTurns,
    estimateMessageTokensFn: estimate,
  });
  let cutIndex = plannedCut ?? 0;
  if (plannedCut === null) {
    // Even the newest message exceeds the preserve budget. Keep only the
    // latest message group, including the assistant call for tool results.
    const lastIndex = window.length - 1;
    cutIndex = lastIndex;
    if (window[lastIndex].role === "tool") {
      cutIndex = 0;
      for (let i = lastIndex - 1; i > 0; i--) {
        if (window[i].role === "assistant") {
          cutIndex = i;
          break;
        }
      }
    }
  }
  if (cutIndex <= 0) return null;

  // The system entry is never summarized (it is re-emitted verbatim every
  // request via nextMessages) — keep it out of the summarizer transcript.
  const dropped = window
    .slice(0, cutIndex)
    .filter((m) => m.role !== "system" && !isCompactionMarker(m.content));
  const tail = window.slice(cutIndex).filter((m) => !isCompactionMarker(m.content));
  if (dropped.length < 2 || tail.length === 0) return null;

  const previousSummary =
    summaryIdx >= 0
      ? extractCompactionSummary(messages[summaryIdx].content) || undefined
      : undefined;

  const attemptStreamSummary = async (
    prompt: string,
    onDelta: (chunk: string) => void,
  ): Promise<string> => {
    // Buffer deltas per attempt; flush only on success so a retried attempt
    // never concatenates partial summaries in the caller's stream buffer.
    const attemptBuffer: string[] = [];
    const flushBuffer = (): void => {
      for (const chunk of attemptBuffer) onDelta(chunk);
      attemptBuffer.length = 0;
    };
    let acc = "";
    if (opts.provider === "anthropic") {
      let anthropicFinish: string | undefined;
      for await (const chunk of streamAnthropic(
        opts.byok.baseUrl,
        opts.byok.apiKey,
        opts.model,
        COMPACTION_SYSTEM_PROMPT,
        [{ role: "user", content: prompt }],
        [],
        opts.maxTokens,
        undefined,
        opts.signal,
        undefined,
        false,
        "initial",
      )) {
        if (chunk.type === "content" && chunk.text) {
          acc += chunk.text;
          attemptBuffer.push(chunk.text);
        } else if (chunk.type === "finish" && chunk.reason) {
          anthropicFinish = normalizeFinishReason(chunk.reason);
        }
      }
      if (anthropicFinish === "length") throw new CompactionIncompleteError();
      flushBuffer();
      return acc;
    }

    const wireMessages: OpenAIMessage[] = [
      { role: "system", content: COMPACTION_SYSTEM_PROMPT },
      { role: "user", content: prompt },
    ];
    let finishReason: string | undefined;
    const summaryNumCtx =
      opts.provider === "ollama" && opts.contextWindow && opts.contextWindow > 0
        ? resolveOllamaNumCtx(
            opts.contextWindow,
            estimateTokens(COMPACTION_SYSTEM_PROMPT + prompt, opts.model) +
              (opts.maxTokens ?? 4096),
          )
        : undefined;
    const summaryStream =
      opts.provider === "ollama"
        ? (await loadStreamOllamaNative())(
            opts.byok.baseUrl,
            opts.byok.apiKey,
            opts.model,
            wireMessages,
            undefined,
            opts.signal,
            undefined,
            undefined,
            opts.maxTokens,
            opts.provider,
            undefined,
            { initiator: "agent", numCtx: summaryNumCtx },
          )
        : streamOpenAICompatible(
            opts.byok.baseUrl,
            opts.byok.apiKey,
            opts.model,
            wireMessages,
            [],
            opts.maxTokens,
            opts.provider,
            undefined,
            undefined,
            opts.signal,
            "initial",
          );
    for await (const chunk of summaryStream) {
      if (chunk.type === "content" && chunk.text) {
        acc += chunk.text;
        attemptBuffer.push(chunk.text);
      } else if (chunk.type === "finish" && chunk.reason) {
        finishReason = normalizeFinishReason(chunk.reason);
      }
    }
    if (finishReason === "length") throw new CompactionIncompleteError();
    flushBuffer();
    return acc;
  };

  const streamSummary = async (
    prompt: string,
    onDelta: (chunk: string) => void,
  ): Promise<string> =>
    withRetry(() => attemptStreamSummary(prompt, onDelta), { signal: opts.signal });

  const result = await runStreamingCompaction({
    via: "auto",
    // Subagent timestamps are epoch-ms; the transcript renderer wants Dates.
    // Native tool calls live outside content — render them in for the summarizer.
    messages: dropped.map((m) => ({
      role: m.role,
      content: m.content + formatToolCallsForTranscript(m.toolCalls),
      ...(m.createdAt ? { createdAt: new Date(m.createdAt) } : {}),
    })),
    contextWindow: opts.contextWindow,
    contextConfig: opts.contextConfig,
    previousSummary,
    maxPromptTokens: opts.maxPromptTokens,
    model: opts.model,
    buildPrompt: (transcript) => buildCompactionPrompt({ transcript, previousSummary }),
    scrubPrompt: (raw) => scrubPromptString(raw, opts.securitySettings) ?? "",
    signal: opts.signal,
    streamSummary,
  });

  const summaryText = result.summaryText.trim();
  if (!summaryText) return null;

  const anchorTokens = anchorIdx >= 0 ? estimate(messages[anchorIdx]) : 0;
  const tailTokens = tail.reduce((sum, m) => sum + estimate(m), 0);
  const retainedBudget = resolveRetainedFilesTokenBudget({
    usableInputBudget: opts.maxPromptTokens,
    summaryTokens: estimateTokens(formatCompactionSummaryContent(summaryText), opts.model),
    preservedTailTokens: tailTokens,
    systemTokens: opts.systemTokens,
    anchorTokens,
  });
  const retained = buildRetainedFilesBlock(window, {
    maxTokens: retainedBudget,
    model: opts.model,
    tailStartIndex: cutIndex,
    scrub: (raw) => scrubPromptString(raw, opts.securitySettings) ?? "",
  });
  const summaryMessage: SubagentSessionMessage = {
    role: "user",
    content: formatCompactionSummaryContent(summaryText, retained.block),
    createdAt: Date.now(),
  };
  // The OpenAI wire converter emits the overridden system prompt only when
  // the history retains its leading system entry.
  const nextMessages = messages
    .slice(0, Math.max(0, anchorIdx))
    .filter((m) => m.role === "system");
  if (anchorIdx >= 0) nextMessages.push(messages[anchorIdx]);
  nextMessages.push(summaryMessage, ...tail);

  // systemTokens already accounts for the retained system entry — exclude
  // system-role rows from the sum to avoid double-counting.
  const promptTokens =
    opts.systemTokens +
    nextMessages.filter((m) => m.role !== "system").reduce((sum, m) => sum + estimate(m), 0);
  return { messages: nextMessages, summaryText, promptTokens };
}

function cleanBase(url: string): string {
  return url.replace(/\/+$/, "");
}

function pickTools(allowed: string[]): Array<{
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  // The toolset is resolved once at spawn time (`resolveSubagentAllowedTools`),
  // so it already matches the parent's mode — subagents cannot recursively
  // spawn subagents, interact with parent orchestration, or prompt the user.
  const available = PUBLIC_BUILTIN_TOOLS.filter((t) => !SUBAGENT_FORBIDDEN_TOOLS.has(t.name));

  // Expand allowed tools: if run_command is permitted, automatically grant command_stop
  const effectiveAllowed = new Set(allowed);
  if (effectiveAllowed.has("run_command")) {
    effectiveAllowed.add("command_stop");
  }

  return available.filter((t) => effectiveAllowed.has(t.name)).map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));
}

export function toOpenAIMessages(
  msgs: SubagentSessionMessage[],
  systemPromptOverride?: string,
  reasoningEcho = false,
  imageByToolCallId?: Map<string, string | string[]>,
  supportsVision = false,
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  // Track emitted tool_use IDs to ensure tool results always follow valid assistant calls.
  const emittedToolCallIds = new Set<string>();
  // An assistant turn whose tool never produced a result (aborted/cancelled)
  // must not be replayed: providers reject tool_calls without matching results.
  const availableToolResults = new Set(
    msgs.filter((m) => m.role === "tool" && m.toolCallId).map((m) => m.toolCallId as string),
  );
  const historyLen = msgs.length;
  let pendingScreenshots: string[] = [];

  const flushPendingScreenshots = () => {
    if (!supportsVision || pendingScreenshots.length === 0) {
      pendingScreenshots = [];
      return;
    }
    const parts: OpenAIContentPart[] = [
      { type: "text", text: "[Browser screenshot captured by the tool above for visual inspection]" },
      ...pendingScreenshots.map((url) => ({ type: "image_url" as const, image_url: { url } })),
    ];
    out.push({ role: "user", content: parts });
    pendingScreenshots = [];
  };

  for (let idx = 0; idx < historyLen; idx++) {
    const m = msgs[idx];
    if (m.role !== "tool") {
      flushPendingScreenshots();
    }
    if (m.role === "system") {
      out.push({ role: "system", content: systemPromptOverride ?? m.content });
    } else if (m.role === "user") {
      out.push({ role: "user", content: withTimeMarker(m.content, m.createdAt ? new Date(m.createdAt) : undefined) });
    } else if (m.role === "assistant") {
      // Never inline reasoning into the assistant content: the transcript
      // renders content verbatim, so inlined thinking text leaks into the
      // visible answer whenever the model doesn't stream it through the
      // reasoning channel (matches the main executor's wire policy).
      const hasThinking = !!(m.thinking && m.thinking.trim());
      // DeepSeek APIs require reasoning_content echoed back in its dedicated field.
      const assistantContent = m.content || null;
      const msg: OpenAIMessage = { role: "assistant", content: assistantContent };
      if (reasoningEcho && hasThinking) msg.reasoning_content = m.thinking;
      if (m.toolCalls && m.toolCalls.length > 0) {
        const valid = m.toolCalls.filter((tc) => tc.id && availableToolResults.has(tc.id));
        if (valid.length > 0) {
          msg.tool_calls = valid.map((tc) => {
            if (tc.id) emittedToolCallIds.add(tc.id);
            return {
              id: tc.id,
              type: "function" as const,
              function: {
                name: tc.name,
                arguments:
                  typeof tc.arguments === "string"
                    ? tc.arguments
                    : JSON.stringify(tc.arguments),
              },
            };
          });
        }
      }
      // Skip empty assistant messages without content or valid tool calls.
      if (!assistantContent || !assistantContent.trim()) {
        if (!msg.tool_calls || msg.tool_calls.length === 0) {
          if (!(reasoningEcho && hasThinking)) continue;
        }
      }
      out.push(msg);
    } else if (m.role === "tool") {
      // Skip orphan / out-of-order tool results (no matching emitted tool_use).
      if (!m.toolCallId || !emittedToolCallIds.has(m.toolCallId)) {
        continue;
      }
      out.push({
        role: "tool",
        content: withTimeMarker(m.content, m.createdAt ? new Date(m.createdAt) : undefined),
        tool_call_id: m.toolCallId ?? "",
      });
      const imgs = supportsVision ? imageByToolCallId?.get(m.toolCallId) : undefined;
      if (typeof imgs === "string") pendingScreenshots.push(imgs);
      else if (Array.isArray(imgs)) pendingScreenshots.push(...imgs);
    }
  }
  flushPendingScreenshots();

  // Ensure history does not end with a tool-less assistant message (required by Gemini).
  while (
    out.length > 0 &&
    out[out.length - 1].role === "assistant" &&
    (!out[out.length - 1].tool_calls || out[out.length - 1].tool_calls!.length === 0)
  ) {
    out.pop();
  }

  return out;
}

function toAnthropicHistory(
  msgs: SubagentSessionMessage[],
): Array<{
  role: string;
  content: string;
  toolCallId?: string;
  toolCalls?: Array<{ id: string; name: string; args: string }>;
}> {
  const availableToolResults = new Set(
    msgs.filter((m) => m.role === "tool" && m.toolCallId).map((m) => m.toolCallId as string),
  );
  return msgs
    .filter((m) => m.role !== "system")
    .map((m) => {
      const toolCalls = m.toolCalls
        ?.filter((tc) => tc.id && availableToolResults.has(tc.id))
        .map((tc) => ({
          id: tc.id,
          name: tc.name,
          args:
            typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments),
        }));
      return {
        role: m.role as string,
        content:
          m.role === "user" || m.role === "tool"
            ? withTimeMarker(m.content ?? "", m.createdAt ? new Date(m.createdAt) : undefined)
            : (m.content ?? ""),
        toolCallId: m.toolCallId,
        ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
      };
    });
}

function parseArgs(s: string): Record<string, unknown> {
  try {
    return JSON.parse(s || "{}");
  } catch {
    return {};
  }
}

function formatResult(r: unknown): string {
  if (typeof r === "string") return r;
  if (r == null) return "(empty result)";
  try {
    return JSON.stringify(r, null, 2);
  } catch {
    return String(r);
  }
}

/** Check if a stored tool output represents an error or denied execution. */
function isFailedToolResult(content: string): boolean {
  const trimmed = content.trim();
  if (trimmed.startsWith("Error:") || trimmed.startsWith("Tool error:")) return true;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { error?: unknown }).error === "string"
    ) {
      return true;
    }
  } catch {
    // Not JSON — a normal readable result string.
  }
  return false;
}

/** Summarize stored tool result into a compact readable evidence excerpt for parent reports. */
function summarizeToolEvidence(content: string, maxLen = 240): string {
  let text = content;
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.content === "string") {
        // read_file — surface the file content snippet.
        text = obj.content;
      } else if (Array.isArray(obj.entries)) {
        // list_directory — count files/dirs and list entry names.
        const entries = obj.entries as Array<{ name?: string; type?: string; path?: string }>;
        const files = typeof obj.files === "number" ? obj.files : entries.filter((e) => e.type !== "dir").length;
        const dirs = typeof obj.dirs === "number" ? obj.dirs : entries.filter((e) => e.type === "dir").length;
        const names = entries
          .slice(0, 12)
          .map((e) => (e.type === "dir" ? `${e.name}/` : e.name))
          .join(", ");
        text = `${files} file(s), ${dirs} dir(s) — ${names}${entries.length > 12 ? ` (+${entries.length - 12} more)` : ""}`;
      } else if (Array.isArray(obj.matches)) {
        // glob — list matched paths.
        text = (obj.matches as unknown[]).slice(0, 12).join(", ") + (obj.matches.length > 12 ? ` (+${obj.matches.length - 12} more)` : "");
      } else if (typeof obj.error === "string") {
        text = `Error: ${obj.error}`;
      }
    }
  } catch {
    // Not JSON — keep the raw string as-is.
  }
  const collapsed = text
    .replace(/\\r?\\n/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return "(no tool output)";
  if (collapsed.length <= maxLen) return collapsed;
  const cut = collapsed.slice(0, maxLen).trimEnd();
  const boundary = cut.lastIndexOf(" ");
  return `${boundary > 120 ? cut.slice(0, boundary) : cut}…`;
}

/** Build structured report from session messages, capturing summary, findings across all turns, and conclusion. */
export function buildReport(session: SubagentSession): { hasFinalAnswer: boolean; report: SubagentReport } {
  // Extract final assistant text: length continuations append each chunk as
  // its own assistant message separated by the synthetic continuation prompt,
  // so collect consecutive assistant segments (stopping at any tool result or
  // non-continuation user turn) and rejoin them chronologically.
  const CONTINUATION_PREFIX = "Your previous response was cut off because it exceeded the output limit.";
  const segments: string[] = [];
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const m = session.messages[i];
    if (m.role === "assistant") {
      const cleaned = cleanContent((m.content ?? "").trim());
      if (cleaned) segments.unshift(cleaned);
      continue;
    }
    if (m.role === "user" && (m.content ?? "").trim().startsWith(CONTINUATION_PREFIX)) continue;
    break;
  }
  const finalText = segments.join("\n");

  if (!finalText) {
    // No clean final answer — report that honestly instead of fabricating
    // structure from tool dumps or the reasoning channel.
    return { hasFinalAnswer: false, report: { summary: "", findings: [], conclusion: "" } };
  }

  // Extract findings only from successfully executed tool results across ALL assistant turns.
  const toolResults = new Map<string, string>();
  for (const m of session.messages) {
    if (m.role !== "tool") continue;
    if (!m.toolCallId) continue;
    if (isFailedToolResult(m.content ?? "")) continue;
    toolResults.set(m.toolCallId, m.content ?? "");
  }
  const toolCalls = session.messages
    .filter((m) => m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0)
    .flatMap((m) => m.toolCalls ?? [])
    .filter((tc) => toolResults.has(tc.id));

  const findings = toolCalls.map((tc) => {
    const args = parseArgs(tc.arguments);
    const fileFromArgs =
      typeof args.path === "string"
        ? args.path
        : typeof args.file === "string"
          ? args.file
          : typeof args.url === "string"
            ? args.url
            : typeof args.uri === "string"
              ? args.uri
              : typeof args.query === "string"
                ? args.query
                : typeof args.pattern === "string"
                  ? args.pattern
                  : undefined;
    return {
      file: fileFromArgs && tc.name !== "web_search" && tc.name !== "http_fetch"
        ? fileFromArgs
        : undefined,
      action: tc.name,
      evidence: summarizeToolEvidence(toolResults.get(tc.id) ?? ""),
    };
  });

  const firstLine = finalText.split(/\n+/).map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  // The whole delivered report is budgeted, not just the conclusion: known
  // window → 10% of it (70% conclusion / 25% findings / 5% summary); unknown
  // window → conclusion uncapped but findings/summary bounded as shares of
  // the final text, with parent governance as the final bound.
  const windowTokens = session.contextWindow ?? lookupContextWindow(session.model);
  const reportBudgetChars =
    typeof windowTokens === "number" && windowTokens > 0
      ? Math.floor(windowTokens * 4 * SUBAGENT_REPORT_WINDOW_SHARE)
      : undefined;
  const conclusionBudget =
    reportBudgetChars !== undefined ? Math.floor(reportBudgetChars * 0.7) : finalText.length;
  // Unknown window: findings/summary budget derives from the session size
  // itself (evidence comes from session tool results, so this only binds
  // when summarization would expand beyond its source).
  const sessionTotalChars = session.messages.reduce((s, m) => s + (m.content?.length ?? 0), 0);
  // Unknown window: findings stay uncapped (per-item evidence is already
  // bounded and the parent's prune/truncate governs the injected report);
  // the known-window branch caps findings at 25% of the report budget.
  const findingsBudget =
    reportBudgetChars !== undefined ? Math.floor(reportBudgetChars * 0.25) : Number.POSITIVE_INFINITY;
  const summaryCap = Math.max(
    1,
    Math.floor((reportBudgetChars ?? sessionTotalChars) * 0.05),
  );

  const boundedFindings: SubagentReport["findings"] = [];
  let findingsChars = 0;
  for (const f of findings) {
    const cost = (f.file?.length ?? 0) + f.action.length + f.evidence.length + 8;
    if (findingsChars + cost > findingsBudget && boundedFindings.length > 0) break;
    boundedFindings.push(f);
    findingsChars += cost;
  }
  if (boundedFindings.length < findings.length) {
    boundedFindings.push({
      action: "more",
      evidence: `+${findings.length - boundedFindings.length} more findings omitted for parent context`,
    });
  }

  let conclusion = finalText;
  if (finalText.length > conclusionBudget) {
    const marker = "\n\n…[report middle truncated for parent context]\n\n";
    const bodyCap = Math.max(1, conclusionBudget - marker.length);
    const headChars = Math.floor(bodyCap * 0.7);
    const tailChars = Math.max(0, bodyCap - headChars);
    conclusion =
      finalText.slice(0, headChars) + marker + (tailChars > 0 ? finalText.slice(-tailChars) : "");
  }
  return {
    hasFinalAnswer: !!finalText,
    report: {
      summary: firstLine.slice(0, summaryCap),
      findings: boundedFindings,
      conclusion,
    },
  };
}

/** Abort-aware sleep: resolves `true` after `ms`, or `false` immediately when `signal` aborts. */
function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let onAbort: (() => void) | undefined;
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, Math.max(0, ms));
    if (signal) {
      onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function attachProviderErrorMeta(err: Error, resp: Response, bodyText: string): Error {
  (err as Error & { status?: number }).status = resp.status;
  (err as Error & { responseBody?: string }).responseBody = bodyText.slice(0, 1000);
  if (isPermanentProviderFailure(bodyText)) {
    (err as Error & { permanent?: boolean }).permanent = true;
  }
  const retryHeader =
    resp.headers.get("retry-after") ||
    resp.headers.get("x-ratelimit-reset") ||
    resp.headers.get("ratelimit-reset") ||
    resp.headers.get("x-ratelimit-reset-requests") ||
    resp.headers.get("x-ratelimit-reset-tokens");
  const retryAfterMs = parseRetryHeader(retryHeader);
  if (retryAfterMs !== null) {
    (err as Error & { retryAfterMs?: number }).retryAfterMs = retryAfterMs;
    (err as Error & { retryAfter?: string | null }).retryAfter = retryHeader;
  }
  return err;
}

/** Shared SSE line-framed JSON iterator with idle timeout, final-line flush, and reader cancellation. */
async function* iterSseJsonEvents(
  resp: Response,
  signal?: AbortSignal,
  timeouts?: { prefillMs: number | null; generationIdleMs: number },
): AsyncGenerator<"[DONE]" | Record<string, any>> {
  if (!resp.body) throw new Error("Response body is null");
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawChunk = false;
  const parseLine = (line: string): "[DONE]" | Record<string, any> | undefined => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("data:")) return undefined;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") return "[DONE]";
    try {
      return JSON.parse(payload) as Record<string, any>;
    } catch {
      return undefined;
    }
  };
  try {
    while (true) {
      const readTimeoutMs = timeouts
        ? (sawChunk ? timeouts.generationIdleMs : (timeouts.prefillMs ?? SUBAGENT_READ_TIMEOUT_MS))
        : SUBAGENT_READ_TIMEOUT_MS;
      const { value, done } = await readChunkWithIdleTimeout(reader, readTimeoutMs, signal);
      if (done) break;
      sawChunk = true;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const parsed = parseLine(line);
        if (parsed !== undefined) yield parsed;
      }
    }
    const tail = buffer + decoder.decode();
    if (tail) {
      for (const line of tail.split("\n")) {
        const parsed = parseLine(line);
        if (parsed !== undefined) yield parsed;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * SSRF-gated fetch — delegates to the shared fetchWithSsrf utility.
 * Validates the URL at every redirect hop, strips auth headers on cross-origin
 * redirects, and correctly converts POST→GET on 301/302/303 per RFC 7231.
 */
function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  return fetchWithSsrf(url, init);
}

/** Read next stream chunk while enforcing both an idle read timeout and worker abort signal. */
export async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs = SUBAGENT_READ_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal?.aborted) {
    await reader.cancel().catch(() => {});
    throw new Error("Subagent stream aborted.");
  }
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(
        new Error(
          `Stream idle timeout: no chunk received for ${Math.round(timeoutMs / 1000)}s.`,
        ),
      );
      void reader.cancel().catch(() => {});
    }, timeoutMs);
  });
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => {
          reject(new Error("Subagent stream aborted."));
          void reader.cancel().catch(() => {});
        };
        signal.addEventListener("abort", onAbort, { once: true });
      })
    : null;
  try {
    return await Promise.race(
      abortPromise
        ? [reader.read(), timeoutPromise, abortPromise]
        : [reader.read(), timeoutPromise],
    );
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function* streamOpenAICompatible(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: OpenAIMessage[],
  tools: Array<{
    type: "function";
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }>,
  maxTokens?: number,
  providerId?: string,
  thinkingLevel?: string,
  sessionId?: string,
  signal?: AbortSignal,
  turnKind?: "initial" | "tool_followup",
): AsyncGenerator<StreamChunk> {
  const useResponses = isResponsesRequired(providerId, baseUrl, model);
  const { completionsUrl, responsesUrl } = resolveProviderUrls(baseUrl);
  let url = useResponses ? responsesUrl : completionsUrl;
  const resolvedMaxTokens = maxTokens ?? undefined;
  const plan = resolveReasoningPlan({
    providerId: providerId ?? "",
    userLevel: thinkingLevel,
    maxTokens,
    hostRejectsReasoning: hostRejectsReasoning(baseUrl),
    modelRejectsReasoning: modelRejectsReasoning(baseUrl, model),
    turnKind,
  });
  const reasoningParams = plan?.kind === "params" ? plan.params : undefined;

  let body: Record<string, unknown>;
  if (useResponses) {
    body = buildResponsesRequestBody({
      model,
      messages,
      tools,
      maxTokens: resolvedMaxTokens,
      stream: true,
      providerId,
      reasoningParams,
    });
  } else {
    body = { model, messages, stream: true };
    configureRequestBody({
      providerId,
      model,
      body,
      reasoningParams,
      maxTokens: resolvedMaxTokens,
      tools,
    });
  }

  const hasVision = messages.some(
    (m) => Array.isArray(m.content) && m.content.some((part) => part.type === "image_url"),
  );
  const headers = buildProviderHeaders({
    providerId,
    baseUrl,
    apiKey,
    sessionId,
    acceptStream: true,
    initiator: "agent",
    hasVision,
  });
  const freshHeaders = () => refreshRequestId({ ...headers });

  let resp = await fetchWithTimeout(url, {
    method: "POST",
    headers: freshHeaders(),
    cache: "no-store",
    body: JSON.stringify(body),
    signal,
  });

  // OpenCode Zen hybrid failover (both directions) — see executor.ts.
  // Post-failover `body`/`url` reassigned so retries below use active protocol.
  if (await probeShouldFailoverProtocol(resp, providerId, baseUrl)) {
    await resp.body?.cancel().catch(() => {});
    if (!useResponses) {
      markResponsesRequired(baseUrl, model);
      const fallbackBody = buildResponsesRequestBody({
        model,
        messages,
        tools,
        maxTokens: resolvedMaxTokens,
        stream: true,
        providerId,
        reasoningParams,
      });
      resp = await fetchWithTimeout(responsesUrl, {
        method: "POST",
        headers: freshHeaders(),
        cache: "no-store",
        body: JSON.stringify(fallbackBody),
        signal,
      });
      body = fallbackBody;
      url = responsesUrl;
    } else {
      clearResponsesRequired(baseUrl, model);
      const chatBody: Record<string, unknown> = { model, messages, stream: true };
      configureRequestBody({ providerId, model, body: chatBody, reasoningParams, maxTokens: resolvedMaxTokens, tools });
      resp = await fetchWithTimeout(completionsUrl, {
        method: "POST",
        headers: freshHeaders(),
        cache: "no-store",
        body: JSON.stringify(chatBody),
        signal,
      });
      body = chatBody;
      url = completionsUrl;
    }
  }

  if ((resp.status === 400 || resp.status === 405 || resp.status === 422) && (body.reasoning_effort || body.reasoning || body.thinkingConfig)) {
    await resp.body?.cancel().catch(() => {});
    sanitizeRejectedReasoningParams(body);
    resp = await fetchWithTimeout(url, {
      method: "POST",
      headers: freshHeaders(),
      body: JSON.stringify(body),
      signal,
    });
  }

  if (!resp.ok && (resp.status === 400 || resp.status === 405 || resp.status === 422) && body.tools) {
    await resp.body?.cancel().catch(() => {});
    delete body.tools;
    delete body.tool_choice;
    resp = await fetchWithTimeout(url, {
      method: "POST",
      headers: freshHeaders(),
      body: JSON.stringify(body),
      signal,
    });
  }

  // OpenRouter / Groq limit recovery: parse error limits, cap max_tokens, and retry once.
  if (!resp.ok || !resp.body) {
    let text = await resp.text().catch(() => "");
    const isOpenRouter = url.includes("openrouter.ai") || providerId === "openrouter";
    const isGroq = plan?.scheme === "groq_effort" || providerId === "groq" || url.includes("api.groq.com");
    let capped: number | null = null;
    const currentMax = getBodyMaxTokens(body) ?? FALLBACK_OUTPUT_TOKEN_CAP;

    if (isOpenRouter || isGroq) {
      if (isOpenRouter && (resp.status === 402 || resp.status === 400)) {
        const limitMatch = text.match(/can only afford (\d+)/i);
        const promptLimitMatch = text.match(/Prompt tokens limit exceeded:\s*(\d+)\s*>\s*(\d+)/i);
        const contextLimitMatch = text.match(/maximum context length is (\d+).*?requested about (\d+).*?(\d+)\s+of\s+text\s+input(?:,\s*(\d+)\s+of\s+tool\s+input)?,\s*(\d+)\s+in\s+the\s+output/i);
        if (limitMatch) {
          capped = Math.min(currentMax, parseInt(limitMatch[1], 10));
        } else if (promptLimitMatch) {
          const allowedOutput = Math.max(1, parseInt(promptLimitMatch[2], 10) - parseInt(promptLimitMatch[1], 10));
          capped = Math.min(currentMax, allowedOutput);
        } else if (contextLimitMatch) {
          const textInput = parseInt(contextLimitMatch[3], 10);
          const toolInput = contextLimitMatch[4] ? parseInt(contextLimitMatch[4], 10) : 0;
          const allowedOutput = Math.max(1, parseInt(contextLimitMatch[1], 10) - textInput - toolInput);
          capped = Math.min(currentMax, allowedOutput);
        }
      } else if (isGroq && (resp.status === 400 || resp.status === 413)) {
        const tpm = recoverGroqTpmRateLimit(body as Record<string, unknown>, text, resp.status, "[subagent]");
        if (tpm.isTpmError) {
          capped = tpm.capped;
        }
        const groqLimitMatch = text.match(/maximum context length is (\d+) tokens.*?requested (\d+) tokens \((\d+) in the messages, (\d+) in the completion_length\)/i);
        if (groqLimitMatch) {
          const allowedOutput = Math.max(1, parseInt(groqLimitMatch[1], 10) - parseInt(groqLimitMatch[3], 10));
          capped = Math.min(currentMax, allowedOutput);
        }
      }
    }

    const standardContextMatch = text.match(/maximum context length is (\d+).*?requested (\d+) output tokens.*?prompt contains (?:at least )?(\d+)\s+(?:input tokens|characters)/i);
    if (standardContextMatch && (resp.status === 400 || resp.status === 422)) {
      const limit = parseInt(standardContextMatch[1], 10);
      const promptTokens = parseInt(standardContextMatch[3], 10);
      const allowedOutput = Math.max(1, limit - promptTokens);
      capped = Math.min(currentMax, allowedOutput);
      console.warn(
        `[subagent] Provider 400: prompt + output exceeds context window (${limit}), capping max_tokens to ${capped}`,
      );
      setBodyMaxTokens(body, capped);
      resp = await fetchWithTimeout(url, {
        method: "POST",
        headers: freshHeaders(),
        body: JSON.stringify(body),
        signal,
      });
      if (!resp.ok) text = await resp.text().catch(() => "");
    } else if (capped !== null && capped > 0) {
      console.warn(
        `[subagent] ${isOpenRouter ? "OpenRouter" : "Groq"} ${resp.status}: capping max_tokens to ${capped}`,
      );
      setBodyMaxTokens(body, capped);
      resp = await fetchWithTimeout(url, {
        method: "POST",
        headers: freshHeaders(),
        body: JSON.stringify(body),
        signal,
      });
      if (!resp.ok) text = await resp.text().catch(() => "");
    }
    if (!resp.ok || !resp.body) {
      const detail = describeProviderError(resp.status, text, providerId);
      const reason = detail.message || stripHtml(text.slice(0, 500)) || resp.statusText;
      throw attachProviderErrorMeta(new Error(`Provider returned ${resp.status}: ${reason}`), resp, text);
    }
  }

  return yield* streamOpenAICompatibleFromResponse(resp, signal, providerId);
}

function toPartialTools(
  acc: Map<number, { id: string; name: string; args: string }>,
): SubagentPartialToolCall[] {
  return Array.from(acc.entries())
    .sort(([a], [b]) => a - b)
    .map(([idx, v]) => ({
      id: v.id || `tc-${idx}`,
      name: v.name || "tool",
      status: "streaming" as const,
    }));
}

async function* streamOpenAICompatibleFromResponse(
  resp: Response,
  signal?: AbortSignal,
  providerId?: string,
): AsyncGenerator<StreamChunk> {
  // Parse non-streaming JSON responses if returned despite stream: true.
  const ct = (resp.headers.get("content-type") ?? "").toLowerCase();
  if (ct && !ct.includes("text/event-stream")) {
    const fullBody = await resp.text();
    const parsed = parseNonStreamingResponse(fullBody);
    if (parsed) {
      if (parsed.thinking) yield { type: "thinking", text: parsed.thinking };
      if (parsed.content) yield { type: "content", text: parsed.content };
      if (parsed.toolCalls?.length) yield { type: "tool_calls", calls: parsed.toolCalls };
    }
    const usage = extractUsageFromBody(fullBody);
    if (usage) yield { type: "usage", usage };
    return;
  }

  if (!resp.body) throw new Error("Response body is null");
  const acc = new Map<number, { id: string; name: string; args: string }>();
  let sawToolCalls = false;
  // Upstream finish_reason from the final SSE frame — surfaced so callers can
  // detect budget exhaustion (`length`) vs. a normal stop.
  let finishReason: string | undefined;
  // Measured usage reported by the provider (last usage object seen wins).
  let subagentUsage: MeasuredUsage | undefined;
  // Shared dedup with executor.ts: trailing `*.done` frames must not re-emit
  // text already streamed via `*.delta`.
  const responsesOutputDedup = createResponsesTextDedup();
  const responsesReasoningDedup = createResponsesTextDedup();
  // Diverged `*.done` frames are dropped (not duplicated); surface the count
  // once per stream so the loss is observable instead of invisible.
  const reportResponsesDedupDrops = () => {
    const dropped = responsesOutputDedup.getDroppedBytes() + responsesReasoningDedup.getDroppedBytes();
    if (dropped > 0) console.warn(`[subagent] Dropped ${dropped} diverged Responses bytes to avoid duplicate prose`);
  };

  let lastToolProgressKey = "";
  const maybePartialTools = (): SubagentPartialToolCall[] | null => {
    const summary = toPartialTools(acc);
    const key = summary.map((s) => `${s.id}:${s.name}`).join("|");
    if (!key || key === lastToolProgressKey) return null;
    lastToolProgressKey = key;
    return summary;
  };

  const streamTimeouts = resolveProviderStreamTimeouts(providerId);
  for await (const json of iterSseJsonEvents(resp, signal, streamTimeouts)) {
    if (json === "[DONE]") {
      if (finishReason) yield { type: "finish", reason: finishReason };
      if (subagentUsage) yield { type: "usage", usage: subagentUsage };
      reportResponsesDedupDrops();
      if (sawToolCalls && acc.size > 0) yield { type: "tool_calls", calls: flushAcc(acc) };
      return;
    }
    if (json?.error) {
      // Surface upstream SSE error frames if returned with HTTP 200.
      const err = new Error(`Provider error: ${extractUpstreamError(json.error)}`) as Error & {
        status?: number;
        statuslessUpstream?: boolean;
      };
      if (typeof json.error?.status === "number") err.status = json.error.status;
      if (err.status === undefined) err.statuslessUpstream = true;
      throw err;
    }
    // Responses API event handling (e.g. OpenCode Zen Muse Spark /responses)
    if (typeof json.type === "string" && json.type.startsWith("response.")) {
      if (json.type === "response.failed") {
        throw new Error(`Provider error: ${extractUpstreamError(json.error ?? json.response?.error)}`);
      }
      if (
        json.type === "response.completed" ||
        json.type === "response.done" ||
        json.type === "response.incomplete"
      ) {
        finishReason =
          (json.response?.status === "incomplete" ||
            json.type === "response.incomplete") &&
          json.response?.incomplete_details?.reason === "max_output_tokens"
            ? "length"
            : "stop";
        if (json.response?.usage) {
          const usage = extractOpenAIUsage(json.response.usage);
          if (usage) subagentUsage = usage;
        }
        continue;
      }
      if (json.type === "response.output_item.added" && json.item?.type === "function_call") {
        sawToolCalls = true;
        const key = typeof json.output_index === "number" ? json.output_index : acc.size;
        acc.set(key, {
          id: json.item.call_id ?? json.item.id ?? "",
          name: json.item.name ?? "",
          args: json.item.arguments ?? "",
        });
        const pt = maybePartialTools();
        if (pt) yield { type: "tool_call_progress", partialTools: pt };
        continue;
      }
      if (json.type === "response.function_call_arguments.delta") {
        sawToolCalls = true;
        let target: { id: string; name: string; args: string } | undefined;
        if (typeof json.output_index === "number") target = acc.get(json.output_index);
        if (!target && json.item_id) {
          for (const item of acc.values()) {
            if (item.id === json.item_id) { target = item; break; }
          }
        }
        if (!target) {
          const key = typeof json.output_index === "number" ? json.output_index : acc.size;
          target = { id: json.item_id ?? "", name: "", args: "" };
          acc.set(key, target);
        }
        if (json.delta) target.args += json.delta;
        continue;
      }
      if (json.type === "response.function_call_arguments.done") {
        sawToolCalls = true;
        let target: { id: string; name: string; args: string } | undefined;
        if (typeof json.output_index === "number") target = acc.get(json.output_index);
        if (!target && json.item_id) {
          for (const item of acc.values()) {
            if (item.id === json.item_id) { target = item; break; }
          }
        }
        if (target) {
          if (json.arguments) target.args = json.arguments;
          if (json.name) target.name = json.name;
        }
        continue;
      }
      if (json.type === "response.reasoning_text.delta" && typeof json.delta === "string") {
        responsesReasoningDedup.onDelta(`${json.output_index ?? ""}:${json.item_id ?? ""}`, json.delta);
        yield { type: "thinking", text: json.delta };
        continue;
      }
      if (json.type === "response.output_text.delta" && typeof json.delta === "string") {
        responsesOutputDedup.onDelta(
          `${json.output_index ?? ""}:${json.item_id ?? json.content_index ?? ""}`,
          json.delta,
        );
        yield { type: "content", text: json.delta };
        continue;
      }
      // Collapsed-stream gateways may emit only `*.done` frames with the full
      // text (no preceding `.delta`). Shared dedup yields only the unstreamed
      // remainder so prose is never duplicated (parity with executor.ts).
      if (json.type === "response.output_text.done") {
        const text =
          (typeof json.text === "string" && json.text) ||
          (typeof json.delta === "string" && json.delta) ||
          (typeof json.output_text === "string" && json.output_text) ||
          "";
        const remainder = responsesOutputDedup.onDone(
          `${json.output_index ?? ""}:${json.item_id ?? json.content_index ?? ""}`,
          text,
        );
        if (remainder) yield { type: "content", text: remainder };
        continue;
      }
      if (json.type === "response.reasoning_text.done") {
        const text =
          (typeof json.text === "string" && json.text) ||
          (typeof json.delta === "string" && json.delta) ||
          "";
        const remainder = responsesReasoningDedup.onDone(
          `${json.output_index ?? ""}:${json.item_id ?? ""}`,
          text,
        );
        if (remainder) yield { type: "thinking", text: remainder };
        continue;
      }
      if (json.type === "response.output_item.done" && json.item?.type === "function_call" && json.item?.name) {
        sawToolCalls = true;
        const key = typeof json.output_index === "number" ? json.output_index : acc.size;
        const existing = acc.get(key);
        const args =
          typeof json.item.arguments === "string"
            ? json.item.arguments
            : typeof json.arguments === "string"
              ? json.arguments
              : JSON.stringify(json.item.arguments ?? json.arguments ?? {});
        if (!existing) {
          acc.set(key, {
            id: json.item.call_id ?? json.item.id ?? json.item_id ?? "",
            name: json.item.name ?? json.name ?? "",
            args,
          });
        } else {
          if (!existing.name && json.item.name) existing.name = json.item.name;
          if ((!existing.args || existing.args.length === 0) && args) existing.args = args;
          if (!existing.id && (json.item.call_id ?? json.item.id)) existing.id = json.item.call_id ?? json.item.id ?? existing.id;
        }
        continue;
      }
      continue;
    }
    const finishReasonFrame = json?.choices?.[0]?.finish_reason;
    if (typeof finishReasonFrame === "string") finishReason = finishReasonFrame;
    if (json?.usage) {
      const usage = extractOpenAIUsage(json.usage);
      if (usage) subagentUsage = usage;
    }
    const delta = json?.choices?.[0]?.delta;
    if (!delta) continue;
    try {
      if (delta.tool_calls && delta.tool_calls.length > 0) {
        sawToolCalls = true;
        for (const tc of delta.tool_calls) {
          const existing = acc.get(tc.index) ?? { id: "", name: "", args: "" };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.name += tc.function.name;
          if (tc.function?.arguments) existing.args += tc.function.arguments;
          acc.set(tc.index, existing);
        }
        const pt = maybePartialTools();
        if (pt) yield { type: "tool_call_progress", partialTools: pt };
        continue;
      }
      const { reasoningDelta, contentDelta } = parseSseReasoningChunk(delta);
      if (reasoningDelta) yield { type: "thinking", text: reasoningDelta };
      if (contentDelta) yield { type: "content", text: contentDelta };
    } catch {
      /* ignore */
    }
  }
  if (finishReason) yield { type: "finish", reason: finishReason };
  if (subagentUsage) yield { type: "usage", usage: subagentUsage };
  reportResponsesDedupDrops();
  if (sawToolCalls && acc.size > 0) yield { type: "tool_calls", calls: flushAcc(acc) };
}

function flushAcc(acc: Map<number, { id: string; name: string; args: string }>): Array<{
  id: string;
  name: string;
  arguments: string;
}> {
  return Array.from(acc.entries())
    .sort(([a], [b]) => a - b)
    .map(([, v]) => ({ id: v.id, name: v.name, arguments: v.args }));
}

async function* streamAnthropic(
  baseUrl: string,
  apiKey: string,
  model: string,
  systemPrompt: string,
  history: Array<{
    role: string;
    content: string;
    toolCallId?: string;
    toolCalls?: Array<{ id: string; name: string; args: string }>;
  }>,
  tools: Array<{
    type: "function";
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }>,
  maxTokens?: number,
  thinkingLevel?: string,
  signal?: AbortSignal,
  imageByToolCallId?: Map<string, string | string[]>,
  supportsVision = false,
  turnKind?: "initial" | "tool_followup",
): AsyncGenerator<StreamChunk> {
  // Track emitted tool_use IDs to ensure tool results follow valid tool_use blocks,
  // and merge consecutive user messages (multiple tool_result blocks or follow-up user prompts).
  const emittedToolUseIds = new Set<string>();
  const messagesOut: Array<Record<string, unknown>> = [];
  const pushUserBlocks = (blocks: Array<Record<string, unknown>>) => {
    const prev = messagesOut[messagesOut.length - 1];
    if (prev && prev.role === "user") {
      if (Array.isArray(prev.content)) {
        (prev.content as Array<Record<string, unknown>>).push(...blocks);
      } else {
        prev.content = [{ type: "text", text: String(prev.content ?? "") }, ...blocks];
      }
    } else {
      messagesOut.push({ role: "user", content: blocks });
    }
  };
  for (const m of history) {
    if (m.role === "tool") {
      if (!m.toolCallId || !emittedToolUseIds.has(m.toolCallId)) {
        continue; // Skip orphan / out-of-order tool results
      }
      const rawImgs = supportsVision ? imageByToolCallId?.get(m.toolCallId) : undefined;
      const imgUrls = typeof rawImgs === "string" ? [rawImgs] : Array.isArray(rawImgs) ? rawImgs : [];
      const parsedImgs = imgUrls.map((u) => parseImageDataUrl(u)).filter((x): x is { mediaType: string; base64: string } => x !== null);
      const toolResultContent: unknown = parsedImgs.length > 0
        ? [
            { type: "text", text: m.content },
            ...parsedImgs.map((parsedImg) => ({
              type: "image",
              source: {
                type: "base64",
                media_type: parsedImg.mediaType,
                data: parsedImg.base64,
              },
            })),
          ]
        : m.content;
      pushUserBlocks([
        { type: "tool_result", tool_use_id: m.toolCallId, content: toolResultContent },
      ]);
    } else if (m.role === "assistant" && m.toolCalls?.length) {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls) {
        if (tc.id) emittedToolUseIds.add(tc.id);
        blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: parseArgs(tc.args) });
      }
      messagesOut.push({ role: "assistant", content: blocks });
    } else if (m.role === "user") {
      const prev = messagesOut[messagesOut.length - 1];
      if (prev && prev.role === "user") {
        if (typeof prev.content === "string") {
          prev.content = `${prev.content}\n\n${m.content}`;
        } else if (Array.isArray(prev.content)) {
          (prev.content as Array<Record<string, unknown>>).push({ type: "text", text: m.content });
        }
      } else {
        messagesOut.push({ role: "user", content: m.content });
      }
    } else if (m.role !== "system") {
      messagesOut.push({ role: m.role, content: m.content });
    }
  }
  // Prefix caching: cache the whole history prefix for the next iteration.
  const lastOut = messagesOut[messagesOut.length - 1] as { content?: unknown } | undefined;
  if (lastOut) {
    if (Array.isArray(lastOut.content) && lastOut.content.length > 0) {
      const lastBlock = lastOut.content[lastOut.content.length - 1] as Record<string, unknown>;
      if (
        lastBlock &&
        typeof lastBlock === "object" &&
        (lastBlock.type === "text" || lastBlock.type === "image" || lastBlock.type === "tool_result") &&
        !lastBlock.cache_control
      ) {
        lastBlock.cache_control = { type: "ephemeral" };
      }
    } else if (typeof lastOut.content === "string" && lastOut.content) {
      lastOut.content = [{ type: "text", text: lastOut.content, cache_control: { type: "ephemeral" } }];
    }
  }
  const url = `${baseUrl}/messages`;
  const body: Record<string, unknown> = {
    model,
    system: systemPrompt,
    messages: messagesOut,
    stream: true,
    max_tokens: maxTokens ?? ANTHROPIC_SDK_DEFAULT_MAX_TOKENS,
  };
  const plan: ReasoningPlan = resolveReasoningPlan({
    providerId: "anthropic",
    userLevel: thinkingLevel,
    maxTokens,
    anthropicMode: "adaptive",
    modelRejectsReasoning: modelRejectsReasoning(baseUrl, model),
    turnKind,
  });
  if (plan.kind === "params") Object.assign(body, plan.params);
  if (tools.length > 0) {
    body.tools = tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
    }));
  }

  const resp = await fetchWithTimeout(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!resp.ok || !resp.body) {
    const text = await resp.text().catch(() => "");
    throw attachProviderErrorMeta(
      new Error(`Anthropic returned ${resp.status}: ${stripHtml(text.slice(0, 500)) || resp.statusText}`),
      resp,
      text,
    );
  }

  const pending = new Map<number, { id: string; name: string; json: string }>();
  const completed: Array<{ id: string; name: string; arguments: string }> = [];
  // Measured usage: input + cache counts arrive on `message_start`, the
  // cumulative output count on `message_delta` (per the Anthropic streaming
  // spec). Merged and yielded once at stream end (parity with executor.ts).
  let anthropicUsage: MeasuredUsage | undefined;
  let stopReason: string | undefined;

  const streamTimeouts = resolveProviderStreamTimeouts("anthropic");
  for await (const json of iterSseJsonEvents(resp, signal, streamTimeouts)) {
    if (json === "[DONE]") break;
    if (json.type === "error") {
      const err = new Error(`Anthropic error: ${extractUpstreamError(json.error ?? json)}`) as Error & {
        status?: number;
        statuslessUpstream?: boolean;
      };
      if (typeof json.error?.status === "number") err.status = json.error.status;
      else if (json.error?.type === "overloaded_error") err.status = 529;
      else if (json.error?.type === "rate_limit_error") err.status = 429;
      else err.statuslessUpstream = true;
      throw err;
    }
    if (json.type === "message_start" && json.message?.usage) {
      const usage = extractAnthropicUsage(json.message.usage);
      if (usage) anthropicUsage = { ...anthropicUsage, ...usage };
    } else if (json.type === "message_delta") {
      if (json.delta?.stop_reason === "max_tokens") {
        stopReason = "length";
      } else if (typeof json.delta?.stop_reason === "string") {
        stopReason = json.delta.stop_reason;
      }
      if (json.usage) {
        const usage = extractAnthropicUsage(json.usage);
        if (usage?.completionTokens !== undefined) {
          anthropicUsage = { ...anthropicUsage, completionTokens: usage.completionTokens };
        }
      }
    } else if (json.type === "content_block_start" && json.content_block?.type === "tool_use") {
      pending.set(json.index, {
        id: json.content_block.id,
        name: json.content_block.name,
        json: "",
      });
      const partialTools: SubagentPartialToolCall[] = [
        ...completed.map((c) => ({ id: c.id, name: c.name, status: "streaming" as const })),
        ...Array.from(pending.values()).map((p) => ({
          id: p.id,
          name: p.name,
          status: "streaming" as const,
        })),
      ];
      yield { type: "tool_call_progress", partialTools };
    } else if (json.type === "content_block_delta") {
      if (json.delta?.type === "text_delta") {
        yield { type: "content", text: json.delta.text as string };
      } else if (json.delta?.type === "input_json_delta") {
        const pt = pending.get(json.index);
        if (pt) pt.json += json.delta.partial_json;
      } else if (json.delta?.type === "thinking_delta") {
        yield { type: "thinking", text: json.delta.thinking as string };
      }
    } else if (json.type === "content_block_stop") {
      const pt = pending.get(json.index);
      if (pt) {
        completed.push({ id: pt.id, name: pt.name, arguments: pt.json || "{}" });
        pending.delete(json.index);
      }
    }
  }
  if (stopReason) yield { type: "finish", reason: stopReason };
  if (completed.length > 0) yield { type: "tool_calls", calls: completed };
  if (anthropicUsage) yield { type: "usage", usage: anthropicUsage };
}

/** Block until each id reaches a terminal status (completed/failed/cancelled),
 *  or until `timeoutMs` elapses. Uses pub/sub so it wakes immediately
 *  when the subagent worker updates the session status. */
export async function awaitSubagents(
  userId: string,
  ids: string[],
  timeoutMs = 1_800_000, // 30 minutes default — subagents run autonomously with AbortSignal
  signal?: AbortSignal,
): Promise<
  Array<{
    id: string;
    name: string;
    status: "completed" | "failed";
    report: SubagentReport | null;
    error: string | null;
  }>
> {
  const deadline = Date.now() + timeoutMs;
  const out: Array<{
    id: string;
    name: string;
    status: "completed" | "failed";
    report: SubagentReport | null;
    error: string | null;
  }> = [];

  // Track which ids we're still waiting on
  const pending = new Map<string, SubagentSession>();
  for (const id of ids) {
    const session = internalGet(id);
    if (!session || session.userId !== userId) {
      out.push({ id, name: id, status: "failed", report: null, error: "Subagent not found" });
      continue;
    }
    if (session.status === "completed") {
      out.push({ id, name: session.name, status: "completed", report: session.report ?? null, error: null });
      continue;
    }
    if (session.status === "failed" || session.status === "cancelled") {
      out.push({ id, name: session.name, status: "failed", report: null, error: session.error ?? "Unknown failure" });
      continue;
    }
    if (signal?.aborted) {
      out.push({ id, name: session.name, status: "failed", report: null, error: "Timeout or aborted" });
      continue;
    }
    pending.set(id, session);
  }

  if (pending.size === 0) return out;

  // Create resolvable promises for remaining pending subagents
  const resolvers = new Map<string, (value: { status: "completed" | "failed"; report: SubagentReport | null; error: string | null }) => void>();
  const waiters = new Map<string, Promise<{ status: "completed" | "failed"; report: SubagentReport | null; error: string | null }>>();

  for (const id of pending.keys()) {
    waiters.set(id, new Promise((resolve) => {
      resolvers.set(id, resolve);
    }));
  }

  // Group pending ids by conversationId for efficient subscription
  const convIds = new Set<string>();
  for (const [, session] of pending) {
    convIds.add(session.parentConversationId);
  }

  // Subscribe to updates for each conversation
  const unsubscribes: (() => void)[] = [];
  for (const convId of convIds) {
    unsubscribes.push(subscribeSubagentUpdates(userId, convId, (updatedId: string) => {
      const resolver = resolvers.get(updatedId);
      if (!resolver) return; // not one we're waiting on

      const session = internalGet(updatedId);
      if (!session) {
        if (pending.has(updatedId)) {
          pending.delete(updatedId);
          resolver({ status: "failed", report: null, error: "Subagent evicted or session missing" });
        }
        return;
      }

      const pendingEntry = pending.get(updatedId);
      if (!pendingEntry) return; // already resolved or not tracked

      if (session.status === "completed") {
        pending.delete(updatedId);
        resolver({ status: "completed", report: session.report ?? null, error: null });
      } else if (session.status === "failed" || session.status === "cancelled") {
        pending.delete(updatedId);
        resolver({ status: "failed", report: null, error: session.error ?? "Unknown failure" });
      }
    }));
  }

  // Also set a timeout/abort guard
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    const remaining = Math.max(0, deadline - Date.now());
    timer = setTimeout(() => reject(new Error("awaitSubagents timeout")), remaining);
    if (signal) {
      onAbort = () => {
        if (timer) clearTimeout(timer);
        reject(new Error("awaitSubagents aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });

  try {
    // Wait for all pending to complete OR timeout/abort
    await Promise.race([
      Promise.all(Array.from(resolvers.keys()).map((id) => waiters.get(id)!)),
      timeoutPromise,
    ]);
  } catch {
    // Timeout or abort — record outcomes for all pending sessions first, then
    // cancel the workers so they don't keep spending tokens / executing tools
    // after the caller gave up (orphaned loops). Recording first matters: the
    // cancellation triggers the session-update subscription, which removes
    // entries from `pending` before this loop would otherwise see them.
    // Re-check the live status: a worker may have settled after the race was
    // lost but before its update event was dispatched.
    for (const [id, session] of pending) {
      const latest = internalGet(id);
      if (latest?.status === "completed") {
        out.push({ id, name: latest.name ?? session.name, status: "completed", report: latest.report ?? null, error: null });
      } else if (latest?.status === "failed" || latest?.status === "cancelled") {
        out.push({ id, name: latest.name ?? session.name, status: "failed", report: null, error: latest.error ?? "Unknown failure" });
      } else {
        out.push({ id, name: latest?.name ?? session.name, status: "failed", report: null, error: "Timeout or aborted" });
      }
    }
    for (const id of pending.keys()) {
      const latest = internalGet(id);
      if (latest && isTerminalSubagentStatus(latest.status)) continue;
      try {
        cancelSubagent(userId, id);
      } catch {
        /* best-effort cancellation */
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    for (const unsub of unsubscribes) unsub();
  }

  // Collect results from resolved waiters
  for (const id of ids) {
    // Already added as failure?
    if (out.some(o => o.id === id)) continue;

    try {
      const result = await waiters.get(id)!;
      const session = internalGet(id);
      out.push({ id, name: session?.name ?? id, ...result });
    } catch {
      out.push({ id, name: internalGet(id)?.name ?? id, status: "failed", report: null, error: "Waiter rejected" });
    }
  }

  return out;
}
