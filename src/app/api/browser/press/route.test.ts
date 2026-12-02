import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  browserPress: vi.fn(),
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
    browserPress: (...args: unknown[]) => mocks.browserPress(...args),
  };
});

import { POST } from "./route";

describe("POST /api/browser/press", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "u1", role: "user" });
    mocks.withRateLimit.mockResolvedValue(null);
    mocks.browserPress.mockResolvedValue({ ok: true, snapshot: '- textbox "Search"' });
  });

  it("accepts Backspace, Delete, Ctrl+a, and raw Spacebar while rejecting empty whitespace", async () => {
    for (const key of ["Backspace", "Delete", "Ctrl+a", " "]) {
      const res = await POST(
        new NextRequest("http://127.0.0.1:3000/api/browser/press", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key, sessionKey: "tab-1" }),
        }),
      );
      expect(res.status).toBe(200);
      expect(mocks.browserPress).toHaveBeenCalledWith(key, "u1:tab-1");
    }

    const bad = await POST(
      new NextRequest("http://127.0.0.1:3000/api/browser/press", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "   " }),
      }),
    );
    expect(bad.status).toBe(400);
  });
});
