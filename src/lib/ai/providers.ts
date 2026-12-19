import type { ProviderInfo, ProviderId } from "@/lib/types";
import type { ModelRate } from "@/lib/provider-models";
import type { ReasoningSchemeId } from "@/lib/reasoning";

export const DEFAULT_PROVIDER = "puter";
export const DEFAULT_MODEL = "auto";
// NOTE: no hardcoded model IDs. Model selection resolves dynamically — the
// "auto" sentinel, the provider's live model list, or the user's saved
// configuration. Nothing here may name a concrete model family.

/**
 * Static registry of AI providers annotated with capability flags:
 * native function calling, reasoning parameter scheme, vision support, and pricing defaults.
 */
type ProviderInfoWithFlags = ProviderInfo & {
  supportsNativeFunctionCalling?: boolean;
  reasoningScheme?: ReasoningSchemeId;
  supportsVision?: boolean;
  /**
   * Provider-level billing rate (USD per 1M tokens) for providers with a
   * uniform, documented cost model. Per-model rates are preferred and are
   * captured at runtime from provider `/models` metadata when available.
   */
  pricing?: ModelRate;
  /**
   * Absolute `/models` listing URL when it does not follow the baseUrl root.
   * OpenCode Console publishes its catalog at `/inference/v1/models` while
   * serving inference from `/inference/openai/v1`.
   */
  modelsUrl?: string;
};

export const PROVIDERS: Record<ProviderId, ProviderInfoWithFlags> = {
  puter: {
    id: "puter",
    name: "Puter",
    description:
      "Puter: 400+ models (OpenAI, Claude, Gemini, Grok, etc.) via a single OpenAI-compatible endpoint. Paste your auth token from puter.com/dashboard → Account → Create token.",
    baseUrl: "https://api.puter.com/puterai/openai/v1/",
    docsUrl: "https://developer.puter.com",
    free: true,
    requiresKey: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "openai_effort",
    supportsVision: true,
    // Puter's user-pays model: users authenticate via Puter.js and cover
    // their own AI usage costs — the app is never billed.
    pricing: { in: 0, out: 0 },
    models: [], // Models are fetched live from Puter's API after auth
  },
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    description: "Bring your own OpenRouter key. Access 300+ models through one API.",
    docsUrl: "https://openrouter.ai/docs",
    baseUrl: "https://openrouter.ai/api/v1",
    requiresKey: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "openrouter_reasoning",
    supportsVision: true,
    models: [], // Models are fetched live from the provider after the user saves their API key
  },
  openai: {
    id: "openai",
    name: "OpenAI",
    description: "Bring your own OpenAI API key.",
    docsUrl: "https://platform.openai.com/docs",
    baseUrl: "https://api.openai.com/v1",
    requiresKey: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "openai_effort",
    supportsVision: true,
    models: [], // Models are fetched live from the provider after the user saves their API key
  },
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    description: "Bring your own Anthropic API key.",
    docsUrl: "https://docs.anthropic.com",
    baseUrl: "https://api.anthropic.com/v1",
    requiresKey: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "anthropic_thinking",
    supportsVision: true,
    models: [], // Models are fetched live from the provider after the user saves their API key
  },
  groq: {
    id: "groq",
    name: "Groq",
    description: "Ultra-fast inference. Bring your own Groq key.",
    docsUrl: "https://console.groq.com/docs",
    baseUrl: "https://api.groq.com/openai/v1",
    requiresKey: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "groq_effort",
    supportsVision: true,
    models: [], // Models are fetched live from the provider after the user saves their API key
  },
  nvidia: {
    id: "nvidia",
    name: "NVIDIA NIM",
    description: "Bring your own NVIDIA NIM API key. OpenAI-compatible endpoints for open models.",
    docsUrl: "https://docs.api.nvidia.com",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    requiresKey: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "custom_effort", // Same path as the verified `custom` endpoint — never guess
    supportsVision: true,
    models: [], // Models are fetched live from the provider after the user saves their API key
  },
  mistral: {
    id: "mistral",
    name: "Mistral",
    description: "Bring your own Mistral API key.",
    docsUrl: "https://docs.mistral.ai",
    baseUrl: "https://api.mistral.ai/v1",
    requiresKey: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "none",
    supportsVision: true,
    models: [], // Models are fetched live from the provider after the user saves their API key
  },
  together: {
    id: "together",
    name: "Together AI",
    description: "Bring your own Together AI key for open-model inference.",
    docsUrl: "https://docs.together.ai",
    baseUrl: "https://api.together.xyz/v1",
    requiresKey: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "none",
    supportsVision: true,
    models: [], // Models are fetched live from the provider after the user saves their API key
  },
  gemini: {
    id: "gemini",
    name: "Google Gemini",
    description: "Bring your own Gemini API key from Google AI Studio.",
    docsUrl: "https://ai.google.dev/gemini-api/docs",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
    requiresKey: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "gemini_effort",
    supportsVision: true,
    models: [], // Models are fetched live from the provider after the user saves their API key
  },
  zen: {
    id: "zen",
    name: "OpenCode Console",
    description:
      "OpenCode Console inference API (pay-as-you-go). Paste a personal API key from opencode.ai/console (Account -> Personal API keys). Free models are served to the official OpenCode client only; paid models are billed to your workspace.",
    docsUrl: "https://dev.opencode.ai/docs/zen/",
    baseUrl: "https://opencode.ai/inference/openai/v1",
    modelsUrl: "https://opencode.ai/inference/v1/models",
    requiresKey: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "custom_effort", // Same path as the verified `custom` endpoint — never guess
    supportsVision: true,
    models: [], // Models are fetched live from the provider after the user saves their API key
  },
  "zen-go": {
    id: "zen-go",
    name: "OpenCode Go",
    description:
      "OpenCode Go subscription inference API. The free models are unlimited on Go, so use this entry when the Console pay-as-you-go key rejects a free model. Requires a key from a Go workspace; a session id is sent on every request.",
    docsUrl: "https://dev.opencode.ai/docs/console/go",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    modelsUrl: "https://opencode.ai/inference/go/v1/models",
    requiresKey: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "custom_effort", // Same path as the verified `custom` endpoint — never guess
    supportsVision: true,
    models: [], // Models are fetched live from the provider after the user saves their API key
  },
  "zen-free": {
    id: "zen-free",
    name: "OpenCode Free",
    description:
      "OpenCode Zen free-tier models (`*-free` and `big-pickle`), served keyless through the OpenCode gateway. No API key — usage draws on OpenCode's shared anonymous quota.",
    docsUrl: "https://opencode.ai/zen",
    baseUrl: "https://opencode.ai/zen/v1",
    modelsUrl: "https://opencode.ai/zen/v1/models",
    requiresKey: false,
    free: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "custom_effort", // Same path as the verified `custom` endpoint — never guess
    supportsVision: true,
    models: [], // Free-tier catalog is fetched live from the Zen gateway
  },
  ollama: {
    id: "ollama",
    name: "Ollama (local)",
    description:
      "Run open models on your own machine with Ollama. Free, private and unlimited - no key, no account, no usage cap. Start Ollama, pull a model, then connect.",
    docsUrl: "https://ollama.com/library",
    baseUrl: "http://localhost:11434/v1",
    requiresKey: false,
    free: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "none", // Local servers expose no documented reasoning parameters
    supportsVision: true,
    models: [], // Models are fetched live from the local server
  },
  lmstudio: {
    id: "lmstudio",
    name: "LM Studio (local)",
    description:
      "Run open models on your own machine with the LM Studio local server. Free, private and unlimited - no key, no account, no usage cap.",
    docsUrl: "https://lmstudio.ai",
    baseUrl: "http://127.0.0.1:1234/v1",
    requiresKey: false,
    free: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "none", // Local servers expose no documented reasoning parameters
    supportsVision: true,
    models: [], // Models are fetched live from the local server
  },
  "github-copilot": {
    id: "github-copilot",
    name: "GitHub Copilot",
    description:
      "Sign in with your GitHub account (or paste a Copilot OAuth/PAT token) to access models included in your GitHub Copilot subscription.",
    docsUrl: "https://docs.github.com/en/copilot",
    baseUrl: "https://api.individual.githubcopilot.com",
    requiresKey: true,
    supportsNativeFunctionCalling: true,
    reasoningScheme: "custom_effort",
    supportsVision: true,
    models: [], // Models are fetched live from GitHub Copilot after sign-in
  },
  custom: {
    id: "custom",
    name: "Custom (OpenAI-compatible)",
    description: "Any OpenAI-compatible endpoint with a custom base URL.",
    requiresKey: true,
    baseUrl: "", // User provides via SaveKeyRequest
    supportsNativeFunctionCalling: true,
    reasoningScheme: "custom_effort",
    supportsVision: true,
    models: [],
  },
};

export function listProviders(): ProviderInfoWithFlags[] {
  return Object.values(PROVIDERS);
}

/**
 * Providers that need no API key (local model servers). Their endpoint is
 * reached with an empty credential and no Authorization header.
 */
export function isKeylessProvider(providerId?: string): boolean {
  if (!providerId) return false;
  return PROVIDERS[providerId as ProviderId]?.requiresKey === false;
}

/**
 * True when `baseUrl` targets a local/loopback model server (localhost, 127.0.0.0/8,
 * ::1, 0.0.0.0, host.docker.internal, or *.local mDNS). Used to allow keyless local
 * OpenAI-compatible servers and apply snappy offline timeouts.
 */
export function isLocalEndpointUrl(baseUrl?: string | null): boolean {
  if (!baseUrl || typeof baseUrl !== "string") return false;
  const trimmed = baseUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const rawHost = parsed.hostname.toLowerCase().replace(/\.$/, "");
    const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    if (
      host === "localhost" ||
      host === "localhost.localdomain" ||
      host.endsWith(".localhost") ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host === "host.docker.internal" ||
      host.endsWith(".local")
    ) {
      return true;
    }
    if (/^127\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)$/.test(host)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** True when a provider is inherently local/keyless or points to a local endpoint URL. */
export function isLocalProvider(providerId?: string, baseUrl?: string | null): boolean {
  return isKeylessProvider(providerId) || isLocalEndpointUrl(baseUrl);
}

/**
 * True when the provider's free-tier model ids should be filtered from its
 * catalog. Only the keyless `zen-free` provider serves free-tier models;
 * Console/Go catalogs surface free ids but never allow them upstream.
 */
export function filtersFreeTierModels(providerId?: string): boolean {
  return providerId === "zen-free";
}

export function getProvider(
  id: ProviderId,
): ProviderInfoWithFlags | undefined {
  if (PROVIDERS[id as ProviderId]) {
    return PROVIDERS[id as ProviderId];
  }
  if (typeof id === "string" && id.startsWith("custom")) {
    const label = id.includes(":") ? id.split(":")[1] : "Custom OpenAI-compatible";
    return {
      id: id as ProviderId,
      name: label,
      description: "Custom OpenAI-compatible endpoint",
      requiresKey: true,
      baseUrl: "",
      supportsNativeFunctionCalling: true,
      reasoningScheme: "custom_effort",
      supportsVision: true,
      models: [],
    };
  }
  return undefined;
}

/**
 * Process-lifetime cache of gateway hosts discovered to REQUIRE the
 * `reasoning_content` echo — the rule DeepSeek's thinking-mode API
 * enforces for tool-call turns (see
 * https://api-docs.deepseek.com/guides/thinking_mode/).
 *
 * Populated behaviorally, with NO provider-specific knowledge: when a chat
 * request is rejected with a client error (4xx) while the conversation
 * history contains assistant thinking text, the caller retries once with
 * the echo enabled; if that retry succeeds, the host is remembered here so
 * subsequent requests never fail. Learned from the provider itself.
 */
const reasoningEchoRequiredHosts = new Set<string>();

/**
 * Remember that the gateway at `baseUrl` accepts (and in practice
 * requires) `reasoning_content` on assistant messages. Only called after
 * a retry-with-echo SUCCEEDED, so hosts that forbid the field (e.g. the
 * legacy deepseek-reasoner model, whose docs forbid input
 * `reasoning_content`) are never marked.
 */
export function rememberReasoningEchoRequired(baseUrl: string): void {
  try {
    reasoningEchoRequiredHosts.add(new URL(baseUrl).hostname.toLowerCase());
  } catch {
    /* ignore unparseable URLs */
  }
}

/**
 * Whether the provider's API requires the model's `reasoning_content`
 * (thinking text) to be echoed back verbatim as the `reasoning_content`
 * field on assistant messages in subsequent requests.
 *
 * Detection is fully behavioral — the provider itself proves the
 * requirement by rejecting echo-less requests and accepting the retry
 * with the echo (see {@link rememberReasoningEchoRequired}). Nothing is
 * inferred from provider ids, endpoint URLs, or model names.
 */
export function requiresReasoningEcho(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  try {
    return reasoningEchoRequiredHosts.has(new URL(baseUrl).hostname.toLowerCase());
  } catch {
    /* unparseable URL — no known requirement */
  }
  return false;
}

/**
 * Resolve the `"auto"` model sentinel to a concrete model ID for the given
 * provider. Falls back to the first non-`"auto"` model in the provider's
 * model list, or the raw model string if nothing is defined.
 */
export function resolveModel(provider: ProviderId, model: string): string {
  if (model !== "auto") return model;
  const info = PROVIDERS[provider];
  if (info?.models?.length) {
    const concrete = info.models.find((m) => m.id !== "auto");
    if (concrete?.id) return concrete.id;
  }
  // No static catalog available — "auto" cannot be resolved here.
  // The caller (executor) must handle this by looking up the user's
  // saved key models or emitting an error.
  return "auto";
}

/**
 * Whether image content blocks may be sent for a provider/model pair.
 *
 * Capability-driven only — no model-ID sniffing. Resolution order:
 *   1. Runtime store config (`supportsVision: false` denies; per-model
 *      `visionEnabled` explicitly allows/denies). User configuration wins.
 *   2. Static provider catalog flag.
 *   3. Unknown providers default to false (conservative: sending image blocks
 *      to a non-vision endpoint causes upstream 400s).
 *
 * Text-only models behind a vision-capable provider flag will attempt image
 * payloads once; the executor's upstream-rejection fallback (400/413/422/500
 * → drop images, retry text-only) handles that fail-safe. Mark such models
 * via the per-model `visionEnabled: false` store toggle instead of adding
 * ID patterns here.
 */
export function modelSupportsVision(
  providerId: string,
  _modelId?: string,
  storeProviders?: unknown[],
): boolean {
  // Runtime store config first — user-saved config explicitly overrides defaults.
  if (storeProviders && Array.isArray(storeProviders)) {
    const runtime = (storeProviders as Record<string, unknown>[]).find(
      (p) => p.id === providerId || p.provider === providerId,
    );
    if (runtime?.supportsVision === false) return false;
    // Per-model explicit vision toggle.
    if (_modelId && Array.isArray(runtime?.modelsConfig)) {
      const modelCfg = (runtime.modelsConfig as Record<string, unknown>[]).find(
        (m) => m.id === _modelId,
      );
      if (modelCfg?.visionEnabled === false) return false;
      if (modelCfg?.visionEnabled === true) return true;
    }
  }

  // Static provider catalog flag. The model ID is intentionally consulted only
  // for the runtime store lookup above — static capability comes from
  // configuration, never from ID sniffing.
  const staticProvider = PROVIDERS[providerId as ProviderId];
  if (staticProvider?.supportsVision === false) return false;

  return staticProvider?.supportsVision === true;
}

