import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn().mockResolvedValue({ id: "u1", role: "user" }),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

const mockBrowserOpen = vi.hoisted(() => vi.fn());
const mockBrowserClick = vi.hoisted(() => vi.fn());
const mockBrowserScroll = vi.hoisted(() => vi.fn());
const mockBrowserSnapshot = vi.hoisted(() => vi.fn());
const mockSendBrowserInput = vi.hoisted(() => vi.fn());

vi.mock("@/lib/browser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/browser")>();
  return {
    ...actual,
    browserOpen: mockBrowserOpen,
    browserClick: mockBrowserClick,
    browserScroll: mockBrowserScroll,
    browserSnapshot: mockBrowserSnapshot,
  };
});

vi.mock("@/lib/browser-stream", () => ({
  sendBrowserInput: mockSendBrowserInput,
}));

import { POST as openPost } from "./route";
import { POST as clickPost } from "../click/route";
import { POST as scrollPost } from "../scroll/route";
import { GET as snapshotGet } from "../snapshot/route";
import { POST as inputPost } from "../input/route";

describe("Browser API routes error propagation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns HTTP 422 with { error } on open, click (preserving snapshot), scroll, and snapshot failures", async () => {
    mockBrowserOpen.mockResolvedValueOnce({ ok: false, error: "Blocked target." });
    const openRes = await openPost(
      new NextRequest("http://127.0.0.1:3000/api/browser/open", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "http://169.254.169.254" }),
      }),
    );
    expect(openRes.status).toBe(422);
    expect(await openRes.json()).toEqual({ error: "Blocked target." });

    mockBrowserClick.mockResolvedValueOnce({
      ok: false,
      error: "Ref missing.",
      snapshot: '- button "Retry" [@e2]',
    });
    const clickRes = await clickPost(
      new NextRequest("http://127.0.0.1:3000/api/browser/click", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: "@e1" }),
      }),
    );
    expect(clickRes.status).toBe(422);
    expect(await clickRes.json()).toEqual({
      error: "Ref missing.",
      snapshot: '- button "Retry" [@e2]',
    });

    mockBrowserScroll.mockResolvedValueOnce({ ok: false, error: "No active session." });
    const scrollRes = await scrollPost(
      new NextRequest("http://127.0.0.1:3000/api/browser/scroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ direction: "down" }),
      }),
    );
    expect(scrollRes.status).toBe(422);
    expect(await scrollRes.json()).toEqual({ error: "No active session." });

    mockBrowserSnapshot.mockResolvedValueOnce({ ok: false, error: "No active browser session." });
    const snapRes = await snapshotGet(
      new NextRequest("http://127.0.0.1:3000/api/browser/snapshot"),
    );
    expect(snapRes.status).toBe(422);
    expect(await snapRes.json()).toEqual({ error: "No active browser session." });

    mockSendBrowserInput.mockResolvedValueOnce({ ok: false, error: "Input stream not active." });
    const inputRes = await inputPost(
      new NextRequest("http://127.0.0.1:3000/api/browser/input", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "insert_text", text: "hi" }),
      }),
    );
    expect(inputRes.status).toBe(422);
    expect(await inputRes.json()).toEqual({ error: "Input stream not active." });
  });
});
