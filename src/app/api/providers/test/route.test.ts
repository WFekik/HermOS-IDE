import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  resolveProviderAuth: vi.fn(),
  testProvider: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/ai/provider-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/ai/provider-auth")>("@/lib/ai/provider-auth");
  return {
    ...actual,
    resolveProviderAuth: (...args: unknown[]) => mocks.resolveProviderAuth(...args),
  };
});

vi.mock("@/lib/ai/executor", () => ({
  testProvider: (...args: unknown[]) => mocks.testProvider(...args),
}));

import { POST } from "./route";

describe("POST /api/providers/test", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "user-1" });
  });

  it("delegates resolved Copilot credentials and retries once on 401", async () => {
    const refreshAuth = vi.fn().mockResolvedValue({
      provider: "github-copilot",
      apiKey: "jwt-2",
      baseUrl: "https://api.individual.githubcopilot.com",
      modelsJson: JSON.stringify([{ id: "gpt-4o", enabled: true }]),
      row: null,
    });
    mocks.resolveProviderAuth.mockResolvedValue({
      provider: "github-copilot",
      apiKey: "jwt-1",
      baseUrl: "https://api.individual.githubcopilot.com",
      modelsJson: JSON.stringify([{ id: "gpt-4o", enabled: true }]),
      row: null,
      refreshAuth,
    });
    mocks.testProvider
      .mockResolvedValueOnce({ ok: false, error: "HTTP 401: expired" })
      .mockResolvedValueOnce({ ok: true, latencyMs: 42 });

    const req = new NextRequest("http://localhost/api/providers/test", {
      method: "POST",
      body: JSON.stringify({ provider: "github-copilot" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, latencyMs: 42 });
    expect(refreshAuth).toHaveBeenCalledTimes(1);
    expect(mocks.testProvider).toHaveBeenNthCalledWith(
      1,
      "github-copilot",
      "jwt-1",
      "https://api.individual.githubcopilot.com",
      "gpt-4o",
      { preResolved: true },
    );
    expect(mocks.testProvider).toHaveBeenNthCalledWith(
      2,
      "github-copilot",
      "jwt-2",
      "https://api.individual.githubcopilot.com",
      "gpt-4o",
      { preResolved: true },
    );
  });
});
