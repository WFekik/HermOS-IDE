import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => ({})),
}));
vi.mock("@/lib/tauri", () => ({
  isTauri: vi.fn(() => false),
}));
vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "@/lib/tauri";
import { apiGet, apiPost } from "@/lib/api-client";
import {
  getComputerSession,
  pauseComputerSession,
  startComputerSession,
  stopComputerSession,
} from "./computer-use";
import {
  executeHostComputerAction,
  pauseHostComputerSession,
  resolveComputerActionTarget,
  startHostComputerSession,
  stopHostComputerSession,
} from "./computer-use-host";

describe("Computer Use unified session control channel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads session state from /api/computer in Tauri mode so UI and agent share one source of truth", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(apiGet).mockResolvedValueOnce({
      session: {
        sessionId: "cu-host-7",
        phase: "observing",
        mode: "ask",
        frameCount: 2,
        actionCount: 3,
      },
    });

    const session = await getComputerSession();
    expect(apiGet).toHaveBeenCalledWith("/api/computer");
    expect(invoke).not.toHaveBeenCalledWith("computer_get_session");
    expect(session?.sessionId).toBe("cu-host-7");
    expect(session?.actionCount).toBe(3);
  });

  it("routes start/pause/stop through /api/computer and mirrors to Rust in Tauri mode", async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    vi.mocked(apiPost)
      .mockResolvedValueOnce({ session: { phase: "observing", mode: "ask", frameCount: 0, actionCount: 0 } })
      .mockResolvedValueOnce({ session: { phase: "paused_by_user", mode: "ask", frameCount: 0, actionCount: 0 } })
      .mockResolvedValueOnce({ session: { phase: "stopped", mode: "ask", frameCount: 0, actionCount: 0 } });
    vi.mocked(invoke).mockRejectedValueOnce(new Error("transient rust mirror error"));

    const started = await startComputerSession("ask");
    expect(started.phase).toBe("observing");
    expect(apiPost).toHaveBeenNthCalledWith(1, "/api/computer", { op: "start", mode: "ask" });
    expect(invoke).toHaveBeenCalledWith("computer_start_session", { mode: "ask" });

    const paused = await pauseComputerSession("Paused from floating bar.");
    expect(paused.phase).toBe("paused_by_user");
    expect(apiPost).toHaveBeenNthCalledWith(2, "/api/computer", {
      op: "pause",
      reason: "Paused from floating bar.",
    });
    expect(invoke).toHaveBeenCalledWith("computer_pause_session", {
      reason: "Paused from floating bar.",
    });

    const stopped = await stopComputerSession();
    expect(stopped.phase).toBe("stopped");
    expect(apiPost).toHaveBeenNthCalledWith(3, "/api/computer", { op: "stop" });
    expect(invoke).toHaveBeenCalledWith("computer_stop_session");
  });

  it("does not allow implicit agent actions to override user pause, stop, or observe-only mode", async () => {
    startHostComputerSession("observe");
    const obsRes = await executeHostComputerAction(
      { type: "minimize_all" },
      { allowImplicitSession: true },
    );
    expect(obsRes.ok).toBe(false);
    expect(obsRes.error).toMatch(/Observe-only/i);

    startHostComputerSession("ask");
    pauseHostComputerSession("Paused from floating bar.");
    const pausedRes = await executeHostComputerAction(
      { type: "minimize_all" },
      { allowImplicitSession: true },
    );
    expect(pausedRes.ok).toBe(false);
    expect(pausedRes.pausedByUser).toBe(true);

    stopHostComputerSession();
    const stoppedRes = await executeHostComputerAction(
      { type: "minimize_all" },
      { allowImplicitSession: true },
    );
    expect(stoppedRes.ok).toBe(false);
    expect(stoppedRes.action).toBe("blocked");
    expect(stoppedRes.session.phase).toBe("stopped");
  });

  it("resolves elementId, frame-space (incl. multi-monitor offsets), and screen coordinates safely", () => {
    const elements = [
      {
        id: 3,
        role: "Edit",
        name: "Address and search bar",
        bounds: { x: 200, y: 50, width: 600, height: 32 },
        center: { x: 500, y: 66 },
        focused: false,
        enabled: true,
        scrollable: false,
        editable: true,
      },
    ];
    const frameMeta = {
      width: 960,
      height: 540,
      displayBounds: { x: -1920, y: 0, width: 3840, height: 1080 },
    };

    expect(resolveComputerActionTarget({ elementId: 3 }, elements, frameMeta)).toEqual({
      ok: true,
      target: { x: 500, y: 66, source: "element", elementId: 3 },
    });

    const stale = resolveComputerActionTarget({ elementId: 99 }, elements, frameMeta);
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error).toMatch(/Unknown or stale elementId/);

    // Frame center maps across dual-monitor negative origin virtual desktop
    const frameMapped = resolveComputerActionTarget(
      { x: 480, y: 270, coordSpace: "frame" },
      elements,
      frameMeta,
    );
    expect(frameMapped.ok).toBe(true);
    if (frameMapped.ok) {
      expect(frameMapped.target.source).toBe("frame");
      expect(frameMapped.target.x).toBeGreaterThan(-10);
      expect(frameMapped.target.x).toBeLessThan(10);
      expect(frameMapped.target.y).toBeGreaterThan(535);
      expect(frameMapped.target.y).toBeLessThan(545);
    }

    // Missing frame metadata fails loudly
    expect(
      resolveComputerActionTarget({ x: 100, y: 100, coordSpace: "frame" }, elements, null).ok,
    ).toBe(false);

    // Default screen coordinates pass through directly
    expect(resolveComputerActionTarget({ x: 123, y: 456 }, elements, frameMeta)).toEqual({
      ok: true,
      target: { x: 123, y: 456, source: "screen" },
    });

    // Missing target fails loudly
    expect(resolveComputerActionTarget({}, elements, frameMeta).ok).toBe(false);
  });

  it("uses String.raw for WIN32_PS_SCRIPT so no raw NUL/control bytes break spawn()", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(path.join(process.cwd(), "src/lib/computer-use-host.ts"), "utf8");
    expect(src).toContain("const WIN32_PS_SCRIPT = String.raw`");
    expect(src.includes("\x00")).toBe(false);
  });
});
