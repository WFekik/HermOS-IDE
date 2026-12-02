import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  subscribeBrowserStream: vi.fn(),
  ensureStreamPort: vi.fn(),
  getBrowserSession: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: (...args: unknown[]) => mocks.withRateLimit(...args),
}));

vi.mock("@/lib/browser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/browser")>();
  return {
    ...actual,
    getBrowserSession: (...args: unknown[]) => mocks.getBrowserSession(...args),
  };
});

vi.mock("@/lib/browser-stream", () => ({
  subscribeBrowserStream: (...args: unknown[]) => mocks.subscribeBrowserStream(...args),
  ensureStreamPort: (...args: unknown[]) => mocks.ensureStreamPort(...args),
}));

import { GET } from "./route";

describe("GET /api/browser/stream", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "u1", role: "user" });
    mocks.withRateLimit.mockResolvedValue(null);
  });

  it("returns 401 when unauthenticated", async () => {
    mocks.requireUser.mockRejectedValueOnce(new Error("Unauthorized"));
    const res = await GET(new NextRequest("http://127.0.0.1:3000/api/browser/stream"));
    expect(res.status).toBe(401);
  });

  it("streams browser events and cleans up on abort", async () => {
    const unsub = vi.fn();
    let emit: ((evt: unknown) => void) | null = null;
    mocks.subscribeBrowserStream.mockImplementation((_key, send) => {
      emit = send;
      return unsub;
    });

    const ac = new AbortController();
    const res = await GET(
      new NextRequest("http://127.0.0.1:3000/api/browser/stream?sessionKey=sa:1", {
        signal: ac.signal,
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(mocks.subscribeBrowserStream).toHaveBeenCalledWith("u1:sa:1", expect.any(Function));

    emit!({ type: "frame", data: "abc" });
    const reader = res.body!.getReader();
    const chunk = await reader.read();
    expect(new TextDecoder().decode(chunk.value)).toContain('"type":"frame"');

    ac.abort();
    expect(unsub).toHaveBeenCalledTimes(1);
  });

  it("returns direct loopback WebSocket info when mode=info for an active session and supports upgrade=1", async () => {
    mocks.getBrowserSession.mockReturnValue({ id: "s1" });
    mocks.ensureStreamPort.mockResolvedValue(49155);

    const res = await GET(new NextRequest("http://127.0.0.1:3000/api/browser/stream?mode=info&sessionKey=tab-1"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      port: 49155,
      wsUrl: "ws://127.0.0.1:49155/?pacing=ack&maxFps=0",
      format: "png",
    });
    expect(mocks.ensureStreamPort).toHaveBeenCalledWith("u1:tab-1");

    const upgradeRes = await GET(
      new NextRequest("http://127.0.0.1:3000/api/browser/stream?mode=info&upgrade=1&sessionKey=tab-1"),
    );
    expect(upgradeRes.status).toBe(200);
    expect(mocks.ensureStreamPort).toHaveBeenCalledWith("u1:tab-1", { forceConfig: true });
  });

  it("returns 404 when mode=info is requested without an active session", async () => {
    mocks.getBrowserSession.mockReturnValue(undefined);
    const res = await GET(new NextRequest("http://127.0.0.1:3000/api/browser/stream?mode=info"));
    expect(res.status).toBe(404);
  });
});
