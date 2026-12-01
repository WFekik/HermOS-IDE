import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  startCopilotDeviceFlow: vi.fn(),
  pollCopilotDeviceFlow: vi.fn(),
  exchangeCopilotToken: vi.fn(),
  upsert: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

vi.mock("@/lib/encryption", () => ({
  encrypt: vi.fn((val: string) => `enc:${val}`),
}));

vi.mock("@/lib/db", () => ({
  db: {
    providerKey: {
      upsert: (...args: unknown[]) => mocks.upsert(...args),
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

vi.mock("@/lib/ai/copilot-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/ai/copilot-auth")>("@/lib/ai/copilot-auth");
  return {
    ...actual,
    startCopilotDeviceFlow: (...args: unknown[]) => mocks.startCopilotDeviceFlow(...args),
    pollCopilotDeviceFlow: (...args: unknown[]) => mocks.pollCopilotDeviceFlow(...args),
    exchangeCopilotToken: (...args: unknown[]) => mocks.exchangeCopilotToken(...args),
  };
});

import { POST as devicePost } from "./device/route";
import { POST as pollPost } from "./poll/route";
import { CopilotAuthError } from "@/lib/ai/copilot-auth";

describe("Copilot OAuth API routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "user-1", email: "dev@hermos.local" });
  });

  it("POST /api/providers/copilot/device initiates device flow", async () => {
    mocks.startCopilotDeviceFlow.mockResolvedValue({
      deviceCode: "dev-123",
      userCode: "WXYZ-1234",
      verificationUri: "https://github.com/login/device",
      expiresIn: 900,
      interval: 5,
    });

    const req = new NextRequest("http://localhost/api/providers/copilot/device", {
      method: "POST",
      body: JSON.stringify({}),
    });
    const res = await devicePost(req);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      deviceCode: "dev-123",
      userCode: "WXYZ-1234",
      verificationUri: "https://github.com/login/device",
    });
  });

  it("POST /api/providers/copilot/device returns 400 on invalid enterprise domain", async () => {
    mocks.startCopilotDeviceFlow.mockRejectedValue(
      new CopilotAuthError("Invalid GitHub Enterprise domain.", 400, "INVALID_ENTERPRISE_DOMAIN"),
    );

    const req = new NextRequest("http://localhost/api/providers/copilot/device", {
      method: "POST",
      body: JSON.stringify({ enterpriseDomain: "http://127.0.0.1:8080" }),
    });
    const res = await devicePost(req);
    expect(res.status).toBe(400);
  });

  it("POST /api/providers/copilot/poll relays pending state without touching DB", async () => {
    mocks.pollCopilotDeviceFlow.mockResolvedValue({ status: "pending" });

    const req = new NextRequest("http://localhost/api/providers/copilot/poll", {
      method: "POST",
      body: JSON.stringify({ deviceCode: "dev-123" }),
    });
    const res = await pollPost(req);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ status: "pending" });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("POST /api/providers/copilot/poll exchanges Copilot token, persists encrypted key, and returns masked DTO", async () => {
    mocks.pollCopilotDeviceFlow.mockResolvedValue({
      status: "authorized",
      oauthToken: "gho_secret_token_9876",
    });
    mocks.exchangeCopilotToken.mockResolvedValue({
      token: "copilot_jwt",
      expiresAt: Date.now() + 1800_000,
      apiBaseUrl: "https://copilot-api.acme.ghe.com",
    });
    mocks.upsert.mockResolvedValue({
      id: "pk-1",
      userId: "user-1",
      provider: "github-copilot",
      encryptedKey: "enc:...",
      keyHint: "9876",
      baseUrl: "https://acme.ghe.com",
      models: null,
      isActive: true,
    });

    const req = new NextRequest("http://localhost/api/providers/copilot/poll", {
      method: "POST",
      body: JSON.stringify({ deviceCode: "dev-123", enterpriseDomain: "https://acme.ghe.com/" }),
    });
    const res = await pollPost(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.status).toBe("authorized");
    expect(json.apiBaseUrl).toBe("https://copilot-api.acme.ghe.com");
    expect(json.key).toMatchObject({
      provider: "github-copilot",
      hasKey: true,
      keyHint: "••••9876",
      baseUrl: "https://acme.ghe.com",
    });
    expect(JSON.stringify(json)).not.toContain("gho_secret_token_9876");
    expect(JSON.stringify(json)).not.toContain("copilot_jwt");
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
  });

  it("POST /api/providers/copilot/poll returns 403 when Copilot subscription is missing", async () => {
    mocks.pollCopilotDeviceFlow.mockResolvedValue({
      status: "authorized",
      oauthToken: "gho_no_sub",
    });
    mocks.exchangeCopilotToken.mockRejectedValue(
      new CopilotAuthError("GitHub Copilot access is unavailable.", 403, "COPILOT_NO_SUBSCRIPTION"),
    );

    const req = new NextRequest("http://localhost/api/providers/copilot/poll", {
      method: "POST",
      body: JSON.stringify({ deviceCode: "dev-123" }),
    });
    const res = await pollPost(req);
    expect(res.status).toBe(403);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});
