import { db } from "@/lib/db";
import { readFileSync, existsSync, promises as fsPromises } from "fs";
import * as path from "path";
import {
  pruneOldToolOutputs,
  isContextOverflow,
  truncateHistory,
  pruneForOverflow,
  estimateTokens,
  estimateMessageTokens,
  resolveEffectiveMaxInputBudget,
  selectCompactionTail,
  COMPACTION_TRIGGER_RATIO,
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
  type ContextConfig,
  type CompactionVia,
} from "./context";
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
  type BackgroundCommandReconcileUpdate,
} from "@/lib/ai/command-delivery";
import { truncateToolOutput } from "@/lib/truncate";
import {
  extractUpstreamError,
  parseNonStreamingResponse,
} from "@/lib/ai/tool-call-parser";
import {
  configureRequestBody,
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
  retryAttemptLimit,
  retryBackoffMs,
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
const heldCompactions = new Map<string, HeldCompaction>();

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
  clearBrowserUseSessionForConversation(conversationId);
}

/** Helper: resolve attachment IDs from the DB and return file info + bytes. */
interface ResolvedAttachment {
  id: string;
  name: string;
  type: string;
  size: number;
  /** Full file path on disk. */
  path: string;
  /** File bytes (lazily loaded on first access via getBytes()). */
  _buffer?: Buffer;
}

export async function resolveAttachments(
  ids: string[],
  userId: string,
  conversationId: string,
): Promise<ResolvedAttachment[]> {
  if (!ids || ids.length === 0) return [];
  const rows = await db.attachment.findMany({
    where: { id: { in: ids }, conversationId, userId },
  });
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    type: r.type,
    size: r.size,
    path: r.path,
  }));
}

async function getAttachmentBufferAsync(a: ResolvedAttachment): Promise<Buffer | null> {
  try {
    return await fsPromises.readFile(a.path);
  } catch {
    return null;
  }
}

function getAttachmentBuffer(a: ResolvedAttachment): Buffer | null {
  try {
    if (existsSync(a.path)) {
      return readFileSync(a.path);
    }
  } catch {
    /* disk read failure — attachment unavailable */
  }
  return null;
}

/** Reasonable limit for inlined preview text extracted from text-like attachments. */
const MAX_ATTACHMENT_PREVIEW_CHARS = 50000;

/**
 * Resolve image attachments from LoadedMessage[] into a map of
 * attachment ID → { mediaType, base64 } so message builders can
 * inject actual image content blocks for vision-capable models.
 */
type ResolvedImageData = Map<string, { mediaType: string; base64: string }>;

async function resolveHistoryImages(
  history: LoadedMessage[],
  userId: string,
  conversationId: string,
): Promise<ResolvedImageData> {
  const imageMap: ResolvedImageData = new Map();
  const allIds = new Set<string>();

  // Only inspect recent user messages (last 2 user turns) to avoid blowing up TPM limits
  // and re-transmitting megabytes of historical images on every single tool iteration.
  const userMessages = history.filter((m) => m.role === "user" && m.attachments);
  const recentUserMessages = userMessages.slice(-2);

  for (const m of recentUserMessages) {
    try {
      if (typeof m.attachments !== "string" || m.attachments.length === 0) continue;
      const parsed: unknown = JSON.parse(m.attachments);
      if (!Array.isArray(parsed)) continue;
      for (const a of parsed) {
        if (
          a !== null &&
          typeof a === "object" &&
          typeof (a as { id?: unknown }).id === "string" &&
          typeof (a as { type?: unknown }).type === "string" &&
          (a as { type: string }).type.startsWith("image/")
        ) {
          allIds.add((a as { id: string }).id);
        }
      }
    } catch { /* ignore malformed JSON */ }
  }
  if (allIds.size === 0) return imageMap;
  // Deterministic newest-first order so the 5 MB budget keeps the most
  // recent images regardless of DB return order.
  const rows = await db.attachment.findMany({
    where: { id: { in: Array.from(allIds) }, conversationId, userId },
    orderBy: { createdAt: "desc" },
  });

  let totalBase64Bytes = 0;
  const MAX_TOTAL_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB image budget per request

  for (const row of rows) {
    if (!row.type.startsWith("image/")) continue;
    try {
      if (row.size > MAX_TOTAL_IMAGE_BYTES) continue;
      // Async read — never block the event loop on image I/O.
      const buf = await fsPromises.readFile(row.path);
      if (totalBase64Bytes + buf.length > MAX_TOTAL_IMAGE_BYTES) break;
      totalBase64Bytes += buf.length;
      imageMap.set(row.id, { mediaType: row.type, base64: buf.toString("base64") });
    } catch { /* file not found */ }
  }
  return imageMap;
}

function formatAttachmentPreview(a: ResolvedAttachment, buf: Buffer | null): string {
  if (!buf) return `[Attachment "${a.name}" — ${formatBytes(a.size)} — could not be read]`;
  const type = a.type.toLowerCase();
  if (type.startsWith("image/")) {
    return `[Image: "${a.name}" (${a.type}, ${formatBytes(a.size)}) — described inline below if the model supports vision, otherwise omitted]`;
  }
  if (type.startsWith("text/") || type.includes("json") || type.includes("xml") || type.includes("yaml") || type.includes("javascript") || type.includes("typescript")) {
    const text = buf.toString("utf-8").slice(0, MAX_ATTACHMENT_PREVIEW_CHARS);
    return `[File: "${a.name}" (${formatBytes(a.size)})\n\`\`\`\n${text}\n\`\`\`${buf.length > MAX_ATTACHMENT_PREVIEW_CHARS ? "\n...[truncated]" : ""}]`;
  }
  return `[Attachment: "${a.name}" (${a.type}, ${formatBytes(a.size)})]`;
}

/** Extract text preview from attachment for non-multimodal model representations. */
export function extractAttachmentPreview(a: ResolvedAttachment): string {
  return formatAttachmentPreview(a, getAttachmentBuffer(a));
}

async function extractAttachmentPreviewAsync(a: ResolvedAttachment): Promise<string> {
  return formatAttachmentPreview(a, await getAttachmentBufferAsync(a));
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

// Some models occasionally repeat the same prose line
// ("Now let me enhance …") 4-6 times word-for-word before emitting a
// tool call. This helper collapses runs of identical trimmed lines.
function collapseDuplicateLines(text: string): string {
  if (!text || text.length < 2) return text;
  let prevTrimmed: string | null = null;
  let start = 0;
  // Single pass: build output, collapsing consecutive duplicate trimmed lines.
  // Avoids allocating the full split array — pushes directly to out[].
  const out: string[] = [];
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === "\n") {
      const line = text.slice(start, i);
      const trimmed = line.trim();
      if (!(trimmed && trimmed === prevTrimmed)) {
        out.push(line);
      }
      prevTrimmed = trimmed || null;
      start = i + 1;
    }
  }
  // If no duplicates were found, out.length will equal the line count.
  // Inlining the common case (no duplicates) here instead of branching:
  return out.join("\n");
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

interface LoadedMessage {
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
  thinking?: string;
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

/** Extract the inline text of a `<context_summary>` marker, or null. */
function compactionSummaryText(content: string): string | null {
  if (!isCompactionMarker(content)) return null;
  const match = /<context_summary(?:\s+[^>]*)?>([\s\S]*?)(?:<\/context_summary>|$)/i.exec(content);
  if (!match) return null;
  const inner = match[1].trim();
  return inner || null;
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
          const thinkSeg = parsedSegs.find(
            (s: any) => s && s.kind === "thinking" && (s.thoughtSignature || s.signature),
          );
          if (thinkSeg) {
            m.thoughtSignature = thinkSeg.thoughtSignature || thinkSeg.signature;
          }
        }
      } catch {
        /* ignore */
      }
    }
    if (r.toolCalls) {
      try {
        m.toolCalls = JSON.parse(r.toolCalls) as ToolCall[];
        if (!m.thoughtSignature && Array.isArray(m.toolCalls)) {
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
function toOpenAIMessagesWithTools(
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

  const historyLen = history.length;
  for (let idx = 0; idx < historyLen; idx++) {
    const m = history[idx];
    if (m.role === "system") continue;

    // Recent turn window: keep last 4 items (approx 2 turns) completely uncompressed
    const isRecentTurn = idx >= historyLen - 4;

    if (m.role === "tool") {
      // Only emit a tool result if an assistant tool_call with a matching
      // id has ALREADY been pushed to `out` in this sequential walk.
      if (!m.toolCallId || !emittedToolCallIds.has(m.toolCallId)) {
        continue; // Skip orphan, pre-order, or unmatched tool result
      }

      out.push({
        role: "tool",
        content: m.content,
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
      const hasThinking = !!(m.thinking && m.thinking.trim());
      // DeepSeek-family APIs (incl. Puter's gateway) require the model's
      // reasoning_content to be echoed back verbatim in the dedicated
      // `reasoning_content` field on every subsequent request — inlining it
      // into content text instead triggers HTTP 400.
      const assistantContent = reasoningEcho
        ? (m.content || null)
        : (hasThinking && isRecentTurn)
          ? `<think>${m.thinking}</think>${m.content || ""}`
          : m.content || null;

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
        if (reasoningEcho && hasThinking) toolMsg.reasoning_content = m.thinking;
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
        if (reasoningEcho && hasThinking) plainMsg.reasoning_content = m.thinking;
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
          const blocks: OpenAIContentBlock[] = [];
          if (m.content?.trim()) {
            blocks.push({ type: "text", text: m.content });
          }
          for (const ia of imgAtts) {
            const img = imageData.get(ia.id);
            if (img) {
              blocks.push({ type: "image_url", image_url: { url: `data:${img.mediaType};base64,${img.base64}` } });
            }
          }
          if (blocks.length > 0) {
            out.push({ role: "user", content: blocks });
            continue;
          }
        }
      } catch { /* fall through to plain text push */ }
    }
    out.push({ role: m.role as OpenAIMessage["role"], content: m.content });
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

const TOOL_CALL_FENCE_RE = /```tool_call\s*([\s\S]*?)```/gi;
const TOOL_CALL_JSON_RE = /\{"tool"\s*:\s*"([^"]+)"\s*,\s*"args"\s*:\s*(\{[\s\S]*?\})\}/g;
// Any fenced block (with any/no language tag).
const ANY_FENCE_RE = /```([a-zA-Z0-9_+-]*)\s*\n([\s\S]*?)```/g;
// A leading comment like `// edit_file` or `# run_command` naming a tool.
const LEADING_TOOL_COMMENT_RE = /^(?:\/\/|#)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\n([\s\S]*)$/;
// XML-style tool calls: <tool_call>{"tool":"name","args":{...}}</tool_call>
// Also matches <tool_code>...</tool_code> (some models use this variant)
const XML_TOOL_CALL_RE = /<(?:tool_call|tool_code)>\s*([\s\S]*?)<\/(?:tool_call|tool_code)>/gi;
// XML-style tool calls with tag name: <list_directory><path>.</path></list_directory>
const XML_TAG_TOOL_RE = /<([a-zA-Z_][a-zA-Z0-9_]*)>([\s\S]*?)<\/\1>/gi;
// DSML format: <｜DSML｜tool_calls><｜DSML｜invoke name="tool_name"><｜DSML｜parameter name="url" string="true">value</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>
const D = "(?:\\s*[｜|]\\s*)";
const DSML_TOOL_CALL_RE = new RegExp(`<\\s*${D}?DSML${D}tool_calls\\s*>([\\s\\S]*?)<\\/\\s*${D}?DSML${D}tool_calls\\s*>`, "gi");
const DSML_INVOKE_RE = new RegExp(`<\\s*${D}?DSML${D}invoke\\s+name="([a-zA-Z_][a-zA-Z0-9_]*)"\\s*>([\\s\\S]*?)<\\/\\s*${D}?DSML${D}invoke\\s*>`, "gi");
const DSML_PARAM_RE = new RegExp(`<\\s*${D}?DSML${D}parameter\\s+name="([^"]+)"(?:\\s+(string|number|boolean)="true")?\\s*>([\\s\\S]*?)<\\/\\s*${D}?DSML${D}parameter\\s*>`, "gi");
// Unclosed DSML invoke (model started but didn't close):
const DSML_INVOKE_UNCLOSED_RE = new RegExp(`<\\s*${D}?DSML${D}invoke\\s+name="([a-zA-Z_][a-zA-Z0-9_]*)"\\s*>([\\s\\S]*?)$`, "gi");
// Unclosed XML tool call: <tool_call>list_directory  or  <tool_code>read_file path="..."
// (many models emit <tool_call>/<tool_code> without a closing tag)
const XML_TOOL_CALL_UNCLOSED_RE = /<(?:tool_call|tool_code)>\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\n([\s\S]*?))?$/gi;
// Strip think tags that some models emit (they're internal reasoning, not tool calls)
const THINK_TAGS_RE = /<(?:think|thinking|thought|reasoning|cot|details)>[\s\S]*?<\/(?:think|thinking|thought|reasoning|cot|details)>/gi;
// Also strip unclosed think tags (model starts thinking but never closes)
const THINK_UNCLOSED_RE = /<(?:think|thinking|thought|reasoning|cot|details)>[\s\S]*$/gi;
// Strip standalone closing think tags (model sends closing tag without opening tag)
const THINK_STANDALONE_CLOSE_RE = /<\/(?:think|thinking|thought|reasoning|cot|details)>/gi;
// Strip malformed opening think tags without a closing `>` (e.g. `<think` at line start or `<thinkI`)
// Some models output `<think\n\nHello` or `<thinkI have started` instead of `<think>Hello</think>`.
const THINK_MALFORMED_OPEN_RE = /^\s*<(?:think|thinking|thought|reasoning|cot|details)[a-zA-Z0-9_-]*>?\s*/gim;
// Strip model self-instructions like "[Response interrupted by...]" and "[Only one tool...]"
const MODEL_SELF_INSTRUCTIONS_RE = /\[Response interrupted[^\]]*\]|\[Only one tool[^\]]*\]/gi;
// Strip tool result echoes — the model sometimes copies the tool result text
// from its history into the response. The persisted tool-result format is
// `<tool_result tool="..." ok="...">...</tool_result>` (XML, deliberately
// non-natural so the model is unlikely to echo it), but historically we also
// persisted `Tool "..." succeeded: ...` / `Tool "..." result (ok=true): ...`
// shapes. This single regex catches ALL of them:
//   - `Tool "..." result (ok=true): ...`
//   - `Tool "..." result(ok=...): ...`
//   - `Tool "..." result: ...`
//   - `Tool "..." succeeded: ...`
//   - `Tool "..." failed: ...`
const TOOL_RESULT_ECHO_RE =
  /^Tool\s+"[^"]+"\s+(?:result(?:\s*\(ok=[^)]*\))?\s*:|succeeded\s*:|failed\s*:).*$/gmi;
// Also strip the XML form if the model echoes it back verbatim (closed tag).
const TOOL_RESULT_XML_ECHO_RE = /<tool_result[^>]*>[\s\S]*?<\/tool_result>/gi;
// Task 45 (Bug 4): Also catch UNCLOSED `<tool_result>` (model started but
// never closed the tag — happens when the response is cut mid-echo, or when
// the model just emits the opening tag as a "I'm about to write the tool
// result" prefix). Applied ONLY to the final iterContent (stripToolCallBlocks
// + parseToolCalls), NOT per-delta — otherwise a partial `<tool_result>` in
// one delta would strip everything that follows it.
const TOOL_RESULT_XML_UNCLOSED_ECHO_RE = /<tool_result[^>]*>[\s\S]*$/gi;
// Task 45 (Bug 4): Fenced code blocks whose language tag is `tool_result`
// (the model sometimes wraps the echoed tool result in a code fence).
// Closed and unclosed variants — unclosed is final-iterContent only.
const TOOL_RESULT_FENCE_ECHO_RE = /```tool_result\s*[\s\S]*?```/gi;
const TOOL_RESULT_FENCE_UNCLOSED_ECHO_RE = /```tool_result\s*[\s\S]*$/gi;
// Bare `tool_result:` prefix (another echo variant).
const TOOL_RESULT_PREFIX_ECHO_RE = /^tool_result\s*:.*$/gmi;

/** Strips safe (closed/line-anchored) tool-result echo patterns per streaming delta. */
function stripToolResultEchoesSafe(text: string): string {
  return text
    .replace(TOOL_RESULT_ECHO_RE, "")
    .replace(TOOL_RESULT_PREFIX_ECHO_RE, "")
    .replace(TOOL_RESULT_FENCE_ECHO_RE, "")
    .replace(TOOL_RESULT_XML_ECHO_RE, "");
}

/** Strips all tool-result echo patterns (including unclosed blocks) on completed iteration content. */
function stripToolResultEchoesFinal(text: string): string {
  return text
    .replace(TOOL_RESULT_ECHO_RE, "")
    .replace(TOOL_RESULT_PREFIX_ECHO_RE, "")
    .replace(TOOL_RESULT_FENCE_ECHO_RE, "")
    .replace(TOOL_RESULT_FENCE_UNCLOSED_ECHO_RE, "")
    .replace(TOOL_RESULT_XML_ECHO_RE, "")
    .replace(TOOL_RESULT_XML_UNCLOSED_ECHO_RE, "");
}

// Derive KNOWN_TOOL_NAMES dynamically from PUBLIC_BUILTIN_TOOLS so this list never
// goes stale when new tools are added to tools.ts. (Previously this was a
// hardcoded Set that had to be manually kept in sync — see Task 38-E.)
const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set(
  PUBLIC_BUILTIN_TOOLS.map((t) => t.name),
);

interface ParsedToolCall {
  toolName: string;
  args: Record<string, unknown>;
  raw: string;
  startIndex: number;
  endIndex: number;
  thought_signature?: string;
  thoughtSignature?: string;
}

function tryJson(s: string): Record<string, unknown> | null {
  try {
    let clean = (s || "").trim();
    if (clean.startsWith("```json")) {
      clean = clean.replace(/^```json\s*/, "").replace(/\s*```$/, "").trim();
    } else if (clean.startsWith("```")) {
      clean = clean.replace(/^```\s*/, "").replace(/\s*```$/, "").trim();
    }
    const v = JSON.parse(clean);
    return v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Parse `key="value" key2="value2"` (or unquoted) into an args object. */
function parseKeyValueArgs(s: string): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  // Quoted values first.
  const quoted = /(\w+)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  let matched = false;
  while ((m = quoted.exec(s)) !== null) {
    out[m[1]] = m[2];
    matched = true;
  }
  // Single-quoted values.
  const single = /(\w+)\s*=\s*'([^']*)'/g;
  while ((m = single.exec(s)) !== null) {
    if (!(m[1] in out)) out[m[1]] = m[2];
    matched = true;
  }
  // Unquoted values (only for keys not already seen).
  const unquoted = /(\w+)\s*=\s*(\S+)/g;
  while ((m = unquoted.exec(s)) !== null) {
    if (!(m[1] in out)) {
      out[m[1]] = m[2];
      matched = true;
    }
  }
  return matched ? out : null;
}

function parseToolCalls(content: string): ParsedToolCall[] {
  // Strip <think>...</think> tags (and unclosed <think> tags) before parsing.
  // These are internal reasoning that some models emit — they interfere with
  // tool-call parsing.
  let cleanContent = content.replace(THINK_TAGS_RE, "");
  cleanContent = cleanContent.replace(THINK_UNCLOSED_RE, "");
  cleanContent = cleanContent.replace(THINK_MALFORMED_OPEN_RE, "");
  cleanContent = cleanContent.replace(THINK_STANDALONE_CLOSE_RE, "");
  cleanContent = cleanContent.replace(MODEL_SELF_INSTRUCTIONS_RE, "");
  // Strip tool result echoes (final pass — includes unclosed variants since
  // we have the full iterContent here).
  cleanContent = stripToolResultEchoesFinal(cleanContent);

  const results: ParsedToolCall[] = [];
  const taken: Array<[number, number]> = [];

  const overlaps = (start: number, end: number) =>
    taken.some(([s, e]) => start < e && end > s);

  // 1. Canonical: fenced ```tool_call blocks containing {"tool":...,"args":{...}}
  const fenceMatches: Array<{ json: string; start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = TOOL_CALL_FENCE_RE.exec(cleanContent)) !== null) {
    fenceMatches.push({ json: m[1].trim(), start: m.index, end: m.index + m[0].length });
  }
  for (const fm of fenceMatches) {
    const parsed = tryJson(fm.json);
    if (parsed && typeof parsed.tool === "string") {
      const args =
        parsed.args && typeof parsed.args === "object"
          ? (parsed.args as Record<string, unknown>)
          : {};
      results.push({
        toolName: parsed.tool,
        args,
        raw: content.slice(fm.start, fm.end),
        startIndex: fm.start,
        endIndex: fm.end,
      });
      taken.push([fm.start, fm.end]);
    }
  }

  // 2. Bare JSON {"tool":"...","args":{...}} anywhere in text.
  TOOL_CALL_JSON_RE.lastIndex = 0;
  while ((m = TOOL_CALL_JSON_RE.exec(cleanContent)) !== null) {
    if (overlaps(m.index, m.index + m[0].length)) continue;
    const args = tryJson(m[2]);
    if (args) {
      results.push({
        toolName: m[1],
        args,
        raw: m[0],
        startIndex: m.index,
        endIndex: m.index + m[0].length,
      });
      taken.push([m.index, m.index + m[0].length]);
    }
  }

  // 2b. XML-style: <tool_call>{"tool":"name","args":{...}}</tool_call>
  XML_TOOL_CALL_RE.lastIndex = 0;
  while ((m = XML_TOOL_CALL_RE.exec(cleanContent)) !== null) {
    if (overlaps(m.index, m.index + m[0].length)) continue;
    const parsed = tryJson(m[1].trim());
    if (parsed && typeof parsed.tool === "string") {
      const args =
        parsed.args && typeof parsed.args === "object"
          ? (parsed.args as Record<string, unknown>)
          : {};
      results.push({
        toolName: parsed.tool,
        args,
        raw: m[0],
        startIndex: m.index,
        endIndex: m.index + m[0].length,
      });
      taken.push([m.index, m.index + m[0].length]);
    }
  }

  // 2c. XML-tag-style: <list_directory><path>.</path></list_directory> or <read_file><path>src/math.ts</path></read_file>
  //     The tag name IS the tool name. Child tags are the args.
  XML_TAG_TOOL_RE.lastIndex = 0;
  while ((m = XML_TAG_TOOL_RE.exec(cleanContent)) !== null) {
    if (overlaps(m.index, m.index + m[0].length)) continue;
    const tagName = m[1];
    if (!KNOWN_TOOL_NAMES.has(tagName)) continue;
    const inner = m[2];
    // Parse child XML tags as args: <path>src/math.ts</path> → { path: "src/math.ts" }
    const args: Record<string, unknown> = {};
    const childTagRe = /<(\w+)>([\s\S]*?)<\/\1>/gi;
    let cm: RegExpExecArray | null;
    while ((cm = childTagRe.exec(inner)) !== null) {
      const key = cm[1];
      const val = cm[2].trim();
      // Try parsing as JSON first (for complex values), otherwise use as string.
      try {
        args[key] = JSON.parse(val);
      } catch {
        args[key] = val;
      }
    }
    // If no child tags found, try parsing the inner content as JSON.
    if (Object.keys(args).length === 0) {
      const innerJson = tryJson(inner.trim());
      if (innerJson) {
        Object.assign(args, innerJson);
      }
    }
    if (Object.keys(args).length > 0) {
      results.push({
        toolName: tagName,
        args,
        raw: m[0],
        startIndex: m.index,
        endIndex: m.index + m[0].length,
      });
      taken.push([m.index, m.index + m[0].length]);
    }
  }

  // 2c.1 Self-closing XML tags: <list_directory path="./"/>
  //     Some models (e.g. DeepSeek) use this format.
  const SELF_CLOSE_XML_RE = /<([a-zA-Z_][a-zA-Z0-9_]*)\s+([^>]*?)\s*\/>/g;
  SELF_CLOSE_XML_RE.lastIndex = 0;
  while ((m = SELF_CLOSE_XML_RE.exec(cleanContent)) !== null) {
    if (overlaps(m.index, m.index + m[0].length)) continue;
    const tagName = m[1];
    if (!KNOWN_TOOL_NAMES.has(tagName)) continue;
    const inner = m[2].trim();
    const args: Record<string, unknown> = {};
    if (inner) {
      const kvArgs = parseKeyValueArgs(inner);
      if (kvArgs) Object.assign(args, kvArgs);
    }
    results.push({
      toolName: tagName,
      args,
      raw: m[0],
      startIndex: m.index,
      endIndex: m.index + m[0].length,
    });
    taken.push([m.index, m.index + m[0].length]);
  }

  // 2d. Unclosed XML: <tool_call>list_directory  or  <tool_call>read_file path="..."
  //     Many models emit <tool_call> without a closing </tool_call> tag.
  XML_TOOL_CALL_UNCLOSED_RE.lastIndex = 0;
  while ((m = XML_TOOL_CALL_UNCLOSED_RE.exec(cleanContent)) !== null) {
    if (overlaps(m.index, m.index + m[0].length)) continue;
    const toolName = m[1];
    if (!KNOWN_TOOL_NAMES.has(toolName)) continue;
    const restArgs = m[2]?.trim() ?? "";
    let args: Record<string, unknown> = {};
    // Try JSON first
    if (restArgs) {
      const jsonArgs = tryJson(restArgs);
      if (jsonArgs) {
        args = jsonArgs;
      } else {
        // Try key="value" pairs
        const kvArgs = parseKeyValueArgs(restArgs);
        if (kvArgs) args = kvArgs;
      }
    }
    results.push({
      toolName,
      args,
      raw: m[0],
      startIndex: m.index,
      endIndex: m.index + m[0].length,
    });
    taken.push([m.index, m.index + m[0].length]);
  }

  // 2e. DSML format: <｜DSML｜tool_calls><｜DSML｜invoke name="tool_name"><｜DSML｜parameter name="x" string="true">val</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>
  DSML_TOOL_CALL_RE.lastIndex = 0;
  while ((m = DSML_TOOL_CALL_RE.exec(cleanContent)) !== null) {
    const toolCallsBlock = m[1] ?? "";
    const blockStart = m.index;
    const blockEnd = m.index + m[0].length;
    if (overlaps(blockStart, blockEnd)) continue;

    let im: RegExpExecArray | null;
    DSML_INVOKE_RE.lastIndex = 0;
    while ((im = DSML_INVOKE_RE.exec(toolCallsBlock)) !== null) {
      const dsmlToolName = im[1];
      const paramsBlock = im[2] ?? "";
      const invokeStart = blockStart + im.index;
      const invokeEnd = blockStart + im.index + im[0].length;
      if (overlaps(invokeStart, invokeEnd)) continue;
      if (!KNOWN_TOOL_NAMES.has(dsmlToolName)) continue;

      const args: Record<string, unknown> = {};
      let pm: RegExpExecArray | null;
      DSML_PARAM_RE.lastIndex = 0;
      while ((pm = DSML_PARAM_RE.exec(paramsBlock)) !== null) {
        const pName = pm[1];
        const pType = pm[2] ?? "";
        const pRawValue = pm[3] ?? "";
        // Try to parse value appropriately based on type hint
        if (pType === "number") {
          const num = Number(pRawValue);
          args[pName] = isNaN(num) ? pRawValue : num;
        } else if (pType === "boolean") {
          args[pName] = pRawValue === "true" || pRawValue === "1";
        } else if (pType === "string" || pRawValue === "") {
          args[pName] = pRawValue;
        } else {
          // No type hint — try JSON.parse, fall back to string
          const parsed = tryJson(pRawValue);
          args[pName] = parsed ?? pRawValue;
        }
      }

      results.push({
        toolName: dsmlToolName,
        args,
        raw: cleanContent.slice(invokeStart, invokeEnd),
        startIndex: invokeStart,
        endIndex: invokeEnd,
      });
      taken.push([invokeStart, invokeEnd]);
    }
    // Mark entire block as taken to prevent inner content from being parsed again
    taken.push([blockStart, blockEnd]);
  }

  // 3. Lenient: any fenced code block whose language tag is a known tool name,
  //    OR whose body begins with `// <tool_name>` / `# <tool_name>` followed by
  //    a JSON object, OR whose body's first token is a known tool name followed
  //    by `key="value"` pairs. This catches the real-world model output where
  //    the model writes ```typescript\n// edit_file\n{...}```, ```bash\nrun_command command="..."\n```,
  //    etc., instead of the canonical ```tool_call format.
  ANY_FENCE_RE.lastIndex = 0;
  while ((m = ANY_FENCE_RE.exec(cleanContent)) !== null) {
    const lang = (m[1] || "").trim();
    const body = (m[2] || "").trim();
    const start = m.index;
    const end = m.index + m[0].length;
    if (overlaps(start, end)) continue;

    let toolName: string | null = null;
    let argsRaw = body;

    // 3a. Language tag is a known tool name.
    if (KNOWN_TOOL_NAMES.has(lang)) {
      toolName = lang;
    } else {
      // 3b. Leading comment names a known tool.
      const cm = LEADING_TOOL_COMMENT_RE.exec(body);
      if (cm && KNOWN_TOOL_NAMES.has(cm[1])) {
        toolName = cm[1];
        argsRaw = cm[2].trim();
      } else {
        // 3c. The body LEADS with a known tool name (e.g.
        //     `edit_file path="..."`, `edit_file(\n  path="..."\n)`,
        //     `run_command(command="...")`). Match the leading identifier only
        //     so trailing "(" or args don't disqualify it.
        const leadMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)/.exec(body);
        if (leadMatch && KNOWN_TOOL_NAMES.has(leadMatch[1])) {
          toolName = leadMatch[1];
          argsRaw = body.slice(leadMatch[0].length).trim();
        }
      }
    }
    if (!toolName) {
      // 3d. JSON with a "command" OR "tool" field naming a tool, with flat args
      //     (e.g. {"tool":"edit_file","path":"...","find":"...","replace":"..."}).
      //     The model sometimes puts args at the top level instead of in "args".
      const asJson = tryJson(body);
      if (asJson && typeof asJson === "object" && !Array.isArray(asJson)) {
        const toolFieldEntries: [string, unknown][] = [
          ["tool", asJson.tool],
          ["name", asJson.name],
          ["tool_name", asJson.tool_name],
          ["toolName", asJson.toolName],
          ["action", asJson.action],
          ["function", asJson.function],
          ["command", asJson.command],
        ];
        const foundEntry = toolFieldEntries.find(
          (entry): entry is [string, string] => typeof entry[1] === "string" && KNOWN_TOOL_NAMES.has(entry[1]),
        );
        if (foundEntry) {
          const [fieldName] = foundEntry;
          toolName = foundEntry[1];
          let extractedArgs: Record<string, unknown>;
          if (asJson.args && typeof asJson.args === "object" && !Array.isArray(asJson.args)) {
            extractedArgs = asJson.args as Record<string, unknown>;
          } else if (asJson.arguments && typeof asJson.arguments === "object" && !Array.isArray(asJson.arguments)) {
            extractedArgs = asJson.arguments as Record<string, unknown>;
          } else {
            const { [fieldName]: _identified, ...rest } = asJson as Record<string, unknown>;
            if ("command" in rest && rest.command === toolName) {
              const { command: _cmd, ...rest2 } = rest;
              extractedArgs = rest2;
            } else {
              extractedArgs = rest;
            }
          }
          results.push({
            toolName,
            args: extractedArgs,
            raw: cleanContent.slice(start, end),
            startIndex: start,
            endIndex: end,
          });
          taken.push([start, end]);
          continue;
        }
      }
    }
    if (!toolName) continue;

    // Parse args: try JSON first, then key="value" / key=value pairs.
    const cleaned = argsRaw.replace(/,\s*$/, "");
    let args = tryJson(cleaned);
    if (!args) {
      args = parseKeyValueArgs(argsRaw);
    }
    if (!args) continue;

    results.push({
      toolName,
      args,
      raw: content.slice(start, end),
      startIndex: start,
      endIndex: end,
    });
    taken.push([start, end]);
  }

  results.sort((a, b) => a.startIndex - b.startIndex);
  return results;
}

function stripToolCallBlocks(content: string): string {
  let out = content.replace(THINK_TAGS_RE, "");
  out = out.replace(THINK_UNCLOSED_RE, "");
  out = out.replace(THINK_MALFORMED_OPEN_RE, "");
  out = out.replace(THINK_STANDALONE_CLOSE_RE, "");
  out = out.replace(MODEL_SELF_INSTRUCTIONS_RE, "");
  // Strip tool result echoes (final pass — includes unclosed variants since
  // we have the full iterContent here).
  out = stripToolResultEchoesFinal(out);
  out = out.replace(TOOL_CALL_FENCE_RE, "");
  out = out.replace(TOOL_CALL_JSON_RE, "");
  out = out.replace(XML_TOOL_CALL_RE, "");
  out = out.replace(XML_TAG_TOOL_RE, (full, tagName: string) => {
    if (KNOWN_TOOL_NAMES.has(tagName)) return "";
    return full;
  });
  out = out.replace(XML_TOOL_CALL_UNCLOSED_RE, "");
  // Strip self-closing XML tool calls: <list_directory path="./"/>
  out = out.replace(/<([a-zA-Z_][a-zA-Z0-9_]*)\s+[^>]*?\/>/g, (full, tagName: string) => {
    if (KNOWN_TOOL_NAMES.has(tagName)) return "";
    return full;
  });
  out = out.replace(DSML_TOOL_CALL_RE, "");
  // Strip lenient fenced tool blocks (language = tool name, leading tool
  // comment, first token = tool name, or JSON with "command" field).
  out = out.replace(ANY_FENCE_RE, (full, lang: string, body: string) => {
    const l = (lang || "").trim();
    if (KNOWN_TOOL_NAMES.has(l)) return "";
    const b = (body || "").trim();
    const cm = LEADING_TOOL_COMMENT_RE.exec(b);
    if (cm && KNOWN_TOOL_NAMES.has(cm[1])) return "";
    const leadMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)/.exec(b);
    if (leadMatch && KNOWN_TOOL_NAMES.has(leadMatch[1])) return "";
    // JSON with a field naming a tool
    const asJson = tryJson(b);
    if (asJson && typeof asJson === "object") {
      const possibleToolFields = [asJson.tool, asJson.name, asJson.tool_name, asJson.toolName, asJson.action, asJson.function, asJson.command];
      if (possibleToolFields.some((f) => typeof f === "string" && KNOWN_TOOL_NAMES.has(f as string))) return "";
    }
    return full;
  });
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

// The free-tier model sometimes narrates a tool call instead of emitting
// it in the parseable ```tool_call fenced format. detectToolAttempt() looks
// for tell-tale signs — a known tool name followed by `(` or `{`, or a
// fenced code block whose language tag or body leads with a known tool
// name — and the agent loop uses it to give the model ONE chance to retry
// with the correct format (only on iter 0, only once per executeChat run).

const escapeRegex = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function detectToolAttempt(content: string): boolean {
  if (!content) return false;
  const clean = content.replace(THINK_TAGS_RE, "").replace(THINK_UNCLOSED_RE, "").replace(THINK_STANDALONE_CLOSE_RE, "").replace(THINK_MALFORMED_OPEN_RE, "");
  // Pattern 1 & 2: a known tool name followed by `(` or `{` (with optional
  // whitespace) anywhere in the response. Catches both `edit_file(\n  ...`
  // and `edit_file { ... }` styles.
  for (const name of KNOWN_TOOL_NAMES) {
    const re = new RegExp(`\\b${escapeRegex(name)}\\s*[\\(\\{]`);
    if (re.test(clean)) return true;
  }
  // Pattern 3: a fenced code block whose language tag is a known tool name.
  ANY_FENCE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ANY_FENCE_RE.exec(clean)) !== null) {
    const lang = (m[1] || "").trim();
    if (KNOWN_TOOL_NAMES.has(lang)) return true;
  }
  // Pattern 4: Narration of unexecuted action intent (e.g. "I'll start by creating", "currently executing the refactor", "I will create")
  const narrationRegex = /(?:currently executing|start by creating|will create|going to edit|will refactor|will update you as soon as|start by refactoring|creating the directory|executing the refactor)/i;
  if (narrationRegex.test(clean)) return true;

  return false;
}

const TOOL_NUDGE_MESSAGE = `Note: Your previous response did not use the required tool_call format. To call a tool, emit a fenced block EXACTLY in this format:

\`\`\`tool_call
{"tool":"<name>","args":{...}}
\`\`\`

Please retry your last action using the correct format.`;

/** Native tool call accumulated from streamed OpenAI function deltas. */
export interface NativeToolCall {
  id: string;
  name: string;
  arguments: string;
  thought_signature?: string;
  thoughtSignature?: string;
}

type StreamChunk =
  | { type: "content"; text: string }
  | { type: "thinking"; text: string }
  | { type: "signature"; signature: string }
  | { type: "tool_calls"; calls: NativeToolCall[] }
  | { type: "finish"; reason: string }
  | { type: "tools_rejected" }
  | { type: "native_compaction"; text: string }
  | { type: "usage"; usage: MeasuredUsage };

export type OpenAIContentBlock =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

/** OpenAI-format message with tool_calls and tool_call_id for conversation history. */
export interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null | OpenAIContentBlock[];
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  cache_control?: { type: "ephemeral" };
  /** Verbatim thinking text echoed on assistant turns (required by DeepSeek/Puter APIs). */
  reasoning_content?: string;
}

/** Anthropic-format content block supporting text, image, tool_use, and tool_result. */
export type AnthropicContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | {
      type: "tool_result";
      tool_use_id: string;
      content:
        | string
        | Array<
            | { type: "text"; text: string }
            | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
          >;
      is_error?: boolean;
    };

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
}

/** Builds OpenAI function-calling tools schema array. */
function buildOpenAITools(
  enabledToolNames: string[],
): Array<{ type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }> {
  return PUBLIC_BUILTIN_TOOLS.filter((t) => enabledToolNames.includes(t.name)).map(
    (t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }),
  );
}

/** Builds Anthropic tools schema array. */
function buildAnthropicTools(
  enabledToolNames: string[],
): Array<{ name: string; description: string; input_schema: Record<string, unknown> }> {
  return PUBLIC_BUILTIN_TOOLS.filter((t) => enabledToolNames.includes(t.name)).map(
    (t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }),
  );
}

/** Max chars the BufferedToolCallStream will hold back while waiting for a
 *  tool-call closing fence. Configurable via HERMOS_STREAM_BUFFER_LIMIT.
 *  Default: 100_000 (≈100KB — sufficient for any realistic tool payload
 *  while preventing multi-second UI stalls on very large writes). */
const STREAM_BUFFER_HOLD_LIMIT: number = (() => {
  const raw = process.env.HERMOS_STREAM_BUFFER_LIMIT;
  if (!raw) return 100_000;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 100_000;
})();

const STREAM_HOLD_PREFIXES = [
  "```tool_call",
  "<tool_call>",
  "<tool_code>",
  '{"tool":',
  "<dsml",
];

function trailingPartialStarterLen(tail: string): number {
  const maxCheck = Math.min(tail.length, 32);
  const slice = tail.slice(tail.length - maxCheck);
  for (let i = slice.length - 1; i >= 0; i--) {
    const ch = slice[i];
    if (ch !== "<" && ch !== "`" && ch !== "{") continue;
    const candidate = slice.slice(i);
    const lower = candidate.toLowerCase();
    if (STREAM_HOLD_PREFIXES.some((p) => p.startsWith(lower))) {
      return candidate.length;
    }
    if (ch === "<") {
      const m = /^<([a-zA-Z_][a-zA-Z0-9_]*)$/.exec(candidate);
      if (m) {
        const tagLower = m[1].toLowerCase();
        for (const name of KNOWN_TOOL_NAMES) {
          if (name.toLowerCase().startsWith(tagLower)) {
            return candidate.length;
          }
        }
      }
      if (/^<\s*[｜|]?\s*(?:dsml(?:\s*[｜|]\s*(?:tool_calls|invoke)?)?)?$/i.test(candidate)) {
        return candidate.length;
      }
    }
    if (ch === "{" && /^\{\s*"(?:t(?:o(?:o(?:l(?:"(?:\s*(?::(?:\s*")?)?)?)?)?)?)?)?$/i.test(candidate)) {
      return candidate.length;
    }
  }
  return 0;
}

type ActiveToolHold =
  | { kind: "fence"; openerLen: number; scanPos: number }
  | { kind: "xml_tool"; closeTag: string; openerLen: number; scanPos: number }
  | { kind: "json"; scanPos: number; depth: number; inStr: boolean; esc: boolean }
  | { kind: "dsml"; closeRe: RegExp; scanPos: number }
  | { kind: "known_tag"; tagName: string; openerEnd: number; scanPos: number; inTagHeader: boolean };

/** Buffers partial streaming output to hide incomplete tool-call syntax before emitting to the client. */
export class BufferedToolCallStream {
  private fullText = "";
  private emittedUpTo = 0;
  private activeHold: ActiveToolHold | null = null;
  private readonly enabled: boolean;

  constructor(enabled = true) {
    this.enabled = enabled;
  }

  /** Push a delta. Returns the portion that is safe to emit to the frontend now. */
  push(delta: string): string {
    if (!delta) return "";
    this.fullText += delta;
    if (!this.enabled) {
      this.emittedUpTo = this.fullText.length;
      return delta;
    }
    return this.drainTail();
  }

  private findEarliestStarter(tail: string): { idx: number; hold: ActiveToolHold } | null {
    const starterRe =
      /```tool_call|<tool_call>|<tool_code>|\{"tool"\s*:\s*"|<\s*[｜|]?\s*DSML\s*[｜|]\s*(?:tool_calls|invoke)|<([a-zA-Z_][a-zA-Z0-9_]*)(?=[\s>/])/gi;
    let m: RegExpExecArray | null;
    while ((m = starterRe.exec(tail)) !== null) {
      const match = m[0];
      const idx = m.index;
      if (m[1]) {
        const tag = m[1];
        if (!KNOWN_TOOL_NAMES.has(tag)) {
          continue; // Never buffer ordinary HTML/JSX/XML/TS generic tags like <div> or <T>
        }
        return {
          idx,
          hold: {
            kind: "known_tag",
            tagName: tag,
            openerEnd: this.emittedUpTo + idx + match.length,
            scanPos: this.emittedUpTo + idx + match.length,
            inTagHeader: true,
          },
        };
      }
      const lower = match.toLowerCase();
      if (lower.startsWith("```tool_call")) {
        return {
          idx,
          hold: { kind: "fence", openerLen: match.length, scanPos: this.emittedUpTo + idx + match.length },
        };
      }
      if (lower === "<tool_call>" || lower === "<tool_code>") {
        return {
          idx,
          hold: {
            kind: "xml_tool",
            closeTag: lower === "<tool_call>" ? "</tool_call>" : "</tool_code>",
            openerLen: match.length,
            scanPos: this.emittedUpTo + idx + match.length,
          },
        };
      }
      if (lower.startsWith("{")) {
        return {
          idx,
          hold: {
            kind: "json",
            scanPos: this.emittedUpTo + idx + 1,
            depth: 1,
            inStr: false,
            esc: false,
          },
        };
      }
      const closeRe = /<\/\s*[｜|]?\s*DSML\s*[｜|]\s*(?:tool_calls|invoke)\s*>/i;
      return {
        idx,
        hold: { kind: "dsml", closeRe, scanPos: this.emittedUpTo + idx + match.length },
      };
    }
    return null;
  }

  private tryCompleteHold(): number | null {
    const hold = this.activeHold;
    if (!hold) return null;
    const text = this.fullText;
    switch (hold.kind) {
      case "fence": {
        const closeIdx = text.indexOf("```", Math.max(hold.scanPos, this.emittedUpTo + hold.openerLen));
        if (closeIdx !== -1) return closeIdx + 3;
        hold.scanPos = Math.max(hold.scanPos, text.length - 2);
        return null;
      }
      case "xml_tool": {
        const searchFrom = Math.max(hold.scanPos, this.emittedUpTo + hold.openerLen);
        const closeIdx = text.slice(searchFrom).toLowerCase().indexOf(hold.closeTag);
        if (closeIdx !== -1) return searchFrom + closeIdx + hold.closeTag.length;
        hold.scanPos = Math.max(searchFrom, text.length - hold.closeTag.length);
        return null;
      }
      case "json": {
        for (let i = hold.scanPos; i < text.length; i++) {
          const ch = text[i];
          if (hold.inStr) {
            if (hold.esc) { hold.esc = false; continue; }
            if (ch === "\\") { hold.esc = true; continue; }
            if (ch === '"') hold.inStr = false;
            continue;
          }
          if (ch === '"') { hold.inStr = true; continue; }
          if (ch === "{") hold.depth++;
          else if (ch === "}") {
            hold.depth--;
            if (hold.depth === 0) {
              hold.scanPos = i + 1;
              return i + 1;
            }
          }
        }
        hold.scanPos = text.length;
        return null;
      }
      case "dsml": {
        const slice = text.slice(hold.scanPos);
        const m = hold.closeRe.exec(slice);
        if (m) return hold.scanPos + m.index + m[0].length;
        hold.scanPos = Math.max(hold.scanPos, text.length - 32);
        return null;
      }
      case "known_tag": {
        if (hold.inTagHeader) {
          for (let i = hold.scanPos; i < text.length; i++) {
            const ch = text[i];
            if (ch === "/" && text[i + 1] === ">") {
              return i + 2;
            }
            if (ch === ">") {
              hold.inTagHeader = false;
              hold.scanPos = i + 1;
              break;
            }
          }
          if (hold.inTagHeader) {
            hold.scanPos = text.length;
            return null;
          }
        }
        const closeTag = `</${hold.tagName}>`.toLowerCase();
        const closeIdx = text.slice(hold.scanPos).toLowerCase().indexOf(closeTag);
        if (closeIdx !== -1) return hold.scanPos + closeIdx + closeTag.length;
        hold.scanPos = Math.max(hold.scanPos, text.length - closeTag.length);
        return null;
      }
    }
  }

  /** Walk the unemitted tail and emit completed prose outside tool-call blocks. */
  private drainTail(): string {
    let out = "";
    while (true) {
      if (this.activeHold) {
        const endPos = this.tryCompleteHold();
        if (endPos !== null) {
          this.emittedUpTo = endPos;
          this.activeHold = null;
          continue;
        }
        if (this.fullText.length - this.emittedUpTo > STREAM_BUFFER_HOLD_LIMIT) {
          out += this.fullText.slice(this.emittedUpTo);
          this.emittedUpTo = this.fullText.length;
          this.activeHold = null;
        }
        return out;
      }

      const tail = this.fullText.slice(this.emittedUpTo);
      if (!tail) return out;

      const starter = this.findEarliestStarter(tail);
      if (!starter) {
        const holdBack = trailingPartialStarterLen(tail);
        const safeLen = tail.length - holdBack;
        if (safeLen > 0) {
          out += tail.slice(0, safeLen);
          this.emittedUpTo += safeLen;
        }
        return out;
      }

      if (starter.idx > 0) {
        out += tail.slice(0, starter.idx);
        this.emittedUpTo += starter.idx;
      }
      this.activeHold = starter.hold;
    }
  }

  /**
   * Flush at end-of-stream. If a tool-call block was started but never
   * closed, emit it as plain content (so the user sees what the model
   * actually produced rather than a silent drop).
   */
  flush(): string {
    this.activeHold = null;
    const remaining = this.fullText.slice(this.emittedUpTo);
    this.emittedUpTo = this.fullText.length;
    return remaining;
  }

  /** The full accumulated text (including tool-call blocks). */
  getFullText(): string {
    return this.fullText;
  }
}

const THINK_OPEN_NAMES = ["think", "thinking", "thought", "reasoning", "cot", "details"] as const;

/**
 * Incremental O(delta.length) streaming splitter for inline `<think>...</think>` blocks.
 * Handles tags split across arbitrary token boundaries without holding back normal prose.
 */
class ThinkTagStreamSplitter {
  private pending = "";
  private inThink = false;

  private matchTagAt(str: string, idx: number, closing: boolean): { len: number } | null {
    if (str[idx] !== "<") return null;
    let pos = idx + 1;
    if (closing) {
      if (str[pos] !== "/") return null;
      pos++;
    }
    const lower = str.slice(pos, pos + 12).toLowerCase();
    for (const name of THINK_OPEN_NAMES) {
      if (lower.startsWith(name + ">")) {
        return { len: (closing ? 2 : 1) + name.length + 1 };
      }
    }
    return null;
  }

  private trailingPartialThinkTagLen(str: string, closing: boolean): number {
    const start = Math.max(0, str.length - 14);
    const lt = str.lastIndexOf("<");
    if (lt < start) return 0;
    const tail = str.slice(lt).toLowerCase();
    const prefix = closing ? "</" : "<";
    if (!tail.startsWith(prefix)) {
      if (closing && tail === "<") return 1;
      return 0;
    }
    const afterPrefix = tail.slice(prefix.length);
    for (const name of THINK_OPEN_NAMES) {
      if ((name + ">").startsWith(afterPrefix)) {
        return tail.length;
      }
    }
    return 0;
  }

  push(chunk: string): Array<{ kind: "thinking" | "content"; text: string }> {
    if (!chunk) return [];
    this.pending += chunk;
    const out: Array<{ kind: "thinking" | "content"; text: string }> = [];

    while (this.pending.length > 0) {
      const lt = this.pending.indexOf("<");
      if (lt === -1) {
        out.push({ kind: this.inThink ? "thinking" : "content", text: this.pending });
        this.pending = "";
        break;
      }
      if (lt > 0) {
        out.push({ kind: this.inThink ? "thinking" : "content", text: this.pending.slice(0, lt) });
        this.pending = this.pending.slice(lt);
      }
      // Now pending starts with "<". Check if it's the target tag (</...> when inThink, <...> when !inThink)
      const tagMatch = this.matchTagAt(this.pending, 0, this.inThink);
      if (tagMatch) {
        this.pending = this.pending.slice(tagMatch.len);
        this.inThink = !this.inThink;
        continue;
      }
      // Also handle standalone </think> when not inThink
      if (!this.inThink) {
        const closeMatch = this.matchTagAt(this.pending, 0, true);
        if (closeMatch) {
          this.pending = this.pending.slice(closeMatch.len);
          continue;
        }
      }
      const partialLen = Math.max(
        this.trailingPartialThinkTagLen(this.pending, this.inThink),
        !this.inThink ? this.trailingPartialThinkTagLen(this.pending, true) : 0,
      );
      if (partialLen === this.pending.length) {
        break; // wait for next chunk to complete the tag
      }
      // Not a think tag — emit "<" and continue scanning
      const nextLt = this.pending.indexOf("<", 1);
      const emitEnd = nextLt === -1 ? this.pending.length : nextLt;
      out.push({ kind: this.inThink ? "thinking" : "content", text: this.pending.slice(0, emitEnd) });
      this.pending = this.pending.slice(emitEnd);
    }
    return out;
  }

  flush(): Array<{ kind: "thinking" | "content"; text: string }> {
    if (!this.pending) return [];
    const text = this.pending;
    this.pending = "";
    return [{ kind: this.inThink ? "thinking" : "content", text }];
  }
}

/**
 * Incremental O(delta.length) streaming prose sanitizer.
 * Strips think-tag remnants, model self-instructions, and echoed tool results
 * without re-scanning the entire accumulated response on every token.
 */
class StreamingDeltaSanitizer {
  private pending = "";
  private activeBlock: "think" | "tool_result_xml" | "tool_result_fence" | "eol_echo" | null = null;
  private lineBuf = "";
  private prevTrimmedLine: string | null = null;

  private emitCleanedSegment(segment: string): string {
    if (!segment) return "";
    let out = "";
    for (let i = 0; i < segment.length; i++) {
      const ch = segment[i];
      this.lineBuf += ch;
      if (ch === "\n") {
        const lineContent = this.lineBuf.slice(0, -1);
        const trimmed = lineContent.trim();
        if (!(trimmed && trimmed === this.prevTrimmedLine)) {
          out += this.lineBuf;
        }
        this.prevTrimmedLine = trimmed || null;
        this.lineBuf = "";
      }
    }
    // Emit partial non-newline text immediately unless it might match a duplicate line?
    // Actually emit partial line right away so streaming is strictly real-time!
    if (this.lineBuf) {
      out += this.lineBuf;
      // Keep prevTrimmedLine updated only on completed lines; don't re-emit lineBuf
      this.lineBuf = "";
    }
    return out;
  }

  push(delta: string): string {
    if (!delta) return "";
    this.pending += delta;
    let out = "";

    while (this.pending.length > 0) {
      if (this.activeBlock === "think") {
        const closeMatch = /<\/(?:think|thinking|thought|reasoning|cot|details)>/i.exec(this.pending);
        if (!closeMatch) {
          this.pending = this.pending.length > 20 ? this.pending.slice(-20) : this.pending;
          break;
        }
        this.pending = this.pending.slice(closeMatch.index + closeMatch[0].length);
        this.activeBlock = null;
        continue;
      }
      if (this.activeBlock === "tool_result_xml") {
        const closeMatch = /<\/tool_result>/i.exec(this.pending);
        if (!closeMatch) {
          this.pending = this.pending.length > 20 ? this.pending.slice(-20) : this.pending;
          break;
        }
        this.pending = this.pending.slice(closeMatch.index + closeMatch[0].length);
        this.activeBlock = null;
        continue;
      }
      if (this.activeBlock === "tool_result_fence") {
        const closeIdx = this.pending.indexOf("```");
        if (closeIdx === -1) {
          this.pending = this.pending.length > 4 ? this.pending.slice(-4) : this.pending;
          break;
        }
        this.pending = this.pending.slice(closeIdx + 3);
        this.activeBlock = null;
        continue;
      }
      if (this.activeBlock === "eol_echo") {
        const nl = this.pending.indexOf("\n");
        if (nl === -1) {
          this.pending = "";
          break;
        }
        this.pending = this.pending.slice(nl); // keep "\n" for line tracking
        this.activeBlock = null;
        continue;
      }

      // Scan for any potential suppressible starter
      const triggerRe = /<|```tool_result|\[(?:Response interrupted|Only one tool)|(?:^|\n)(?:Tool\s+"|tool_result\s*:)/i;
      const m = triggerRe.exec(this.pending);
      if (!m) {
        // Hold back a tiny trailing prefix if it could start one of our patterns
        const tailMatch = /(?:<[^>]{0,24}|`{1,3}[a-z_]{0,12}|\[[a-z ]{0,24}|(?:^|\n)\s*(?:Tool(?:\s+"[^"]*"?)?|tool_result\s*:?))$/i.exec(this.pending);
        if (tailMatch && tailMatch[0].length < 40) {
          const safeLen = this.pending.length - tailMatch[0].length;
          if (safeLen > 0) {
            out += this.emitCleanedSegment(this.pending.slice(0, safeLen));
            this.pending = this.pending.slice(safeLen);
          }
          break;
        }
        out += this.emitCleanedSegment(this.pending);
        this.pending = "";
        break;
      }

      const idx = m.index + (m[0].startsWith("\n") ? 1 : 0);
      if (idx > 0) {
        out += this.emitCleanedSegment(this.pending.slice(0, idx));
        this.pending = this.pending.slice(idx);
      }

      const head = this.pending;
      if (head.startsWith("<")) {
        const thinkOpen = /^<(?:think|thinking|thought|reasoning|cot|details)>/i.exec(head);
        if (thinkOpen) {
          this.pending = head.slice(thinkOpen[0].length);
          this.activeBlock = "think";
          continue;
        }
        const thinkClose = /^<\/(?:think|thinking|thought|reasoning|cot|details)>/i.exec(head);
        if (thinkClose) {
          this.pending = head.slice(thinkClose[0].length);
          continue;
        }
        const trOpen = /^<tool_result[^>]*>/i.exec(head);
        if (trOpen) {
          this.pending = head.slice(trOpen[0].length);
          this.activeBlock = "tool_result_xml";
          continue;
        }
        // Incomplete tag prefix at EOF? Wait for ">" up to 32 chars
        if (head.length < 32 && !head.includes(">") && /^<\/?(?:think|thinking|thought|reasoning|cot|details|tool_result)/i.test(head)) {
          break;
        }
        // Normal HTML/JSX/code "<" — emit "<" and continue
        out += this.emitCleanedSegment("<");
        this.pending = head.slice(1);
        continue;
      }

      if (head.toLowerCase().startsWith("```tool_result")) {
        this.pending = head.slice("```tool_result".length);
        this.activeBlock = "tool_result_fence";
        continue;
      }

      if (head.startsWith("[")) {
        const selfInstr = /^\[(?:Response interrupted[^\]]*\]|Only one tool[^\]]*\])/i.exec(head);
        if (selfInstr) {
          this.pending = head.slice(selfInstr[0].length);
          continue;
        }
        if (head.length < 80 && !head.includes("]") && /^\[(?:Response interrupted|Only one tool)/i.test(head)) {
          break;
        }
        out += this.emitCleanedSegment("[");
        this.pending = head.slice(1);
        continue;
      }

      // Line-anchored Tool "..." or tool_result:
      const echoLine = /^(?:Tool\s+"[^"]+"\s+(?:result(?:\s*\(ok=[^)]*\))?\s*:|succeeded\s*:|failed\s*:)|tool_result\s*:)/i.exec(head);
      if (echoLine) {
        this.pending = head.slice(echoLine[0].length);
        this.activeBlock = "eol_echo";
        continue;
      }
      if (head.length < 64 && !head.includes("\n") && /^(?:Tool\s+"[^"]*"?|tool_result\s*)/i.test(head)) {
        break;
      }
      out += this.emitCleanedSegment(head[0]);
      this.pending = head.slice(1);
    }

    return out;
  }

  flush(): string {
    if (this.activeBlock) {
      this.pending = "";
      this.activeBlock = null;
      return "";
    }
    const rest = this.pending
      .replace(THINK_TAGS_RE, "")
      .replace(THINK_UNCLOSED_RE, "")
      .replace(THINK_STANDALONE_CLOSE_RE, "")
      .replace(MODEL_SELF_INSTRUCTIONS_RE, "");
    this.pending = "";
    return this.emitCleanedSegment(rest);
  }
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
  opts?: { initiator?: "user" | "agent"; hasVision?: boolean; numCtx?: number },
): AsyncGenerator<StreamChunk> {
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

  let resp = await safeProviderFetch(url, {
    method: "POST",
    headers: freshHeaders(),
    cache: "no-store",
    body: JSON.stringify(body),
    signal,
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
      resp = await safeProviderFetch(url, {
        method: "POST",
        headers: freshHeaders(),
        cache: "no-store",
        body: JSON.stringify(body),
        signal,
      });
    } else {
      console.warn(`[executor] ${model} returned ${resp.status} on ${url}, falling back to /chat/completions`);
      clearResponsesRequired(baseUrl, model);
      const chatBody: Record<string, unknown> = { model, messages, stream: true };
      if (temperature !== undefined) chatBody.temperature = temperature;
      configureRequestBody({ providerId, model, body: chatBody, reasoningParams, extraBody, maxTokens, tools });
      body = chatBody;
      url = completionsUrl;
      resp = await safeProviderFetch(url, {
        method: "POST",
        headers: freshHeaders(),
        cache: "no-store",
        body: JSON.stringify(body),
        signal,
      });
    }
  }

  // Automatic retry fallback if the provider endpoint rejected reasoning parameters with 400/405/422.
  // The STRIP is a safety net for every scheme; the LEARNING is gated on the
  // behavioral schemes only (see learn.ts) — a confirmed 400/422 on a documented
  // provider surface (e.g. `reasoning_effort: "none"` on a pre-gpt-5.1
  // model) must not mark the model as rejecting for the process lifetime.
  if ((resp.status === 400 || resp.status === 405 || resp.status === 422) && (body.reasoning_effort || body.reasoning || body.thinkingConfig)) {
    sanitizeRejectedReasoningParams(body);
    resp = await safeProviderFetch(url, {
      method: "POST",
      headers: freshHeaders(),
      cache: "no-store",
      body: JSON.stringify(body),
      signal,
    });
    if (resp.ok && isBehavioralScheme(plan?.scheme)) {
      rememberReasoningRejected(baseUrl);
      rememberModelRejectsReasoning(baseUrl, model);
    }
  }

  // Some providers reject the `stream_options` argument outright with 400 or 422.
  // Strip it and retry so measured usage simply falls back to "not reported"
  // rather than failing the request. The host is remembered so the retry cost
  // is paid once per gateway, not on every message.
  if ((resp.status === 400 || resp.status === 405 || resp.status === 422) && body.stream_options) {
    delete body.stream_options;
    markStreamOptionsRejected(baseUrl);
    resp = await safeProviderFetch(url, {
      method: "POST",
      headers: freshHeaders(),
      cache: "no-store",
      body: JSON.stringify(body),
      signal,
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
          resp = await safeProviderFetch(url, {
            method: "POST",
            headers: freshHeaders(),
            body: JSON.stringify(body),
            signal,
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
          resp = await safeProviderFetch(url, {
            method: "POST",
            headers: freshHeaders(),
            body: JSON.stringify(body),
            signal,
          });
          if (resp.ok && resp.body) {
            // success on retry
          } else {
            const retryText = await resp.text().catch(() => "");
            throwProviderError(resp, retryText, providerId);
          }
        } else if (contextLimitMatch) {
          const limit = parseInt(contextLimitMatch[1], 10);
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
          resp = await safeProviderFetch(url, {
            method: "POST",
            headers: freshHeaders(),
            body: JSON.stringify(body),
            signal,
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
          resp = await safeProviderFetch(url, {
            method: "POST",
            headers: freshHeaders(),
            body: JSON.stringify(body),
            signal,
          });
          if (!resp.ok || !resp.body) {
            const retryText = await resp.text().catch(() => "");
            throwProviderError(resp, retryText, providerId);
          }
        }
        const groqLimitMatch = text.match(/maximum context length is (\d+) tokens.*?requested (\d+) tokens \((\d+) in the messages, (\d+) in the completion_length\)/i);
        if (groqLimitMatch) {
          const limit = parseInt(groqLimitMatch[1], 10);
          const promptTokens = parseInt(groqLimitMatch[3], 10);
          const allowedOutput = Math.max(1, limit - promptTokens);
          const currentMax = getBodyMaxTokens(body) ?? allowedOutput;
          const capped = Math.min(currentMax, allowedOutput);
          console.warn(
            `[executor] Groq 400/413: prompt tokens ${promptTokens} exceeds context limit ${limit}, capping max_tokens to ${capped}`
          );
          setBodyMaxTokens(body, capped);
          resp = await safeProviderFetch(url, {
            method: "POST",
            headers: freshHeaders(),
            body: JSON.stringify(body),
            signal,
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
      const promptTokens = parseInt(standardContextMatch[3], 10);
      const allowedOutput = Math.max(1, limit - promptTokens);
      const currentMax = getBodyMaxTokens(body) ?? allowedOutput;
      const capped = Math.min(currentMax, allowedOutput);
      console.warn(
        `[executor] Provider 400: prompt + output exceeds context window (${limit}), capping max_tokens to ${capped}`,
      );
      setBodyMaxTokens(body, capped);
      resp = await safeProviderFetch(url, {
        method: "POST",
        headers: freshHeaders(),
        body: JSON.stringify(body),
        signal,
      });
      if (!resp.ok) text = await resp.text().catch(() => "");
    }

  // If the reasoning-param retry still returned 400/405/422 and we had tools,
  // retry WITHOUT tools (some providers/models reject the tools parameter).
  if (!resp.ok && (resp.status === 400 || resp.status === 405 || resp.status === 422) && body.tools) {
    delete body.tools;
    delete body.tool_choice;
    resp = await safeProviderFetch(url, {
      method: "POST",
      headers: freshHeaders(),
      body: JSON.stringify(body),
      signal,
    });
    if (resp.ok && resp.body) {
      yield { type: "tools_rejected" };
    }
  }

  if (!resp.ok || !resp.body) {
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
  const isLocal = isLocalProvider(providerId, baseUrl);
  const prefillTimeoutMs: number | null = isLocal ? null : EXECUTOR_READ_TIMEOUT_MS;
  const generationTimeoutMs = isLocal ? EXECUTOR_LOCAL_GENERATION_IDLE_MS : EXECUTOR_READ_TIMEOUT_MS;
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
      if (json.type === "response.completed" || json.type === "response.done") {
        finishReason = json.response?.status === "completed" ? "stop" : (json.response?.status ?? "stop");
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

  if (!resp.ok && (resp.status === 400 || resp.status === 422) && body.tools) {
    delete body.tools;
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

  if (!resp.ok || !resp.body) {
    const text = await resp.text().catch(() => "");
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

const EXECUTOR_READ_TIMEOUT_MS = 300_000;
// After the first token, a local model that stops producing chunks for this
// long is stalled; before the first token there is no deadline at all.
const EXECUTOR_LOCAL_GENERATION_IDLE_MS = 600_000;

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
function toAnthropicMessages(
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

  for (const m of history) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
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
                    { type: "text", text: m.content },
                    ...shots.map((shot) => ({
                      type: "image" as const,
                      source: { type: "base64" as const, media_type: shot.mediaType, data: shot.base64 },
                    })),
                  ]
                : m.content,
          },
        ],
      });
      continue;
    }
    if (m.role === "assistant") {
      const blocks: AnthropicContentBlock[] = [];
      if (m.thinking && m.thinking.trim()) {
        const legacySig =
          m && typeof m === "object" && typeof (m as unknown as Record<string, unknown>).thought_signature === "string"
            ? String((m as unknown as Record<string, unknown>).thought_signature)
            : undefined;
        const sig =
          m.thoughtSignature ||
          m.toolCalls?.[0]?.thoughtSignature ||
          m.toolCalls?.[0]?.thought_signature ||
          legacySig;
        if (sig) {
          blocks.push(
            { type: "thinking", thinking: m.thinking, signature: sig } as unknown as AnthropicContentBlock,
          );
        } else {
          // No valid signature — Anthropic would reject dummy_sig, so emit thinking as a text block instead
          blocks.push({ type: "text", text: `<thinking>${m.thinking}</thinking>` });
        }
      }
      if (m.content) {
        blocks.push({ type: "text", text: m.content });
      }
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) {
          if (tc.id) emittedToolUseIds.add(tc.id);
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
            blocks = [];
            if (m.content?.trim()) {
              blocks.push({ type: "text", text: m.content });
            }
            for (const ia of imgAtts) {
              const img = imageData.get(ia.id);
              if (img) {
                blocks.push({
                  type: "image",
                  source: { type: "base64", media_type: img.mediaType, data: img.base64 },
                });
              }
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
        const prev = out[out.length - 1];
        if (prev && prev.role === "user") {
          if (typeof prev.content === "string") {
            prev.content = prev.content + "\n\n" + m.content;
          } else if (Array.isArray(prev.content)) {
            prev.content.push({ type: "text", text: m.content });
          }
        } else {
          out.push({ role: "user", content: m.content });
        }
      }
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
    safeProviderFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": betaHeaderFor(compactionRequested),
      },
      body: JSON.stringify(body),
      signal,
    });
  let resp = await callAnthropic();
  // Retry once without the optional fields a gateway may reject: native
  // compaction (older API/beta) and tools (some models refuse definitions).
  if (!resp.ok && (resp.status === 400 || resp.status === 405 || resp.status === 422)) {
    const droppedTools = Boolean(body.tools);
    const droppedCompaction = Boolean(body.context_management);
    if (droppedCompaction) {
      delete body.context_management;
      compactionRequested = false;
      anthropicCompactionUnsupported.add(normalizedBase);
    }
    if (droppedTools) delete body.tools;
    if (droppedTools || droppedCompaction) {
      resp = await callAnthropic();
      if (resp.ok && resp.body && droppedTools) {
        yield { type: "tools_rejected" };
      }
    }
  }
  if (!resp.ok || !resp.body) {
    const text = await resp.text().catch(() => "");
    const err = new Error(
      `Anthropic returned ${resp.status}: ${stripHtml(text.slice(0, 500)) || resp.statusText}`,
    );
    (err as Error & { status?: number }).status = resp.status;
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
        if (json.type === "message_start" && json.message?.usage) {
          const usage = extractAnthropicUsage(json.message.usage);
          if (usage) anthropicUsage = { ...anthropicUsage, ...usage };
        } else if (json.type === "message_delta" && json.usage) {
          const usage = extractAnthropicUsage(json.usage);
          if (usage?.completionTokens !== undefined) {
            anthropicUsage = { ...anthropicUsage, completionTokens: usage.completionTokens };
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
async function getModelReasoningState(
  userId: string,
  provider: ProviderId,
  model: string,
): Promise<{ userLevel: ThinkingLevel; caps?: ModelReasoningCapabilities }> {
  try {
    const row = await db.providerKey.findUnique({
      where: { userId_provider: { userId, provider } },
    });
    if (!row?.models) return { userLevel: "default" };
    const parsed = JSON.parse(row.models);
    if (!Array.isArray(parsed)) return { userLevel: "default" };
    const entry = parsed.find(
      (m: unknown) =>
        m && typeof m === "object" && "id" in m && (m as { id: string }).id === model,
    );
    if (!entry || typeof entry !== "object") return { userLevel: "default" };
    const userLevel = normalizeThinkingLevel((entry as { thinkingLevel?: unknown }).thinkingLevel);
    const persistedCaps = parseModelReasoningCapabilities((entry as { reasoning?: unknown }).reasoning);
    // Rows fetched before per-model reasoning flags existed (or flagged
    // unknown) carry no caps. Self-heal from the models.dev registry:
    //  - `reasoning: false` → explicit `{ scheme: "none" }` (selector hides,
    //    no reasoning params ever sent);
    //  - `reasoning_options` effort values → `supportedEfforts` (the
    //    documented per-model effort vocabulary, e.g. Inkling's
    //    none|minimal|low|medium|high|xhigh);
    //  - `interleaved.field` → `interleavedField` (eager reasoning echo).
    // Registry "true"/unknown leaves the provider's documented scheme in
    // charge.
    const registryEntry = await peekModelInRegistry(model, provider);
    const caps = mergeReasoningCapability(undefined, persistedCaps, registryEntry);
    // Gateway providers scoped like `custom` (nvidia/zen) must never inherit
    // a stale interleaved echo persisted from a prior registry-scoped refresh.
    if (provider === "nvidia" || provider === "zen" || provider === "zen-go") {
      if (caps?.interleavedField) {
        const noEcho = { ...caps };
        delete (noEcho as { interleavedField?: unknown }).interleavedField;
        return { userLevel, caps: noEcho };
      }
    }
    return { userLevel, caps };
  } catch {
    return { userLevel: "default" };
  }
}

interface ResolvedModelContextInfo {
  contextWindow?: number;
  /** True when explicitly configured by the user or confirmed live-loaded by the local runtime. */
  isRuntimeOrUserPinned?: boolean;
}

async function resolveModelContextInfo(
  userId: string,
  provider: ProviderId,
  model: string,
): Promise<ResolvedModelContextInfo> {
  let storedEntry: {
    contextWindow?: number;
    serverContextWindow?: number;
    contextWindowSource?: string;
  } | undefined;
  let modelsList: Array<Record<string, unknown>> = [];
  let row: { id: string; models: string | null; baseUrl: string | null } | null = null;

  try {
    row = await db.providerKey.findUnique({
      where: { userId_provider: { userId, provider } },
      select: { id: true, models: true, baseUrl: true },
    });
    if (row?.models) {
      const parsed = JSON.parse(row.models);
      if (Array.isArray(parsed)) {
        modelsList = parsed as Array<Record<string, unknown>>;
        const found = modelsList.find(
          (m: unknown) =>
            m && typeof m === "object" && "id" in m && (m as { id: string }).id === model,
        );
        if (found && typeof found === "object") {
          storedEntry = found as {
            contextWindow?: number;
            serverContextWindow?: number;
            contextWindowSource?: string;
          };
        }
      }
    }
  } catch {}

  let serverCap =
    typeof storedEntry?.serverContextWindow === "number" && storedEntry.serverContextWindow > 0
      ? storedEntry.serverContextWindow
      : undefined;
  let isLiveLoaded = false;

  const isLocal = isLocalProvider(provider, row?.baseUrl);
  // Probe local runtimes (Ollama /api/ps + /api/show, LM Studio /api/v0/models,
  // llama.cpp /props, vLLM /v1/models) when server context is missing or when a
  // local server may have reloaded the model with a different runtime window.
  if (isLocal && (!serverCap || serverCap <= 0 || provider === "ollama" || provider === "lmstudio")) {
    try {
      const baseUrl = resolveProviderBaseUrl(provider, row?.baseUrl);
      let probedWin: number | undefined;
      if (baseUrl) {
        const probed = await probeLocalModelContextWindow({ provider, baseUrl, modelId: model });
        if (probed?.contextWindow && probed.contextWindow > 0) {
          probedWin = probed.contextWindow;
          isLiveLoaded = Boolean(probed.isLoaded || probed.source === "ollama_ps" || probed.source === "lmstudio_v0" || probed.source === "llamacpp_props");
        } else if (provider === "ollama" && (!serverCap || serverCap <= 0)) {
          const ollamaMap = await resolveOllamaContextWindows(baseUrl, [model]);
          const fallbackWin = ollamaMap.get(model);
          if (fallbackWin && fallbackWin > 0) probedWin = fallbackWin;
        }
      }
      if (probedWin && probedWin > 0 && probedWin !== serverCap) {
        serverCap = probedWin;
        if (row) {
          const existingIdx = modelsList.findIndex((m) => m && typeof m === "object" && m.id === model);
          const next = modelsList.map((m) => ({ ...m }));
          if (existingIdx >= 0) {
            const entry = next[existingIdx];
            entry.serverContextWindow = probedWin;
            entry.contextWindow =
              typeof entry.contextWindow === "number" ? Math.min(entry.contextWindow, probedWin) : probedWin;
          } else {
            next.push({
              id: model,
              enabled: true,
              thinkingLevel: "default",
              contextWindow: probedWin,
              serverContextWindow: probedWin,
            });
          }
          try {
            await db.providerKey.updateMany({
              where: { id: row.id, models: row.models },
              data: { models: JSON.stringify(next) },
            });
          } catch {
            /* concurrent save won — keep the probed cap for this run */
          }
        }
      }
    } catch {}
  }

  // If server context is defined, it is prioritized and is the default one,
  // and acts as the strict maximum cap for any user UI configuration.
  if (typeof serverCap === "number" && serverCap > 0) {
    if (storedEntry?.contextWindowSource === "user" && typeof storedEntry.contextWindow === "number" && storedEntry.contextWindow > 0) {
      return {
        contextWindow: Math.min(storedEntry.contextWindow, serverCap),
        isRuntimeOrUserPinned: true,
      };
    }
    return { contextWindow: serverCap, isRuntimeOrUserPinned: isLiveLoaded };
  }

  if (typeof storedEntry?.contextWindow === "number" && storedEntry.contextWindow > 0) {
    return {
      contextWindow: storedEntry.contextWindow,
      isRuntimeOrUserPinned: storedEntry.contextWindowSource === "user",
    };
  }

  // Static catalog context window (for models that haven't been customized)
  const staticWindow = (getProvider(provider) ?? PROVIDERS[provider])?.models.find((m) => m.id === model)?.contextWindow;
  if (typeof staticWindow === "number" && staticWindow > 0) return { contextWindow: staticWindow };

  // Registry consult
  const reg = await peekModelInRegistry(model, provider, { core: true });
  if (typeof reg?.contextWindow === "number" && reg.contextWindow > 0) return { contextWindow: reg.contextWindow };

  // Embedded suffix heuristic (e.g. "llama-3-70b-8k" -> 8000)
  const suffix = lookupContextWindow(model);
  if (typeof suffix === "number" && suffix > 0) return { contextWindow: suffix };

  return {};
}

export async function getModelContextWindow(
  userId: string,
  provider: ProviderId,
  model: string,
): Promise<number | undefined> {
  const info = await resolveModelContextInfo(userId, provider, model);
  return info.contextWindow;
}

// Sequential tool execution per iteration with per-resource locks across concurrent loops.

/** Bound mention-expanded context so a huge folder/git/terminal block can't flood the prompt. */
function capMentionContext(text: string, max = 6000): string {
  return text.length > max ? `${text.slice(0, max)}\n…[truncated]` : text;
}

export async function buildMentionContext(
  userId: string,
  mentions: ParsedMention[],
  conversationId?: string,
): Promise<{ contextBlock: string; systemPromptOverride?: string; temperatureOverride?: number }> {
  if (!mentions.length) return { contextBlock: "" };
  const parts: string[] = [];
  let systemPromptOverride: string | undefined;
  let temperatureOverride: number | undefined;

  let ws = await getActiveWorkspace(userId);
  if (!ws) {
    try {
      ws = await ensureDefaultWorkspace(userId);
    } catch {
      /* no workspace available */
    }
  }
  const wsName = ws?.name ?? null;
  const rootDir = ws?.rootDir;

  for (const m of mentions) {
    if (m.type === "file") {
      if (!wsName) {
        parts.push(`[Referenced file: ${m.id} — no workspace]`);
        continue;
      }
      try {
        const r = await readFileWs(userId, wsName, m.id, undefined, rootDir);
        const content = r.content;
        parts.push(
          `[Referenced file: ${m.id}]\n\`\`\`\n${content}\n\`\`\``,
        );
      } catch {
        parts.push(`[Referenced file: ${m.id} — not found]`);
      }
    } else if (m.type === "skill") {
      try {
        const cleanSkill = m.id.replace(/^["']|["']$/g, "").trim().toLowerCase();
        const { loadPluginTools } = await import("@/lib/plugins/plugin-runtime");
        const pluginTools = await loadPluginTools(userId);
        
        const dbSkill = await db.plugin.findFirst({
          where: {
            name: { contains: cleanSkill },
            enabled: true,
            OR: [{ userId }, { user: { role: "system" } }],
          },
        });

        const matchTools = pluginTools.filter(
          (t) =>
            t.pluginName?.toLowerCase().includes(cleanSkill) ||
            t.name?.toLowerCase().includes(cleanSkill)
        );

        if (matchTools.length > 0) {
          const toolsContext = matchTools.map((t: any) => 
            `- Tool: "${t.name}"\n  Description: "${t.description || ''}"\n  Args Schema: ${JSON.stringify(t.inputSchema)}`
          ).join("\n\n");
          parts.push(
            `[Skill/Plugin "${dbSkill?.name || m.id}" is ENABLED and active]:\n${dbSkill?.description ? `Description: ${dbSkill.description}\n` : ""}\nProvided tools:\n${toolsContext}`
          );
        } else {
          const loadedSkill = await loadSkillInstructions(userId, cleanSkill, rootDir).catch(() => null);
          if (loadedSkill) {
            parts.push(
              `[Skill "${loadedSkill.name}" Instructions]:\n${loadedSkill.instructions}`,
            );
          } else if (dbSkill) {
            parts.push(`[Skill "${dbSkill.name}" is ENABLED. Description: ${dbSkill.description || "Active skill"}]`);
          } else {
            parts.push(`[Skill: ${m.id} is available for agent use.]`);
          }
        }
      } catch (e: any) {
        parts.push(`[Skill: ${m.id} is available. Note loading plugin tools: ${e?.message || String(e)}]`);
      }
    } else if (m.type === "mcp") {
      try {
        const cleanMcp = m.id.replace(/^["']|["']$/g, "").trim().toLowerCase();
        const mcpServer = await db.mcpServer.findFirst({
          where: {
            name: { contains: cleanMcp },
            OR: [{ userId }, { user: { role: "system" } }],
          },
        });
        if (mcpServer && mcpServer.status === "connected" && mcpServer.tools) {
          const toolsList = JSON.parse(mcpServer.tools as string);
          const toolsContext = toolsList.map((t: any) => 
            `- Tool: "${t.name}"\n  Description: "${t.description || ''}"\n  Args Schema: ${JSON.stringify(t.inputSchema)}`
          ).join("\n\n");
          parts.push(
            `[MCP Server "${mcpServer.name}" is CONNECTED and provides tools. You can invoke them using "mcp_call" with server="${mcpServer.name}", tool="<name>"]:\n\n${toolsContext}`
          );
        } else if (mcpServer) {
          parts.push(`[MCP server "${mcpServer.name}" is registered (status: ${mcpServer.status}). Connect it to enable tools.]`);
        } else {
          parts.push(`[MCP server "${m.id}" not found.]`);
        }
      } catch (e: any) {
        parts.push(`[MCP server ${m.id} tools lookup error: ${e?.message || String(e)}]`);
      }
    } else if (m.type === "agent") {
      try {
        const cleanName = m.id.replace(/^["']|["']$/g, "").trim().toLowerCase();
        const allPresets = await db.agentPreset.findMany({
          where: {
            OR: [{ isBuiltin: true }, { userId }],
          },
        });
        const preset = allPresets.find(
          (p) =>
            p.name.toLowerCase() === cleanName ||
            p.name.toLowerCase().replace(/[^a-z0-9]/g, "") === cleanName.replace(/[^a-z0-9]/g, "") ||
            p.name.toLowerCase().includes(cleanName) ||
            cleanName.includes(p.name.toLowerCase()),
        );
        if (preset) {
          // The preset's prompt goes into the SYSTEM prompt (as the user's
          // instructions) — repeating it here would pay for it twice.
          systemPromptOverride = preset.systemPrompt;
          if (typeof preset.temperature === "number") {
            temperatureOverride = preset.temperature;
          }
          parts.push(`[Agent preset activated: "${preset.name}" (${preset.description})]`);
        } else {
          parts.push(`[Agent preset: "${m.id}" — not found. Available presets: ${allPresets.map((p) => p.name).join(", ")}]`);
        }
      } catch {
        parts.push(`[Agent preset: "${m.id}" - error]`);
      }
    } else if (m.type === "folder") {
      if (!wsName) {
        parts.push(`[Referenced folder: ${m.id} — no workspace]`);
        continue;
      }
      const abs = safePath(userId, wsName, m.id || ".", rootDir);
      if (!abs) {
        parts.push(`[Referenced folder: ${m.id} — invalid path]`);
        continue;
      }
      try {
        const entries = await fsPromises.readdir(abs, { withFileTypes: true });
        const shown = entries.slice(0, 100);
        parts.push(
          `[Referenced folder: ${m.id || "."}]\n` +
            (shown.length
              ? shown.map((e) => `${e.isDirectory() ? "dir " : "file"} ${e.name}`).join("\n")
              : "(empty)") +
            (entries.length > shown.length ? `\n…[${entries.length - shown.length} more]` : ""),
        );
      } catch {
        parts.push(`[Referenced folder: ${m.id} — not found]`);
      }
    } else if (m.type === "rule") {
      const rules = await loadWorkspaceRules(rootDir).catch(() => "");
      parts.push(rules.trim() || "[Workspace rules: none found (AGENTS.md / .agents/rules).]");
    } else if (m.type === "git") {
      if (!rootDir) {
        parts.push("[Git context: no workspace]");
        continue;
      }
      try {
        const st = await gitStatus(rootDir);
        const files = (label: string, list: Array<{ path: string }>) =>
          list.length
            ? `${label}: ${list.slice(0, 20).map((f) => f.path).join(", ")}${
                list.length > 20 ? ` … +${list.length - 20}` : ""
              }`
            : "";
        const lines = [
          `[Git context] branch: ${st.branch || "(detached)"}${
            st.ahead ? ` ahead ${st.ahead}` : ""
          }${st.behind ? ` behind ${st.behind}` : ""}`,
          files("Staged", st.staged),
          files("Modified", st.modified),
          files("Untracked", st.untracked),
        ].filter(Boolean);
        parts.push(capMentionContext(lines.join("\n")));
      } catch {
        parts.push("[Git context unavailable.]");
      }
    } else if (m.type === "terminal") {
      const running = conversationId ? getRunningCommand(userId, conversationId) : null;
      if (!running) {
        parts.push("[Terminal: no command is currently running.]");
      } else {
        parts.push(
          capMentionContext(
            `[Running command: ${running.command} (${Math.round(running.elapsed / 1000)}s)]\n--- STDOUT ---\n${running.stdout}${
              running.stderr.trim() ? `\n--- STDERR ---\n${running.stderr}` : ""
            }`,
          ),
        );
      }
    }
  }

  return { contextBlock: parts.join("\n\n"), systemPromptOverride, temperatureOverride };
}

/** Handles slash commands (/clear, /compact, /agent, /model, /help) with early confirmation response. */
async function handleCommand(opts: {
  user: { id: string };
  conversationId: string;
  command: { command: string; args: string; raw: string };
  req: ChatRequest;
  emit: (event: ChatStreamEvent) => void;
  startedAt: number;
  contextConfig: Partial<ContextConfig>;
  signal?: AbortSignal;
}): Promise<void> {
  const { user, conversationId, command, req, emit, startedAt, contextConfig, signal } = opts;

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
      // Only re-summarize what the model actually needs: everything after the
      // most recent compaction summary (prior summaries are already dense).
      // The marker rows themselves are dropped after the window is computed,
      // so the window logic still sees them (the window must NOT collapse to
      // the full history) — the latest summary is passed in as the anchor.
      const window = applyCompactionWindow(allMessages).filter(
        (m) => m.id !== cmdMsg.id && !isCompactionMarker(m.content),
      );

      const conv = await db.conversation.findUnique({ where: { id: conversationId } }).catch(() => null);
      const summaryProvider = conv?.provider ?? req.provider;
      const summaryModel = conv?.model ?? req.model;
      // Incremental compaction: anchor on the most recent prior summary so the
      // model only folds in the delta since the last compact.
      const previousSummary = (() => {
        for (let i = allMessages.length - 1; i >= 0; i--) {
          const text = compactionSummaryText(allMessages[i].content);
          if (text) return text;
        }
        return undefined;
      })();

      // Preserve the most recent turns verbatim (opencode select()) and
      // summarize only the older head. When even the most recent turn alone
      // cannot be preserved (tailStart === null), the whole window compacts.
      const convWindow = (await getModelContextWindow(user.id, summaryProvider as ProviderId, summaryModel)) || undefined;
      const preserveBudget = resolvePreserveRecentBudget(
        resolveEffectiveMaxInputBudget({ contextWindow: convWindow }) ?? convWindow ?? 0,
      );
      const tailStart = selectCompactionTail(window, preserveBudget, {
        tailTurns: contextConfig.tailTurns ?? DEFAULT_CONTEXT_CONFIG.tailTurns,
      });
      let cutIndex = tailStart === null ? 0 : tailStart;
      if (cutIndex <= 0) {
        let lastTurnStart = -1;
        for (let i = 0; i < window.length; i++) {
          if (window[i].role === "user" && !isCompactionMarker(window[i].content)) {
            lastTurnStart = i;
          }
        }
        if (lastTurnStart > 0) {
          cutIndex = lastTurnStart;
        }
      }
      const summarizeTarget = window.slice(0, cutIndex).filter((m) => !isCompactionMarker(m.content));
      if (summarizeTarget.length < 2) {
        confirmation =
          tailStart === null
            ? "🗜️ The most recent turn alone exceeds the context budget — nothing to compact."
            : "🗜️ Conversation fits within its preserved window — nothing to compact.";
        break;
      }

      const originalTokenEst = summarizeTarget.reduce(
        (s, m) =>
          s +
          estimateMessageTokens({
            content: m.content,
            toolCalls: m.toolCalls as any,
            thinking: m.thinking,
            attachments: m.attachments as any,
          }),
        0,
      );

      const compactionId = safeRandomUUID();
      const summaryResult = await summarizeTranscript({
        userId: user.id,
        provider: summaryProvider,
        model: summaryModel,
        messages: summarizeTarget,
        previousSummary,
        maxPromptTokens: resolveEffectiveMaxInputBudget({ contextWindow: convWindow }) ?? convWindow,
        via: "command",
        compactionId,
        tokensBefore: originalTokenEst,
        signal,
        emit,
        numCtx: summaryProvider === "ollama" ? convWindow : undefined,
        buildPrompt: (transcript) => buildCompactionPrompt({ transcript, previousSummary }),
      });
      const summaryText = summaryResult.summaryText;
      if (!summaryText) {
        confirmation = "🗜️ Compaction aborted or produced no summary.";
        break;
      }
      const summaryTokenEst = estimateMessageTokens({ content: summaryText });

      // Insert the summary as a user message (NOT delete old messages — they remain for history/undo).
      // The summary is created when the compaction ends at its real chronological place.
      const summaryCreatedAt = new Date();
      const created = await db.message.create({
        data: {
          conversationId,
          role: "user",
          content: `<context_summary compacted="true">\n${summaryText}\n</context_summary>`,
          provider: req.provider,
          model: req.model,
          promptTokens: summaryTokenEst,
          createdAt: summaryCreatedAt,
        },
      });

      const tailMsgs = tailStart !== null ? window.slice(tailStart) : [];
      const tailTokens = tailMsgs.reduce(
        (s, m) =>
          s +
          estimateMessageTokens({
            content: m.content,
            toolCalls: m.toolCalls as any,
            thinking: m.thinking,
            attachments: m.attachments as any,
          }),
        0,
      );
      const savedTokens = Math.max(0, originalTokenEst - summaryTokenEst);
      confirmation =
        tailStart !== null
          ? `🗜️ Conversation compacted — ${summarizeTarget.length} older messages summarized into 1; ${tailMsgs.length} recent messages kept verbatim (history preserved).\n\n**Tokens**: ~${originalTokenEst.toLocaleString()} → ~${(summaryTokenEst + tailTokens).toLocaleString()} (saved ~${savedTokens.toLocaleString()} tokens)`
          : `🗜️ Conversation compacted — ${summarizeTarget.length} messages summarized into 1 (history preserved).\n\n**Tokens**: ~${originalTokenEst.toLocaleString()} → ~${summaryTokenEst.toLocaleString()} (saved ~${savedTokens.toLocaleString()} tokens)`;
      // Emit compaction_done + context_trimmed so both streaming compaction UI and status bar update.
      const postCompactTokens = summaryTokenEst + tailTokens;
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
        activePromptTokens: postCompactTokens,
        tokensBefore: originalTokenEst,
        tokensAfter: postCompactTokens,
        summaryMessage: summaryMsgPayload,
      });
      emit({
        type: "context_trimmed",
        dropped: summarizeTarget.length - 1,
        keptTokens: postCompactTokens,
        activePromptTokens: postCompactTokens,
        via: "command",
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
    case "help": {
      confirmation = `**Commands**
- \`/clear\` — delete all messages in this conversation
- \`/compact\` — drop the middle of the conversation to save context
- \`/agent <name>\` — switch to an agent preset
- \`/model <provider>/<model>\` — switch provider + model
- \`/help\` — show this help

**Mentions**
- \`@file:<path>\` — embed a workspace file's content as context
- \`@skill:<name>\` — mark a skill as available to the agent
- \`@mcp:<server>\` — surface an MCP server's tools
- \`@agent:<name>\` — use an agent preset's system prompt for this turn`;
      break;
    }
    default:
      confirmation = `Unknown command: \`/${command.command}\``;
  }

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

  emit({ type: "delta", content: confirmation });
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
  messages: Array<{ role: string; content?: string | null; createdAt?: Date }>;
  previousSummary?: string;
  buildPrompt?: (transcript: string) => string;
  maxPromptTokens?: number;
  via?: CompactionVia;
  compactionId?: string;
  tokensBefore?: number;
  signal?: AbortSignal;
  emit?: (event: ChatStreamEvent) => void;
  numCtx?: number;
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
  } = opts;

  const securitySettings = await getSecuritySettings(userId);
  const scrubPrompt = (raw: string): string => scrubPromptString(raw, securitySettings) ?? "";

  const streamSummary = async (prompt: string, onDelta: (chunk: string) => void): Promise<string> => {
    const auth = await resolveProviderAuth(userId, provider as ProviderId).catch(() => null);
    if (!auth) return "";

    const timeoutMs = isLocalProvider(provider, auth.baseUrl) ? 240_000 : 120_000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const reg = await peekModelInRegistry(model, provider, { core: true }).catch(() => undefined);
    const maxTokens = reg?.maxOutput ?? (provider === "anthropic" ? ANTHROPIC_SDK_DEFAULT_MAX_TOKENS : undefined);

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
        for await (const chunk of streamAnthropic(
          curAuth.baseUrl,
          curAuth.apiKey,
          model,
          "You are a context-compression assistant. Produce structured summaries.",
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
            onDelta(chunk.text);
          } else if (chunk.type === "native_compaction" && chunk.text) {
            nativeSummaries.push(chunk.text);
          }
        }
        return nativeSummaries.length > 0 ? nativeSummaries.join("\n\n") : acc;
      }

      const streamMessages: OpenAIMessage[] = [
        { role: "system", content: "You are a context-compression assistant. Produce structured summaries." },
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
              { initiator: "agent" },
            );

      let finishReason: string | undefined;
      for await (const chunk of gen) {
        if (chunk.type === "content" && chunk.text) {
          acc += chunk.text;
          onDelta(chunk.text);
        } else if (chunk.type === "finish" && chunk.reason) {
          finishReason = chunk.reason;
        }
      }
      if (finishReason === "length") {
        throw new CompactionIncompleteError();
      }
      return acc;
    };

    try {
      return await runStreamOnce(auth);
    } catch (err) {
      if (getErrorStatusCode(err) === 401 && auth.refreshAuth && !signal?.aborted) {
        const refreshed = await auth.refreshAuth().catch(() => null);
        if (refreshed) {
          return await runStreamOnce(refreshed);
        }
      }
      throw err;
    }
  };

  return runStreamingCompaction({
    compactionId,
    via,
    messages: messages.map((m) => ({
      role: m.role,
      content: m.content ?? "",
      createdAt: m.createdAt,
    })),
    previousSummary,
    maxPromptTokens,
    model,
    tokensBefore,
    buildPrompt,
    scrubPrompt,
    signal,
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
        envBlock = `\n\n## Build Environment\n- **Runtime Mode**: ${runtimeMode}\n- **Platform**: ${platform}\n- **Shell**: ${shell}\n- **Working directory**: ${cwd}\n- **Workspace root**: ${wsRoot}\n- **Temporary & Sessions Directory**: ${ensureHermosTempDir()} (all modes have access to sessions and temp storage under com.hermos-ide)\n- **Date**: ${new Date().toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "short", day: "numeric" })}\n- **Path style**: Use workspace-relative paths (e.g., \`src/app/page.tsx\`). Never use absolute server paths like \`C:\\ROOT\\workspaces\\...\` or \`/home/user/workspaces/...\`.\n- **Dev servers**: HermOS IDE listens on port ${appPort}. To preview a project app, start its dev server with \`run_command\` passing \`WaitMsBeforeAsync:15000\` and \`readyPattern\` (so it returns immediately with \`detectedUrls\` once listening), then call \`browser_open\` with the printed URL (never port ${appPort}).`;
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

      /** Memoized token estimate keyed by message id + content + metadata signature. */
      const tokenOf = (m: {
        id?: string | null;
        content: string;
        toolCalls?: any;
        thinking?: string | null;
        attachments?: any;
      }): number => {
        if (!m.id) return estimateMessageTokens(m);
        const sig = msgTokenSig(m);
        const hit = tokenMemo.get(m.id);
        if (hit && hit.content === m.content && hit.sig === sig) return hit.tokens;
        const tokens = estimateMessageTokens(m);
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
        const fresh = await db.message.findMany({
          where: {
            conversationId: conversation.id,
            OR: [
              { createdAt: { gt: cacheCursor.createdAt } },
              { createdAt: cacheCursor.createdAt, id: { gt: cacheCursor.id } },
            ],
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
      const planCompactionSnapshot = (effectiveInputBudget: number) => {
        const window = applyCompactionWindow(cachedRows);
        if (window.length < 4) return null;

        const tailStart = selectCompactionTail(window, resolvePreserveRecentBudget(effectiveInputBudget), {
          tailTurns: ctxConfig.tailTurns ?? DEFAULT_CONTEXT_CONFIG.tailTurns,
          estimateMessageTokensFn: tokenOf,
        });
        // Skip compaction if insufficient history beyond current turns is preserveable.
        let cutIndex = tailStart ?? 0;
        if (cutIndex <= 0) {
          let lastTurnStart = -1;
          for (let i = 0; i < window.length; i++) {
            if (window[i].role === "user" && !isCompactionMarker(window[i].content)) {
              lastTurnStart = i;
            }
          }
          if (lastTurnStart > 0) {
            cutIndex = lastTurnStart;
          }
        }
        if (cutIndex <= 0) return null;
        const firstKept = window[cutIndex];
        const droppedMsgs = window
          .slice(0, cutIndex)
          .filter((m) => !isCompactionMarker(m.content));
        if (droppedMsgs.length < 2 || !firstKept) return null;

        // Incremental compaction: fold in delta since last compact using previous summary as anchor.
        const previousSummary = (() => {
          for (const m of window) {
            if (m.role === "user") {
              const text = compactionSummaryText(m.content);
              if (text) return text;
            }
          }
          return undefined;
        })();

        const tokensBefore =
          droppedMsgs.reduce((s, m) => s + tokenOf(m), 0) +
          window.slice(cutIndex).reduce((s, m) => s + tokenOf(m), 0);
        return { window, cutIndex, droppedMsgs, previousSummary, tokensBefore };
      };

      /**
       * Identity of the summarized prefix: a held summary is reused only when
       * it still covers the same head of history (new tail messages don't
       * invalidate it, new head messages do).
       */
      const compactionPrefixKey = (window: Array<{ id: string }>, cutIndex: number): string =>
        `${cutIndex}:${window[0]?.id ?? ""}:${window[cutIndex - 1]?.id ?? ""}:${window[cutIndex]?.id ?? ""}`;

      /**
       * opencode-style background precompute: write the summary while the
       * agent keeps working, so the next compaction is a swap instead of a
       * multi-minute stall on a local model.
       */
      const startCompactionPrecompute = async (effectiveInputBudget: number): Promise<void> => {
        const plan = planCompactionSnapshot(effectiveInputBudget);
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
      ): Promise<boolean> => {
        let activeCompactionId: string | undefined;
        try {
          const plan = planCompactionSnapshot(effectiveInputBudget);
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
              buildPrompt: (transcript) =>
                buildCompactionPrompt({ transcript, previousSummary }),
            });
            summaryText = summaryResult.summaryText;
          }

          if (summaryText) {
            // Insert summary message at its real place when compaction ends (not before the message).
            const summaryCreatedAt = new Date();
            const created = await db.message.create({
              data: {
                conversationId: conversation.id,
                role: "user",
                content: `<context_summary compacted="true">\n${summaryText}\n</context_summary>`,
                provider: req.provider,
                model: req.model,
                createdAt: summaryCreatedAt,
              },
            });

            // Ensure the assistant answer for this turn sorts strictly after the compaction summary in real time.
            const assistantCreatedAt = new Date(summaryCreatedAt.getTime() + 10);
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
            const summaryEstTokens = estimateTokens(summaryText);
            const tailTokens = window.slice(cutIndex).reduce((s, m) => s + tokenOf(m), 0);
            const anchorTokens = window[0] ? tokenOf(window[0]) : 0;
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
            emit({
              type: "context_trimmed",
              dropped: droppedMsgs.length - 1,
              keptTokens: postCompactTokens,
              activePromptTokens: systemTokens + postCompactTokens,
              via,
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
          acknowledgeCompletedCommand(user.id, conversation.id, completedCmd.execId);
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
          } catch {
            /* ignore persist errors */
          }
          drainedCount += 1;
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
        const rawUserLevel = (req.thinkingLevel as string | undefined) ?? reasoningState.userLevel;
        let anthropicMode: "adaptive" | "extended" = "adaptive";
        let reasoningPlan: ReasoningPlan | undefined;
        // Completion-integrity nag: fires BEFORE the model streams, so the
        // iteration that would otherwise finish already has the failure list
        // in its prompt (post-hoc injection re-answered after an
        // already-streamed summary, duplicating it).
        const integrityNudge = buildCompletionIntegrityNudge(allToolCalls, deniedToolCallIds);
        const iterSystemPrompt = scrubPromptString(
          integrityNudge
            ? `${systemPrompt}\n\n${integrityNudge}`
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
            currentInputTokens: fullHistoryTokens,
            contextWindow: modelContextWindow,
            maxOutputTokens: modelMaxOutput,
            systemTokens,
            contextConfig: ctxConfig,
          })
        ) {
          prunedHistory = pruneOldToolOutputs(history, ctxConfig, tokenOf).messages;
        }
        // Use PRE-truncation token count for overflow detection. After truncateHistory
        // runs, keptTokens already fits within the budget, so checking it would always
        // say "no overflow" — and auto-compact would never trigger.
        let preTruncationTokens =
          prunedHistory.reduce((sum, m) => sum + tokenOf(m), 0) + systemTokens;
        const effectiveInputBudget =
          contextBudget?.usableInputBudget ??
          resolveEffectiveMaxInputBudget({ contextWindow: modelContextWindow }) ??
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
          const compacted = await compactContextNow(effectiveInputBudget, systemTokens, compactionVia);
          if (compacted) {
            autoCompactTriggered = true;
            // Rebuild the working history from the compacted cache so THIS
            // iteration (not just the next one) sees the summary.
            history = mapHistory(applyCompactionWindow(cachedRows));
            prunedHistory = pruneOldToolOutputs(history, ctxConfig, tokenOf).messages;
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
        if (isVisionModel) {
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
        let echoReasoning =
          requiresReasoningEcho(byok?.baseUrl) ||
          reasoningState.caps?.interleavedField === "reasoning_content";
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
        // Retry transient errors (network, 5xx, 429) with exponential backoff.
        for (let streamAttempt = 0; ; streamAttempt++) {
          // Snapshot segment count to roll back UI segments on retry failure.
          const segCountBefore = segments.length;
          const iterToolImages =
            isVisionModel && !screenshotImagesDisabled && screenshotImages.size > 0
              ? screenshotImages
              : undefined;
          iterContent = "";
          iterThinking = "";
          nativeToolCalls = [];
          iterMeasured = undefined;
          const expectToolBlocks =
            openaiTools.length > 0 || anthropicTools.length > 0 || (mode !== "chat" && !toolsRejected);
          const tcBuffer = new BufferedToolCallStream(expectToolBlocks);
          const deltaSanitizer = new StreamingDeltaSanitizer();

          const pushCleanDelta = (cleaned: string): void => {
            if (!cleaned) return;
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
                lastFinishReason = chunk.reason;
                continue;
              }
              if (chunk.type === "usage") {
                measured = chunk.usage;
                continue;
              }
              if (chunk.type === "thinking") {
                iterThinking += chunk.text;
                fullThinking += chunk.text;
                emit({ type: "thinking", content: chunk.text });
                const lastSeg = segments[segments.length - 1];
                if (lastSeg && lastSeg.kind === "thinking") {
                  lastSeg.content = (lastSeg.content ?? "") + chunk.text;
                } else {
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
                if (lastSeg && lastSeg.kind === "thinking") {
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
            emit({ type: "thinking_reset" });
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
              try {
                const pkRow = await db.providerKey.findUnique({
                  where: { userId_provider: { userId: user.id, provider: req.provider } },
                  select: { models: true },
                });
                if (pkRow?.models) {
                  const parsed = JSON.parse(pkRow.models);
                  if (Array.isArray(parsed)) {
                    const first = parsed.find((m: any) => m.id && m.id !== "auto" && m.enabled !== false);
                    if (first?.id) apiModel = first.id;
                  }
                }
              } catch { /* fall through */ }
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
              const ollamaNumCtx =
                req.provider === "ollama"
                  ? modelContextInfo.isRuntimeOrUserPinned && modelContextWindow
                    ? modelContextWindow
                    : promptTokens > 3500 && modelContextWindow && modelContextWindow > 4096
                      ? Math.min(modelContextWindow, Math.max(8192, Math.pow(2, Math.ceil(Math.log2(promptTokens + 4096)))))
                      : undefined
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
                      },
                    );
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
                  await startCompactionPrecompute(effectiveInputBudget);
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
                  iterThinking += thinkText;
                  if (!fullThinking.includes(thinkText.slice(0, 40))) {
                    fullThinking += thinkText;
                    emit({ type: "thinking", content: thinkText });
                    const lastSeg = segments[segments.length - 1];
                    if (lastSeg && lastSeg.kind === "thinking") {
                      lastSeg.content = (lastSeg.content ?? "") + thinkText;
                    } else {
                      segments.push({
                        kind: "thinking",
                        id: `seg-think-${iter}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                        content: thinkText,
                      });
                    }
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
            // Roll back segments to before this attempt so failed stream
            // data doesn't leak into the retry's output, creating duplicate
            // or out-of-order segments (thinking blocks, text fragments).
            // EXCEPT on abort: the client already received and displayed
            // this attempt's deltas — rolling them back would sever the
            // persisted message from what the user saw.
            if (!signal?.aborted && segments.length > segCountBefore) {
              segments.splice(segCountBefore);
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
            // Fall back automatically on parameter rejection client errors (400/405/422).
            if (!forceDisableThinking && reasoningPlan?.kind === "params") {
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

            const is429 = status === 429 || /429|rate limit|too many requests/i.test(msg);
            const isNet = isNetworkError(err);
            const isTransient = isTransientStreamError(err);
            const isLocalConnRefused =
              isLocalProvider(req.provider, byok?.baseUrl) && isConnectionRefusedError(err);
            const maxAttempts = retryAttemptLimit(
              is429,
              isNet,
              isPermanentDnsError(err),
              isLocalConnRefused,
            );
            if (!isTransient || streamAttempt >= maxAttempts - 1) {
              // Non-retryable, or retries exhausted — fall through to emit + break.
              streamSucceeded = false;
              break;
            }
            // Transient — wait and retry with exponential backoff + jitter or header reset
            const headerMs = (err as any)?.retryAfterMs || parseRetryHeader((err as any)?.retryAfter);
            const delay = retryBackoffMs(streamAttempt, is429, headerMs);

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
            try {
              const raw = (c.arguments || "").trim();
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
              }
            } catch {
              /* keep empty args */
            }
            return {
              toolName: c.name,
              args,
              raw: "",
              startIndex: -1,
              endIndex: -1,
              thought_signature: c.thought_signature,
              thoughtSignature: c.thoughtSignature,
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
            pendingRowUpdates.set(assistantMsg.id, { content: iterContent });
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
                toolCalls: JSON.stringify(allToolCallsForPersist),
                segments: segments.length ? JSON.stringify(segments) : null,
              },
            });
            // Mirror into the run cache (content + tool calls) so subsequent
            // iterations see the updated row without a re-read.
            pendingRowUpdates.set(assistantMsg.id, {
              content: fullContent,
              toolCalls: JSON.stringify(allToolCallsForPersist),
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
                resObj.note = `[System Note: You have already inspected this line range of ${pathKey}. Do not re-read identical ranges. Formulate your edit and call edit_file or run_command now.]`;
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
          };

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
          } else if (permissionMode === "ask") {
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

          if (entry.allowed && entry.result) {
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

            // Persist tool execution record asynchronously without blocking agent loop
            db.toolExecution
              .create({
                data: {
                  conversationId: conversation.id,
                  toolName,
                  input: JSON.stringify(args).slice(0, 8000),
                  output: JSON.stringify(result.result).slice(0, 8000),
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
              const r = result.result as { path?: string; content?: string; size?: number; lines?: number; note?: string };
              const content = r.content ?? "";
              resultContent = `File: ${r.path ?? "?"} (${r.size ?? "?"} bytes, ${r.lines ?? "?"} lines)\n\n--- FILE CONTENT START ---\n${content}\n--- FILE CONTENT END ---`;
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
              const visionExtracted = extractToolVisionAttachments(toolName, result.result);
              if (visionExtracted) {
                if (visionExtracted.images.length > 0) {
                  if (screenshotImages.size >= 2) {
                    const oldestKey = screenshotImages.keys().next().value;
                    if (oldestKey) screenshotImages.delete(oldestKey);
                  }
                  screenshotImages.set(toolCallId, visionExtracted.images);
                }
                if (toolName === "browser_screenshot") {
                  resultContent = `${visionExtracted.summaryNote}${isVisionModel && visionExtracted.images.length > 0 ? " Attached inline as image for visual inspection." : ""}`;
                } else {
                  resultContent = JSON.stringify(visionExtracted.sanitizedResult);
                }
              } else {
                resultContent = JSON.stringify(result.result);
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
            },
          });
          // Mirror into the run cache — the next iteration rebuilds history
          // from cache and must see this content, not the empty stub.
          pendingRowUpdates.set(assistantMsg.id, {
            content: fullContent,
            thinking: fullThinking || null,
            toolCalls: JSON.stringify(allToolCalls),
          });
        } catch {
          /* best-effort persist */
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
      // Use provider-measured prompt tokens when available; fallback to last measured or 0.
      const finalPromptTokens = lastPromptTokensEstimated ? lastMeasuredPromptTokens : lastPromptTokens;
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
            promptTokens: lastPromptTokensEstimated ? lastMeasuredPromptTokens : lastPromptTokens,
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
    const effPromptTokens = lastPromptTokensEstimated ? lastMeasuredPromptTokens : lastPromptTokens;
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
      const resp = await safeProviderFetch(baseUrl + "/messages", {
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
      });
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
      const modelsResp = await safeProviderFetch(resolveProviderModelsUrl(provider, baseUrl), {
        method: "GET",
        headers,
      });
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
      let resp = await safeProviderFetch(testUrl, {
        method: "POST",
        headers: freshTestHeaders(),
        body: JSON.stringify(testBody),
      });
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
          resp = await safeProviderFetch(fallbackUrl, {
            method: "POST",
            headers: freshTestHeaders(),
            body: JSON.stringify(fallbackBody),
          });
        } else {
          clearResponsesRequired(baseUrl, testM);
          const fallbackUrl = resolveProviderUrls(baseUrl).completionsUrl;
          resp = await safeProviderFetch(fallbackUrl, {
            method: "POST",
            headers: freshTestHeaders(),
            body: JSON.stringify({ model: testM, messages: [{ role: "user", content: "ping" }], max_tokens: PROVIDER_PING_MAX_OUTPUT_TOKENS }),
          });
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

/** Reads workspace rules and guidelines (AGENTS.md, GEMINI.md, .agents/rules/*.md) from root directory. */
async function loadWorkspaceRules(rootDir?: string | null): Promise<string> {
  if (!rootDir) return "";
  const loadedRules: string[] = [];

  try {
    const candidates = ["AGENTS.md", "GEMINI.md"];
    for (const file of candidates) {
      const p = path.join(/* turbopackIgnore: true */ rootDir, file);
      try {
        const content = await fsPromises.readFile(/* turbopackIgnore: true */ p, "utf-8");
        if (content.trim()) {
          loadedRules.push(`### File: ${file}\n${content.trim()}`);
        }
      } catch {}
    }

    const rulesDir = path.join(rootDir, ".agents", "rules");
    try {
      const files = await fsPromises.readdir(rulesDir);
      for (const f of files) {
        if (f.endsWith(".md") || f.endsWith(".txt")) {
          const content = await fsPromises.readFile(path.join(rulesDir, f), "utf-8");
          if (content.trim()) {
            loadedRules.push(`### File: .agents/rules/${f}\n${content.trim()}`);
          }
        }
      }
    } catch {}
  } catch {}

  if (loadedRules.length === 0) return "";
  return `\n\n<user_rules>\n# Workspace Rules & Guidelines (Auto-driven from workspace root AGENTS.md / rules)\nThe following project-specific instructions MUST be followed during all code edits, plans, and responses:\n\n${loadedRules.join("\n\n")}\n</user_rules>`;
}
