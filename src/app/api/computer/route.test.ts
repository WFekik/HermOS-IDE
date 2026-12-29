import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn(async () => ({ id: "user-1", role: "user" })),
}));
vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/computer-use-host", () => ({
  getHostComputerCapabilities: vi.fn(() => ({
    supported: true,
    os: "windows",
    backend: "Local Win32 Host",
    screenCaptureSupported: true,
    inputInjectionSupported: true,
    windowListSupported: true,
    a11ySupported: false,
    virtualCursorSupported: false,
    overrideShortcut: "Esc Esc",
    permissions: { screen: true, accessibility: false, input: true },
  })),
  getHostComputerSnapshot: vi.fn(() => ({
    sessionId: "cu-host-1",
    phase: "observing",
    mode: "ask",
    frameCount: 0,
    actionCount: 0,
  })),
  listHostComputerWindows: vi.fn(async () => []),
  startHostComputerSession: vi.fn((mode) => ({
    sessionId: "cu-host-1",
    phase: "observing",
    mode,
    frameCount: 0,
    actionCount: 0,
  })),
  pauseHostComputerSession: vi.fn(() => ({ phase: "paused_by_user", mode: "ask", frameCount: 0, actionCount: 0 })),
  stopHostComputerSession: vi.fn(() => ({ phase: "stopped", mode: "ask", frameCount: 0, actionCount: 0 })),
  captureHostComputerFrame: vi.fn(async () => ({ imageDataUrl: "data:image/png;base64,AAA=", width: 640, height: 360 })),
  executeHostComputerAction: vi.fn(async () => ({ ok: true, action: "minimize_all(2 windows)", pausedByUser: false, minimizedCount: 2 })),
}));

import { GET, POST } from "./route";
import {
  executeHostComputerAction,
  listHostComputerWindows,
  startHostComputerSession,
} from "@/lib/computer-use-host";

describe("/api/computer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns capabilities and session on GET without enumerating windows by default", async () => {
    const req = new NextRequest("http://localhost/api/computer");
    const res = await GET(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.capabilities.supported).toBe(true);
    expect(json.session.phase).toBe("observing");
    expect(json.windows).toEqual([]);
    expect(listHostComputerWindows).not.toHaveBeenCalled();
  });

  it("enumerates windows on GET when windows=1", async () => {
    vi.mocked(listHostComputerWindows).mockResolvedValueOnce([
      { id: 1, title: "Notepad", bounds: { x: 0, y: 0, width: 800, height: 600 }, focused: true },
    ]);
    const req = new NextRequest("http://localhost/api/computer?windows=1");
    const res = await GET(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(listHostComputerWindows).toHaveBeenCalledTimes(1);
    expect(json.windows).toHaveLength(1);
  });

  it("validates POST payloads and dispatches start + minimize_all", async () => {
    const badReq = new NextRequest("http://localhost/api/computer", {
      method: "POST",
      body: JSON.stringify({ op: "bogus" }),
    });
    expect((await POST(badReq)).status).toBe(400);

    const startReq = new NextRequest("http://localhost/api/computer", {
      method: "POST",
      body: JSON.stringify({ op: "start", mode: "ask" }),
    });
    expect((await POST(startReq)).status).toBe(200);
    expect(startHostComputerSession).toHaveBeenCalledWith("ask");

    const minReq = new NextRequest("http://localhost/api/computer", {
      method: "POST",
      body: JSON.stringify({ op: "action", action: { type: "minimize_all", excludeTitleContains: "HermOS" } }),
    });
    const minRes = await POST(minReq);
    expect(minRes.status).toBe(200);
    expect(executeHostComputerAction).toHaveBeenCalledWith({
      type: "minimize_all",
      excludeTitleContains: "HermOS",
    });

    const focusReq = new NextRequest("http://localhost/api/computer", {
      method: "POST",
      body: JSON.stringify({ op: "action", action: { type: "focus_window", titleContains: "Chrome" } }),
    });
    expect((await POST(focusReq)).status).toBe(200);
    expect(executeHostComputerAction).toHaveBeenCalledWith({
      type: "focus_window",
      titleContains: "Chrome",
    });

    const elClickReq = new NextRequest("http://localhost/api/computer", {
      method: "POST",
      body: JSON.stringify({ op: "action", action: { type: "click", elementId: 4 } }),
    });
    expect((await POST(elClickReq)).status).toBe(200);
    expect(executeHostComputerAction).toHaveBeenCalledWith({
      type: "click",
      elementId: 4,
    });
  });
});
