import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import {
  bindNativeSession,
  browserClose,
  browserOpen,
  browserSetViewport,
  emitBrowserCursor,
  getBrowserSession,
  getNativeBindingTargetId,
  getNativeCdpPort,
  isNativeAttached,
  parseNativeCdpPort,
  syncNativeSessionUrl,
  unbindNativeSession,
} from "./browser";

// Same CLI transport mock as browser.test.ts: exercise attach paths without
// spawning a real browser.
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("child_process", () => ({
  execFile: vi.fn(),
  spawn: spawnMock,
}));

const mockCheckUrlHost = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ssrf", async () => {
  const actual = await vi.importActual<typeof import("@/lib/ssrf")>("@/lib/ssrf");
  return { ...actual, checkUrlHost: mockCheckUrlHost };
});

function makeMockChild(
  responder: () => { code: number; stdout?: string; stderr?: string },
) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { destroy: ReturnType<typeof vi.fn> };
    stderr: EventEmitter & { destroy: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
    exitCode: number | null;
  };
  const stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = vi.fn();
  child.killed = false;
  child.exitCode = null;
  setImmediate(() => {
    const res = responder();
    if (res.stdout) stdout.emit("data", res.stdout);
    if (res.stderr) stderr.emit("data", res.stderr);
    child.exitCode = res.code;
    child.emit("exit", res.code, null);
    child.emit("close", res.code, null);
  });
  return child;
}

function mockCliSuccess() {
  spawnMock.mockImplementation((_cmd: string, args: string[]) =>
    makeMockChild(() => {
      const joined = (args ?? []).join(" ");
      let out = "";
      if (joined.includes("tab list")) {
        out = JSON.stringify({ data: { tabs: [{ active: true, targetId: TARGET_ID }] } });
      } else if (joined.includes("get title")) out = "Mock Page Title";
      else if (joined.includes("get url")) out = "https://example.com/final";
      else if (joined.includes("snapshot")) out = '- link "Example Domain"';
      return { code: 0, stdout: out };
    }),
  );
}

function joinedCalls(): string[] {
  return spawnMock.mock.calls.map((c: unknown[]) => (c[1] as string[]).join(" "));
}

const KEY = "user_native_attach";
const TARGET_ID = "ABCDEF0123456789ABCDEF0123456789";
const PORT = "9333";

describe("native browser attach", () => {
  beforeEach(async () => {
    delete process.env.HERMOS_WEBVIEW_CDP_PORT;
    spawnMock.mockReset();
    mockCliSuccess();
    mockCheckUrlHost.mockReset();
    mockCheckUrlHost.mockResolvedValue(null);
    await browserClose(KEY).catch(() => {});
  });

  afterEach(async () => {
    delete process.env.HERMOS_WEBVIEW_CDP_PORT;
    vi.unstubAllGlobals();
    await browserClose(KEY).catch(() => {});
  });

  it("parses and validates the injected CDP port", () => {
    expect(parseNativeCdpPort("9222")).toBe(9222);
    expect(parseNativeCdpPort("0")).toBeNull();
    expect(parseNativeCdpPort("70000")).toBeNull();
    expect(parseNativeCdpPort("abc")).toBeNull();
    expect(parseNativeCdpPort(undefined)).toBeNull();
    expect(getNativeCdpPort()).toBeNull();
    process.env.HERMOS_WEBVIEW_CDP_PORT = PORT;
    expect(getNativeCdpPort()).toBe(9333);
  });

  it("refuses to bind without a CDP port or with a stale target", async () => {
    const noPort = await bindNativeSession(KEY, TARGET_ID);
    expect(noPort.ok).toBe(false);

    process.env.HERMOS_WEBVIEW_CDP_PORT = PORT;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => [{ id: "OTHER", type: "page", url: "https://x.example/" }],
      }),
    );
    const stale = await bindNativeSession(KEY, TARGET_ID);
    expect(stale.ok).toBe(false);
    expect(isNativeAttached(KEY)).toBe(false);
  });

  it("binds, pins, and drives the visible page without launching Chromium", async () => {
    process.env.HERMOS_WEBVIEW_CDP_PORT = PORT;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => [
          { id: "SHELL", type: "page", url: "http://127.0.0.1:3000/?v=1.2.0" },
          { id: TARGET_ID, type: "page", url: "about:blank" },
        ],
      }),
    );

    const bind = await bindNativeSession(KEY, TARGET_ID);
    expect(bind.ok).toBe(true);
    expect(isNativeAttached(KEY)).toBe(true);
    expect(getNativeBindingTargetId(KEY)).toBe(TARGET_ID);

    // Lazy attach: binding alone must not touch the page over CDP.
    expect(joinedCalls().some((c) => c.includes(`tab ${TARGET_ID}`))).toBe(false);
    expect(joinedCalls().some((c) => c.includes("--pin-tab"))).toBe(false);

    spawnMock.mockClear();
    const opened = await browserOpen("https://example.com", KEY);
    expect(opened.ok).toBe(true);
    const openCalls = joinedCalls();
    // Attached open: no owned-Chromium launch, no profile, CDP + pin injected.
    expect(openCalls.some((c) => c.includes("open about:blank"))).toBe(false);
    expect(openCalls.some((c) => c.includes("--profile"))).toBe(false);
    expect(openCalls.some((c) => c.includes(`--cdp ${PORT}`) && c.includes("--pin-tab"))).toBe(
      true,
    );
    // First agent action pins lazily: unpinned tab switch, then pinned calls.
    const tabCall = openCalls.find((c) => c.includes(`tab ${TARGET_ID}`));
    expect(tabCall).toBeTruthy();
    expect(tabCall).toContain(`--cdp ${PORT}`);
    expect(tabCall).not.toContain("--pin-tab");
    expect(openCalls.some((c) => c.includes("set viewport"))).toBe(false);

    // Viewport emulation must never override the real native window size.
    spawnMock.mockClear();
    const vp = await browserSetViewport({ width: 900, height: 700 }, KEY);
    expect(vp.ok).toBe(true);
    expect(spawnMock).not.toHaveBeenCalled();

    // Native navigations sync back into the session record.
    expect((await syncNativeSessionUrl(KEY, "https://example.com/next")).ok).toBe(true);
    expect(getBrowserSession(KEY)?.url).toBe("https://example.com/next");
    expect((await syncNativeSessionUrl(KEY, "file:///etc/passwd")).ok).toBe(true);
    expect(getBrowserSession(KEY)?.url).toBe("https://example.com/next");

    expect((await unbindNativeSession(KEY)).ok).toBe(true);
    expect(isNativeAttached(KEY)).toBe(false);
  });

  it("binds via an explicit port override when the env port is absent (tauri dev)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => [{ id: TARGET_ID, type: "page", url: "about:blank" }],
      }),
    );
    expect(getNativeCdpPort()).toBeNull();
    expect((await bindNativeSession(KEY, TARGET_ID, 9333)).ok).toBe(true);

    spawnMock.mockClear();
    const opened = await browserOpen("https://example.com", KEY);
    expect(opened.ok).toBe(true);
    expect(joinedCalls().some((c) => c.includes("--cdp 9333"))).toBe(true);
  });

  it("injects an in-page cursor ghost for native-attached sessions only", async () => {
    process.env.HERMOS_WEBVIEW_CDP_PORT = PORT;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => [{ id: TARGET_ID, type: "page", url: "about:blank" }],
      }),
    );
    expect((await bindNativeSession(KEY, TARGET_ID)).ok).toBe(true);

    spawnMock.mockClear();
    emitBrowserCursor(KEY, { action: "move", x: 120, y: 80 });
    await vi.waitFor(() => {
      expect(joinedCalls().some((c) => c.includes("__hermos_agent_cursor__"))).toBe(true);
    });
    expect(joinedCalls().some((c) => c.includes("translate(120px,80px)"))).toBe(true);

    // Clicks bypass the move throttle so the ghost never lags an action.
    spawnMock.mockClear();
    emitBrowserCursor(KEY, { action: "click", x: 120, y: 80 });
    await vi.waitFor(() => {
      expect(joinedCalls().some((c) => c.includes("__hermos_agent_cursor__"))).toBe(true);
    });

    await unbindNativeSession(KEY);
    spawnMock.mockClear();
    emitBrowserCursor(KEY, { action: "move", x: 200, y: 150 });
    await new Promise((r) => setTimeout(r, 50));
    expect(joinedCalls().some((c) => c.includes("__hermos_agent_cursor__"))).toBe(false);
  });
});
