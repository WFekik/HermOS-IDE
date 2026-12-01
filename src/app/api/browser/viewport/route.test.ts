import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  browserSetViewport: vi.fn(),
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
    browserSetViewport: (...args: unknown[]) => mocks.browserSetViewport(...args),
  };
});

import { POST } from "./route";

describe("POST /api/browser/viewport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "u1", role: "user" });
    mocks.withRateLimit.mockResolvedValue(null);
  });

  it("rejects out-of-range viewport dimensions with 400 and propagates 422 errors", async () => {
    const badRes = await POST(
      new NextRequest("http://127.0.0.1:3000/api/browser/viewport", {
        method: "POST",
        body: JSON.stringify({ width: 100, height: 100 }),
      }),
    );
    expect(badRes.status).toBe(400);

    mocks.browserSetViewport.mockResolvedValueOnce({ ok: false, error: "No active browser session." });
    const failRes = await POST(
      new NextRequest("http://127.0.0.1:3000/api/browser/viewport", {
        method: "POST",
        body: JSON.stringify({ width: 1280, height: 800 }),
      }),
    );
    expect(failRes.status).toBe(422);
  });

  it("updates viewport for scoped session", async () => {
    mocks.browserSetViewport.mockResolvedValueOnce({ ok: true });
    const res = await POST(
      new NextRequest("http://127.0.0.1:3000/api/browser/viewport", {
        method: "POST",
        body: JSON.stringify({ width: 1280, height: 800, deviceScaleFactor: 2, sessionKey: "tab-1" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(mocks.browserSetViewport).toHaveBeenCalledWith(
      { width: 1280, height: 800, deviceScaleFactor: 2 },
      "u1:tab-1",
    );
  });
});
