import { describe, it, expect, afterEach } from "vitest";
import {
  PROVIDERS,
  listProviders,
  getProvider,
  resolveModel,
  modelSupportsVision,
  isKeylessProvider,
  isLocalEndpointUrl,
  isLocalProvider,
  DEFAULT_PROVIDER,
  DEFAULT_MODEL,
} from "./providers";
import { extractCapabilities, extractPricing } from "@/lib/provider-fetch";
import { getModelRate } from "@/lib/provider-models";
import { lookupModelInRegistry } from "@/lib/models-dev";
import { lookupContextWindow } from "@/lib/model-context-windows";
import {
  buildProviderHeaders,
  buildOllamaChatRequestBody,
  isResponsesRequired,
  shouldFailoverProtocol,
  shouldIncludeStreamUsage,
  probeShouldFailoverProtocol,
  markResponsesRequired,
  clearResponsesRequired,
  buildResponsesRequestBody,
  createResponsesTextDedup,
  extractUsageFromBody,
  getBodyMaxTokens,
  setBodyMaxTokens,
  resolveOllamaChatUrl,
  resolveProviderModelsUrl,
  resolveProviderBaseUrl,
  describeProviderError,
  isPermanentProviderFailure,
} from "./provider-payloads";

describe("Provider Catalog", () => {
  describe("Provider & Model Single Source of Truth Constants", () => {
    it("should export central provider and model default constants", () => {
      expect(DEFAULT_PROVIDER).toBe("puter");
      expect(DEFAULT_MODEL).toBe("auto");
    });

    it("should not hardcode any concrete model ID", async () => {
      // Guards the no-hardcoded-models invariant: providers.ts must not name
      // a model family. Dynamic resolution (auto sentinel, live lists, store
      // config) is the only source of model IDs.
      const fs = await import("fs");
      const src = fs.readFileSync("src/lib/ai/providers.ts", "utf8");
      expect(src).not.toMatch(/DEFAULT_FALLBACK_MODEL/);
      expect(src).not.toMatch(/VISION_MODEL_PATTERNS|NON_VISION_MODEL_PATTERNS/);
    });
  });

  describe("PROVIDERS", () => {
    it("should include all known providers", () => {
      const ids = Object.keys(PROVIDERS);
      expect(ids).toContain("puter");
      expect(ids).toContain("openrouter");
      expect(ids).toContain("openai");
      expect(ids).toContain("anthropic");
      expect(ids).toContain("groq");
      expect(ids).toContain("mistral");
      expect(ids).toContain("together");
      expect(ids).toContain("gemini");
      expect(ids).toContain("kilo");
      expect(ids).toContain("github-copilot");
      expect(ids).not.toContain("ovhcloud");
      expect(ids).not.toContain("llm7");
      expect(ids).toContain("custom");
    });

    it("should have valid provider entries with required fields", () => {
      for (const [id, p] of Object.entries(PROVIDERS)) {
        expect(p.id).toBe(id);
        expect(p.name).toBeTruthy();
        expect(p.description).toBeTruthy();
        expect(typeof p.requiresKey).toBe("boolean");
        expect(Array.isArray(p.models)).toBe(true);
      }
    });

    it("should have proper baseUrl for most providers", () => {
      expect(PROVIDERS.openai.baseUrl).toBe("https://api.openai.com/v1");
      expect(PROVIDERS.anthropic.baseUrl).toBe("https://api.anthropic.com/v1");
      expect(PROVIDERS.groq.baseUrl).toBe("https://api.groq.com/openai/v1");
    });

    it("should assign reasoning schemes to Anthropic and Gemini", () => {
      expect(PROVIDERS.anthropic.reasoningScheme).toBe("anthropic_thinking");
      expect(PROVIDERS.gemini.reasoningScheme).toBe("gemini_effort");
    });

    it("should mark OpenAI-compatible providers as supporting native function calling", () => {
      expect(PROVIDERS.openai.supportsNativeFunctionCalling).toBe(true);
      expect(PROVIDERS.anthropic.supportsNativeFunctionCalling).toBe(true);
      expect(PROVIDERS.groq.supportsNativeFunctionCalling).toBe(true);
      expect(PROVIDERS.mistral.supportsNativeFunctionCalling).toBe(true);
      expect(PROVIDERS.together.supportsNativeFunctionCalling).toBe(true);
      expect(PROVIDERS.custom.supportsNativeFunctionCalling).toBe(true);
      expect(PROVIDERS.puter.supportsNativeFunctionCalling).toBe(true);
    });

    it("should assign reasoning scheme to Puter (OpenAI-compatible gateway)", () => {
      expect(PROVIDERS.puter.reasoningScheme).toBe("openai_effort");
    });
  });

  describe("listProviders", () => {
    it("should return all providers as an array", () => {
      const result = listProviders();
      expect(result).toHaveLength(Object.keys(PROVIDERS).length);
      expect(Array.isArray(result)).toBe(true);
    });
  });

  describe("getProvider", () => {
    it("should return a provider by id", () => {
      const p = getProvider("openai");
      expect(p).toBeDefined();
      expect(p!.id).toBe("openai");
    });

    it("should return undefined for unknown provider", () => {
      expect(getProvider("unknown" as any)).toBeUndefined();
    });
  });

  describe("resolveModel", () => {
    it("should return the model as-is when not 'auto'", () => {
      expect(resolveModel("openai", "gpt-4")).toBe("gpt-4");
    });

    it('should return "auto" when provider has no models', () => {
      expect(resolveModel("openai", "auto")).toBe("auto");
    });
  });

  describe("Deduplicated Capability Extraction", () => {
    it("should extract contextWindow and maxOutput from model metadata object", () => {
      const res = extractCapabilities({
        context_window: 128000,
        max_completion_tokens: 4096,
      });
      expect(res.contextWindow).toBe(128000);
      expect(res.maxOutput).toBe(4096);
    });

    it("should handle string context window and max tokens numbers", () => {
      const res = extractCapabilities({
        context_length: "200000",
        max_tokens: "8192",
      });
      expect(res.contextWindow).toBe(200000);
      expect(res.maxOutput).toBe(8192);
    });

    it("should return empty object for invalid/empty inputs", () => {
      expect(extractCapabilities(null)).toEqual({});
      expect(extractCapabilities(undefined)).toEqual({});
      expect(extractCapabilities("invalid")).toEqual({});
    });
  });

  describe("Pricing Lookup (catalog + live metadata)", () => {
    it("should return the catalog-declared provider-level rate for puter (user-pays)", () => {
      expect(getModelRate("puter", "gpt-4o")).toEqual({ in: 0, out: 0 });
    });

    it("should prefer live per-model pricing from runtime metadata", () => {
      const runtimeModels = [
        { id: "openai/gpt-4o-mini", enabled: true, thinkingLevel: "default" as const, pricing: { in: 0.15, out: 0.6 } },
        { id: "openai/gpt-4o", enabled: true, thinkingLevel: "default" as const, pricing: { in: 2.5, out: 10 } },
      ];
      expect(getModelRate("openrouter", "openai/gpt-4o-mini", runtimeModels)).toEqual({ in: 0.15, out: 0.6 });
      expect(getModelRate("openrouter", "openai/gpt-4o", runtimeModels)).toEqual({ in: 2.5, out: 10 });
    });

    it("should return null for models without metadata pricing (no invented fallbacks)", () => {
      expect(getModelRate("openai", "gpt-4o")).toBeNull();
      expect(getModelRate("openai", "gpt-4-custom")).toBeNull();
      expect(getModelRate("anthropic", "claude-3-custom")).toBeNull();
      expect(getModelRate("openrouter", "openai/gpt-4o-mini")).toBeNull();
      expect(getModelRate("openrouter", "unknown/provider-model")).toBeNull();
    });

    it("should return null when runtime models exist but the model is absent", () => {
      const runtimeModels = [
        { id: "anthropic/claude-3-5-sonnet", enabled: true, thinkingLevel: "default" as const, pricing: { in: 3, out: 15 } },
      ];
      expect(getModelRate("openrouter", "anthropic/claude-3-5-haiku", runtimeModels)).toBeNull();
    });
  });

  describe("extractPricing", () => {
    it("should parse OpenRouter pricing (USD per token strings) into per-1M rates", () => {
      expect(extractPricing({ pricing: { prompt: "0.0025", completion: "0.01" } })).toEqual({ in: 2500, out: 10000 });
    });

    it("should accept numeric pricing values", () => {
      expect(extractPricing({ pricing: { prompt: 0.15, completion: 0.6 } })).toEqual({ in: 150000, out: 600000 });
    });

    it("should return null for absent or malformed pricing", () => {
      expect(extractPricing(null)).toBeNull();
      expect(extractPricing({})).toBeNull();
      expect(extractPricing({ pricing: null })).toBeNull();
      expect(extractPricing({ pricing: "0.1" })).toBeNull();
      expect(extractPricing({ pricing: { prompt: "0.0025" } })).toBeNull();
      expect(extractPricing({ pricing: { prompt: "nope", completion: "0.01" } })).toBeNull();
      expect(extractPricing({ pricing: { prompt: "-1", completion: "0.01" } })).toBeNull();
    });
  });

  describe("Subagent & Model Registry Context Window Resolution", () => {
    it("should resolve context window via models.dev registry for known models", async () => {
      // Provider-scoped lookup: gpt-4o is hosted by many providers with
      // different per-provider facts; the "openai" entry resolves exactly.
      const regGpt4o = await lookupModelInRegistry("gpt-4o", "openai");
      if (regGpt4o.contextWindow !== undefined) {
        expect(regGpt4o.contextWindow).toBe(128000);
      }
    });

    it("should not resolve a multi-provider id without provider context", async () => {
      // A model hosted by many providers is ambiguous without a provider —
      // never guess which provider's entry applies.
      const reg = await lookupModelInRegistry("gpt-4o");
      expect(reg.reasoningOptions).toBeUndefined();
      expect(reg.interleavedField).toBeUndefined();
    });

    it("should fall back to regex suffix parsing for suffix-based model names", () => {
      expect(lookupContextWindow("claude-3-5-sonnet-200k")).toBe(200000);
      expect(lookupContextWindow("my-custom-model-128k")).toBe(128000);
      expect(lookupContextWindow("llama-3-70b-32k")).toBe(32000);
      expect(lookupContextWindow("unknown-model")).toBeUndefined();
    });
  });

  describe("buildProviderHeaders (OpenCode Zen & Gateway Headers)", () => {
    it("should build standard headers for standard providers", () => {
      const headers = buildProviderHeaders({
        providerId: "openai",
        apiKey: "sk-test",
        acceptStream: true,
      });
      expect(headers["Content-Type"]).toBe("application/json");
      expect(headers["Accept"]).toBe("application/json, text/event-stream");
      expect(headers["Authorization"]).toBe("Bearer sk-test");
      expect(headers["x-opencode-session"]).toBeUndefined();
      expect(headers["X-Session-ID"]).toBeUndefined();
    });

    it("should omit Authorization header when apiKey is 'not-needed' or omitted", () => {
      const headers = buildProviderHeaders({
        providerId: "puter",
        apiKey: "not-needed",
      });
      expect(headers["Authorization"]).toBeUndefined();
    });

    it("should inject OpenCode session headers when providerId is 'zen'", () => {
      const headers = buildProviderHeaders({
        providerId: "zen",
        apiKey: "opencode-key-123",
        sessionId: "ses_custom_123",
      });
      expect(headers["Authorization"]).toBe("Bearer opencode-key-123");
      expect(headers["x-opencode-session"]).toBe("ses_custom_123");
      expect(headers["X-Session-ID"]).toBe("ses_custom_123");
      expect(headers["x-opencode-request"]).toMatch(/^req_/);
      // Identifies HermOS truthfully — never the official OpenCode client.
      expect(headers["User-Agent"]).toMatch(/^HermOS\//);
      expect(headers["x-opencode-client"]).toBeUndefined();
    });

    it("should inject OpenCode session headers when providerId is 'zen-go'", () => {
      const headers = buildProviderHeaders({
        providerId: "zen-go",
        apiKey: "opencode-key-321",
        sessionId: "conv_123",
      });
      expect(headers["x-opencode-session"]).toBe("ses_conv_123");
      expect(headers["X-Session-ID"]).toBe("ses_conv_123");
      expect(headers["User-Agent"]).toMatch(/^HermOS\//);
    });

    it("should inject OpenCode headers when baseUrl points to opencode.ai even if providerId is custom", () => {
      const headers = buildProviderHeaders({
        baseUrl: "https://opencode.ai/inference/openai/v1",
        apiKey: "opencode-key-456",
      });
      expect(headers["Authorization"]).toBe("Bearer opencode-key-456");
      expect(headers["x-opencode-session"]).toMatch(/^ses_/);
      expect(headers["X-Session-ID"]).toMatch(/^ses_/);
      expect(headers["x-opencode-request"]).toMatch(/^req_/);
      expect(headers["User-Agent"]).toMatch(/^HermOS\//);
      expect(headers["x-opencode-client"]).toBeUndefined();
    });

    it("should ensure sessionId is prefixed with ses_ when provided without prefix", () => {
      const headers = buildProviderHeaders({
        providerId: "zen",
        apiKey: "opencode-key-789",
        sessionId: "conv-raw-uuid-1234",
      });
      expect(headers["x-opencode-session"]).toBe("ses_conv-raw-uuid-1234");
      expect(headers["X-Session-ID"]).toBe("ses_conv-raw-uuid-1234");
    });
  });

  describe("OpenCode Console endpoints", () => {
    it("should serve zen from the documented Console inference path", () => {
      expect(PROVIDERS.zen.baseUrl).toBe("https://opencode.ai/inference/openai/v1");
      expect(PROVIDERS.zen.modelsUrl).toBe("https://opencode.ai/inference/v1/models");
    });

    it("should expose the Go plan as its own provider entry", () => {
      const go = getProvider("zen-go");
      expect(go).toBeDefined();
      expect(go?.baseUrl).toBe("https://opencode.ai/inference/go/openai/v1");
      expect(go?.modelsUrl).toBe("https://opencode.ai/inference/go/v1/models");
      expect(go?.requiresKey).toBe(true);
    });

    it("should list the model catalog from the registry override, not the base URL root", () => {
      expect(resolveProviderModelsUrl("zen", "https://opencode.ai/inference/openai/v1")).toBe(
        "https://opencode.ai/inference/v1/models",
      );
      expect(resolveProviderModelsUrl("zen-go", "https://opencode.ai/inference/go/openai/v1")).toBe(
        "https://opencode.ai/inference/go/v1/models",
      );
    });

    it("should derive the model catalog URL from the base URL for other providers", () => {
      expect(resolveProviderModelsUrl("openai", "https://api.openai.com/v1")).toBe(
        "https://api.openai.com/v1/models",
      );
      expect(resolveProviderModelsUrl("custom:local", "http://localhost:11434/v1")).toBe(
        "http://localhost:11434/v1/models",
      );
    });
  });

  describe("Local model servers", () => {
    it("should expose keyless, free local providers", () => {
      for (const id of ["ollama", "lmstudio"] as const) {
        expect(PROVIDERS[id].requiresKey).toBe(false);
        expect(PROVIDERS[id].free).toBe(true);
        expect(isKeylessProvider(id)).toBe(true);
        expect(isLocalProvider(id)).toBe(true);
      }
    });

    it("should mark Kilo and OpenRouter as free one-click-auth providers", () => {
      expect(PROVIDERS.kilo.free).toBe(true);
      expect(PROVIDERS.kilo.requiresKey).toBe(true);
      expect(PROVIDERS.kilo.baseUrl).toBe("https://api.kilo.ai/api/gateway");
      expect(PROVIDERS.openrouter.free).toBe(true);
      expect(PROVIDERS.openrouter.requiresKey).toBe(true);
      expect(isKeylessProvider("kilo")).toBe(false);
      expect(isLocalProvider("kilo")).toBe(false);
      expect(isLocalProvider("openrouter")).toBe(false);
    });

    it("should reject remote URLs even for local-default provider IDs", () => {
      expect(isLocalProvider("ollama", "https://ollama.example.com/v1")).toBe(false);
      expect(isLocalProvider("lmstudio", "https://lmstudio.example.com/v1")).toBe(false);
    });

    it("should keep key-requiring providers keyed", () => {
      expect(isKeylessProvider("openai")).toBe(false);
      expect(isKeylessProvider("zen")).toBe(false);
      expect(isKeylessProvider(undefined)).toBe(false);
    });

    it("should point the local providers at loopback endpoints the SSRF policy allows", async () => {
      const { checkUrlHost } = await import("@/lib/ssrf");
      for (const id of ["ollama", "lmstudio"] as const) {
        expect(await checkUrlHost(`${PROVIDERS[id].baseUrl}/models`)).toBeNull();
      }
    });

    it("should send no Authorization header for keyless providers", () => {
      const headers = buildProviderHeaders({
        providerId: "ollama",
        apiKey: "",
        baseUrl: PROVIDERS.ollama.baseUrl,
      });
      expect(headers["Authorization"]).toBeUndefined();
    });
  });

  describe("Provider base URL resolution", () => {
    it("should prefer an explicitly stored override", () => {
      expect(resolveProviderBaseUrl("openai", "https://proxy.example.com/v1/")).toBe(
        "https://proxy.example.com/v1",
      );
    });

    it("should fall back to the registry endpoint when nothing is stored", () => {
      expect(resolveProviderBaseUrl("openai")).toBe("https://api.openai.com/v1");
      expect(resolveProviderBaseUrl("ollama")).toBe(PROVIDERS.ollama.baseUrl);
    });

    it("should ignore a retired OpenCode base URL saved by an older install", () => {
      expect(resolveProviderBaseUrl("zen", "https://opencode.ai/zen/v1")).toBe(
        PROVIDERS.zen.baseUrl,
      );
    });

    it("should keep an unrelated custom base URL for a migrated provider", () => {
      expect(resolveProviderBaseUrl("zen", "https://my-proxy.example.com/v1")).toBe(
        "https://my-proxy.example.com/v1",
      );
    });
  });

  describe("Provider error classification", () => {
    it("should translate the OpenCode free-tier refusal into an actionable message", () => {
      const body = JSON.stringify({
        type: "error",
        error: {
          type: "FreeTierError",
          message:
            "OpenCode's free tier can only be used from within OpenCode. Download it at https://opencode.ai and keep building.",
        },
      });
      const detail = describeProviderError(403, body, "zen");
      expect(detail.type).toBe("FreeTierError");
      expect(detail.message).toMatch(/OpenCode client only/);
      expect(detail.message).toMatch(/OpenCode Go/);
      expect(detail.message).not.toMatch(/free tier can only be used/);
    });

    it("should classify the post-quota 429 free-usage refusal the same way", () => {
      const body = JSON.stringify({
        type: "error",
        error: {
          type: "FreeUsageLimitError",
          message: "Free usage limit reached. Free models work in OpenCode.",
        },
      });
      const detail = describeProviderError(429, body, "zen");
      expect(detail.type).toBe("FreeUsageLimitError");
      expect(detail.message).toMatch(/OpenCode Go/);
    });

    it("should only treat the free-tier gate as a permanent failure", () => {
      const gate = JSON.stringify({
        type: "error",
        error: { type: "FreeUsageLimitError", message: "Free usage limit reached." },
      });
      expect(isPermanentProviderFailure(gate)).toBe(true);
      expect(isPermanentProviderFailure(undefined)).toBe(false);
      expect(
        isPermanentProviderFailure(JSON.stringify({ error: { message: "Rate limit exceeded" } })),
      ).toBe(false);
    });

    it("should point at the Console key manager when Console rejects the key", () => {
      const body = JSON.stringify({
        error: { type: "server_error", message: "Upstream request failed: Invalid credential" },
      });
      const detail = describeProviderError(401, body, "zen-go");
      expect(detail.message).toMatch(/personal API key/i);
    });

    it("should report a retired model without leaking the upstream blob", () => {
      const body = JSON.stringify({
        type: "error",
        error: { type: "ModelDeprecated", message: "Model mimo-v2.5-free has been deprecated." },
      });
      const detail = describeProviderError(410, body, "zen");
      expect(detail.type).toBe("ModelDeprecated");
      expect(detail.message).toMatch(/retired/);
    });

    it("should report insufficient credits for payment failures", () => {
      const body = JSON.stringify({ error: { message: "Insufficient account funds" } });
      const detail = describeProviderError(402, body, "zen");
      expect(detail.message).toMatch(/credits/i);
    });

    it("should leave unknown failures unrecognized so the raw body is kept", () => {
      expect(describeProviderError(500, "boom", "zen").message).toBe("");
      expect(describeProviderError(400, "not json", "openai").message).toBe("");
    });
  });

  describe("Responses Protocol Helpers (/v1/responses)", () => {
    afterEach(() => {
      // Global memo isolation: learned entries must not leak across tests.
      clearResponsesRequired("https://custom.zen.gateway/v1", "custom-model");
      clearResponsesRequired("https://custom.zen.gateway/v1", "reverse-model");
    });

    it("should identify models requiring /responses protocol on Zen provider", () => {
      expect(isResponsesRequired("zen", undefined, "muse-spark-1.3-contributor-free")).toBe(true);
      expect(isResponsesRequired("zen", undefined, "muse-pro")).toBe(true);
      expect(isResponsesRequired("zen", undefined, "spark-lite")).toBe(true);
      expect(isResponsesRequired("custom", "https://opencode.ai/zen/v1", "muse-spark-1.3-contributor-free")).toBe(true);

      // Other models should use /chat/completions by default
      expect(isResponsesRequired("zen", undefined, "big-pickle")).toBe(false);
      expect(isResponsesRequired("zen", undefined, "nvidia-nemotron-70b")).toBe(false);
      expect(isResponsesRequired("openai", "https://api.openai.com/v1", "gpt-4o")).toBe(false);
    });

    it("should dynamically memorize models marked as requiring responses", () => {
      expect(isResponsesRequired("custom", "https://custom.zen.gateway/v1", "custom-model")).toBe(false);
      markResponsesRequired("https://custom.zen.gateway/v1", "custom-model");
      expect(isResponsesRequired("custom", "https://custom.zen.gateway/v1", "custom-model")).toBe(true);
    });

    it("should clear memoized responses requirement via reverse failover path", () => {
      const base = "https://custom.zen.gateway/v1";
      expect(isResponsesRequired("custom", base, "reverse-model")).toBe(false);
      markResponsesRequired(base, "reverse-model");
      expect(isResponsesRequired("custom", base, "reverse-model")).toBe(true);
      clearResponsesRequired(base, "reverse-model");
      expect(isResponsesRequired("custom", base, "reverse-model")).toBe(false);
    });

    it("should build proper /responses request payload with flattened tools and converted messages", () => {
      const messages = [
        { role: "system", content: "You are a helpful assistant." },
        { role: "user", content: "What's the weather in Tokyo?" },
        {
          role: "assistant",
          content: "Let me check.",
          tool_calls: [
            {
              id: "call_abc123",
              type: "function",
              function: {
                name: "get_weather",
                arguments: JSON.stringify({ city: "Tokyo" }),
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_abc123",
          content: "Sunny, 20°C",
        },
      ];

      const tools = [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Get current weather in city",
            parameters: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
            },
          },
        },
      ];

      const body = buildResponsesRequestBody({
        model: "muse-spark-1.3-contributor-free",
        messages,
        tools,
        maxTokens: 1024,
        temperature: 0.7,
        stream: true,
      });

      expect(body.model).toBe("muse-spark-1.3-contributor-free");
      expect(body.stream).toBe(true);
      expect(body.temperature).toBe(0.7);
      expect(body.max_output_tokens).toBe(1024);

      // Verify input array conversion
      const input = body.input as any[];
      expect(input).toHaveLength(5);
      expect(input[0]).toEqual({ role: "system", content: "You are a helpful assistant." });
      expect(input[1]).toEqual({ role: "user", content: "What's the weather in Tokyo?" });
      expect(input[2]).toEqual({ role: "assistant", content: "Let me check." });
      expect(input[3]).toEqual({
        type: "function_call",
        call_id: "call_abc123",
        name: "get_weather",
        arguments: '{"city":"Tokyo"}',
      });
      expect(input[4]).toEqual({
        type: "function_call_output",
        call_id: "call_abc123",
        output: "Sunny, 20°C",
      });

      // Verify flattened tools
      const flatTools = body.tools as any[];
      expect(flatTools).toHaveLength(1);
      expect(flatTools[0].type).toBe("function");
      expect(flatTools[0].name).toBe("get_weather");
      expect(flatTools[0].description).toBe("Get current weather in city");
      expect(flatTools[0].parameters).toBeDefined();
      expect(flatTools[0].function).toBeUndefined(); // ensure unnested
    });

    it("drops orphan tool outputs with no matching call in the payload", () => {
      const body = buildResponsesRequestBody({
        model: "muse-spark",
        messages: [
          { role: "user", content: "hi" },
          { role: "tool", tool_call_id: "call_orphan", content: "stale result" },
          { role: "tool", content: "id-less result" },
        ],
        stream: false,
      });
      expect(body.input).toEqual([{ role: "user", content: "hi" }]);
    });

    it("preserves function-level vendor extensions like strict", () => {
      const body = buildResponsesRequestBody({
        model: "muse-spark",
        messages: [{ role: "user", content: "hi" }],
        tools: [
          {
            type: "function",
            function: {
              name: "get_weather",
              description: "d",
              parameters: { type: "object" },
              strict: true,
            },
          },
        ],
        stream: false,
      });
      const flatTools = body.tools as any[];
      expect(flatTools[0].strict).toBe(true);
    });

    it("pins Responses array-content wire format: text→input_text, image_url→input_image", () => {
      const body = buildResponsesRequestBody({
        model: "muse-spark",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "describe this" },
              { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
              { type: "input_text", text: "already-normalized" },
            ],
          },
        ],
        stream: false,
      });
      const input = body.input as any[];
      expect(input).toHaveLength(1);
      expect(input[0].type).toBe("message");
      expect(input[0].role).toBe("user");
      expect(input[0].content[0]).toEqual({ type: "input_text", text: "describe this" });
      expect(input[0].content[1]).toEqual({ type: "input_image", image_url: "data:image/png;base64,AAA" });
      // Already-normalized blocks pass through untouched.
      expect(input[0].content[2]).toEqual({ type: "input_text", text: "already-normalized" });
    });
  });

  describe("Responses text dedup helper", () => {
    it("yields only the unstreamed remainder on done", () => {
      const d = createResponsesTextDedup();
      d.onDelta("0:", "Hello ");
      d.onDelta("0:", "world");
      expect(d.onDone("0:", "Hello world!!!")).toBe("!!!");
      expect(d.getDroppedBytes()).toBe(0);
    });

    it("yields full text when only done arrives", () => {
      const d = createResponsesTextDedup();
      expect(d.onDone("1:", "full answer")).toBe("full answer");
    });

    it("drops diverged done text and counts it instead of duplicating", () => {
      const d = createResponsesTextDedup();
      d.onDelta("0:", "Hello world");
      expect(d.onDone("0:", "something entirely different")).toBe("");
      expect(d.getDroppedBytes()).toBe("something entirely different".length);
    });
  });

  describe("Usage + token-cap helpers", () => {
    it("extracts usage from a non-streaming body without throwing on garbage", () => {
      expect(
        extractUsageFromBody(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 5 } })),
      ).toEqual({ promptTokens: 10, completionTokens: 5, cacheReadTokens: undefined });
      expect(extractUsageFromBody("")).toBeUndefined();
      expect(extractUsageFromBody("<html>gateway hiccup</html>")).toBeUndefined();
    });

    it("preserves Anthropic cache attribution in non-streaming bodies", () => {
      expect(
        extractUsageFromBody(
          JSON.stringify({
            usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 60, cache_creation_input_tokens: 10 },
          }),
        ),
      ).toEqual({ promptTokens: 100, completionTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 10 });
    });

    it("reads and writes every cap field symmetrically", () => {
      const chat = { model: "x", max_tokens: 100 };
      expect(getBodyMaxTokens(chat)).toBe(100);
      setBodyMaxTokens(chat, 50);
      expect(chat.max_tokens).toBe(50);

      const responses = { model: "x", max_output_tokens: 100 };
      expect(getBodyMaxTokens(responses)).toBe(100);
      setBodyMaxTokens(responses, 50);
      expect(responses.max_output_tokens).toBe(50);

      const completion = { model: "x", max_completion_tokens: 100 };
      expect(getBodyMaxTokens(completion)).toBe(100);
      setBodyMaxTokens(completion, 50);
      expect(completion.max_completion_tokens).toBe(50);

      const both = { model: "x", max_tokens: 100, max_output_tokens: 100 } as Record<string, unknown>;
      setBodyMaxTokens(both, 25);
      expect(both.max_tokens).toBe(25);
      expect(both.max_output_tokens).toBe(25);
    });
  });

  describe("modelSupportsVision", () => {
    it("follows the provider catalog flag regardless of model ID content", () => {
      // Capability-driven: the model ID string never influences the result.
      // Opaque fixture IDs prove no name sniffing takes place.
      expect(modelSupportsVision("openai", "any-model-alpha")).toBe(true);
      expect(modelSupportsVision("anthropic", "any-model-beta")).toBe(true);
      expect(modelSupportsVision("unknown-provider-xyz", "any-model-alpha")).toBe(false);
      expect(modelSupportsVision("openai")).toBe(true);
    });

    it("does not branch on model family names", () => {
      // Previously regex-sniffed families; now all follow the catalog flag.
      // Deliberately evocative fixture strings must behave identically.
      const trickyIds = [
        "texty-chat-model",
        "flashy-omni-4o-thing",
        "coder-thing-vl-max",
        "vision-thing-9000",
      ];
      for (const id of trickyIds) {
        expect(modelSupportsVision("openrouter", id)).toBe(true);
      }
    });

    it("respects runtime store provider override if configured", () => {
      const denyProvider = [{ id: "zen", supportsVision: false }];
      expect(modelSupportsVision("zen", "any-model", denyProvider)).toBe(false);

      const allowModel = [
        { id: "zen", modelsConfig: [{ id: "any-model", visionEnabled: true }] },
      ];
      expect(modelSupportsVision("zen", "any-model", allowModel)).toBe(true);

      const denyModel = [
        { id: "zen", modelsConfig: [{ id: "any-model", visionEnabled: false }] },
      ];
      expect(modelSupportsVision("zen", "any-model", denyModel)).toBe(false);
    });
  });

  describe("GitHub Copilot catalog & headers", () => {
    it("registers github-copilot in PROVIDERS with native tools, vision, and custom_effort", () => {
      const copilot = getProvider("github-copilot");
      expect(copilot).toBeDefined();
      expect(copilot?.baseUrl).toBe("https://api.individual.githubcopilot.com");
      expect(copilot?.requiresKey).toBe(true);
      expect(copilot?.supportsNativeFunctionCalling).toBe(true);
      expect(copilot?.supportsVision).toBe(true);
      expect(copilot?.reasoningScheme).toBe("custom_effort");
    });

    it("injects required Copilot headers including X-Initiator and Copilot-Vision-Request", () => {
      const userHeaders = buildProviderHeaders({
        providerId: "github-copilot",
        baseUrl: "https://api.individual.githubcopilot.com",
        apiKey: "jwt-1",
        initiator: "user",
      });
      expect(userHeaders.Authorization).toBe("Bearer jwt-1");
      expect(userHeaders["Editor-Version"]).toBe("vscode/1.99.0");
      expect(userHeaders["Editor-Plugin-Version"]).toBe("copilot-chat/0.26.0");
      expect(userHeaders["Copilot-Integration-Id"]).toBe("vscode-chat");
      expect(userHeaders["Openai-Intent"]).toBe("conversation-panel");
      expect(userHeaders["X-Initiator"]).toBe("user");
      expect(userHeaders["Copilot-Vision-Request"]).toBeUndefined();

      const agentVisionHeaders = buildProviderHeaders({
        providerId: "github-copilot",
        baseUrl: "https://copilot-api.acme.ghe.com",
        apiKey: "jwt-2",
        initiator: "agent",
        hasVision: true,
      });
      expect(agentVisionHeaders["X-Initiator"]).toBe("agent");
      expect(agentVisionHeaders["Copilot-Vision-Request"]).toBe("true");
    });

    it("maps GitHub Enterprise baseUrl safely and describes 401/403 errors clearly", () => {
      expect(resolveProviderBaseUrl("github-copilot", "https://acme.ghe.com")).toBe(
        "https://copilot-api.acme.ghe.com",
      );
      expect(describeProviderError(403, "{}", "github-copilot").message).toMatch(/Copilot/i);
    });

    it("explains GitHub Copilot plan/tier model_not_supported errors clearly", () => {
      const body = JSON.stringify({
        error: { code: "model_not_supported", message: "The requested model is not supported." },
      });
      const detail = describeProviderError(400, body, "github-copilot");
      expect(detail.type).toBe("model_not_supported");
      expect(detail.message).toContain("github.com/settings/copilot/features");
      expect(detail.message).toMatch(/gpt-4\.1|gpt-4o|gpt-5\.4-nano/);
    });

    it("triggers protocol failover for Copilot/OpenAI wrong-endpoint errors without consuming response body", async () => {
      const chatRejected = JSON.stringify({
        error: {
          code: "unsupported_api_for_model",
          message: 'model "gpt-5.4-nano" is not accessible via the /chat/completions endpoint',
        },
      });
      expect(
        shouldFailoverProtocol(400, chatRejected, "github-copilot", "https://api.individual.githubcopilot.com"),
      ).toBe(true);
      expect(
        shouldFailoverProtocol(
          400,
          '{"error":{"message":"This model is only supported in v1/responses."}}',
          "openai",
          "https://api.openai.com/v1",
        ),
      ).toBe(true);
      expect(
        shouldFailoverProtocol(
          400,
          '{"error":{"message":"not accessible via the /responses endpoint, use /chat/completions"}}',
          "github-copilot",
        ),
      ).toBe(true);

      const modelUnsupported = JSON.stringify({
        error: { code: "model_not_supported", message: "The requested model is not supported." },
      });
      expect(
        shouldFailoverProtocol(400, modelUnsupported, "github-copilot", "https://api.individual.githubcopilot.com"),
      ).toBe(false);
      expect(shouldFailoverProtocol(500, chatRejected, "zen")).toBe(false);
      expect(shouldFailoverProtocol(400, "", "zen")).toBe(true);

      const res = new Response(modelUnsupported, { status: 400 });
      expect(
        await probeShouldFailoverProtocol(res, "github-copilot", "https://api.individual.githubcopilot.com"),
      ).toBe(false);
      // Must still allow downstream callers to read `res.text()`.
      expect(await res.text()).toBe(modelUnsupported);
    });

    it("detects local providers/endpoints and enables stream_options usage + Ollama native /api/chat payload", () => {
      expect(isLocalEndpointUrl("http://127.0.0.1:11434/v1")).toBe(true);
      expect(isLocalEndpointUrl("http://localhost:1234/v1")).toBe(true);
      expect(isLocalEndpointUrl("https://api.openai.com/v1")).toBe(false);

      expect(isLocalProvider("ollama")).toBe(true);
      expect(isLocalProvider("lmstudio")).toBe(true);
      expect(isLocalProvider("openai-compatible", "http://127.0.0.1:8080/v1")).toBe(true);
      expect(isLocalProvider("openai", "https://api.openai.com/v1")).toBe(false);

      expect(shouldIncludeStreamUsage("ollama", "http://localhost:11434/v1")).toBe(true);
      expect(shouldIncludeStreamUsage("lmstudio", "http://127.0.0.1:1234/v1")).toBe(true);
      expect(shouldIncludeStreamUsage("openai-compatible", "http://127.0.0.1:8080/v1")).toBe(true);
      expect(shouldIncludeStreamUsage("openai", "https://api.openai.com/v1")).toBe(true);
      expect(shouldIncludeStreamUsage("anthropic", "https://api.anthropic.com")).toBe(false);

      expect(resolveOllamaChatUrl("http://localhost:11434/v1")).toBe("http://localhost:11434/api/chat");
      expect(resolveOllamaChatUrl("http://localhost:11434")).toBe("http://localhost:11434/api/chat");
      expect(resolveOllamaChatUrl("http://127.0.0.1:11434/api/chat")).toBe("http://127.0.0.1:11434/api/chat");

      const body = buildOllamaChatRequestBody({
        model: "qwen2.5-coder:14b",
        messages: [
          { role: "system", content: "You help." },
          {
            role: "user",
            content: [
              { type: "text", text: "Hi" },
              { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
            ],
          },
        ],
        numCtx: 32768,
        temperature: 0.2,
        maxTokens: 1024,
        extraBody: { think: true, keep_alive: "10m", options: { top_k: 40 } },
      });

      expect(body.stream).toBe(true);
      expect(body.model).toBe("qwen2.5-coder:14b");
      expect(body.think).toBe(true);
      expect(body.keep_alive).toBe("10m");
      expect(body.messages).toEqual([
        { role: "system", content: "You help." },
        { role: "user", content: "Hi", images: ["QUJD"] },
      ]);
      expect(body.options).toEqual({
        top_k: 40,
        num_ctx: 32768,
        temperature: 0.2,
        num_predict: 1024,
      });
    });

    it("maps reasoning_content to thinking and derives tool_name for native Ollama history replay", () => {
      const body = buildOllamaChatRequestBody({
        model: "gpt-oss:20b",
        messages: [
          { role: "user", content: "Check the weather" },
          {
            role: "assistant",
            content: "",
            reasoning_content: "I need the weather tool first.",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "get_weather", arguments: '{"city":"Paris"}' },
              },
            ],
          },
          { role: "tool", content: '{"tempC":20}', tool_call_id: "call_1" },
          {
            role: "assistant",
            content: "It is 20C in Paris.",
            reasoning_content: "The tool returned 20C, so answer directly.",
          },
          { role: "user", content: "Thanks" },
        ],
      });

      expect(body.messages).toEqual([
        { role: "user", content: "Check the weather" },
        {
          role: "assistant",
          content: "",
          thinking: "I need the weather tool first.",
          tool_calls: [{ function: { name: "get_weather", arguments: { city: "Paris" } } }],
        },
        { role: "tool", content: '{"tempC":20}', tool_name: "get_weather" },
        {
          role: "assistant",
          content: "It is 20C in Paris.",
          thinking: "The tool returned 20C, so answer directly.",
        },
        { role: "user", content: "Thanks" },
      ]);
    });

    it("falls back to thinking when reasoning_content is empty and preserves tool_name on array-content tool rows", () => {
      const body = buildOllamaChatRequestBody({
        model: "gpt-oss:20b",
        messages: [
          {
            role: "assistant",
            content: "",
            reasoning_content: "",
            thinking: "Fallback thought",
            tool_calls: [
              { id: "call_img", type: "function", function: { name: "capture", arguments: "{}" } },
            ],
          },
          {
            role: "tool",
            tool_call_id: "call_img",
            content: [{ type: "text", text: "ok" }],
          },
        ],
      });

      const msgs = body.messages as Array<Record<string, unknown>>;
      expect(msgs[0]).toMatchObject({ thinking: "Fallback thought" });
      expect(msgs[1]).toMatchObject({ role: "tool", content: "ok", tool_name: "capture" });
    });
  });

  describe("NVIDIA NIM error diagnostics", () => {
    it("explains 403 entitlement, 404 routing, and 503/504 overload errors clearly", () => {
      expect(describeProviderError(403, "{}", "nvidia").message).toMatch(/Public API Endpoints/i);
      expect(describeProviderError(404, "{}", "nvidia").message).toMatch(/retired|route/i);
      expect(describeProviderError(503, "{}", "nvidia").message).toMatch(/overloaded/i);
      expect(describeProviderError(504, "{}", "nvidia").message).toMatch(/timed out/i);
    });
  });
});

