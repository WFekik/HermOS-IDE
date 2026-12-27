import { db } from "@/lib/db";
import { decrypt, encrypt } from "@/lib/encryption";
import { PROVIDERS, getProvider, isLocalEndpointUrl, isLocalProvider } from "@/lib/ai/providers";
import { parseModelsColumn, mergeReasoningCapability, resolveModelContextWindow, shouldPersistFetchedModels, type ModelRate, type ProviderModelConfig } from "@/lib/provider-models";
import { lookupContextWindow } from "@/lib/model-context-windows";
import { lookupModelInRegistry } from "@/lib/models-dev";
import type { ProviderId } from "@/lib/types";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import { normalizeThinkingLevel, parseModelReasoningCapabilities } from "@/lib/reasoning";
import type { ModelReasoningCapabilities } from "@/lib/reasoning";
import { buildProviderHeaders, resolveModelsUrl, resolveProviderModelsUrl, resolveProviderBaseUrl } from "@/lib/ai/provider-payloads";

export const LOCAL_FETCH_TIMEOUT_MS = 3_500;
export const REMOTE_FETCH_TIMEOUT_MS = 10_000;
export const OLLAMA_SHOW_TIMEOUT_MS = 3_000;
export const LOCAL_PROBE_TIMEOUT_MS = 1_500;

interface ModelCapabilities {
  id: string;
  name: string;
  contextWindow?: number;
  maxOutput?: number;
}

/** Extracts per-model billing rates (USD per 1M tokens) from live provider metadata. */
export function extractPricing(m: any): ModelRate | null {
  if (!m || typeof m !== "object") return null;
  const p = m.pricing;
  if (!p || typeof p !== "object") return null;
  const toPerMillion = (v: unknown): number | null => {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    return Number.isFinite(n) && n >= 0 ? n * 1_000_000 : null;
  };
  const input = toPerMillion(p.prompt);
  const output = toPerMillion(p.completion);
  if (input === null || output === null) return null;
  return { in: input, out: output };
}

function parsePositiveInt(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return Math.floor(val);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function firstPositiveInt(candidates: readonly unknown[]): number | undefined {
  for (const val of candidates) {
    const n = parsePositiveInt(val);
    if (n !== undefined) return n;
  }
  return undefined;
}

export function extractCapabilities(
  m: any,
  _provider?: string,
  _modelId?: string,
): { contextWindow?: number; maxOutput?: number } {
  if (!m || typeof m !== "object") return {};

  const loadedInstanceCtx = Array.isArray(m.loaded_instances)
    ? m.loaded_instances
        .map((inst: any) => inst?.config?.context_length ?? inst?.context_length)
        .find((v: unknown) => parsePositiveInt(v) !== undefined)
    : undefined;

  // Priority: active/loaded runtime context -> explicit context window -> architectural ceiling.
  // Never include `max_tokens` here since OpenAI-compatible APIs use it for max output tokens.
  const contextWindow = firstPositiveInt([
    m.loaded_context_length,
    m.loadedContextLength,
    loadedInstanceCtx,
    m.default_generation_settings?.n_ctx,
    m.n_ctx,
    m.num_ctx,
    m.capabilities?.limits?.max_context_window_tokens,
    m.context_window,
    m.contextWindow,
    m.context_length,
    m.contextLength,
    m.max_model_len,
    m.context_window_size,
    m.max_context_length,
    m.max_seq_len,
    m.max_position_embeddings,
    m.meta?.n_ctx_train,
  ]);

  let maxOutput = firstPositiveInt([
    m.max_output,
    m.maxOutput,
    m.max_output_tokens,
    m.max_completion_tokens,
    m.capabilities?.limits?.max_output_tokens,
    m.per_request_limits?.completion_tokens,
    m.top_provider?.max_completion_tokens,
    m.max_tokens,
    m.maxTokens,
  ]);

  if (contextWindow !== undefined && maxOutput !== undefined && maxOutput >= contextWindow) {
    maxOutput = undefined;
  }
  return { contextWindow, maxOutput };
}

/** Extracts per-model reasoning capabilities from live provider metadata. */
export function extractReasoningCapabilities(m: any): ModelReasoningCapabilities | undefined {
  return parseModelReasoningCapabilities(m?.reasoning);
}

/**
 * Parses a model's context length out of an Ollama `/api/show` payload.
 * The native listing is the only place Ollama reports it: `model_info`
 * carries a `<architecture>.context_length` key (e.g. `llama.context_length`),
 * and a `num_ctx` Modelfile parameter — when set — is the effective serving
 * context and wins.
 */
export function extractOllamaContextLength(show: unknown): number | undefined {
  if (!show || typeof show !== "object") return undefined;
  const s = show as { context_length?: unknown; parameters?: unknown; model_info?: unknown };
  const params = typeof s.parameters === "string" ? s.parameters : "";
  const numCtx = params.match(/(?:^|\n)\s*num_ctx\s+(\d+)\s*$/im);
  if (numCtx) {
    const n = Number.parseInt(numCtx[1], 10);
    if (n > 0) return n;
  }
  const topLevel =
    typeof s.context_length === "number" && s.context_length > 0 ? s.context_length : undefined;
  if (topLevel) return topLevel;
  if (s.model_info && typeof s.model_info === "object") {
    for (const [k, v] of Object.entries(s.model_info as Record<string, unknown>)) {
      if (
        (k.endsWith(".context_length") || k.endsWith("_context_length") || k === "context_length") &&
        typeof v === "number" &&
        v > 0
      ) {
        return v;
      }
    }
  }
  return undefined;
}

export interface LocalContextProbeResult {
  /** Effective runtime/loaded context window (or server-configured window when unloaded). */
  contextWindow?: number;
  /** Architectural ceiling if distinct from loaded context. */
  maxContextWindow?: number;
  /** Source of the detected value. */
  source?: "ollama_ps" | "ollama_show" | "lmstudio_v0" | "llamacpp_props" | "models_endpoint";
  /** True when confirmed as currently loaded/allocated on the local server. */
  isLoaded?: boolean;
}

function getOrigin(baseUrl: string): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return null;
  }
}

function lookupWithLatestAlias<T>(map: ReadonlyMap<string, T>, id: string): T | undefined {
  const exact = map.get(id);
  if (exact !== undefined) return exact;
  const lower = id.toLowerCase();
  for (const [k, v] of map) {
    if (k.toLowerCase() === lower) return v;
  }
  const bare = lower.endsWith(":latest") ? lower.slice(0, -7) : `${lower}:latest`;
  for (const [k, v] of map) {
    if (k.toLowerCase() === bare) return v;
  }
  return undefined;
}

/**
 * Parses Ollama `GET /api/ps` payload (`{ models: [{ name, model, context_length }] }`),
 * which reports the ACTUAL loaded KV-cache context window for running models.
 */
export function extractOllamaRunningContextWindows(psPayload: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!psPayload || typeof psPayload !== "object") return out;
  const models = (psPayload as { models?: unknown }).models;
  if (!Array.isArray(models)) return out;
  for (const item of models) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { name?: unknown; model?: unknown; context_length?: unknown };
    const ctx = parsePositiveInt(rec.context_length);
    if (ctx === undefined) continue;
    for (const key of [rec.name, rec.model]) {
      if (typeof key === "string" && key.trim()) {
        out.set(key.trim(), ctx);
      }
    }
  }
  return out;
}

/**
 * Probes Ollama's `GET /api/ps` endpoint to read live loaded `context_length` values.
 * Returns `{ map, reachable }` so callers know whether the server answered as Ollama.
 */
export async function resolveOllamaRunningContextWindows(
  baseUrl: string,
): Promise<Map<string, number>> {
  const origin = getOrigin(baseUrl);
  if (!origin) return new Map();
  try {
    const resp = await fetchWithSsrf(`${origin}/api/ps`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(LOCAL_PROBE_TIMEOUT_MS),
    });
    if (!resp.ok) return new Map();
    return extractOllamaRunningContextWindows(await resp.json().catch(() => null));
  } catch {
    return new Map();
  }
}

export interface LmStudioModelContext {
  contextWindow?: number;
  loadedContextWindow?: number;
  maxContextWindow?: number;
  isLoaded: boolean;
}

/**
 * Parses LM Studio `/api/v0/models` (`data[].loaded_context_length`, `max_context_length`, `state`)
 * or `/api/v1/models` (`models[].loaded_instances[0].config.context_length`).
 */
export function extractLmStudioContextWindows(payload: unknown): Map<string, LmStudioModelContext> {
  const out = new Map<string, LmStudioModelContext>();
  if (!payload || typeof payload !== "object") return out;
  const rec = payload as { data?: unknown; models?: unknown };
  const list = Array.isArray(rec.data) ? rec.data : Array.isArray(rec.models) ? rec.models : [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const id = typeof m.id === "string" ? m.id.trim() : typeof m.key === "string" ? m.key.trim() : "";
    if (!id) continue;

    const loadedInstanceCtx = Array.isArray(m.loaded_instances)
      ? m.loaded_instances
          .map((inst) =>
            inst && typeof inst === "object"
              ? parsePositiveInt((inst as { config?: { context_length?: unknown }; context_length?: unknown }).config?.context_length ?? (inst as { context_length?: unknown }).context_length)
              : undefined,
          )
          .find((v): v is number => v !== undefined)
      : undefined;

    const loadedContextWindow =
      parsePositiveInt(m.loaded_context_length ?? m.loadedContextLength) ?? loadedInstanceCtx;
    const maxContextWindow = parsePositiveInt(
      m.max_context_length ?? m.maxContextLength ?? m.context_length ?? m.contextLength,
    );
    const isLoaded =
      m.state === "loaded" ||
      (Array.isArray(m.loaded_instances) && m.loaded_instances.length > 0) ||
      loadedContextWindow !== undefined;
    const contextWindow = isLoaded && loadedContextWindow !== undefined
      ? loadedContextWindow
      : (loadedContextWindow ?? maxContextWindow);

    if (contextWindow !== undefined || maxContextWindow !== undefined) {
      out.set(id, {
        contextWindow,
        loadedContextWindow,
        maxContextWindow,
        isLoaded,
      });
    }
  }
  return out;
}

/** Probes LM Studio `/api/v0/models` (falling back to `/api/v1/models` on 404). */
export async function resolveLmStudioContextWindows(
  baseUrl: string,
): Promise<Map<string, LmStudioModelContext>> {
  const origin = getOrigin(baseUrl);
  if (!origin) return new Map();
  for (const suffix of ["/api/v0/models", "/api/v1/models"]) {
    try {
      const resp = await fetchWithSsrf(`${origin}${suffix}`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(LOCAL_PROBE_TIMEOUT_MS),
      });
      if (resp.status === 404) continue;
      if (!resp.ok) return new Map();
      const parsed = extractLmStudioContextWindows(await resp.json().catch(() => null));
      if (parsed.size > 0) return parsed;
      return new Map();
    } catch {
      return new Map();
    }
  }
  return new Map();
}

/** Parses llama.cpp `GET /props` (`default_generation_settings.n_ctx` / `n_ctx`). */
export function extractLlamaCppContextWindow(
  propsPayload: unknown,
): { contextWindow?: number; modelAlias?: string } {
  if (!propsPayload || typeof propsPayload !== "object") return {};
  const p = propsPayload as {
    default_generation_settings?: { n_ctx?: unknown };
    n_ctx?: unknown;
    model_alias?: unknown;
  };
  const contextWindow = firstPositiveInt([
    p.default_generation_settings?.n_ctx,
    p.n_ctx,
  ]);
  const modelAlias = typeof p.model_alias === "string" && p.model_alias.trim()
    ? p.model_alias.trim()
    : undefined;
  return { contextWindow, modelAlias };
}

/** Probes llama.cpp `GET /props` for the server's active `n_ctx`. */
export async function resolveLlamaCppContextWindow(
  baseUrl: string,
): Promise<{ contextWindow?: number; modelAlias?: string } | undefined> {
  const origin = getOrigin(baseUrl);
  if (!origin) return undefined;
  try {
    const resp = await fetchWithSsrf(`${origin}/props`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(LOCAL_PROBE_TIMEOUT_MS),
    });
    if (!resp.ok) return undefined;
    const extracted = extractLlamaCppContextWindow(await resp.json().catch(() => null));
    return extracted.contextWindow ? extracted : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves live runtime/server context windows for local inference servers:
 * - Ollama: `/api/ps` (active loaded `context_length`) -> `/api/show` (`num_ctx` / `model_info`)
 * - LM Studio: `/api/v0/models` & `/api/v1/models` (`loaded_context_length` -> `max_context_length`)
 * - llama.cpp / vLLM / custom local servers: `/props` (`n_ctx`), `/api/v0/models`, `/api/ps`, and optional `/models`
 */
export async function resolveLocalContextWindows(opts: {
  provider?: string;
  baseUrl: string;
  modelIds: readonly string[];
  probeModelsEndpoint?: boolean;
}): Promise<Map<string, LocalContextProbeResult>> {
  const out = new Map<string, LocalContextProbeResult>();
  const { provider, baseUrl, modelIds } = opts;
  if (!baseUrl || modelIds.length === 0) return out;

  if (provider === "ollama") {
    const psMap = await resolveOllamaRunningContextWindows(baseUrl);
    const missing: string[] = [];
    for (const id of modelIds) {
      const live = lookupWithLatestAlias(psMap, id);
      if (live !== undefined) {
        out.set(id, { contextWindow: live, source: "ollama_ps", isLoaded: true });
      } else {
        missing.push(id);
      }
    }
    if (missing.length > 0) {
      const showMap = await resolveOllamaContextWindows(baseUrl, missing);
      for (const id of missing) {
        const win = lookupWithLatestAlias(showMap, id);
        if (win !== undefined) {
          out.set(id, { contextWindow: win, maxContextWindow: win, source: "ollama_show", isLoaded: false });
        }
      }
    }
    return out;
  }

  if (provider === "lmstudio") {
    const lmsMap = await resolveLmStudioContextWindows(baseUrl);
    for (const id of modelIds) {
      const hit = lookupWithLatestAlias(lmsMap, id);
      if (hit?.contextWindow) {
        out.set(id, {
          contextWindow: hit.contextWindow,
          maxContextWindow: hit.maxContextWindow,
          source: "lmstudio_v0",
          isLoaded: hit.isLoaded,
        });
      }
    }
    return out;
  }

  // Generic/custom local OpenAI-compatible servers (llama.cpp, vLLM, SGLang, or custom Ollama/LM Studio URLs).
  const fetchModelsCaps = async (): Promise<Map<string, number>> => {
    const map = new Map<string, number>();
    if (!opts.probeModelsEndpoint) return map;
    const modelsUrl = resolveModelsUrl(baseUrl);
    if (!modelsUrl) return map;
    try {
      const resp = await fetchWithSsrf(modelsUrl, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(LOCAL_PROBE_TIMEOUT_MS),
      });
      if (!resp.ok) return map;
      const json = (await resp.json().catch(() => null)) as {
        data?: Array<Record<string, unknown>>;
        models?: Array<Record<string, unknown>>;
      } | null;
      const list = json?.data ?? json?.models ?? [];
      for (const item of list) {
        const id = typeof item?.id === "string" ? item.id : undefined;
        if (!id) continue;
        const caps = extractCapabilities(item, provider, id);
        if (caps.contextWindow) map.set(id, caps.contextWindow);
      }
    } catch { /* fail soft */ }
    return map;
  };

  const [propsInfo, lmsMap, psMap, modelsCaps] = await Promise.all([
    resolveLlamaCppContextWindow(baseUrl),
    resolveLmStudioContextWindows(baseUrl),
    resolveOllamaRunningContextWindows(baseUrl),
    fetchModelsCaps(),
  ]);

  const missingForOllamaShow: string[] = [];
  for (const id of modelIds) {
    const psHit = lookupWithLatestAlias(psMap, id);
    if (psHit !== undefined) {
      out.set(id, { contextWindow: psHit, source: "ollama_ps", isLoaded: true });
      continue;
    }
    const lmsHit = lookupWithLatestAlias(lmsMap, id);
    if (lmsHit?.contextWindow !== undefined) {
      out.set(id, {
        contextWindow: lmsHit.contextWindow,
        maxContextWindow: lmsHit.maxContextWindow,
        source: "lmstudio_v0",
        isLoaded: lmsHit.isLoaded,
      });
      continue;
    }
    if (propsInfo?.contextWindow !== undefined && (modelIds.length === 1 || !propsInfo.modelAlias || propsInfo.modelAlias === id)) {
      out.set(id, {
        contextWindow: propsInfo.contextWindow,
        source: "llamacpp_props",
        isLoaded: true,
      });
      continue;
    }
    const modelCap = lookupWithLatestAlias(modelsCaps, id);
    if (modelCap !== undefined) {
      out.set(id, {
        contextWindow: modelCap,
        source: "models_endpoint",
        isLoaded: true,
      });
      continue;
    }
    missingForOllamaShow.push(id);
  }

  // If Ollama /api/ps had no running match and nothing else hit, try /api/show only when
  // the URL looks like Ollama or /api/ps wasn't 404 — wait: avoid extra probes when
  // props/lms already responded. If nothing responded yet, probe /api/show for single-model lookups.
  if (missingForOllamaShow.length > 0 && out.size === 0 && !propsInfo && lmsMap.size === 0 && missingForOllamaShow.length <= 4) {
    const showMap = await resolveOllamaContextWindows(baseUrl, missingForOllamaShow);
    for (const id of missingForOllamaShow) {
      const win = lookupWithLatestAlias(showMap, id);
      if (win !== undefined) {
        out.set(id, { contextWindow: win, maxContextWindow: win, source: "ollama_show", isLoaded: false });
      }
    }
  }

  return out;
}

/** Single-model runtime context probe for executor/chat-loop resolution. */
export async function probeLocalModelContextWindow(opts: {
  provider?: string;
  baseUrl: string;
  modelId: string;
}): Promise<LocalContextProbeResult | undefined> {
  if (!opts.baseUrl || !opts.modelId) return undefined;
  const map = await resolveLocalContextWindows({
    provider: opts.provider,
    baseUrl: opts.baseUrl,
    modelIds: [opts.modelId],
    probeModelsEndpoint: true,
  });
  return map.get(opts.modelId);
}

/**
 * Resolves context lengths for Ollama models via the native `/api/show`
 * endpoint — `/v1/models` never reports them, and without a known window the
 * executors cannot truncate or auto-compact. Per-model failures resolve to
 * "unknown" (the caller falls back to registry/suffix/user overrides).
 */
export async function resolveOllamaContextWindows(
  baseUrl: string,
  ids: readonly string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!baseUrl || ids.length === 0) return out;
  let origin: string;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return out;
  }
  // Probe in small batches: a local Ollama can list hundreds of models, and an
  // unbounded fan-out would open a socket per model at once.
  const BATCH = 8;
  for (let i = 0; i < ids.length; i += BATCH) {
    let batchErrors = 0;
    const batch = ids.slice(i, i + BATCH);
    await Promise.all(
      batch.map(async (id) => {
        try {
          // SSRF: same user-editable baseUrl as the /models fetch — fetchWithSsrf
          // validates it (loopback + port 11434 are policy-allowed for Ollama).
          const resp = await fetchWithSsrf(`${origin}/api/show`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ model: id }),
            signal: AbortSignal.timeout(OLLAMA_SHOW_TIMEOUT_MS),
          });
          if (!resp.ok) return;
          const win = extractOllamaContextLength(await resp.json());
          if (win) out.set(id, win);
        } catch {
          batchErrors++;
        }
      }),
    );
    // If every probe in the first batch failed at the network/timeout layer,
    // stop early instead of waiting through remaining batches.
    if (i === 0 && out.size === 0 && batchErrors === batch.length) {
      break;
    }
  }
  return out;
}

export interface LocalProbeResult {
  reachable: boolean;
  latencyMs: number;
  modelsCount?: number;
  error?: string;
}

/**
 * Quick localhost reachability check for Ollama, LM Studio, or local custom
 * OpenAI-compatible servers. Checks `/models` (and Ollama `/api/tags` on 404)
 * with a short timeout so offline/stopped servers fail fast without hanging.
 */
export async function probeLocalEndpoint(
  baseUrl: string,
  opts?: { timeoutMs?: number },
): Promise<LocalProbeResult> {
  if (!isLocalEndpointUrl(baseUrl)) {
    return { reachable: false, latencyMs: 0, error: "Not a local endpoint." };
  }
  const timeoutMs = opts?.timeoutMs ?? LOCAL_PROBE_TIMEOUT_MS;
  const modelsUrl = resolveModelsUrl(baseUrl);
  const start = Date.now();
  try {
    const resp = await fetchWithSsrf(modelsUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - start;
    if (resp.ok) {
      const json = (await resp.json().catch(() => null)) as {
        data?: unknown[];
        models?: unknown[];
      } | null;
      const list = json?.data ?? json?.models;
      return {
        reachable: true,
        latencyMs,
        modelsCount: Array.isArray(list) ? list.length : undefined,
      };
    }
    if (resp.status === 404) {
      const origin = new URL(baseUrl).origin;
      const tagsResp = await fetchWithSsrf(`${origin}/api/tags`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (tagsResp.ok) {
        const json = (await tagsResp.json().catch(() => null)) as { models?: unknown[] } | null;
        return {
          reachable: true,
          latencyMs: Date.now() - start,
          modelsCount: Array.isArray(json?.models) ? json.models.length : undefined,
        };
      }
    }
    return {
      reachable: false,
      latencyMs,
      error: `HTTP ${resp.status}`,
    };
  } catch (err) {
    return {
      reachable: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : "Local endpoint unreachable",
    };
  }
}

function hasTextOnlyOutputs(item: { architecture?: unknown; modalities?: unknown }): boolean {
  const architecture =
    item.architecture && typeof item.architecture === "object"
      ? (item.architecture as { output_modalities?: unknown })
      : undefined;
  const modalities =
    item.modalities && typeof item.modalities === "object"
      ? (item.modalities as { output?: unknown })
      : undefined;
  for (const candidate of [architecture?.output_modalities, modalities?.output]) {
    if (candidate === undefined || candidate === null) continue;
    if (!Array.isArray(candidate) || candidate.length === 0) return false;
    const outputs = candidate.map((value) => (typeof value === "string" ? value.trim().toLowerCase() : ""));
    if (outputs.some((value) => value !== "text")) return false;
  }
  return true;
}

/**
 * Dynamic filter to exclude dead, deprecated, inactive, or non-chat models (embeddings, audio, guardrails)
 * returned by provider /models APIs WITHOUT hardcoding specific model names.
 */
export function isDynamicActiveChatModel(item: any): boolean {
  if (!item || typeof item !== "object" || typeof item.id !== "string") return false;

  const id = item.id.trim();
  if (!id) return false;
  if (!hasTextOnlyOutputs(item)) return false;

  if (item.active === false || item.enabled === false || item.ready === false || item.archived === true) {
    return false;
  }
  if (
    item.policy &&
    typeof item.policy === "object" &&
    String((item.policy as { state?: unknown }).state || "").toLowerCase() === "disabled"
  ) {
    return false;
  }
  if (typeof item.status === "string") {
    const status = item.status.toLowerCase();
    if (status === "deprecated" || status === "inactive" || status === "deleted" || status === "offline" || status === "disabled") {
      return false;
    }
  }

  const capType =
    item.capabilities && typeof item.capabilities === "object"
      ? String((item.capabilities as { type?: unknown }).type || "")
      : "";
  const capTypeLower = capType.trim().toLowerCase();
  const metaType = String(item.type || item.kind || item.object || item.task || capType || "").toLowerCase();
  if (
    metaType.includes("embed") ||
    metaType.includes("rerank") ||
    metaType.includes("guard") ||
    metaType.includes("image") ||
    metaType.includes("decision") ||
    (capTypeLower !== "" && capTypeLower !== "chat")
  ) {
    return false;
  }

  if (Array.isArray(item.supported_endpoints) && item.supported_endpoints.length > 0) {
    const hasInferenceEndpoint = item.supported_endpoints.some(
      (ep: unknown) =>
        typeof ep === "string" &&
        /^(?:\/v\d+)?\/(?:chat\/completions|responses|messages)$/i.test(ep.trim()),
    );
    if (!hasInferenceEndpoint) return false;
  }

  const idLower = id.toLowerCase();
  if (
    idLower.includes("embed") ||
    idLower.includes("bge-") ||
    idLower.includes("e5-") ||
    idLower.includes("whisper") ||
    idLower.includes("tts-") ||
    idLower.includes("dall-e") ||
    idLower.includes("rerank") ||
    idLower.includes("guardrail") ||
    idLower.includes("clip-") ||
    idLower.includes("sdxl") ||
    idLower.includes("stable-diffusion")
  ) {
    return false;
  }

  return true;
}

/** Fetches and persists the available model list for a provider to the database. */
export async function refreshProviderModels(
  userId: string,
  provider: ProviderId,
): Promise<ProviderModelConfig[] | null> {
  // getProvider() synthesizes named custom providers (`custom:<name>`);
  // the static dict alone would drop every saved custom endpoint here.
  const info = getProvider(provider) ?? PROVIDERS[provider];
  if (!info) return null;

  const row = await db.providerKey.findUnique({
    where: { userId_provider: { userId, provider } },
  });
  // Local model servers need no key: they are reachable straight from the
  // registry endpoint, with or without a saved row.
  const keyless = info.requiresKey === false;
  if ((!row || !row.isActive) && !keyless) return null;

  let apiKey = "";
  if (row?.isActive && !keyless) {
    if (row.encryptedKey) {
      try {
        apiKey = decrypt(row.encryptedKey);
      } catch {
        if (!isLocalEndpointUrl(row.baseUrl)) return null;
      }
    } else if (!isLocalEndpointUrl(row.baseUrl)) {
      return null;
    }
  }

  const baseUrl = resolveProviderBaseUrl(provider, row?.baseUrl);
  if (!baseUrl) return null;
  const isLocal = isLocalProvider(provider, baseUrl);

  try {
    const isAnthropic = provider === "anthropic";
    const url = isAnthropic
      ? baseUrl.replace(/\/$/, "") + "/models"
      : resolveProviderModelsUrl(provider, baseUrl);
    if (!url) return null;
    // SSRF: the provider base URL is user-editable and this auto-refresh runs
    // from the server. fetchWithSsrf validates every redirect hop (manual
    // redirects, 3-hop cap, cross-origin credential strip); violations throw
    // and are caught below as null (fail-closed).
    const headers: Record<string, string> = isAnthropic
      ? {
          Accept: "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        }
      : buildProviderHeaders({
          providerId: provider,
          baseUrl,
          apiKey,
          acceptStream: false,
          includeContentType: false,
        });

    const timeoutMs = isLocal ? LOCAL_FETCH_TIMEOUT_MS : REMOTE_FETCH_TIMEOUT_MS;
    const resp = await fetchWithSsrf(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!resp.ok) return null;

    const json = (await resp.json()) as { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> };
    const rawList = json.data || json.models || [];
    const list = rawList.filter(isDynamicActiveChatModel);

    const ids = list.map((m) => m?.id).filter((id): id is string => typeof id === "string");
    const deduped = [...new Set(ids)];

    const existing = parseModelsColumn(row?.models);
    // Same never-wipe rule as the models API route: an empty listing means
    // "endpoint silent", not "user has no models". Persisting [] would
    // destroy hand-curated config on every transient empty response —
    // return the stored config untouched instead.
    if (!shouldPersistFetchedModels(deduped.length, existing.length)) {
      return existing;
    }
    const existingById = new Map(existing.map((m) => [m.id, m]));
    // Probe live runtime context windows for local inference servers
    // (Ollama /api/ps + /api/show, LM Studio /api/v0/models, llama.cpp /props).
    const localWins = isLocal
      ? await resolveLocalContextWindows({ provider, baseUrl, modelIds: deduped })
      : undefined;

    const merged: ProviderModelConfig[] = await Promise.all(
      deduped.map(async (id) => {
        const item = list.find((m) => m?.id === id);
        const caps = extractCapabilities(item, provider, id);
        const localProbe = localWins?.get(id);
        const detectedServerCtx =
          localProbe?.isLoaded && localProbe.contextWindow !== undefined
            ? localProbe.contextWindow
            : (caps.contextWindow ?? localProbe?.contextWindow);
        const prev = existingById.get(id);
        // Persist only core capacity facts (contextWindow/maxOutput) from registry; reasoning facts are scoped separately.
        const reg = await lookupModelInRegistry(id, provider, { core: true, nonBlocking: isLocal });
        const { contextWindow, serverContextWindow, contextWindowSource } = resolveModelContextWindow(
          prev,
          detectedServerCtx,
          [reg.contextWindow, lookupContextWindow(id)],
        );
        return {
          id,
          enabled: prev ? prev.enabled : true,
          thinkingLevel: normalizeThinkingLevel(prev?.thinkingLevel),
          contextWindow,
          ...(serverContextWindow !== undefined ? { serverContextWindow } : {}),
          contextWindowSource,
          maxOutput: caps.maxOutput ?? reg.maxOutput,
          pricing: extractPricing(item) ?? prev?.pricing,
          reasoning: mergeReasoningCapability(
            extractReasoningCapabilities(item),
            prev?.reasoning,
            reg,
          ),
        };
      }),
    );

    if (row) {
      await db.providerKey.update({
        where: { id: row.id },
        data: { models: JSON.stringify(merged) },
      });
    } else {
      // Keyless provider fetched before it was connected: store the list on
      // a credential-less row so the models can be picked. Best-effort — a
      // concurrent connect may have created the row first, and that race must
      // not discard a successfully fetched list.
      try {
        await db.providerKey.create({
          data: {
            userId,
            provider,
            encryptedKey: encrypt(""),
            keyHint: "",
            baseUrl: baseUrl || null,
            models: JSON.stringify(merged),
            isActive: true,
          },
        });
      } catch {
        /* row created concurrently */
      }
    }

    return merged;
  } catch {
    return null;
  }
}

const KEYLESS_PROBE_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_PROBE_ATTEMPT_ENTRIES = 500;
const keylessProbeAttempts = new Map<string, number>();

function pruneProbeAttempts(now: number): void {
  for (const [k, ts] of keylessProbeAttempts.entries()) {
    if (now - ts >= KEYLESS_PROBE_COOLDOWN_MS) keylessProbeAttempts.delete(k);
  }
  while (keylessProbeAttempts.size >= MAX_PROBE_ATTEMPT_ENTRIES) {
    const oldest = keylessProbeAttempts.keys().next();
    if (oldest.done) break;
    keylessProbeAttempts.delete(oldest.value);
  }
}

/**
 * Discovers live models for keyless providers (e.g. Ollama, LM Studio) that
 * have no saved models yet. Respects a per-user/provider cooldown so offline
 * machines never repeatedly stall on loopback probes.
 */
export async function ensureKeylessProviderModels(userId: string): Promise<void> {
  const keylessIds = (Object.values(PROVIDERS) as Array<{ id: ProviderId; requiresKey: boolean }>)
    .filter((p) => !p.requiresKey)
    .map((p) => p.id);
  if (keylessIds.length === 0) return;

  const existingRows = await db.providerKey.findMany({
    where: { userId, provider: { in: keylessIds } },
    select: { provider: true, models: true },
  });
  const hasModels = new Set(
    existingRows
      .filter((r) => parseModelsColumn(r.models).length > 0)
      .map((r) => r.provider),
  );

  const now = Date.now();
  pruneProbeAttempts(now);
  const pending = keylessIds.filter((id) => {
    if (hasModels.has(id)) return false;
    const key = `${userId}:${id}`;
    const last = keylessProbeAttempts.get(key) ?? 0;
    if (now - last < KEYLESS_PROBE_COOLDOWN_MS) return false;
    keylessProbeAttempts.set(key, now);
    return true;
  });

  if (pending.length === 0) return;
  await Promise.allSettled(pending.map((id) => refreshProviderModels(userId, id)));
}

export function resetKeylessProbeCooldownForTests(): void {
  keylessProbeAttempts.clear();
}
