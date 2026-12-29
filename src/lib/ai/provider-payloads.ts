/**
 * Shared provider request payload building, parameter mapping, and SSE chunk parsing.
 * Used by executor.ts and subagent-executor.ts to ensure identical, official handling across
 * all models and providers without duplication or code drift.
 */

import { getProvider, isLocalProvider, PROVIDERS } from "./providers";
import { getAppVersion } from "@/lib/version";
import type { ProviderId } from "@/lib/types";

// Fallback max_tokens only where a provider API REQUIRES the field.
// OpenAI-compatible providers (openai, openrouter, groq, …) treat
// `max_tokens` as optional and apply their own documented server-side
// default when omitted — so unknown models simply omit it. Anthropic's
// Messages API requires `max_tokens`; the official @anthropic-ai/sdk
// defaults it to 4096 when omitted, and both executors apply that
// documented SDK default here.
export const ANTHROPIC_SDK_DEFAULT_MAX_TOKENS = 4096;

/**
 * Last-resort output cap used when a request body carries no token limit
 * field at all (unknown shape). Not a provider default — every known shape
 * is read via getBodyMaxTokens first.
 */
export const FALLBACK_OUTPUT_TOKEN_CAP = 4096;

/** Minimal output budget for provider connectivity probes ("ping" prompts). */
export const PROVIDER_PING_MAX_OUTPUT_TOKENS = 4;

/** Output budget for one-shot inline-edit generations. */
export const INLINE_EDIT_MAX_OUTPUT_TOKENS = 4096;

export interface ConfigureRequestBodyOptions {
  providerId?: string;
  model: string;
  body: Record<string, any>;
  reasoningParams?: Record<string, any>;
  /**
   * Per-model provider-specific extras. Sourced from live per-model
   * metadata via `caps.extraBody`; never derived from model ids or names.
   */
  extraBody?: Record<string, unknown>;
  maxTokens?: number;
  tools?: any[];
}

/**
 * Configure request body parameters (max_tokens, reasoning params, tools)
 * adhering strictly to official provider API specifications.
 */
export function configureRequestBody({
  providerId,
  model,
  body,
  reasoningParams,
  extraBody,
  maxTokens,
  tools,
}: ConfigureRequestBodyOptions): void {
  if (maxTokens !== undefined && maxTokens > 0) {
    body.max_tokens = maxTokens;
  }

  if (reasoningParams && Object.keys(reasoningParams).length > 0) {
    Object.assign(body, reasoningParams);
  }

  if (extraBody && Object.keys(extraBody).length > 0) {
    // Per-model provider-specific extras. Sourced from live per-model
    // metadata; never hardcoded. Deep-merge one level so providers that
    // nest their extras compose safely with parallel calls and don't clobber each other.
    for (const [key, value] of Object.entries(extraBody)) {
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

  if (tools && tools.length > 0) {
    body.tools = tools;
    const provider = providerId ? getProvider(providerId as ProviderId) : undefined;
    if (provider?.supportsNativeFunctionCalling === true) {
      body.tool_choice = "auto";
    }
  }
}

/**
 * Clean up reasoning parameters if a 400 Bad Request error occurs, enabling fallback retries.
 */
export function sanitizeRejectedReasoningParams(body: Record<string, any>): void {
  delete body.reasoning_effort;
  delete body.reasoning;
  delete body.thinkingConfig;
  delete body.thinking_config;
}

export interface ParsedSseDelta {
  reasoningDelta?: string;
  contentDelta?: string;
}

/**
 * Extract reasoning and content deltas from an OpenAI-compatible SSE chunk delta object.
 * Automatically detects reasoning_content, reasoning, thinking, reasoning_text and
 * deduplicates content matching reasoningDelta (the duplicate content is dropped).
 */
export function parseSseReasoningChunk(delta: any): ParsedSseDelta {
  if (!delta || typeof delta !== "object") return {};

  const rawReasoning =
    delta.reasoning_content ?? delta.reasoning ?? delta.thinking ?? delta.reasoning_text;
  const reasoningDelta = typeof rawReasoning === "string" ? rawReasoning : undefined;

  let contentDelta = typeof delta.content === "string" ? delta.content : undefined;

  if (reasoningDelta && contentDelta && contentDelta.trim() === reasoningDelta.trim()) {
    contentDelta = undefined;
  }

  return { reasoningDelta, contentDelta };
}

/**
 * Deduplicates Responses-protocol `*.done` frames against already-streamed
 * `*.delta` text. Some gateways emit a trailing `*.done` frame carrying the
 * full item text after streaming it piecewise via `*.delta`; yielding it
 * verbatim would duplicate prose. `onDelta` records streamed text per item
 * key; `onDone` returns only the unstreamed remainder ("" = nothing new).
 */
export interface ResponsesTextDedup {
  onDelta(key: string, delta: string): void;
  onDone(key: string, fullText: string): string;
  /** Bytes silently dropped as diverged duplicates (observability for tests/logs). */
  getDroppedBytes(): number;
}

export function createResponsesTextDedup(): ResponsesTextDedup {
  const streamedByKey = new Map<string, string>();
  let droppedBytes = 0;
  return {
    onDelta(key: string, delta: string): void {
      streamedByKey.set(key, (streamedByKey.get(key) ?? "") + delta);
    },
    onDone(key: string, fullText: string): string {
      if (!fullText) return "";
      const streamed = streamedByKey.get(key) ?? "";
      if (streamed && fullText.startsWith(streamed)) {
        const remainder = fullText.slice(streamed.length);
        if (remainder) streamedByKey.set(key, fullText);
        return remainder;
      }
      if (!streamed) {
        streamedByKey.set(key, fullText);
        return fullText;
      }
      // Diverged from streamed text (e.g. whitespace normalization or prefix
      // re-emission by a non-conformant gateway). Drop rather than duplicate,
      // but count it so the loss is observable instead of invisible.
      droppedBytes += fullText.length;
      return "";
    },
    getDroppedBytes(): number {
      return droppedBytes;
    },
  };
}

// Provider usage extraction (Cline-compatible measured accounting)

export interface MeasuredUsage {
  /** Provider-measured input tokens for the request (undefined = not reported). */
  promptTokens?: number;
  /** Provider-measured completion/output tokens (undefined = not reported). */
  completionTokens?: number;
  /** Prompt tokens served from the provider cache (OpenAI cached_tokens). */
  cacheReadTokens?: number;
  /** Prompt tokens written to the cache (Anthropic cache_creation). */
  cacheWriteTokens?: number;
}

/**
 * Extract provider usage from a non-streaming 200 body without throwing on
 * non-JSON payloads (gateway hiccups may return empty/HTML bodies).
 * Merges OpenAI-compatible and Anthropic shapes so cache attribution
 * (`cache_read_input_tokens`/`cache_creation_input_tokens`) is not dropped
 * on Anthropic native responses.
 */
export function extractUsageFromBody(fullBody: string): MeasuredUsage | undefined {
  let usage: unknown;
  try {
    usage = (JSON.parse(fullBody) as any)?.usage;
  } catch {
    return undefined;
  }
  const openai = extractOpenAIUsage(usage);
  const anthropic = extractAnthropicUsage(usage);
  if (!openai && !anthropic) return undefined;
  return {
    promptTokens: openai?.promptTokens ?? anthropic?.promptTokens,
    completionTokens: openai?.completionTokens ?? anthropic?.completionTokens,
    cacheReadTokens: openai?.cacheReadTokens ?? anthropic?.cacheReadTokens,
    cacheWriteTokens: anthropic?.cacheWriteTokens,
  };
}

/**
 * Extract usage from an OpenAI-compatible usage object:
 * `usage.prompt_tokens`, `usage.completion_tokens`,
 * `usage.prompt_tokens_details.cached_tokens`.
 * Returns undefined when the object carries no usable token counts.
 */
export function extractOpenAIUsage(u: any): MeasuredUsage | undefined {
  if (!u || typeof u !== "object") return undefined;
  const promptTokens =
    typeof u.prompt_tokens === "number" ? u.prompt_tokens : typeof u.input_tokens === "number" ? u.input_tokens : undefined;
  const completionTokens =
    typeof u.completion_tokens === "number"
      ? u.completion_tokens
      : typeof u.output_tokens === "number"
        ? u.output_tokens
        : undefined;
  const cacheReadTokens =
    typeof u.prompt_tokens_details?.cached_tokens === "number"
      ? u.prompt_tokens_details.cached_tokens
      : typeof u.cached_tokens === "number"
        ? u.cached_tokens
        : undefined;
  if (promptTokens === undefined && completionTokens === undefined && cacheReadTokens === undefined) {
    return undefined;
  }
  return { promptTokens, completionTokens, cacheReadTokens };
}

/**
 * Extract usage from an Anthropic Messages usage object:
 * `usage.input_tokens`, `usage.output_tokens`,
 * `usage.cache_read_input_tokens`, `usage.cache_creation_input_tokens`.
 * Returns undefined when no usable token counts are present.
 */
export function extractAnthropicUsage(u: any): MeasuredUsage | undefined {
  const promptTokens = typeof u?.input_tokens === "number" ? u.input_tokens : undefined;
  const completionTokens = typeof u?.output_tokens === "number" ? u.output_tokens : undefined;
  const cacheReadTokens = typeof u?.cache_read_input_tokens === "number" ? u.cache_read_input_tokens : undefined;
  const cacheWriteTokens =
    typeof u?.cache_creation_input_tokens === "number" ? u.cache_creation_input_tokens : undefined;
  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined
  ) {
    return undefined;
  }
  return { promptTokens, completionTokens, cacheReadTokens, cacheWriteTokens };
}

// `stream_options: { include_usage: true }` support learning
// Not every OpenAI-compatible gateway accepts the final measured-usage SSE
// chunk; some answer with HTTP 400. Falling back by re-issuing the whole
// request costs a full extra round-trip before ANY token is streamed, so we
// remember which gateways reject it (process-global, keyed by base URL) and
// only pay that cost once per host instead of on every message.

const streamOptionsRejectedHosts = new Set<string>();
const MEMO_SET_MAX = 500;

/** Evict oldest entry when a memo Set exceeds cap (parity with toolsRejectedCache). */
function capMemoSet(set: Set<string>): void {
  if (set.size >= MEMO_SET_MAX) {
    const oldest = set.values().next();
    if (!oldest.done) set.delete(oldest.value);
  }
}

/** Memoize a gateway that 400s on `stream_options`, so later calls skip it. */
export function markStreamOptionsRejected(baseUrl: string): void {
  if (baseUrl) {
    capMemoSet(streamOptionsRejectedHosts);
    streamOptionsRejectedHosts.add(baseUrl.replace(/\/$/, ""));
  }
}

/** Whether the gateway is known to reject `stream_options` (skip it entirely). */
export function isStreamOptionsRejected(baseUrl: string): boolean {
  if (!baseUrl) return true;
  return streamOptionsRejectedHosts.has(baseUrl.replace(/\/$/, ""));
}

/**
 * Whether `stream_options: { include_usage: true }` should be sent on OpenAI-compatible
 * streaming requests. Covers OpenAI, OpenRouter, and local servers (vLLM, LM Studio,
 * llama.cpp, Ollama /v1); unsupported servers are memoized on first 400/405/422.
 */
export function shouldIncludeStreamUsage(providerId?: string, baseUrl?: string): boolean {
  if (!baseUrl || isStreamOptionsRejected(baseUrl)) return false;
  return (
    providerId === "openai" ||
    providerId === "openrouter" ||
    isLocalProvider(providerId, baseUrl)
  );
}

/** Derive Ollama's native `/api/chat` URL from a configured base URL. */
export function resolveOllamaChatUrl(baseUrl: string): string {
  const trimmed = normalizeBaseUrl(baseUrl);
  if (!trimmed) return "";
  const root = trimmed.replace(/\/(?:v1(?:\/(?:chat\/completions|responses))?|chat\/completions|responses|api\/chat)$/i, "");
  return `${root}/api/chat`;
}

export interface BuildOllamaChatRequestBodyOptions {
  model: string;
  messages: Array<Record<string, any>>;
  tools?: Array<Record<string, any>>;
  temperature?: number;
  maxTokens?: number;
  numCtx?: number;
  stream?: boolean;
  extraBody?: Record<string, unknown>;
}

/**
 * Build a native Ollama `/api/chat` request body.
 * Passing `options.num_ctx` here is respected directly by Ollama (unlike `/v1/chat/completions`,
 * which silently clamps context to 4096 when not configured in the Modelfile or server env).
 */
export function buildOllamaChatRequestBody({
  model,
  messages,
  tools,
  temperature,
  maxTokens,
  numCtx,
  stream = true,
  extraBody,
}: BuildOllamaChatRequestBodyOptions): Record<string, unknown> {
  const toolNamesByCallId = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
    for (const tc of m.tool_calls) {
      const id = typeof tc?.id === "string" ? tc.id : "";
      const name = tc?.function?.name ?? tc?.name;
      if (id && typeof name === "string" && name) toolNamesByCallId.set(id, name);
    }
  }
  const assistantThinking = (m: Record<string, any>): { thinking?: string } => {
    const thinking =
      typeof m.reasoning_content === "string" && m.reasoning_content.length > 0
        ? m.reasoning_content
        : typeof m.thinking === "string" && m.thinking.length > 0
          ? m.thinking
          : undefined;
    return thinking ? { thinking } : {};
  };

  const mappedMessages = messages.map((m) => {
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      return {
        role: "assistant",
        content: typeof m.content === "string" ? m.content : "",
        ...assistantThinking(m),
        tool_calls: m.tool_calls.map((tc: any) => {
          let parsedArgs: Record<string, unknown> = {};
          const rawArgs = tc?.function?.arguments ?? tc?.arguments;
          if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
            parsedArgs = rawArgs;
          } else if (typeof rawArgs === "string" && rawArgs.trim()) {
            try {
              const parsed = JSON.parse(rawArgs);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                parsedArgs = parsed;
              }
            } catch {
              /* keep empty object */
            }
          }
          return {
            function: {
              name: tc?.function?.name ?? tc?.name ?? "",
              arguments: parsedArgs,
            },
          };
        }),
      };
    }

    const toolName =
      m.role === "tool"
        ? (typeof m.tool_name === "string" && m.tool_name
            ? m.tool_name
            : typeof m.tool_call_id === "string"
              ? toolNamesByCallId.get(m.tool_call_id)
              : undefined)
        : undefined;

    if (Array.isArray(m.content)) {
      const texts: string[] = [];
      const images: string[] = [];
      for (const blk of m.content) {
        if (!blk || typeof blk !== "object") continue;
        if (blk.type === "text" && typeof blk.text === "string") {
          texts.push(blk.text);
        } else if (blk.type === "image_url") {
          const url = typeof blk.image_url?.url === "string" ? blk.image_url.url : "";
          const b64Match = /^data:image\/[^;]+;base64,(.+)$/i.exec(url);
          if (b64Match?.[1]) {
            images.push(b64Match[1]);
          }
        }
      }
      return {
        role: m.role,
        content: texts.join("\n"),
        ...(m.role === "assistant" ? assistantThinking(m) : {}),
        ...(toolName ? { tool_name: toolName } : {}),
        ...(images.length > 0 ? { images } : {}),
      };
    }

    return {
      role: m.role,
      content: typeof m.content === "string" ? m.content : (m.content == null ? "" : JSON.stringify(m.content)),
      ...(m.role === "assistant" ? assistantThinking(m) : {}),
      ...(toolName ? { tool_name: toolName } : {}),
    };
  });

  const options: Record<string, unknown> = {};
  if (typeof numCtx === "number" && Number.isFinite(numCtx) && numCtx > 0) {
    options.num_ctx = Math.round(numCtx);
  }
  if (typeof temperature === "number" && Number.isFinite(temperature)) {
    options.temperature = temperature;
  }
  if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0) {
    options.num_predict = Math.round(maxTokens);
  }

  const body: Record<string, unknown> = {
    model,
    messages: mappedMessages,
    stream,
  };
  if (tools && tools.length > 0) {
    body.tools = tools;
  }
  if (Object.keys(options).length > 0) {
    body.options = options;
  }
  if (extraBody && Object.keys(extraBody).length > 0) {
    for (const [key, value] of Object.entries(extraBody)) {
      if (
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        body[key] &&
        typeof body[key] === "object" &&
        !Array.isArray(body[key])
      ) {
        body[key] = {
          ...(value as Record<string, unknown>),
          ...(body[key] as Record<string, unknown>),
        };
      } else {
        body[key] = value;
      }
    }
  }
  return body;
}

export interface BuildProviderHeadersOptions {
  providerId?: string;
  baseUrl?: string;
  apiKey?: string;
  sessionId?: string;
  acceptStream?: boolean;
  /**
   * Include `Content-Type: application/json`. Defaults to true for POST bodies.
   * Set to false for body-less GETs (e.g. `/models`) where it is unnecessary.
   */
  includeContentType?: boolean;
  /** GitHub Copilot request attribution ("user" burns user request quota; "agent" for tool loops/subagents/one-shots). */
  initiator?: "user" | "agent";
  /** Adds `Copilot-Vision-Request: true` when outgoing payloads include images. */
  hasVision?: boolean;
}

/** crypto.randomUUID with fallback for non-secure contexts (http, older browsers). */
export function safeRandomUUID(): string {
  try {
    const fn = (globalThis as any)?.crypto?.randomUUID;
    if (typeof fn === "function") return fn.call((globalThis as any).crypto);
  } catch {
    /* fall through to Math.random fallback */
  }
  return `xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** True for OpenCode Console (`zen`/`zen-go` providers or `*.opencode.ai` gateways). */
export function isZenProvider(providerId?: string, baseUrl?: string): boolean {
  if (providerId === "zen" || providerId === "zen-go") return true;
  if (typeof baseUrl === "string" && baseUrl) {
    try {
      const host = new URL(baseUrl).hostname.toLowerCase();
      if (host === "opencode.ai" || host.endsWith(".opencode.ai")) return true;
      return false;
    } catch {
      // Non-absolute baseUrl (relative/path-only) — fall back to substring.
      return baseUrl.includes("opencode.ai");
    }
  }
  return false;
}

/** True when `providerId` or `baseUrl` targets GitHub Copilot inference endpoints. */
export function isCopilotProvider(providerId?: string, baseUrl?: string): boolean {
  if (providerId === "github-copilot") return true;
  if (typeof baseUrl === "string" && baseUrl) {
    try {
      const host = new URL(baseUrl).hostname.toLowerCase();
      return (
        host === "api.githubcopilot.com" ||
        host.endsWith(".githubcopilot.com") ||
        host.startsWith("copilot-api.")
      );
    } catch {
      return baseUrl.includes("githubcopilot.com");
    }
  }
  return false;
}

/** Trim trailing slashes for stable URL concatenation. */
export function normalizeBaseUrl(baseUrl?: string): string {
  return (baseUrl || "").replace(/\/+$/, "");
}

/**
 * Harness identity sent to OpenCode Console / Go gateways. Their docs require
 * third-party clients to identify themselves with their own user agent
 * ("my-coding-agent/1.0") instead of a generic HTTP-library name, and the
 * gateway accounts for that traffic during abuse monitoring.
 */
export const PROVIDER_CLIENT_USER_AGENT = `HermOS/${getAppVersion()}`;

const COPILOT_EDITOR_VERSION = "vscode/1.99.0";
const COPILOT_PLUGIN_VERSION = "copilot-chat/0.26.0";
const COPILOT_INTEGRATION_ID = "vscode-chat";
const COPILOT_USER_AGENT = "GitHubCopilotChat/0.26.0";

/**
 * Retired base URLs per provider. A row saved before an endpoint move pins the
 * old URL forever, because every call site prefers `row.baseUrl` over the
 * registry default. Treating a retired alias as "not configured" lets the
 * registry migration reach existing installs without touching endpoints the
 * user actually customised.
 */
const RETIRED_PROVIDER_BASE_URLS: Readonly<Record<string, readonly string[]>> = {
  zen: ["https://opencode.ai/zen/v1"],
};

/** Effective base URL for a provider: stored override, else registry default. */
export function resolveProviderBaseUrl(providerId?: string, storedBaseUrl?: string | null): string {
  const registry = normalizeBaseUrl(PROVIDERS[providerId as ProviderId]?.baseUrl);
  const stored = normalizeBaseUrl(storedBaseUrl ?? undefined);
  const retired = providerId ? RETIRED_PROVIDER_BASE_URLS[providerId] : undefined;
  if (stored && retired?.includes(stored)) return registry;
  if (providerId === "github-copilot" && stored && !isCopilotProvider(undefined, stored)) {
    try {
      const host = new URL(stored).hostname.toLowerCase();
      if (host && host !== "github.com" && host !== "api.github.com") {
        return `https://copilot-api.${host}`;
      }
    } catch {
      /* fall through to registry default */
    }
    return registry;
  }
  return stored || registry;
}

/** Stable memo key for responses-required learning (slash-insensitive, case-insensitive model). */
export function normalizeResponsesKey(baseUrl?: string, model?: string): string {
  return `${normalizeBaseUrl(baseUrl)}:${(model || "").toLowerCase()}`;
}

/**
 * Derive canonical `/chat/completions` + `/responses` URLs from any configured baseUrl.
 * Handles baseUrls that already end in `/chat/completions` or `/responses`,
 * trailing slashes, or bare host roots — without producing doubled segments or `//`.
 * baseUrl must be the API root (e.g. `.../v1`); suffixed values are normalized.
 * Returns empty strings when baseUrl is empty so callers fail closed via SSRF check.
 */
export function resolveProviderUrls(baseUrl: string): { completionsUrl: string; responsesUrl: string } {
  const trimmed = normalizeBaseUrl(baseUrl);
  if (!trimmed) return { completionsUrl: "", responsesUrl: "" };
  const root = trimmed.replace(/\/(chat\/completions|responses)$/, "");
  return {
    completionsUrl: `${root}/chat/completions`,
    responsesUrl: `${root}/responses`,
  };
}

/** Canonical `/models` URL without `//models` on trailing-slash baseUrls. */
export function resolveModelsUrl(baseUrl: string): string {
  const trimmed = normalizeBaseUrl(baseUrl);
  if (!trimmed) return "";
  // Strip protocol suffixes like resolveProviderUrls so a baseUrl configured
  // as `.../chat/completions` or `.../responses` does not yield `.../models` 404s.
  const root = trimmed.replace(/\/(chat\/completions|responses)$/, "");
  return `${root}/models`;
}

/**
 * `/models` listing URL for a provider. Providers whose catalog lives outside
 * the inference base URL (OpenCode Console: inference on `/inference/openai/v1`,
 * catalog on `/inference/v1/models`) declare an absolute `modelsUrl` in the
 * registry; everything else derives it from the configured baseUrl.
 */
export function resolveProviderModelsUrl(providerId?: string, baseUrl?: string): string {
  const override = providerId ? PROVIDERS[providerId as ProviderId]?.modelsUrl : undefined;
  if (override) return override;
  return resolveModelsUrl(baseUrl || "");
}

/**
 * Upstream error shape, decoded far enough to tell the user what to do next.
 */
export interface ProviderErrorDetail {
  /** Upstream error type token (e.g. `FreeTierError`), when the body carries one. */
  type?: string;
  /** Actionable, user-facing explanation. Empty when nothing is recognized. */
  message: string;
}

/** Upstream error type tokens for the free-tier client gate. */
const FREE_TIER_ERROR_TYPES = new Set(["FreeTierError", "FreeUsageLimitError", "FreeTierNotAllowed"]);

/**
 * Prose forms of the same gate. Console answers 403 ("free tier can only be
 * used from within OpenCode") before the quota is touched and 429 ("free usage
 * limit reached … free models work in OpenCode") afterwards; both mean the same
 * thing to a third-party client.
 */
const FREE_TIER_GATE_RE =
  /free tier can only be used|free (?:usage )?limit reached|free models work in opencode/i;

/** Extracts the upstream error type/code/message from a provider error body. */
function parseProviderErrorBody(bodyText: string): { type?: string; code?: string; message?: string } {
  if (!bodyText) return {};
  let parsed: any;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object") return {};
  const envelope = parsed.error && typeof parsed.error === "object" ? parsed.error : parsed;
  const type =
    typeof envelope?.type === "string"
      ? envelope.type
      : typeof parsed?.type === "string" && parsed.type !== "error"
        ? parsed.type
        : undefined;
  const code =
    typeof envelope?.code === "string"
      ? envelope.code
      : typeof parsed?.code === "string"
        ? parsed.code
        : undefined;
  const message =
    typeof envelope?.message === "string"
      ? envelope.message
      : typeof parsed?.message === "string"
        ? parsed.message
        : undefined;
  return { type: type ?? code, code, message };
}

/** True when a body is the free-tier client gate, in either its 403 or 429 form. */
function isFreeTierGate(type: string | undefined, upstream: string): boolean {
  return (type ? FREE_TIER_ERROR_TYPES.has(type) : false) || FREE_TIER_GATE_RE.test(upstream);
}

/**
 * Turns a provider failure into an actionable message instead of a raw JSON
 * blob. Only errors the provider names explicitly are translated; anything
 * else keeps the upstream body so no diagnostic detail is lost.
 *
 * `providerId` tailors the remedy (OpenCode Console keys are minted in the
 * Console, not by the IDE).
 */
export function describeProviderError(
  status: number,
  bodyText: string,
  providerId?: string,
): ProviderErrorDetail {
  const { type, code, message } = parseProviderErrorBody(bodyText);
  const upstream = `${type ?? ""} ${message ?? ""}`;
  const isConsole = providerId === "zen" || providerId === "zen-go";

  if (isFreeTierGate(type, upstream)) {
    return {
      type,
      message:
        "OpenCode serves free-tier models to the OpenCode client only, so this request cannot succeed from HermOS. Use OpenCode Go (free models are unlimited there) or pick a paid Console model.",
    };
  }

  if (
    providerId === "github-copilot" &&
    (code === "model_not_supported" ||
      type === "model_not_supported" ||
      /requested model is not supported/i.test(message ?? ""))
  ) {
    return {
      type: type ?? code,
      message:
        "This model is not enabled or supported on your current GitHub Copilot plan. Check github.com/settings/copilot/features or pick an included model like gpt-4.1, gpt-4o, or gpt-5.4-nano.",
    };
  }

  if (type === "ModelDeprecated" || /has been deprecated/i.test(upstream)) {
    return { type, message: "The provider retired this model. Pick another model from the list." };
  }

  if (
    providerId === "nvidia" &&
    (status === 403 || status === 404 || status === 503 || status === 504)
  ) {
    if (status === 403) {
      return {
        type,
        message:
          "NVIDIA NIM denied access to this model. On build.nvidia.com, verify Public API Endpoints is enabled for your organization and your API key has entitlement for this model.",
      };
    }
    if (status === 503 || status === 504) {
      return {
        type,
        message:
          "This NVIDIA NIM model is currently overloaded or timed out upstream (common on high-demand partner models). Retry later or switch to a faster model.",
      };
    }
    return {
      type,
      message:
        "NVIDIA NIM could not find or route this model. It may be retired, renamed, or unavailable on your account tier — refresh models or pick another model.",
    };
  }

  if (status === 401 || (status === 403 && providerId === "github-copilot")) {
    if (providerId === "github-copilot") {
      return {
        type,
        message:
          "GitHub Copilot rejected this token or your Copilot subscription is unavailable. Re-authenticate in Settings -> Providers.",
      };
    }
    return {
      type,
      message: isConsole
        ? "OpenCode Console rejected this API key. Create a personal API key in the Console (Account -> Personal API keys) and paste it again."
        : "The provider rejected this API key. Check the key in Settings -> Providers.",
    };
  }

  if (status === 402 || /insufficient (account )?funds|credit balance/i.test(upstream)) {
    return {
      type,
      message: "The provider reports insufficient credits for this request. Add credits or use a different model.",
    };
  }

  return { type, message: "" };
}

/**
 * True when the provider permanently refuses the request, so retrying cannot
 * help. Only the free-tier gate needs this: it arrives as HTTP 429, which the
 * executors otherwise treat as a transient rate limit and retry with backoff.
 */
export function isPermanentProviderFailure(bodyText?: string): boolean {
  if (!bodyText) return false;
  const { type, message } = parseProviderErrorBody(bodyText);
  return isFreeTierGate(type, `${type ?? ""} ${message ?? ""}`);
}

/**
 * Builds standard HTTP headers for AI provider requests.
 * Injects the headers OpenCode Console / Go document for third-party harnesses:
 * a stable `x-opencode-session` per conversation (Go requires it) and the
 * harness's own user agent. HermOS never claims to be the OpenCode client — the
 * free tier is gated to that client upstream and stays unavailable here.
 *
 * Session affinity: main chat passes `conversation.id`, subagents pass their
 * `sessionId`. One-shots (title, inline-edit, summarize) pass a stable derived
 * id (conversation or per-user) to avoid per-request session proliferation.
 * Omitting `sessionId` mints a random ephemeral session — intentional only for
 * stateless probes like `testProvider` / `GET /models`.
 */
export function buildProviderHeaders({
  providerId,
  baseUrl,
  apiKey,
  sessionId,
  acceptStream = true,
  includeContentType = true,
  initiator = "user",
  hasVision = false,
}: BuildProviderHeadersOptions): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: acceptStream ? "application/json, text/event-stream" : "application/json",
  };
  if (includeContentType) {
    headers["Content-Type"] = "application/json";
  }

  if (apiKey && apiKey !== "not-needed") {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  if (isCopilotProvider(providerId, baseUrl)) {
    headers["Editor-Version"] = COPILOT_EDITOR_VERSION;
    headers["Editor-Plugin-Version"] = COPILOT_PLUGIN_VERSION;
    headers["Copilot-Integration-Id"] = COPILOT_INTEGRATION_ID;
    headers["Openai-Intent"] = "conversation-panel";
    headers["User-Agent"] = COPILOT_USER_AGENT;
    headers["X-Initiator"] = initiator === "agent" ? "agent" : "user";
    if (hasVision) {
      headers["Copilot-Vision-Request"] = "true";
    }
    return headers;
  }

  const isZen = isZenProvider(providerId, baseUrl);

  if (isZen) {
    const sId = sessionId
      ? (sessionId.startsWith("ses_") ? sessionId : `ses_${sessionId}`)
      : `ses_${safeRandomUUID()}`;
    headers["x-opencode-session"] = sId;
    headers["X-Session-ID"] = sId;
    headers["x-opencode-request"] = `req_${safeRandomUUID()}`;
    headers["User-Agent"] = PROVIDER_CLIENT_USER_AGENT;
  }

  return headers;
}

/** Mint a fresh `x-opencode-request` id for each HTTP retry (Zen observability). */
export function refreshRequestId(headers: Record<string, string>): Record<string, string> {
  if ("x-opencode-request" in headers) {
    headers["x-opencode-request"] = `req_${safeRandomUUID()}`;
  }
  return headers;
}

/** Read the active output-token cap regardless of protocol shape. */
export function getBodyMaxTokens(body: Record<string, unknown>): number | undefined {
  const b = body as Record<string, any>;
  const v = b.max_tokens ?? b.max_output_tokens ?? b.max_completion_tokens;
  return typeof v === "number" ? v : undefined;
}

/** Write the capped output-token limit to whichever field(s) the active body uses. */
export function setBodyMaxTokens(body: Record<string, unknown>, capped: number): void {
  // Update every present cap field so a body carrying two never keeps a stale one.
  const b = body as Record<string, any>;
  let wrote = false;
  for (const key of ["max_output_tokens", "max_completion_tokens", "max_tokens"] as const) {
    if (key in body) {
      b[key] = capped;
      wrote = true;
    }
  }
  if (!wrote) b.max_tokens = capped;
}

// OpenCode Zen /responses protocol support
// OpenCode Zen serves certain models (such as Muse Spark) via the Realtime/Responses protocol
// at `/v1/responses` rather than `/v1/chat/completions`. Gateways and models that require
// `/responses` are detected upfront and dynamically memorized to avoid unnecessary roundtrips.

// Word-boundary match for Zen Responses families. Prevents `music-*`/`amuse-*`
// false positives that a bare `includes("muse")` would force onto /responses.
const RESPONSES_MODEL_PATTERN = /(?:^|[^a-z0-9])(muse|spark)(?:[^a-z0-9]|$)/i;

const responsesRequiredGateways = new Set<string>();

/** Check if a provider/baseUrl/model requires the /responses protocol instead of /chat/completions */
export function isResponsesRequired(providerId?: string, baseUrl?: string, model?: string): boolean {
  if (!model) return false;
  const isZen = isZenProvider(providerId, baseUrl);
  // Word-boundary match on Zen families (muse/spark) to avoid over-matching
  // e.g. `music-*`, `amuse-*`. Learned memoization below covers future families.
  // If this still over-matches, symmetric reverse failover (responses 4xx/5xx -> chat) recovers.
  if (isZen && RESPONSES_MODEL_PATTERN.test(model)) {
    return true;
  }
  return responsesRequiredGateways.has(normalizeResponsesKey(baseUrl, model));
}

/** Dynamically memoize a model on a baseUrl that requires the /responses endpoint */
export function markResponsesRequired(baseUrl?: string, model?: string): void {
  if (model) {
    capMemoSet(responsesRequiredGateways);
    responsesRequiredGateways.add(normalizeResponsesKey(baseUrl, model));
  }
}

/** Clear a memoized responses-required entry (e.g. /responses 404/405 proved chat is correct). */
export function clearResponsesRequired(baseUrl?: string, model?: string): void {
  if (model) {
    responsesRequiredGateways.delete(normalizeResponsesKey(baseUrl, model));
  }
}

/** Statuses where a Zen endpoint mismatch should trigger protocol failover (either direction).
 * 500 is excluded: a transient outage must not trigger a second billed request
 * on the alternate protocol or mask the real error. Failover is for wrong-protocol
 * signals (400/404/405/422), applied symmetrically both directions.
 */
export const ZEN_PROTOCOL_FAILOVER_STATUSES = new Set([400, 404, 405, 422]);

const WRONG_PROTOCOL_PATTERN =
  /unsupported_api_for_model|not accessible via the \/(?:chat\/completions|responses)|only supported in[^\n]*responses|use(?: the)? \/(?:chat\/completions|responses)/i;

/**
 * True when an error response warrants failing over between `/chat/completions`
 * and `/responses` (Zen gateways on any 400/404/405/422, or any OpenAI/Copilot
 * gateway whose body explicitly rejects the attempted endpoint protocol).
 */
export function shouldFailoverProtocol(
  status: number,
  bodyText: string,
  providerId?: string,
  baseUrl?: string,
): boolean {
  if (!ZEN_PROTOCOL_FAILOVER_STATUSES.has(status)) return false;
  if (isZenProvider(providerId, baseUrl)) return true;
  if (!bodyText) return false;
  const { code, type, message } = parseProviderErrorBody(bodyText);
  return WRONG_PROTOCOL_PATTERN.test(`${code ?? ""} ${type ?? ""} ${message ?? ""} ${bodyText}`);
}

/** Reads an error response body via `clone()` when available so callers can still inspect `res`. */
export async function probeShouldFailoverProtocol(
  res: Response,
  providerId?: string,
  baseUrl?: string,
): Promise<boolean> {
  if (!ZEN_PROTOCOL_FAILOVER_STATUSES.has(res.status)) return false;
  if (isZenProvider(providerId, baseUrl)) return true;
  try {
    const source = typeof res.clone === "function" ? res.clone() : res;
    const text = await source.text().catch(() => "");
    return shouldFailoverProtocol(res.status, text, providerId, baseUrl);
  } catch {
    return false;
  }
}

export interface BuildResponsesRequestBodyOptions {
  model: string;
  messages: any[];
  tools?: any[];
  maxTokens?: number;
  temperature?: number;
  stream?: boolean;
  providerId?: string;
  reasoningParams?: Record<string, any>;
  /**
   * Per-model provider-specific extras. Sourced from live per-model
   * metadata via `caps.extraBody`; never derived from model ids or names.
   */
  extraBody?: Record<string, unknown>;
}

/**
 * Builds the request body for the /responses protocol:
 * - Transforms messages array into the Responses input format:
 *   - role: "tool" -> type: "function_call_output", call_id, output
 *   - role: "assistant" with tool_calls -> assistant message + type: "function_call"
 *   - other messages -> preserved as { role, content }
 * - Flattens OpenAI tools array from { type: "function", function: { name, ... } }
 *   to { type: "function", name, description, parameters } at the root.
 * - Maps maxTokens to max_output_tokens.
 */
export function buildResponsesRequestBody({
  model,
  messages,
  tools,
  maxTokens,
  temperature,
  stream = true,
  providerId,
  reasoningParams,
  extraBody,
}: BuildResponsesRequestBodyOptions): Record<string, unknown> {
  const input: any[] = [];

  // Valid function_call ids emitted by assistant turns in this payload.
  // Tool outputs that link to nothing in the payload are dropped (mirrors the
  // chat path, which filters orphan `tool` messages) instead of minting an
  // unlinked random call_id that the Responses API would reject with 400.
  const validCallIds = new Set<string>();
  for (const m of messages) {
    if (m?.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const id = tc?.id ?? tc?.call_id;
        if (typeof id === "string" && id) validCallIds.add(id);
      }
    }
  }

  for (const m of messages) {
    if (!m) continue;
    if (m.role === "tool") {
      const outId = m.tool_call_id ?? m.id;
      if (typeof outId !== "string" || !outId || !validCallIds.has(outId)) continue;
      input.push({
        type: "function_call_output",
        call_id: outId,
        output: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
      });
    } else if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      if (m.content) {
        input.push({ role: "assistant", content: m.content });
      }
      for (const tc of m.tool_calls) {
        const fnName = tc.function?.name ?? tc.name;
        const fnArgs =
          typeof tc.function?.arguments === "string"
            ? tc.function.arguments
            : typeof tc.arguments === "string"
              ? tc.arguments
              : JSON.stringify(tc.function?.arguments ?? tc.arguments ?? {});
        input.push({
          type: "function_call",
          call_id: tc.id || tc.call_id || `call_${safeRandomUUID()}`,
          name: fnName,
          arguments: fnArgs,
        });
      }
    } else {
      if (Array.isArray(m.content)) {
        type ContentBlock = { type?: unknown; text?: unknown; image_url?: unknown };
        const blocks = (m.content as unknown[]).map((b: unknown) => {
          if (b && typeof b === "object") {
            const blk = b as ContentBlock;
            if (blk.type === "text") {
              return {
                type: "input_text",
                text: typeof blk.text === "string" ? blk.text : "",
              };
            }
            if (blk.type === "image_url") {
              const url =
                blk.image_url && typeof blk.image_url === "object"
                  ? String((blk.image_url as Record<string, unknown>).url || "")
                  : "";
              return { type: "input_image", image_url: url };
            }
            return blk;
          }
          // Non-object blocks would 400 upstream if passed through raw —
          // normalize to text instead. Wire format for valid inputs unchanged
          // (pinned by providers.test.ts: string messages stay {role, content}).
          return { type: "input_text", text: String(b ?? "") };
        });
        input.push({
          type: "message",
          role: m.role,
          content: blocks,
        });
      } else {
        input.push({
          role: m.role,
          content: m.content,
        });
      }
    }
  }

  const body: Record<string, unknown> = {
    model,
    input,
    stream,
  };

  if (temperature !== undefined) {
    body.temperature = temperature;
  }

  if (maxTokens !== undefined && maxTokens > 0) {
    body.max_output_tokens = maxTokens;
  }

  if (tools && tools.length > 0) {
    body.tools = tools.map((t) => {
      if (t.function) {
        const { function: fn, ...rest } = t as Record<string, any>;
        const { name, description, parameters, ...fnExtras } = (fn ?? {}) as Record<string, any>;
        return {
          type: "function",
          name,
          description,
          parameters,
          // Preserve vendor extensions at both levels: top-level (e.g. future
          // fields) and function-level (e.g. `strict:true`).
          ...fnExtras,
          ...rest,
        };
      }
      return t;
    });
    // Parity with the chat path: configureRequestBody sets tool_choice="auto"
    // for native function-calling providers. The Responses API honors the
    // same field, so preserve automatic tool use instead of silently dropping it.
    {
      const provider = providerId ? getProvider(providerId as ProviderId) : undefined;
      if (provider?.supportsNativeFunctionCalling === true) {
        (body as Record<string, unknown>).tool_choice = "auto";
      }
    }
  }

  // Parity with the chat path: reasoning/thinking levels and per-model
  // extraBody must not be silently dropped on /responses. Merge the same way
  // configureRequestBody does (one-level deep merge for nested extras).
  if (reasoningParams && Object.keys(reasoningParams).length > 0) {
    Object.assign(body, reasoningParams);
  }
  if (extraBody && Object.keys(extraBody).length > 0) {
    for (const [key, value] of Object.entries(extraBody)) {
      if (
        value && typeof value === "object" && !Array.isArray(value) &&
        (body as Record<string, any>)[key] && typeof (body as Record<string, any>)[key] === "object" &&
        !Array.isArray((body as Record<string, any>)[key])
      ) {
        Object.assign((body as Record<string, any>)[key] as Record<string, unknown>, value as Record<string, unknown>);
      } else {
        (body as Record<string, any>)[key] = value;
      }
    }
  }

  return body;
}

const IMAGE_REJECTION_STATUS = new Set([400, 413, 415, 422]);
const IMAGE_REJECTION_RE =
  /\b(?:image(?:_url|s)?|vision|multimodal|media_type|input_image)\b|unsupported\s+(?:media|mime|content|file)\s*type|invalid\s+base64|payload\s+too\s+large|request\s+entity\s+too\s+large/i;

/** Whether an outgoing OpenAI, Anthropic, or Ollama `messages` array carries image blocks. */
export function bodyHasImageBlocks(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const msg = m as { content?: unknown; images?: unknown };
    if (Array.isArray(msg.images) && msg.images.length > 0) return true;
    if (!Array.isArray(msg.content)) continue;
    for (const blk of msg.content) {
      if (!blk || typeof blk !== "object") continue;
      const type = (blk as { type?: unknown }).type;
      if (type === "image_url" || type === "image") return true;
    }
  }
  return false;
}

/** Whether an upstream error body indicates image/vision payload rejection rather than tool or thinking rejection. */
export function isImageRejectionError(status: number | undefined, errorText: string): boolean {
  if (status !== undefined && !IMAGE_REJECTION_STATUS.has(status)) return false;
  if (status === 415 || status === 413) return true;
  return IMAGE_REJECTION_RE.test(errorText);
}
