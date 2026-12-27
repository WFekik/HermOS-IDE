import type { ModelInfo, ProviderId } from "@/lib/types";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";

export const FREE_CATALOG_TTL_MS = 30 * 60 * 1000;
const FREE_CATALOG_TIMEOUT_MS = 10_000;
const MAX_CATALOG_MODELS = 60;

interface CachedCatalog {
  models: ModelInfo[];
  fetchedAt: number;
}

const g = globalThis as typeof globalThis & {
  __hermosFreeCatalogCache?: Map<string, CachedCatalog>;
  __hermosFreeCatalogInFlight?: Map<string, Promise<ModelInfo[]>>;
};

function getCache(): Map<string, CachedCatalog> {
  if (!g.__hermosFreeCatalogCache) g.__hermosFreeCatalogCache = new Map();
  return g.__hermosFreeCatalogCache;
}

function getInFlight(): Map<string, Promise<ModelInfo[]>> {
  if (!g.__hermosFreeCatalogInFlight) g.__hermosFreeCatalogInFlight = new Map();
  return g.__hermosFreeCatalogInFlight;
}

function isZeroPrice(value: unknown): boolean {
  if (value === 0) return true;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return false;
    const n = Number(trimmed);
    return Number.isFinite(n) && n === 0;
  }
  return false;
}

function hasTextOnlyOutputs(item: Record<string, unknown>): boolean {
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

function isFreeGatewayModel(item: Record<string, unknown>): boolean {
  if (item.isFree === false) return false;
  if (item.isFree === true) return true;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id) return false;
  const pricing = item.pricing;
  if (pricing && typeof pricing === "object" && !Array.isArray(pricing)) {
    const values = Object.values(pricing as Record<string, unknown>);
    if (values.length > 0) return values.every(isZeroPrice);
  }
  return id === "kilo-auto/free" || id.endsWith(":free");
}

function isTextChatEntry(item: Record<string, unknown>): boolean {
  const id = typeof item.id === "string" ? item.id.trim().toLowerCase() : "";
  if (!id) return false;
  if (
    item.active === false ||
    item.enabled === false ||
    item.archived === true
  ) {
    return false;
  }
  if (!hasTextOnlyOutputs(item)) return false;
  if (
    id.includes("embed") ||
    id.includes("whisper") ||
    id.includes("tts-") ||
    id.includes("dall-e") ||
    id.includes("rerank") ||
    id.includes("guardrail") ||
    id.includes("stable-diffusion")
  ) {
    return false;
  }
  return true;
}

function toModelInfo(item: Record<string, unknown>): ModelInfo {
  const id = String(item.id).trim();
  const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
  const cw =
    typeof item.context_length === "number" && item.context_length > 0
      ? item.context_length
      : typeof item.context_window === "number" && item.context_window > 0
        ? item.context_window
        : typeof item.context === "number" && item.context > 0
          ? item.context
          : undefined;
  const topProvider = item.top_provider as { max_completion_tokens?: unknown } | undefined;
  const maxOutput =
    typeof item.max_output_tokens === "number" && item.max_output_tokens > 0
      ? item.max_output_tokens
      : typeof item.max_tokens === "number" && item.max_tokens > 0
        ? item.max_tokens
        : typeof topProvider?.max_completion_tokens === "number" && topProvider.max_completion_tokens > 0
          ? topProvider.max_completion_tokens
          : undefined;
  return {
    id,
    name,
    ...(cw ? { contextWindow: cw } : {}),
    ...(maxOutput ? { maxOutput } : {}),
    pricing: { in: 0, out: 0 },
  };
}

const PUBLIC_FREE_CATALOG_SOURCES: ReadonlyArray<{
  provider: ProviderId;
  url: string;
  extract: (json: Record<string, unknown>) => ModelInfo[];
}> = [
  {
    provider: "openrouter",
    url: "https://openrouter.ai/api/v1/models",
    extract: (json) => {
      const list = Array.isArray(json.data) ? json.data : [];
      const free = (list as Record<string, unknown>[])
        .filter((m) => isTextChatEntry(m) && isFreeGatewayModel(m))
        .map(toModelInfo);
      free.sort((a, b) => a.id.localeCompare(b.id));
      return free.slice(0, MAX_CATALOG_MODELS);
    },
  },
  {
    provider: "kilo",
    url: "https://api.kilo.ai/api/gateway/models",
    extract: (json) => {
      const list = Array.isArray(json.data) ? json.data : [];
      const free = (list as Record<string, unknown>[])
        .filter((m) => isTextChatEntry(m) && isFreeGatewayModel(m))
        .map(toModelInfo);
      free.sort((a, b) => {
        if (a.id === "kilo-auto/free") return -1;
        if (b.id === "kilo-auto/free") return 1;
        return a.id.localeCompare(b.id);
      });
      return free.slice(0, MAX_CATALOG_MODELS);
    },
  },
];

export const FREE_PUBLIC_CATALOG_PROVIDERS: readonly ProviderId[] =
  PUBLIC_FREE_CATALOG_SOURCES.map((s) => s.provider);

export function peekFreePublicCatalog(provider: ProviderId): ModelInfo[] | undefined {
  if (!FREE_PUBLIC_CATALOG_PROVIDERS.includes(provider)) {
    getCache().delete(provider);
    return undefined;
  }
  const entry = getCache().get(provider);
  if (!entry) return undefined;
  return entry.models;
}

async function fetchSingleCatalog(source: (typeof PUBLIC_FREE_CATALOG_SOURCES)[number]): Promise<ModelInfo[]> {
  const cache = getCache();
  const cached = cache.get(source.provider);
  if (cached && Date.now() - cached.fetchedAt < FREE_CATALOG_TTL_MS) {
    return cached.models;
  }

  const inFlight = getInFlight();
  const existing = inFlight.get(source.provider);
  if (existing) return existing;

  const task = (async () => {
    try {
      const resp = await fetchWithSsrf(source.url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(FREE_CATALOG_TIMEOUT_MS),
      });
      if (!resp.ok) return cached?.models ?? [];
      const json = (await resp.json()) as Record<string, unknown>;
      const models = source.extract(json);
      if (models.length > 0) {
        cache.set(source.provider, { models, fetchedAt: Date.now() });
        return models;
      }
      return cached?.models ?? [];
    } catch {
      return cached?.models ?? [];
    } finally {
      inFlight.delete(source.provider);
    }
  })();

  inFlight.set(source.provider, task);
  return task;
}

/** Preloads public free model catalogs in parallel (cached, fail-open, non-authenticated). */
export async function loadFreePublicCatalogs(): Promise<void> {
  await Promise.allSettled(PUBLIC_FREE_CATALOG_SOURCES.map(fetchSingleCatalog));
}

export function resetFreeCatalogCacheForTests(): void {
  getCache().clear();
  getInFlight().clear();
}
