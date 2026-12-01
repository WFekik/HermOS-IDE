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
  extractOllamaContextLength,
  probeLocalEndpoint,
  refreshProviderModels,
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
