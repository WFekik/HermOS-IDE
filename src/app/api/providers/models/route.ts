import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit, getClientIp } from "@/lib/rate-limit";
import {
  withErrorHandler,
  parseJson,
  ok,
  apiError,
  audit,
} from "@/app/api/_lib/helpers";
import { encrypt } from "@/lib/encryption";
import { PROVIDERS, getProvider, isKeylessProvider, isLocalProvider } from "@/lib/ai/providers";
import { ProviderAuthError, resolveProviderAuth, type ResolvedProviderAuth } from "@/lib/ai/provider-auth";
import { db } from "@/lib/db";
import { z } from "zod";
import { providerIdSchema, thinkingLevelSchema } from "@/lib/validation";
import { parseModelsColumn, mergeReasoningCapability, resolveModelContextWindow, shouldPersistFetchedModels, type ModelRate, type ProviderModelConfig } from "@/lib/provider-models";
import { extractCapabilities, extractPricing, extractReasoningCapabilities, resolveLocalContextWindows } from "@/lib/provider-fetch";
import { normalizeThinkingLevel } from "@/lib/reasoning";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import type { ModelReasoningCapabilities } from "@/lib/reasoning";
import { lookupContextWindow } from "@/lib/model-context-windows";
import { lookupModelInRegistry } from "@/lib/models-dev";
import type { ProviderId } from "@/lib/types";
import {
  buildProviderHeaders,
  resolveProviderModelsUrl,
  describeProviderError,
  markResponsesRequired,
} from "@/lib/ai/provider-payloads";

export const dynamic = "force-dynamic";

const MODELS_RATE = { capacity: 10, refillPerSec: 10 / 60 };

/**
 * Parse the `models` JSON column on ProviderKey into a normalized
 * ProviderModelConfig[]. Handles three legacy shapes gracefully:
 *   - null/undefined → []
 *   - string[]      → all enabled, "auto" thinking
 *   - object[]      → as-is (with defaults filled)
 */

const fetchSchema = z.object({
  provider: providerIdSchema,
});

const putSchema = z.object({
  provider: providerIdSchema,
  models: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(200),
        enabled: z.boolean().optional(),
        thinkingLevel: thinkingLevelSchema.optional(),
        contextWindow: z.number().int().positive().optional(),
        serverContextWindow: z.number().int().positive().optional(),
        pricing: z
          .object({ in: z.number().nonnegative(), out: z.number().nonnegative() })
          .optional(),
      }),
    )
    .max(500),
});

interface FetchedModel {
  id: string;
  name: string;
  contextWindow?: number;
  serverContextWindow?: number;
  maxOutput?: number;
  pricing?: ModelRate;
  reasoning?: ModelReasoningCapabilities;
}

/**
 * Dynamic filter to exclude dead, deprecated, inactive, or non-chat models (embeddings, audio, guardrails)
 * returned by provider /models APIs WITHOUT hardcoding specific model names.
 */
function isDynamicActiveChatModel(item: any): boolean {
  if (!item || typeof item !== "object" || typeof item.id !== "string") return false;

  const id = item.id.trim();
  if (!id) return false;

  // 1. Explicit status / flag checks sent by provider metadata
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

  // 2. Non-chat model type checks in metadata (type, kind, object, task, capabilities.type)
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

  // 2b. Explicit endpoint declarations (e.g. GitHub Copilot `supported_endpoints`):
  // drop decisions/systemone-only entries that expose no chat/responses/messages endpoint.
  if (Array.isArray(item.supported_endpoints) && item.supported_endpoints.length > 0) {
    const hasInferenceEndpoint = item.supported_endpoints.some(
      (ep: unknown) =>
        typeof ep === "string" &&
        /^(?:\/v\d+)?\/(?:chat\/completions|responses|messages)$/i.test(ep.trim()),
    );
    if (!hasInferenceEndpoint) return false;
  }

  const idLower = id.toLowerCase();

  // 3. Dynamic generic category checks on model ID for non-chat utility endpoints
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

async function fetchProviderModels(
  provider: ProviderId,
  apiKey: string,
  baseUrl: string,
  refreshAuth?: ResolvedProviderAuth["refreshAuth"],
): Promise<{ ok: true; models: FetchedModel[] } | { ok: false; error: string }> {
  try {
    // Puter exposes a public catalog endpoint (no auth required).
    // FIXED PRESET URL — not user-editable, SSRF policy not applicable.
    if (provider === "puter") {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const resp = await fetch("https://api.puter.com/puterai/chat/models/details", {
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        // 404 = no listing endpoint: truthfully empty. Any other non-OK
        // (401/429/5xx) is transient — report failure so the caller never
        // persists [] over the user's stored (possibly hand-curated) config.
        if (!resp.ok) {
          return resp.status === 404
            ? { ok: true, models: [] }
            : { ok: false, error: `Provider returned HTTP ${resp.status}.` };
        }
        const json = (await resp.json()) as { models?: Array<any> };
        const rawList = json.models ?? [];
        const models: FetchedModel[] = rawList
          .filter((m: any) => {
            if (!m || typeof m.id !== "string") return false;
            // Skip image/audio/video/embed modality-only models
            const output: string[] = m.modalities?.output ?? [];
            if (!output.includes("text")) return false;
            return true;
          })
          .map((m: any) => ({
            id: m.id as string,
            name: (m.name ?? m.id) as string,
            contextWindow: typeof m.context === "number" ? m.context : undefined,
            maxOutput: typeof m.max_tokens === "number" ? m.max_tokens : undefined,
          }));
        return { ok: true, models };
      } finally {
        clearTimeout(timer);
      }
    }

    if (provider === "anthropic") {
      const url = baseUrl.replace(/\/$/, "") + "/models";
      // SSRF: user-editable baseUrl — fetchWithSsrf validates every redirect hop.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const resp = await fetchWithSsrf(url, {
          headers: {
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
            Accept: "application/json",
          },
          signal: controller.signal,
        });
        if (!resp.ok) {
          return resp.status === 404
            ? { ok: true, models: [] }
            : { ok: false, error: `Provider returned HTTP ${resp.status}.` };
        }
        const json = (await resp.json()) as { data?: Array<any> };
        const rawList = json.data || [];
        const activeList = rawList.filter(isDynamicActiveChatModel);
        const ids = activeList
          .map((m) => m?.id)
          .filter((id): id is string => typeof id === "string");
        const models = await Promise.all(
          dedupeByIds(ids).map(async (id) => {
            const item = activeList.find((m) => m?.id === id);
            const caps = extractCapabilities(item, provider, id);
            const reg = caps.contextWindow !== undefined ? {} : await lookupModelInRegistry(id, provider, { core: true });
            return { id, name: id, contextWindow: caps.contextWindow ?? reg.contextWindow ?? lookupContextWindow(id), maxOutput: caps.maxOutput ?? reg.maxOutput, pricing: extractPricing(item) ?? undefined, reasoning: extractReasoningCapabilities(item) };
          }),
        );
        return { ok: true, models };
      } finally {
        clearTimeout(timer);
      }
    }
    // OpenAI-compatible (openrouter, openai, groq, mistral, together, custom, puter, nvidia, zen, github-copilot)
    let activeKey = apiKey;
    let activeBaseUrl = baseUrl;
    const url = resolveProviderModelsUrl(provider, activeBaseUrl);
    if (!url) return { ok: true, models: [] };
    // SSRF: user-editable baseUrl — fetchWithSsrf validates every redirect hop.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      let resp = await fetchWithSsrf(url, {
        headers: buildProviderHeaders({
          providerId: provider,
          baseUrl: activeBaseUrl,
          apiKey: activeKey,
          acceptStream: false,
          includeContentType: false,
        }),
        signal: controller.signal,
      });
      if (resp.status === 401 && refreshAuth) {
        const refreshed = await refreshAuth().catch(() => null);
        if (refreshed) {
          activeKey = refreshed.apiKey;
          activeBaseUrl = refreshed.baseUrl;
          const retryUrl = resolveProviderModelsUrl(provider, activeBaseUrl);
          if (retryUrl) {
            resp = await fetchWithSsrf(retryUrl, {
              headers: buildProviderHeaders({
                providerId: provider,
                baseUrl: activeBaseUrl,
                apiKey: activeKey,
                acceptStream: false,
                includeContentType: false,
              }),
              signal: controller.signal,
            });
          }
        }
      }
      if (!resp.ok) {
        // 404 = the endpoint genuinely has no /models listing: empty is
        // truthful. Any other non-OK is transient — fail instead of
        // returning [] that the caller would persist over stored config.
        if (resp.status === 404) return { ok: true, models: [] };
        const detail = describeProviderError(resp.status, await resp.text().catch(() => ""), provider);
        return {
          ok: false,
          error: detail.message || `Provider returned HTTP ${resp.status}.`,
        };
      }
      const json = (await resp.json()) as {
        data?: Array<any>;
        models?: Array<any>;
      };
      const list = json.data || json.models || [];
      const activeList = list.filter(isDynamicActiveChatModel);
      const ids = activeList
        .map((m) => m?.id)
        .filter((id): id is string => typeof id === "string");
      const deduped = dedupeByIds(ids);
      const isLocal = isLocalProvider(provider, activeBaseUrl);
      // Probe live runtime context windows for local servers (Ollama /api/ps + /api/show,
      // LM Studio /api/v0/models, llama.cpp /props, vLLM/custom /v1/models).
      const localWins = isLocal
        ? await resolveLocalContextWindows({ provider, baseUrl: activeBaseUrl, modelIds: deduped })
        : undefined;
      const models = await Promise.all(
        deduped.map(async (id) => {
          const item = activeList.find((m) => m?.id === id);
          if (Array.isArray(item?.supported_endpoints) && item.supported_endpoints.length > 0) {
            const endpoints = item.supported_endpoints
              .filter((ep: unknown): ep is string => typeof ep === "string")
              .map((ep: string) => ep.trim().toLowerCase());
            const supportsResponses = endpoints.some((ep: string) => /^(?:\/v\d+)?\/responses$/.test(ep));
            const supportsChat = endpoints.some((ep: string) => /^(?:\/v\d+)?\/chat\/completions$/.test(ep));
            if (supportsResponses && !supportsChat) {
              markResponsesRequired(activeBaseUrl, id);
            }
          }
          const rawCaps = extractCapabilities(item, provider, id);
          const nestedLimits =
            item?.capabilities && typeof item.capabilities === "object"
              ? (item.capabilities as { limits?: Record<string, unknown> }).limits
              : undefined;
          const nestedCtx =
            typeof nestedLimits?.max_context_window_tokens === "number" && nestedLimits.max_context_window_tokens > 0
              ? nestedLimits.max_context_window_tokens
              : undefined;
          const nestedOut =
            typeof nestedLimits?.max_output_tokens === "number" && nestedLimits.max_output_tokens > 0
              ? nestedLimits.max_output_tokens
              : undefined;
          const localProbe = localWins?.get(id);
          // Live loaded runtime context (e.g. Ollama /api/ps, LM Studio loaded_context_length,
          // llama.cpp /props) takes precedence over static /models architectural ceilings.
          const serverCtx =
            localProbe?.isLoaded && localProbe.contextWindow !== undefined
              ? localProbe.contextWindow
              : (rawCaps.contextWindow ?? nestedCtx ?? localProbe?.contextWindow);
          const maxOut = rawCaps.maxOutput ?? nestedOut;
          const reg = serverCtx !== undefined && maxOut !== undefined
            ? {}
            : await lookupModelInRegistry(id, provider, { core: true, nonBlocking: isLocal });
          const cw = serverCtx ?? reg.contextWindow ?? lookupContextWindow(id);
          return {
            id,
            name: id,
            contextWindow: cw,
            serverContextWindow: serverCtx,
            maxOutput: maxOut ?? reg.maxOutput,
            pricing: extractPricing(item) ?? undefined,
            reasoning: extractReasoningCapabilities(item),
          };
        }),
      );
      return { ok: true, models };
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Failed to fetch models.",
    };
  }
}

function dedupeByIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * POST /api/providers/models
 * Body: { provider }
 *
 * Loads the user's saved key for `provider`, decrypts it, and calls the
 * provider's REAL /models endpoint. Returns `{ models: [{ id, name }] }`.
 * On any error returns 200 with `{ ok: false, error }` so the UI can show
 * the error gracefully without an HTTP failure.
 */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `providers-models:${user.id}`, MODELS_RATE);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);
  const parsed = fetchSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid models payload.", 400, { details: parsed.error.flatten() });
  }
  const provider = parsed.data.provider as ProviderId;

  // getProvider() synthesizes named custom providers (`custom:<name>`);
  // the static dict only holds the bare `custom` template, so a direct
  // lookup would wrongly reject every saved custom endpoint here.
  const info = getProvider(provider) ?? PROVIDERS[provider];
  if (!info) return ok({ ok: false, error: "Unknown provider." });

  const keyless = info.requiresKey === false;
  let auth: ResolvedProviderAuth | null;
  try {
    auth = await resolveProviderAuth(user.id, provider, { throwOnError: true });
  } catch (err) {
    if (err instanceof ProviderAuthError) {
      return ok({ ok: false, error: err.message });
    }
    throw err;
  }
  if (!auth) {
    return ok({ ok: false, error: `No API key saved for ${info.name}.` });
  }
  const row = auth.row;
  if (!auth.baseUrl) {
    return ok({ ok: false, error: "No base URL configured for this provider." });
  }

  const result = await fetchProviderModels(provider, auth.apiKey, auth.baseUrl, auth.refreshAuth);
  if (!result.ok) {
    return ok({ ok: false, error: result.error });
  }

  const existing = parseModelsColumn(row?.models);
  // Never persist an empty fetch over a non-empty stored config: an empty
  // list means "endpoint silent/absent", not "user has no models" — wiping
  // here destroys hand-curated entries on every transient failure. Report
  // the stored list back instead so the UI keeps working off known data.
  if (!shouldPersistFetchedModels(result.models.length, existing.length)) {
    await audit(
      user.id,
      "provider_models_fetch",
      `provider=${provider} count=0 kept-stale=${existing.length}`,
      getClientIp(req),
    );
    return ok({
      ok: true,
      models: existing.map((m) => ({
        id: m.id,
        name: m.id,
        contextWindow: m.contextWindow,
        serverContextWindow: m.serverContextWindow,
      })),
      keptStale: true,
    });
  }

  // Persist the freshly-fetched id list to the models column (preserving any
  // per-model enabled/thinkingLevel overrides the user previously set).
  const isLocal = isLocalProvider(provider, auth.baseUrl);
  const existingById = new Map(existing.map((m) => [m.id, m]));
  const merged: ProviderModelConfig[] = await Promise.all(
    result.models.map(async (m) => {
      const prev = existingById.get(m.id);
      // Registry consult is cached (memory + disk, 5-min TTL) and provides
      // the per-model facts that narrow each model's thinking surface —
      // `reasoning`, `reasoning_options`, `interleaved.field` — see
      // mergeReasoningCapability.
      const reg = await lookupModelInRegistry(m.id, provider, { nonBlocking: isLocal });
      const { contextWindow, serverContextWindow, contextWindowSource } = resolveModelContextWindow(
        prev,
        m.serverContextWindow ?? m.contextWindow,
        [reg?.contextWindow, lookupContextWindow(m.id)],
      );
      return {
        id: m.id,
        enabled: prev ? prev.enabled : true,
        thinkingLevel: normalizeThinkingLevel(prev?.thinkingLevel),
        contextWindow,
        serverContextWindow,
        contextWindowSource,
        maxOutput: m.maxOutput,
        pricing: m.pricing ?? prev?.pricing,
        reasoning: mergeReasoningCapability(m.reasoning, prev?.reasoning, reg),
      };
    }),
  );
  try {
    if (row) {
      await db.providerKey.update({
        where: { id: row.id },
        data: { models: JSON.stringify(merged) },
      });
    } else if (keyless) {
      // Keyless providers may be fetched before they are connected: create
      // the (credential-less) row so the model list can be stored and picked.
      await db.providerKey.create({
        data: {
          userId: user.id,
          provider,
          encryptedKey: encrypt(""),
          keyHint: "",
          baseUrl: auth.baseUrl || null,
          models: JSON.stringify(merged),
          isActive: true,
        },
      });
    }
  } catch {
    /* persisting is best-effort */
  }

  await audit(
    user.id,
    "provider_models_fetch",
    `provider=${provider} count=${result.models.length}`,
    getClientIp(req),
  );

  return ok({ ok: true, models: result.models });
});

/**
 * PUT /api/providers/models
 * Body: { provider, models: [{ id, enabled?, thinkingLevel?, contextWindow? }] }
 *
 * Persist per-model enabled/thinkingLevel overrides. Does NOT change the
 * API key itself. thinkingLevel is one of the canonical levels
 * (off | auto | minimal | low | medium | high | xhigh | max); legacy values
 * are normalized on input by the zod transform.
 */
export const PUT = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `providers-models:${user.id}`, MODELS_RATE);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);
  const parsed = putSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid models payload.", 400, { details: parsed.error.flatten() });
  }
  const provider = parsed.data.provider as ProviderId;
  let row = await db.providerKey.findUnique({
    where: { userId_provider: { userId: user.id, provider } },
  });
  if (!row) {
    if (isKeylessProvider(provider)) {
      row = await db.providerKey.create({
        data: {
          userId: user.id,
          provider,
          encryptedKey: encrypt(""),
          keyHint: "",
          baseUrl: null,
          models: "[]",
          isActive: true,
        },
      });
    } else {
      return apiError("Save an API key for this provider first.", 404);
    }
  }
  const existing = parseModelsColumn(row.models);
  const existingById = new Map(existing.map((m) => [m.id, m]));
  const config: ProviderModelConfig[] = parsed.data.models.map((m) => {
    const prev = existingById.get(m.id);
    // Stored cap wins: the UI forwards the catalog value, but a stale/derived
    // cap must never overwrite what the server already established.
    const serverCap = prev?.serverContextWindow ?? m.serverContextWindow;
    let targetCw = m.contextWindow ?? prev?.contextWindow;
    if (typeof targetCw === "number" && typeof serverCap === "number" && serverCap > 0) {
      targetCw = Math.min(targetCw, serverCap);
    }
    const isUserOverride =
      m.contextWindow !== undefined && (serverCap === undefined || targetCw !== serverCap);
    return {
      id: m.id,
      enabled: m.enabled !== false,
      thinkingLevel: m.thinkingLevel ?? "default",
      contextWindow: targetCw ?? serverCap,
      serverContextWindow: serverCap,
      contextWindowSource: isUserOverride ? "user" : prev?.contextWindowSource,
      maxOutput: prev?.maxOutput,
      pricing: m.pricing ?? prev?.pricing,
      reasoning: prev?.reasoning,
    };
  });
  await db.providerKey.update({
    where: { id: row.id },
    data: { models: JSON.stringify(config) },
  });
  await audit(
    user.id,
    "provider_models_update",
    `provider=${provider} count=${config.length}`,
    getClientIp(req),
  );
  return ok({ ok: true, models: config });
});

