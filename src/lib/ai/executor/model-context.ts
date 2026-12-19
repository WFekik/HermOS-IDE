/**
 * Per-model capability resolution: reasoning state, context-window lookup (registry + local probes), and max-output tokens.
 */
import { db } from "@/lib/db";
import type { ProviderId } from "@/lib/types";
import {
  normalizeThinkingLevel,
  parseModelReasoningCapabilities,
  type ThinkingLevel,
  type ModelReasoningCapabilities,
} from "@/lib/reasoning";
import { peekModelInRegistry } from "@/lib/models-dev";
import { mergeReasoningCapability } from "@/lib/provider-models";
import { isLocalProvider, getProvider, PROVIDERS } from "@/lib/ai/providers";
import { resolveProviderBaseUrl } from "@/lib/ai/provider-payloads";
import {
  probeLocalModelContextWindow,
  resolveOllamaContextWindows,
} from "@/lib/provider-fetch";
import { lookupContextWindow } from "@/lib/model-context-windows";

export async function getModelReasoningState(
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
    if (provider === "nvidia" || provider === "zen" || provider === "zen-go" || provider === "zen-free") {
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

export interface ResolvedModelContextInfo {
  contextWindow?: number;
  /** True when explicitly configured by the user or confirmed live-loaded by the local runtime. */
  isRuntimeOrUserPinned?: boolean;
}

export async function resolveModelContextInfo(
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

/**
 * Extract a provider-reported context-window limit from an error body.
 * Covers the OpenAI-compatible phrasing ("maximum context length is N"),
 * Groq's variant, and Anthropic's ("prompt is too long: X tokens > Y maximum").
 */
export function parseProviderContextLimit(text: string): number | undefined {
  if (!text) return undefined;
  const patterns = [
    /maximum context length is\s*(\d[\d,]*)/i,
    /prompt is too long:?\s*[\d,]+\s*tokens?\s*>\s*(\d[\d,]*)\s*maximum/i,
    /exceeds? (?:the )?maximum context length of\s*(\d[\d,]*)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) {
      const limit = parseInt(m[1].replace(/,/g, ""), 10);
      if (Number.isFinite(limit) && limit > 0) return limit;
    }
  }
  return undefined;
}

/**
 * Persist a provider-reported context limit as the model's server cap, so a
 * custom/unknown BYOK model self-heals after its first overflow error instead
 * of failing every subsequent run at the same wall. Compare-and-swap on the
 * stored models blob, mirroring the local-probe persistence above. Fire-and-
 * forget: resolution mins user-pinned caps against the server cap at read
 * time, so only `serverContextWindow` needs updating here.
 */
export async function learnContextWindow(
  userId: string,
  provider: ProviderId,
  model: string,
  limit: number,
): Promise<void> {
  if (!userId || !Number.isFinite(limit) || limit <= 0) return;
  try {
    const row = await db.providerKey.findUnique({
      where: { userId_provider: { userId, provider } },
      select: { id: true, models: true },
    });
    if (!row?.models) return;
    const parsed = JSON.parse(row.models);
    if (!Array.isArray(parsed)) return;
    const idx = parsed.findIndex(
      (m: unknown) => m && typeof m === "object" && (m as { id?: unknown }).id === model,
    );
    if (idx < 0) return;
    const entry = parsed[idx] as { serverContextWindow?: unknown };
    if (entry.serverContextWindow === limit) return;
    const next = parsed.map((m, i) => (i === idx ? { ...m, serverContextWindow: limit } : m));
    await db.providerKey.updateMany({
      where: { id: row.id, models: row.models },
      data: { models: JSON.stringify(next) },
    });
  } catch {
    /* concurrent save won — the next overflow will re-learn the same limit */
  }
}

export async function getModelContextWindow(
  userId: string,
  provider: ProviderId,
  model: string,
): Promise<number | undefined> {
  const info = await resolveModelContextInfo(userId, provider, model);
  return info.contextWindow;
}
