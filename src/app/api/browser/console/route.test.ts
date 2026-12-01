import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  browserConsole: vi.fn(),
  browserErrors: vi.fn(),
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
    browserConsole: (...args: unknown[]) => mocks.browserConsole(...args),
    browserErrors: (...args: unknown[]) => mocks.browserErrors(...args),
  };
});

import { GET } from "./route";

describe("GET /api/browser/console", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "u1", role: "user" });
    mocks.withRateLimit.mockResolvedValue(null);
  });

  it("returns 422 when both console and errors fail", async () => {
    mocks.browserConsole.mockResolvedValueOnce({ ok: false, error: "No active browser session." });
    mocks.browserErrors.mockResolvedValueOnce({ ok: false, error: "No active browser session." });
    const res = await GET(new NextRequest("http://127.0.0.1:3000/api/browser/console"));
    expect(res.status).toBe(422);
  });

  it("forwards clear flag and scoped sessionKey", async () => {
    mocks.browserConsole.mockResolvedValueOnce({ ok: true, output: "log line" });
    mocks.browserErrors.mockResolvedValueOnce({ ok: true, output: "err line" });
    const res = await GET(
      new NextRequest("http://127.0.0.1:3000/api/browser/console?clear=true&sessionKey=tab2"),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, console: "log line", errors: "err line" });
    expect(mocks.browserConsole).toHaveBeenCalledWith({ clear: true }, "u1:tab2");
    expect(mocks.browserErrors).toHaveBeenCalledWith({ clear: true }, "u1:tab2");
  });
});
