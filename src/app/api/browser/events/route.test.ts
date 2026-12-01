import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: (...args: unknown[]) => mocks.withRateLimit(...args),
  RATE_LIMITS: { chat: { capacity: 30, refillPerSec: 2 } },
}));

import { GET } from "./route";
import { emitBrowserCursor, emitBrowserActivity, emitBrowserConsole } from "@/lib/browser";

describe("GET /api/browser/events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "u1", role: "user" });
    mocks.withRateLimit.mockResolvedValue(null);
  });

  it("streams cursor, activity, and console events scoped strictly to the authenticated user", async () => {
    const ac = new AbortController();
    const res = await GET(
      new NextRequest("http://127.0.0.1:3000/api/browser/events", {
        signal: ac.signal,
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // Emit for another user (must be filtered out) and for u1 / u1:sa:1 (must arrive)
    emitBrowserCursor("u2", { action: "click", x: 10, y: 20, ts: 100 });
    emitBrowserCursor("u1:sa:1", {
      action: "click",
      x: 240,
      y: 180,
      width: 90,
      height: 32,
      label: "@e4",
      ts: 200,
    });
    emitBrowserCursor("u1", {
      action: "scroll",
      x: 640,
      y: 400,
      deltaX: 0,
      deltaY: 300,
      direction: "down",
      label: "Scroll down",
      ts: 250,
    });
    emitBrowserActivity("u1", { active: true, source: "agent", tool: "browser_click" });
    emitBrowserConsole("u1", "log line");

    const chunks: string[] = [];
    for (let i = 0; i < 4; i++) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(decoder.decode(next.value));
    }
    const text = chunks.join("");

    expect(text).not.toContain('"sessionKey":"u2"');
    expect(text).toContain('"type":"cursor"');
    expect(text).toContain('"sessionKey":"u1:sa:1"');
    expect(text).toContain('"action":"click"');
    expect(text).toContain('"x":240');
    expect(text).toContain('"y":180');
    expect(text).toContain('"label":"@e4"');
    expect(text).toContain('"action":"scroll"');
    expect(text).toContain('"direction":"down"');
    expect(text).toContain('"deltaY":300');
    expect(text).toContain('"type":"activity"');
    expect(text).toContain('"type":"console"');

    ac.abort();
  });
});
