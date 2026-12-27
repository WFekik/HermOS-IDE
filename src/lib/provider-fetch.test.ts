import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  fetchWithSsrf: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    providerKey: {
      findUnique: (...args: unknown[]) => mocks.findUnique(...args),
      create: (...args: unknown[]) => mocks.create(...args),
      update: (...args: unknown[]) => mocks.update(...args),
    },
  },
}));

vi.mock("@/lib/ai/ssrf-fetch", () => ({
  fetchWithSsrf: (...args: unknown[]) => mocks.fetchWithSsrf(...args),
}));

vi.mock("@/lib/models-dev", () => ({
  lookupModelInRegistry: vi.fn(async () => ({})),
}));

import {
  extractCapabilities,
  extractLlamaCppContextWindow,
  extractLmStudioContextWindows,
  extractOllamaContextLength,
  extractOllamaRunningContextWindows,
  isDynamicActiveChatModel,
  probeLocalEndpoint,
  probeLocalModelContextWindow,
  refreshProviderModels,
  resolveLocalContextWindows,
  resolveOllamaContextWindows,
} from "@/lib/provider-fetch";
import { lookupModelInRegistry } from "@/lib/models-dev";

function modelsResponse(ids: string[]) {
  return { ok: true, json: async () => ({ data: ids.map((id) => ({ id })) }) };
}

describe("refreshProviderModels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ENCRYPTION_KEY = "a".repeat(64);
  });

  it("fetches a keyless local provider without a saved row and stores the list", async () => {
    mocks.findUnique.mockResolvedValue(null);
    mocks.create.mockResolvedValue({});
    mocks.fetchWithSsrf.mockResolvedValue(modelsResponse(["llama3.2"]));

    const models = await refreshProviderModels("user-1", "ollama");

    expect(models?.map((m) => m.id)).toEqual(["llama3.2"]);
    const [url, init] = mocks.fetchWithSsrf.mock.calls[0];
    expect(url).toBe("http://localhost:11434/v1/models");
    expect(init.headers.Authorization).toBeUndefined();
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ provider: "ollama", isActive: true }),
      }),
    );
  });

  it("filters out non-chat models (embeddings, audio) during refreshProviderModels", async () => {
    mocks.findUnique.mockResolvedValue(null);
    mocks.create.mockResolvedValue({});
    mocks.fetchWithSsrf.mockResolvedValue(
      modelsResponse(["nomic-embed-text", "whisper-large-v3", "llama3.2:latest"]),
    );

    const models = await refreshProviderModels("user-1", "ollama");
    expect(models?.map((m) => m.id)).toEqual(["llama3.2:latest"]);
  });

  it("rejects non-text output modalities from architecture metadata", async () => {
    mocks.findUnique.mockResolvedValue(null);
    mocks.create.mockResolvedValue({});
    mocks.fetchWithSsrf.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: "qwen3", architecture: { output_modalities: ["text"] } },
          { id: "flux-image", architecture: { output_modalities: ["image"] } },
          { id: "omni-mixed", architecture: { output_modalities: ["image", "text"] } },
          { id: "legacy-audio", modalities: { output: ["audio"] } },
          { id: "legacy-text", modalities: { output: ["text"] } },
        ],
      }),
    });

    const models = await refreshProviderModels("user-1", "ollama");
    expect(models?.map((m) => m.id)).toEqual(["qwen3", "legacy-text"]);
    expect(isDynamicActiveChatModel({ id: "image-gen", architecture: { output_modalities: ["image"] } })).toBe(false);
  });

  it("keeps the fetched list when a concurrent connect won the row creation race", async () => {
    mocks.findUnique.mockResolvedValue(null);
    mocks.create.mockRejectedValue(new Error("Unique constraint failed"));
    mocks.fetchWithSsrf.mockResolvedValue(modelsResponse(["qwen3"]));

    const models = await refreshProviderModels("user-1", "ollama");

    expect(models?.map((m) => m.id)).toEqual(["qwen3"]);
  });

  it("returns null for a keyed provider with no saved row", async () => {
    mocks.findUnique.mockResolvedValue(null);

    await expect(refreshProviderModels("user-1", "openai")).resolves.toBeNull();
    expect(mocks.fetchWithSsrf).not.toHaveBeenCalled();
  });

  it("uses nonBlocking registry lookup for local providers and supports empty encrypted keys on local custom endpoints", async () => {
    mocks.findUnique.mockResolvedValue({
      id: "k1",
      provider: "custom:llama-cpp",
      encryptedKey: "",
      baseUrl: "http://127.0.0.1:8080/v1",
      models: null,
      isActive: true,
    });
    mocks.fetchWithSsrf.mockResolvedValue(modelsResponse(["qwen2.5-coder"]));

    const models = await refreshProviderModels("user-1", "custom:llama-cpp");
    expect(models?.map((m) => m.id)).toEqual(["qwen2.5-coder"]);
    expect(lookupModelInRegistry).toHaveBeenCalledWith(
      "qwen2.5-coder",
      "custom:llama-cpp",
      expect.objectContaining({ core: true, nonBlocking: true }),
    );
  });
});

describe("extractOllamaContextLength", () => {
  it("prefers num_ctx from parameters Modelfile configuration", () => {
    const show = {
      parameters: "stop <|im_end|>\nnum_ctx 32768\ntemperature 0.7",
      model_info: {
        "llama.block_count": 32,
        "llama.context_length": 131072,
      },
    };
    expect(extractOllamaContextLength(show)).toBe(32768);
  });

  it("extracts context_length from model_info without being fooled by block_count or head_count", () => {
    const show = {
      parameters: "temperature 0.7",
      model_info: {
        "llama.block_count": 32,
        "llama.attention.head_count": 32,
        "llama.embedding_length": 4096,
        "llama.context_length": 65536,
      },
    };
    expect(extractOllamaContextLength(show)).toBe(65536);
  });

  it("falls back to topLevel context_length", () => {
    expect(extractOllamaContextLength({ context_length: 8192 })).toBe(8192);
  });

  it("returns undefined when payload has no context length info", () => {
    expect(extractOllamaContextLength({})).toBeUndefined();
    expect(extractOllamaContextLength(null)).toBeUndefined();
    expect(extractOllamaContextLength({ model_info: { "llama.block_count": 32 } })).toBeUndefined();
  });
});

describe("resolveOllamaContextWindows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("probes /api/show and populates context window map", async () => {
    mocks.fetchWithSsrf.mockResolvedValue({
      ok: true,
      json: async () => ({
        parameters: "num_ctx 16384",
      }),
    });

    const res = await resolveOllamaContextWindows("http://localhost:11434/v1", ["qwen2.5:7b"]);
    expect(res.get("qwen2.5:7b")).toBe(16384);
    expect(mocks.fetchWithSsrf).toHaveBeenCalledWith(
      "http://localhost:11434/api/show",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ model: "qwen2.5:7b" }),
      }),
    );
  });

  it("bails early when the first batch fails completely", async () => {
    mocks.fetchWithSsrf.mockRejectedValue(new Error("ECONNREFUSED"));
    const ids = Array.from({ length: 16 }, (_, i) => `model-${i}`);

    const res = await resolveOllamaContextWindows("http://localhost:11434/v1", ids);
    expect(res.size).toBe(0);
    expect(mocks.fetchWithSsrf).toHaveBeenCalledTimes(8);
  });
});

describe("probeLocalEndpoint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects non-local URLs without making network calls", async () => {
    const res = await probeLocalEndpoint("https://api.openai.com/v1");
    expect(res.reachable).toBe(false);
    expect(res.error).toMatch(/not a local/i);
    expect(mocks.fetchWithSsrf).not.toHaveBeenCalled();
  });

  it("detects reachable local /models endpoints and reports model count", async () => {
    mocks.fetchWithSsrf.mockResolvedValueOnce(modelsResponse(["llama3.2", "qwen3"]));
    const res = await probeLocalEndpoint("http://localhost:11434/v1");
    expect(res.reachable).toBe(true);
    expect(res.modelsCount).toBe(2);
  });

  it("falls back to Ollama /api/tags when /models returns 404", async () => {
    mocks.fetchWithSsrf
      .mockResolvedValueOnce({ ok: false, status: 404 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ models: [{ name: "llama3" }] }) });

    const res = await probeLocalEndpoint("http://127.0.0.1:11434/v1");
    expect(res.reachable).toBe(true);
    expect(res.modelsCount).toBe(1);
    expect(mocks.fetchWithSsrf).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:11434/api/tags",
      expect.any(Object),
    );
  });

  it("reports unreachable cleanly on connection refused", async () => {
    mocks.fetchWithSsrf.mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:1234"));
    const res = await probeLocalEndpoint("http://127.0.0.1:1234/v1");
    expect(res.reachable).toBe(false);
    expect(res.error).toContain("ECONNREFUSED");
  });
});

describe("extractCapabilities — runtime context precedence & max_tokens separation", () => {
  it("prioritizes loaded_context_length over architectural max_context_length", () => {
    const caps = extractCapabilities({
      id: "qwen2.5-coder",
      loaded_context_length: 16384,
      max_context_length: 131072,
      max_position_embeddings: 131072,
    });
    expect(caps.contextWindow).toBe(16384);
  });

  it("extracts vLLM max_model_len and llama.cpp default_generation_settings.n_ctx", () => {
    expect(extractCapabilities({ max_model_len: 65536 }).contextWindow).toBe(65536);
    expect(
      extractCapabilities({ default_generation_settings: { n_ctx: 24576 }, meta: { n_ctx_train: 131072 } })
        .contextWindow,
    ).toBe(24576);
  });

  it("does not misclassify max_tokens (output cap) as contextWindow", () => {
    const caps = extractCapabilities({ id: "open-model", max_tokens: 4096 });
    expect(caps.contextWindow).toBeUndefined();
    expect(caps.maxOutput).toBe(4096);
  });
});

describe("Local runtime extractors (/api/ps, LM Studio /api/v0/models, llama.cpp /props)", () => {
  it("extracts live Ollama running context lengths from /api/ps", () => {
    const map = extractOllamaRunningContextWindows({
      models: [
        { name: "qwen2.5-coder:7b", model: "qwen2.5-coder:7b", context_length: 32768 },
        { name: "llama3.2:latest", context_length: 8192 },
      ],
    });
    expect(map.get("qwen2.5-coder:7b")).toBe(32768);
    expect(map.get("llama3.2:latest")).toBe(8192);
  });

  it("extracts LM Studio loaded_context_length and max_context_length from v0 and v1 payloads", () => {
    const v0 = extractLmStudioContextWindows({
      data: [
        { id: "loaded-model", state: "loaded", loaded_context_length: 16384, max_context_length: 131072 },
        { id: "idle-model", state: "not-loaded", max_context_length: 65536 },
      ],
    });
    expect(v0.get("loaded-model")).toEqual({
      contextWindow: 16384,
      loadedContextWindow: 16384,
      maxContextWindow: 131072,
      isLoaded: true,
    });
    expect(v0.get("idle-model")).toEqual({
      contextWindow: 65536,
      loadedContextWindow: undefined,
      maxContextWindow: 65536,
      isLoaded: false,
    });

    const v1 = extractLmStudioContextWindows({
      models: [
        {
          key: "qwen3-8b",
          max_context_length: 40960,
          loaded_instances: [{ id: "inst-1", config: { context_length: 12288 } }],
        },
      ],
    });
    expect(v1.get("qwen3-8b")?.contextWindow).toBe(12288);
    expect(v1.get("qwen3-8b")?.isLoaded).toBe(true);
  });

  it("extracts llama.cpp /props n_ctx", () => {
    expect(
      extractLlamaCppContextWindow({
        default_generation_settings: { n_ctx: 49152 },
        model_alias: "qwen3-32b",
      }),
    ).toEqual({ contextWindow: 49152, modelAlias: "qwen3-32b" });
  });
});

describe("resolveLocalContextWindows & probeLocalModelContextWindow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("prefers Ollama /api/ps live context over /api/show architectural max", async () => {
    mocks.fetchWithSsrf.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/ps")) {
        return {
          ok: true,
          json: async () => ({
            models: [{ name: "qwen3:8b", context_length: 32768 }],
          }),
        };
      }
      if (url.endsWith("/api/show")) {
        return {
          ok: true,
          json: async () => ({
            model_info: { "qwen3.context_length": 131072 },
          }),
        };
      }
      return { ok: false, status: 404 };
    });

    const res = await resolveLocalContextWindows({
      provider: "ollama",
      baseUrl: "http://localhost:11434/v1",
      modelIds: ["qwen3:8b", "llama3:8b"],
    });
    expect(res.get("qwen3:8b")).toEqual({
      contextWindow: 32768,
      source: "ollama_ps",
      isLoaded: true,
    });
    expect(res.get("llama3:8b")).toEqual({
      contextWindow: 131072,
      maxContextWindow: 131072,
      source: "ollama_show",
      isLoaded: false,
    });
  });

  it("probes LM Studio /api/v0/models for loaded_context_length", async () => {
    mocks.fetchWithSsrf.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/v0/models")) {
        return {
          ok: true,
          json: async () => ({
            data: [{ id: "deepseek-r1-distill", state: "loaded", loaded_context_length: 24576, max_context_length: 131072 }],
          }),
        };
      }
      return { ok: false, status: 404 };
    });

    const hit = await probeLocalModelContextWindow({
      provider: "lmstudio",
      baseUrl: "http://127.0.0.1:1234/v1",
      modelId: "deepseek-r1-distill",
    });
    expect(hit).toEqual({
      contextWindow: 24576,
      maxContextWindow: 131072,
      source: "lmstudio_v0",
      isLoaded: true,
    });
  });

  it("probes llama.cpp /props and vLLM /v1/models on custom local endpoints", async () => {
    mocks.fetchWithSsrf.mockImplementation(async (url: string) => {
      if (url.endsWith("/props")) {
        return {
          ok: true,
          json: async () => ({ default_generation_settings: { n_ctx: 16384 } }),
        };
      }
      return { ok: false, status: 404 };
    });

    const llamaCppHit = await probeLocalModelContextWindow({
      provider: "custom:llamacpp",
      baseUrl: "http://127.0.0.1:8080/v1",
      modelId: "local-gguf",
    });
    expect(llamaCppHit).toEqual({
      contextWindow: 16384,
      source: "llamacpp_props",
      isLoaded: true,
    });

    mocks.fetchWithSsrf.mockImplementation(async (url: string) => {
      if (url.endsWith("/v1/models")) {
        return {
          ok: true,
          json: async () => ({ data: [{ id: "vllm-qwen", max_model_len: 65536 }] }),
        };
      }
      return { ok: false, status: 404 };
    });

    const vllmHit = await probeLocalModelContextWindow({
      provider: "custom:vllm",
      baseUrl: "http://localhost:8000/v1",
      modelId: "vllm-qwen",
    });
    expect(vllmHit).toEqual({
      contextWindow: 65536,
      source: "models_endpoint",
      isLoaded: true,
    });
  });
});
