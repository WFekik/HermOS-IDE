/**
 * The agent orchestration loop (executeChat). Cohesive subsystems —
 * attachments, tool-call parsing, stream plumbing, model capability
 * resolution, and mention expansion — live in ./executor/* and are
 * re-exported so existing imports from "@/lib/ai/executor" keep working.
 */


import {
  ResolvedAttachment,
  resolveAttachments,
  getAttachmentBufferAsync,
  getAttachmentBuffer,
  MAX_ATTACHMENT_PREVIEW_CHARS,
  ResolvedImageData,
  resolveHistoryImages,
  formatAttachmentPreview,
  extractAttachmentPreview,
  extractAttachmentPreviewAsync,
  formatBytes,
  collapseDuplicateLines,
} from "./executor/attachments";
import {
  TOOL_CALL_FENCE_RE,
  TOOL_CALL_JSON_RE,
  ANY_FENCE_RE,
  LEADING_TOOL_COMMENT_RE,
  XML_TOOL_CALL_RE,
  XML_TAG_TOOL_RE,
  D,
  DSML_TOOL_CALL_RE,
  DSML_INVOKE_RE,
  DSML_PARAM_RE,
  DSML_INVOKE_UNCLOSED_RE,
  XML_TOOL_CALL_UNCLOSED_RE,
  THINK_TAGS_RE,
  THINK_UNCLOSED_RE,
  THINK_STANDALONE_CLOSE_RE,
  THINK_MALFORMED_OPEN_RE,
  MODEL_SELF_INSTRUCTIONS_RE,
  TOOL_RESULT_ECHO_RE,
  TOOL_RESULT_XML_ECHO_RE,
  TOOL_RESULT_XML_UNCLOSED_ECHO_RE,
  TOOL_RESULT_FENCE_ECHO_RE,
  TOOL_RESULT_FENCE_UNCLOSED_ECHO_RE,
  TOOL_RESULT_PREFIX_ECHO_RE,
  stripToolResultEchoesSafe,
  stripToolResultEchoesFinal,
  KNOWN_TOOL_NAMES,
  ParsedToolCall,
  tryJson,
  parseKeyValueArgs,
  parseToolCalls,
  stripToolCallBlocks,
  escapeRegex,
  detectToolAttempt,
  TOOL_NUDGE_MESSAGE,
} from "./executor/tool-parsing";
import {
  NativeToolCall,
  StreamChunk,
  OpenAIContentBlock,
  OpenAIMessage,
  AnthropicContentBlock,
  AnthropicMessage,
  buildOpenAITools,
  buildAnthropicTools,
  STREAM_BUFFER_HOLD_LIMIT,
  STREAM_HOLD_PREFIXES,
  trailingPartialStarterLen,
  ActiveToolHold,
  BufferedToolCallStream,
  THINK_OPEN_NAMES,
  ThinkTagStreamSplitter,
  StreamingDeltaSanitizer,
} from "./executor/streaming";
import {
  getModelReasoningState,
  ResolvedModelContextInfo,
  resolveModelContextInfo,
  getModelContextWindow,
  learnContextWindow,
  parseProviderContextLimit,
} from "./executor/model-context";
import {
  capMentionContext,
  buildMentionContext,
  loadWorkspaceRules,
} from "./executor/mentions";

export * from "./executor/attachments";
export * from "./executor/tool-parsing";
export * from "./executor/streaming";
export * from "./executor/model-context";
export * from "./executor/mentions";

import { db } from "@/lib/db";
import { readFileSync, existsSync, promises as fsPromises } from "fs";
import * as path from "path";
import {
  pruneOldToolOutputs,
  isContextOverflow,
  truncateHistory,
  estimateTokens,
  estimateMessageTokens,
  toolOutputSignature,
  resolveEffectiveMaxInputBudget,
  resolveOllamaNumCtx,
  selectCompactionTail,
  COMPACTION_TRIGGER_RATIO,
  PRESERVE_RECENT_RATIO,
  resolveOutputCapTokens,
  resolvePreserveRecentBudget,
  buildCompactionPrompt,
  DEFAULT_CONTEXT_CONFIG,
  isCompactionMarker,
  computeContextBudget,
  shouldTriggerCompaction,
  hasContextHeadroom,
  runStreamingCompaction,
  CompactionIncompleteError,
  COMPACTION_SUMMARY_TEMPLATE,
  COMPACTION_SYSTEM_PROMPT,
  planCompactionCut,
  compactionPrefixKey,
  formatToolCallsForTranscript,
  formatCompactionSummaryContent,
  buildRetainedFilesBlock,
  resolveRetainedFilesTokenBudget,
  type ContextConfig,
  type CompactionVia,
} from "./context";
import { formatCurrentTime, withTimeMarker } from "./message-time";
import { wrapMentionContext } from "./mention-context";
import { fitPayloadToBudget, recoverGroqTpmRateLimit } from "./token-budget";
import { buildDiscoveryBlock } from "./discovery";
import { ConvergenceDetector } from "./convergence";
export { ConvergenceDetector };
import {
  resolveProviderAuth,
  resolveProviderAuthFromPlaintext,
  type ResolvedProviderAuth,
} from "@/lib/ai/provider-auth";
import { getIntegrationsVersion } from "@/lib/integrations-cache";
import { runPluginHooks } from "@/lib/plugins/plugin-runtime";
import { beginBrowserControlScope, endBrowserControlScope } from "@/lib/browser";
import { loadSkillInstructions } from "@/lib/skills/loader";
import { extractToolVisionAttachments, type ToolVisionImage } from "@/lib/ai/vision-attachments";
import { getSecuritySettings } from "@/lib/security-settings";
import { scrubHistoryForWire, scrubPromptString } from "@/lib/security-scrub";
import { PROVIDERS, resolveModel, getProvider, modelSupportsVision, requiresReasoningEcho, rememberReasoningEchoRequired, isLocalProvider } from "@/lib/ai/providers";
import { lookupContextWindow } from "@/lib/model-context-windows";
import { peekModelInRegistry } from "@/lib/models-dev";
import {
  refreshProviderModels,
  resolveOllamaContextWindows,
  probeLocalModelContextWindow,
} from "@/lib/provider-fetch";
import {
  runTool,
  resolveWs,
  PUBLIC_BUILTIN_TOOLS,
  clearConversationReadCursors,
} from "@/lib/ai/tools";
import {
  architectReadOnlyTools,
  architectAllowedTools,
  modeToolDenyReason,
} from "@/lib/ai/mode-policy";
import {
  evaluateToolPermission,
  getPermissions,
  applyAlwaysAllowToConfig,
  actionForTool,
  isWriteTool,
  type PermissionAction,
  type PermissionMode,
} from "@/lib/permissions";
import { ensureHermosTempDir } from "@/lib/paths";
import {
  createPendingApproval,
  cancelPendingForConversation,
  cancelPendingApproval,
  type PermissionDecision,
} from "@/lib/permissions-prompt";
import { cancelPendingQuestionsForConversation, raceWithAbort } from "@/lib/question-prompt";
import { audit } from "@/app/api/_lib/helpers";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import { getSelfListeningPort } from "@/lib/ssrf";
import { BASE_SYSTEM_RULES, composeSystemPrompt } from "@/lib/ai/system-prompt";
import { parseMentions, parseCommands, type ParsedMention } from "@/lib/mentions";
import {
  getActiveWorkspace,
  ensureDefaultWorkspace,
  readFileWs,
  getCompletedCommand,
  acknowledgeCompletedCommand,
  resolveCommandSafety,
  extractRunCommand,
  ensureAgentTempDir,
  safePath,
  getRunningCommand,
} from "@/lib/workspace";
import { gitStatus } from "@/lib/git";
import { mergeReasoningCapability } from "@/lib/provider-models";
import { getSubagents } from "@/lib/ai/subagents";
import { createCheckpoint } from "@/lib/checkpoints";
import {
  deferSubagentDelivery,
  isSubagentReportDelivered,
  grantAndPublishWake,
  recheckDeferredDelivery,
} from "@/lib/ai/subagent-delivery";
import {
  drainSubagentReports,
  registerActiveRun,
  unregisterActiveRun,
  markSubagentReportDelivered,
  unmarkSubagentReportDelivered,
  enqueueSubagentReport,
} from "@/lib/ai/subagent-queue";
import { getSession } from "@/lib/ai/subagent-session";
import {
  buildPermissionTarget,
  browserConversationScopeKey,
  grantBrowserUseSession,
  hasBrowserUseSession,
  clearBrowserUseSessionForConversation,
} from "@/lib/ai/subagent-permissions";
import {
  takeQueuedUserTurns,
  clearQueuedUserTurns,
} from "@/lib/ai/user-queue";
import {
  applyBackgroundCommandUpdateToToolCalls,
  reconcileRunningCommandToolCalls,
  reconcileDeadBackgroundCommands,
  claimCompletion,
  releaseCompletionClaim,
  type BackgroundCommandReconcileUpdate,
} from "@/lib/ai/command-delivery";
import { truncateToolOutput } from "@/lib/truncate";
import {
  extractUpstreamError,
  parseNonStreamingResponse,
} from "@/lib/ai/tool-call-parser";
import {
  bodyHasImageBlocks,
  configureRequestBody,
  isImageRejectionError,
  sanitizeRejectedReasoningParams,
  parseSseReasoningChunk,
  extractOpenAIUsage,
  extractUsageFromBody,
  extractAnthropicUsage,
  createResponsesTextDedup,
  isStreamOptionsRejected,
  markStreamOptionsRejected,
  shouldIncludeStreamUsage,
  resolveOllamaChatUrl,
  buildOllamaChatRequestBody,
  safeRandomUUID,
  buildProviderHeaders,
  refreshRequestId,
  getBodyMaxTokens,
  setBodyMaxTokens,
  isResponsesRequired,
  probeShouldFailoverProtocol,
  markResponsesRequired,
  clearResponsesRequired,
  buildResponsesRequestBody,
  resolveProviderUrls,
  resolveProviderModelsUrl,
  resolveProviderBaseUrl,
  describeProviderError,
  isPermanentProviderFailure,
  ANTHROPIC_SDK_DEFAULT_MAX_TOKENS,
  FALLBACK_OUTPUT_TOKEN_CAP,
  PROVIDER_PING_MAX_OUTPUT_TOKENS,
  type MeasuredUsage,
} from "@/lib/ai/provider-payloads";
import {
  stripHtml,
  parseRetryHeader,
  getErrorStatusCode,
  isNetworkError,
  isConnectionRefusedError,
  isPermanentDnsError,
  isTransientStreamError,
  isOverloadedError,
  isRateLimitedError,
  retryAttemptLimit,
  retryBackoffMs,
  retryDelayWithinBudget,
  normalizeFinishReason,
  withRetry,
} from "@/lib/ai/retry-utils";
import {
  detectPromptLanguage,
  languageDisplayName,
} from "@/lib/detect-language";
import type { SupportedLanguage } from "@/lib/i18n";
import {
  resolveReasoningPlan,
  normalizeThinkingLevel,
  rememberReasoningRejected,
  rememberModelRejectsReasoning,
  hostRejectsReasoning,
  modelRejectsReasoning,
  isBehavioralScheme,
  parseModelReasoningCapabilities,
  type ReasoningPlan,
  type ModelReasoningCapabilities,
  type ThinkingLevel,
} from "@/lib/reasoning";
import type {
  BackgroundCommandStatusItem,
  ChatRequest,
  ChatStreamEvent,
  ProviderId,
  ToolCall,
  AgentMode,
} from "@/lib/types";

function throwProviderError(resp: Response, retryText: string, providerId?: string) {
  const text = retryText.slice(0, 500);
  const detail = describeProviderError(resp.status, retryText, providerId);
  const reason = detail.message || stripHtml(text) || resp.statusText;
  const err = new Error(`Provider returned ${resp.status}: ${reason}`);
  (err as Error & { status?: number }).status = resp.status;
  (err as Error & { responseBody?: string }).responseBody = retryText.slice(0, 1000);
  if (detail.message) {
    // The failure was already translated into an actionable message; the raw
    // body must not be appended on top of it.
    (err as Error & { translated?: boolean }).translated = true;
  }
  // The free-tier client gate can arrive as 429, which would otherwise be
  // retried on the rate-limit ladder even though it never clears.
  if (isPermanentProviderFailure(retryText)) {
    (err as Error & { permanent?: boolean }).permanent = true;
  }
  throw err;
}

/** Max agent iterations — configurable via HERMOS_MAX_AGENT_ITERATIONS.
 *  Defaults to Infinity (uncapped) to preserve the autonomous design:
 *  runaway cost is bounded by independent layers, not by an arbitrary
 *  iteration number — the route's maxDuration (1h), the 5-minute provider-
 *  silence timeout, and the ConvergenceDetector (identical-prose/cycle
 *  ladders). An operator who wants a hard ceiling sets it explicitly via
 *  the env var (honored verbatim, no silent re-clamping), and callers may
 *  pass per-request maxIterations (validated 1..100,000). Do NOT reintroduce a
 *  silent finite default here: stopping a legitimate long run early is a
 *  behavior break, not a safety feature. */
const MAX_ITERATIONS: number = (() => {
  const raw = process.env.HERMOS_MAX_AGENT_ITERATIONS;
  if (!raw) return Infinity;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : Infinity;
})();

/**
 * Background compaction summaries held per conversation until the next
 * compaction needs them. Kept across runs (opencode's service-level
 * precompute) so a summary started at the end of one turn still saves the
 * next turn's synchronous compaction.
 */
interface HeldCompaction {
  key: string;
  promise: Promise<string>;
  abort: AbortController;
}
export const heldCompactions = new Map<string, HeldCompaction>();

// Fallback max_tokens only where a provider API REQUIRES the field.
// See ANTHROPIC_SDK_DEFAULT_MAX_TOKENS in provider-payloads.ts.

// Per-conversation tools-rejected cache lives in ./tools-rejected (extracted
// with no behavior change so the agent loop stays testable in isolation).
// `clearConversationCache` below preserves the public API (routes import it
// from here) and additionally clears the session read tracker.
import {
  setToolsRejected,
  isToolsRejected,
  clearToolsRejectedCache,
} from "@/lib/ai/tools-rejected";

/** Clear per-conversation in-memory caches (tools-rejected flag, read tracker, browser session grants). */
export function clearConversationCache(conversationId: string): void {
  clearToolsRejectedCache(conversationId);
  sessionReadTracker.delete(conversationId);
  clearConversationReadCursors(conversationId);
  clearBrowserUseSessionForConversation(conversationId);
  // Abandon any in-flight compaction for a deleted conversation so the worker
  // promise is released and the map doesn't grow unboundedly (M-12).
  heldCompactions.delete(conversationId);
}

/** Conversation session read tracker to catch repeated reads of identical line ranges. */
const sessionReadTracker = new Map<string, Set<string>>();

/**
 * Detects when the agent is no longer making progress by fingerprinting
 * each iteration's streamed text output (normalized: trim + lowercase +
 * collapse whitespace). Identical output across iterations = no progress.
 *
 * An agent that is making genuine progress produces different text each
 * iteration. An agent in a loop produces the same text repeatedly.
 *
 * Differing tool calls reset the prose counter — "same preamble, different
 * edit" is genuine progress (e.g. 12 distinct edits with one shared preamble
 * must not nag). Alternating / rotating tool cycles (ABAB…, ABCABC…,
 * ABCDABCD…, generic period 2..5 rotations) still break via
 * signature-cycle detection, and identical tools+prose escalate on
 * a tight ladder to bound cost.
 *
 * Escalation ladder (identical tools / no tools):
 *   - 3 consecutive identical outputs → "warn" — caller injects a system
 *     correction instructing the model to change approach
 *   - 5 consecutive → "break" — caller force-terminates with a diagnostic
 */
// ConvergenceDetector is imported and re-exported from ./convergence.
/**
 * The IDE's baseline rules live in `system-prompt.ts` (shared with the
 * text-fallback variant and unit-tested there).
 */
const NATIVE_SYSTEM_PROMPT = `You are HermOS, an AI engineering agent in HermOS IDE. Execute the user's request cleanly and accurately.

${BASE_SYSTEM_RULES}

Use the tools exposed via the native function-calling API.`;

/**
 * TEXT_FALLBACK system prompt — used only when a provider rejects native
 * function-calling. The "Available tools" list is mode-aware: architect mode
 * lists only the read-only tools that will actually be honored (write tools
 * would be denied anyway), chat mode lists none.
 */
function buildTextFallbackSystemPrompt(enabledTools: string[], mode: AgentMode): string {
  const availableList =
    enabledTools.length > 0
      ? enabledTools.join(", ")
      : mode === "chat"
        ? "(tool usage is disabled in Chat mode)"
        : PUBLIC_BUILTIN_TOOLS.map((t) => t.name).join(", ");
  return `You are HermOS, an AI engineering agent in HermOS IDE. Execute the user's request cleanly and accurately.

${BASE_SYSTEM_RULES}

To call a tool, output a JSON object on its own line:
{"tool":"tool_name","args":{"key":"value"}}

Available tools: ${availableList}.

Example:
User: which files are in this project?
Assistant: {"tool":"list_directory","args":{"path":"."}}`;
}

export interface ExecuteOptions {
  user: { id: string };
  req: ChatRequest;
  /** Emit one SSE event to the client. */
  emit: (event: ChatStreamEvent) => void;
  /** AbortSignal tied to the client connection. */
  signal?: AbortSignal;
}

export interface LoadedMessage {
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
  thinking?: string;
  /**
   * Latest iteration's reasoning segment text (set whenever stored segments
   * exist). Multi-iteration assistant rows accumulate every iteration's
   * reasoning into `thinking`; wire builders send only this latest segment.
   */
  latestThinking?: string;
  /** Parsed stored segments in stream order (thinking/text/tool_call). */
  segments?: Array<{
    kind: string;
    content?: string;
    toolCallId?: string;
    signature?: string;
    thoughtSignature?: string;
  }>;
  thoughtSignature?: string;
  /** JSON stringified array of { id, name, type, size } from the DB. */
  attachments?: string;
  /** DB row identity — carried through so token estimates can be memoized. */
  id?: string;
  createdAt?: Date;
}

/** In-memory mirror of a Message DB row for the per-run history cache. */
interface CachedRow {
  id: string;
  role: string;
  content: string;
  toolCallId: string | null;
  toolCalls: string | null;
  thinking: string | null;
  segments?: string | null;
  attachments: string | null;
  createdAt: Date;
  _mapped?: LoadedMessage;
}

/**
 * Applies compaction window: returns [task anchor, summary marker, ...recent rows]
 * to preserve original intent and maximize prompt cache hits.
 */
export function applyCompactionWindow<T extends { role: string; content: string }>(rows: T[]): T[] {
  let summaryIdx = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].role === "user" && isCompactionMarker(rows[i].content)) {
      summaryIdx = i;
      break;
    }
  }
  if (summaryIdx < 0) return rows;

  const summaryRow = rows[summaryIdx];
  const anchorIdx = rows.findIndex(
    (r) => r.role === "user" && !isCompactionMarker(r.content),
  );

  const afterSummary = rows.slice(summaryIdx + 1).filter((r) => !isCompactionMarker(r.content));
  const beforeSummary = rows.slice(0, summaryIdx).filter((r) => !isCompactionMarker(r.content));

  let recentTurns: T[] = [];
  const hasUserInAfter = afterSummary.some((r) => r.role === "user");

  if (hasUserInAfter) {
    recentTurns = afterSummary;
  } else {
    // When compaction summary is placed at the current turn boundary, include the active user turn from beforeSummary.
    let lastUserIdx = -1;
    for (let i = beforeSummary.length - 1; i >= 0; i--) {
      if (beforeSummary[i].role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    const priorActive = lastUserIdx >= 0 && lastUserIdx !== anchorIdx ? beforeSummary.slice(lastUserIdx) : [];
    recentTurns = [...priorActive, ...afterSummary];
  }

  const out: T[] = [];
  if (anchorIdx >= 0 && anchorIdx < summaryIdx) {
    out.push(rows[anchorIdx]);
  }
  out.push(summaryRow);
  for (const r of recentTurns) {
    if (anchorIdx >= 0 && r === rows[anchorIdx]) continue;
    out.push(r);
  }
  return out;
}

function mapHistory(rows: Array<{
  role: string;
  content: string;
  toolCalls: string | null;
  toolCallId: string | null;
  thinking: string | null;
  segments?: string | null;
  attachments?: string | null;
  id?: string;
  createdAt?: Date;
  _mapped?: LoadedMessage;
}>): LoadedMessage[] {
  return rows.map((r) => {
    if (r._mapped) return r._mapped;
    const m: LoadedMessage = {
      role: (r.role as LoadedMessage["role"]) || "user",
      content: r.content,
    };
    if (r.id) m.id = r.id;
    if (r.createdAt) m.createdAt = r.createdAt;
    if (r.toolCallId) m.toolCallId = r.toolCallId;
    if (r.thinking) m.thinking = r.thinking;
    if (r.attachments) m.attachments = r.attachments;
    if (r.segments) {
      try {
        const parsedSegs = JSON.parse(r.segments);
        if (Array.isArray(parsedSegs)) {
          m.segments = parsedSegs
            .filter((s: any) => s && typeof s.kind === "string")
            .map((s: any) => ({
              kind: s.kind,
              content: typeof s.content === "string" ? s.content : undefined,
              toolCallId: typeof s.toolCallId === "string" ? s.toolCallId : undefined,
              signature: typeof s.signature === "string" ? s.signature : undefined,
              thoughtSignature: typeof s.thoughtSignature === "string" ? s.thoughtSignature : undefined,
            }));
          // Latest thinking = final run of thinking segments (one iteration
          // may emit thinking → text → thinking). Accumulated rows
          // concatenate every iteration's reasoning into `thinking`;
          // legacy/Anthropic builders send only this final run.
          let lastThinkIdx = -1;
          for (let i = parsedSegs.length - 1; i >= 0; i--) {
            if (parsedSegs[i]?.kind === "thinking") { lastThinkIdx = i; break; }
          }
          const lastThinkSeg = lastThinkIdx >= 0 ? parsedSegs[lastThinkIdx] : null;
          const trailing: string[] = [];
          for (let i = lastThinkIdx; i >= 0; i--) {
            const s = parsedSegs[i];
            if (!s || s.kind !== "thinking") break;
            if (typeof s.content === "string") trailing.unshift(s.content);
          }
          m.latestThinking = trailing.join("");
          // Pair signature with the text it was issued for: only a
          // single-segment trailing run can take that segment's signature.
          // Multi-segment runs would pair concatenated text with one
          // segment's signature (Anthropic rejects) — leave unset so the
          // legacy builder demotes thinking to a text block instead.
          if (trailing.length === 1 && (lastThinkSeg?.thoughtSignature || lastThinkSeg?.signature)) {
            m.thoughtSignature = lastThinkSeg.thoughtSignature || lastThinkSeg.signature;
          }
        }
      } catch {
        /* ignore */
      }
    }
    if (r.toolCalls) {
      try {
        const parsedCalls = JSON.parse(r.toolCalls);
        m.toolCalls = (Array.isArray(parsedCalls) ? parsedCalls : []).filter(
          (tc: unknown) => !!tc && typeof tc === "object",
        ) as ToolCall[];
        // Tool-call signatures pair with their own call, not the row's
        // thinking — only borrow one when no segments exist to pair against.
        if (!m.thoughtSignature && !m.segments && Array.isArray(m.toolCalls)) {
          const tcWithSig = m.toolCalls.find(
            (tc: unknown) =>
              !!tc &&
              typeof tc === "object" &&
              (typeof (tc as Record<string, unknown>).thoughtSignature === "string" ||
                typeof (tc as Record<string, unknown>).thought_signature === "string"),
          ) as Record<string, unknown> | undefined;
          if (tcWithSig) {
            const sig =
              typeof tcWithSig.thoughtSignature === "string"
                ? tcWithSig.thoughtSignature
                : typeof tcWithSig.thought_signature === "string"
                  ? tcWithSig.thought_signature
                  : undefined;
            if (sig) m.thoughtSignature = sig;
          }
        }
      } catch {
        /* ignore */
      }
    }
    r._mapped = m;
    return m;
  });
}

/** Builds OpenAI-format messages with native function-calling tool calls and IDs preserved. */
export function toOpenAIMessagesWithTools(
  systemPrompt: string,
  history: LoadedMessage[],
  imageData?: ResolvedImageData,
  supportsVision?: boolean,
  reasoningEcho = false,
  toolImages?: Map<string, ToolVisionImage[]>,
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [{ role: "system", content: systemPrompt }];
  let pendingToolImages: Array<{ toolCallId: string; image: ToolVisionImage }> = [];
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return;
    const blocks: OpenAIContentBlock[] = pendingToolImages.flatMap(({ toolCallId, image }) => [
      {
        type: "text" as const,
        text: image.label
          ? `[Visual attachment (${image.label}) from tool ${toolCallId}:]`
          : `[Visual attachment from tool ${toolCallId}:]`,
      },
      { type: "image_url" as const, image_url: { url: `data:${image.mediaType};base64,${image.base64}` } },
    ]);
    out.push({ role: "user", content: blocks });
    pendingToolImages = [];
  };
  
  // Track tool call IDs that have a corresponding `tool` result message in `history`.
  // If an assistant message contains toolCalls whose results are NOT in history (e.g. cancelled/orphaned),
  // emitting those unfulfilled tool_calls will break OpenAI/Gemini providers (which require that tool_calls must be followed by matching tool results).
  const availableToolResults = new Set(
    history.filter((m) => m.role === "tool" && m.toolCallId).map((m) => m.toolCallId!),
  );

  // Track tool call IDs that have been EMITTED in an assistant message in
  // the output so far. A `tool` message may only be appended AFTER its
  // corresponding assistant tool_use has already been pushed to `out` —
  // otherwise the provider errors with "tool role message without a
  // previous assistant message with a tool call" (OpenAI/Anthropic/Gemini
  // all enforce this ordering strictly).
  const emittedToolCallIds = new Set<string>();

  // Segment-ordered emission consumes tool results inline (per step);
  // these track results already emitted so the main walk skips them.
  const toolResultById = new Map<string, LoadedMessage>();
  for (const m of history) {
    if (m.role === "tool" && m.toolCallId && !toolResultById.has(m.toolCallId)) {
      toolResultById.set(m.toolCallId, m);
    }
  }
  const emittedToolResults = new Set<string>();

  const historyLen = history.length;
  // The in-progress assistant turn: its latest reasoning segment is the
  // model's current thread of thought and must be echoed/inlined even
  // when accumulated tool rows push it outside the recent-turn window.
  let lastAssistantIdx = -1;
  for (let i = historyLen - 1; i >= 0; i--) {
    if (history[i].role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  for (let idx = 0; idx < historyLen; idx++) {
    const m = history[idx];
    if (m.role === "system") continue;

    // Recent turn window: keep last 4 items (approx 2 turns) completely uncompressed
    const isRecentTurn = idx >= historyLen - 4;

    if (m.role === "tool") {
      if (m.toolCallId && emittedToolResults.has(m.toolCallId)) {
        continue; // Already emitted inline by segment-ordered assistant emission
      }
      // Only emit a tool result if an assistant tool_call with a matching
      // id has ALREADY been pushed to `out` in this sequential walk.
      if (!m.toolCallId || !emittedToolCallIds.has(m.toolCallId)) {
        continue; // Skip orphan, pre-order, or unmatched tool result
      }

      out.push({
        role: "tool",
        content: withTimeMarker(m.content, m.createdAt),
        tool_call_id: m.toolCallId ?? "",
      });
      if (supportsVision && toolImages && m.toolCallId) {
        const shots = toolImages.get(m.toolCallId);
        if (shots && shots.length > 0) {
          for (const image of shots) {
            pendingToolImages.push({
              toolCallId: m.toolCallId,
              image,
            });
          }
        }
      }
      continue;
    }
    flushToolImages();
    if (m.role === "assistant") {
      // Segment-ordered emission (OpenCode parts model): accumulated rows
      // replay each step in stream order — thinking chunk, tool-call chunk
      // + its results, text chunk — instead of one giant assistant message
      // with every call grouped and no reasoning narrative. Falls back to
      // the legacy grouped emission when no tool_call segments exist.
      const segs = m.segments;
      const segReferencedIds = segs
        ? new Set(segs.filter((s) => s.kind === "tool_call").map((s) => s.toolCallId))
        : new Set<string>();
      const hasUnreferencedFulfilledCall =
        !!m.toolCalls &&
        m.toolCalls.some(
          (tc) => tc?.id && availableToolResults.has(tc.id) && !segReferencedIds.has(tc.id),
        );
      if (
        segs &&
        !hasUnreferencedFulfilledCall &&
        segs.some((s) => s.kind === "tool_call") &&
        m.toolCalls &&
        m.toolCalls.length > 0
      ) {
        const callById = new Map(m.toolCalls.filter((tc) => tc?.id).map((tc) => [tc.id, tc]));
        const mapCall = (tc: ToolCall): any => {
          if (tc.id) emittedToolCallIds.add(tc.id);
          const res: any = {
            id: tc.id,
            type: "function" as const,
            function: { name: tc.name, arguments: JSON.stringify(tc.args) },
          };
          if (tc.thought_signature) {
            res.thought_signature = tc.thought_signature;
            res.extra_content = { google: { thought_signature: tc.thought_signature } };
          }
          if (tc.thoughtSignature) {
            res.thoughtSignature = tc.thoughtSignature;
            if (!res.extra_content) {
              res.extra_content = { google: { thoughtSignature: tc.thoughtSignature } };
            } else {
              res.extra_content.google.thoughtSignature = tc.thoughtSignature;
            }
          }
          return res;
        };
        let emittedAny = false;
        const emitChunk = (
          contentText: string | null,
          calls: ToolCall[],
          think: string,
          allowTextOnly = false,
        ): boolean => {
          const wireCalls = calls
            .filter((tc) => tc?.id && availableToolResults.has(tc.id))
            .map(mapCall);
          // Mid-row chunks with no valid calls stay buffered into the next
          // chunk — emitting them would create consecutive assistant msgs.
          if (wireCalls.length === 0 && !allowTextOnly) return false;
          const hasThink = think.trim().length > 0;
          // Never inline reasoning into the assistant content: the transcript
          // renders content verbatim, so inlined <think> text leaks into the
          // visible answer whenever the model doesn't stream it through the
          // reasoning channel (observed with Qwen3.5-style local models).
          // Echo providers carry it in the dedicated field instead (below).
          const content = contentText;
          if (wireCalls.length === 0 && (!content || !String(content).trim())) {
            if (!(reasoningEcho && hasThink)) return false;
          }
          const msg: OpenAIMessage = {
            role: "assistant",
            content: content as OpenAIMessage["content"],
            ...(wireCalls.length > 0 ? { tool_calls: wireCalls } : {}),
          };
          // Echo providers require reasoning_content on tool-call messages
          // even when that step produced no thinking (empty string).
          if (reasoningEcho && (hasThink || wireCalls.length > 0)) msg.reasoning_content = think;
          out.push(msg);
          emittedAny = true;
          for (const tc of calls) {
            if (!tc.id || !availableToolResults.has(tc.id) || emittedToolResults.has(tc.id)) continue;
            const res = toolResultById.get(tc.id);
            if (!res) continue;
            emittedToolResults.add(tc.id);
            out.push({
              role: "tool",
              content: withTimeMarker(res.content, res.createdAt),
              tool_call_id: tc.id,
            });
            if (supportsVision && toolImages) {
              const shots = toolImages.get(tc.id);
              if (shots && shots.length > 0) {
                for (const image of shots) pendingToolImages.push({ toolCallId: tc.id, image });
              }
            }
          }
          flushToolImages();
          return true;
        };
        // Text accumulates into the next tool chunk (or a trailing text
        // chunk) so consecutive assistant messages never appear back-to-back.
        let thinkBuf = "";
        let pendingText = "";
        for (let si = 0; si < segs.length; si++) {
          const seg = segs[si];
          if (seg.kind === "thinking") {
            thinkBuf += seg.content ?? "";
          } else if (seg.kind === "text") {
            pendingText += seg.content ?? "";
          } else if (seg.kind === "tool_call") {
            const run: ToolCall[] = [];
            while (si < segs.length && segs[si].kind === "tool_call") {
              const tcId = segs[si].toolCallId;
              const tc = tcId ? callById.get(tcId) : undefined;
              if (tc) run.push(tc);
              si++;
            }
            si--;
            if (emitChunk(pendingText || null, run, thinkBuf)) {
              thinkBuf = "";
              pendingText = "";
            }
          }
        }
        if (pendingText || thinkBuf.trim()) emitChunk(pendingText || "", [], thinkBuf, true);
        if (emittedAny) continue;
        // Nothing emittable (all calls orphaned): fall through to legacy.
      }
      // Legacy grouped emission: accumulated rows concatenate every
      // iteration's reasoning into `thinking`; only the latest segment
      // belongs on the wire.
      const thinkText = typeof m.latestThinking === "string" ? m.latestThinking : m.thinking;
      const hasThinking = !!(thinkText && thinkText.trim());
      // Never inline reasoning into the assistant content: the transcript
      // renders content verbatim, so inlined <think> text leaks into the
      // visible answer whenever the model doesn't stream it through the
      // reasoning channel (observed with Qwen3.5-style local models). The
      // DeepSeek-family echo path carries it in `reasoning_content` instead.
      const assistantContent = m.content || null;

      // Filter tool calls to only those that have a matching tool response in history
      const validToolCalls = m.toolCalls && m.toolCalls.length > 0
        ? m.toolCalls.filter((tc) => tc.id && availableToolResults.has(tc.id))
        : [];

      if (validToolCalls.length > 0) {
        // Register each tool call id as EMITTED so subsequent `tool` result
        // messages can match against them. Done before pushing so we don't
        // race with the next-history-item check.
        const toolCalls = validToolCalls.map((tc) => {
          if (tc.id) emittedToolCallIds.add(tc.id);
          const res: any = {
            id: tc.id,
            type: "function" as const,
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.args),
            },
          };
          if (tc.thought_signature) {
            res.thought_signature = tc.thought_signature;
            res.extra_content = {
              google: {
                thought_signature: tc.thought_signature,
              },
            };
          }
          if (tc.thoughtSignature) {
            res.thoughtSignature = tc.thoughtSignature;
            if (!res.extra_content) {
              res.extra_content = {
                google: {
                  thoughtSignature: tc.thoughtSignature,
                },
              };
            } else {
              res.extra_content.google.thoughtSignature = tc.thoughtSignature;
            }
          }
          return res;
        });
        const toolMsg: OpenAIMessage = {
          role: "assistant",
          content: assistantContent,
          tool_calls: toolCalls,
        };
        if (reasoningEcho && hasThinking) toolMsg.reasoning_content = thinkText;
        out.push(toolMsg);
      } else {
        // Skip empty assistant messages (no content and no valid tool calls)
        // to prevent trailing or empty assistant turns from breaking providers like Google Gemini.
        if (!assistantContent || !assistantContent.trim()) {
          if (!(reasoningEcho && hasThinking)) continue;
        }
        const plainMsg: OpenAIMessage = {
          role: "assistant",
          content: assistantContent,
        };
        if (reasoningEcho && hasThinking) plainMsg.reasoning_content = thinkText;
        out.push(plainMsg);
      }
      continue;
    }
    // User messages — build content with image blocks if vision supported
    if (m.role === "user" && supportsVision && imageData && imageData.size > 0 && m.attachments) {
      try {
        const atts = JSON.parse(m.attachments) as Array<{ id: string; type: string }>;
        const imgAtts = atts.filter((a) => a.type.startsWith("image/"));
        if (imgAtts.length > 0) {
          const resolvedBlocks: OpenAIContentBlock[] = [];
          for (const ia of imgAtts) {
            const img = imageData.get(ia.id);
            if (img) {
              resolvedBlocks.push({ type: "image_url", image_url: { url: `data:${img.mediaType};base64,${img.base64}` } });
            }
          }
          if (resolvedBlocks.length > 0) {
            const blocks: OpenAIContentBlock[] = [];
            if (m.content?.trim()) {
              blocks.push({ type: "text", text: withTimeMarker(m.content, m.createdAt) });
            }
            blocks.push(...resolvedBlocks);
            out.push({ role: "user", content: blocks });
            continue;
          }
        }
      } catch { /* fall through to plain text push */ }
    }
    out.push({ role: m.role as OpenAIMessage["role"], content: withTimeMarker(m.content, m.createdAt) });
  }

  flushToolImages();
  // Ensure output does not end with an assistant message without tool calls.
  // Google Gemini strictly requires that requests must end with a user or tool turn.
  while (
    out.length > 0 &&
    out[out.length - 1].role === "assistant" &&
    (!out[out.length - 1].tool_calls || out[out.length - 1].tool_calls!.length === 0)
  ) {
    out.pop();
  }

  return out;
}

/**
 * Auto-disable a model that returned 404 (dead endpoint). Sets `enabled: false`
 * in the ProviderKey.models column so it disappears from the model selector
 * on next refresh. Best-effort — errors are silently swallowed.
 */
const DEAD_MODEL_404_COUNTS = new Map<string, number>();
const MAX_DEAD_MODEL_404_ENTRIES = 500;

function isExplicitMissingModelError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err ?? "")).toLowerCase();
  const body = (typeof (err as { responseBody?: unknown })?.responseBody === "string"
    ? String((err as { responseBody?: string }).responseBody)
    : "").toLowerCase();
  const combined = `${msg} ${body}`;
  return (
    combined.includes("model_not_found") ||
    combined.includes("model not found") ||
    combined.includes("does not exist") ||
    combined.includes("unknown model") ||
    combined.includes("not a valid model") ||
    combined.includes("no such model")
  );
}

async function disableDeadModel(
  userId: string,
  provider: string,
  modelId: string,
): Promise<void> {
  try {
    const row = await db.providerKey.findUnique({
      where: { userId_provider: { userId, provider: provider as any } },
    });
    if (!row?.models) return;
    const models = JSON.parse(row.models) as Array<{ id: string; enabled?: boolean }>;
    const target = models.find((m) => m.id === modelId);
    if (!target || target.enabled === false) return;
    target.enabled = false;
    await db.providerKey.update({
      where: { id: row.id },
      data: { models: JSON.stringify(models) },
    });
    console.warn(`[executor] Auto-disabled dead model ${provider}/${modelId} (404)`);
  } catch {
    /* best-effort */
  }
}

export async function* streamOpenAICompatible(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: OpenAIMessage[],
  temperature?: number,
  signal?: AbortSignal,
  plan?: ReasoningPlan,
  tools?: Array<{ type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }>,
  maxTokens?: number,
  providerId?: string,
  sessionId?: string,
  opts?: { initiator?: "user" | "agent"; hasVision?: boolean; numCtx?: number; userId?: string },
): AsyncGenerator<StreamChunk> {
  // Self-heal unknown windows: persist provider-reported limits so later runs
  // compact against the real cap instead of failing at the same wall forever.
  const learnLimit = (limit: number): void => {
    if (opts?.userId && providerId) {
      void learnContextWindow(opts.userId, providerId as ProviderId, model, limit);
    }
  };
  const useResponses = isResponsesRequired(providerId, baseUrl, model);
  const { completionsUrl, responsesUrl } = resolveProviderUrls(baseUrl);
  let url = useResponses ? responsesUrl : completionsUrl;

  const isOpenRouter = providerId === "openrouter" || url.includes("openrouter.ai");
  // Error-envelope matching below is format-specific, so recognize the real
  // gateway endpoint too — a Groq API key can be wired through a custom base
  // URL, and providerId alone would miss the recovery/retry path.
  const isGroq = plan?.scheme === "groq_effort" || providerId === "groq" || url.includes("api.groq.com");
  const reasoningParams = plan?.kind === "params" ? plan.params : undefined;
  const extraBody = plan?.kind === "params" ? plan.extraBody : undefined;

  let body: Record<string, unknown>;
  if (useResponses) {
    body = buildResponsesRequestBody({
      model,
      messages,
      tools,
      maxTokens,
      temperature,
      stream: true,
      providerId,
      reasoningParams,
      extraBody,
    });
  } else {
    body = {
      model,
      messages,
      stream: true,
    };
    if (temperature !== undefined) body.temperature = temperature;
    configureRequestBody({
      providerId,
      model,
      body,
      reasoningParams,
      extraBody,
      maxTokens,
      tools,
    });

    if (shouldIncludeStreamUsage(providerId, baseUrl)) {
      body.stream_options = { include_usage: true };
    }
  }

  const defaultHeaders = buildProviderHeaders({
    providerId,
    baseUrl,
    apiKey,
    sessionId,
    acceptStream: true,
    initiator: opts?.initiator,
    hasVision: opts?.hasVision,
  });
  // Each HTTP POST mints a fresh x-opencode-request id (Zen observability);
  // reusing the same headers object would duplicate request ids across retries.
  const freshHeaders = () => refreshRequestId({ ...defaultHeaders });

  const isLocal = isLocalProvider(providerId, baseUrl);
  const fetchWithDeadline = (targetUrl: string, init: RequestInit): Promise<Response> =>
    fetchWithHeaderTimeout(
      targetUrl,
      init,
      isLocal ? null : EXECUTOR_HEADERS_TIMEOUT_MS,
      signal,
      providerId === "nvidia" ? `NVIDIA NIM (${model})` : model,
    );

  let resp = await fetchWithDeadline(url, {
    method: "POST",
    headers: freshHeaders(),
    cache: "no-store",
    body: JSON.stringify(body),
  });

  // OpenCode Zen hybrid failover (both directions): endpoint mismatches surface
  // as 400/404/405/422 depending on gateway version (500 excluded to avoid
  // double-billing on transient outages). Forward (chat -> responses)
  // memorizes the model; reverse (responses -> chat) clears a stale memo or a
  // brittle model-name match so the request still succeeds.
  // Post-failover `body`/`url` are reassigned so every retry ladder below
  // operates on the active protocol, not the stale original.
  if (await probeShouldFailoverProtocol(resp, providerId, baseUrl)) {
    if (!useResponses) {
      console.warn(`[executor] ${model} returned ${resp.status} on ${url}, attempting failover to /responses protocol`);
      markResponsesRequired(baseUrl, model);
      const fallbackBody = buildResponsesRequestBody({
        model,
        messages,
        tools,
        maxTokens,
        temperature,
        stream: true,
        providerId,
        reasoningParams,
        extraBody,
      });
      body = fallbackBody;
      url = responsesUrl;
      resp = await fetchWithDeadline(url, {
        method: "POST",
        headers: freshHeaders(),
        cache: "no-store",
        body: JSON.stringify(body),
      });
    } else {
      console.warn(`[executor] ${model} returned ${resp.status} on ${url}, falling back to /chat/completions`);
      clearResponsesRequired(baseUrl, model);
      const chatBody: Record<string, unknown> = { model, messages, stream: true };
      if (temperature !== undefined) chatBody.temperature = temperature;
      configureRequestBody({ providerId, model, body: chatBody, reasoningParams, extraBody, maxTokens, tools });
      body = chatBody;
      url = completionsUrl;
      resp = await fetchWithDeadline(url, {
        method: "POST",
        headers: freshHeaders(),
        cache: "no-store",
        body: JSON.stringify(body),
      });
    }
  }

  // Automatic retry fallback if the provider endpoint rejected reasoning parameters with 400/405/422.
  // The STRIP is a safety net for every scheme; the LEARNING is gated on the
  // behavioral schemes only (see learn.ts) — a confirmed 400/422 on a documented
  // provider surface (e.g. `reasoning_effort: "none"` on a pre-gpt-5.1
  // model) must not mark the model as rejecting for the process lifetime.
  if (
    (resp.status === 400 || resp.status === 405 || resp.status === 422) &&
    (body.reasoning_effort || body.reasoning || body.thinkingConfig || body.thinking_config)
  ) {
    sanitizeRejectedReasoningParams(body);
    resp = await fetchWithDeadline(url, {
      method: "POST",
      headers: freshHeaders(),
      cache: "no-store",
      body: JSON.stringify(body),
    });
    if (resp.ok && isBehavioralScheme(plan?.scheme)) {
      rememberReasoningRejected(baseUrl);
      rememberModelRejectsReasoning(baseUrl, model);
    }
  }

  // Some providers reject the `stream_options` argument outright with 400 or 422.
  // Strip it and retry so measured usage simply falls back to "not reported"
  // rather than failing the request. The host is remembered so the retry cost
  // is paid once per gateway, not on every message. Never retry on an image
  // rejection — those must keep `stream_options` intact for the outer fallback.
  if (
    (resp.status === 400 || resp.status === 405 || resp.status === 422) &&
    body.stream_options &&
    !(bodyHasImageBlocks(body.messages) && isImageRejectionError(resp.status, await resp.clone().text().catch(() => "")))
  ) {
    delete body.stream_options;
    markStreamOptionsRejected(baseUrl);
    resp = await fetchWithDeadline(url, {
      method: "POST",
      headers: freshHeaders(),
      cache: "no-store",
      body: JSON.stringify(body),
    });
  }

  if (!resp.ok || !resp.body) {
    let text = await resp.text().catch(() => "");
    
    if (isOpenRouter || isGroq) {
      if (isOpenRouter && (resp.status === 402 || resp.status === 400)) {
        const limitMatch = text.match(/can only afford (\d+)/i);
        const promptLimitMatch = text.match(/Prompt tokens limit exceeded:\s*(\d+)\s*>\s*(\d+)/i);
        const contextLimitMatch = text.match(/maximum context length is (\d+).*?requested about (\d+).*?(\d+)\s+of\s+text\s+input(?:,\s*(\d+)\s+of\s+tool\s+input)?,\s*(\d+)\s+in\s+the\s+output/i);

        if (limitMatch) {
          const limit = parseInt(limitMatch[1], 10);
          const currentMax = getBodyMaxTokens(body) ?? FALLBACK_OUTPUT_TOKEN_CAP;
          const capped = Math.min(currentMax, limit);
          console.warn(
            `[executor] OpenRouter 402: max_tokens exceeds account limit ${limit}, retrying with ${capped}`
          );
          setBodyMaxTokens(body, capped);
          resp = await fetchWithDeadline(url, {
            method: "POST",
            headers: freshHeaders(),
            body: JSON.stringify(body),
          });
          if (resp.ok && resp.body) {
            // success on retry, continue below
          } else {
            const retryText = await resp.text().catch(() => "");
            throwProviderError(resp, retryText, providerId);
          }
        } else if (promptLimitMatch) {
          const promptTokens = parseInt(promptLimitMatch[1], 10);
          const limit = parseInt(promptLimitMatch[2], 10);
          const allowedOutput = Math.max(1, limit - promptTokens);
          const currentMax = getBodyMaxTokens(body) ?? allowedOutput;
          const capped = Math.min(currentMax, allowedOutput);
          console.warn(
            `[executor] OpenRouter 402: prompt tokens ${promptTokens} exceeds account limit ${limit}, capping max_tokens to ${capped}`
          );
          setBodyMaxTokens(body, capped);
          resp = await fetchWithDeadline(url, {
            method: "POST",
            headers: freshHeaders(),
            body: JSON.stringify(body),
          });
          if (resp.ok && resp.body) {
            // success on retry
          } else {
            const retryText = await resp.text().catch(() => "");
            throwProviderError(resp, retryText, providerId);
          }
        } else if (contextLimitMatch) {
          const limit = parseInt(contextLimitMatch[1], 10);
          learnLimit(limit);
          const textInput = parseInt(contextLimitMatch[3], 10);
          const toolInput = contextLimitMatch[4] ? parseInt(contextLimitMatch[4], 10) : 0;
          const totalInput = textInput + toolInput;
          const allowedOutput = Math.max(1, limit - totalInput);
          const currentMax = getBodyMaxTokens(body) ?? allowedOutput;
          const capped = Math.min(currentMax, allowedOutput);
          console.warn(
            `[executor] OpenRouter 400: prompt + output exceeds context window, capping max_tokens to ${capped}`
          );
          setBodyMaxTokens(body, capped);
          resp = await fetchWithDeadline(url, {
            method: "POST",
            headers: freshHeaders(),
            body: JSON.stringify(body),
          });
          if (resp.ok && resp.body) {
            // success on retry
          } else {
            const retryText = await resp.text().catch(() => "");
            throwProviderError(resp, retryText, providerId);
          }
        }
      }
      if (isGroq && (resp.status === 400 || resp.status === 413)) {
        // Groq TPM (tokens-per-minute) rate limit. The quota is a per-minute
        // total (prompt + output), so the retry must send LESS: trim the
        // prompt to the budget and cap max_tokens to the leftover, then retry
        // ONCE. If even the irreducible core can't fit, fail with an
        // actionable message rather than send a maimed prompt.
        const tpm = recoverGroqTpmRateLimit(body as Record<string, unknown>, text, resp.status, "[executor]");
        if (tpm.isTpmError) {
          resp = await fetchWithDeadline(url, {
            method: "POST",
            headers: freshHeaders(),
            body: JSON.stringify(body),
          });
          if (!resp.ok || !resp.body) {
            const retryText = await resp.text().catch(() => "");
            throwProviderError(resp, retryText, providerId);
          }
        }
        const groqLimitMatch = text.match(/maximum context length is (\d+) tokens.*?requested (\d+) tokens \((\d+) in the messages, (\d+) in the completion_length\)/i);
        if (groqLimitMatch) {
          const limit = parseInt(groqLimitMatch[1], 10);
          learnLimit(limit);
          const promptTokens = parseInt(groqLimitMatch[3], 10);
          const allowedOutput = Math.max(1, limit - promptTokens);
          const currentMax = getBodyMaxTokens(body) ?? allowedOutput;
          const capped = Math.min(currentMax, allowedOutput);
          console.warn(
            `[executor] Groq 400/413: prompt tokens ${promptTokens} exceeds context limit ${limit}, capping max_tokens to ${capped}`
          );
          setBodyMaxTokens(body, capped);
          resp = await fetchWithDeadline(url, {
            method: "POST",
            headers: freshHeaders(),
            body: JSON.stringify(body),
          });
          if (resp.ok && resp.body) {
            // success on retry
          } else {
            const retryText = await resp.text().catch(() => "");
            throwProviderError(resp, retryText, providerId);
          }
        }
      }
    }

    const standardContextMatch = text.match(/maximum context length is (\d+).*?requested (\d+) output tokens.*?prompt contains (?:at least )?(\d+)\s+(?:input tokens|characters)/i);
    if (standardContextMatch && (resp.status === 400 || resp.status === 422)) {
      const limit = parseInt(standardContextMatch[1], 10);
      learnLimit(limit);
      const promptTokens = parseInt(standardContextMatch[3], 10);
      const allowedOutput = Math.max(1, limit - promptTokens);
      const currentMax = getBodyMaxTokens(body) ?? allowedOutput;
      const capped = Math.min(currentMax, allowedOutput);
      console.warn(
        `[executor] Provider 400: prompt + output exceeds context window (${limit}), capping max_tokens to ${capped}`,
      );
      setBodyMaxTokens(body, capped);
      resp = await fetchWithDeadline(url, {
        method: "POST",
        headers: freshHeaders(),
        body: JSON.stringify(body),
      });
      if (!resp.ok) text = await resp.text().catch(() => "");
    }

  // If the reasoning-param retry still returned 400/405/422 and we had tools,
  // retry WITHOUT tools — unless the error is an image rejection, which must
  // keep tools intact for the outer text-only fallback.
  if (
    !resp.ok &&
    (resp.status === 400 || resp.status === 405 || resp.status === 422) &&
    body.tools &&
    !(bodyHasImageBlocks(body.messages) && isImageRejectionError(resp.status, text))
  ) {
    delete body.tools;
    delete body.tool_choice;
    resp = await fetchWithDeadline(url, {
      method: "POST",
      headers: freshHeaders(),
      body: JSON.stringify(body),
    });
    if (resp.ok && resp.body) {
      yield { type: "tools_rejected" };
    }
  }

  if (!resp.ok || !resp.body) {
      const learnedLimit = parseProviderContextLimit(text);
      if (learnedLimit) learnLimit(learnedLimit);
      const detail = describeProviderError(resp.status, text, providerId);
      const reason = detail.message || stripHtml(text.slice(0, 500)) || resp.statusText;
      const err = new Error(`Provider returned ${resp.status}: ${reason}`);
      (err as Error & { status?: number }).status = resp.status;
      (err as Error & { responseBody?: string }).responseBody = text.slice(0, 1000);
      if (detail.message) {
        // Already translated; the raw body must not be appended on top of it.
        (err as Error & { translated?: boolean }).translated = true;
      }
      if (isPermanentProviderFailure(text)) {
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
        (err as any).retryAfterMs = retryAfterMs;
        (err as any).retryAfter = retryHeader;
      }
      console.warn(
        `[executor] upstream ${resp.status} from ${url} model=${model} body=${text.slice(0, 800)}`,
      );
      throw err;
    }
  }
  // Some provider endpoints return a JSON response even when `stream: true`
  // is set (e.g. certain models for cold-start requests). Detect
  // this by Content-Type and handle it inline to avoid silent empty responses
  // from trying to parse JSON as SSE.
  const ct = (resp.headers.get("content-type") ?? "").toLowerCase();
  if (ct && !ct.includes("text/event-stream")) {
    const fullBody = await resp.text();
    const parsed = parseNonStreamingResponse(fullBody);
    if (parsed) {
      if (parsed.thinking) yield { type: "thinking", text: parsed.thinking };
      if (parsed.content) yield { type: "content", text: parsed.content };
      if (parsed.toolCalls?.length) yield { type: "tool_calls", calls: parsed.toolCalls };
      // Surface the finish reason so truncated summaries are detectable on
      // providers that answer with plain JSON instead of SSE.
      if (parsed.finishReason) yield { type: "finish", reason: parsed.finishReason };
    }
    const usage = extractUsageFromBody(fullBody);
    if (usage) yield { type: "usage", usage };
    return;
  }
  // Content-Type is text/event-stream or absent — read as SSE.

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // While the model is still prefilling a long prompt there is no stream
  // activity to observe, so local servers get no prefill deadline (the user
  // can always Stop); once tokens flow, a bounded idle window detects a real
  // mid-generation stall.
  const prefillTimeoutMs: number | null = isLocal ? null : EXECUTOR_READ_TIMEOUT_MS;
  const generationTimeoutMs = isLocal ? EXECUTOR_LOCAL_GENERATION_IDLE_MS : EXECUTOR_GENERATION_IDLE_MS;
  let sawChunk = false;
  // Native tool-call accumulator (same scheme as the free-tier path).
  const toolCallAccumulator = new Map<
    number,
    {
      id: string;
      name: string;
      args: string;
      thought_signature?: string;
      thoughtSignature?: string;
    }
  >();
  let sawToolCalls = false;
  const thinkSplitter = new ThinkTagStreamSplitter();
  // Upstream finish_reason from the final SSE frame — surfaced so the caller
  // can distinguish budget exhaustion (`length`) from a normal stop.
  let finishReason: string | undefined;
  // Measured usage reported by the provider (last usage object seen wins).
  let openaiUsage: MeasuredUsage | undefined;
  // Track streamed deltas for Responses API output and reasoning items so
  // trailing `*.done` frames with complete item text don't duplicate already-streamed text.
  const responsesOutputDedup = createResponsesTextDedup();
  const responsesReasoningDedup = createResponsesTextDedup();
  // Diverged `*.done` frames are dropped (not duplicated); surface the count
  // once per stream so the loss is observable instead of invisible.
  const reportResponsesDedupDrops = () => {
    const dropped = responsesOutputDedup.getDroppedBytes() + responsesReasoningDedup.getDroppedBytes();
    if (dropped > 0) console.warn(`[executor] Dropped ${dropped} diverged Responses bytes to avoid duplicate prose`);
  };

  const emitAccumulatedToolCalls = () => {
    if (!sawToolCalls || toolCallAccumulator.size === 0) return null;
    const seenIds = new Set<string>();
    const calls = Array.from(toolCallAccumulator.entries())
      .sort(([a], [b]) => a - b)
      .map(([, v], idx) => {
        // Some gateways stream function calls without ids (or repeat one id
        // for parallel calls); the id only has to correlate the call with its
        // result, so synthesize a unique one when needed.
        let id = v.id?.trim() || `call_${Date.now().toString(36)}_${idx}`;
        if (seenIds.has(id)) id = `${id}_${idx}`;
        seenIds.add(id);
        return {
          id,
          name: v.name,
          arguments: v.args,
          thought_signature: v.thought_signature,
          thoughtSignature: v.thoughtSignature,
        };
      })
      .filter((c) => c.name.trim().length > 0); // some providers (e.g. puter) send empty tool_calls in every SSE response — skip those
    if (calls.length === 0) {
      sawToolCalls = false;
      return null;
    }
    return calls;
  };

  const processLine = function* (line: string): Generator<StreamChunk, boolean> {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("data:")) return false;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") {
      for (const part of thinkSplitter.flush()) {
        yield { type: part.kind, text: part.text };
      }
      if (finishReason) yield { type: "finish", reason: finishReason };
      if (openaiUsage) yield { type: "usage", usage: openaiUsage };
      reportResponsesDedupDrops();
      const calls = emitAccumulatedToolCalls();
      if (calls) yield { type: "tool_calls", calls };
      return true;
    }
    let json: any;
    try {
      json = JSON.parse(payload);
    } catch {
      return false; // malformed line — skip
    }
    // Some gateways return HTTP 200 with an SSE error
    // frame (`data: {"error": ...}`) instead of a 4xx/5xx status. Surface
    // the real reason instead of silently producing an "empty response".
    if (json?.error) {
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
        const respStatus = json.response?.status as string | undefined;
        finishReason =
          respStatus === "completed"
            ? "stop"
            : respStatus === "incomplete" && json.response?.incomplete_details?.reason === "max_output_tokens"
              ? "length"
              : (respStatus ?? "stop");
        if (json.response?.usage) {
          const usage = extractOpenAIUsage(json.response.usage);
          if (usage) openaiUsage = usage;
        }
        for (const part of thinkSplitter.flush()) {
          yield { type: part.kind, text: part.text };
        }
        const calls = emitAccumulatedToolCalls();
        if (calls) yield { type: "tool_calls", calls };
        if (openaiUsage) yield { type: "usage", usage: openaiUsage };
        yield { type: "finish", reason: finishReason ?? "stop" };
        return true;
      }
      if (json.type === "response.output_item.added" && json.item?.type === "function_call") {
        sawToolCalls = true;
        const key = typeof json.output_index === "number" ? json.output_index : toolCallAccumulator.size;
        toolCallAccumulator.set(key, {
          id: json.item.call_id ?? json.item.id ?? "",
          name: json.item.name ?? "",
          args: json.item.arguments ?? "",
        });
        return false;
      }
      if (json.type === "response.function_call_arguments.delta") {
        sawToolCalls = true;
        let target: { id: string; name: string; args: string; thought_signature?: string; thoughtSignature?: string } | undefined;
        if (typeof json.output_index === "number") target = toolCallAccumulator.get(json.output_index);
        if (!target && json.item_id) {
          for (const item of toolCallAccumulator.values()) {
            if (item.id === json.item_id) { target = item; break; }
          }
        }
        if (!target) {
          const key = typeof json.output_index === "number" ? json.output_index : toolCallAccumulator.size;
          target = { id: json.item_id ?? "", name: "", args: "" };
          toolCallAccumulator.set(key, target);
        }
        if (json.delta) target.args += json.delta;
        return false;
      }
      if (json.type === "response.function_call_arguments.done") {
        sawToolCalls = true;
        let target: { id: string; name: string; args: string; thought_signature?: string; thoughtSignature?: string } | undefined;
        if (typeof json.output_index === "number") target = toolCallAccumulator.get(json.output_index);
        if (!target && json.item_id) {
          for (const item of toolCallAccumulator.values()) {
            if (item.id === json.item_id) { target = item; break; }
          }
        }
        if (target) {
          if (json.arguments) target.args = json.arguments;
          if (json.name) target.name = json.name;
        }
        return false;
      }
      if (json.type === "response.reasoning_text.delta" && typeof json.delta === "string") {
        const key = `${json.output_index ?? ""}:${json.item_id ?? ""}`;
        responsesReasoningDedup.onDelta(key, json.delta);
        yield { type: "thinking", text: json.delta };
        return false;
      }
      if (json.type === "response.output_text.delta" && typeof json.delta === "string") {
        const key = `${json.output_index ?? ""}:${json.item_id ?? json.content_index ?? ""}`;
        responsesOutputDedup.onDelta(key, json.delta);
        yield { type: "content", text: json.delta };
        return false;
      }
      if (json.type === "response.output_text.done") {
        const text =
          (typeof json.text === "string" && json.text) ||
          (typeof json.delta === "string" && json.delta) ||
          (typeof json.output_text === "string" && json.output_text) ||
          "";
        const key = `${json.output_index ?? ""}:${json.item_id ?? json.content_index ?? ""}`;
        const remainder = responsesOutputDedup.onDone(key, text);
        if (remainder) yield { type: "content", text: remainder };
        return false;
      }
      if (json.type === "response.reasoning_text.done") {
        const text =
          (typeof json.text === "string" && json.text) ||
          (typeof json.delta === "string" && json.delta) ||
          "";
        const key = `${json.output_index ?? ""}:${json.item_id ?? ""}`;
        const remainder = responsesReasoningDedup.onDone(key, text);
        if (remainder) yield { type: "thinking", text: remainder };
        return false;
      }
      if (json.type === "response.output_item.done" && json.item?.type === "function_call" && json.item?.name) {
        sawToolCalls = true;
        const key = typeof json.output_index === "number" ? json.output_index : toolCallAccumulator.size;
        const existing = toolCallAccumulator.get(key);
        const args =
          typeof json.item.arguments === "string"
            ? json.item.arguments
            : typeof json.arguments === "string"
              ? json.arguments
              : JSON.stringify(json.item.arguments ?? json.arguments ?? {});
        if (!existing) {
          toolCallAccumulator.set(key, {
            id: json.item.call_id ?? json.item.id ?? json.item_id ?? "",
            name: json.item.name ?? json.name ?? "",
            args,
          });
        } else {
          if (!existing.name && json.item.name) existing.name = json.item.name;
          if ((!existing.args || existing.args.length === 0) && args) existing.args = args;
          if (!existing.id && (json.item.call_id ?? json.item.id)) existing.id = json.item.call_id ?? json.item.id ?? existing.id;
        }
        return false;
      }
      return false;
    }

    const finishReasonFrame = json?.choices?.[0]?.finish_reason;
    if (typeof finishReasonFrame === "string") finishReason = finishReasonFrame;
    if (json?.usage) {
      const usage = extractOpenAIUsage(json.usage);
      if (usage) openaiUsage = usage;
    }
    const delta = json?.choices?.[0]?.delta;
    if (!delta) {
      return false;
    }
    try {
      if (delta.tool_calls && delta.tool_calls.length > 0) {
        sawToolCalls = true;
        // Allocate a key that cannot collide with a sparse index set.
        const nextToolKey = () => {
          let k = 0;
          while (toolCallAccumulator.has(k)) k++;
          return k;
        };
        for (let tcIdx = 0; tcIdx < delta.tool_calls.length; tcIdx++) {
          const tc = delta.tool_calls[tcIdx];
          let key = typeof tc.index === "number" ? tc.index : tcIdx;
          let existing = toolCallAccumulator.get(key);

          // Providers that omit `index` reuse the same slot every chunk: a
          // different call id in that slot is a NEW call, not a continuation.
          if (existing && tc.id && existing.id && tc.id !== existing.id) {
            key = nextToolKey();
            existing = undefined;
          }

          if (existing && existing.name && tc.function?.name && existing.name !== tc.function.name && !tc.function.name.startsWith(existing.name) && !existing.name.startsWith(tc.function.name)) {
            key = nextToolKey();
            existing = undefined;
          }

          if (!existing) {
            existing = { id: "", name: "", args: "" };
          }

          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) {
            if (!existing.name) {
              existing.name = tc.function.name;
            } else if (tc.function.name !== existing.name && tc.function.name.startsWith(existing.name)) {
              existing.name = tc.function.name;
            } else if (tc.function.name !== existing.name && !existing.name.startsWith(tc.function.name)) {
              existing.name = tc.function.name;
            }
          }
          // `arguments` is a string per the OpenAI spec, but some gateways
          // (notably Gemini's OpenAI-compat endpoint) send a whole object.
          if (tc.function?.arguments !== undefined && tc.function?.arguments !== null) {
            existing.args +=
              typeof tc.function.arguments === "string"
                ? tc.function.arguments
                : JSON.stringify(tc.function.arguments);
          }
          if (tc.thought_signature) existing.thought_signature = tc.thought_signature;
          if (tc.thoughtSignature) existing.thoughtSignature = tc.thoughtSignature;
          if (tc.function?.thought_signature) existing.thought_signature = tc.function.thought_signature;
          if (tc.function?.thoughtSignature) existing.thoughtSignature = tc.function.thoughtSignature;
          if (tc.extra_content?.google?.thought_signature) {
            existing.thought_signature = tc.extra_content.google.thought_signature;
          }
          if (tc.extra_content?.google?.thoughtSignature) {
            existing.thoughtSignature = tc.extra_content.google.thoughtSignature;
          }
          toolCallAccumulator.set(key, existing);
        }
        return false;
      }

      const { reasoningDelta, contentDelta } = parseSseReasoningChunk(delta);
      if (reasoningDelta) {
        yield { type: "thinking", text: reasoningDelta };
      }
      if (contentDelta) {
        for (const part of thinkSplitter.push(contentDelta)) {
          yield { type: part.kind, text: part.text };
        }
      }
    } catch {
      /* ignore malformed delta */
    }
    return false;
  };

  while (true) {
    const res = await readChunkWithIdleTimeout(
      reader,
      sawChunk ? generationTimeoutMs : prefillTimeoutMs,
      signal,
    );
    const { value, done } = res;
    if (done) break;
    sawChunk = true;
    buffer += decoder.decode(value, { stream: true });
    let start = 0;
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(start, nl);
      start = nl + 1;
      const gen = processLine(line);
      while (true) {
        const step = gen.next();
        if (step.done) {
          if (step.value) return;
          break;
        }
        yield step.value;
      }
      nl = buffer.indexOf("\n", start);
    }
    if (start > 0) buffer = buffer.slice(start);
  }
  // Process any trailing line delivered without a terminating newline before EOF.
  buffer += decoder.decode();
  if (buffer.trim()) {
    const gen = processLine(buffer);
    while (true) {
      const step = gen.next();
      if (step.done) {
        if (step.value) return;
        break;
      }
      yield step.value;
    }
  }
  for (const part of thinkSplitter.flush()) {
    yield { type: part.kind, text: part.text };
  }
  reportResponsesDedupDrops();
  const calls = emitAccumulatedToolCalls();
  if (calls) {
    yield { type: "tool_calls", calls };
  }
  if (finishReason) yield { type: "finish", reason: finishReason };
  if (openaiUsage) yield { type: "usage", usage: openaiUsage };
}

const ollamaNativeRejectedHosts = new Set<string>();

/**
 * Streams Ollama's native `/api/chat` NDJSON endpoint so `options.num_ctx` is honored
 * instead of being silently clamped to 4096 by `/v1/chat/completions`.
 * Automatically falls back to `streamOpenAICompatible` if `/api/chat` returns 404/405.
 */
export async function* streamOllamaNative(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: OpenAIMessage[],
  temperature?: number,
  signal?: AbortSignal,
  plan?: ReasoningPlan,
  tools?: Array<{ type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }>,
  maxTokens?: number,
  providerId?: string,
  sessionId?: string,
  opts?: { initiator?: "user" | "agent"; hasVision?: boolean; numCtx?: number },
): AsyncGenerator<StreamChunk> {
  const normalizedBase = baseUrl.replace(/\/$/, "");
  if (ollamaNativeRejectedHosts.has(normalizedBase) || isResponsesRequired(providerId, baseUrl, model)) {
    yield* streamOpenAICompatible(baseUrl, apiKey, model, messages, temperature, signal, plan, tools, maxTokens, providerId, sessionId, opts);
    return;
  }

  const chatUrl = resolveOllamaChatUrl(baseUrl);
  const extraBody = plan?.kind === "params" ? plan.extraBody : undefined;
  const body = buildOllamaChatRequestBody({
    model,
    messages: messages as Array<Record<string, any>>,
    tools,
    temperature,
    maxTokens,
    numCtx: opts?.numCtx,
    stream: true,
    extraBody,
  });

  const headers = buildProviderHeaders({
    providerId,
    baseUrl,
    apiKey,
    sessionId,
    acceptStream: true,
    initiator: opts?.initiator,
    hasVision: opts?.hasVision,
  });

  let resp = await safeProviderFetch(chatUrl, {
    method: "POST",
    headers,
    cache: "no-store",
    body: JSON.stringify(body),
    signal,
  });

  if (resp.status === 404 || resp.status === 405) {
    ollamaNativeRejectedHosts.add(normalizedBase);
    yield* streamOpenAICompatible(baseUrl, apiKey, model, messages, temperature, signal, plan, tools, maxTokens, providerId, sessionId, opts);
    return;
  }

  let ollamaErrText: string | undefined;
  if (!resp.ok && (resp.status === 400 || resp.status === 422) && body.tools) {
    ollamaErrText = await resp.text().catch(() => "");
    if (!(bodyHasImageBlocks(body.messages) && isImageRejectionError(resp.status, ollamaErrText))) {
      delete body.tools;
      ollamaErrText = undefined;
      resp = await safeProviderFetch(chatUrl, {
        method: "POST",
        headers,
        cache: "no-store",
        body: JSON.stringify(body),
        signal,
      });
      if (resp.ok && resp.body) {
        yield { type: "tools_rejected" };
      }
    }
  }

  if (!resp.ok || !resp.body) {
    const text = ollamaErrText ?? (await resp.text().catch(() => ""));
    throwProviderError(resp, text, providerId);
  }

  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const thinkSplitter = new ThinkTagStreamSplitter();
  const collectedTools: NativeToolCall[] = [];
  let finishReason: string | undefined;
  let usage: MeasuredUsage | undefined;

  const processNdjsonLine = function* (line: string): Generator<StreamChunk> {
    const trimmed = line.trim();
    if (!trimmed) return;
    let json: any;
    try {
      json = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (json?.error) {
      throw new Error(`Provider error: ${extractUpstreamError(json.error)}`);
    }
    const msg = json?.message;
    if (msg && typeof msg === "object") {
      if (typeof msg.thinking === "string" && msg.thinking) {
        yield { type: "thinking", text: msg.thinking };
      }
      if (typeof msg.content === "string" && msg.content) {
        for (const part of thinkSplitter.push(msg.content)) {
          yield { type: part.kind, text: part.text };
        }
      }
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        for (const tc of msg.tool_calls) {
          const fnName = tc?.function?.name ?? "";
          if (!fnName) continue;
          const rawArgs = tc?.function?.arguments;
          const argsStr =
            typeof rawArgs === "string"
              ? rawArgs
              : JSON.stringify(rawArgs && typeof rawArgs === "object" ? rawArgs : {});
          collectedTools.push({
            id: typeof tc.id === "string" && tc.id ? tc.id : `call_${safeRandomUUID()}`,
            name: fnName,
            arguments: argsStr,
          });
        }
      }
    }
    if (json?.done === true) {
      if (typeof json.done_reason === "string" && json.done_reason) {
        finishReason = json.done_reason;
      } else {
        finishReason = "stop";
      }
      const promptTokens = typeof json.prompt_eval_count === "number" ? json.prompt_eval_count : undefined;
      const completionTokens = typeof json.eval_count === "number" ? json.eval_count : undefined;
      if (promptTokens !== undefined || completionTokens !== undefined) {
        usage = { promptTokens, completionTokens };
      }
    }
  };

  let sawChunk = false;
  while (true) {
    const { value, done } = await readChunkWithIdleTimeout(
      reader,
      sawChunk ? EXECUTOR_LOCAL_GENERATION_IDLE_MS : null,
      signal,
    );
    if (done) break;
    sawChunk = true;
    buffer += decoder.decode(value, { stream: true });
    let start = 0;
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(start, nl);
      start = nl + 1;
      for (const chunk of processNdjsonLine(line)) {
        yield chunk;
      }
      nl = buffer.indexOf("\n", start);
    }
    if (start > 0) buffer = buffer.slice(start);
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const chunk of processNdjsonLine(buffer)) {
      yield chunk;
    }
  }
  for (const part of thinkSplitter.flush()) {
    yield { type: part.kind, text: part.text };
  }
  if (collectedTools.length > 0) {
    yield { type: "tool_calls", calls: collectedTools };
  }
  if (finishReason) yield { type: "finish", reason: finishReason };
  if (usage) yield { type: "usage", usage };
}

const EXECUTOR_HEADERS_TIMEOUT_MS = 120_000;
const EXECUTOR_READ_TIMEOUT_MS = 120_000;
const EXECUTOR_GENERATION_IDLE_MS = 90_000;
const PROVIDER_TEST_TIMEOUT_MS = 15_000;
// After the first token, a local model that stops producing chunks for this
// long is stalled; before the first token there is no deadline at all.
const EXECUTOR_LOCAL_GENERATION_IDLE_MS = 600_000;

export async function fetchWithHeaderTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number | null,
  outerSignal?: AbortSignal,
  label?: string,
): Promise<Response> {
  if (!timeoutMs || timeoutMs <= 0) {
    return safeProviderFetch(url, { ...init, signal: outerSignal });
  }
  const ac = new AbortController();
  let timedOut = false;
  let onOuterAbort: (() => void) | undefined;
  if (outerSignal) {
    if (outerSignal.aborted) {
      throw new Error("Aborted");
    }
    onOuterAbort = () => ac.abort();
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  try {
    return await safeProviderFetch(url, { ...init, signal: ac.signal });
  } catch (err) {
    if (timedOut) {
      const target = label ? ` for ${label}` : "";
      throw new Error(
        `Provider headers timeout: no response${target} after ${Math.round(timeoutMs / 1000)}s. The upstream model may be overloaded or unavailable.`,
      );
    }
    if (outerSignal?.aborted) {
      throw new Error("Aborted");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (outerSignal && onOuterAbort) {
      outerSignal.removeEventListener("abort", onOuterAbort);
    }
  }
}

async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number | null,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal?.aborted) {
    await reader.cancel().catch(() => {});
    throw new Error("Aborted");
  }
  let timeoutId: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const guards: Promise<never>[] = [];
  if (timeoutMs && timeoutMs > 0) {
    guards.push(
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(
            new Error(
              `Stream idle timeout: no chunk received for ${Math.round(timeoutMs / 1000)}s.`,
            ),
          );
          void reader.cancel().catch(() => {});
        }, timeoutMs);
      }),
    );
  }
  if (signal) {
    guards.push(
      new Promise<never>((_, reject) => {
        onAbort = () => {
          if (timeoutId) clearTimeout(timeoutId);
          reject(new Error("Aborted"));
          void reader.cancel().catch(() => {});
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }
  try {
    return await (guards.length > 0 ? Promise.race([reader.read(), ...guards]) : reader.read());
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Converts LoadedMessage history to strict alternating Anthropic messages with tool_use and tool_result blocks. */
export function toAnthropicMessages(
  history: LoadedMessage[],
  imageData?: ResolvedImageData,
  supportsVision?: boolean,
  toolImages?: Map<string, ToolVisionImage[]>,
): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];

  // Track tool_use IDs that have been EMITTED in an assistant message in
  // `out` so far. A `tool_result` block may only be appended AFTER its
  // corresponding `tool_use` block has been pushed in a preceding
  // assistant message — otherwise Anthropic rejects with "tool role
  // message without a previous assistant message with a tool call".
  const emittedToolUseIds = new Set<string>();
  // Segment-ordered emission consumes tool results inline (per step).
  const anthropicToolResultById = new Map<string, LoadedMessage>();
  for (const m of history) {
    if (m.role === "tool" && m.toolCallId && !anthropicToolResultById.has(m.toolCallId)) {
      anthropicToolResultById.set(m.toolCallId, m);
    }
  }
  const emittedAnthropicResults = new Set<string>();

  for (const m of history) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      if (m.toolCallId && emittedAnthropicResults.has(m.toolCallId)) {
        continue;
      }
      // Only emit a tool result if a matching tool_use has already been
      // pushed in the output sequence.
      if (!m.toolCallId || !emittedToolUseIds.has(m.toolCallId)) {
        continue; // Skip orphan, pre-order, or unmatched tool result
      }
      const shots = supportsVision && toolImages && m.toolCallId ? toolImages.get(m.toolCallId) : undefined;
      out.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: m.toolCallId ?? "",
            content:
              shots && shots.length > 0
                ? [
                    { type: "text", text: withTimeMarker(m.content, m.createdAt) },
                    ...shots.map((shot) => ({
                      type: "image" as const,
                      source: { type: "base64" as const, media_type: shot.mediaType, data: shot.base64 },
                    })),
                  ]
                : withTimeMarker(m.content, m.createdAt),
          },
        ],
      });
      continue;
    }
    if (m.role === "assistant") {
      // Segment-ordered emission (parity with the OpenAI builder): replay
      // each step as its own assistant message — thinking block(s) first
      // (signature paired per segment), text, tool_use — followed by a
      // user tool_result message for that step's calls.
      const asegs = m.segments;
      const asegReferencedIds = asegs
        ? new Set(asegs.filter((s) => s.kind === "tool_call").map((s) => s.toolCallId))
        : new Set<string>();
      const aHasUnreferencedFulfilledCall =
        !!m.toolCalls &&
        m.toolCalls.some(
          (tc) => tc?.id && anthropicToolResultById.has(tc.id) && !asegReferencedIds.has(tc.id),
        );
      if (
        asegs &&
        !aHasUnreferencedFulfilledCall &&
        asegs.some((s) => s.kind === "tool_call") &&
        m.toolCalls &&
        m.toolCalls.length > 0
      ) {
        const acallById = new Map(m.toolCalls.filter((tc) => tc?.id).map((tc) => [tc.id, tc]));
        let aEmittedAny = false;
        const emitAChunk = (
          text: string,
          calls: ToolCall[],
          thinkSegs: NonNullable<LoadedMessage["segments"]>,
          allowTextOnly = false,
        ): boolean => {
          const earlyValid = calls.filter((tc) => tc?.id && anthropicToolResultById.has(tc.id));
          if (earlyValid.length === 0 && !allowTextOnly) return false;
          const blocks: AnthropicContentBlock[] = [];
          let unsignedThink = "";
          for (const ts of thinkSegs) {
            const sig = ts.thoughtSignature || ts.signature;
            if (sig && ts.content) {
              if (unsignedThink) {
                blocks.push({ type: "text", text: `<thinking>${unsignedThink}</thinking>` });
                unsignedThink = "";
              }
              blocks.push({ type: "thinking", thinking: ts.content, signature: sig } as unknown as AnthropicContentBlock);
            } else if (ts.content) {
              unsignedThink += ts.content;
            }
          }
          if (unsignedThink) blocks.push({ type: "text", text: `<thinking>${unsignedThink}</thinking>` });
          if (text) blocks.push({ type: "text", text });
          const validCalls = calls.filter((tc) => tc.id && anthropicToolResultById.has(tc.id));
          for (const tc of validCalls) {
            if (tc.id) emittedToolUseIds.add(tc.id);
            blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args });
          }
          if (blocks.length === 0) return false;
          out.push({ role: "assistant", content: blocks });
          aEmittedAny = true;
          if (validCalls.length > 0) {
            const resultBlocks: AnthropicContentBlock[] = [];
            for (const tc of validCalls) {
              if (!tc.id || emittedAnthropicResults.has(tc.id)) continue;
              const res = anthropicToolResultById.get(tc.id);
              if (!res) continue;
              emittedAnthropicResults.add(tc.id);
              const shots = supportsVision && toolImages ? toolImages.get(tc.id) : undefined;
              resultBlocks.push({
                type: "tool_result",
                tool_use_id: tc.id,
                content:
                  shots && shots.length > 0
                    ? [
                        { type: "text", text: withTimeMarker(res.content, res.createdAt) },
                        ...shots.map((shot) => ({
                          type: "image" as const,
                          source: { type: "base64" as const, media_type: shot.mediaType, data: shot.base64 },
                        })),
                      ]
                    : withTimeMarker(res.content, res.createdAt),
              });
            }
            if (resultBlocks.length > 0) out.push({ role: "user", content: resultBlocks });
          }
          return true;
        };
        let thinkSegs: NonNullable<LoadedMessage["segments"]> = [];
        let pendingText = "";
        for (let si = 0; si < asegs.length; si++) {
          const seg = asegs[si];
          if (seg.kind === "thinking") {
            thinkSegs.push(seg);
          } else if (seg.kind === "text") {
            pendingText += seg.content ?? "";
          } else if (seg.kind === "tool_call") {
            const run: ToolCall[] = [];
            while (si < asegs.length && asegs[si].kind === "tool_call") {
              const tcId = asegs[si].toolCallId;
              const tc = tcId ? acallById.get(tcId) : undefined;
              if (tc) run.push(tc);
              si++;
            }
            si--;
            if (emitAChunk(pendingText, run, thinkSegs)) {
              thinkSegs = [];
              pendingText = "";
            }
          }
        }
        if (pendingText || thinkSegs.length > 0) emitAChunk(pendingText, [], thinkSegs, true);
        if (aEmittedAny) continue;
      }
      const blocks: AnthropicContentBlock[] = [];
      // Signed thinking blocks replay only — an unsigned <thinking> text
      // block would re-serialize stale reasoning into the visible answer on
      // every subsequent request (and models then re-derive the same
      // reasoning each iteration). Unsigned history reasoning is dropped.
      const thinkText = typeof m.latestThinking === "string" ? m.latestThinking : m.thinking;
      if (thinkText && thinkText.trim()) {
        const legacySig =
          m && typeof m === "object" && typeof (m as unknown as Record<string, unknown>).thought_signature === "string"
            ? String((m as unknown as Record<string, unknown>).thought_signature)
            : undefined;
        // With segments present, only a segment-paired signature may be
        // used (mapHistory guarantees pairing); tool-call signatures belong
        // to their own calls and must not label this thinking text.
        const sig = m.segments
          ? m.thoughtSignature
          : m.thoughtSignature ||
            m.toolCalls?.[0]?.thoughtSignature ||
            m.toolCalls?.[0]?.thought_signature ||
            legacySig;
        // No valid signature → drop the reasoning entirely (see comment above).
        if (sig) {
          blocks.push(
            { type: "thinking", thinking: thinkText, signature: sig } as unknown as AnthropicContentBlock,
          );
        }
      }
      if (m.content) {
        blocks.push({ type: "text", text: m.content });
      }
      if (m.toolCalls && m.toolCalls.length > 0) {
        // Never emit a tool_use the following tool_result can't answer.
        for (const tc of m.toolCalls) {
          if (!tc?.id || !anthropicToolResultById.has(tc.id)) continue;
          emittedToolUseIds.add(tc.id);
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: tc.args,
          });
        }
      }
      if (blocks.length > 0) {
        out.push({ role: "assistant", content: blocks });
      }
      continue;
    }
    if (m.role === "user") {
      // Build content blocks with optional image data
      let blocks: AnthropicContentBlock[] | undefined;
      if (supportsVision && imageData && imageData.size > 0 && m.attachments) {
        try {
          const atts = JSON.parse(m.attachments) as Array<{ id: string; type: string }>;
          const imgAtts = atts.filter((a) => a.type.startsWith("image/"));
          if (imgAtts.length > 0) {
            const resolvedBlocks: AnthropicContentBlock[] = [];
            for (const ia of imgAtts) {
              const img = imageData.get(ia.id);
              if (img) {
                resolvedBlocks.push({
                  type: "image",
                  source: { type: "base64", media_type: img.mediaType, data: img.base64 },
                });
              }
            }
            if (resolvedBlocks.length > 0) {
              blocks = [];
              if (m.content?.trim()) {
                blocks.push({ type: "text", text: withTimeMarker(m.content, m.createdAt) });
              }
              blocks.push(...resolvedBlocks);
            }
          }
        } catch { /* fall through */ }
      }
      if (blocks && blocks.length > 0) {
        // Merge with previous user message if consecutive
        const prev = out[out.length - 1];
        if (prev && prev.role === "user") {
          if (Array.isArray(prev.content)) {
            prev.content.push(...blocks);
          } else {
            prev.content = [{ type: "text", text: prev.content as string }, ...blocks];
          }
        } else {
          out.push({ role: "user", content: blocks });
        }
      } else {
        // Merge consecutive same-role text messages
        const userText = withTimeMarker(m.content, m.createdAt);
        const prev = out[out.length - 1];
        if (prev && prev.role === "user") {
          if (typeof prev.content === "string") {
            prev.content = prev.content + "\n\n" + userText;
          } else if (Array.isArray(prev.content)) {
            prev.content.push({ type: "text", text: userText });
          }
        } else {
          out.push({ role: "user", content: userText });
        }
      }
    }
  }

  // Prefix caching: mark the final block ephemeral so the whole conversation
  // prefix is cached for the next iteration (system + tools already carry
  // breakpoints; Anthropic allows four). This is the dominant input-cost and
  // time-to-first-token factor on long BYOK Anthropic histories.
  const lastMsg = out[out.length - 1];
  if (lastMsg) {
    if (Array.isArray(lastMsg.content) && lastMsg.content.length > 0) {
      const lastBlock = lastMsg.content[lastMsg.content.length - 1] as {
        type?: string;
        cache_control?: unknown;
      };
      if (
        lastBlock &&
        typeof lastBlock === "object" &&
        (lastBlock.type === "text" || lastBlock.type === "image" || lastBlock.type === "tool_result") &&
        !lastBlock.cache_control
      ) {
        lastBlock.cache_control = { type: "ephemeral" };
      }
    } else if (typeof lastMsg.content === "string" && lastMsg.content) {
      lastMsg.content = [
        { type: "text", text: lastMsg.content, cache_control: { type: "ephemeral" } },
      ] as unknown as AnthropicMessage["content"];
    }
  }
  return out;
}

/** Looks up max output tokens for a model from the provider model catalog or registry. */
async function getModelMaxOutput(
  userId: string,
  provider: ProviderId,
  model: string,
): Promise<number | undefined> {
  try {
    const row = await db.providerKey.findUnique({
      where: { userId_provider: { userId, provider } },
    });
    if (row?.models) {
      const parsed: unknown = JSON.parse(row.models);
      if (Array.isArray(parsed)) {
        const entry = parsed.find(
          (m: unknown) =>
            m && typeof m === "object" && "id" in m && (m as { id: string }).id === model,
        );
        if (
          entry &&
          typeof entry === "object" &&
          "maxOutput" in entry &&
          typeof (entry as { maxOutput: number }).maxOutput === "number"
        ) {
          const maxOut = (entry as { maxOutput: number }).maxOutput;
          const ctx = typeof (entry as { contextWindow?: number }).contextWindow === "number"
            ? (entry as { contextWindow: number }).contextWindow
            : undefined;
          if (ctx === undefined || maxOut < ctx) {
            return maxOut;
          }
        }
      }
    }
  } catch {
    /* fall through */
  }

  const reg = await peekModelInRegistry(model, provider, { core: true });
  if (reg?.maxOutput !== undefined) {
    if (reg.contextWindow === undefined || reg.maxOutput < reg.contextWindow) {
      return reg.maxOutput;
    }
  }

  return undefined;
}

/** Endpoints that rejected the Anthropic compaction beta; skip it for them. */
const anthropicCompactionUnsupported = new Set<string>();

export async function* streamAnthropic(  baseUrl: string,
  apiKey: string,
  model: string,
  systemPrompt: string,
  history: LoadedMessage[],
  temperature?: number,
  signal?: AbortSignal,
  tools?: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>,
  maxTokens?: number,
  plan?: ReasoningPlan,
  imageData?: ResolvedImageData,
  toolImages?: Map<string, ToolVisionImage[]>,
  nativeCompaction?: { trigger?: number; instructions?: string; pauseAfter?: boolean },
): AsyncGenerator<StreamChunk> {
  const normalizedBase = baseUrl.replace(/\/$/, "");
  const url = normalizedBase.endsWith("/v1")
    ? `${normalizedBase}/messages`
    : `${normalizedBase}/v1/messages`;
  const supportsVision = modelSupportsVision("anthropic", model);
  const messages = toAnthropicMessages(history, imageData, supportsVision, toolImages);
  const body: Record<string, unknown> = {
    model,
    system: [
      {
        type: "text",
        text: systemPrompt,
        cache_control: { type: "ephemeral" },
      },
    ],
    messages,
    max_tokens: maxTokens ?? ANTHROPIC_SDK_DEFAULT_MAX_TOKENS,
    stream: true,
  };

  // Server-side compaction (beta `compact-2026-01-12`): the provider summarizes
  // older turns itself and returns a `compaction` block. Used for the summary
  // call only; the main loop keeps its own window.
  const ANTHROPIC_COMPACTION_BETA = "compact-2026-01-12";
  let compactionRequested = Boolean(nativeCompaction) && !anthropicCompactionUnsupported.has(normalizedBase);
  if (nativeCompaction) {
    body.context_management = {
      edits: [
        {
          type: "compact_20260112",
          ...(nativeCompaction.trigger !== undefined ? { trigger: nativeCompaction.trigger } : {}),
          ...(nativeCompaction.instructions ? { instructions: nativeCompaction.instructions } : {}),
          ...(nativeCompaction.pauseAfter ? { pause_after_compaction: true } : {}),
        },
      ],
    };
  }

  if (temperature !== undefined) {
    body.temperature = temperature;
  }
  if (plan?.kind === "params") {
    Object.assign(body, plan.params);
    if (plan.extraBody && Object.keys(plan.extraBody).length > 0) {
      for (const [key, value] of Object.entries(plan.extraBody)) {
        if (
          value && typeof value === "object" && !Array.isArray(value) &&
          body[key] && typeof body[key] === "object" && !Array.isArray(body[key])
        ) {
          Object.assign(body[key] as Record<string, unknown>, value as Record<string, unknown>);
        } else {
          body[key] = value;
        }
      }
    }
  }
  if (tools && tools.length > 0) {
    // Add cache_control to the last tool definition so all tools are cached together
    const cachedTools = tools.map((t, idx) =>
      idx === tools.length - 1
        ? { ...t, cache_control: { type: "ephemeral" } }
        : t,
    );
    body.tools = cachedTools;
  }
  const betaHeaderFor = (compaction: boolean) =>
    compaction
      ? `prompt-caching-2024-07-25,${ANTHROPIC_COMPACTION_BETA}`
      : "prompt-caching-2024-07-25";
  const callAnthropic = () =>
    fetchWithHeaderTimeout(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": betaHeaderFor(compactionRequested),
        },
        body: JSON.stringify(body),
      },
      isLocalProvider("anthropic", baseUrl) ? null : EXECUTOR_HEADERS_TIMEOUT_MS,
      signal,
      model,
    );
  let resp = await callAnthropic();
  // Retry once without the optional fields a gateway may reject: native
  // compaction (older API/beta) and tools (some models refuse definitions).
  let anthropicErrText: string | undefined;
  if (!resp.ok && (resp.status === 400 || resp.status === 405 || resp.status === 422)) {
    anthropicErrText = await resp.text().catch(() => "");
    if (!(bodyHasImageBlocks(body.messages) && isImageRejectionError(resp.status, anthropicErrText))) {
      const droppedTools = Boolean(body.tools);
      const droppedCompaction = Boolean(body.context_management);
      if (droppedCompaction) {
        delete body.context_management;
        compactionRequested = false;
        anthropicCompactionUnsupported.add(normalizedBase);
      }
      if (droppedTools) delete body.tools;
      if (droppedTools || droppedCompaction) {
        anthropicErrText = undefined;
        resp = await callAnthropic();
        if (resp.ok && resp.body && droppedTools) {
          yield { type: "tools_rejected" };
        }
      }
    }
  }
  if (!resp.ok || !resp.body) {
    const text = anthropicErrText ?? (await resp.text().catch(() => ""));
    const err = new Error(
      `Anthropic returned ${resp.status}: ${stripHtml(text.slice(0, 500)) || resp.statusText}`,
    );
    (err as Error & { status?: number }).status = resp.status;
    const contextLimit = parseProviderContextLimit(text);
    if (contextLimit) (err as Error & { contextWindowLimit?: number }).contextWindowLimit = contextLimit;
    const retryHeader =
      resp.headers.get("retry-after") ||
      resp.headers.get("x-ratelimit-reset") ||
      resp.headers.get("ratelimit-reset") ||
      resp.headers.get("x-ratelimit-reset-requests") ||
      resp.headers.get("x-ratelimit-reset-tokens");
    const retryAfterMs = parseRetryHeader(retryHeader);
    if (retryAfterMs !== null) {
      (err as any).retryAfterMs = retryAfterMs;
      (err as any).retryAfter = retryHeader;
    }
    throw err;
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // Anthropic streams tool_use as content_block_start → content_block_delta
  // (input_json_delta) → content_block_stop. We accumulate the partial JSON
  // per tool_use id and yield a `tool_calls` event at the end.
  interface PendingToolUse {
    id: string;
    name: string;
    inputJson: string;
  }
  const pendingTools = new Map<number, PendingToolUse>();
  const completedTools: NativeToolCall[] = [];
  // Server-side compaction arrives as its own content block; accumulate its
  // text so the summary call can use it.
  const pendingCompaction = new Map<number, string>();
  // Measured usage: input + cache counts arrive on `message_start`, the
  // cumulative output count on `message_delta` (per the Anthropic streaming
  // spec). Merged and yielded once at stream end.
  let anthropicUsage: MeasuredUsage | undefined;
  let stopReason: string | undefined;
  let streamError: (Error & { status?: number; statuslessUpstream?: boolean }) | null = null;

  while (true) {
    const { value, done } = await readChunkWithIdleTimeout(reader, EXECUTOR_READ_TIMEOUT_MS, signal);
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      try {
        const json = JSON.parse(payload);
        if (json.type === "error") {
          // Mid-stream error frame (overloaded/rate-limit): record and throw
          // after the loop so the retry ladder sees the real status instead
          // of an empty response. (Thrown inside this try it would be swallowed.)
          const err = new Error(`Anthropic error: ${extractUpstreamError(json.error ?? json)}`) as Error & {
            status?: number;
            statuslessUpstream?: boolean;
          };
          if (typeof json.error?.status === "number") err.status = json.error.status;
          else if (json.error?.type === "overloaded_error") err.status = 529;
          else if (json.error?.type === "rate_limit_error") err.status = 429;
          else err.statuslessUpstream = true;
          streamError = err;
          break;
        }
        if (json.type === "message_start" && json.message?.usage) {
          const usage = extractAnthropicUsage(json.message.usage);
          if (usage) anthropicUsage = { ...anthropicUsage, ...usage };
        } else if (json.type === "message_delta") {
          // stop_reason drives length-continuation upstream ("max_tokens" →
          // "length"); without it truncated Anthropic replies look complete.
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
          pendingTools.set(json.index, {
            id: json.content_block.id,
            name: json.content_block.name,
            inputJson: "",
          });
        } else if (json.type === "content_block_start" && json.content_block?.type === "compaction") {
          pendingCompaction.set(
            json.index,
            typeof json.content_block.content === "string" ? json.content_block.content : "",
          );
        } else if (json.type === "content_block_delta") {
          if (pendingCompaction.has(json.index)) {
            const piece =
              typeof json.delta?.content === "string"
                ? json.delta.content
                : typeof json.delta?.text === "string"
                  ? json.delta.text
                  : "";
            if (piece) {
              pendingCompaction.set(json.index, (pendingCompaction.get(json.index) ?? "") + piece);
            }
          } else if (json.delta?.type === "text_delta" && json.delta?.text) {
            yield { type: "content", text: json.delta.text as string };
          } else if (json.delta?.type === "input_json_delta" && json.delta?.partial_json) {
            const pt = pendingTools.get(json.index);
            if (pt) pt.inputJson += json.delta.partial_json;
          } else if (json.delta?.type === "thinking_delta" && json.delta?.thinking) {
            yield { type: "thinking", text: json.delta.thinking as string };
          } else if (json.delta?.type === "signature_delta" && json.delta?.signature) {
            yield { type: "signature", signature: json.delta.signature as string };
          }
        } else if (json.type === "content_block_stop") {
          const compacted = pendingCompaction.get(json.index);
          if (compacted !== undefined) {
            pendingCompaction.delete(json.index);
            if (compacted.trim()) {
              yield { type: "native_compaction", text: compacted };
            }
          }
          const pt = pendingTools.get(json.index);
          if (pt) {
            completedTools.push({
              id: pt.id,
              name: pt.name,
              arguments: pt.inputJson || "{}",
            });
            pendingTools.delete(json.index);
          }
        }
      } catch {
        /* ignore */
      }
    }
    if (streamError) break;
  }
  if (streamError) throw streamError;
  if (stopReason) {
    yield { type: "finish", reason: stopReason };
  }
  if (completedTools.length > 0) {
    yield { type: "tool_calls", calls: completedTools };
  }
  if (anthropicUsage) {
    yield { type: "usage", usage: anthropicUsage };
  }
}

// Credentials resolve through resolveProviderAuth() in provider-auth.ts.

/** Reads user per-model thinking-level config and reasoning capabilities. */

// Sequential tool execution per iteration with per-resource locks across concurrent loops.

/** Handles slash commands (/clear, /compact, /agent, /model, /help) with early confirmation response. */
async function handleCommand(opts: {
  user: { id: string };
  conversationId: string;
  command: { command: string; args: string; raw: string };
  req: ChatRequest;
  emit: (event: ChatStreamEvent) => void;
  startedAt: number;
  contextConfig: Partial<ContextConfig>;
  systemPrompt?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const { user, conversationId, command, req, emit, startedAt, contextConfig, systemPrompt, signal } = opts;

  // Persist the user's command row first, mirroring the normal turn path:
  // the client appends an optimistic bubble with `req.messageId` and the
  // end-of-stream refresh replaces local state with server rows, so without
  // a server row the bubble vanishes when the turn ends. `/compact` excludes
  // this row from its window below; `/clear` deletes it with the history.
  let persistedUserId: string | undefined;
  if (req.autoWake !== true) {
    if (req.editMessageId) {
      persistedUserId = req.editMessageId;
      try {
        await db.message.update({
          where: { id: req.editMessageId },
          data: { content: req.message },
        });
      } catch {
        await db.message
          .create({
            data: { id: req.editMessageId, conversationId, role: "user", content: req.message },
          })
          .catch(() => {});
      }
    } else {
      persistedUserId = req.messageId ?? safeRandomUUID();
      try {
        await db.message.create({
          data: { id: persistedUserId, conversationId, role: "user", content: req.message },
        });
      } catch (err) {
        const e = err as { code?: string };
        if (e?.code === "P2002" && req.messageId) {
          const existing = await db.message.findUnique({ where: { id: req.messageId } });
          if (!existing) throw err;
          if (existing.conversationId !== conversationId) {
            emit({ type: "error", message: "Message belongs to another conversation.", code: "CONFLICT" });
            return;
          }
        } else {
          throw err;
        }
      }
    }
  }

  // Create an assistant message bubble for the confirmation.
  const cmdMsg = await db.message.create({
    data: {
      conversationId,
      role: "assistant",
      content: "",
      provider: req.provider,
      model: req.model,
    },
  });
  emit({ type: "start", messageId: cmdMsg.id });

  let confirmation: string;
  switch (command.command) {
    case "clear": {
      // Delete ALL messages in the conversation (except the confirmation itself).
      await db.message.deleteMany({
        where: {
          conversationId,
          id: { not: cmdMsg.id },
        },
      });
      confirmation = "🗑️ Conversation cleared.";
      break;
    }
    case "compact": {
      const allMessages = await db.message.findMany({
        where: { conversationId },
        orderBy: { createdAt: "asc" },
      });
      // Same planning pipeline as auto-compact: applyCompactionWindow keeps
      // [anchor, latest marker, recent…]; planCompactionCut sizes the marker
      // into the tail budget and anchors incrementally on its text.
      const window = applyCompactionWindow(allMessages).filter(
        (m) => m.id !== cmdMsg.id && m.id !== persistedUserId,
      );

      const conv = await db.conversation.findUnique({ where: { id: conversationId } }).catch(() => null);
      const summaryProvider = conv?.provider ?? req.provider;
      const summaryModel = conv?.model ?? req.model;

      const convWindow = (await getModelContextWindow(user.id, summaryProvider as ProviderId, summaryModel)) || undefined;
      const estimate = (m: (typeof window)[number]): number =>
        estimateMessageTokens(
          {
            role: m.role,
            content: m.content,
            toolCalls: m.toolCalls as any,
            thinking: m.thinking,
            latestThinking: (m as unknown as { latestThinking?: string }).latestThinking,
            attachments: m.attachments as any,
            createdAt: m.createdAt,
          },
          summaryModel,
        );
      const historyEst = window
        .filter((m) => !isCompactionMarker(m.content))
        .reduce((s, m) => s + estimate(m), 0);
      const preserveBudget =
        resolveEffectiveMaxInputBudget({ contextWindow: convWindow, contextConfig }) !== undefined
          ? resolvePreserveRecentBudget(
              resolveEffectiveMaxInputBudget({ contextWindow: convWindow, contextConfig }) ?? convWindow ?? 0,
            )
          : Math.round(historyEst * PRESERVE_RECENT_RATIO);
      const plan = planCompactionCut(window, preserveBudget, {
        tailTurns: contextConfig.tailTurns ?? DEFAULT_CONTEXT_CONFIG.tailTurns,
        estimate,
      });
      const summarizeTarget = plan.droppedMsgs;
      if (plan.cutIndex <= 0 || summarizeTarget.length < 2) {
        confirmation =
          plan.tailStart === null
            ? "🗜️ The most recent turn alone exceeds the context budget — nothing to compact."
            : "🗜️ Conversation fits within its preserved window — nothing to compact.";
        break;
      }

      const originalTokenEst = summarizeTarget.reduce((s, m) => s + estimate(m), 0);

      const compactionId = safeRandomUUID();
      // `/compact <focus>` steers what the summarizer must retain — the same
      // escape hatch top-tier IDEs expose, instead of one fixed template.
      const compactFocus = command.args.trim();

      // Auto-compact parity: swap in a background-precomputed summary when it
      // covers exactly this prefix (skipped with a focus — the held summary
      // was built without it); abort any stale held work either way.
      let summaryText = "";
      const held = heldCompactions.get(conversationId);
      if (!compactFocus && held?.key === compactionPrefixKey(window, plan.cutIndex)) {
        summaryText = (await held.promise).trim();
        heldCompactions.delete(conversationId);
      } else if (held) {
        held.abort.abort();
        heldCompactions.delete(conversationId);
      }
      if (!summaryText) {
        const summaryResult = await summarizeTranscript({
          userId: user.id,
          provider: summaryProvider,
          model: summaryModel,
          messages: summarizeTarget,
          previousSummary: plan.previousSummary,
          maxPromptTokens:
            resolveEffectiveMaxInputBudget({ contextWindow: convWindow, contextConfig }) ?? convWindow ?? historyEst,
          via: "command",
          contextWindow: convWindow,
          contextConfig,
          compactionId,
          tokensBefore: plan.tokensBefore,
          signal,
          emit,
          numCtx: summaryProvider === "ollama" ? convWindow : undefined,
          buildPrompt: (transcript) =>
            buildCompactionPrompt({
              transcript,
              previousSummary: plan.previousSummary,
              ...(compactFocus ? { instructions: compactFocus } : {}),
            }),
        });
        summaryText = summaryResult.summaryText;
      }
      if (!summaryText) {
        confirmation = "🗜️ Compaction aborted or produced no summary.";
        break;
      }
      const tailTokens = window
        .slice(plan.cutIndex)
        .reduce((s, m) => s + estimate(m), 0);
      // The anchor row stays verbatim in the window alongside the new summary
      // (auto-compact accounting parity).
      const anchorTokens =
        window[0] && !isCompactionMarker(window[0].content) ? estimate(window[0]) : 0;
      const usableBudget =
        resolveEffectiveMaxInputBudget({ contextWindow: convWindow, contextConfig }) ??
        convWindow ??
        Math.max(historyEst, originalTokenEst);
      const systemTokensEst = systemPrompt ? estimateTokens(systemPrompt, summaryModel) : 0;
      const retainedBudget = resolveRetainedFilesTokenBudget({
        usableInputBudget: usableBudget,
        summaryTokens: estimateTokens(formatCompactionSummaryContent(summaryText), summaryModel),
        preservedTailTokens: tailTokens,
        systemTokens: systemTokensEst,
        anchorTokens,
      });
      const retained = buildRetainedFilesBlock(window, {
        maxTokens: retainedBudget,
        model: summaryModel,
        tailStartIndex: plan.cutIndex,
      });
      const summaryContent = formatCompactionSummaryContent(summaryText, retained.block);
      const summaryTokenEst = estimateMessageTokens(
        { role: "user", content: summaryContent },
        summaryModel,
      );

      // Insert the summary as a user message (NOT delete old messages — they remain for history/undo).
      // The summary is created when the compaction ends at its real chronological place.
      const summaryCreatedAt = new Date();
      const created = await db.message.create({
        data: {
          conversationId,
          role: "user",
          content: summaryContent,
          provider: req.provider,
          model: req.model,
          promptTokens: summaryTokenEst,
          createdAt: summaryCreatedAt,
        },
      });

      // No confirmation bubble - the compacted summary row (and the status
      // bar ring) are the feedback, mirroring the auto-compact path.
      confirmation = "";
      // Drop the empty confirmation row so server truth stays clean.
      await db.message.delete({ where: { id: cmdMsg.id } }).catch(() => {});
      // Emit compaction_done so the streaming compaction UI, the summary
      // row, and the context ring update.
      const postCompactTokens = anchorTokens + summaryTokenEst + tailTokens;
      const summaryMsgPayload = {
        id: created.id,
        role: "user" as const,
        content: created.content,
        createdAt: created.createdAt.toISOString(),
      };
      emit({
        type: "compaction_done",
        compactionId,
        via: "command",
        dropped: summarizeTarget.length - 1,
        keptTokens: postCompactTokens,
        activePromptTokens: systemTokensEst + postCompactTokens,
        tokensBefore: plan.tokensBefore,
        tokensAfter: postCompactTokens,
        summaryMessage: summaryMsgPayload,
      });
      break;
    }
    case "agent": {
      const name = command.args.trim().replace(/^["']|["']$/g, "").toLowerCase();
      if (!name) {
        confirmation = "Usage: `/agent <name>`";
        break;
      }
      const allPresets = await db.agentPreset.findMany({
        where: {
          OR: [{ isBuiltin: true }, { userId: user.id }],
        },
      });
      const preset = allPresets.find(
        (p) =>
          p.name.toLowerCase() === name ||
          p.name.toLowerCase().replace(/[^a-z0-9]/g, "") === name.replace(/[^a-z0-9]/g, "") ||
          p.name.toLowerCase().includes(name) ||
          name.includes(p.name.toLowerCase()),
      );
      if (!preset) {
        confirmation = `Agent preset \`${command.args}\` not found. Available presets: ${allPresets.map((p) => `\`${p.name}\``).join(", ")}`;
      } else {
        await db.conversation.update({
          where: { id: conversationId },
          data: {
            systemPrompt: preset.systemPrompt,
            provider: preset.provider,
            model: preset.model,
          },
        });
        confirmation = `🤖 Switched to agent: **${preset.name}**.`;
      }
      break;
    }
    case "model": {
      const arg = command.args.trim();
      const mm = /^([a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)?)\/(.+)$/.exec(arg);
      if (!mm) {
        confirmation =
          "Usage: `/model <provider>/<model>`  (e.g. `/model github-copilot/gpt-4o`)";
        break;
      }
      const provider = mm[1].toLowerCase() as ProviderId;
      const model = mm[2].trim();
      if (!(getProvider(provider) ?? PROVIDERS[provider as keyof typeof PROVIDERS])) {
        confirmation = `Unknown provider: \`${provider}\`.`;
        break;
      }
      if (!model || model.length > 120) {
        confirmation = "Invalid model name.";
        break;
      }
      await db.conversation.update({
        where: { id: conversationId },
        data: { provider, model },
      });
      confirmation = `🔄 Switched to model: **${provider}/${model}**.`;
      // Tell the client to refresh its conversation row and re-sync the
      // active selection (provider/model/mode) so the status bar indicator
      // and model selector don't go stale.
      emit({ type: "ui_action", action: "sync_selection" });
      break;
    }
    case "mode": {
      const target = command.args.trim().toLowerCase();
      if (target !== "agent" && target !== "architect" && target !== "chat") {
        confirmation =
          "Usage: `/mode <agent|architect|chat>`\n- `agent` — autonomous tools & edits\n- `architect` — read-only planning & inspection\n- `chat` — conversation only (tools disabled)";
        break;
      }
      await db.conversation.update({
        where: { id: conversationId },
        data: { mode: target },
      });
      confirmation = `Switched mode to **${target}**.`;
      emit({ type: "ui_action", action: "sync_selection" });
      break;
    }
    case "git": {
      const ws =
        (await getActiveWorkspace(user.id)) ??
        (await ensureDefaultWorkspace(user.id).catch(() => null));
      if (!ws?.rootDir) {
        confirmation = "No active workspace.";
        break;
      }
      try {
        const st = await gitStatus(ws.rootDir);
        const branchLine = `**${st.branch || "(detached)"}**${st.ahead ? ` · ahead ${st.ahead}` : ""}${st.behind ? ` · behind ${st.behind}` : ""}`;
        const section = (label: string, items: Array<{ path: string }>) =>
          items.length > 0
            ? `\n\n**${label} (${items.length})**\n${items
                .slice(0, 20)
                .map((f) => `- \`${f.path}\``)
                .join("\n")}${items.length > 20 ? `\n- … +${items.length - 20} more` : ""}`
            : "";
        const clean =
          st.staged.length === 0 && st.modified.length === 0 && st.untracked.length === 0;
        confirmation = clean
          ? `Git: ${branchLine} — working tree clean.`
          : `Git: ${branchLine}${section("Staged", st.staged)}${section("Modified", st.modified)}${section("Untracked", st.untracked)}`;
      } catch (err) {
        confirmation = `Git status unavailable: ${err instanceof Error ? err.message : String(err)}`;
      }
      break;
    }
    case "files": {
      const ws =
        (await getActiveWorkspace(user.id)) ??
        (await ensureDefaultWorkspace(user.id).catch(() => null));
      if (!ws?.rootDir) {
        confirmation = "No active workspace.";
        break;
      }
      const rel = command.args.trim() || ".";
      const abs = safePath(user.id, ws.name, rel, ws.rootDir);
      if (!abs) {
        confirmation = `Invalid workspace path: \`${rel}\`.`;
        break;
      }
      try {
        const { readdir } = await import("node:fs/promises");
        const entries = await readdir(abs, { withFileTypes: true });
        entries.sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        const shown = entries.slice(0, 80);
        confirmation =
          shown.length === 0
            ? `Directory \`${rel}\` is empty.`
            : `**Files in \`${rel}\`** (${entries.length})\n` +
              shown
                .map((e) => `- \`${e.isDirectory() ? `${e.name}/` : e.name}\``)
                .join("\n") +
              (entries.length > shown.length ? `\n- … +${entries.length - shown.length} more` : "");
      } catch {
        confirmation = `Directory not found: \`${rel}\`.`;
      }
      break;
    }
    case "context": {
      const allMessages = await db.message.findMany({
        where: { conversationId },
        orderBy: { createdAt: "asc" },
      });
      const conv = await db.conversation.findUnique({ where: { id: conversationId } }).catch(() => null);
      const activeProvider = (conv?.provider ?? req.provider) as ProviderId;
      const activeModel = conv?.model ?? req.model;
      const windowMsgs = applyCompactionWindow(allMessages).filter(
        (m) => m.id !== cmdMsg.id && m.id !== persistedUserId,
      );
      const estTokens = windowMsgs.reduce(
        (sum, m) =>
          sum +
          estimateMessageTokens(
            {
              role: m.role,
              content: m.content,
              toolCalls: m.toolCalls as any,
              thinking: m.thinking,
              attachments: m.attachments as any,
              createdAt: m.createdAt,
            },
            activeModel,
          ),
        0,
      );
      const systemEst = systemPrompt ? estimateTokens(systemPrompt, activeModel) : 0;
      const used = estTokens + systemEst;
      const ctxWin = (await getModelContextWindow(user.id, activeProvider, activeModel)) || undefined;
      const usable = resolveEffectiveMaxInputBudget({ contextWindow: ctxWin, contextConfig });
      const pct = usable && usable > 0 ? Math.round((used / usable) * 100) : null;
      confirmation = [
        `**Context** · \`${activeProvider}/${activeModel}\``,
        `- Messages: ${allMessages.filter((m) => m.id !== cmdMsg.id && m.id !== persistedUserId).length} total (${windowMsgs.length} in active window)`,
        `- Active tokens: ~${used.toLocaleString()} (system ~${systemEst.toLocaleString()}, history ~${estTokens.toLocaleString()})`,
        usable
          ? `- Usable budget: ${usable.toLocaleString()}${ctxWin ? ` (of ${ctxWin.toLocaleString()} window)` : ""} — **${pct}% used**`
          : `- Window: unknown for this model`,
      ].join("\n");
      break;
    }
    case "help": {
      confirmation = `**Commands**
- \`/compact [focus]\` — summarize prior turns to free context window
- \`/clear\` — delete all messages in this conversation (\`/new\`, \`/reset\`)
- \`/mode <agent|architect|chat>\` — switch conversation mode
- \`/model <provider>/<model>\` — switch provider + model
- \`/git\` — show live branch, staged, modified, and untracked files
- \`/files [path]\` — list files in a workspace directory
- \`/context\` — show active token usage and context budget
- \`/help\` — show this help

**Mentions**
- \`@file:<path>\` — embed a workspace file's content
- \`@folder:<path>\` — list a workspace folder's contents
- \`@git\` — include live git status in this turn
- \`@terminal\` — include the currently running command's output
- \`@rule\` — include workspace rules (\`AGENTS.md\` / \`.agents/rules\`)
- \`@skill:<name>\` — attach skill instructions or plugin tools
- \`@mcp:<server>\` — surface a connected MCP server's tools`;
      break;
    }
    default:
      confirmation = `Unknown command: \`/${command.command}\``;
  }

  // `/compact` deletes its confirmation row on success - nothing to update.
  if (confirmation) {
    const tokensOut = estimateTokens(confirmation);
    await db.message.update({
      where: { id: cmdMsg.id },
      data: {
        content: confirmation,
        tokensIn: 0,
        tokensOut,
        latencyMs: Date.now() - startedAt,
        createdAt: new Date(),
      },
    });
  }

  // Compaction reports through its own summary row and events - no bubble.
  if (confirmation) {
    emit({ type: "delta", content: confirmation });
  }
  emit({ type: "done", messageId: cmdMsg.id });
}

/**
 * Streams conversation summarization via `@context-eng`'s `runStreamingCompaction`
 * (emitting live `compaction_start` and `compaction_delta` SSE events), with
 * heuristic fallback if the model stream fails.
 */
async function summarizeTranscript(opts: {
  userId: string;
  provider: string;
  model: string;
  messages: Array<{
    role: string;
    content?: string | null;
    createdAt?: Date;
    toolCalls?: unknown;
  }>;
  previousSummary?: string;
  buildPrompt?: (transcript: string) => string;
  maxPromptTokens?: number;
  via?: CompactionVia;
  compactionId?: string;
  tokensBefore?: number;
  signal?: AbortSignal;
  emit?: (event: ChatStreamEvent) => void;
  numCtx?: number;
  contextWindow?: number;
  contextConfig?: Partial<ContextConfig>;
}): Promise<{ compactionId: string; summaryText: string; tokensBefore: number; tokensAfter: number; usedFallback: boolean }> {
  const {
    userId,
    provider,
    model,
    messages,
    previousSummary,
    buildPrompt,
    maxPromptTokens,
    via = "auto",
    compactionId = safeRandomUUID(),
    tokensBefore,
    signal,
    emit,
    numCtx,
    contextWindow,
    contextConfig,
  } = opts;

  const securitySettings = await getSecuritySettings(userId);
  const scrubPrompt = (raw: string): string => scrubPromptString(raw, securitySettings) ?? "";

  const attemptStreamSummary = async (prompt: string, onDelta: (chunk: string) => void): Promise<string> => {
    // Deltas buffer per attempt and flush only on success: a retried attempt
    // must never concat its partial text into the caller's stream buffer.
    const attemptBuffer: string[] = [];
    const auth = await resolveProviderAuth(userId, provider as ProviderId).catch(() => null);
    if (!auth) return "";

    const timeoutMs = isLocalProvider(provider, auth.baseUrl) ? 240_000 : 120_000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const reg = await peekModelInRegistry(model, provider, { core: true }).catch(() => undefined);
    // Cap summary output to the reserve fitCompactionPrompt holds back (25%
    // of the prompt budget, itself derived from the model window):
    // generating beyond what capCompactionSummary keeps is pure BYOK cost.
    const summaryBudgetCap =
      typeof maxPromptTokens === "number" && Number.isFinite(maxPromptTokens) && maxPromptTokens > 0
        ? Math.max(1, Math.floor(maxPromptTokens * 0.25))
        : undefined;
    const regMax = reg?.maxOutput ?? (provider === "anthropic" ? ANTHROPIC_SDK_DEFAULT_MAX_TOKENS : undefined);
    const maxTokens =
      regMax !== undefined && summaryBudgetCap !== undefined
        ? Math.min(regMax, summaryBudgetCap)
        : (regMax ?? summaryBudgetCap);

    const runStreamOnce = async (curAuth: ResolvedProviderAuth): Promise<string> => {
      let acc = "";
      const nativeSummaries: string[] = [];
      if (provider === "anthropic") {
        // Let the provider compact server-side when the request is big enough
        // for its 50K minimum; a rejection silently falls back to the prompt.
        const promptTokens = estimateTokens(prompt);
        const nativeCompaction =
          promptTokens >= 50_000 &&
          !anthropicCompactionUnsupported.has(curAuth.baseUrl.replace(/\/$/, ""))
            ? {
                trigger: Math.max(50_000, Math.floor(promptTokens * 0.9)),
                pauseAfter: true,
                instructions: COMPACTION_SUMMARY_TEMPLATE,
              }
            : undefined;
        let anthropicFinish: string | undefined;
        for await (const chunk of streamAnthropic(
          curAuth.baseUrl,
          curAuth.apiKey,
          model,
          COMPACTION_SYSTEM_PROMPT,
          [{ role: "user", content: prompt }],
          undefined,
          reqSignal,
          undefined,
          maxTokens,
          undefined,
          undefined,
          undefined,
          nativeCompaction,
        )) {
          if (chunk.type === "content" && chunk.text) {
            acc += chunk.text;
            attemptBuffer.push(chunk.text);
          } else if (chunk.type === "native_compaction" && chunk.text) {
            nativeSummaries.push(chunk.text);
          } else if (chunk.type === "finish" && chunk.reason) {
            anthropicFinish = normalizeFinishReason(chunk.reason);
          }
        }
        if (nativeSummaries.length > 0) {
          // Native summary is authoritative; don't also stream the raw acc text.
          attemptBuffer.length = 0;
          return nativeSummaries.join("\n\n");
        }
        if (anthropicFinish === "length") {
          throw new CompactionIncompleteError();
        }
        return acc;
      }

      const streamMessages: OpenAIMessage[] = [
        { role: "system", content: COMPACTION_SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ];
      const gen =
        provider === "ollama"
          ? streamOllamaNative(
              curAuth.baseUrl,
              curAuth.apiKey,
              model,
              streamMessages,
              undefined,
              reqSignal,
              undefined,
              undefined,
              maxTokens,
              provider,
              `summarize-${userId}`,
              { initiator: "agent", numCtx },
            )
          : streamOpenAICompatible(
              curAuth.baseUrl,
              curAuth.apiKey,
              model,
              streamMessages,
              undefined,
              reqSignal,
              undefined,
              undefined,
              maxTokens,
              provider,
              `summarize-${userId}`,
              { initiator: "agent", userId },
            );

      let finishReason: string | undefined;
      for await (const chunk of gen) {
        if (chunk.type === "content" && chunk.text) {
          acc += chunk.text;
          attemptBuffer.push(chunk.text);
        } else if (chunk.type === "finish" && chunk.reason) {
          finishReason = normalizeFinishReason(chunk.reason);
        }
      }
      if (finishReason === "length") {
        throw new CompactionIncompleteError();
      }
      return acc;
    };

    try {
      const result = await runStreamOnce(auth);
      for (const chunk of attemptBuffer) onDelta(chunk);
      return result;
    } catch (err) {
      const learnedLimit =
        (err as { contextWindowLimit?: number })?.contextWindowLimit ??
        parseProviderContextLimit(
          err instanceof Error
            ? `${err.message} ${((err as { responseBody?: string }).responseBody ?? "")}`
            : "",
        );
      if (learnedLimit) {
        void learnContextWindow(userId, provider as ProviderId, model, learnedLimit);
      }
      if (getErrorStatusCode(err) === 401 && auth.refreshAuth && !signal?.aborted) {
        const refreshed = await auth.refreshAuth().catch(() => null);
        if (refreshed) {
          attemptBuffer.length = 0;
          const result = await runStreamOnce(refreshed);
          for (const chunk of attemptBuffer) onDelta(chunk);
          return result;
        }
      }
      throw err;
    }
  };

  // Hot providers (429/overloaded/network) get the full shared retry ladder
  // before the deterministic fallback takes over.
  const streamSummary = async (prompt: string, onDelta: (chunk: string) => void): Promise<string> =>
    withRetry(() => attemptStreamSummary(prompt, onDelta), { signal });

  return runStreamingCompaction({
    compactionId,
    via,
    messages: messages.map((m) => {
      // Native tool calls live outside `content` — render them into the
      // transcript so the summarizer (and its Timeline) can see commands,
      // paths, and arguments instead of empty narration.
      const content = (m.content ?? "") + formatToolCallsForTranscript(m.toolCalls);
      return { role: m.role, content, createdAt: m.createdAt };
    }),
    previousSummary,
    maxPromptTokens,
    model,
    tokensBefore,
    buildPrompt,
    scrubPrompt,
    signal,
    contextWindow,
    contextConfig,
    callbacks: {
      onStart: (info) => {
        try {
          emit?.({
            type: "compaction_start",
            compactionId: info.compactionId,
            via: info.via,
            droppedCount: info.droppedCount,
            tokensBefore: info.tokensBefore,
            phase: info.phase,
          });
        } catch {
          /* emit may be closed */
        }
      },
      onPhase: (info) => {
        try {
          emit?.({
            type: "compaction_delta",
            compactionId: info.compactionId,
            content: "",
            phase: info.phase,
          });
        } catch {
          /* emit may be closed */
        }
      },
      onDelta: (info) => {
        try {
          if (info.content) {
            emit?.({
              type: "compaction_delta",
              compactionId: info.compactionId,
              content: info.content,
              phase: info.phase,
            });
          }
        } catch {
          /* emit may be closed */
        }
      },
    },
    streamSummary,
  });
}

// safeProviderFetch is provided by the shared SSRF utility (see src/lib/ai/ssrf-fetch.ts).
// It validates the URL at every redirect hop, strips auth headers on cross-origin redirects,
// and correctly converts POST→GET on 301/302/303 per RFC 7231.
const safeProviderFetch = fetchWithSsrf;

/** Find tool calls that returned ok:false and were not subsequently retried. */
function findUnresolvedFailures(
  allToolCalls: ToolCall[],
  excludedIds?: ReadonlySet<string>,
): Array<{ tool: string; path?: string; error: string }> {
  const failures: Array<{ tool: string; path?: string; error: string; idx: number; id: string }> = [];

  for (let i = 0; i < allToolCalls.length; i++) {
    const tc = allToolCalls[i];
    if (tc.status === "error") {
      if (excludedIds && excludedIds.has(tc.id)) continue;
      const errorMsg = typeof tc.result === "object" && tc.result && "error" in tc.result
        ? String((tc.result as any).error)
        : "failed";
      failures.push({
        tool: tc.name,
        path: String(tc.args?.path || tc.args?.command || ""),
        error: errorMsg,
        idx: i,
        id: tc.id,
      });
    }
  }

  return failures.filter(f => {
    const key = `${f.tool}:${f.path}`;
    // Check if any call AFTER this failure used the same tool+path and succeeded
    for (let j = f.idx + 1; j < allToolCalls.length; j++) {
      const later = allToolCalls[j];
      const laterKey = `${later.name}:${later.args?.path || later.args?.command || ""}`;
      if (laterKey === key && later.status !== "error") return false; // Was retried successfully
    }
    return true;
  }).slice(0, 5); // Cap at 5 to avoid token bloat
}

const CODE_EDIT_TOOLS: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
  "multi_edit",
]);

function normalizeEditPathForVerify(p: unknown): string {
  return String(p ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .toLowerCase();
}

function findUnverifiedWorkspaceEdits(
  allToolCalls: ToolCall[],
  excludedIds?: ReadonlySet<string>,
): { unverifiedPaths: string[]; lspErrors: string[] } {
  const lastEditByPath = new Map<string, { displayPath: string; idx: number }>();

  for (let i = 0; i < allToolCalls.length; i++) {
    const tc = allToolCalls[i];
    if (excludedIds && excludedIds.has(tc.id)) continue;
    if (tc.status !== "done" || !CODE_EDIT_TOOLS.has(tc.name)) continue;
    const resObj = tc.result && typeof tc.result === "object" ? (tc.result as Record<string, unknown>) : null;
    if (resObj?.isArtifact === true) continue;
    const rawPath = String(tc.args?.path ?? resObj?.path ?? "").trim();
    const norm = normalizeEditPathForVerify(rawPath);
    if (!norm) continue;
    lastEditByPath.set(norm, { displayPath: rawPath, idx: i });
  }

  if (lastEditByPath.size === 0) {
    return { unverifiedPaths: [], lspErrors: [] };
  }

  const unverifiedPaths: string[] = [];
  const lspErrors: string[] = [];
  const seenErrorKeys = new Set<string>();

  for (const [normPath, edit] of lastEditByPath.entries()) {
    let verifiedAfterEdit = false;
    for (let j = edit.idx + 1; j < allToolCalls.length; j++) {
      const later = allToolCalls[j];
      if (later.status !== "done") continue;
      if (later.name === "run_command") {
        verifiedAfterEdit = true;
      } else if (later.name === "lsp_diagnostics") {
        const diagScope = normalizeEditPathForVerify(later.args?.path);
        if (!diagScope || diagScope === normPath) {
          verifiedAfterEdit = true;
          const resObj =
            later.result && typeof later.result === "object"
              ? (later.result as { diagnostics?: Array<{ path?: string; line?: number; severity?: string; message?: string }> })
              : null;
          if (Array.isArray(resObj?.diagnostics)) {
            for (const d of resObj.diagnostics) {
              if (d?.severity !== "error") continue;
              const dPath = normalizeEditPathForVerify(d.path);
              if (dPath && dPath !== normPath && diagScope !== normPath) continue;
              const lineStr = typeof d.line === "number" ? `:${d.line}` : "";
              const entry = `${d.path ?? edit.displayPath}${lineStr}: ${String(d.message ?? "error").slice(0, 140)}`;
              if (!seenErrorKeys.has(entry) && lspErrors.length < 5) {
                seenErrorKeys.add(entry);
                lspErrors.push(entry);
              }
            }
          }
        }
      }
    }
    if (!verifiedAfterEdit && unverifiedPaths.length < 5) {
      unverifiedPaths.push(edit.displayPath);
    }
  }

  return { unverifiedPaths, lspErrors };
}

/** Picks the workspace verification command from package.json scripts (typecheck → lint → test). */
export function pickVerificationCommand(scripts: Record<string, unknown> | null | undefined): string | null {
  if (!scripts || typeof scripts !== "object") return null;
  for (const name of ["typecheck", "lint", "test"]) {
    const v = scripts[name];
    if (typeof v !== "string" || !v.trim()) continue;
    // npm's default placeholder test script always fails — never pick it.
    if (name === "test" && /no test specified/i.test(v)) continue;
    return `npm run ${name}`;
  }
  return null;
}

/** Builds completion integrity nudge listing unresolved tool failures and unverified edits. */
export function buildCompletionIntegrityNudge(
  allToolCalls: ToolCall[],
  deniedToolCallIds?: ReadonlySet<string>,
): string | null {
  const unresolvedFailures = findUnresolvedFailures(allToolCalls, deniedToolCallIds);
  const { unverifiedPaths, lspErrors } = findUnverifiedWorkspaceEdits(allToolCalls, deniedToolCallIds);
  if (unresolvedFailures.length === 0 && unverifiedPaths.length === 0 && lspErrors.length === 0) {
    return null;
  }

  const sections: string[] = [];
  if (unresolvedFailures.length > 0) {
    const failList = unresolvedFailures.map((f) => `- ${f.tool}(${f.path || "N/A"}): ${f.error}`).join("\n");
    sections.push(
      `[System] Tool failures from earlier steps were not retried:\n${failList}\nAddress them or acknowledge them before completing.`,
    );
  }
  if (lspErrors.length > 0) {
    const errList = lspErrors.map((e) => `- ${e}`).join("\n");
    sections.push(
      `[System] Post-edit diagnostics reported errors in modified files:\n${errList}\nFix these errors and re-run lsp_diagnostics or tests before completing.`,
    );
  }
  if (unverifiedPaths.length > 0) {
    const editList = unverifiedPaths.map((p) => `- ${p}`).join("\n");
    sections.push(
      `[System] Modified files have not been verified after the last edit:\n${editList}\nRun lsp_diagnostics or build/lint/typecheck/tests via run_command before completing.`,
    );
  }
  return sections.join("\n\n");
}

/**
 * Doom-loop guard (OpenCode-style): identical tool+args executions are
 * warned once at the threshold and hard-blocked past it, so a model that
 * re-issues the same call instead of advancing is stopped and told to use
 * the previous result or change approach.
 */
const DOOM_LOOP_WARN_THRESHOLD = 3;
const DOOM_LOOP_BLOCK_THRESHOLD = 5;

function stableStringifyArgs(args: unknown): string {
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
    return JSON.stringify(sort(args) ?? "");
  } catch {
    return String(args ?? "");
  }
}

export function toolCallSignature(name: string, args: unknown): string {
  return `${name}:${stableStringifyArgs(args)}`;
}

/** Builds doom-loop nudge for signatures crossing the warn threshold (once each). */
export function buildDoomLoopNudge(allToolCalls: ToolCall[], warned: Set<string>): string | null {
  const counts = new Map<string, { name: string; count: number }>();
  for (const tc of allToolCalls) {
    if (!tc?.name) continue;
    const sig = toolCallSignature(tc.name, tc.args);
    const entry = counts.get(sig) ?? { name: tc.name, count: 0 };
    entry.count++;
    counts.set(sig, entry);
  }
  const repeated: string[] = [];
  for (const [sig, { name, count }] of counts) {
    if (count >= DOOM_LOOP_WARN_THRESHOLD && !warned.has(sig)) {
      warned.add(sig);
      repeated.push(`- ${name} called ${count} times with identical arguments`);
    }
  }
  if (repeated.length === 0) return null;
  return `[System] Repeated identical tool calls detected:\n${repeated.join("\n")}\nDo not repeat identical calls: use the previous result or change approach before continuing.`;
}

/** Persists queued subagent completion reports as user-role messages in conversation history. */
async function persistQueuedSubagentReports(
  userId: string,
  conversationId: string,
  emit?: (event: ChatStreamEvent) => void,
): Promise<Awaited<ReturnType<typeof db.message.create>>[]> {
  const created: Awaited<ReturnType<typeof db.message.create>>[] = [];
  const queued = drainSubagentReports(userId, conversationId);
  for (const q of queued) {
    try {
      const sess = getSession(userId, q.subagentId);
      // A rolled-back worker belongs to a discarded transcript — its report
      // must never reappear in the kept conversation.
      if (sess?.rolledBack) continue;
      if (
        sess &&
        sess.status !== "completed" &&
        sess.status !== "failed" &&
        sess.status !== "cancelled"
      ) {
        continue;
      }
      if (isSubagentReportDelivered(userId, conversationId, q.subagentId)) continue;
      // Claim BEFORE the awaited create: the watcher gates its posts on the
      // delivered mark, so claiming first closes the double-post TOCTOU (a
      // completion landing during a teardown drain could otherwise slip a
      // second identical row in between check and mark).
      markSubagentReportDelivered(userId, conversationId, q.subagentId);
      const row = await db.message.create({
        data: {
          conversationId,
          role: "user",
          content: q.content,
          // Anchor the row to the moment the subagent actually finished so the
          // "messaged from X" row sits at its chronological place (right after
          // the turn that spawned it, before any later user turns) instead of
          // at drain time — a drain can run during an unrelated in-flight
          // answer and drop the row below it, misordering the transcript.
          ...(sess?.completedAt ? { createdAt: new Date(sess.completedAt) } : {}),
        },
      });
      created.push(row);
      if (emit) {
        try {
          emit({
            type: "subagent_report",
            messageId: row.id,
            subagentId: q.subagentId,
            name: sess?.name,
            content: q.content,
            status: sess?.status as "completed" | "failed" | "cancelled",
            createdAt: row.createdAt.toISOString(),
          });
        } catch {
          /* emit may be closed */
        }
      }
    } catch {
      unmarkSubagentReportDelivered(userId, conversationId, q.subagentId);
      enqueueSubagentReport(userId, conversationId, q.subagentId);
    }
  }
  return created;
}

/**
 * Language & response rules block: the answer follows the language of the
 * user's prompt, while internal thinking follows the app's selected UI
 * language.
 */
export function buildLanguageRulesBlock(
  uiLang: SupportedLanguage,
  promptLanguageName: string,
): string {
  return (
    `\n\n## Language & Response Rules\n` +
    `- THINKING / REASONING: Always conduct your internal thinking and reasoning trace (<think> blocks, thoughts, and reasoning steps) in ${languageDisplayName(uiLang)} (${uiLang}) to match the application's selected language.\n` +
    `- RESPONSE LANGUAGE: Always respond in the language the user uses in their prompt. Dynamically match the language of each prompt/message from the user — do NOT answer solely based on the system or interface language if the user is writing in another language (detected user prompt language: ${promptLanguageName}; code syntax and identifiers stay as-is unless translating comments/docs).\n` +
    `- DIRECTORY TREES: Show directory structures ONLY as fenced "tree" code blocks with one entry per line — never inline with | separators or backticks.`
  );
}

export async function executeChat(opts: ExecuteOptions): Promise<void> {
  const { user, req, emit, signal } = opts;
  const startedAt = Date.now();

  // Context governance config — enterprise-tunable retention policies.
  // Override via user settings to customize prune window, compaction buffer, etc.
  const ctxConfig: Partial<ContextConfig> = req.contextConfig ?? {};
  let cachedContextWindow: number | undefined;

  try {
    // 1. Load conversation (verify ownership) and server security settings
    // concurrently. Only fetch fields consumed in this scope — message bodies are
    // loaded incrementally by loadHistoryOnce below, and stale IDs are queried
    // only on the edit-truncation branch.
    const [conversation, securitySettings] = await Promise.all([
      db.conversation.findUnique({
        where: { id: req.conversationId },
        select: {
          id: true,
          userId: true,
          systemPrompt: true,
          mode: true,
          workspaceId: true,
        },
      }),
      getSecuritySettings(user.id),
    ]);
    if (!conversation || conversation.userId !== user.id) {
      emit({
        type: "error",
        message: "Conversation not found.",
        code: "NOT_FOUND",
      });
      return;
    }

    // A new turn re-enables browser control after a previous user stop.
    const browserRunId = beginBrowserControlScope(`conv:${conversation.id}`);

    // 1a. Parse /commands from the leading slash-prefixed token. If this is
    // a known command, handle it (clear / compact / agent / model / help)
    // and return early — no model call is made.
    const command = parseCommands(req.message);
    if (command) {
      await handleCommand({
        user,
        conversationId: conversation.id,
        command,
        req,
        emit,
        startedAt,
        contextConfig: ctxConfig,
        systemPrompt: conversation.systemPrompt ?? undefined,
        signal,
      });
      return;
    }

    // 1b. Parse @mentions. For each @file:<path> we read the file (capped at
    // 500KB) and prepend it as context. For @agent:<name> we override the
    // system prompt for this turn. Other mention types just inject a note.
    const mentions = parseMentions(req.message);
    let augmentedMessage = req.message;
    let systemPromptOverride: string | undefined;
    let mentionTemperature: number | undefined;
    if (mentions.length > 0) {
      const { contextBlock, systemPromptOverride: sp, temperatureOverride } =
        await buildMentionContext(user.id, mentions, conversation.id);
      if (sp) systemPromptOverride = sp;
      if (typeof temperatureOverride === "number") mentionTemperature = temperatureOverride;
      if (contextBlock) {
        augmentedMessage = wrapMentionContext(contextBlock, req.message);
      }
    }
    const effectiveTemperature = req.temperature ?? mentionTemperature;

    // Resolve and inline attachments asynchronously so large payloads don't block the event loop.
    let resolvedAtts: ResolvedAttachment[] = [];
    if (req.attachmentIds && req.attachmentIds.length > 0) {
      resolvedAtts = await resolveAttachments(req.attachmentIds, user.id, conversation.id);
      if (resolvedAtts.length > 0) {
        const previews = await Promise.all(resolvedAtts.map((a) => extractAttachmentPreviewAsync(a)));
        augmentedMessage += "\n\n## Attached files\n" + previews.join("\n\n");
      }
    }
    const attachmentsJson = resolvedAtts.length > 0
      ? JSON.stringify(resolvedAtts.map((a) => ({ id: a.id, name: a.name, type: a.type, size: a.size })))
      : null;

    // 2. Persist the incoming user message immediately (with @mention
    //    context and attachments injected so the stored transcript reflects
    //    what the model actually saw). Skip for internal autoWake sentinel
    //    runs — those inject no user text; they only read the delivered
    //    `<subagent_report>` user messages the delivery pipeline posted.
    if (req.autoWake === true) {
      // no silent user message row for internal wake runs
    } else if (!req.editMessageId) {
      try {
        await db.message.create({
          data: {
            id: req.messageId || undefined,
            conversationId: conversation.id,
            role: "user",
            content: augmentedMessage,
            attachments: attachmentsJson,
          },
        });
      } catch (err) {
        // The message may already exist with this id — a queued turn whose row
        // was persisted by the queue route and then reconciled/re-sent by the
        // client fallback. Idempotent: if a row with the same id is present,
        // the turn is already durable and the run proceeds on it.
        const e = err as { code?: string; meta?: { target?: unknown } };
        if (e?.code === "P2002" && req.messageId) {
          // The turn is already durable with this id — proceed; the history
          // fetch will see the existing row. Verify it belongs to THIS
          // conversation (mirrors the queue route's ownership check).
          const existing = await db.message.findUnique({ where: { id: req.messageId } });
          if (!existing) throw err;
          if (existing.conversationId !== conversation.id) {
            emit({ type: "error", message: "Message belongs to another conversation.", code: "CONFLICT" });
            return;
          }
        } else {
          throw err;
        }
      }
    } else {
      // It's an edit! We update the content of the existing user message
      // rather than creating a duplicate.
      try {
        await db.message.update({
          where: { id: req.editMessageId },
          data: { content: augmentedMessage, attachments: attachmentsJson },
        });
      } catch (err) {
        console.warn(`[executor] editMessageId ${req.editMessageId} not found in database, creating fallback user message:`, err);
        try {
          await db.message.create({
            data: {
              id: req.editMessageId,
              conversationId: conversation.id,
              role: "user",
              content: augmentedMessage,
              attachments: attachmentsJson,
            },
          });
        } catch {
          /* ignore nested creation errors */
        }
      }
      // Delete stale assistant responses after the edited message so the
      // model doesn't see its old replies when the agent loop reloads history.
      const existingMsgIds = await db.message.findMany({
        where: { conversationId: conversation.id },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      });
      const allMsgIds = existingMsgIds.map((m) => m.id);
      const editIdx = allMsgIds.indexOf(req.editMessageId);
      if (editIdx !== -1) {
        const staleIds = allMsgIds.slice(editIdx + 1);
        if (staleIds.length > 0) {
          await db.message.deleteMany({
            where: { id: { in: staleIds }, conversationId: conversation.id },
          });
        }
      }
    }
    await db.conversation.update({
      where: { id: conversation.id },
      data: {
        updatedAt: new Date(),
        ...(req.provider ? { provider: req.provider } : {}),
        ...(req.model ? { model: req.model } : {}),
      },
    });

    // 3. Create assistant message (empty content) — emit start
    let assistantMsg = await db.message.create({
      data: {
        conversationId: conversation.id,
        role: "assistant",
        content: "",
        provider: req.provider,
        model: req.model,
      },
    });
    // The answer row can rotate below queued turns (see the rotation blocks
    // below); every `done` event references the CURRENT `assistantMsg` row,
    // so the client always finalizes the row it streamed into.
    emit({ type: "start", messageId: assistantMsg.id });

    // 4. Build system prompt: the IDE baseline always applies; the user's own
    //    instructions (agent preset, request override or the conversation's
    //    saved prompt) are layered on top of it instead of replacing it —
    //    otherwise a custom prompt silently drops every baseline rule.
    const userSystemPrompt =
      systemPromptOverride || req.systemPrompt || conversation.systemPrompt;
    let baseSystemPrompt = NATIVE_SYSTEM_PROMPT;

    const mode: AgentMode = req.mode || (conversation.mode as AgentMode) || "agent";

    let enabledTools: string[] = [];
    let toolSection = "";

    if (mode === "chat") {
      enabledTools = [];
      toolSection =
        "\n\n## Mode: Chat\nTool usage is disabled. Answer questions, discuss ideas, and provide code snippets.";
    } else if (mode === "architect") {
      const allTools = req.enabledTools && req.enabledTools.length > 0
        ? req.enabledTools
        : PUBLIC_BUILTIN_TOOLS.map((t) => t.name);
      enabledTools = allTools.filter((t) => architectAllowedTools().has(t));
      toolSection =
        "\n\n## Mode: Architect (Planning & Architecture)\nYou may read and analyze the codebase and workspace, but MUST NOT execute shell commands or modify existing workspace source files directly. Write plans, architecture documentation, and designs to artifacts via create_artifact. You can read and access artifacts, inspect sessions/temp files in com.hermos-ide, spawn read-only research subagents (spawn_subagent) for parallel investigation, and continue a read-only subagent's work with message_subagent.";
    } else {
      enabledTools =
        req.enabledTools && req.enabledTools.length > 0
          ? req.enabledTools
          : PUBLIC_BUILTIN_TOOLS.map((t) => t.name);
      toolSection =
        "\n\n## Mode: Agent\nFull execution access. Inspect first, edit cleanly, and verify your changes.";
    }

    const isSimpleGreeting = /^(hi|hello|hey|greetings|good morning|good afternoon|good evening|howdy|sup|hi there|hello there)[.!\s]*$/i.test(req.message.trim());
    if (isSimpleGreeting) {
      enabledTools = [];
      toolSection = "\n\n## Turn Note\n- The user greeted you. Respond warmly and conversationally without calling any tools.";
    }

    // Append runtime capability info (detected client-side) so the agent knows
    // what environment it's running in (PWA standalone vs browser tab, etc.).
    const capabilitiesBlock =
      req.capabilities && req.capabilities.length > 0
        ? `\n\n## Runtime capabilities\n${req.capabilities.map((c) => `- ${c}`).join("\n")}`
        : "";
    let activeWs: Awaited<ReturnType<typeof getActiveWorkspace>> = null;
    try {
      if (conversation.workspaceId) {
        activeWs = await db.workspace.findFirst({ where: { id: conversation.workspaceId, userId: user.id } });
      }
      if (!activeWs) {
        activeWs = (await getActiveWorkspace(user.id)) || (await ensureDefaultWorkspace(user.id));
      }
    } catch {
      activeWs = null;
    }

    const runtimeAllowedMcpIds = Array.isArray(req.mcpServerIds) ? [...req.mcpServerIds] : undefined;
    let loadedIntegrationsVersion = getIntegrationsVersion(user.id);

    // Run independent pre-stream I/O (discovery block, workspace rules, mission query,
    // and best-effort pre-turn checkpoint) concurrently so local/cloud first-token
    // latency does not pay sequential DB + filesystem round-trips.
    const [discoveryBlockInit, workspaceRulesBlockInit, firstUserMsg, preTurnCheckpointId] = await Promise.all([
      buildDiscoveryBlock(user.id, {
        allowedMcpServerIds: runtimeAllowedMcpIds,
        workspaceDir: activeWs?.rootDir,
      }),
      loadWorkspaceRules(activeWs?.rootDir).catch(() => ""),
      db.message.findFirst({
        where: { conversationId: conversation.id, role: "user" },
        orderBy: { createdAt: "asc" },
      }),
      createCheckpoint(conversation.userId, conversation.id, "Before agent run")
        .then((cp) => cp.id)
        .catch(() => undefined),
    ]);
    let discoveryBlock = discoveryBlockInit;
    const workspaceRulesBlock = workspaceRulesBlockInit;

    // Build environment block so the agent knows its working directory,
    // platform, and shell (like OpenCode's "Build Environment" section).
    let envBlock = "";
    try {
      if (activeWs) {
        const platform =
          req.capabilities?.find((c) => c.startsWith("os:"))?.slice(3) ||
          (process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux");
        const shell = platform === "windows" ? "powershell" : "bash";
        const cwd = activeWs.name ? `./ (${activeWs.name})` : "./";
        const wsRoot = activeWs.rootDir;
        const runtimeMode = process.env.HERMOS_DESKTOP === "true" ? "Desktop App (Tauri Native)" : "Web Server / Dev";
        const appPort = String(getSelfListeningPort());
        envBlock = `\n\n## Build Environment\n- **Runtime Mode**: ${runtimeMode}\n- **Platform**: ${platform}\n- **Shell**: ${shell}\n- **Working directory**: ${cwd}\n- **Workspace root**: ${wsRoot}\n- **Temporary & Sessions Directory**: ${ensureHermosTempDir()} (all modes have access to sessions and temp storage under com.hermos-ide)\n- **Current time**: ${formatCurrentTime()}\n- **Timestamps**: Each user turn and tool result is prefixed with its local time as \`[YYYY-MM-DD HH:mm]\`. Use those markers to reason about when work happened and how much time has elapsed.\n- **Path style**: Use workspace-relative paths (e.g., \`src/app/page.tsx\`). Never use absolute server paths like \`C:\\ROOT\\workspaces\\...\` or \`/home/user/workspaces/...\`.\n- **Dev servers**: HermOS IDE listens on port ${appPort}. To preview a project app, start its dev server with \`run_command\` passing \`WaitMsBeforeAsync:15000\` and \`readyPattern\` (so it returns immediately with \`detectedUrls\` once listening), then call \`browser_open\` with the printed URL (never port ${appPort}).`;
      }
    } catch {
      envBlock = "";
    }

    const originalRequest = firstUserMsg?.content ?? "";

    // Inject the original user request only on multi-turn runs so turn 1 doesn't duplicate req.message.
    const missionBlock =
      originalRequest && originalRequest !== req.message
        ? `\n\n## Original Request (Mission)\n${originalRequest.slice(0, 2000)}`
        : "";

    // Response language dynamically follows the user's prompt (detected from message
    // text, UI language as fallback). Internal thinking and reasoning traces are conducted
    // in the application's selected language (uiLang).
    const uiLang = (req.uiLanguage as SupportedLanguage | undefined) ?? "en";
    let runLanguage = detectPromptLanguage(req.message ?? "", uiLang);

    let languageBlock = buildLanguageRulesBlock(uiLang, languageDisplayName(runLanguage));

    /** Re-assemble the prompt with a different base (native → text fallback). */
    const recompose = (base: string, minimal = false): string =>
      composeSystemPrompt(
        {
          base,
          userInstructions: userSystemPrompt ?? undefined,
          workspaceRules: workspaceRulesBlock,
          toolSection,
          capabilities: capabilitiesBlock,
          environment: envBlock,
          discovery: discoveryBlock,
          mission: missionBlock,
          responseRules: languageBlock,
        },
        minimal,
      );

    let systemPrompt = recompose(baseSystemPrompt);

    let openaiTools = buildOpenAITools(enabledTools);
    let anthropicTools = buildAnthropicTools(enabledTools);
    let toolsRejected = false;
    // Skip tool retries if this conversation+provider+model already had tools rejected.
    if (isToolsRejected(conversation.id, req.provider, req.model)) {
      openaiTools = [];
      anthropicTools = [];
      toolsRejected = true;
    }

    // 5. Agent loop: stream → parse tool calls → execute → feed results back,
    //    repeating until the model emits no tool calls. No iteration cap —
    //    the agent runs until the task is complete, the client disconnects,
    //    or `maxDuration` (set in the route handler) is exceeded.
    let fullContent = "";
    let fullThinking = "";
    let totalTokensIn = 0;
    let totalTokensOut = 0;
    let lastPromptTokens = 0;
    // Provenance of `lastPromptTokens`: true while it holds the BPE estimate
    // (set every iteration from the truncated history), false once a provider
    // measurement replaces it. Mirrored into the `estimated` flag of usage
    // events so the status-bar ring never shows an estimated value as
    // provider-measured data.
    let lastPromptTokensEstimated = true;
    // Last provider-measured promptTokens across the run; survives the
    // per-iteration estimate reset so a final iteration without usage (abort,
    // error) doesn't discard the reading.
    let lastMeasuredPromptTokens = 0;
    // Grounded Context — provider-measured totals (replaces BPE estimates
    // whenever the upstream reported usage for at least one iteration).
    let measuredIterations = 0;
    let measuredTokensIn = 0;
    let measuredTokensOut = 0;
    let measuredCacheReads = 0;
    let measuredCacheWrites = 0;
    // Token windowing: the `totalTokens*` / `measuredTokens*` accumulators
    // track the WHOLE run, but each persisted row and usage event must
    // report only the tokens accrued since the current row was created.
    // Rotation resets the window, so the stats API's per-message summation
    // reproduces the true run total instead of re-counting pre-rotation
    // cumulative totals on every rotated row.
    const windowStartTokensIn = 0;
    const windowStartTokensOut = 0;
    const windowStartMeasuredTokensIn = 0;
    const windowStartMeasuredTokensOut = 0;
    const windowTokens = () => {
      const useMeasured = measuredIterations > 0;
      return {
        tokensIn: useMeasured
          ? measuredTokensIn - windowStartMeasuredTokensIn
          : totalTokensIn - windowStartTokensIn,
        tokensOut: useMeasured
          ? measuredTokensOut - windowStartMeasuredTokensOut
          : totalTokensOut - windowStartTokensOut,
      };
    };
    let allToolCalls: ToolCall[] = [];
    // Doom-loop guard state (run-scoped): executed-call signatures + warned set.
    const toolCallSignatures = new Map<string, number>();
    const toolOutputSignatures = new Map<string, number>();
    const doomWarnedSigs = new Set<string>();
    let verificationAttempts = 0;
    let verificationCommandCache: string | null | undefined;
    let overflowCompactRetries = 0;
    const segments: Array<{ kind: "thinking" | "text" | "tool_call"; id: string; content?: string; toolCallId?: string }> = [];
    // Tool-reliability nudge: only fires once per executeChat run, only on
    // iter 0, only when no tool call was parsed but the response looks like
    // a (malformed) tool attempt. See detectToolAttempt() above.
    let nudged = 0;
    // Task 38-F.1: empty-response retry — once per run. If the model returns
    // an empty response (no content, no thinking, no tool calls), we inject
    // a nudge user message and retry the SAME iteration. If the second
    // attempt is also empty, we break.
    let emptyRetried = false;
    let emptyBarePromptTried = false;
    let thinkingOnlyNudged = false;
    let forceLowThinking = false;
    // Completion-integrity nag (unresolved tool failures): injected into the
    // prompt before the model streams, so no duplicate "final answer" is
    // produced. Recomputed per iteration; never persisted.
    // toolCallIds whose execution was permission-denied — excluded from the
    // integrity nag (the model already received the explicit deny result and
    // prompting it to "retry the failed call" is wrong for a user denial).
    const deniedToolCallIds = new Set<string>();
    // finish_reason observed on the last stream attempt (`length` = the model
    // exhausted its output budget — documented behavior for reasoning models
    // whose thinking tokens count against max_tokens).
    let lastFinishReason: string | undefined;
    // Budget-starvation retry: at most once per run, retry with the model's
    // documented maximum output tokens from the models.dev registry instead
    // of stripping tools/thinking.
    let budgetRetried = false;
    let lengthContinuations = 0;
    let budgetMaxTokens: number | undefined;
    // The max_tokens value actually sent in the most recent stream attempt.
    let maxTokensUsed: number | undefined;
    // The concrete model id used for the most recent stream attempt (resolved
    // from "auto" selection), available to the empty-response ladder.
    let usedApiModel: string | undefined;
    // Statusless-upstream probe override: when a statusless error frame
    // (some gateways) 500s a request whose max_tokens exceeded the model's
    // documented registry max, the cap is applied here so it survives the
    // per-attempt recomputation of max_tokens on the retry.
    let statuslessMaxTokens: number | undefined;
    // `context_trimmed` SSE event is emitted at most once per executeChat
    // run (not per iteration) — the first time the context manager drops
    // messages to fit the model's context window. The frontend shows a
    // "Context trimmed" badge so the user knows older turns were elided.
    let contextTrimmedEmitted = false;


    // Emit a `stream_heartbeat` JSON event every 5s during the entire run so
    // the frontend knows the agent is still alive between tokens. (The route
    // already sends `: keepalive` SSE comments every 3s, but those aren't
    // parseable as JSON events — an explicit `stream_heartbeat` lets a future
    // frontend hook show a "still working…" indicator.) The frontend's
    // `dispatchEvent` switch safely ignores unknown event types.
    const heartbeatInterval = setInterval(() => {
      try {
        emit({ type: "stream_heartbeat", ts: Date.now() });
      } catch {
        /* emit may be closed */
      }
    }, 5_000);

    // Reports drained at the break path / finally arrived after the model's
    // final answer; when any exist and nothing else is pending, the finally
    // fires a wake so the client's sentinel synthesizes them.
    let drainedAfterAnswer = 0;
    let drainedBgAfterAnswer = 0;
    let drainCompletedBgCommandIntoLoop: (() => Promise<number>) | null = null;

    // Queued turn ids this run actually answered (recorded when the terminal
    // point breaks with the pending marker cleared). Reported in the `done`
    // event so the client's fallback re-sender drops them instead of
    // re-sending — the fallback cannot detect the same-run answer itself,
    // because the executor persists exactly ONE assistant row per run,
    // created before the queued row existed.
    const answeredQueuedTurns: string[] = [];
    const consumedQueuedTurns = new Set<string>();

    try {
      // In-memory conversation mirror with cursor-based deltas and memoized token estimates.
      const cachedRows: CachedRow[] = [];
      const tokenMemo = new Map<string, { content: string; sig: string; tokens: number }>();
      const pendingRowUpdates = new Map<string, Partial<CachedRow>>();
      let cacheCursor: { createdAt: Date; id: string } | null = null;

      const msgTokenSig = (m: {
        content: string;
        toolCalls?: unknown;
        thinking?: string | null;
        attachments?: unknown;
      }): string => {
        const tcLen = Array.isArray(m.toolCalls)
          ? m.toolCalls.length
          : typeof m.toolCalls === "string"
            ? m.toolCalls.length
            : m.toolCalls
              ? 1
              : 0;
        const attLen = Array.isArray(m.attachments)
          ? m.attachments.length
          : typeof m.attachments === "string"
            ? m.attachments.length
            : 0;
        const thinkLen = m.thinking ? m.thinking.length : 0;
        return `${m.content.length}:${tcLen}:${thinkLen}:${attLen}`;
      };

      const toCachedRow = (r: {
        id: string;
        role: string;
        content: string;
        toolCallId: string | null;
        toolCalls: string | null;
        thinking: string | null;
        segments?: string | null;
        attachments: string | null;
        createdAt: Date;
      }): CachedRow => ({
        id: r.id,
        role: r.role,
        content: r.content,
        toolCallId: r.toolCallId,
        toolCalls: r.toolCalls,
        thinking: r.thinking,
        segments: r.segments,
        attachments: r.attachments,
        createdAt: r.createdAt,
      });

      /**
       * Whether the wire will echo reasoning_content this run. Non-echo
       * builders send at most the latest segment of the in-progress turn,
       * so estimates must not charge every row's thinking — that phantom
       * cost forced premature pruning/compaction on long tool loops.
       * Updated per iteration once echo is resolved.
       */
      let echoForEstimates = false;
      // Id of the newest cached assistant row — the only legacy (non-segment)
      // row whose latest thinking the builder inlines/echoes on the wire.
      let lastAssistantRowId: string | null = null;
      const refreshLastAssistantRowId = (): void => {
        for (let i = cachedRows.length - 1; i >= 0; i--) {
          if (cachedRows[i].role === "assistant") {
            lastAssistantRowId = cachedRows[i].id;
            return;
          }
        }
        lastAssistantRowId = null;
      };
      /** Memoized token estimate keyed by message id + content + metadata signature. */
      const tokenOf = (m: {
        id?: string | null;
        content: string;
        toolCalls?: any;
        thinking?: string | null;
        latestThinking?: string | null;
        segments?: unknown;
        attachments?: any;
      }): number => {
        // Segment-ordered rows send every thinking segment on the wire
        // (inlined per chunk), so their thinking always counts. CachedRow
        // segments arrive as a JSON string on compaction-planning paths.
        const hasToolSegments =
          (Array.isArray(m.segments) &&
            (m.segments as Array<{ kind?: unknown }>).some((s) => s?.kind === "tool_call")) ||
          (typeof m.segments === "string" && m.segments.includes('"tool_call"'));
        const keepThinking =
          echoForEstimates || hasToolSegments || !m.id || m.id === lastAssistantRowId;
        const estimateTarget = keepThinking ? m : { ...m, thinking: undefined, latestThinking: undefined };
        if (!m.id) return estimateMessageTokens(estimateTarget, req.model);
        const sig = msgTokenSig(estimateTarget);
        const hit = tokenMemo.get(m.id);
        if (hit && hit.content === m.content && hit.sig === sig) return hit.tokens;
        const tokens = estimateMessageTokens(estimateTarget, req.model);
        tokenMemo.set(m.id, { content: m.content, sig, tokens });
        return tokens;
      };

      /** Loads conversation cache: initial full read followed by cursor-based deltas. */
      const loadHistoryOnce = async (): Promise<void> => {
        if (cachedRows.length === 0) {
          const rows = await db.message.findMany({
            where: { conversationId: conversation.id },
            orderBy: { createdAt: "asc" },
          });
          for (const r of rows) cachedRows.push(toCachedRow(r));
          const last = cachedRows[cachedRows.length - 1];
          if (last) cacheCursor = { createdAt: last.createdAt, id: last.id };
          refreshLastAssistantRowId();
          return;
        }
        if (pendingRowUpdates.size > 0) {
          for (const [id, patch] of pendingRowUpdates) {
            const idx = cachedRows.findIndex((r) => r.id === id);
            if (idx >= 0) {
              cachedRows[idx] = { ...cachedRows[idx], ...patch, _mapped: undefined };
              tokenMemo.delete(id);
            }
          }
          pendingRowUpdates.clear();
        }
        if (!cacheCursor) return;
        // Overlap window: rows committed out of createdAt order (parallel
        // tool execution landing in the same millisecond with a smaller id,
        // late commits) must not fall permanently behind the cursor — a
        // missed tool result reaches the model as "never happened" and it
        // re-runs the call. Known ids are deduped below.
        const fresh = await db.message.findMany({
          where: {
            conversationId: conversation.id,
            createdAt: { gte: new Date(cacheCursor.createdAt.getTime() - 2000) },
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
        if (fresh.length > 0) {
          const known = new Set(cachedRows.map((c) => c.id));
          for (const r of fresh) {
            if (known.has(r.id)) continue;
            known.add(r.id);
            cachedRows.push(toCachedRow(r));
          }
          const last = fresh[fresh.length - 1];
          cacheCursor = { createdAt: last.createdAt, id: last.id };
        }
        refreshLastAssistantRowId();
      };

      // Model capability lookups are constant within a run (provider/model
      // cannot change mid-run) — resolved once, reused by every iteration.
      let cachedReasoningState: Awaited<ReturnType<typeof getModelReasoningState>> | null = null;
      let cachedByok: ResolvedProviderAuth | null = null;
      let cachedMaxOutput: number | undefined;
      const resolvedMaxTokensByModel = new Map<string, number | undefined>();
      const refreshedModelsForProvider = new Set<string>();
      const screenshotImages: Map<string, ToolVisionImage[]> = new Map();
      let screenshotImagesDisabled = false;
      let historyImagesDisabled = false;
      let cachedContextInfo: ResolvedModelContextInfo | undefined;
      const getRunModelContextInfo = async (): Promise<ResolvedModelContextInfo> => {
        if (cachedContextInfo === undefined) {
          cachedContextInfo = await resolveModelContextInfo(user.id, req.provider, req.model);
          cachedContextWindow = cachedContextInfo.contextWindow ?? 0;
        }
        return cachedContextInfo;
      };
      const getRunModelContextWindow = async (): Promise<number | undefined> => {
        const info = await getRunModelContextInfo();
        return info.contextWindow || undefined;
      };
      const getRunModelMaxOutput = async (): Promise<number | undefined> => {
        if (cachedMaxOutput === undefined) {
          cachedMaxOutput = (await getModelMaxOutput(user.id, req.provider, req.model)) ?? 0;
        }
        return cachedMaxOutput || undefined;
      };

      /**
       * Snapshot the history and decide what a compaction would drop right
       * now. Shared by the synchronous compaction and the background
       * precompute so both always agree on the preserved tail.
       */
      const planCompactionSnapshot = (effectiveInputBudget: number, preserveOverride?: number) => {
        const window = applyCompactionWindow(cachedRows);
        if (window.length < 4) return null;

        // System-aware preserve from computeContextBudget when available;
        // unknown window (budget 0) derives the same share from history size.
        const preserveTokens =
          preserveOverride !== undefined
            ? preserveOverride
            : effectiveInputBudget > 0
              ? resolvePreserveRecentBudget(effectiveInputBudget)
              : Math.round(
                  window
                    .filter((m) => !isCompactionMarker(m.content))
                    .reduce((s, m) => s + tokenOf(m), 0) * PRESERVE_RECENT_RATIO,
                );
        const plan = planCompactionCut(window, preserveTokens, {
          tailTurns: ctxConfig.tailTurns ?? DEFAULT_CONTEXT_CONFIG.tailTurns,
          estimate: tokenOf,
        });
        if (plan.cutIndex <= 0 || plan.droppedMsgs.length < 2 || !window[plan.cutIndex]) return null;
        return { window, ...plan };
      };

      /**
       * opencode-style background precompute: write the summary while the
       * agent keeps working, so the next compaction is a swap instead of a
       * multi-minute stall on a local model.
       */
      const startCompactionPrecompute = async (
        effectiveInputBudget: number,
        preserveOverride?: number,
      ): Promise<void> => {
        const plan = planCompactionSnapshot(effectiveInputBudget, preserveOverride);
        if (!plan) return;
        const key = compactionPrefixKey(plan.window, plan.cutIndex);
        const held = heldCompactions.get(conversation.id);
        if (held?.key === key) return;
        // A summary for a prefix that no longer exists is wasted inference.
        held?.abort.abort();
        const abort = new AbortController();
        const precomputeSignal = signal
          ? AbortSignal.any([signal, abort.signal])
          : abort.signal;
        const modelWin = await getRunModelContextWindow();
        const promise = summarizeTranscript({
          userId: user.id,
          provider: req.provider,
          model: req.model,
          messages: plan.droppedMsgs,
          previousSummary: plan.previousSummary,
          maxPromptTokens: effectiveInputBudget,
          via: "auto",
          compactionId: safeRandomUUID(),
          tokensBefore: plan.tokensBefore,
          signal: precomputeSignal,
          emit: undefined,
          numCtx: req.provider === "ollama" ? modelWin : undefined,
          contextWindow: modelWin,
          contextConfig: ctxConfig,
          buildPrompt: (transcript) =>
            buildCompactionPrompt({ transcript, previousSummary: plan.previousSummary }),
        })
          // A heuristic fallback is not a model summary: leave it unconsumed
          // so the next compaction can retry the model while the loop pauses.
          .then((r) => (r.usedFallback ? "" : r.summaryText))
          .catch(() => "");
        heldCompactions.set(conversation.id, { key, promise, abort });
      };

      /** Streams real-time context compaction when history approaches the budget trigger. */
      const compactContextNow = async (
        effectiveInputBudget: number,
        systemTokens: number,
        via: CompactionVia = "auto",
        preserveOverride?: number,
      ): Promise<boolean> => {
        let activeCompactionId: string | undefined;
        try {
          const plan = planCompactionSnapshot(effectiveInputBudget, preserveOverride);
          if (!plan) return false;
          const { window, cutIndex, droppedMsgs, previousSummary, tokensBefore } = plan;
          activeCompactionId = safeRandomUUID();
          const modelWin = await getRunModelContextWindow();

          // Swap in a background summary when it covers exactly this prefix;
          // otherwise stop it so two summaries never run concurrently.
          let summaryText = "";
          const held = heldCompactions.get(conversation.id);
          if (held?.key === compactionPrefixKey(window, cutIndex)) {
            summaryText = (await held.promise).trim();
            heldCompactions.delete(conversation.id);
          } else if (held) {
            held.abort.abort();
            heldCompactions.delete(conversation.id);
          }
          if (!summaryText) {
            const summaryResult = await summarizeTranscript({
              userId: user.id,
              provider: req.provider,
              model: req.model,
              messages: droppedMsgs,
              previousSummary,
              maxPromptTokens: effectiveInputBudget,
              via,
              compactionId: activeCompactionId,
              tokensBefore,
              signal,
              emit,
              numCtx: req.provider === "ollama" ? modelWin : undefined,
              contextWindow: modelWin,
              contextConfig: ctxConfig,
              buildPrompt: (transcript) =>
                buildCompactionPrompt({ transcript, previousSummary }),
            });
            summaryText = summaryResult.summaryText;
          }

          if (summaryText) {
            const tailTokens = window.slice(cutIndex).reduce((s, m) => s + tokenOf(m), 0);
            const anchorTokens =
              window[0] && !isCompactionMarker(window[0].content) ? tokenOf(window[0]) : 0;
            const retainedBudget = resolveRetainedFilesTokenBudget({
              usableInputBudget: effectiveInputBudget,
              summaryTokens: estimateTokens(formatCompactionSummaryContent(summaryText), req.model),
              preservedTailTokens: tailTokens,
              systemTokens,
              anchorTokens,
            });
            const retained = buildRetainedFilesBlock(window, {
              maxTokens: retainedBudget,
              model: req.model,
              tailStartIndex: cutIndex,
            });
            const summaryContent = formatCompactionSummaryContent(summaryText, retained.block);
            const summaryEstTokens = estimateMessageTokens(
              { role: "user", content: summaryContent },
              req.model,
            );
            // Insert summary message at its real place when compaction ends (not before the message).
            const summaryCreatedAt = new Date();
            const created = await db.message.create({
              data: {
                conversationId: conversation.id,
                role: "user",
                content: summaryContent,
                provider: req.provider,
                model: req.model,
                createdAt: summaryCreatedAt,
              },
            });

            // Ensure the assistant answer for this turn sorts strictly after the compaction summary in real time.
            const assistantCreatedAt = new Date(summaryCreatedAt.getTime() + 10);
            if (fullContent.trim() || fullThinking.trim() || segments.length > 0) {
              const closedSegmentsJson = segments.length ? JSON.stringify(segments) : null;
              const closedToolCallsJson = allToolCalls.length ? JSON.stringify(allToolCalls) : null;
              try {
                await db.message.update({
                  where: { id: assistantMsg.id },
                  data: {
                    content: fullContent,
                    thinking: fullThinking || null,
                    toolCalls: closedToolCallsJson,
                    segments: closedSegmentsJson,
                    tokensIn: 0,
                    tokensOut: 0,
                    latencyMs: 0,
                    promptTokens: 0,
                    cacheWrites: 0,
                    cacheReads: 0,
                  },
                });
                pendingRowUpdates.set(assistantMsg.id, {
                  content: fullContent,
                  thinking: fullThinking || null,
                  toolCalls: closedToolCallsJson,
                  segments: closedSegmentsJson,
                });
              } catch {}
              try { emit({ type: "done", messageId: assistantMsg.id }); } catch {}
              const rotated = await db.message.create({
                data: {
                  conversationId: conversation.id,
                  role: "assistant",
                  content: "",
                  provider: req.provider,
                  model: req.model,
                  createdAt: assistantCreatedAt,
                },
              });
              if (!cachedRows.some((c) => c.id === rotated.id)) {
                const rr = toCachedRow(rotated);
                const idx = cachedRows.findIndex(
                  (c) => c.createdAt > rotated.createdAt
                    || (c.createdAt.getTime() === rotated.createdAt.getTime() && c.id > rotated.id),
                );
                if (idx === -1) cachedRows.push(rr);
                else cachedRows.splice(idx, 0, rr);
                tokenMemo.delete(rotated.id);
              }
              assistantMsg = rotated;
              fullContent = "";
              fullThinking = "";
              segments.length = 0;
              allToolCalls = [];
              try { emit({ type: "start", messageId: rotated.id }); } catch {}
            } else {
              try {
                await db.message.update({
                  where: { id: assistantMsg.id },
                  data: { createdAt: assistantCreatedAt },
                });
              } catch {}
              assistantMsg.createdAt = assistantCreatedAt;
            }

            // Mirror summary and updated assistant row into in-memory cache to ensure cursor-based visibility.
            const asstIdx = cachedRows.findIndex((c) => c.id === assistantMsg.id);
            if (asstIdx >= 0) {
              cachedRows[asstIdx] = {
                ...cachedRows[asstIdx],
                createdAt: assistantCreatedAt,
                _mapped: undefined,
              };
            } else {
              cachedRows.push(toCachedRow(assistantMsg));
            }

            const summaryRow = toCachedRow(created);
            const sumIdx = cachedRows.findIndex((c) => c.id === created.id);
            if (sumIdx >= 0) cachedRows.splice(sumIdx, 1);
            const insIdx = cachedRows.findIndex(
              (c) => c.createdAt > summaryRow.createdAt
                || (c.createdAt.getTime() === summaryRow.createdAt.getTime() && c.id > summaryRow.id),
            );
            if (insIdx === -1) cachedRows.push(summaryRow);
            else cachedRows.splice(insIdx, 0, summaryRow);
            tokenMemo.delete(created.id);
            tokenMemo.delete(assistantMsg.id);

            console.log(`[context] auto-compact complete: ${droppedMsgs.length} messages → 1 summary (history preserved)`);
            const postCompactTokens = anchorTokens + summaryEstTokens + tailTokens;
            const summaryMsgPayload = {
              id: created.id,
              role: "user" as const,
              content: created.content,
              createdAt: created.createdAt.toISOString(),
            };
            emit({
              type: "compaction_done",
              compactionId: activeCompactionId,
              via,
              dropped: droppedMsgs.length - 1,
              keptTokens: postCompactTokens,
              activePromptTokens: systemTokens + postCompactTokens,
              tokensBefore,
              tokensAfter: postCompactTokens,
              summaryMessage: summaryMsgPayload,
            });
            return true;
          }
          emit({
            type: "compaction_done",
            compactionId: activeCompactionId,
            via,
            dropped: 0,
            tokensBefore,
            tokensAfter: tokensBefore,
            error: "Compaction produced an empty summary.",
          });
        } catch (e) {
          console.warn("[context] auto-compact failed:", e);
          if (activeCompactionId) {
            try {
              emit({
                type: "compaction_done",
                compactionId: activeCompactionId,
                via,
                error: e instanceof Error ? e.message : String(e),
              });
            } catch {}
          }
        }
        return false;
      };

      registerActiveRun(user.id, conversation.id);
      // Tracks queued mid-loop user message IDs to force continuation until answered.
      let queuedTurnsPending: string[] = [];
      const effectiveMaxIterations =
        typeof req.maxIterations === "number" && req.maxIterations > 0
          ? req.maxIterations
          : MAX_ITERATIONS;
      void runPluginHooks(
        user.id,
        "onTurnStart",
        { conversationId: conversation.id, mode, model: req.model, provider: req.provider },
        { cwd: activeWs?.rootDir },
      ).catch(() => {});

      const convergenceDetector = new ConvergenceDetector();
      const syncInMemoryToolCalls = (update: BackgroundCommandReconcileUpdate): void => {
        applyBackgroundCommandUpdateToToolCalls(
          allToolCalls as unknown as Array<Record<string, unknown>>,
          update,
        );
      };
      drainCompletedBgCommandIntoLoop = async (): Promise<number> => {
        let drainedCount = 0;
        const seenExecs = new Set<string>();
        while (true) {
          const completedCmd = getCompletedCommand(user.id, conversation.id);
          if (!completedCmd) break;
          const dedupKey = completedCmd.execId || `${completedCmd.command}:${completedCmd.completedAt}`;
          if (seenExecs.has(dedupKey)) break;
          seenExecs.add(dedupKey);
          // Synchronous claim vs the delivery handler: first claimer posts.
          if (!claimCompletion(user.id, conversation.id, completedCmd.execId)) break;
          const cmdOk = completedCmd.exitCode === 0;
          const status: "completed" | "failed" = cmdOk ? "completed" : "failed";
          const commandId = `${user.id}:${conversation.id}:${completedCmd.execId}`;
          const reconcileUpdate: BackgroundCommandReconcileUpdate = {
            commandId,
            execId: completedCmd.execId,
            command: completedCmd.command,
            status,
            exitCode: completedCmd.exitCode ?? -1,
            stdout: completedCmd.stdout,
            stderr: completedCmd.stderr,
          };
          syncInMemoryToolCalls(reconcileUpdate);
          await reconcileRunningCommandToolCalls(conversation.id, reconcileUpdate).catch(() => false);
          emit({
            type: "background_command_update",
            conversationId: conversation.id,
            commandId,
            command: completedCmd.command,
            status,
            exitCode: completedCmd.exitCode ?? -1,
            stdout: completedCmd.stdout.slice(-2000),
            stderr: completedCmd.stderr.slice(-2000),
          });
          const resultContent = `[Background command completed: "${completedCmd.command}" (${cmdOk ? "completed" : "FAILED"}, exitCode=${completedCmd.exitCode ?? -1})]\n\n--- STDOUT ---\n${completedCmd.stdout}\n${completedCmd.stderr.trim() ? `--- STDERR ---\n${completedCmd.stderr}\n` : ""}`;
          try {
            const truncated = (await truncateToolOutput(resultContent, user.id)).content;
            const row = await db.message.create({
              data: {
                conversationId: conversation.id,
                role: "user",
                content: truncated,
              },
            });
            if (cachedRows.length > 0 && !cachedRows.some((c) => c.id === row.id)) {
              cachedRows.push(toCachedRow(row));
            }
            // Acknowledge only after the result is durably posted —
            // acking before the write loses the completion forever on
            // persist failure and the agent re-checks endlessly.
            acknowledgeCompletedCommand(user.id, conversation.id, completedCmd.execId);
            releaseCompletionClaim(user.id, conversation.id, completedCmd.execId);
            drainedCount += 1;
          } catch {
            // Unacknowledged + claim released: next drain retries.
            releaseCompletionClaim(user.id, conversation.id, completedCmd.execId);
          }
        }
        return drainedCount;
      };
      const reconcileDeadBgCommandsAndEmit = async (): Promise<void> => {
        try {
          const items = await reconcileDeadBackgroundCommands(user.id, conversation.id);
          for (const item of items) {
            const terminalStatus = item.status === "running" ? "stopped" : item.status;
            syncInMemoryToolCalls({
              commandId: item.commandId,
              execId: item.execId,
              command: item.command,
              status: terminalStatus,
              exitCode: item.exitCode ?? null,
              stdout: item.stdoutTail,
              stderr: item.stderrTail,
            });
            emit({
              type: "background_command_update",
              conversationId: conversation.id,
              commandId: item.commandId,
              command: item.command,
              status: terminalStatus,
              exitCode: item.exitCode ?? null,
              stdout: item.stdoutTail,
              stderr: item.stderrTail,
            });
          }
        } catch {
          /* best-effort dead command reconciliation */
        }
      };

      for (let iter = 0; iter < effectiveMaxIterations; iter++) {
        if (signal?.aborted) {
          break;
        }
        await drainCompletedBgCommandIntoLoop();
        if (iter === 0) {
          await reconcileDeadBgCommandsAndEmit();
        }
        const curIntegrationsVersion = getIntegrationsVersion(user.id);
        if (curIntegrationsVersion !== loadedIntegrationsVersion) {
          loadedIntegrationsVersion = curIntegrationsVersion;
          discoveryBlock = await buildDiscoveryBlock(user.id, {
            allowedMcpServerIds: runtimeAllowedMcpIds,
            workspaceDir: activeWs?.rootDir,
          });
          systemPrompt = recompose(baseSystemPrompt, emptyBarePromptTried);
        }
        // Auto-compact is limited to at most once per iteration (preventing loops
        // within a single turn), but can trigger in multiple distinct iterations.
        let autoCompactTriggered = false;
        // Hard step limit (OpenCode parity): on the final iteration strip
        // tools entirely so the model must answer in text instead of
        // emitting calls the loop would never execute.
        if (iter === effectiveMaxIterations - 1 && (openaiTools.length > 0 || anthropicTools.length > 0)) {
          openaiTools = [];
          anthropicTools = [];
        }
        // If this or a previous iteration detected that the API rejected tools,
        // permanently disable native tool calls and switch to text-fallback prompts.
        if (toolsRejected) {
          openaiTools = [];
          anthropicTools = [];
          if (baseSystemPrompt === NATIVE_SYSTEM_PROMPT) {
            baseSystemPrompt = buildTextFallbackSystemPrompt(enabledTools, mode);
            systemPrompt = recompose(baseSystemPrompt);
          }
        }
        // Real queuing: drain user turns queued while the loop was working
        // (rows already committed by the queue route) BEFORE the history
        // reload so the model call below sees them as the latest user turn.
        // APPEND to the pending list instead of replacing it: a turn drained
        // in an earlier iteration that forced the loop to keep going must not
        // lose its "never break until answered" marker when a later iteration
        // drains more turns.
        const queuedNow = takeQueuedUserTurns(user.id, conversation.id);
        if (queuedNow.length > 0) {
          queuedTurnsPending = [...queuedTurnsPending, ...queuedNow];
        }
        // Reload history each iteration so prior tool results are included —
        // served from the in-memory run cache (delta fetch of new rows only).
        await loadHistoryOnce();
        // Cursor-delta misses happen for turns queued mid-run: the queue route
        // commits the row in the same second as the previous cursor with a
        // client-generated UUID that sorts BELOW the cursor's id, so
        // `createdAt == cursor AND id > cursorId` excludes it forever. Recover
        // drained-but-uncached ids by primary key and splice them into the run
        // cache at their sorted position — the model must see them THIS
        // iteration (next-iteration pickup is the whole point of the queue).
        if (queuedTurnsPending.length > 0) {
          const missing = queuedTurnsPending.filter((id) => !cachedRows.some((c) => c.id === id));
          if (missing.length > 0) {
            const rows = await db.message.findMany({
              where: { id: { in: missing }, conversationId: conversation.id },
            });
            for (const row of rows) {
              if (cachedRows.some((c) => c.id === row.id)) continue;
              const rr = toCachedRow(row);
              const idx = cachedRows.findIndex(
                (c) => c.createdAt > row.createdAt
                  || (c.createdAt.getTime() === row.createdAt.getTime() && c.id > row.id),
              );
              if (idx === -1) cachedRows.push(rr);
              else cachedRows.splice(idx, 0, rr);
              tokenMemo.delete(row.id);
            }
          }
        }

        // Real-time queuing rotation: if new queued turns were JUST received (queuedNow.length > 0) AND this run has already produced content,
        // we rotate to a new row ONCE so the model's subsequent answer streams directly below the queued turns in real time.
        if (queuedNow.length > 0) {
          const latestQueuedUser = cachedRows
            .filter((r) => r.role === "user" && queuedNow.includes(r.id))
            .pop();
          if (latestQueuedUser?.content) {
            const nextLang = detectPromptLanguage(latestQueuedUser.content, uiLang);
            if (nextLang !== runLanguage) {
              runLanguage = nextLang;
              languageBlock = buildLanguageRulesBlock(uiLang, languageDisplayName(runLanguage));
              systemPrompt = recompose(baseSystemPrompt);
            }
          }
          if (fullContent.trim() || fullThinking.trim() || segments.length > 0) {
            const closedSegmentsJson = segments.length ? JSON.stringify(segments) : null;
            const closedToolCallsJson = allToolCalls.length ? JSON.stringify(allToolCalls) : null;
            const rotatedCreatedAt = latestQueuedUser?.createdAt
              ? new Date(Math.max(Date.now(), latestQueuedUser.createdAt.getTime() + 1))
              : new Date();
            try {
              await db.message.update({
                where: { id: assistantMsg.id },
                data: {
                  content: fullContent,
                  thinking: fullThinking || null,
                  toolCalls: closedToolCallsJson,
                  segments: closedSegmentsJson,
                  tokensIn: 0,
                  tokensOut: 0,
                  latencyMs: 0,
                  promptTokens: 0,
                  cacheWrites: 0,
                  cacheReads: 0,
                },
              });
              pendingRowUpdates.set(assistantMsg.id, {
                content: fullContent,
                thinking: fullThinking || null,
                toolCalls: closedToolCallsJson,
                segments: closedSegmentsJson,
              });
            } catch {
              /* best-effort persist */
            }
            try { emit({ type: "done", messageId: assistantMsg.id }); } catch {}
            const rotated = await db.message.create({
              data: {
                conversationId: conversation.id,
                role: "assistant",
                content: "",
                provider: req.provider,
                model: req.model,
                createdAt: rotatedCreatedAt,
              },
            });
            try { emit({ type: "start", messageId: rotated.id }); } catch {}
            if (!cachedRows.some((c) => c.id === rotated.id)) {
              const rr = toCachedRow(rotated);
              const idx = cachedRows.findIndex(
                (c) => c.createdAt > rotated.createdAt
                  || (c.createdAt.getTime() === rotated.createdAt.getTime() && c.id > rotated.id),
              );
              if (idx === -1) cachedRows.push(rr);
              else cachedRows.splice(idx, 0, rr);
              tokenMemo.delete(rotated.id);
            }
            assistantMsg = rotated;
            fullContent = "";
            fullThinking = "";
            segments.length = 0;
            allToolCalls = [];
          } else {
            // Nothing produced yet; just bump the current row's timestamp so it sorts below the queued turns.
            try {
              await db.message.update({
                where: { id: assistantMsg.id },
                data: { createdAt: new Date() },
              });
            } catch {}
            const bumpIdx = cachedRows.findIndex((c) => c.id === assistantMsg.id);
            if (bumpIdx >= 0) {
              const [moved] = cachedRows.splice(bumpIdx, 1);
              moved.createdAt = new Date();
              const insIdx = cachedRows.findIndex(
                (c) => c.createdAt > moved.createdAt
                  || (c.createdAt.getTime() === moved.createdAt.getTime() && c.id > moved.id),
              );
              if (insIdx === -1) cachedRows.push(moved);
              else cachedRows.splice(insIdx, 0, moved);
              tokenMemo.delete(moved.id);
            }
          }
        }

        let history = mapHistory(applyCompactionWindow(cachedRows));

        // Stage 1 tool-output pruning is applied below, only once the history
        // actually approaches the context budget. While there is headroom the
        // full transcript (tool results included) is sent verbatim so the agent
        // never forgets what it did or where it is.
        let prunedHistory = history;

        const reasoningState =
          cachedReasoningState ?? (cachedReasoningState = await getModelReasoningState(user.id, req.provider, req.model));
        if (reasoningState.caps?.interleavedField === "reasoning_content") echoForEstimates = true;
        const rawUserLevel = (req.thinkingLevel as string | undefined) ?? reasoningState.userLevel;
        let anthropicMode: "adaptive" | "extended" = "adaptive";
        let reasoningPlan: ReasoningPlan | undefined;
        // Completion-integrity nag: fires BEFORE the model streams, so the
        // iteration that would otherwise finish already has the failure list
        // in its prompt (post-hoc injection re-answered after an
        // already-streamed summary, duplicating it).
        const integrityNudge = buildCompletionIntegrityNudge(allToolCalls, deniedToolCallIds);
        const doomNudge = buildDoomLoopNudge(allToolCalls, doomWarnedSigs);
        const iterSystemPrompt = scrubPromptString(
          [integrityNudge, doomNudge].filter(Boolean).length > 0
            ? `${systemPrompt}\n\n${[integrityNudge, doomNudge].filter(Boolean).join("\n\n")}`
            : systemPrompt,
          securitySettings,
        ) ?? "";

        // Model capability lookups are constant within a run (provider/model
        // cannot change mid-run) — resolved once and reused across iterations.
        const modelContextInfo = await getRunModelContextInfo();
        const modelContextWindow = modelContextInfo.contextWindow || undefined;
        const modelMaxOutput = await getRunModelMaxOutput();
        const systemTokens = estimateTokens(iterSystemPrompt + toolSection);
        // Grounded Context: compute usable input budget from the resolved context window.
        const contextBudget = computeContextBudget({
          contextWindow: modelContextWindow,
          maxOutputTokens: modelMaxOutput,
          systemTokens,
          contextConfig: ctxConfig,
        });
        const fullHistoryTokens = history.reduce((sum, m) => sum + tokenOf(m), 0) + systemTokens;
        if (
          !hasContextHeadroom({
            // Measured provider prompt tokens (previous iteration) are the
            // ground truth when estimators drift — never skip pruning on
            // estimates alone while the provider already measured pressure.
            currentInputTokens: Math.max(fullHistoryTokens, lastPromptTokens),
            contextWindow: modelContextWindow,
            maxOutputTokens: modelMaxOutput,
            systemTokens,
            contextConfig: ctxConfig,
          })
        ) {
          prunedHistory = pruneOldToolOutputs(
            history,
            { ...ctxConfig, contextWindow: modelContextWindow },
            tokenOf,
          ).messages;
        }
        // Use PRE-truncation token count for overflow detection. After truncateHistory
        // runs, keptTokens already fits within the budget, so checking it would always
        // say "no overflow" — and auto-compact would never trigger.
        let preTruncationTokens =
          prunedHistory.reduce((sum, m) => sum + tokenOf(m), 0) + systemTokens;
        const effectiveInputBudget =
          contextBudget?.usableInputBudget ??
          resolveEffectiveMaxInputBudget({ contextWindow: modelContextWindow, contextConfig: ctxConfig }) ??
          modelContextWindow ??
          0;

        // Auto-compact: trigger model-based streaming summarization when context
        // approaches the effective input budget threshold or overflows.
        const hasOverflow = isContextOverflow(preTruncationTokens, modelContextWindow ?? 0, modelMaxOutput, ctxConfig);
        const triggerContextTokens = Math.max(preTruncationTokens, lastPromptTokens);
        const triggerCheck = shouldTriggerCompaction({
          currentInputTokens: triggerContextTokens,
          contextWindow: modelContextWindow,
          maxOutputTokens: modelMaxOutput,
          systemTokens,
          contextConfig: ctxConfig,
        });
        const capacityHit =
          effectiveInputBudget > 0 && triggerContextTokens >= COMPACTION_TRIGGER_RATIO * effectiveInputBudget;
        if ((hasOverflow || capacityHit || triggerCheck.shouldCompact) && !autoCompactTriggered) {
          console.log(
            `[context] auto-compact triggered: context=${triggerContextTokens} (${Math.round((triggerContextTokens / Math.max(1, effectiveInputBudget)) * 100)}% of effective budget=${Math.round(effectiveInputBudget)})`,
          );
          const compactionVia: CompactionVia =
            hasOverflow || triggerCheck.reason === "overflow" ? "overflow" : "auto";
          const compacted = await compactContextNow(
            effectiveInputBudget,
            systemTokens,
            compactionVia,
            contextBudget?.preserveRecentTokens,
          );
          if (compacted) {
            autoCompactTriggered = true;
            // Rebuild the working history from the compacted cache so THIS
            // iteration (not just the next one) sees the summary.
            history = mapHistory(applyCompactionWindow(cachedRows));
            const compactedHistoryTokens =
              history.reduce((sum, m) => sum + tokenOf(m), 0) + systemTokens;
            if (
              !hasContextHeadroom({
                currentInputTokens: compactedHistoryTokens,
                contextWindow: modelContextWindow,
                maxOutputTokens: modelMaxOutput,
                systemTokens,
                contextConfig: ctxConfig,
              })
            ) {
              prunedHistory = pruneOldToolOutputs(
                history,
                { ...ctxConfig, contextWindow: modelContextWindow },
                tokenOf,
              ).messages;
            } else {
              prunedHistory = history;
            }
            preTruncationTokens =
              prunedHistory.reduce((sum, m) => sum + tokenOf(m), 0) + systemTokens;
          }
        }

        const truncateResult = truncateHistory(
          prunedHistory,
          iterSystemPrompt + toolSection,
          {
            contextWindow: modelContextWindow,
            maxOutputTokens: modelMaxOutput,
            tailTurns: ctxConfig.tailTurns ?? 2,
            contextConfig: ctxConfig,
            estimateToken: tokenOf,
          },
        );
        const truncatedHistory = scrubHistoryForWire(truncateResult.messages, securitySettings);
        const droppedCount = truncateResult.dropped;
        const keptTokens = truncateResult.keptTokens;
        lastPromptTokens = systemTokens + keptTokens;
        lastPromptTokensEstimated = true;
        const contextUsagePct = modelContextWindow ? (systemTokens + keptTokens) / modelContextWindow : 0;

        if (droppedCount > 0) {
          console.log(
            `[context] dropped ${droppedCount} messages to fit context window ` +
              `(model=${req.provider}/${req.model}, window=${modelContextWindow}, usage=${Math.round(contextUsagePct * 100)}%)`,
          );
          if (!contextTrimmedEmitted) {
            contextTrimmedEmitted = true;
            emit({
              type: "context_trimmed",
              dropped: droppedCount,
              keptTokens,
              activePromptTokens: systemTokens + keptTokens,
              via: "overflow",
            });
          }
        }

        let imageData: ResolvedImageData | undefined;
        const isVisionModel = modelSupportsVision(req.provider, req.model);
        if (isVisionModel && !historyImagesDisabled) {
          imageData = await resolveHistoryImages(truncatedHistory, user.id, conversation.id);
        }

        const activeToolImages =
          isVisionModel && !screenshotImagesDisabled && screenshotImages.size > 0
            ? screenshotImages
            : undefined;

        if (cachedByok?.expiresAt && Date.now() >= cachedByok.expiresAt - 120_000) {
          cachedByok = null;
        }
        // Build provider-specific message history and resolve reasoning-echo requirements.
        let byok = cachedByok ?? (cachedByok = await resolveProviderAuth(user.id, req.provider).catch(() => null));
        // Determines if reasoning_content must be echoed back on assistant messages.
        // Ollama's native /api/chat requires assistant `thinking` history replay
        // (mandatory for gpt-oss) and buildOllamaChatRequestBody maps it from
        // reasoning_content.
        let echoReasoning =
          req.provider === "ollama" ||
          requiresReasoningEcho(byok?.baseUrl) ||
          reasoningState.caps?.interleavedField === "reasoning_content";
        echoForEstimates = echoReasoning;
        let echoUpgradedThisIteration = false;
        let messagesForModel: OpenAIMessage[];
        if (req.provider === "anthropic") {
          messagesForModel = [];
        } else {
          messagesForModel = toOpenAIMessagesWithTools(
            iterSystemPrompt,
            truncatedHistory,
            imageData,
            isVisionModel,
            echoReasoning,
            activeToolImages,
          );
        }
        const tokensIn = systemTokens + keptTokens;
        totalTokensIn += tokensIn;

        // Live context estimate (pre-stream): emit current prompt tokens before streaming when no measured usage exists yet.
        if (measuredIterations === 0) {
          emit({
            type: "usage",
            ...windowTokens(),
            promptTokens: lastPromptTokens,
            contextWindow: modelContextWindow,
            maxInputTokens: effectiveInputBudget > 0 ? Math.round(effectiveInputBudget) : undefined,
            cacheWrites: measuredCacheWrites,
            cacheReads: measuredCacheReads,
            model: req.model,
            provider: req.provider,
            estimated: lastPromptTokensEstimated,
          });
        }

        // Stream this iteration's response.
        let iterContent = "";
        let iterThinking = "";
        let nativeToolCalls: NativeToolCall[] = [];
        let streamSucceeded = false;
        let overflowRetryNextIter = false;
        // Provider-measured usage for this iteration (undefined = not reported).
        let iterMeasured: MeasuredUsage | undefined;
        let lastStreamError: unknown;
        let forceDisableThinking = false;
        // Set when the retry ladder drops the reasoning parameters after a
        // 400/405/422; the host is only remembered as "rejects reasoning"
        // once the parameter-free retry actually SUCCEEDS (see the success
        // path below) — never on an unconfirmed rejection.
        let stripRetryPending = false;
        // Bounds for the statusless-upstream probes below (some gateways'
        // HTTP-200 SSE error frames): each probe fires at most once per
        // iteration, so a genuine outage costs one extra attempt and then
        // surfaces the real error.
        let statuslessRetried = false;
        let statuslessEchoProbed = false;

        // Commit the current (possibly partial) iteration's streamed content
        // into `fullContent`/`fullThinking` so an abort never loses text the
        // client already received. Think-tag extraction + stripping mirror
        // the normal post-stream path (THINK_TAGS_RE etc.) so the persisted
        // message matches exactly what the chat/status-bar displayed. The
        // thinking merge is guarded against double-appending chunk-level
        // thinking that was already folded into `fullThinking` while the
        // stream was live.
        const commitPartialIteration = () => {
          if (!iterContent && !iterThinking) return;
          const thinkMatches = [...iterContent.matchAll(THINK_TAGS_RE)];
          for (const m of thinkMatches) {
            const thinkText = m[0]
              .replace(/^<(?:think|thinking|thought|reasoning|cot|details)>/i, "")
              .replace(/<\/(?:think|thinking|thought|reasoning|cot|details)>$/i, "");
            if (thinkText && !iterThinking.includes(thinkText.slice(0, 40))) {
              iterThinking += thinkText;
            }
          }
          // Strip think tags and tool call blocks to prevent raw XML/fences from leaking to stored prose.
          const tagStripped = iterContent
            .replace(THINK_TAGS_RE, "")
            .replace(THINK_UNCLOSED_RE, "")
            .replace(THINK_MALFORMED_OPEN_RE, "")
            .replace(THINK_STANDALONE_CLOSE_RE, "")
            .replace(MODEL_SELF_INSTRUCTIONS_RE, "");
          const stripped = stripToolCallBlocks(tagStripped);
          const partial =
            collapseDuplicateLines(
              stripped || (parseToolCalls(tagStripped).length ? "" : tagStripped),
            ) ||
            // Mirror the normal post-stream fallback: thinking-only output
            // persists as prose instead of an empty message.
            (parseToolCalls(tagStripped).length === 0 ? iterThinking.trim() : "");
          if (partial) {
            fullContent += (fullContent ? "\n\n" : "") + partial;
            totalTokensOut += estimateTokens(partial);
          }
          if (iterThinking.trim()) {
            const head = iterThinking.slice(0, 80);
            if (!fullThinking.includes(head)) {
              fullThinking += (fullThinking ? "\n\n" : "") + iterThinking;
            }
          }
        };

        let authRefreshed = false;
        let retryWaitedMs = 0;
        // Retry transient errors (network, 5xx, 429) with exponential backoff.
        for (let streamAttempt = 0; ; streamAttempt++) {
          // Snapshot segment state to roll back UI segments on retry failure.
          // Splice alone cannot undo appends INTO a pre-existing last segment
          // or live fullThinking growth, so snapshot their lengths too.
          const segCountBefore = segments.length;
          const lastSegSnap = segments[segments.length - 1] as
            | (typeof segments)[number] & Record<string, unknown>
            | undefined;
          const segSnapshot = {
            lastSegIndex: segments.length - 1,
            contentLen: typeof lastSegSnap?.content === "string" ? lastSegSnap.content.length : 0,
            signatureLen: typeof lastSegSnap?.signature === "string" ? lastSegSnap.signature.length : 0,
            thoughtSignatureLen:
              typeof lastSegSnap?.thoughtSignature === "string" ? lastSegSnap.thoughtSignature.length : 0,
            fullThinkingLen: fullThinking.length,
          };
          const iterToolImages =
            isVisionModel && !screenshotImagesDisabled && screenshotImages.size > 0
              ? screenshotImages
              : undefined;
          iterContent = "";
          iterThinking = "";
          nativeToolCalls = [];
          iterMeasured = undefined;
          lastFinishReason = undefined;
          let liveGeneratedEst = 0;
          let liveGeneratedPending = "";
          let lastLiveUsageAt = 0;
          const expectToolBlocks =
            openaiTools.length > 0 || anthropicTools.length > 0 || (mode !== "chat" && !toolsRejected);
          const tcBuffer = new BufferedToolCallStream(expectToolBlocks);
          const deltaSanitizer = new StreamingDeltaSanitizer();

          // Live context-meter updates during a long single generation:
          // providers only report measured usage at iteration end, so emit a
          // throttled estimate (prompt + generated-so-far) to keep the ring moving.
          // Buffer deltas and tokenize at most once per 250ms so per-token BPE
          // encoding doesn't stall streaming or thrash the shared token LRU cache.
          const maybeEmitLiveUsage = (): void => {
            const now = Date.now();
            if (now - lastLiveUsageAt < 250) return;
            lastLiveUsageAt = now;
            if (liveGeneratedPending) {
              liveGeneratedEst += estimateTokens(liveGeneratedPending);
              liveGeneratedPending = "";
            }
            const wt = windowTokens();
            emit({
              type: "usage",
              tokensIn: wt.tokensIn,
              tokensOut: wt.tokensOut + liveGeneratedEst,
              promptTokens: lastPromptTokens + liveGeneratedEst,
              contextWindow: modelContextWindow,
              maxInputTokens: effectiveInputBudget > 0 ? Math.round(effectiveInputBudget) : undefined,
              cacheWrites: measuredCacheWrites,
              cacheReads: measuredCacheReads,
              model: req.model,
              provider: req.provider,
              estimated: true,
            });
          };

          const pushCleanDelta = (cleaned: string): void => {
            if (!cleaned) return;
            liveGeneratedPending += cleaned;
            maybeEmitLiveUsage();
            emit({ type: "delta", content: cleaned });
            const lastSeg = segments[segments.length - 1];
            if (lastSeg && lastSeg.kind === "text") {
              lastSeg.content = (lastSeg.content ?? "") + cleaned;
            } else {
              segments.push({
                kind: "text",
                id: `seg-text-${iter}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                content: cleaned,
              });
            }
          };

          const consumeProviderStream = async (gen: AsyncGenerator<StreamChunk>): Promise<MeasuredUsage | undefined> => {
            let measured: MeasuredUsage | undefined;
            for await (const chunk of gen) {
              if (chunk.type === "tools_rejected") {
                toolsRejected = true;
                setToolsRejected(conversation.id, req.provider, req.model);
                continue;
              }
              if (chunk.type === "finish") {
                lastFinishReason = normalizeFinishReason(chunk.reason);
                continue;
              }
              if (chunk.type === "usage") {
                measured = chunk.usage;
                continue;
              }
              if (chunk.type === "thinking") {
                iterThinking += chunk.text;
                liveGeneratedPending += chunk.text;
                maybeEmitLiveUsage();
                emit({ type: "thinking", content: chunk.text });
                const lastSeg = segments[segments.length - 1];
                // Append only to THIS iteration's thinking segment; never
                // merge into a previous iteration's segment (that erases
                // step boundaries the wire reconstruction relies on).
                if (
                  lastSeg &&
                  lastSeg.kind === "thinking" &&
                  typeof lastSeg.id === "string" &&
                  lastSeg.id.startsWith(`seg-think-${iter}-`)
                ) {
                  lastSeg.content = (lastSeg.content ?? "") + chunk.text;
                  fullThinking += chunk.text;
                } else {
                  fullThinking += (fullThinking ? "\n\n" : "") + chunk.text;
                  segments.push({
                    kind: "thinking",
                    id: `seg-think-${iter}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    content: chunk.text,
                  });
                }
                continue;
              }
              if (chunk.type === "signature") {
                const lastSeg = segments[segments.length - 1];
                if (
                  lastSeg &&
                  lastSeg.kind === "thinking" &&
                  typeof lastSeg.id === "string" &&
                  lastSeg.id.startsWith(`seg-think-${iter}-`)
                ) {
                  const segRec = lastSeg as unknown as Record<string, unknown>;
                  segRec.signature = String(segRec.signature ?? "") + chunk.signature;
                  segRec.thoughtSignature =
                    String(segRec.thoughtSignature ?? "") + chunk.signature;
                }
                continue;
              }
              if (chunk.type === "tool_calls") {
                nativeToolCalls = chunk.calls;
                continue;
              }
              iterContent += chunk.text;
              const safe = tcBuffer.push(chunk.text);
              if (safe) {
                pushCleanDelta(deltaSanitizer.push(safe));
              }
            }
            if (!signal?.aborted) {
              const tailProse = tcBuffer.flush();
              if (tailProse) {
                pushCleanDelta(deltaSanitizer.push(tailProse));
              }
              pushCleanDelta(deltaSanitizer.flush());
            }
            return measured;
          };

          try {
            // Only clear client thinking when retrying a failed attempt of the
            // same iteration — never wipe previous iterations' reasoning.
            if (streamAttempt > 0) {
              emit({ type: "thinking_reset" });
            }
            // `byok` was resolved once per iteration above (before the message
            // history was built) and is reused across stream attempts.
            if (!byok) {
              emit({
                type: "error",
                message: `No API key configured for ${req.provider}. Add it in Settings.`,
                code: "NO_KEY",
              });
              // Break out of BOTH the streamAttempt loop AND the iter loop.
              streamSucceeded = true; // skip the error-emit path
              throw new Error("__NO_KEY__");
            }
            let apiModel = resolveModel(req.provider, req.model);
            usedApiModel = apiModel;
            // If the model is still "auto" (no static catalog), try the first
            // stored model from the user's provider key.
            if (apiModel === "auto" && byok) {
              const readFirstStoredModel = async (): Promise<string | undefined> => {
                try {
                  const pkRow = await db.providerKey.findUnique({
                    where: { userId_provider: { userId: user.id, provider: req.provider } },
                    select: { models: true },
                  });
                  if (pkRow?.models) {
                    const parsed = JSON.parse(pkRow.models);
                    if (Array.isArray(parsed)) {
                      const first = parsed.find((m: any) => m.id && m.id !== "auto" && m.enabled !== false);
                      if (first?.id) return first.id;
                    }
                  }
                } catch { /* fall through */ }
                return undefined;
              };
              apiModel = (await readFirstStoredModel()) ?? apiModel;
              if (apiModel === "auto" && !refreshedModelsForProvider.has(req.provider)) {
                refreshedModelsForProvider.add(req.provider);
                await refreshProviderModels(user.id, req.provider as any).catch(() => {});
                apiModel = (await readFirstStoredModel()) ?? apiModel;
              }
            }
            if (apiModel === "auto") {
              emit({
                type: "error",
                message: `No model configured for ${req.provider}. Open Settings → Providers and select a model.`,
                code: "NO_MODEL",
              });
              streamSucceeded = true;
              throw new Error("__NO_MODEL__");
            }
            let maxTokens: number | undefined;
            if (resolvedMaxTokensByModel.has(apiModel)) {
              maxTokens = resolvedMaxTokensByModel.get(apiModel);
            } else {
              maxTokens = apiModel === req.model
                ? modelMaxOutput
                : await getModelMaxOutput(user.id, req.provider, apiModel);
              if (maxTokens === undefined && !refreshedModelsForProvider.has(req.provider)) {
                refreshedModelsForProvider.add(req.provider);
                // Never block first-token streaming on a local model-catalog HTTP round-trip;
                // only await catalog refresh when resolving "auto" on remote providers.
                if (!isLocalProvider(req.provider, byok?.baseUrl)) {
                  if (req.model === "auto") {
                    await refreshProviderModels(user.id, req.provider as any).catch(() => {});
                    maxTokens = await getModelMaxOutput(user.id, req.provider, apiModel);
                  } else {
                    void refreshProviderModels(user.id, req.provider as any).catch(() => {});
                  }
                }
              }
              resolvedMaxTokensByModel.set(apiModel, maxTokens);
            }
            if (budgetMaxTokens !== undefined) maxTokens = budgetMaxTokens;
            if (statuslessMaxTokens !== undefined) maxTokens = statuslessMaxTokens;
            const promptTokens = systemTokens + keptTokens;
            if (maxTokens !== undefined && modelContextWindow !== undefined && modelContextWindow > 0) {
              const remainingBudget = modelContextWindow - promptTokens;
              if (remainingBudget > 0) {
                maxTokens = Math.min(maxTokens, remainingBudget);
              }
            }
            maxTokensUsed = maxTokens;
            const planReasoningState =
              apiModel !== req.model
                ? await getModelReasoningState(user.id, req.provider, apiModel)
                : reasoningState;
            const turnKind =
              iter > 0 && truncatedHistory.some((m) => m.role === "tool")
                ? "tool_followup"
                : "initial";
            reasoningPlan = resolveReasoningPlan({
              providerId: req.provider,
              userLevel: forceLowThinking ? "low" : (req.thinkingLevel ?? planReasoningState.userLevel),
              caps: planReasoningState.caps,
              maxTokens: maxTokens ?? undefined,
              anthropicMode,
              stripReasoning: forceDisableThinking,
              hostRejectsReasoning: hostRejectsReasoning(byok?.baseUrl),
              modelRejectsReasoning: modelRejectsReasoning(byok?.baseUrl, apiModel),
              turnKind,
            });
            if (req.provider === "anthropic") {
              iterMeasured = await consumeProviderStream(
                streamAnthropic(
                  byok.baseUrl,
                  byok.apiKey,
                  apiModel,
                  iterSystemPrompt,
                  truncatedHistory,
                  effectiveTemperature,
                  signal,
                  anthropicTools,
                  maxTokens,
                  reasoningPlan,
                  imageData,
                  iterToolImages,
                ),
              );
            } else {
              const hasVisionPayload = Boolean(
                isVisionModel && ((imageData && imageData.size > 0) || (iterToolImages && iterToolImages.size > 0)),
              );
              // Size num_ctx from the actual prompt plus the configured
              // output reserve (both model-derived), capped by the resolved
              // window — no fixed context-size thresholds.
              const ollamaNumCtx =
                req.provider === "ollama" && modelContextWindow
                  ? modelContextInfo.isRuntimeOrUserPinned
                    ? modelContextWindow
                    : resolveOllamaNumCtx(
                        modelContextWindow,
                        promptTokens + resolveOutputCapTokens(modelContextWindow, ctxConfig),
                      )
                  : undefined;
              const streamGen =
                req.provider === "ollama"
                  ? streamOllamaNative(
                      byok.baseUrl,
                      byok.apiKey,
                      apiModel,
                      messagesForModel as OpenAIMessage[],
                      effectiveTemperature,
                      signal,
                      reasoningPlan,
                      openaiTools,
                      maxTokens,
                      req.provider,
                      conversation.id,
                      {
                        initiator: iter === 0 ? "user" : "agent",
                        hasVision: hasVisionPayload,
                        numCtx: ollamaNumCtx,
                      },
                    )
                  : streamOpenAICompatible(
                      byok.baseUrl,
                      byok.apiKey,
                      apiModel,
                      messagesForModel as OpenAIMessage[],
                      effectiveTemperature,
                      signal,
                      reasoningPlan,
                      openaiTools,
                      maxTokens,
                      req.provider,
                      conversation.id,
                      {
                        initiator: iter === 0 ? "user" : "agent",
                        hasVision: hasVisionPayload,
                        userId: user.id,
                      },
                    );
              // Queued turns actually present in this call's truncated
              // history are being read by the model NOW — validate them to
              // the client (mark clears at read time, not run end).
              if (queuedTurnsPending.length > 0) {
                const newlyRead = queuedTurnsPending.filter(
                  (id) =>
                    !consumedQueuedTurns.has(id) &&
                    truncatedHistory.some((m) => m.id === id),
                );
                if (newlyRead.length > 0) {
                  for (const id of newlyRead) consumedQueuedTurns.add(id);
                  try {
                    emit({ type: "queued_consumed", ids: newlyRead });
                  } catch {
                    /* emit may be closed */
                  }
                }
              }
              iterMeasured = await consumeProviderStream(streamGen);
            }
            iterContent = tcBuffer.getFullText();

            // Commit this iteration's provider-measured usage (Grounded
            // Context). When the provider reported usage, it REPLACES the
            // BPE estimate in the persisted/emitted totals; otherwise the
            // estimate remains the fallback (clearly "not reported").
            if (iterMeasured) {
              measuredIterations++;
              if (iterMeasured.promptTokens !== undefined) {
                measuredTokensIn += iterMeasured.promptTokens;
                lastMeasuredPromptTokens = iterMeasured.promptTokens;
                lastPromptTokens = iterMeasured.promptTokens;
                lastPromptTokensEstimated = false;
              }
              if (iterMeasured.completionTokens !== undefined) {
                measuredTokensOut += iterMeasured.completionTokens;
              }
              measuredCacheReads += iterMeasured.cacheReadTokens ?? 0;
              measuredCacheWrites += iterMeasured.cacheWriteTokens ?? 0;

              // Live context update: emit measured usage on every iteration so
              // the status-bar indicator grows in real time as the agent works
              // and — critically — keeps the latest reading when the client
              // aborts mid-run instead of waiting for the single end-of-run
              // event. Emitted only when the provider reported usage, so the
              // ring keeps its "usage not reported" empty state for providers
              // that never send measurements (no invented heuristic fill).
              emit({
                type: "usage",
                ...windowTokens(),
                promptTokens: lastPromptTokens,
                contextWindow: modelContextWindow,
                maxInputTokens: effectiveInputBudget > 0 ? Math.round(effectiveInputBudget) : undefined,
                cacheWrites: measuredCacheWrites,
                cacheReads: measuredCacheReads,
                model: req.model,
                provider: req.provider,
                estimated: lastPromptTokensEstimated,
              });

              // Realtime auto-compact: the pre-call check at the top of the
              // loop only runs when ANOTHER model call is about to happen. A
              // run whose final (or late) response crossed the threshold would
              // otherwise sit above the line until the next user message.
              // Start the summary in the background now so the next pre-call
              // check swaps it in instead of stalling the run.
              if (
                iterMeasured.promptTokens !== undefined &&
                !signal?.aborted &&
                !autoCompactTriggered &&
                effectiveInputBudget > 0
              ) {
                const postResponseTokens = Math.max(preTruncationTokens, lastPromptTokens);
                if (postResponseTokens >= COMPACTION_TRIGGER_RATIO * effectiveInputBudget) {
                  console.log(
                    `[context] auto-compact precompute started post-response: context=${postResponseTokens} (${Math.round((postResponseTokens / effectiveInputBudget) * 100)}% of effective budget=${Math.round(effectiveInputBudget)})`,
                  );
                  await startCompactionPrecompute(effectiveInputBudget, contextBudget?.preserveRecentTokens);
                }
              }
            }

            // Extract <think> content into iterThinking BEFORE stripping it.
            // Some models (DeepSeek, StepFun, Qwen) route ALL
            // their output through <think>...</think> tags in the content
            // stream rather than using a separate reasoning_content field.
            // Without this, stripping the tags leaves iterContent empty and
            // iterThinking empty, causing a false EMPTY_RESPONSE error even
            // though the model produced real output (163 tokens etc.).
            {
              const thinkMatches = [...iterContent.matchAll(THINK_TAGS_RE)];
              for (const m of thinkMatches) {
                const thinkText = m[0].replace(/^<(?:think|thinking|thought|reasoning|cot|details)>/i, "").replace(/<\/(?:think|thinking|thought|reasoning|cot|details)>$/i, "");
                if (thinkText && !iterThinking.includes(thinkText.slice(0, 40))) {
                  // Only add to iterThinking if it wasn't already captured
                  // via the streaming chunk path (to avoid duplication).
                  // Segment attribution is per-iteration (no fullThinking
                  // dedupe): repeated reasoning openers across iterations
                  // must still start their own segment, or the wire
                  // reconstruction loses step boundaries and goes stale.
                  iterThinking += thinkText;
                  emit({ type: "thinking", content: thinkText });
                  const lastSeg = segments[segments.length - 1];
                  if (
                    lastSeg &&
                    lastSeg.kind === "thinking" &&
                    typeof lastSeg.id === "string" &&
                    lastSeg.id.startsWith(`seg-think-${iter}-`)
                  ) {
                    lastSeg.content = (lastSeg.content ?? "") + thinkText;
                    fullThinking += thinkText;
                  } else {
                    fullThinking += (fullThinking ? "\n\n" : "") + thinkText;
                    segments.push({
                      kind: "thinking",
                      id: `seg-think-${iter}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                      content: thinkText,
                    });
                  }
                }
              }
            }

            // Now strip think tags from iterContent so parseToolCalls and the
            // empty-response check work against the actual prose/tool output.
            iterContent = iterContent.replace(THINK_TAGS_RE, "");
            // Also strip unclosed <think> tags (e.g. streaming ended before
            // the closing tag — some models sometimes do this).
            iterContent = iterContent.replace(THINK_UNCLOSED_RE, "");
            // Strip malformed <think tags without a closing `>` (some models
            // output `<think\n\nHello` instead of `<think>...</think>`).
            iterContent = iterContent.replace(THINK_MALFORMED_OPEN_RE, "");
            // Also strip standalone </think> tags (model sends closing
            // tag without an opening tag).
            iterContent = iterContent.replace(THINK_STANDALONE_CLOSE_RE, "");

            // Content deltas already emitted per-chunk during streaming.

            // If the reasoning echo was enabled by the retry path above and
            // this request SUCCEEDED, remember the gateway so future
            // requests include the echo from the start.
            if (echoUpgradedThisIteration && byok) {
              rememberReasoningEchoRequired(byok.baseUrl);
            }
            // If the reasoning parameters were stripped by the retry ladder
            // and this request SUCCEEDED, remember the host AND the specific
            // model so future requests skip reasoning parameters from the
            // start. Model-scoped learning (gateways where reasoning support
            // varies per model) is recorded alongside the host-level flag;
            // only the confirmed success path marks either
            // (see learn.ts) — a bare 400/405/422 with an unrelated cause
            // (bad model, malformed body) would otherwise disable reasoning
            // for the whole process or endpoint.
            if (stripRetryPending && byok) {
              rememberReasoningRejected(byok.baseUrl);
              rememberModelRejectsReasoning(byok.baseUrl, apiModel);
              stripRetryPending = false;
            }

            streamSucceeded = true;
            DEAD_MODEL_404_COUNTS.delete(`${user.id}:${req.provider}:${usedApiModel ?? req.model}`);
            DEAD_MODEL_404_COUNTS.delete(`${user.id}:${req.provider}:${req.model}`);
            break;
          } catch (err) {
            lastStreamError = err;
            // Self-heal unknown windows from provider-reported limits so the
            // next run compacts against the real cap.
            const learnedLimit =
              (err as { contextWindowLimit?: number })?.contextWindowLimit ??
              parseProviderContextLimit(
                err instanceof Error
                  ? `${err.message} ${((err as { responseBody?: string }).responseBody ?? "")}`
                  : "",
              );
            if (learnedLimit) {
              // Awaited + cache-busted: later iterations of THIS run must
              // budget against the provider's real cap, not the stale
              // resolved window cached at run start.
              await learnContextWindow(user.id, req.provider, usedApiModel ?? req.model, learnedLimit).catch(() => {});
              cachedContextInfo = undefined;
              cachedContextWindow = undefined;
            }
            // Roll back segments to before this attempt so failed stream
            // data doesn't leak into the retry's output, creating duplicate
            // or out-of-order segments (thinking blocks, text fragments).
            // EXCEPT on abort: the client already received and displayed
            // this attempt's deltas — rolling them back would sever the
            // persisted message from what the user saw.
            if (!signal?.aborted) {
              // Undo appends into the pre-existing last segment + live thinking.
              const snapSeg = segments[segSnapshot.lastSegIndex] as
                | (typeof segments)[number] & Record<string, unknown>
                | undefined;
              if (snapSeg) {
                if (typeof snapSeg.content === "string") {
                  snapSeg.content = snapSeg.content.slice(0, segSnapshot.contentLen);
                }
                if (typeof snapSeg.signature === "string") {
                  snapSeg.signature = snapSeg.signature.slice(0, segSnapshot.signatureLen);
                }
                if (typeof snapSeg.thoughtSignature === "string") {
                  snapSeg.thoughtSignature = snapSeg.thoughtSignature.slice(
                    0,
                    segSnapshot.thoughtSignatureLen,
                  );
                }
              }
              fullThinking = fullThinking.slice(0, segSnapshot.fullThinkingLen);
              if (segments.length > segCountBefore) {
                segments.splice(segCountBefore);
              }
            }
            // The failed attempt's partial stream is discarded (segments
            // rolled back above). Clear the buffers so a later abort during
            // this retry's backoff cannot commit content whose segments were
            // already rolled back — the persisted message would otherwise
            // carry text its own segment list contradicts (the client's live
            // view of transient-failure deltas is a pre-existing artifact;
            // the DB must stay self-consistent).
            if (!signal?.aborted) {
              iterContent = "";
              iterThinking = "";
            }
            // Special sentinel for the no-key case — break BOTH loops.
            if (err instanceof Error && (err.message === "__NO_KEY__" || err.message === "__NO_MODEL__")) {
              streamSucceeded = true; // skip error-emit; we already emitted the user-facing event
              break;
            }
            if (signal?.aborted) {
              // Client disconnected — don't retry, just break.
              streamSucceeded = true; // skip error-emit (abort is intentional)
              break;
            }
            // Provider reported its real context cap: retrying the same
            // oversized prompt only re-fails. Bail to the next iteration,
            // whose pre-call check compacts against the learned window
            // and retries there (bounded per run).
            if (learnedLimit && overflowCompactRetries < 2) {
              overflowCompactRetries++;
              overflowRetryNextIter = true;
              break;
            }
            // Retry with reasoning echo enabled if gateway returns 4xx when past thinking exists.
            const errStatus = getErrorStatusCode(err);
            if (errStatus === 401 && !authRefreshed && byok?.refreshAuth) {
              const refreshed: ResolvedProviderAuth | null = await byok.refreshAuth().catch(() => null);
              if (refreshed) {
                cachedByok = refreshed;
                byok = refreshed;
                authRefreshed = true;
                streamAttempt--;
                continue;
              }
            }
            if (
              !echoReasoning &&
              echoUpgradedThisIteration === false &&
              byok &&
              typeof errStatus === "number" &&
              errStatus >= 400 &&
              errStatus < 500 &&
              errStatus !== 408 &&
              errStatus !== 429 &&
              truncatedHistory.some((m) => !!(m.thinking && m.thinking.trim()))
            ) {
              echoReasoning = true;
              echoForEstimates = true;
              echoUpgradedThisIteration = true;
              messagesForModel = toOpenAIMessagesWithTools(
                iterSystemPrompt,
                truncatedHistory,
                imageData,
                isVisionModel,
                true,
                iterToolImages,
              );
              streamAttempt--; // do not consume the stream-attempt budget
              continue;
            }
            const errMsgForImageCheck = `${err instanceof Error ? err.message : String(err)} ${(err as { responseBody?: string })?.responseBody ?? ""}`;
            const imagePayloadInFlight =
              (imageData && imageData.size > 0) ||
              (!screenshotImagesDisabled && screenshotImages.size > 0);
            const skipThinkingStripForImageError =
              imagePayloadInFlight &&
              isImageRejectionError(getErrorStatusCode(err) ?? undefined, errMsgForImageCheck);

            // Fall back automatically on parameter rejection client errors (400/405/422).
            if (!skipThinkingStripForImageError && !forceDisableThinking && reasoningPlan?.kind === "params") {
              const errStatus = getErrorStatusCode(err);
              if (req.provider === "anthropic" && anthropicMode === "adaptive" && errStatus === 400) {
                // Retry Anthropic adaptive thinking with extended thinking on 400.
                console.warn("[executor] Anthropic adaptive thinking rejected (400). Retrying with extended thinking:", err);
                anthropicMode = "extended";
                streamAttempt--;
                continue;
              }
              if (req.provider === "anthropic" && anthropicMode === "extended" && errStatus === 400) {
                // Retry Anthropic extended thinking without thinking parameters on 400.
                console.warn("[executor] Anthropic extended thinking rejected (400). Retrying without thinking parameters:", err);
                forceDisableThinking = true;
                streamAttempt--;
                continue;
              }
              if (errStatus === 400 || errStatus === 405 || errStatus === 422) {
                // Flag behavioral scheme learning on parameter failure.
                if (isBehavioralScheme(reasoningPlan.scheme)) {
                  stripRetryPending = true;
                }
                console.warn("[executor] Request with thinking parameters failed. Retrying without thinking parameters:", err);
                forceDisableThinking = true;
                streamAttempt--; // do not consume a transient streamAttempt counter
                continue;
              }
            }
            // Probe parameter recovery on statusless upstream error frames (HTTP 200 with error JSON).
            if ((err as any)?.statuslessUpstream && !statuslessRetried && !statuslessEchoProbed) {
              const regMax = (await peekModelInRegistry(usedApiModel ?? req.model, req.provider, { core: true }).catch(() => null))?.maxOutput;
              const oversized =
                maxTokensUsed !== undefined && regMax !== undefined && maxTokensUsed > regMax;
              if (oversized) {
                // Cap max_tokens to the model's documented registry max —
                // never above an official cap.
                statuslessMaxTokens = regMax;
                maxTokensUsed = regMax;
              }
              if (reasoningPlan?.kind === "params") {
                // Probe 1: reasoning parameters were in flight — strip them.
                statuslessRetried = true;
                console.warn("[executor] Statusless upstream error with reasoning parameters in flight — retrying stripped:", err);
                forceDisableThinking = true;
                streamAttempt--; // do not consume a transient streamAttempt counter
                continue;
              }
              // Probe 2: test reasoning echo if past thinking text is present.
              if (
                !echoReasoning &&
                byok &&
                truncatedHistory.some((m) => !!(m.thinking && m.thinking.trim()))
              ) {
                statuslessEchoProbed = true;
                echoReasoning = true;
                echoForEstimates = true;
                echoUpgradedThisIteration = true;
                messagesForModel = toOpenAIMessagesWithTools(
                  iterSystemPrompt,
                  truncatedHistory,
                  imageData,
                  isVisionModel,
                  true,
                  iterToolImages,
                );
                console.warn("[executor] Statusless upstream error — probing with reasoning-content echo:", err);
                streamAttempt--; // do not consume a transient streamAttempt counter
                continue;
              }
            }
            const msg = err instanceof Error ? err.message : String(err);
            const status = getErrorStatusCode(err);

            // Upstream image payload rejection fallback: if the provider rejected a multimodal payload
            // with 400, 413, 415, or 422 (malformed/oversize/unsupported-media), drop image blocks
            // and retry with text preview immediately. 500 is deliberately excluded:
            // it is usually transient and unrelated to images — retrying text-only
            // would mask the outage and burn the image budget path.
            // Clearing `imageData` covers the Anthropic path (which builds from
            // truncatedHistory+imageData each attempt); rebuilding
            // `messagesForModel` covers the OpenAI-compatible path (built once).
            if (
              ((imageData && imageData.size > 0) || (!screenshotImagesDisabled && screenshotImages.size > 0)) &&
              (status === 400 || status === 413 || status === 415 || status === 422)
            ) {
              console.warn(`[executor] Upstream rejected image payload (status ${status}) — falling back to text-only representation:`, msg.slice(0, 120));
              imageData = undefined;
              historyImagesDisabled = true;
              screenshotImagesDisabled = true;
              messagesForModel = toOpenAIMessagesWithTools(
                iterSystemPrompt,
                truncatedHistory,
                undefined,
                false,
                echoReasoning,
              );
              continue;
            }

            const is429 = isRateLimitedError(err);
            const isOverloaded = isOverloadedError(err);
            const isNet = isNetworkError(err);
            const isTransient = isTransientStreamError(err);
            const isLocalConnRefused =
              isLocalProvider(req.provider, byok?.baseUrl) && isConnectionRefusedError(err);
            const maxAttempts = retryAttemptLimit(
              is429,
              isNet,
              isPermanentDnsError(err),
              isLocalConnRefused,
              isOverloaded,
            );
            if (!isTransient || streamAttempt >= maxAttempts - 1) {
              // Non-retryable, or retries exhausted — fall through to emit + break.
              streamSucceeded = false;
              break;
            }
            // Transient — wait and retry with exponential backoff + jitter or header reset,
            // bounded by the cumulative per-call retry budget.
            const headerMs = (err as any)?.retryAfterMs || parseRetryHeader((err as any)?.retryAfter);
            const plannedDelay = retryBackoffMs(streamAttempt, is429 || isOverloaded, headerMs);
            const delay = retryDelayWithinBudget(retryWaitedMs, plannedDelay);
            if (delay === null) {
              streamSucceeded = false;
              break;
            }
            retryWaitedMs += delay;

            emit({
              type: "rate_limit_retry",
              retryAfterMs: delay,
              attempt: streamAttempt + 1,
              maxAttempts,
              conversationId: conversation.id,
            });

            console.warn(
              `[stream-retry] attempt ${streamAttempt + 1}/${maxAttempts} after ${Math.round(delay)}ms: ${msg.slice(0, 120)}`,
            );

            // Fine-grained sleep loop checking for client abort signal
            const startTime = Date.now();
            while (Date.now() - startTime < delay) {
              if (signal?.aborted) {
                break;
              }
              await new Promise((r) => setTimeout(r, Math.min(1000, delay - (Date.now() - startTime))));
            }

            if (signal?.aborted) {
              streamSucceeded = true; // skip error-emit (abort is intentional)
              break;
            }
          }
        }

        if (overflowRetryNextIter) {
          // Learned-window overflow: skip error/tool handling; the next
          // iteration compacts against the real cap and retries the step.
          overflowRetryNextIter = false;
          continue;
        }

        if (!streamSucceeded) {
          const msg =
            lastStreamError instanceof Error
              ? lastStreamError.message
              : "Streaming failed.";
          // Surface the upstream response body if present, so users can see the
          // actual reason NIM (or another gateway) rejected the request — e.g.
          // quota exhausted, invalid model id, etc. Many gateways return 429
          // with an explanatory JSON body that is otherwise swallowed.
          let enriched = msg;
          const lastErr = lastStreamError as Error & { responseBody?: string; translated?: boolean };
          // Surface the upstream response body if present, so users can see the
          // actual reason NIM (or another gateway) rejected the request — e.g.
          // quota exhausted, invalid model id, etc. Many gateways return 429
          // with an explanatory JSON body that is otherwise swallowed. Errors
          // already translated into an actionable message keep just that.
          if (lastErr.responseBody && !lastErr.translated) {
            const body = lastErr.responseBody;
            if (body && !msg.includes(body)) {
              enriched = `${msg} | upstream body: ${body}`;
            }
          }
          // On 404, append a hint — the model may have been retired by the provider
          // but still listed in /models. Suggest refreshing the model list.
          const status = getErrorStatusCode(lastStreamError);
          if (status === 404) {
            enriched += `\n\nThis model may no longer be available on ${req.provider}. Try refreshing your model list in Settings → Providers, or switch to a different model.`;
            const targetModelId = usedApiModel ?? req.model;
            if (targetModelId && targetModelId !== "auto") {
              const deadKey = `${user.id}:${req.provider}:${targetModelId}`;
              const count = (DEAD_MODEL_404_COUNTS.get(deadKey) ?? 0) + 1;
              if (!DEAD_MODEL_404_COUNTS.has(deadKey) && DEAD_MODEL_404_COUNTS.size >= MAX_DEAD_MODEL_404_ENTRIES) {
                const oldestKey = DEAD_MODEL_404_COUNTS.keys().next().value;
                if (oldestKey !== undefined) DEAD_MODEL_404_COUNTS.delete(oldestKey);
              }
              DEAD_MODEL_404_COUNTS.set(deadKey, count);
              if (count >= 2 || isExplicitMissingModelError(lastStreamError)) {
                DEAD_MODEL_404_COUNTS.delete(deadKey);
                disableDeadModel(user.id, req.provider, targetModelId).catch(() => {});
              }
            }
          }
          emit({ type: "error", message: enriched, code: "STREAM_ERROR" });
          break;
        }
        if (!streamSucceeded) {
          break;
        }
        if (
          lastStreamError instanceof Error &&
          (lastStreamError.message === "__NO_KEY__" || lastStreamError.message === "__NO_MODEL__")
        ) {
          break;
        }
        if (signal?.aborted) {
          // Commit whatever this iteration streamed (partial or complete)
          // so the final persist below keeps it in the transcript — the
          // client has already displayed these deltas.
          commitPartialIteration();
          break;
        }

        // If the model used the native function-calling API, we use those tool
        // calls directly (no text parsing needed). Otherwise, we parse the
        // text content for tool-call syntax (the text-fallback path).
        let toolCalls: ParsedToolCall[];
        if (nativeToolCalls.length > 0) {
          toolCalls = nativeToolCalls.map((c) => {
            let args: Record<string, unknown> = {};
            let argsParseError: string | undefined;
            try {
              const raw = typeof c.arguments === "string"
                ? c.arguments.trim()
                : c.arguments
                  ? JSON.stringify(c.arguments)
                  : "";
              let parsed: any = tryJson(raw);
              if (!parsed && raw) {
                try { parsed = JSON.parse(raw); } catch {}
              }
              if (typeof parsed === "string") {
                try { parsed = JSON.parse(parsed); } catch {}
              }
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                if (parsed.input && typeof parsed.input === "object" && !Array.isArray(parsed.input)) {
                  parsed = parsed.input;
                } else if (parsed.parameters && typeof parsed.parameters === "object" && !Array.isArray(parsed.parameters)) {
                  parsed = parsed.parameters;
                } else if (parsed.arguments && typeof parsed.arguments === "object" && !Array.isArray(parsed.arguments)) {
                  parsed = parsed.arguments;
                }
                args = parsed as Record<string, unknown>;
              } else if (raw) {
                // Registered tool name + unparseable args is almost always
                // output-token truncation, not a malformed call intent.
                // Surface that instead of executing with empty args.
                argsParseError =
                  "Tool call arguments were truncated or invalid JSON (likely hit the output token limit). Split the operation into smaller calls and retry.";
              }
            } catch {
              if (c.arguments) {
                argsParseError =
                  "Tool call arguments were truncated or invalid JSON (likely hit the output token limit). Split the operation into smaller calls and retry.";
              }
            }
            return {
              toolName: c.name,
              args,
              raw: "",
              startIndex: -1,
              endIndex: -1,
              thought_signature: c.thought_signature,
              thoughtSignature: c.thoughtSignature,
              ...(argsParseError ? { argsParseError } : {}),
            };
          });
        } else {
          toolCalls = parseToolCalls(iterContent);
        }

        // A response is empty only if ALL of these are true:
        //   - no prose content (iterContent is blank after think-tag stripping)
        //   - no thinking / reasoning content (iterThinking is blank)
        //   - no text-parsed tool calls
        //   - no native function-calling tool calls (nativeToolCalls from the API)
        // Native tool calls mean the model DID respond — via the FC API instead
        // of prose — so nativeToolCalls.length > 0 is always non-empty.
        if (
          !iterContent.trim() &&
          !iterThinking.trim() &&
          toolCalls.length === 0 &&
          nativeToolCalls.length === 0 &&
          !emptyRetried
        ) {
          // Budget starvation: when the stream ended with
          // `finish_reason: "length"` and no output, the model spent its
          // entire completion budget (DeepSeek's official thinking-mode
          // docs state reasoning tokens count against max_tokens). Retry
          // once with the model's documented maximum output tokens from
          // the models.dev registry — no invented values, no stripping
          // tools/thinking.
          if (lastFinishReason === "length" && !budgetRetried) {
            const reg = await peekModelInRegistry(usedApiModel ?? req.model, req.provider, { core: true });
            if (reg?.maxOutput !== undefined && (maxTokensUsed === undefined || maxTokensUsed < reg.maxOutput)) {
              budgetRetried = true;
              budgetMaxTokens = reg.maxOutput;
              continue;
            }
          }
          emptyRetried = true;
          const nudge = openaiTools.length > 0 || anthropicTools.length > 0
            ? "Your previous response was empty. If your API or model does not support tool definitions, please respond to the user in plain text instead."
            : "Your previous response was empty. Please respond or call a tool.";
          // Disable native tools for the retry — some providers/models
          // reject or get confused by tool definitions and return empty.
          if (openaiTools.length > 0 || anthropicTools.length > 0) {
            openaiTools = [];
            anthropicTools = [];
            // Also disable thinking — if a model has both issues (tool rejection
            // and empty responses with thinking), we want to eliminate both
            // variables on the retry rather than erroring out.
            forceDisableThinking = true;
            // Also swap to text-fallback system prompt so the model knows
            // to output tool calls as JSON text rather than the native API.
            if (baseSystemPrompt === NATIVE_SYSTEM_PROMPT) {
              baseSystemPrompt = buildTextFallbackSystemPrompt(enabledTools, mode);
              systemPrompt = recompose(baseSystemPrompt);
            }
          } else {
            // No tools were present — empty might be thinking-related.
            // Only disable thinking as a fallback when tools weren't involved.
            forceDisableThinking = true;
          }
          try {
            await db.message.create({
              data: {
                conversationId: conversation.id,
                role: "user",
                content: nudge,
              },
            });
          } catch {
            /* ignore persist errors */
          }
          continue;
        }
        if (
          !iterContent.trim() &&
          !iterThinking.trim() &&
          toolCalls.length === 0 &&
          nativeToolCalls.length === 0 &&
          emptyRetried
        ) {
          // Third fallback: strip all non-essential system prompt blocks.
          // Some models (e.g. via some gateways) reject or ignore prompts that
          // include capability/discovery/env blocks they don't understand.
          // If we haven't tried this yet, strip everything but base + toolSection.
          if (!emptyBarePromptTried) {
            emptyBarePromptTried = true;
            baseSystemPrompt = buildTextFallbackSystemPrompt(enabledTools, mode);
            systemPrompt = recompose(baseSystemPrompt, true);
            forceDisableThinking = true;
            openaiTools = [];
            anthropicTools = [];
            try {
              await db.message.create({
                data: {
                  conversationId: conversation.id,
                  role: "user",
                  content: "Your previous response was empty. Please respond directly in plain text without any special formatting.",
                },
              });
            } catch {
              /* ignore persist errors */
            }
            continue;
          }
          const lengthNote =
            lastFinishReason === "length"
              ? " The stream ended with finish_reason \"length\": the model exhausted its max_tokens output budget — reasoning tokens count against it (DeepSeek's official thinking-mode docs). Raise the model's output limit or reduce thinking effort."
              : "";
          emit({
            type: "error",
            message:
              "The model returned an empty response after retrying. The model may not support this mode or the request was too large. Try a different model or clear the conversation." +
              lengthNote,
            code: "EMPTY_RESPONSE",
          });
          break;
        }

        // If the model produced no parseable tool call but the response
        // looks like a malformed tool attempt, give it a chance to retry with
        // the canonical format. Fires up to 2 times per run (not just iter 0)
        // because the model may narrate edits on later iterations too (e.g.
        // after reading a file, it shows the fixed code instead of calling
        // edit_file). SKIP this nudge if we got native tool calls (they're
        // always well-formed — no need to nudge).
        if (
          enabledTools.length > 0 &&
          nativeToolCalls.length === 0 &&
          toolCalls.length === 0 &&
          nudged < 2 &&
          detectToolAttempt(iterContent)
        ) {
          nudged++;
          totalTokensOut += estimateTokens(iterContent);
          // Persist the botched attempt so the next iteration's history
          // includes it for self-correction.
          try {
            await db.message.update({
              where: { id: assistantMsg.id },
              data: {
                content: iterContent,
                tokensIn: totalTokensIn,
                tokensOut: totalTokensOut,
                latencyMs: Date.now() - startedAt,
              },
            });
            // Mirror into the run cache — this row was already loaded (empty
            // content) and the delta fetch cannot see content updates.
            pendingRowUpdates.set(assistantMsg.id, {
              content: iterContent,
              segments: segments.length ? JSON.stringify(segments) : null,
            });
          } catch {
            /* ignore persist errors */
          }
          try {
            await db.message.create({
              data: {
                conversationId: conversation.id,
                role: "user",
                content: TOOL_NUDGE_MESSAGE,
              },
            });
          } catch {
            /* ignore persist errors */
          }
          // Don't add iterContent to fullContent — this iteration is not
          // the final answer. The loop continues to the next iteration.
          continue;
        }

        const cleaned =
          collapseDuplicateLines(
            stripToolCallBlocks(iterContent) ||
            (toolCalls.length ? "" : iterContent),
          );

        if (cleaned) {
          fullContent += (fullContent ? "\n\n" : "") + cleaned;
          totalTokensOut += estimateTokens(cleaned);
        }

        // Cross-iteration convergence check: detect when the model is
        // producing identical text output across consecutive iterations
        // (the "output loop" pattern — same planning paragraph repeated).
        const convergence = convergenceDetector.record(cleaned, toolCalls);
        if (convergence === "warn") {
          // Warning threshold reached — inject a system-level correction.
          // Strip duplicate text from the accumulated response.
          if (cleaned && fullContent.endsWith(cleaned)) {
            fullContent = fullContent.slice(0, -(cleaned.length)).replace(/\n\n$/, "");
          }
          try {
            await db.message.create({
              data: {
                conversationId: conversation.id,
                role: "user",
                content:
                  "[SYSTEM ERROR: Output loop detected. You produced identical " +
                  "text output in consecutive iterations — you are not making " +
                  "progress. CHANGE your approach, use different tools, or " +
                  "provide your final answer. Do NOT repeat the same plan.]",
              },
            });
          } catch { /* best-effort */ }
        } else if (convergence === "break") {
          // Maximum consecutive identical output reached — force-terminate.
          // Cycle breaks (ABAB…/ABC…/ABCD…/rotation) report the signature-window
          // length (8/9/12) via lastConsecutive; prose breaks report the
          // repetition count. lastCycleKind distinguishes the two in prose.
          if (cleaned && fullContent.endsWith(cleaned)) {
            fullContent = fullContent.slice(0, -(cleaned.length)).replace(/\n\n$/, "");
          }
          const cycleKind = convergenceDetector.lastCycleKind;
          if (cycleKind === "poll") {
            // Waiting on background work is not a failure: end the turn and
            // let the delivery watcher wake the conversation with reports.
            const notice =
              `\n\n---\n⏳ Waiting on background subagents — ending this turn. ` +
              "Their reports will arrive automatically when they finish.";
            emit({
              type: "delta",
              content: notice,
            });
            fullContent += notice;
            break;
          }
          const breakDetail =
            cycleKind && cycleKind !== "prose"
              ? `repeating tool cycle detected (${cycleKind} pattern over ${convergenceDetector.lastConsecutive} tool calls)`
              : `identical output detected in ${convergenceDetector.lastConsecutive} consecutive iterations`;
          emit({
            type: "delta",
            content:
              `\n\n---\n⚠️ **Agent terminated**: ${breakDetail} without progress. Please review and retry with ` +
              "a refined prompt or break the task into smaller steps.",
          });
          break;
        }

        // No tool calls → this iteration is the final answer, UNLESS the model
        // only emitted reasoning/thinking without outputting prose or tools
        // (e.g. model says "Let me read the remaining config files..." but stops mid-turn).
        if (toolCalls.length === 0) {
          // Completion-integrity nudge now fires at the loop top (see near
          // iterSystemPrompt); the post-hoc variant re-answered after an
          // already-streamed summary, duplicating it.
          // Subagents handed to the background delivery watcher either way, so
          // the model is NEVER asked to wait on them: once we hit a turn the
          // model did not use for real work (no tools, no prose) while reports
          // are still undelivered, hand off immediately and end the run. The
          // delivery watcher posts each report as a user message and publishes
          // the wake event; the client's sentinel autoWake run then synthesizes
          // the final answer. This prevents the "subagent is still running,
          // let me check once more" stall loop in the main conversation.
          const breakDrained = await persistQueuedSubagentReports(user.id, conversation.id, emit);
          // Backdated report rows (createdAt anchored to session completion)
          // can sort below the delta cursor, so the next loadHistoryOnce would
          // silently skip them and a queued-turn continuation would reason
          // without them. Mirror the created rows into the run cache now —
          // id-deduped, because a recent row may legitimately be re-yielded by
          // the next cursor delta.
          for (const row of breakDrained) {
            if (cachedRows.some((c) => c.id === row.id)) continue;
            const rr = toCachedRow(row);
            const idx = cachedRows.findIndex(
              (c) => c.createdAt > row.createdAt
                || (c.createdAt.getTime() === row.createdAt.getTime() && c.id > row.id),
            );
            if (idx === -1) cachedRows.push(rr);
            else cachedRows.splice(idx, 0, rr);
            tokenMemo.delete(row.id);
          }
          const pendingSubagentsNow = getSubagents(user.id, conversation.id);
          const undeliveredNow = pendingSubagentsNow.filter(
            (sa) => !isSubagentReportDelivered(user.id, conversation.id, sa.id),
          );
          const waitingOnSubagents = undeliveredNow.length > 0;
          if (waitingOnSubagents) {
            void deferSubagentDelivery(user.id, conversation.id, undeliveredNow.map((sa) => sa.id));
          }

          if (!cleaned.trim() && iterThinking.trim() && !thinkingOnlyNudged && !waitingOnSubagents) {
            if (lastFinishReason === "length" && !budgetRetried) {
              const reg = await peekModelInRegistry(usedApiModel ?? req.model, req.provider, { core: true });
              if (reg?.maxOutput !== undefined && (maxTokensUsed === undefined || maxTokensUsed < reg.maxOutput)) {
                budgetRetried = true;
                budgetMaxTokens = reg.maxOutput;
                if (normalizeThinkingLevel(rawUserLevel) === "default") {
                  forceLowThinking = true;
                }
                continue;
              }
            }
            thinkingOnlyNudged = true;
            if (normalizeThinkingLevel(rawUserLevel) === "default") {
              forceLowThinking = true;
            }
            try {
              await db.message.create({
                data: {
                  conversationId: conversation.id,
                  role: "user",
                  content: "Please proceed and output your response or execute the necessary tools.",
                },
              });
            } catch {
              /* ignore persist errors */
            }
            continue;
          }

          // Prose truncated by the output budget: persist the partial, then
          // continue in a fresh iteration instead of presenting a cut-off
          // answer as complete. Bounded per run.
          if (
            cleaned.trim() &&
            lastFinishReason === "length" &&
            toolCalls.length === 0 &&
            nativeToolCalls.length === 0 &&
            lengthContinuations < 3 &&
            !waitingOnSubagents
          ) {
            lengthContinuations++;
            try {
              // Persist the ACCUMULATED answer (all chunks), not just this
              // iteration's — otherwise a second continuation overwrites
              // chunk 1 in history and the model loses it.
              await db.message.update({
                where: { id: assistantMsg.id },
                data: {
                  content: fullContent,
                  thinking: fullThinking || null,
                  segments: segments.length ? JSON.stringify(segments) : null,
                  tokensIn: totalTokensIn,
                  tokensOut: totalTokensOut,
                  latencyMs: Date.now() - startedAt,
                },
              });
              pendingRowUpdates.set(assistantMsg.id, {
                content: fullContent,
                thinking: fullThinking || null,
                segments: segments.length ? JSON.stringify(segments) : null,
              });
            } catch {
              /* ignore persist errors */
            }
            try {
              await db.message.create({
                data: {
                  conversationId: conversation.id,
                  role: "user",
                  content:
                    "Your previous response was cut off because it exceeded the output limit. Continue exactly from where you stopped — do not repeat anything you already said.",
                },
              });
            } catch {
              /* ignore persist errors */
            }
            continue;
          }

          if (!cleaned.trim() && iterThinking.trim()) {
            const fallbackProse = iterThinking.trim();
            fullContent += (fullContent ? "\n\n" : "") + fallbackProse;
            totalTokensOut += estimateTokens(fallbackProse);
          }

          // Before breaking, the subagent deferral above already handed any
          // pending subagents to the background delivery watcher, so this final
          // break simply ends the run. No blocking await, no polling rounds.
          // Reports drained here (or in the finally) arrived after the model's
          // final answer — the finally fires a wake so they get synthesized.
          drainedAfterAnswer += breakDrained.length;

          // Real queuing (user→main loop): a turn drained at this iteration's
          // top WAS in history, so this final answer just responded to it —
          // clear the pending marker and finish. A turn queued DURING this
          // iteration's streaming was never in history, so the loop must
          // continue one more iteration to pick it up and answer it — never
          // break while a queued turn is unanswered. Check the late queue
          // first: a turn queued mid-iteration wins over the drained marker.
          if ((await drainCompletedBgCommandIntoLoop()) > 0) {
            continue;
          }
          const lateQueued = takeQueuedUserTurns(user.id, conversation.id);
          if (lateQueued.length > 0) {
            queuedTurnsPending = [...queuedTurnsPending, ...lateQueued];
            // Late turns postdate the run's answer row — persist this answer
            // into the active row and rotate to a fresh empty row so the next
            // iteration's answer lands BELOW the queued turns.
            if (fullContent.trim() || fullThinking.trim() || segments.length > 0) {
              try {
                await db.message.update({
                  where: { id: assistantMsg.id },
                  data: {
                    content: fullContent,
                    thinking: fullThinking || null,
                    toolCalls: allToolCalls.length ? JSON.stringify(allToolCalls) : null,
                    segments: segments.length ? JSON.stringify(segments) : null,
                    tokensIn: 0,
                    tokensOut: 0,
                    latencyMs: 0,
                    promptTokens: 0,
                    cacheWrites: 0,
                    cacheReads: 0,
                  },
                });
                // Mirror into the run cache so the next iteration's history
                // includes this answer (the delta fetch cannot see updates).
                pendingRowUpdates.set(assistantMsg.id, {
                  content: fullContent,
                  thinking: fullThinking || null,
                  toolCalls: allToolCalls.length ? JSON.stringify(allToolCalls) : null,
                  segments: segments.length ? JSON.stringify(segments) : null,
                });
              } catch {
                /* best-effort persist */
              }
              try { emit({ type: "done", messageId: assistantMsg.id }); } catch {}
              const rotated = await db.message.create({
                data: {
                  conversationId: conversation.id,
                  role: "assistant",
                  content: "",
                  provider: req.provider,
                  model: req.model,
                },
              });
              try { emit({ type: "start", messageId: rotated.id }); } catch {}
              // Mirror into the run cache, positioned after the queued turns.
              if (!cachedRows.some((c) => c.id === rotated.id)) {
                const rr = toCachedRow(rotated);
                const idx = cachedRows.findIndex(
                  (c) => c.createdAt > rotated.createdAt
                    || (c.createdAt.getTime() === rotated.createdAt.getTime() && c.id > rotated.id),
                );
                if (idx === -1) cachedRows.push(rr);
                else cachedRows.splice(idx, 0, rr);
                tokenMemo.delete(rotated.id);
              }
              assistantMsg = rotated;
              fullContent = "";
              fullThinking = "";
              segments.length = 0;
              allToolCalls = [];
            } else {
              // Nothing produced this iteration, so the next iteration's
              // answer to the queued turns would land in THIS row — which
              // predates them. Bump its createdAt so the transcript (and the
              // model history) keep the question-above-answer order.
              try {
                await db.message.update({
                  where: { id: assistantMsg.id },
                  data: { createdAt: new Date() },
                });
              } catch {
                /* best-effort */
              }
              const bumpIdx = cachedRows.findIndex((c) => c.id === assistantMsg.id);
              if (bumpIdx >= 0) {
                const [moved] = cachedRows.splice(bumpIdx, 1);
                moved.createdAt = new Date();
                const insIdx = cachedRows.findIndex(
                  (c) => c.createdAt > moved.createdAt
                    || (c.createdAt.getTime() === moved.createdAt.getTime() && c.id > moved.id),
                );
                if (insIdx === -1) cachedRows.push(moved);
                else cachedRows.splice(insIdx, 0, moved);
                tokenMemo.delete(moved.id);
              }
            }
            continue;
          }
          if (queuedTurnsPending.length > 0) {
            // Every pending turn was drained before this iteration and the
            // model just produced a final answer over history containing it —
            // the run answered the queue. Report the ids in `done` so the
            // client's fallback re-sender can drop them.
            answeredQueuedTurns.push(...queuedTurnsPending);
            queuedTurnsPending = [];
            break;
          }
          break;
        }

        // BEFORE executing the tools, so the next iteration's history includes
        // the proper `tool_calls` field. Without this, if the tool execution
        // crashes or the stream drops mid-execution, the assistant message
        // would have NO `toolCalls` field — and `toOpenAIMessagesWithTools`
        // (used by the free tier + BYOK OpenAI-compat) wouldn't reconstruct
        // the `tool_calls` on the assistant turn. The model would then see a
        // dangling `tool`-role message (the tool result) with no matching
        // `tool_use` — which some providers reject (400) and others silently
        // misinterpret (causing the model to echo the tool result as text).
        // We use the SAME toolCallId scheme as the execution sequence below:
        // `${assistantMsg.id}-tc-${toolEntriesStartLen + i + 1}` so the IDs match
        // the `tool_call_id` on the persisted tool-result messages.
        // Single length snapshot: nothing appends to allToolCalls between here
        // and the execution sequence, so one const serves both sites.
        const toolEntriesStartLen = allToolCalls.length;
        {
          const toolCallsForPersist = toolCalls.map((tc, i) => ({
            id: `${assistantMsg.id}-tc-${toolEntriesStartLen + i + 1}`,
            name: tc.toolName,
            args: tc.args,
            thought_signature: tc.thought_signature,
            thoughtSignature: tc.thoughtSignature,
          }));
          const allToolCallsForPersist = [...allToolCalls, ...toolCallsForPersist];
          try {
            await db.message.update({
              where: { id: assistantMsg.id },
              data: {
                content: fullContent,
                thinking: fullThinking || null,
                toolCalls: JSON.stringify(allToolCallsForPersist),
                segments: segments.length ? JSON.stringify(segments) : null,
              },
            });
            // Mirror into the run cache (content + thinking + tool calls) so subsequent
            // iterations see the updated row without a re-read.
            pendingRowUpdates.set(assistantMsg.id, {
              content: fullContent,
              thinking: fullThinking || null,
              toolCalls: JSON.stringify(allToolCallsForPersist),
              segments: segments.length ? JSON.stringify(segments) : null,
            });
          } catch {
            /* ignore persist errors — best-effort */
          }
        }

        // Sequential tool execution: each tool is permission-checked and
        // executed immediately before moving to the next, so tool_call_start
        // events stream to the client as each tool's permission resolves (not
        // after the entire sequence is screened). The persistence post-pass
        // remains separate.

        interface ToolEntry {
          toolCallId: string;
          toolName: string;
          args: Record<string, unknown>;
          action: PermissionAction | null;
          /** True when permission was granted (allow or ask→allow). */
          allowed: boolean;
          /**
           * True only when an outside-workspace run_command was detected AND
           * permission was granted. Set post-grant (never on denied entries)
           * and forwarded to runTool only for allowed entries — workspace
           * layers treat it as explicit user consent for verbatim execution.
           */
          userAllowedOutsideWorkspace?: boolean;
          /** Populated for denied entries. */
          denyReason?: string;
          /** Set when native arguments failed to parse (truncation). */
          argsParseError?: string;
          /** Populated by execution for allowed entries. */
          result?: { ok: boolean; result: unknown };
          durationMs?: number;
          thought_signature?: string;
          thoughtSignature?: string;
        }

        const toolEntries: ToolEntry[] = [];

        // Load permission configuration and workspace once for this tool sequence.
        let toolPermConfig = await getPermissions(user.id);
        const toolWs = await resolveWs(user.id, conversation.id).catch(() => null);
        const toolRootDir = toolWs?.rootDir;

        const startedToolCallIds = new Set<string>();
        const emitToolStart = (id: string, name: string, args: unknown) => {
          if (startedToolCallIds.has(id)) return;
          startedToolCallIds.add(id);
          emit({ type: "tool_call_start", toolCallId: id, name });
          emit({
            type: "tool_call_args",
            toolCallId: id,
            argsDelta: JSON.stringify(args),
          });
        };

        const executeSingleTool = async (entry: ToolEntry) => {
          // The card appears NOW, immediately before this tool runs (or is
          // denied) — interleaved with permission evaluation.
          emitToolStart(entry.toolCallId, entry.toolName, entry.args);
          if (entry.argsParseError) {
            entry.result = { ok: false, result: { error: entry.argsParseError } };
            entry.durationMs = 0;
            emit({ type: "tool_call_result", toolCallId: entry.toolCallId, result: entry.result.result, ok: false });
            emit({ type: "tool_call_end", toolCallId: entry.toolCallId });
            return;
          }
          if (!entry.allowed) {
            const denyReason = entry.denyReason ?? "Permission denied.";
            emit({
              type: "tool_call_result",
              toolCallId: entry.toolCallId,
              result: { error: denyReason },
              ok: false,
            });
            emit({ type: "tool_call_end", toolCallId: entry.toolCallId });
            return;
          }
          if (signal?.aborted) {
            entry.result = { ok: false, result: { error: "Agent turn stopped by user." } };
            entry.durationMs = 0;
            emit({ type: "tool_call_result", toolCallId: entry.toolCallId, result: entry.result.result, ok: false });
            emit({ type: "tool_call_end", toolCallId: entry.toolCallId });
            return;
          }
          // Doom-loop hard stop: identical tool+args already executed at
          // the block threshold — synthesize an error result (persisted by
          // the post-pass like a real failure) instead of running it again.
          const doomSig = toolCallSignature(entry.toolName, entry.args);
          const priorRuns = toolCallSignatures.get(doomSig) ?? 0;
          if (priorRuns >= DOOM_LOOP_BLOCK_THRESHOLD) {
            const reason = `Blocked: identical tool call repeated ${priorRuns} times (doom-loop guard). Use the previous result or change approach.`;
            entry.result = { ok: false, result: { error: reason } };
            entry.durationMs = 0;
            emit({ type: "tool_call_result", toolCallId: entry.toolCallId, result: entry.result.result, ok: false });
            emit({ type: "tool_call_end", toolCallId: entry.toolCallId });
            return;
          }
          toolCallSignatures.set(doomSig, priorRuns + 1);
          const isBrowserTool = entry.toolName.startsWith("browser_");
          if (isBrowserTool) {
            emit({
              type: "ui_action",
              action: "switch_panel",
              panel: "browser",
              sessionKey: `conv:${conversation.id}`,
            });
          }
          await runPluginHooks(
            user.id,
            "onPreToolUse",
            {
              conversationId: conversation.id,
              toolCallId: entry.toolCallId,
              toolName: entry.toolName,
              args: entry.args,
            },
            { cwd: toolRootDir },
          ).catch(() => {});

          const t0 = Date.now();
          const r = await runTool(entry.toolName, entry.args, {
            userId: user.id,
            conversationId: conversation.id,
            browserSessionKey: `conv:${conversation.id}`,
            toolCallId: entry.toolCallId,
            emit,
            provider: req.provider,
            model: req.model,
            thinkingLevel: req.thinkingLevel,
            checkpointId: preTurnCheckpointId,
            signal,
            rootDir: toolRootDir,
            workspace: toolWs ?? undefined,
            userAllowedOutsideWorkspace: entry.userAllowedOutsideWorkspace,
            agentMode: mode,
            uiLanguage: uiLang,
            contextConfig: ctxConfig,
            allowedMcpServerIds: runtimeAllowedMcpIds,
            onProgress: (text) => {
              emit({ type: "command_output", toolCallId: entry.toolCallId, text, running: true });
            },
          });

          await runPluginHooks(
            user.id,
            "onPostToolUse",
            {
              conversationId: conversation.id,
              toolCallId: entry.toolCallId,
              toolName: entry.toolName,
              ok: r.ok,
            },
            { cwd: toolRootDir },
          ).catch(() => {});

          if (r.ok && (entry.toolName === "install_mcp_server" || entry.toolName === "create_skill")) {
            if (
              entry.toolName === "install_mcp_server" &&
              runtimeAllowedMcpIds &&
              typeof r.result === "object" &&
              r.result !== null &&
              typeof (r.result as { serverId?: unknown }).serverId === "string"
            ) {
              const installedId = (r.result as { serverId: string }).serverId;
              if (!runtimeAllowedMcpIds.includes(installedId)) {
                runtimeAllowedMcpIds.push(installedId);
              }
            }
            emit({
              type: "ui_action",
              action: "refresh_integrations",
              target: entry.toolName === "install_mcp_server" ? "mcp" : "skills",
            });
          }

          // Duplicate Read Interceptor: catch repeated reads of the exact
          // same line range. Full-file reads carry no range fields; range
          // reads report the actual clamped 1-based startLine/endLine.
          if (entry.toolName === "read_file" && r.ok && typeof r.result === "object" && r.result !== null) {
            const resObj = r.result as Record<string, unknown>;
            const pathKey = String(resObj.path ?? entry.args?.path ?? entry.args?.TargetFile ?? "");
            if (pathKey) {
              const isRangeRead = typeof resObj.startLine === "number" && typeof resObj.endLine === "number";
              const rangeKey = isRangeRead ? `${resObj.startLine}-${resObj.endLine}` : "full";
              const readKey = `${pathKey}:${rangeKey}`;
              const prevReads = sessionReadTracker.get(conversation.id) ?? new Set<string>();
              if (prevReads.has(readKey) && typeof resObj.content === "string") {
                // Never replace the tool's own continuation hint — append the
                // duplicate-read guidance so the model still learns how to
                // continue instead of retrying the same head range.
                const nextOffset = typeof resObj.nextOffset === "number" ? resObj.nextOffset : undefined;
                const continuation =
                  nextOffset !== undefined
                    ? ` To continue reading, call read_file with offset=${nextOffset}.`
                    : "";
                const dupNote = `[System Note: You have already inspected this line range of ${pathKey}. Do not re-read identical ranges.${continuation} Formulate your edit and call edit_file or run_command now.]`;
                const existing = typeof resObj.note === "string" ? resObj.note : "";
                resObj.note = existing ? `${existing}\n\n${dupNote}` : dupNote;
              }
              prevReads.add(readKey);
              sessionReadTracker.set(conversation.id, prevReads);
            }
          }

          // Clear read tracker when a write or edit tool modifies a file
          if (isWriteTool(entry.toolName)) {
            sessionReadTracker.delete(conversation.id);
          }

          entry.result = r;
          entry.durationMs = Date.now() - t0;
          const isRunning =
            typeof r.result === "object" &&
            r.result !== null &&
            ((r.result as Record<string, unknown>).status === "running" ||
              (r.result as Record<string, unknown>).running === true);
          emit({ type: "command_output", toolCallId: entry.toolCallId, text: "", running: isRunning });
          emit({ type: "tool_call_result", toolCallId: entry.toolCallId, result: r.result, ok: r.ok });
          if (!isRunning) {
            emit({ type: "tool_call_end", toolCallId: entry.toolCallId });
          }
        };

        // Evaluate permission → execute → emit for each tool strictly ONE BY ONE.
        // No batching or concurrency: each tool card appears, executes, and resolves
        // completely before moving to the next tool.
        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i];
          const toolCallId = `${assistantMsg.id}-tc-${toolEntriesStartLen + i + 1}`;

          if (mode === "architect" && tc.toolName === "spawn_subagent") {
            // Architect mode: enforce read-only tool access by clipping allowedTools.
            const requested = Array.isArray(tc.args?.allowedTools)
              ? (tc.args.allowedTools as unknown[])
              : [];
            tc.args = {
              ...tc.args,
              allowedTools: requested.filter((t) =>
                architectReadOnlyTools().has(t as string),
              ),
            };
          }

          // Evaluate tool action permission ("deny" blocks, "ask" prompts user, "allow" executes).
          let permissionMode: PermissionMode = "ask";
          let action = actionForTool(tc.toolName);
          let isOutsideCommand = false;
          // A nested shell's inner command cannot be validated at all: it always
          // needs an explicit per-call confirmation, so a config rule can never
          // unlock it.
          let requiresPerCallApproval = false;

          if (tc.toolName === "run_command") {
            const rawCmd = extractRunCommand(tc.args);
            const tempDir = ensureAgentTempDir(user.id);
            const hermosTemp = ensureHermosTempDir();
            // Fail closed when no workspace resolved: treat as outside-workspace
            // so the command requires explicit user Allow instead of being
            // classified against the server process CWD (which is neither the
            // user's workspace nor a safe default).
            const safetyBase = toolWs?.rootDir ?? toolRootDir;
            if (!safetyBase) {
              isOutsideCommand = true;
              action = "command.outside_workspace";
            } else {
              const safety = resolveCommandSafety(rawCmd, safetyBase, [tempDir, hermosTemp]);
              if (!safety.ok && safety.isOutsideWorkspace) {
                isOutsideCommand = true;
                action = "command.outside_workspace";
                requiresPerCallApproval = safety.refusalKind === "nested-shell";
              }
            }
          }

          try {
            if (isOutsideCommand && mode === "architect") {
              // Architect mode MUST NOT execute shell commands (including
              // outside-workspace ones). Deny BEFORE the per-config evaluation
              // so a permissive config entry cannot bypass the wall.
              permissionMode = "deny";
              try {
                await audit(
                  user.id,
                  "tool_denied",
                  JSON.stringify({
                    tool: tc.toolName,
                    action: "command.outside_workspace",
                    reason: "architect_mode_shell_blocked",
                  }),
                );
              } catch { /* ignore audit failures */ }
            } else {
              // `action` carries the pre-classified permission action — for an
              // outside-workspace command that is `command.outside_workspace`,
              // which has its own rule instead of `command.run`.
              permissionMode = await evaluateToolPermission(
                user.id,
                tc.toolName,
                mode,
                toolPermConfig,
                action,
              );
              // An unvalidatable nested shell always needs a per-call
              // confirmation: a config-level "allow" must not silently
              // authorize `bash -c "…"`.
              if (requiresPerCallApproval && permissionMode === "allow") {
                permissionMode = "ask";
              }
            }
          } catch (e) {
            console.error("[perms] evaluation failed, failing CLOSED (ask):", e);
            permissionMode = "ask"; // fail-closed: ask the user on errors

          }

          const isBrowserCall = tc.toolName.startsWith("browser_") || action === "browser.use";
          const browserScopeKey = browserConversationScopeKey(user.id, conversation.id);
          if (permissionMode === "ask" && isBrowserCall && hasBrowserUseSession(browserScopeKey)) {
            permissionMode = "allow";
          }

          const entry: ToolEntry = {
            toolCallId,
            toolName: tc.toolName,
            args: tc.args,
            action,
            allowed: false,
            // Defense-in-depth: only set after the grant decision below
            // (isOutsideCommand && allowed). Denied entries never carry the
            // flag, so a future caller that forgets the `allowed` check cannot
            // inherit outside-workspace privilege.
            userAllowedOutsideWorkspace: false,
            thought_signature: tc.thought_signature,
            thoughtSignature: tc.thoughtSignature,
            ...(tc.argsParseError ? { argsParseError: tc.argsParseError } : {}),
          };
          // Truncated-args calls never execute; mark allowed so the
          // synthetic error result persists through the normal post-pass.
          if (tc.argsParseError) entry.allowed = true;

          const modeDeny = modeToolDenyReason(mode, tc.toolName);
          if (modeDeny) {
            entry.allowed = false;
            entry.denyReason = modeDeny;
            try {
              await audit(
                user.id,
                "tool_denied",
                JSON.stringify({
                  tool: tc.toolName,
                  action,
                  reason: "mode_blocked",
                  mode,
                }),
              );
            } catch {
              /* ignore audit failures */
            }
          } else if (permissionMode === "deny") {
            entry.allowed = false;
            entry.denyReason = `Permission denied for ${action ?? tc.toolName}.`;
            try {
              await audit(
                user.id,
                "tool_denied",
                JSON.stringify({ tool: tc.toolName, action }),
              );
            } catch {
              /* ignore audit failures */
            }
          } else if (permissionMode === "ask" && !tc.argsParseError) {
            // Register and display the tool card in the chat immediately so the user
            // sees the tool and its arguments alongside the permission prompt
            emitToolStart(toolCallId, tc.toolName, tc.args);
            const target = buildPermissionTarget(tc.toolName, action, tc.args);
            const { id: approvalId, promise: approvalPromise } =
              createPendingApproval({
                userId: user.id,
                conversationId: conversation.id,
                messageId: assistantMsg.id,
                toolCallId,
                toolName: tc.toolName,
                action,
                target,
                args: tc.args,
              });
            emit({
              type: "tool_call_permission",
              toolCallId,
              toolName: tc.toolName,
              action: action ?? tc.toolName,
              target,
              approvalId,
              // The client counts the approval down against the SERVER's
              // start time — otherwise a delayed frame shows time left the
              // server no longer has, and the user's "Allow" lands on an
              // already-expired approval.
              createdAt: Date.now(),
            });
            let decision: PermissionDecision;
            try {
              decision = await raceWithAbort(approvalPromise, signal);
            } catch {
              // Stream aborted: cancel pending approval and treat as denied.
              cancelPendingApproval(approvalId);
              decision = "deny";
            }
            try {
              await audit(
                user.id,
                "tool_permission_decision",
                JSON.stringify({
                  tool: tc.toolName,
                  action,
                  decision,
                  approvalId,
                  // The target makes the record reconstructable: without it an
                  // investigator only knows THAT something was approved.
                  target: target.slice(0, 500),
                }),
              );
            } catch {
              /* ignore audit failures */
            }
            if (decision === "always_allow") {
              // Apply the decision to the run snapshot right away: the
              // pending-approval endpoint persists the rule asynchronously, so
              // waiting for the database write would re-prompt for the next
              // call of the same action.
              toolPermConfig = applyAlwaysAllowToConfig(toolPermConfig, action);
            }
            if ((decision === "allow" || decision === "always_allow") && isBrowserCall) {
              grantBrowserUseSession(browserScopeKey);
            }
            if (decision === "deny") {
              entry.allowed = false;
              entry.denyReason = "Permission denied by the user.";
            } else {
              // decision === "allow" | "always_allow": fall through to execute.
              entry.allowed = true;
            }
          } else {
            entry.allowed = true;
          }

          // Grant the outside-workspace flag only on allowed entries.
          // Denied/cancelled entries keep it false so the privilege cannot be
          // inherited by a future caller that skips the `allowed` check.
          entry.userAllowedOutsideWorkspace = Boolean(isOutsideCommand && entry.allowed);

          toolEntries.push(entry);

          // Explicit audit for outside-workspace execution: permission decision
          // is already audited above, but log the actual execution with command
          // context (truncated) so forensics can distinguish allowed-outside runs.
          if (entry.userAllowedOutsideWorkspace && entry.allowed) {
            try {
              const rawCmd =
                typeof entry.args === "object" && entry.args !== null
                  ? String(
                      (entry.args as Record<string, unknown>).command ??
                        (entry.args as Record<string, unknown>).CommandLine ??
                        "",
                    )
                  : "";
              await audit(
                user.id,
                "command_outside_workspace_allowed",
                JSON.stringify({
                  tool: entry.toolName,
                  action: entry.action,
                  commandPreview: rawCmd.slice(0, 500),
                  cwd: toolRootDir,
                }),
              );
            } catch {
              /* ignore audit failures */
            }
            console.warn(
              `[executor] Outside-workspace command explicitly allowed: tool=${entry.toolName} cwd=${toolRootDir}`,
            );
          }

          // Immediately execute this tool one by one — no batching
          await executeSingleTool(entry);
        }

        for (const entry of toolEntries) {
          const { toolCallId, toolName, args } = entry;

          if ((entry.allowed || entry.argsParseError) && entry.result) {
            const result = entry.result;
            const durationMs = entry.durationMs ?? 0;

            const isRunning =
              typeof result.result === "object" &&
              result.result !== null &&
              ((result.result as Record<string, unknown>).status === "running" ||
                (result.result as Record<string, unknown>).running === true);
            allToolCalls.push({
              id: toolCallId,
              name: toolName,
              args,
              status: isRunning ? "running" : (result.ok ? "done" : "error"),
              result: result.result,
              thought_signature: entry.thought_signature,
              thoughtSignature: entry.thoughtSignature,
            });
            // Successful edits are progress: reset doom counters so
            // legitimate verify-after-edit cycles never accumulate to a block.
            if (result.ok && CODE_EDIT_TOOLS.has(toolName)) {
              toolCallSignatures.clear();
              toolOutputSignatures.clear();
            }
            if (
              toolName === "command_stop" &&
              result.ok &&
              typeof result.result === "object" &&
              result.result !== null
            ) {
              const stopItem = (result.result as { item?: BackgroundCommandStatusItem }).item;
              if (stopItem) {
                syncInMemoryToolCalls({
                  commandId: stopItem.commandId,
                  execId: stopItem.execId,
                  command: stopItem.command,
                  status: "stopped",
                  exitCode: stopItem.exitCode ?? null,
                  stdout: stopItem.stdoutTail,
                  stderr: stopItem.stderrTail,
                });
              }
            }

            segments.push({
              kind: "tool_call",
              id: `seg-tc-${toolCallId}`,
              toolCallId,
            });

            const visionExtracted =
              result.ok ? extractToolVisionAttachments(toolName, result.result) : null;

            // Persist tool execution record asynchronously without blocking agent loop.
            // Strip large inline base64 blobs from audit rows when vision extraction applies.
            db.toolExecution
              .create({
                data: {
                  conversationId: conversation.id,
                  toolName,
                  input: JSON.stringify(args).slice(0, 8000),
                  output: JSON.stringify(visionExtracted ? visionExtracted.sanitizedResult : result.result).slice(0, 8000),
                  status: result.ok ? "success" : "error",
                  durationMs,
                },
              })
              .catch(() => {
                /* ignore persist errors */
              });

            // Build and persist full tool result into conversation history for subsequent iterations.
            let resultContent: string;
            if (!result.ok) {
              if (typeof result.result === "object" && result.result !== null && "error" in result.result) {
                const errVal = (result.result as any).error;
                resultContent = typeof errVal === "string" ? errVal : JSON.stringify(errVal);
              } else {
                resultContent = JSON.stringify(result.result);
              }
            } else if (toolName === "read_file" && typeof result.result === "object" && result.result !== null) {
              const r = result.result as {
                path?: string;
                content?: string;
                size?: number;
                lines?: number;
                totalLines?: number;
                startLine?: number;
                endLine?: number;
                nextOffset?: number;
                note?: string;
              };
              const content = r.content ?? "";
              const range =
                typeof r.startLine === "number" && typeof r.endLine === "number"
                  ? `, lines ${r.startLine}-${r.endLine}`
                  : "";
              const ofTotal =
                typeof r.totalLines === "number" && r.totalLines > 0 ? ` of ${r.totalLines}` : "";
              resultContent = `File: ${r.path ?? "?"} (${r.size ?? "?"} bytes, ${r.lines ?? "?"} lines${ofTotal}${range})\n\n--- FILE CONTENT START ---\n${content}\n--- FILE CONTENT END ---`;
              // Carry duplicate-read warning note to inform model of redundant inspection.
              if (typeof r.note === "string" && r.note.length > 0) {
                resultContent += `\n\n${r.note}`;
              }
            } else if (toolName === "write_file" && typeof result.result === "object" && result.result !== null) {
              const r = result.result as { path?: string; bytes?: number; created?: boolean };
              resultContent = `${r.created ? "Created" : "Wrote"} ${r.path ?? "file"} (${r.bytes ?? "?"} bytes). File written successfully.`;
            } else if (toolName === "edit_file" && typeof result.result === "object" && result.result !== null) {
              const r = result.result as { path?: string; occurrences?: number };
              resultContent = `Edited ${r.path ?? "file"} — ${r.occurrences ?? 1} replacement${(r.occurrences ?? 1) > 1 ? "s" : ""} made. File updated successfully.`;
            } else if (toolName === "multi_edit" && typeof result.result === "object" && result.result !== null) {
              const r = result.result as { path?: string; editsApplied?: number; occurrences?: number };
              resultContent = `Multi-edited ${r.path ?? "file"} — ${r.editsApplied ?? 0} edits (${r.occurrences ?? 0} total replacements). File updated successfully.`;
            } else if (toolName === "run_command" && typeof result.result === "object" && result.result !== null) {
              const r = result.result as { exitCode?: number; stdout?: string; stderr?: string; command?: string; started?: boolean; commandId?: string; note?: string; error?: string; status?: string };
              if (r.status === "running" || r.started) {
                const stdout = r.stdout ?? "";
                const stderr = r.stderr ?? "";
                resultContent = `Command "${r.command ?? "?"}" is STILL RUNNING in background (id: ${r.commandId ?? "?"}). ${r.note ?? "Command is running in background."}\n\n--- PARTIAL STDOUT ---\n${stdout || "(no output so far)"}\n${stderr.trim() ? `--- PARTIAL STDERR ---\n${stderr}\n` : ""}`;
              } else if (r.error) {
                resultContent = `Command failed: ${r.error}`;
              } else {
                const stdout = r.stdout ?? "";
                const stderr = r.stderr ?? "";
                resultContent = `Command: ${r.command ?? "?"} (${r.status === "failed" ? "FAILED" : "completed"})\nExit code: ${r.exitCode ?? 0}\n\n--- STDOUT ---\n${stdout || "(no output)"}\n${stderr.trim() ? `--- STDERR ---\n${stderr}\n` : ""}`;
              }
            } else if (toolName === "list_directory") {
              resultContent = JSON.stringify(result.result);
            } else if (toolName === "grep") {
              resultContent = JSON.stringify(result.result);
            } else if (toolName === "glob") {
              resultContent = JSON.stringify(result.result);
            } else if (toolName === "web_search" || toolName === "http_fetch") {
              resultContent = JSON.stringify(result.result);
            } else if (toolName === "get_subagent") {
              resultContent = JSON.stringify(result.result);
            } else {
              if (visionExtracted) {
                // NVIDIA NIM endpoints can stall or 429 on large desktop PNG payloads
                // even on vision-capable models; keep clean frame metadata text-only.
                const skipForNvidia = req.provider === "nvidia" && toolName === "computer_observe";
                const attachInline =
                  isVisionModel && !screenshotImagesDisabled && !skipForNvidia && visionExtracted.images.length > 0;
                if (attachInline) {
                  if (screenshotImages.size >= 2) {
                    const oldestKey = screenshotImages.keys().next().value;
                    if (oldestKey) screenshotImages.delete(oldestKey);
                  }
                  screenshotImages.set(toolCallId, visionExtracted.images);
                }
                if (toolName === "browser_screenshot") {
                  resultContent = `${visionExtracted.summaryNote}${attachInline ? " Attached inline as image for visual inspection." : ""}`;
                } else if (toolName === "computer_observe" && !attachInline && visionExtracted.sanitizedResult && typeof visionExtracted.sanitizedResult === "object") {
                  const san = visionExtracted.sanitizedResult as Record<string, unknown>;
                  const frame = san.frame && typeof san.frame === "object" ? (san.frame as Record<string, unknown>) : null;
                  resultContent = JSON.stringify(
                    frame ? { ...san, frame: { ...frame, imageAttached: false } } : san,
                  );
                } else {
                  resultContent = JSON.stringify(visionExtracted.sanitizedResult);
                }
              } else {
                resultContent = JSON.stringify(result.result);
              }
            }
            // Output-streak doom guard: identical results repeated (even
            // with varying arguments) mean no progress — warn, then withhold.
            // Still-running placeholders are not results: never counted.
            if (!isRunning) {
              const outputSig = toolOutputSignature(toolName, resultContent);
              const outputCount = (toolOutputSignatures.get(outputSig) ?? 0) + 1;
              toolOutputSignatures.set(outputSig, outputCount);
              if (outputCount >= 6) {
                resultContent = `[System] This tool returned an identical result ${outputCount} times. The repeated result is withheld: use the previous result or change approach; do not repeat this call.`;
              } else if (outputCount >= 3) {
                resultContent += `\n\n[System Note: This tool returned an identical result ${outputCount} times. Do not repeat identical calls; use the previous result or change approach.]`;
              }
            }
            // Cap what the model sees (not what's stored/audited).
            // The SSE event already sent the full result to the frontend.
            const modelResultContent = (await truncateToolOutput(resultContent, user.id)).content;
            await db.message.create({
              data: {
                conversationId: conversation.id,
                role: "tool",
                content: `<tool_result tool="${toolName}" ok="${result.ok}">${modelResultContent}</tool_result>`,
                toolCallId,
              },
            });
          } else {
            // Persist denied tool result to history so model can select alternative approach.
            const denyReason = entry.denyReason ?? "Permission denied.";
            const deniedByUser = denyReason.includes("by the user");
            deniedToolCallIds.add(toolCallId);

            allToolCalls.push({
              id: toolCallId,
              name: toolName,
              args,
              status: "error",
              result: { error: denyReason },
              thought_signature: entry.thought_signature,
              thoughtSignature: entry.thoughtSignature,
            });

            segments.push({
              kind: "tool_call",
              id: `seg-tc-${toolCallId}`,
              toolCallId,
            });

            try {
              await db.toolExecution.create({
                data: {
                  conversationId: conversation.id,
                  toolName,
                  input: JSON.stringify(args).slice(0, 8000),
                  output: JSON.stringify({
                    error: denyReason,
                    decision: "deny",
                  }).slice(0, 8000),
                  status: "error",
                  durationMs: 0,
                },
              });
            } catch {
              /* ignore persist errors */
            }

            // Standardize denied tool result in XML format.
            await db.message.create({
              data: {
                conversationId: conversation.id,
                role: "tool",
                content: deniedByUser
                  ? `<tool_result tool="${toolName}" ok="false">Denied by the user. Choose a different approach or ask the user to grant permission.</tool_result>`
                  : `<tool_result tool="${toolName}" ok="false">Denied by permissions: ${denyReason} Choose a different approach or ask the user to grant permission.</tool_result>`,
                toolCallId,
              },
            });
          }
        }

        // Persist the assistant message progressively.
        try {
          await db.message.update({
            where: { id: assistantMsg.id },
            data: {
              content: fullContent,
              thinking: fullThinking || null,
              toolCalls: JSON.stringify(allToolCalls),
              segments: segments.length ? JSON.stringify(segments) : null,
            },
          });
          // Mirror into the run cache — the next iteration rebuilds history
          // from cache and must see this content, not the empty stub.
          pendingRowUpdates.set(assistantMsg.id, {
            content: fullContent,
            thinking: fullThinking || null,
            toolCalls: JSON.stringify(allToolCalls),
            segments: segments.length ? JSON.stringify(segments) : null,
          });
        } catch {
          /* best-effort persist */
        }

        // Auto-verification (bounded Aider-style lint/test loop): after
        // successful edits, run the workspace check once and feed the
        // result back as a tool result so the next iteration fixes
        // failures instead of completing unverified. Max 2 attempts/run.
        {
          const lastEditIdx = toolEntries.reduce(
            (acc, e, i) => (e.allowed && e.result?.ok && CODE_EDIT_TOOLS.has(e.toolName) ? i : acc),
            -1,
          );
          const alreadyVerified =
            lastEditIdx >= 0 &&
            toolEntries
              .slice(lastEditIdx + 1)
              .some((e) => (e.toolName === "run_command" || e.toolName === "lsp_diagnostics") && e.result?.ok);
          if (
            lastEditIdx >= 0 &&
            !alreadyVerified &&
            verificationAttempts < 2 &&
            !signal?.aborted &&
            mode === "agent"
          ) {
            if (verificationCommandCache === undefined && toolRootDir) {
              try {
                const pkgRaw = await fsPromises.readFile(path.join(toolRootDir, "package.json"), "utf-8");
                // Latch only on successful parse — a package.json created
                // later in the run must still be picked up.
                verificationCommandCache = pickVerificationCommand(
                  (JSON.parse(pkgRaw) as { scripts?: Record<string, unknown> }).scripts,
                );
              } catch {
                /* no package.json yet — retry next iteration */
              }
            }
            const verifyCmd = verificationCommandCache;
            // Same gate as model shell commands: never execute workspace
            // scripts without the user's command permission decision.
            const verifyDecision = verifyCmd
              ? await evaluateToolPermission(user.id, "run_command", mode, toolPermConfig, "command.run").catch(
                  () => "ask" as const,
                )
              : null;
            if (verifyCmd && verifyDecision === "allow") {
              verificationAttempts++;
              const verifyId = `${assistantMsg.id}-verify-${verificationAttempts}`;
              await audit(user.id, "auto_verification", JSON.stringify({ command: verifyCmd })).catch(() => {});
              emitToolStart(verifyId, "run_command", { command: verifyCmd });
              const verifyStartedAt = Date.now();
              const vRes = await runTool(
                "run_command",
                { command: verifyCmd, WaitMsBeforeAsync: 180000 },
                {
                  userId: user.id,
                  conversationId: conversation.id,
                  browserSessionKey: `conv:${conversation.id}`,
                  toolCallId: verifyId,
                  emit,
                  provider: req.provider,
                  model: req.model,
                  thinkingLevel: req.thinkingLevel,
                  checkpointId: preTurnCheckpointId,
                  signal,
                  rootDir: toolRootDir,
                  workspace: toolWs ?? undefined,
                  agentMode: mode,
                  uiLanguage: uiLang,
                  contextConfig: ctxConfig,
                  allowedMcpServerIds: runtimeAllowedMcpIds,
                  onProgress: (text) => {
                    emit({ type: "command_output", toolCallId: verifyId, text, running: true });
                  },
                },
              ).catch((e) => ({ ok: false, result: { error: e instanceof Error ? e.message : String(e) } }));
              const vIsRunning =
                typeof vRes.result === "object" &&
                vRes.result !== null &&
                ((vRes.result as Record<string, unknown>).status === "running" ||
                  (vRes.result as Record<string, unknown>).running === true);
              const vTextRaw =
                typeof vRes.result === "string"
                  ? vRes.result
                  : JSON.stringify(vRes.result)?.slice(0, 12000) ?? "";
              const vText = (await truncateToolOutput(vTextRaw, user.id)).content;
              let vRowCreated = false;
              try {
                await db.message.create({
                  data: {
                    conversationId: conversation.id,
                    role: "tool",
                    content: `<tool_result tool="run_command" ok="${vRes.ok}">[Auto-verification: ${verifyCmd}]\n${vText}</tool_result>`,
                    toolCallId: verifyId,
                  },
                });
                vRowCreated = true;
              } catch {
                /* row persist failed — skip synthetic call entirely below */
              }
              await db.toolExecution
                .create({
                  data: {
                    conversationId: conversation.id,
                    toolName: "run_command",
                    input: JSON.stringify({ command: verifyCmd }).slice(0, 8000),
                    output: JSON.stringify(vRes.result).slice(0, 8000),
                    status: vRes.ok ? "success" : "error",
                    durationMs: Date.now() - verifyStartedAt,
                  },
                })
                .catch(() => {});
              if (vRowCreated) {
                allToolCalls.push({
                  id: verifyId,
                  name: "run_command",
                  args: { command: verifyCmd },
                  status: vIsRunning ? "running" : vRes.ok ? "done" : "error",
                  result: vRes.result,
                });
                segments.push({ kind: "tool_call", id: `seg-tc-${verifyId}`, toolCallId: verifyId });
                pendingRowUpdates.set(assistantMsg.id, {
                  ...pendingRowUpdates.get(assistantMsg.id),
                  toolCalls: JSON.stringify(allToolCalls),
                  segments: JSON.stringify(segments),
                });
              }
              emit({ type: "tool_call_result", toolCallId: verifyId, result: vRes.result, ok: vRes.ok });
              emit({ type: "tool_call_end", toolCallId: verifyId });
            }
          }
        }

        // Loop continues — the model will see the tool results next iteration.
        const midLoopDrained = await persistQueuedSubagentReports(user.id, conversation.id, emit);
        for (const row of midLoopDrained) {
          if (cachedRows.some((c) => c.id === row.id)) continue;
          const rr = toCachedRow(row);
          const idx = cachedRows.findIndex(
            (c) => c.createdAt > row.createdAt
              || (c.createdAt.getTime() === row.createdAt.getTime() && c.id > row.id),
          );
          if (idx === -1) cachedRows.push(rr);
          else cachedRows.splice(idx, 0, rr);
          tokenMemo.delete(row.id);
        }

        if (midLoopDrained.length > 0) {
          if (fullContent.trim() || fullThinking.trim() || segments.length > 0 || allToolCalls.length > 0) {
            const closedSegmentsJson = segments.length ? JSON.stringify(segments) : null;
            const closedToolCallsJson = allToolCalls.length ? JSON.stringify(allToolCalls) : null;
            try {
              await db.message.update({
                where: { id: assistantMsg.id },
                data: {
                  content: fullContent,
                  thinking: fullThinking || null,
                  toolCalls: closedToolCallsJson,
                  segments: closedSegmentsJson,
                  tokensIn: 0,
                  tokensOut: 0,
                  latencyMs: 0,
                  promptTokens: 0,
                  cacheWrites: 0,
                  cacheReads: 0,
                },
              });
              pendingRowUpdates.set(assistantMsg.id, {
                content: fullContent,
                thinking: fullThinking || null,
                toolCalls: closedToolCallsJson,
                segments: closedSegmentsJson,
              });
            } catch {
              /* best-effort persist */
            }
            try { emit({ type: "done", messageId: assistantMsg.id }); } catch {}
            const rotated = await db.message.create({
              data: {
                conversationId: conversation.id,
                role: "assistant",
                content: "",
                provider: req.provider,
                model: req.model,
              },
            });
            try { emit({ type: "start", messageId: rotated.id }); } catch {}
            if (!cachedRows.some((c) => c.id === rotated.id)) {
              const rr = toCachedRow(rotated);
              const idx = cachedRows.findIndex(
                (c) => c.createdAt > rotated.createdAt
                  || (c.createdAt.getTime() === rotated.createdAt.getTime() && c.id > rotated.id),
              );
              if (idx === -1) cachedRows.push(rr);
              else cachedRows.splice(idx, 0, rr);
              tokenMemo.delete(rotated.id);
            }
            assistantMsg = rotated;
            fullContent = "";
            fullThinking = "";
            segments.length = 0;
            allToolCalls = [];
          } else {
            try {
              await db.message.update({
                where: { id: assistantMsg.id },
                data: { createdAt: new Date() },
              });
            } catch {}
            const bumpIdx = cachedRows.findIndex((c) => c.id === assistantMsg.id);
            if (bumpIdx >= 0) {
              const [moved] = cachedRows.splice(bumpIdx, 1);
              moved.createdAt = new Date();
              const insIdx = cachedRows.findIndex(
                (c) => c.createdAt > moved.createdAt
                  || (c.createdAt.getTime() === moved.createdAt.getTime() && c.id > moved.id),
              );
              if (insIdx === -1) cachedRows.push(moved);
              else cachedRows.splice(insIdx, 0, moved);
              tokenMemo.delete(moved.id);
            }
          }
        }
      }

      drainedBgAfterAnswer += await drainCompletedBgCommandIntoLoop();
      await reconcileDeadBgCommandsAndEmit();

      // Final persist of the assistant message.
      // Grounded Context: when the provider reported usage on at least one
      // iteration, persist the measured totals instead of the BPE estimate.
      const finalWindow = windowTokens();
      const finalTokensIn = finalWindow.tokensIn;
      const finalTokensOut = finalWindow.tokensOut;
      // Use provider-measured prompt tokens when available; otherwise the
      // final estimate (never 0 — that would erase the reading entirely).
      const finalPromptTokens = lastPromptTokensEstimated
        ? Math.max(lastMeasuredPromptTokens, lastPromptTokens)
        : lastPromptTokens;
      // Persist empty rotated stubs as "(no response)" to avoid orphaned ghost bubbles.
      try {
        await db.message.update({
          where: { id: assistantMsg.id },
          data: {
            content: fullContent || "(no response)",
            thinking: fullThinking || null,
            toolCalls: allToolCalls.length
              ? JSON.stringify(allToolCalls)
              : null,
            segments: segments.length
              ? JSON.stringify(segments)
              : null,
            tokensIn: finalTokensIn,
            tokensOut: finalTokensOut,
            promptTokens: finalPromptTokens,
            cacheWrites: measuredCacheWrites,
            cacheReads: measuredCacheReads,
            latencyMs: Date.now() - startedAt,
          },
        });
        // Mirror the finalized assistant message into the run cache — the
        // delta fetch cannot see content updates to already-loaded rows.
        pendingRowUpdates.set(assistantMsg.id, {
          content: fullContent || "(no response)",
          thinking: fullThinking || null,
          toolCalls: allToolCalls.length ? JSON.stringify(allToolCalls) : null,
          segments: segments.length ? JSON.stringify(segments) : null,
        });
      } catch {
        /* best-effort persist */
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Unknown error during chat.";
      // An exception skips the final persist above, so attribute the run's
      // accumulated token/latency stats to the active row here — otherwise a
      // queue rotation followed by a stream error leaves every row at 0
      // (rotations persist 0s by design; the final persist is their offset).
      try {
        const catchWindow = windowTokens();
        await db.message.update({
          where: { id: assistantMsg.id },
          data: {
            tokensIn: catchWindow.tokensIn,
            tokensOut: catchWindow.tokensOut,
            promptTokens: lastPromptTokensEstimated
              ? Math.max(lastMeasuredPromptTokens, lastPromptTokens)
              : lastPromptTokens,
            cacheWrites: measuredCacheWrites,
            cacheReads: measuredCacheReads,
            latencyMs: Date.now() - startedAt,
          },
        });
      } catch {
        /* best-effort persist */
      }
      // Safety net: if the loop blew up while a permission prompt was in
      // flight, cancel any dangling pending approvals so the 120s timers
      // (APPROVAL_TTL_MS) don't keep firing (and so the user's UI doesn't
      // show a stale prompt for a dead conversation).
      try {
        cancelPendingForConversation(req.conversationId, { excludeSubagents: true });
        cancelPendingQuestionsForConversation(req.conversationId);
      } catch {
        /* ignore */
      }
      try {
        emit({ type: "error", message: msg, code: "EXECUTOR_ERROR" });
      } catch {
        /* emit may be closed */
      }
    } finally {
      endBrowserControlScope(`conv:${conversation.id}`, browserRunId);
      // Task 38-F.3: clear the heartbeat interval so we don't leak a timer
      // after the run ends (the interval would otherwise keep firing every
      // 5s until the JS process exits, since setInterval keeps the loop alive).
      clearInterval(heartbeatInterval);
      // Drain once more (before releasing the gate): catches completions that
      // raced the final break. Draining while the gate is still up makes this
      // run the sole delivery owner — the watcher won't post these ids
      // concurrently (it gates its posts on isRunActive), and the delivered
      // re-check below makes any overlap harmless. Inside this finally (not
      // after it) so abort/error exits are covered too, not just the success
      // break.
      try {
        drainedAfterAnswer += (await persistQueuedSubagentReports(user.id, conversation.id, emit)).length;
      } catch {
        /* drain failures are handled per-entry inside the helper */
      }
      // Drop the active-run gate so the watcher can post + wake normally.
      unregisterActiveRun(user.id, conversation.id);
      // Real queuing: any user turns still queued at run teardown were never
      // picked up — drop the in-memory marker so it can't leak; the rows are
      // already durable in the DB and the client's fallback re-sends them.
      clearQueuedUserTurns(user.id, conversation.id);
      // Drain once more now the gate is down: catches completions that
      // enqueued DURING the first drain's awaits (the queue was emptied
      // before they landed) and posts anything the watcher handed over.
      try {
        drainedAfterAnswer += (await persistQueuedSubagentReports(user.id, conversation.id, emit)).length;
      } catch {
        /* drain failures are handled per-entry inside the helper */
      }
      // Also drain any background commands that finished while `isRunActive` was
      // still true (between the final loop check and unregisterActiveRun) so
      // they are persisted, reconciled, and wake-scheduled cleanly.
      try {
        if (drainCompletedBgCommandIntoLoop) {
          drainedBgAfterAnswer += await drainCompletedBgCommandIntoLoop();
        }
      } catch {
        /* ignore teardown drain failures */
      }
      // Recheck deferred entries now that the gate is down: reports that
      // completed mid-run and never reached the queue are posted here, and
      // the entry's own completion fires the wake.
      try {
        recheckDeferredDelivery(user.id, conversation.id);
      } catch {
        /* ignore — the watcher remains subscribed for later completions */
      }
      // Safety net for EVERY exit path (not just the final-answer break):
      // hand any still-undelivered subagents to the background watcher so
      // their reports land even when the run ended via max iterations or an
      // exception. The break already defers, so this is idempotent for the
      // normal path. Skipped on abort — the user stopped the run, and an
      // autoWake sentinel would be a fresh turn they didn't ask for.
      if (!signal?.aborted) {
        try {
          const undeliveredAtTeardown = getSubagents(user.id, conversation.id).filter(
            (sa) => !isSubagentReportDelivered(user.id, conversation.id, sa.id),
          );
          if (undeliveredAtTeardown.length > 0) {
            deferSubagentDelivery(user.id, conversation.id, undeliveredAtTeardown.map((sa) => sa.id));
          }
        } catch {
          /* ignore — the watcher remains best-effort */
        }
      }
      // Reports drained after the model's final answer were never reasoned
      // over; if nothing else is pending, wake the client's sentinel so they
      // get synthesized (the deferred-watcher path fires its own wake later).
      // Never wake on an abort — the user explicitly stopped the run; an
      // autoWake sentinel would be a fresh agent turn they didn't ask for.
      if ((drainedAfterAnswer > 0 || drainedBgAfterAnswer > 0) && !signal?.aborted) {
        const undeliveredNow = getSubagents(user.id, conversation.id).filter(
          (sa) => !isSubagentReportDelivered(user.id, conversation.id, sa.id),
        );
        if (drainedBgAfterAnswer > 0 || undeliveredNow.length === 0) {
          try {
            grantAndPublishWake(user.id, conversation.id);
          } catch {
            /* ignore — the report rows are persisted regardless */
          }
        }
      }
    }

    // Usage + done
    const effTokensIn = windowTokens().tokensIn;
    const effTokensOut = windowTokens().tokensOut;
    // Mirror the persisted `promptTokens` exactly: an estimate that
    // survives only in this SSE event (the flag has no DB column) would
    // show a "~" reading here and a different value after reload — the
    // ring must not receive data that contradicts what is persisted.
    const effPromptTokens = lastPromptTokensEstimated
      ? Math.max(lastMeasuredPromptTokens, lastPromptTokens)
      : lastPromptTokens;
    try {
      emit({
        type: "usage",
        tokensIn: effTokensIn,
        tokensOut: effTokensOut,
        promptTokens: effPromptTokens,
        contextWindow: cachedContextWindow || undefined,
        cacheWrites: measuredCacheWrites,
        cacheReads: measuredCacheReads,
        model: req.model,
        provider: req.provider,
        estimated: lastPromptTokensEstimated,
      });
    } catch {
      /* a throwing usage emit must not swallow the done event */
    }
    emit({ type: "done", messageId: assistantMsg.id, final: true, preTurnCheckpointId, queuedAnsweredIds: answeredQueuedTurns });
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : "Unknown error during chat.";
    try {
      cancelPendingForConversation(req.conversationId, { excludeSubagents: true });
      cancelPendingQuestionsForConversation(req.conversationId);
    } catch {
      /* ignore */
    }
    try {
      emit({ type: "error", message: msg, code: "EXECUTOR_ERROR" });
    } catch {
      /* emit may be closed */
    }
  }
}

export async function testProvider(
  provider: ProviderId,
  apiKey?: string,
  baseUrlOverride?: string,
  model?: string,
  options?: { preResolved?: boolean },
): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
  const t0 = Date.now();
  try {
    const info = getProvider(provider) ?? PROVIDERS[provider];
    // Local model servers take no credential.
    if (!apiKey && info?.requiresKey !== false) {
      return { ok: false, error: "No API key provided." };
    }
    let resolvedKey = apiKey;
    let baseUrl = (baseUrlOverride || info?.baseUrl || "").replace(/\/$/, "");
    if (provider === "github-copilot" && apiKey && !options?.preResolved) {
      const copilotAuth = await resolveProviderAuthFromPlaintext(
        provider,
        apiKey,
        baseUrlOverride,
        { forceRefresh: true },
      );
      resolvedKey = copilotAuth.apiKey;
      baseUrl = copilotAuth.baseUrl.replace(/\/$/, "");
    }

    if (provider === "anthropic") {
      // Resolve dynamically: explicit model, else first live catalog entry.
      // Never guess a model ID — without one the ping cannot run honestly.
      const testModel = model && model !== "auto" ? model : info?.models?.[0]?.id;
      if (!testModel || testModel === "auto") {
        return { ok: false, error: "No model available for provider ping. Fetch models first, then retry Test." };
      }
      const resp = await fetchWithHeaderTimeout(
        baseUrl + "/messages",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": apiKey ?? "",
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: testModel,
            max_tokens: PROVIDER_PING_MAX_OUTPUT_TOKENS,
            messages: [{ role: "user", content: "ping" }],
          }),
        },
        PROVIDER_TEST_TIMEOUT_MS,
        undefined,
        `${provider} (${testModel})`,
      );
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        return {
          ok: false,
          latencyMs: Date.now() - t0,
          error: `HTTP ${resp.status}: ${text.slice(0, 300)}`,
        };
      }
      return { ok: true, latencyMs: Date.now() - t0 };
    }

    // 1. Try GET /models first for OpenAI-compatible providers
    // Note: sessionId intentionally omitted — stateless connectivity probe,
    // ephemeral random session is fine (see buildProviderHeaders docs).
    try {
      const headers = buildProviderHeaders({
        providerId: provider,
        baseUrl,
        apiKey: resolvedKey,
        acceptStream: false,
      });
      const modelsResp = await fetchWithHeaderTimeout(
        resolveProviderModelsUrl(provider, baseUrl),
        { method: "GET", headers },
        PROVIDER_TEST_TIMEOUT_MS,
        undefined,
        provider,
      );
      if (modelsResp.ok) {
        return { ok: true, latencyMs: Date.now() - t0 };
      }
      if (modelsResp.status === 401 || modelsResp.status === 403) {
        const text = await modelsResp.text().catch(() => "");
        const detail = describeProviderError(modelsResp.status, text, provider);
        return {
          ok: false,
          latencyMs: Date.now() - t0,
          error: detail.message || `HTTP ${modelsResp.status}: Invalid API Key. ${text.slice(0, 200)}`,
        };
      }
    } catch {
      /* fallback to POST /chat/completions below if GET /models is unreachable */
    }

    // 2. Fallback: try POST /chat/completions with models from request/catalog
    const catalogModels = (info?.models || []).map((m) => m.id);
    const candidates = Array.from(
      new Set([model, ...catalogModels].filter((m): m is string => Boolean(m && m !== "auto"))),
    );

    if (candidates.length === 0) {
      // If endpoint was reachable (GET /models didn't 401/403) and no specific model exists to test,
      // consider key valid based on network connectivity.
      return { ok: true, latencyMs: Date.now() - t0 };
    }

    let lastError = "";
    for (const testM of candidates) {
      const headers = buildProviderHeaders({
        providerId: provider,
        baseUrl,
        apiKey: resolvedKey,
        acceptStream: false,
      });
      const freshTestHeaders = () => refreshRequestId({ ...headers });
      const useResponses = isResponsesRequired(provider, baseUrl, testM);
      const { completionsUrl, responsesUrl } = resolveProviderUrls(baseUrl);
      const testUrl = useResponses ? responsesUrl : completionsUrl;
      const testBody = useResponses
        ? buildResponsesRequestBody({
            model: testM,
            messages: [{ role: "user", content: "ping" }],
            maxTokens: PROVIDER_PING_MAX_OUTPUT_TOKENS,
            stream: false,
            providerId: provider,
          })
        : {
            model: testM,
            messages: [{ role: "user", content: "ping" }],
            max_tokens: PROVIDER_PING_MAX_OUTPUT_TOKENS,
          };
      let resp = await fetchWithHeaderTimeout(
        testUrl,
        { method: "POST", headers: freshTestHeaders(), body: JSON.stringify(testBody) },
        PROVIDER_TEST_TIMEOUT_MS,
        undefined,
        `${provider} (${testM})`,
      );
      if (await probeShouldFailoverProtocol(resp, provider, baseUrl)) {
        if (!useResponses) {
          markResponsesRequired(baseUrl, testM);
          const fallbackUrl = resolveProviderUrls(baseUrl).responsesUrl;
          const fallbackBody = buildResponsesRequestBody({
            model: testM,
            messages: [{ role: "user", content: "ping" }],
            maxTokens: PROVIDER_PING_MAX_OUTPUT_TOKENS,
            stream: false,
            providerId: provider,
          });
          resp = await fetchWithHeaderTimeout(
            fallbackUrl,
            { method: "POST", headers: freshTestHeaders(), body: JSON.stringify(fallbackBody) },
            PROVIDER_TEST_TIMEOUT_MS,
            undefined,
            `${provider} (${testM})`,
          );
        } else {
          clearResponsesRequired(baseUrl, testM);
          const fallbackUrl = resolveProviderUrls(baseUrl).completionsUrl;
          resp = await fetchWithHeaderTimeout(
            fallbackUrl,
            {
              method: "POST",
              headers: freshTestHeaders(),
              body: JSON.stringify({ model: testM, messages: [{ role: "user", content: "ping" }], max_tokens: PROVIDER_PING_MAX_OUTPUT_TOKENS }),
            },
            PROVIDER_TEST_TIMEOUT_MS,
            undefined,
            `${provider} (${testM})`,
          );
        }
      }
      if (resp.ok) {
        return { ok: true, latencyMs: Date.now() - t0 };
      }
      const text = await resp.text().catch(() => "");
      const detail = describeProviderError(resp.status, text, provider);
      if (resp.status === 401 || resp.status === 403) {
        return {
          ok: false,
          latencyMs: Date.now() - t0,
          error: detail.message || `HTTP ${resp.status}: Invalid API Key. ${text.slice(0, 200)}`,
        };
      }
      lastError = detail.message || `HTTP ${resp.status}: ${text.slice(0, 300)}`;
    }

    return {
      ok: false,
      latencyMs: Date.now() - t0,
      error: lastError || "Failed to connect to provider.",
    };
  } catch (e) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      error: e instanceof Error ? e.message : "Test failed.",
    };
  }
}

