import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  resolveProviderAuth: vi.fn(),
  fetchWithSsrf: vi.fn(),
  update: vi.fn(),
  audit: vi.fn(),
  lookupModelInRegistry: vi.fn(async () => ({})),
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
