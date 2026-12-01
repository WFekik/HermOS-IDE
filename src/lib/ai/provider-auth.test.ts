import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  decrypt: vi.fn(),
  exchangeCopilotToken: vi.fn(),
  invalidateCopilotToken: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    providerKey: {
      findUnique: (...args: unknown[]) => mocks.findUnique(...args),
    },
  },
}));

vi.mock("@/lib/encryption", () => ({
  decrypt: (...args: unknown[]) => mocks.decrypt(...args),
}));

vi.mock("@/lib/ai/copilot-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/ai/copilot-auth")>("@/lib/ai/copilot-auth");
  return {
    ...actual,
    exchangeCopilotToken: (...args: unknown[]) => mocks.exchangeCopilotToken(...args),
    invalidateCopilotToken: (...args: unknown[]) => mocks.invalidateCopilotToken(...args),
  };
});

import { ProviderAuthError, resolveProviderAuth } from "./provider-auth";

describe("resolveProviderAuth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resolves keyless local providers without a saved row", async () => {
    mocks.findUnique.mockResolvedValue(null);
    const auth = await resolveProviderAuth("user-1", "ollama");
    expect(auth).toMatchObject({
      provider: "ollama",
      apiKey: "",
      baseUrl: "http://localhost:11434/v1",
      row: null,
    });
  });

  it("returns null for missing BYOK keys unless throwOnError is set", async () => {
    mocks.findUnique.mockResolvedValue(null);
    await expect(resolveProviderAuth("user-1", "openai")).resolves.toBeNull();
    await expect(resolveProviderAuth("user-1", "openai", { throwOnError: true })).rejects.toThrow(
      ProviderAuthError,
    );
  });

  it("resolves standard BYOK credentials and custom endpoints", async () => {
    mocks.findUnique.mockResolvedValue({
      id: "pk-1",
      provider: "custom:vLLM",
      encryptedKey: "enc-key",
      baseUrl: "https://vllm.example.com/v1/",
      models: null,
      isActive: true,
    });
    mocks.decrypt.mockReturnValue("sk-custom");

    const auth = await resolveProviderAuth("user-1", "custom:vLLM");
    expect(auth).toMatchObject({
      provider: "custom:vLLM",
      apiKey: "sk-custom",
      baseUrl: "https://vllm.example.com/v1",
    });
  });

  it("exchanges github-copilot JSON secret and exposes 401 refreshAuth()", async () => {
    mocks.findUnique.mockResolvedValue({
      id: "pk-cop",
      provider: "github-copilot",
      encryptedKey: "enc-cop",
      baseUrl: null,
      models: "[]",
      isActive: true,
    });
    mocks.decrypt.mockReturnValue(
      JSON.stringify({ oauthToken: "ghu_123", enterpriseDomain: "acme.ghe.com" }),
    );
    mocks.exchangeCopilotToken
      .mockResolvedValueOnce({
        token: "copilot_jwt_1",
        expiresAt: Date.now() + 1800_000,
        apiBaseUrl: "https://copilot-api.acme.ghe.com",
      })
      .mockResolvedValueOnce({
        token: "copilot_jwt_2",
        expiresAt: Date.now() + 1800_000,
        apiBaseUrl: "https://copilot-api.acme.ghe.com",
      });

    const auth = await resolveProviderAuth("user-1", "github-copilot");
    expect(auth).toMatchObject({
      provider: "github-copilot",
      apiKey: "copilot_jwt_1",
      baseUrl: "https://copilot-api.acme.ghe.com",
      enterpriseDomain: "acme.ghe.com",
    });

    const refreshed = await auth?.refreshAuth?.();
    expect(mocks.invalidateCopilotToken).toHaveBeenCalledWith("ghu_123", "acme.ghe.com");
    expect(refreshed?.apiKey).toBe("copilot_jwt_2");
  });
});
