import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchWithSsrf: vi.fn(),
}));

vi.mock("@/lib/ai/ssrf-fetch", () => ({
  fetchWithSsrf: (...args: unknown[]) => mocks.fetchWithSsrf(...args),
}));

import {
  KILO_DEVICE_AUTH_URL,
  KiloAuthError,
  pollKiloDeviceFlow,
  resetKiloAuthStateForTests,
  startKiloDeviceFlow,
} from "./kilo-auth";

const POLL_SECRET = "WSed8HozsCHf4qWuOTd18rq-yIZ9Mo72yPa9sWJ5hEg";
const DISPLAY_CODE = "KILO-1234";

function upstreamStartBody(overrides: Record<string, unknown> = {}) {
  return {
    code: POLL_SECRET,
    user_code: DISPLAY_CODE,
    device_code: "device_code_should_not_be_exposed",
    verificationUrl: `https://kilo.ai/device?code=${DISPLAY_CODE}`,
    expiresIn: 600,
    interval: 2,
    ...overrides,
  };
}

async function startFlow(userId = "user-1") {
  mocks.fetchWithSsrf.mockResolvedValueOnce({
    ok: true,
    json: async () => upstreamStartBody(),
  });
  return startKiloDeviceFlow(userId);
}

describe("kilo-auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetKiloAuthStateForTests();
  });

  afterEach(() => {
    resetKiloAuthStateForTests();
  });

  it("initiates device flow and returns only the display user code", async () => {
    const res = await startFlow();

    expect(mocks.fetchWithSsrf).toHaveBeenCalledWith(
      KILO_DEVICE_AUTH_URL,
      expect.objectContaining({ method: "POST" }),
    );
    expect(res).toMatchObject({
      userCode: DISPLAY_CODE,
      verificationUrl: `https://kilo.ai/device?code=${DISPLAY_CODE}`,
      expiresIn: 600,
      interval: 2,
    });
    expect(res.flowId).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(JSON.stringify(res)).not.toContain(POLL_SECRET);
  });

  it("falls back to a single valid ?code= in verificationUrl when user_code is absent", async () => {
    mocks.fetchWithSsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => upstreamStartBody({ user_code: null }),
    });
    const res = await startKiloDeviceFlow("user-1");
    expect(res.userCode).toBe(DISPLAY_CODE);
  });

  it("never falls back to the poll secret for display", async () => {
    mocks.fetchWithSsrf.mockResolvedValueOnce({
      ok: true,
      json: async () =>
        upstreamStartBody({
          user_code: "",
          verificationUrl: "https://kilo.ai/device",
        }),
    });
    await expect(startKiloDeviceFlow("user-1")).rejects.toBeInstanceOf(KiloAuthError);
  });

  it("rejects non-HTTPS verificationUrl and malformed upstream JSON", async () => {
    mocks.fetchWithSsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => upstreamStartBody({ verificationUrl: "javascript:alert(1)" }),
    });
    await expect(startKiloDeviceFlow("user-1")).rejects.toBeInstanceOf(KiloAuthError);

    mocks.fetchWithSsrf.mockResolvedValueOnce({
      ok: true,
      json: async () => null,
    });
    await expect(startKiloDeviceFlow("user-1")).rejects.toBeInstanceOf(KiloAuthError);
  });

  it("polls with the server-side secret and maps upstream statuses", async () => {
    const { flowId } = await startFlow();

    mocks.fetchWithSsrf.mockResolvedValueOnce({ ok: false, status: 202 });
    expect(await pollKiloDeviceFlow("user-1", flowId)).toEqual({ status: "pending" });
    expect(mocks.fetchWithSsrf).toHaveBeenLastCalledWith(
      `${KILO_DEVICE_AUTH_URL}/${POLL_SECRET}`,
      expect.objectContaining({ method: "GET" }),
    );

    mocks.fetchWithSsrf.mockResolvedValueOnce({ ok: false, status: 403 });
    expect(await pollKiloDeviceFlow("user-1", flowId)).toEqual({ status: "denied" });
    expect(await pollKiloDeviceFlow("user-1", flowId)).toEqual({ status: "expired" });
  });

  it("returns authorized token and consumes the flow once", async () => {
    const { flowId } = await startFlow();
    mocks.fetchWithSsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: "approved", token: "kilo_tok_123", userEmail: "u@example.com" }),
    });

    expect(await pollKiloDeviceFlow("user-1", flowId)).toEqual({
      status: "authorized",
      token: "kilo_tok_123",
      userEmail: "u@example.com",
    });
    expect(await pollKiloDeviceFlow("user-1", flowId)).toEqual({ status: "expired" });
  });

  it("binds flows to the initiating user", async () => {
    const { flowId } = await startFlow("user-1");
    mocks.fetchWithSsrf.mockClear();

    expect(await pollKiloDeviceFlow("user-2", flowId)).toEqual({ status: "expired" });
    expect(mocks.fetchWithSsrf).not.toHaveBeenCalled();

    mocks.fetchWithSsrf.mockResolvedValueOnce({ ok: false, status: 202 });
    expect(await pollKiloDeviceFlow("user-1", flowId)).toEqual({ status: "pending" });
  });

  it("rejects malformed flow ids before making network calls", async () => {
    await expect(pollKiloDeviceFlow("user-1", "../evil")).rejects.toBeInstanceOf(KiloAuthError);
    expect(mocks.fetchWithSsrf).not.toHaveBeenCalled();
  });

  it("handles malformed poll JSON as an error without leaking the secret", async () => {
    const { flowId } = await startFlow();
    mocks.fetchWithSsrf.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => null,
    });
    const res = await pollKiloDeviceFlow("user-1", flowId);
    expect(res).toEqual({ status: "error", error: "Kilo returned invalid JSON while polling." });
    expect(JSON.stringify(res)).not.toContain(POLL_SECRET);
  });
});
