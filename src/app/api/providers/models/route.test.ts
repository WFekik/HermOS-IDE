import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  resolveProviderAuth: vi.fn(),
  fetchWithSsrf: vi.fn(),
  update: vi.fn(),
  audit: vi.fn(),
  lookupModelInRegistry: vi.fn(async (..._args: unknown[]) => ({})),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

vi.mock("@/lib/ai/provider-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/ai/provider-auth")>("@/lib/ai/provider-auth");
  return {
    ...actual,
    resolveProviderAuth: (...args: unknown[]) => mocks.resolveProviderAuth(...args),
  };
});

vi.mock("@/lib/ai/ssrf-fetch", () => ({
  fetchWithSsrf: (...args: unknown[]) => mocks.fetchWithSsrf(...args),
}));

vi.mock("@/lib/models-dev", () => ({
  lookupModelInRegistry: (...args: unknown[]) => mocks.lookupModelInRegistry(...args),
}));

vi.mock("@/lib/db", () => ({
  db: {
    providerKey: {
      update: (...args: unknown[]) => mocks.update(...args),
      create: vi.fn(),
      findUnique: vi.fn(),
    },
  },
}));

vi.mock("@/app/api/_lib/helpers", async () => {
  const actual = await vi.importActual<typeof import("@/app/api/_lib/helpers")>("@/app/api/_lib/helpers");
  return {
    ...actual,
    audit: (...args: unknown[]) => mocks.audit(...args),
  };
});

import { POST } from "./route";
import { isResponsesRequired, clearResponsesRequired } from "@/lib/ai/provider-payloads";

describe("POST /api/providers/models (GitHub Copilot)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "user-1" });
    mocks.update.mockResolvedValue({});
  });

  it("refreshes expired Copilot JWT on 401 and extracts capabilities.limits while filtering non-chat models", async () => {
    const refreshAuth = vi.fn().mockResolvedValue({
      provider: "github-copilot",
      apiKey: "jwt-fresh",
      baseUrl: "https://api.individual.githubcopilot.com",
      row: { id: "pk-1", provider: "github-copilot", encryptedKey: "enc", baseUrl: null, models: null, isActive: true },
    });

    mocks.resolveProviderAuth.mockResolvedValue({
      provider: "github-copilot",
      apiKey: "jwt-stale",
      baseUrl: "https://api.individual.githubcopilot.com",
      refreshAuth,
      row: { id: "pk-1", provider: "github-copilot", encryptedKey: "enc", baseUrl: null, models: null, isActive: true },
    });

    mocks.fetchWithSsrf
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: async () => "token expired",
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: "claude-sonnet-4",
              capabilities: {
                type: "chat",
                limits: { max_context_window_tokens: 200000, max_output_tokens: 16384 },
              },
              policy: { state: "enabled" },
            },
            {
              id: "text-embedding-3-small",
              capabilities: { type: "embeddings" },
            },
            {
              id: "disabled-model",
              capabilities: { type: "chat" },
              policy: { state: "disabled" },
            },
          ],
        }),
      });

    const req = new NextRequest("http://localhost/api/providers/models", {
      method: "POST",
      body: JSON.stringify({ provider: "github-copilot" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(refreshAuth).toHaveBeenCalledTimes(1);
    expect(json.ok).toBe(true);
    expect(json.models).toEqual([
      expect.objectContaining({
        id: "claude-sonnet-4",
        contextWindow: 200000,
        serverContextWindow: 200000,
        maxOutput: 16384,
      }),
    ]);
  });

  it("drops Copilot decision/non-inference models and pre-marks /responses-only models", async () => {
    const baseUrl = "https://api.individual.githubcopilot.com";
    clearResponsesRequired(baseUrl, "gpt-5.4-nano");

    mocks.resolveProviderAuth.mockResolvedValue({
      provider: "github-copilot",
      apiKey: "jwt-ok",
      baseUrl,
      row: { id: "pk-1", provider: "github-copilot", encryptedKey: "enc", baseUrl: null, models: null, isActive: true },
    });

    mocks.fetchWithSsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          {
            id: "gpt-5.4-nano",
            capabilities: { type: "chat" },
            supported_endpoints: ["/responses", "ws:/responses"],
          },
          {
            id: "gpt-6-luna-decisions",
            capabilities: { type: "decisions" },
            supported_endpoints: ["/v1/decisions"],
          },
          {
            id: "microsoft-decision-1-1",
            type: "decisions",
            supported_endpoints: ["/v1/systemone"],
          },
          {
            id: "gpt-4o",
            capabilities: { type: "chat" },
            supported_endpoints: ["/chat/completions"],
          },
        ],
      }),
    });

    const req = new NextRequest("http://localhost/api/providers/models", {
      method: "POST",
      body: JSON.stringify({ provider: "github-copilot" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.models.map((m: { id: string }) => m.id)).toEqual(["gpt-5.4-nano", "gpt-4o"]);
    expect(isResponsesRequired("github-copilot", baseUrl, "gpt-5.4-nano")).toBe(true);
    expect(isResponsesRequired("github-copilot", baseUrl, "gpt-4o")).toBe(false);
  });
});

describe("POST /api/providers/models (Local runtime context detection)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "user-1" });
    mocks.update.mockResolvedValue({});
  });

  it("detects Ollama live /api/ps context_length and omits hardcoded 4096 fallback when unknown", async () => {
    mocks.resolveProviderAuth.mockResolvedValue({
      provider: "ollama",
      apiKey: "",
      baseUrl: "http://localhost:11434/v1",
      row: { id: "pk-ol", provider: "ollama", encryptedKey: "", baseUrl: null, models: null, isActive: true },
    });

    mocks.fetchWithSsrf.mockImplementation(async (url: string) => {
      if (url === "http://localhost:11434/v1/models") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: "qwen3:8b" }, { id: "mystery-local-model" }],
          }),
        };
      }
      if (url === "http://localhost:11434/api/ps") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [{ name: "qwen3:8b", context_length: 32768 }],
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const req = new NextRequest("http://localhost/api/providers/models", {
      method: "POST",
      body: JSON.stringify({ provider: "ollama" }),
    });
    const res = await POST(req);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.models).toEqual([
      expect.objectContaining({ id: "qwen3:8b", contextWindow: 32768, serverContextWindow: 32768 }),
      expect.objectContaining({ id: "mystery-local-model" }),
    ]);
    expect(json.models[1].contextWindow).toBeUndefined();
    expect(mocks.lookupModelInRegistry).toHaveBeenCalledWith(
      "mystery-local-model",
      "ollama",
      expect.objectContaining({ nonBlocking: true }),
    );
  });

  it("detects LM Studio loaded_context_length over max_context_length and never substitutes 4096", async () => {
    mocks.resolveProviderAuth.mockResolvedValue({
      provider: "lmstudio",
      apiKey: "",
      baseUrl: "http://127.0.0.1:1234/v1",
      row: { id: "pk-lms", provider: "lmstudio", encryptedKey: "", baseUrl: null, models: null, isActive: true },
    });

    mocks.fetchWithSsrf.mockImplementation(async (url: string) => {
      if (url === "http://127.0.0.1:1234/v1/models") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: "codestral-22b" }, { id: "unconfigured-model" }],
          }),
        };
      }
      if (url === "http://127.0.0.1:1234/api/v0/models") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              {
                id: "codestral-22b",
                state: "loaded",
                loaded_context_length: 24576,
                max_context_length: 32768,
              },
            ],
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const req = new NextRequest("http://localhost/api/providers/models", {
      method: "POST",
      body: JSON.stringify({ provider: "lmstudio" }),
    });
    const res = await POST(req);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.models).toEqual([
      expect.objectContaining({ id: "codestral-22b", contextWindow: 24576, serverContextWindow: 24576 }),
      expect.objectContaining({ id: "unconfigured-model" }),
    ]);
    expect(json.models[1].contextWindow).toBeUndefined();
  });
});
