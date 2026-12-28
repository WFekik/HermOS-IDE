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
  delayMs = 0,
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
  const emit = () => {
    const res = responder();
    if (res.stdout) stdout.emit("data", res.stdout);
    if (res.stderr) stderr.emit("data", res.stderr);
    child.exitCode = res.code;
    child.emit("exit", res.code, null);
    child.emit("close", res.code, null);
  };
  if (delayMs > 0) setTimeout(emit, delayMs);
  else setImmediate(emit);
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
const NATIVE = `${KEY}-n-${TARGET_ID.slice(0, 8)}`;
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
    // Native daemons live under a target-scoped session name, never the
    // owned-browser name: a reused daemon cannot drag the shell tab in.
    expect(openCalls.filter((c) => c.includes(`--cdp ${PORT}`)).every((c) => c.includes(`--session ${NATIVE}`))).toBe(true);
    expect(openCalls.some((c) => c.includes("set viewport"))).toBe(false);

    // The native pane is sized by the shell; viewport emulation over the
    // shared WebView2 is rejected by the daemon, so only local metrics update.
    spawnMock.mockClear();
    const vp = await browserSetViewport({ width: 900, height: 700 }, KEY);
    expect(vp.ok).toBe(true);
    expect(joinedCalls().some((c) => c.includes("set viewport"))).toBe(false);

    // Native navigations sync back into the session record.
    expect((await syncNativeSessionUrl(KEY, "https://example.com/next")).ok).toBe(true);
    expect(getBrowserSession(KEY)?.url).toBe("https://example.com/next");
    expect((await syncNativeSessionUrl(KEY, "file:///etc/passwd")).ok).toBe(true);
    expect(getBrowserSession(KEY)?.url).toBe("https://example.com/next");

    spawnMock.mockClear();
    expect((await unbindNativeSession(KEY)).ok).toBe(true);
    expect(isNativeAttached(KEY)).toBe(false);
    const closeCall = joinedCalls().find((c) => c.includes(" close"));
    expect(closeCall).toContain(`--session ${NATIVE}`);
  });

  it("accepts the fitted viewport before the first open on a bound pane", async () => {
    process.env.HERMOS_WEBVIEW_CDP_PORT = PORT;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => [{ id: TARGET_ID, type: "page", url: "about:blank" }],
      }),
    );
    expect((await bindNativeSession(KEY, TARGET_ID)).ok).toBe(true);
    expect(getBrowserSession(KEY)).toBeNull();
    spawnMock.mockClear();
    const vp = await browserSetViewport({ width: 660, height: 595 }, KEY);
    expect(vp.ok).toBe(true);
    expect(joinedCalls().some((c) => c.includes("set viewport"))).toBe(false);
  });

  it("aborts instead of running an unpinned CLI command when attach fails", async () => {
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
    expect((await bindNativeSession(KEY, TARGET_ID)).ok).toBe(true);

    // A failed tab switch leaves the shared daemon unpinned. Anything sent
    // next without a pin would adopt (and could navigate) the app shell.
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() =>
        (args ?? []).join(" ").includes("tab ")
          ? { code: 1, stderr: "tab_locked" }
          : { code: 0, stdout: "" },
      ),
    );
    spawnMock.mockClear();
    const opened = await browserOpen("https://example.com", KEY);
    // The request falls back to an owned browser under the plain session
    // name; it must not be sent through the shared native daemon.
    expect(opened.ok).toBe(true);
    const calls = joinedCalls();
    expect(calls.some((c) => c.includes(" close"))).toBe(false);
    expect(calls.some((c) => c.includes(" open ") && c.includes(`--session ${NATIVE}`))).toBe(
      false,
    );
    expect(isNativeAttached(KEY)).toBe(false);
  });

  it("retries the first native attach when the daemon reports a startup EOF", async () => {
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
    expect((await bindNativeSession(KEY, TARGET_ID)).ok).toBe(true);

    // Fresh daemons can answer with EOF while they bring up their socket.
    // The tab switch is idempotent, so the attach is re-sent instead of
    // failing the user's first navigation.
    let tabAttempts = 0;
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const joined = (args ?? []).join(" ");
        if (joined.includes(`tab ${TARGET_ID}`)) {
          tabAttempts++;
          if (tabAttempts === 1) {
            return {
              code: 1,
              stderr: "Invalid response: EOF while parsing a value at line 1 column 0",
            };
          }
        }
        let out = "";
        if (joined.includes("tab list")) {
          out = JSON.stringify({ data: { tabs: [{ active: true, targetId: TARGET_ID }] } });
        } else if (joined.includes("get title")) out = "Example Domain";
        else if (joined.includes("get url")) out = "https://example.com/";
        else if (joined.includes("snapshot")) out = '- link "Learn more"';
        return { code: 0, stdout: out };
      }),
    );
    spawnMock.mockClear();
    const opened = await browserOpen("https://example.com", KEY);
    expect(opened.ok).toBe(true);
    expect(tabAttempts).toBe(2);
    expect(isNativeAttached(KEY)).toBe(true);
    expect(
      joinedCalls().some(
        (c) => c.includes(`open https://example.com`) && c.includes("--pin-tab"),
      ),
    ).toBe(true);
  });

  it("waits for an in-flight pane bind before opening, instead of launching owned Chromium", async () => {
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
    // The panel fires open while bind is still releasing the owned daemon
    // (the close step is slow on Windows).
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      const joined = (args ?? []).join(" ");
      return makeMockChild(
        () => {
          let out = "";
          if (joined.includes("tab list")) {
            out = JSON.stringify({ data: { tabs: [{ active: true, targetId: TARGET_ID }] } });
          } else if (joined.includes("get title")) out = "Example Domain";
          else if (joined.includes("get url")) out = "https://example.com/";
          else if (joined.includes("snapshot")) out = '- link "Learn more"';
          return { code: 0, stdout: out };
        },
        joined.includes(" close") ? 150 : 0,
      );
    });

    const binding = bindNativeSession(KEY, TARGET_ID);
    await new Promise((r) => setTimeout(r, 20));
    const opened = await browserOpen("https://example.com", KEY);
    expect((await binding).ok).toBe(true);
    expect(opened.ok).toBe(true);
    const calls = joinedCalls();
    expect(calls.some((c) => c.includes("open about:blank"))).toBe(false);
    expect(calls.some((c) => c.includes(" open ") && c.includes("--profile"))).toBe(false);
    expect(
      calls.some((c) => c.includes("open https://example.com") && c.includes(`--cdp ${PORT}`)),
    ).toBe(true);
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

  it("verifies CDP target exists before closing an active owned session on stale bind", async () => {
    process.env.HERMOS_WEBVIEW_CDP_PORT = PORT;
    expect((await browserOpen("https://example.com", KEY)).ok).toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => [{ id: "OTHER_TARGET", type: "page", url: "https://other.example/" }],
      }),
    );
    spawnMock.mockClear();
    const stale = await bindNativeSession(KEY, TARGET_ID);
    expect(stale.ok).toBe(false);
    expect(joinedCalls().some((c) => c.includes(" close"))).toBe(false);
    expect(getBrowserSession(KEY)?.url).toBe("https://example.com/final");
  });

  it("drops stale native URL syncs while a browserOpen navigation is actively in flight", async () => {
    process.env.HERMOS_WEBVIEW_CDP_PORT = PORT;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => [{ id: TARGET_ID, type: "page", url: "https://old.example/" }],
      }),
    );
    expect((await bindNativeSession(KEY, TARGET_ID)).ok).toBe(true);

    // First open establishes session on old URL
    mockCliSuccess();
    expect((await browserOpen("https://old.example/", KEY)).ok).toBe(true);
    expect(getBrowserSession(KEY)?.url).toBe("https://example.com/final");

    // Slow second open to new URL; fire stale syncNativeSessionUrl mid-flight
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      const joined = (args ?? []).join(" ");
      return makeMockChild(
        () => {
          if (joined.includes("get url")) return { code: 0, stdout: "https://new.example/" };
          if (joined.includes("get title")) return { code: 0, stdout: "New Page" };
          if (joined.includes("snapshot")) return { code: 0, stdout: '- heading "New"' };
          return { code: 0, stdout: "" };
        },
        joined.includes("open https://new.example/") ? 80 : 0,
      );
    });
    const pendingOpen = browserOpen("https://new.example/", KEY);
    await new Promise((r) => setTimeout(r, 15));
    await syncNativeSessionUrl(KEY, "https://old.example/stale");
    expect(getBrowserSession(KEY)?.url).not.toBe("https://old.example/stale");
    const res = await pendingOpen;
    expect(res.ok).toBe(true);
    expect(getBrowserSession(KEY)?.url).toBe("https://new.example/");
  });
});
