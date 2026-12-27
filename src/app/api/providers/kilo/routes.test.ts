import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  startKiloDeviceFlow: vi.fn(),
  pollKiloDeviceFlow: vi.fn(),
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

vi.mock("@/lib/ai/kilo-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/ai/kilo-auth")>("@/lib/ai/kilo-auth");
  return {
    ...actual,
    startKiloDeviceFlow: (...args: unknown[]) => mocks.startKiloDeviceFlow(...args),
    pollKiloDeviceFlow: (...args: unknown[]) => mocks.pollKiloDeviceFlow(...args),
  };
});

import { POST as devicePost } from "./device/route";
import { POST as pollPost } from "./poll/route";

describe("Kilo Device Flow API routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "user-1", email: "dev@hermos.local" });
  });

  it("POST /device initiates Kilo device flow without exposing the poll secret", async () => {
    mocks.startKiloDeviceFlow.mockResolvedValue({
      flowId: "kilo_flow_1234567890123456",
      userCode: "KILO-1234",
      verificationUrl: "https://kilo.ai/device?code=KILO-1234",
      expiresIn: 600,
      interval: 3,
    });
    const req = new NextRequest("http://localhost:3000/api/providers/kilo/device", {
      method: "POST",
    });
    const res = await devicePost(req);
    expect(res.status).toBe(200);
    expect(mocks.startKiloDeviceFlow).toHaveBeenCalledWith("user-1");
    const body = await res.json();
    expect(body).toMatchObject({
      flowId: "kilo_flow_1234567890123456",
      userCode: "KILO-1234",
    });
    expect(body).not.toHaveProperty("code");
  });

  it("POST /poll returns pending and saves encrypted token when authorized", async () => {
    mocks.pollKiloDeviceFlow.mockResolvedValueOnce({ status: "pending" });
    const pendingReq = new NextRequest("http://localhost:3000/api/providers/kilo/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flowId: "kilo_flow_1234567890123456" }),
    });
    const pendingRes = await pollPost(pendingReq);
    expect(await pendingRes.json()).toEqual({ status: "pending" });
    expect(mocks.pollKiloDeviceFlow).toHaveBeenCalledWith("user-1", "kilo_flow_1234567890123456");
    expect(mocks.upsert).not.toHaveBeenCalled();

    mocks.pollKiloDeviceFlow.mockResolvedValueOnce({ status: "authorized", token: "kilo_tok_9876" });
    mocks.upsert.mockResolvedValueOnce({
      provider: "kilo",
      keyHint: "9876",
      baseUrl: null,
      models: null,
      isActive: true,
    });
    const authReq = new NextRequest("http://localhost:3000/api/providers/kilo/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ flowId: "kilo_flow_1234567890123456" }),
    });
    const authRes = await pollPost(authReq);
    expect(authRes.status).toBe(200);
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          provider: "kilo",
          encryptedKey: "enc:kilo_tok_9876",
          keyHint: "9876",
        }),
      }),
    );
    expect(mocks.audit).toHaveBeenCalledWith(
      "user-1",
      "provider_key_save",
      "provider=kilo via=device_flow",
      "127.0.0.1",
    );
  });
});
