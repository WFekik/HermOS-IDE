import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  browserGoForward: vi.fn(),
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
    browserGoForward: (...args: unknown[]) => mocks.browserGoForward(...args),
  };
});

import { POST } from "./route";

describe("POST /api/browser/forward", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "u1", role: "user" });
    mocks.withRateLimit.mockResolvedValue(null);
  });

  it("returns 422 on failure and 200 with snapshot on success", async () => {
    mocks.browserGoForward.mockResolvedValueOnce({ ok: false, error: "No active browser session." });
    const failRes = await POST(
      new NextRequest("http://127.0.0.1:3000/api/browser/forward", { method: "POST" }),
    );
    expect(failRes.status).toBe(422);

    mocks.browserGoForward.mockResolvedValueOnce({ ok: true, snapshot: "- link" });
    const okRes = await POST(
      new NextRequest("http://127.0.0.1:3000/api/browser/forward", {
        method: "POST",
        body: JSON.stringify({ sessionKey: "sub-2" }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, snapshot: "- link" });
    expect(mocks.browserGoForward).toHaveBeenLastCalledWith("u1:sub-2");
  });
});
