import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  browserReload: vi.fn(),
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
    browserReload: (...args: unknown[]) => mocks.browserReload(...args),
  };
});

import { POST } from "./route";

describe("POST /api/browser/reload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "u1", role: "user" });
    mocks.withRateLimit.mockResolvedValue(null);
  });

  it("returns 422 on failure and 200 with snapshot + session on success", async () => {
    mocks.browserReload.mockResolvedValueOnce({ ok: false, error: "No active browser session." });
    const failRes = await POST(
      new NextRequest("http://127.0.0.1:3000/api/browser/reload", { method: "POST" }),
    );
    expect(failRes.status).toBe(422);

    const session = { id: "s1", url: "https://example.com", title: "Ex", createdAt: 1, trust: "public", seq: 2 };
    mocks.browserReload.mockResolvedValueOnce({ ok: true, snapshot: "- page", session });
    const okRes = await POST(
      new NextRequest("http://127.0.0.1:3000/api/browser/reload", {
        method: "POST",
        body: JSON.stringify({ sessionKey: "sub-3" }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, snapshot: "- page", session });
    expect(mocks.browserReload).toHaveBeenLastCalledWith("u1:sub-3");
  });
});
