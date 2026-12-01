import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  providerKeyFindMany: vi.fn(),
  conversationFindMany: vi.fn(),
  conversationFindUnique: vi.fn(),
  resolveProviderAuth: vi.fn(),
  fetchWithSsrf: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/rate-limit", async () => {
  const actual = await vi.importActual<typeof import("@/lib/rate-limit")>("@/lib/rate-limit");
  return {
    ...actual,
    withRateLimit: vi.fn().mockResolvedValue(null),
  };
});

vi.mock("@/lib/db", () => ({
  db: {
    providerKey: {
      findMany: (...args: unknown[]) => mocks.providerKeyFindMany(...args),
    },
    conversation: {
      findMany: (...args: unknown[]) => mocks.conversationFindMany(...args),
      findUnique: (...args: unknown[]) => mocks.conversationFindUnique(...args),
    },
  },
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

import { POST } from "./route";
import { ProviderAuthError } from "@/lib/ai/provider-auth";

describe("POST /api/workspace/inline-edit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "user-1" });
    mocks.providerKeyFindMany.mockResolvedValue([]);
    mocks.conversationFindMany.mockResolvedValue([]);
  });

  it("returns 400 NO_PROVIDER instead of silent 200 when no provider is configured", async () => {
    const req = new NextRequest("http://localhost/api/workspace/inline-edit", {
      method: "POST",
      body: JSON.stringify({
        path: "src/app.ts",
        instruction: "Add jsdoc comment",
        code: "export const x = 1;",
      }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ code: "NO_PROVIDER" });
  });

  it("uses user's most recent active conversation provider dynamically rather than static order", async () => {
    mocks.providerKeyFindMany.mockResolvedValue([
      { provider: "anthropic" },
      { provider: "github-copilot" },
    ]);
    mocks.conversationFindMany.mockResolvedValue([
      { provider: "github-copilot", model: "claude-sonnet-4" },
    ]);
    const refreshAuth = vi.fn().mockResolvedValue({
      provider: "github-copilot",
      apiKey: "copilot-jwt-2",
      baseUrl: "https://api.individual.githubcopilot.com",
      modelsJson: null,
      row: null,
    });
    mocks.resolveProviderAuth.mockResolvedValue({
      provider: "github-copilot",
      apiKey: "copilot-jwt-1",
      baseUrl: "https://api.individual.githubcopilot.com",
      modelsJson: null,
      row: null,
      refreshAuth,
    });

    mocks.fetchWithSsrf
      .mockResolvedValueOnce({ ok: false, status: 401, text: async () => "expired" })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: "```ts\nexport const x = 2;\n```" } }],
          }),
      });

    const req = new NextRequest("http://localhost/api/workspace/inline-edit", {
      method: "POST",
      body: JSON.stringify({
        path: "src/app.ts",
        instruction: "Update x to 2",
        code: "export const x = 1;",
      }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      modifiedCode: "export const x = 2;",
    });
    expect(mocks.resolveProviderAuth).toHaveBeenCalledWith("user-1", "github-copilot", { throwOnError: true });
    expect(refreshAuth).toHaveBeenCalledTimes(1);
    const [, firstInit] = mocks.fetchWithSsrf.mock.calls[0];
    expect(firstInit.headers["X-Initiator"]).toBe("agent");
  });

  it("respects explicit provider/model override and surfaces real HTTP error on upstream failure", async () => {
    mocks.resolveProviderAuth.mockResolvedValue({
      provider: "openai",
      apiKey: "sk-test",
      baseUrl: "https://api.openai.com/v1",
      modelsJson: JSON.stringify([{ id: "gpt-4o", enabled: true }]),
      row: null,
    });
    mocks.fetchWithSsrf.mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => JSON.stringify({ error: { message: "Rate limit hit" } }),
    });

    const req = new NextRequest("http://localhost/api/workspace/inline-edit", {
      method: "POST",
      body: JSON.stringify({
        path: "src/app.ts",
        instruction: "Refactor",
        code: "export const x = 1;",
        provider: "openai",
        model: "gpt-4o",
      }),
    });
    const res = await POST(req);
    expect(res.status).toBe(429);
    await expect(res.json()).resolves.toMatchObject({ code: "UPSTREAM_ERROR" });
  });

  it("propagates ProviderAuthError status cleanly", async () => {
    mocks.resolveProviderAuth.mockRejectedValue(
      new ProviderAuthError("No API key saved for OpenAI.", 401, "NO_API_KEY"),
    );

    const req = new NextRequest("http://localhost/api/workspace/inline-edit", {
      method: "POST",
      body: JSON.stringify({
        path: "src/app.ts",
        instruction: "Refactor",
        code: "export const x = 1;",
        provider: "openai",
      }),
    });
    const res = await POST(req);
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ code: "NO_API_KEY" });
  });

  it("rejects NUL bytes in path and oversized code/fullContent payloads", async () => {
    const nulReq = new NextRequest("http://localhost/api/workspace/inline-edit", {
      method: "POST",
      body: JSON.stringify({
        path: "src/app.ts\u0000.txt",
        instruction: "Refactor",
        code: "export const x = 1;",
      }),
    });
    expect((await POST(nulReq)).status).toBe(400);

    const bigCodeReq = new NextRequest("http://localhost/api/workspace/inline-edit", {
      method: "POST",
      body: JSON.stringify({
        path: "src/app.ts",
        instruction: "Refactor",
        code: "a".repeat(100_001),
      }),
    });
    expect((await POST(bigCodeReq)).status).toBe(400);

    const bigFullReq = new NextRequest("http://localhost/api/workspace/inline-edit", {
      method: "POST",
      body: JSON.stringify({
        path: "src/app.ts",
        instruction: "Refactor",
        code: "const x = 1;",
        fullContent: "a".repeat(1_000_001),
      }),
    });
    expect((await POST(bigFullReq)).status).toBe(400);
  });
});
