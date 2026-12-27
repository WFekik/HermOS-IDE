import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchWithSsrf: vi.fn(),
  upsert: vi.fn(),
  encrypt: vi.fn((v: string) => `enc:${v}`),
}));

vi.mock("@/lib/ai/ssrf-fetch", () => ({
  fetchWithSsrf: (...args: unknown[]) => mocks.fetchWithSsrf(...args),
}));

vi.mock("@/lib/db", () => ({
  db: {
    providerKey: {
      upsert: (...args: unknown[]) => mocks.upsert(...args),
    },
  },
}));

vi.mock("@/lib/encryption", () => ({
  encrypt: (v: string) => mocks.encrypt(v),
}));

import {
  OPENROUTER_KEY_EXCHANGE_URL,
  OpenRouterAuthError,
  completeOpenRouterCallback,
  createOpenRouterAuthFlow,
  normalizeCallbackOrigin,
  pollOpenRouterAuthFlow,
  resetOpenRouterAuthStateForTests,
} from "./openrouter-auth";

describe("openrouter-auth PKCE", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.encrypt.mockImplementation((v: string) => `enc:${v}`);
    resetOpenRouterAuthStateForTests();
  });

  it("accepts localhost HTTP and HTTPS origins and rejects insecure remote origins", () => {
    expect(normalizeCallbackOrigin("http://localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeCallbackOrigin("http://127.0.0.1:41234")).toBe("http://127.0.0.1:41234");
    expect(normalizeCallbackOrigin("https://hermos.example.com")).toBe("https://hermos.example.com");
    expect(() => normalizeCallbackOrigin("http://evil.example.com")).toThrow(OpenRouterAuthError);
    expect(() => normalizeCallbackOrigin("https://example.com/extra")).toThrow(OpenRouterAuthError);
  });

  it("completes PKCE exchange, encrypts API key, enforces user-bound polling and replay protection", async () => {
    const flow = createOpenRouterAuthFlow("user-1", "http://localhost:3000");
    const parsed = new URL(flow.authUrl);
    expect(parsed.origin).toBe("https://openrouter.ai");
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
    expect(parsed.searchParams.get("code_challenge")).toBeTruthy();

    expect(pollOpenRouterAuthFlow("user-1", flow.state)).toEqual({ status: "pending" });
    expect(pollOpenRouterAuthFlow("other-user", flow.state)).toEqual({ status: "expired" });

    mocks.fetchWithSsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ key: "sk-or-v1-testkey1234" }),
    });
    mocks.upsert.mockResolvedValueOnce({});

    const cb = await completeOpenRouterCallback(flow.state, "auth_code_xyz");
    expect(cb).toEqual({ ok: true, userId: "user-1" });
    expect(mocks.fetchWithSsrf).toHaveBeenCalledWith(
      OPENROUTER_KEY_EXCHANGE_URL,
      expect.objectContaining({ method: "POST" }),
    );
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_provider: { userId: "user-1", provider: "openrouter" } },
        create: expect.objectContaining({ encryptedKey: "enc:sk-or-v1-testkey1234", keyHint: "1234" }),
      }),
    );

    // Replay blocked
    const replay = await completeOpenRouterCallback(flow.state, "auth_code_xyz");
    expect(replay.ok).toBe(false);

    // Polling reports authorized once and clears state
    expect(pollOpenRouterAuthFlow("user-1", flow.state)).toEqual({ status: "authorized" });
    expect(pollOpenRouterAuthFlow("user-1", flow.state)).toEqual({ status: "expired" });
  });

  it("transitions flow to error state if db upsert fails instead of hanging in exchanging", async () => {
    const flow = createOpenRouterAuthFlow("user-1", "http://localhost:3000");
    mocks.fetchWithSsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ key: "sk-or-v1-testkey1234" }),
    });
    mocks.upsert.mockRejectedValueOnce(new Error("SQLITE_BUSY"));

    const cb = await completeOpenRouterCallback(flow.state, "auth_code_xyz");
    expect(cb.ok).toBe(false);
    expect(pollOpenRouterAuthFlow("user-1", flow.state)).toEqual({
      status: "error",
      error: "Failed to save OpenRouter credentials. Please try again.",
    });
  });

  it("rejects malformed non-object exchange payloads with a terminal error state", async () => {
    for (const payload of [null, [], "not-an-object"]) {
      const flow = createOpenRouterAuthFlow("user-1", "http://localhost:3000");
      mocks.fetchWithSsrf.mockResolvedValueOnce({
        ok: true,
        json: async () => payload,
      });

      const cb = await completeOpenRouterCallback(flow.state, "auth_code_xyz");
      expect(cb).toEqual({ ok: false, error: "OpenRouter returned invalid JSON during key exchange." });
      expect(mocks.upsert).not.toHaveBeenCalled();
      expect(pollOpenRouterAuthFlow("user-1", flow.state)).toEqual({
        status: "error",
        error: "OpenRouter returned invalid JSON during key exchange.",
      });
    }
  });

  it("transitions flow to error state when credential encryption throws", async () => {
    const flow = createOpenRouterAuthFlow("user-1", "http://localhost:3000");
    mocks.fetchWithSsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ key: "sk-or-v1-testkey1234" }),
    });
    mocks.encrypt.mockImplementationOnce(() => {
      throw new Error("keychain unavailable");
    });

    const cb = await completeOpenRouterCallback(flow.state, "auth_code_xyz");
    expect(cb).toEqual({ ok: false, error: "Failed to save OpenRouter credentials. Please try again." });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(pollOpenRouterAuthFlow("user-1", flow.state)).toEqual({
      status: "error",
      error: "Failed to save OpenRouter credentials. Please try again.",
    });
  });
});
