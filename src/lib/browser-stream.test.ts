import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  subscribeBrowserStream,
  sendBrowserInput,
  ensureStreamPort,
  closeBrowserStream,
  normalizeKeyboardInput,
  encodeWsTextFrame,
  encodeWsBinaryFrame,
  encodeBinaryFramePacket,
  type BrowserStreamEvent,
} from "./browser-stream";

const runBrowserCliMock = vi.hoisted(() => vi.fn());
const getBrowserSessionMock = vi.hoisted(() => vi.fn());
const syncSessionStateMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const emitBrowserConsoleMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/browser", async () => {
  const { EventEmitter } = await import("events");
  return {
    browserEvents: new EventEmitter(),
    getCleanSessionKey: (k = "default") => k.trim() || "default",
    getSessionViewport: () => ({ width: 1280, height: 800, deviceScaleFactor: 2 }),
    runBrowserCli: runBrowserCliMock,
    getBrowserSession: getBrowserSessionMock,
    syncSessionState: syncSessionStateMock,
    emitBrowserConsole: emitBrowserConsoleMock,
  };
});

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  static onSend: ((ws: FakeWebSocket, data: string) => void) | null = null;
  readyState = 0;
  sent: string[] = [];
  private listeners = new Map<string, Set<(ev: any) => void>>();
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.emit("open", {});
    });
  }
  addEventListener(type: string, fn: (ev: any) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  emit(type: string, ev: any) {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
  send(data: string) {
    this.sent.push(data);
    FakeWebSocket.onSend?.(this, data);
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", {});
  }
}

describe("browser-stream", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    FakeWebSocket.onSend = null;
    vi.stubGlobal("WebSocket", FakeWebSocket);
    runBrowserCliMock.mockReset();
    getBrowserSessionMock.mockReset();
    syncSessionStateMock.mockClear();
    emitBrowserConsoleMock.mockClear();
  });

  afterEach(() => {
    closeBrowserStream("user_stream");
    closeBrowserStream("u1:sa:1");
    closeBrowserStream("u1:sa:2");
    closeBrowserStream("u1:cancel");
    vi.unstubAllGlobals();
  });

  it("enables stream, acks frames, forwards input, and syncs url updates", async () => {
    getBrowserSessionMock.mockReturnValue({
      id: "sess-1",
      url: "http://localhost:3000",
      title: "App",
      createdAt: Date.now(),
      trust: "trusted-loopback",
      seq: 1,
    });
    runBrowserCliMock.mockImplementation(async (args: string[]) => {
      if (args[0] === "stream" && args[1] === "status") {
        return { ok: true, stdout: JSON.stringify({ enabled: false }), stderr: "" };
      }
      if (args[0] === "stream" && args[1] === "enable") {
        return { ok: true, stdout: JSON.stringify({ port: 49152 }), stderr: "" };
      }
      return { ok: true, stdout: "", stderr: "" };
    });

    const received: BrowserStreamEvent[] = [];
    const unsub = subscribeBrowserStream("user_stream", (e) => received.push(e));

    // Wait for async connect + open microtask
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = FakeWebSocket.instances[0];
    expect(ws.url).toBe("ws://127.0.0.1:49152/?pacing=ack&maxFps=0");

    ws.emit("message", {
      data: JSON.stringify({
        type: "frame",
        seq: 7,
        data: "abc123",
        metadata: { deviceWidth: 1280, deviceHeight: 720 },
      }),
    });

    expect(ws.sent).toContain(JSON.stringify({ type: "ack", seq: 7 }));
    expect(received.some((e) => e.type === "frame" && e.seq === 7)).toBe(true);

    const inputRes = await sendBrowserInput("user_stream", {
      type: "input_mouse",
      eventType: "mouseWheel",
      x: 100,
      y: 200,
      deltaX: 0,
      deltaY: 120,
    });
    expect(inputRes.ok).toBe(true);
    expect(ws.sent.some((m) => m.includes('"mouseWheel"'))).toBe(true);

    const pasteRes = await sendBrowserInput("user_stream", {
      type: "insert_text",
      text: "hello world",
    });
    expect(pasteRes.ok).toBe(true);
    expect(runBrowserCliMock).toHaveBeenCalledWith(
      ["keyboard", "inserttext", "hello world"],
      "user_stream",
    );

    unsub();
  });

  it("closes the legacy relay socket instead of broadcasting two interleaved screencasts", async () => {
    let cdpAvailable = false;
    getBrowserSessionMock.mockReturnValue({
      id: "sess-handover",
      url: "https://example.com",
      title: "Example",
      createdAt: Date.now(),
      trust: "public",
      seq: 1,
    });
    runBrowserCliMock.mockImplementation(async (args: string[]) => {
      if (args[0] === "get" && args[1] === "cdp-url") {
        return cdpAvailable
          ? { ok: true, stdout: "ws://127.0.0.1:59877/devtools/browser/b", stderr: "" }
          : { ok: false, stdout: "", stderr: "not ready" };
      }
      if (args[0] === "stream" && args[1] === "status") {
        return { ok: true, stdout: JSON.stringify({ enabled: true, port: 49160 }), stderr: "" };
      }
      return { ok: true, stdout: "", stderr: "" };
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [{
        id: "p1",
        type: "page",
        url: "https://example.com",
        webSocketDebuggerUrl: "ws://127.0.0.1:59877/devtools/page/p1",
      }],
    }));

    const unsub = subscribeBrowserStream("user_stream", () => {});
    await vi.waitFor(() =>
      expect(FakeWebSocket.instances.some((w) => w.url.includes(":49160"))).toBe(true),
    );
    const legacy = FakeWebSocket.instances.find((w) => w.url.includes(":49160"))!;

    cdpAvailable = true;
    await ensureStreamPort("user_stream");
    await vi.waitFor(() =>
      expect(FakeWebSocket.instances.some((w) => w.url.includes("/devtools/page/p1"))).toBe(true),
    );
    expect(legacy.readyState).toBe(FakeWebSocket.CLOSED);
    unsub();
  });

  it("ignores a stale CDP close event instead of rejecting the replacement socket's pending calls", async () => {
    getBrowserSessionMock.mockReturnValue({
      id: "sess-stale",
      url: "https://example.com",
      title: "Example",
      createdAt: Date.now(),
      trust: "public",
      seq: 1,
    });
    runBrowserCliMock.mockImplementation(async (args: string[]) =>
      args[0] === "get" && args[1] === "cdp-url"
        ? { ok: true, stdout: "ws://127.0.0.1:59878/devtools/browser/b", stderr: "" }
        : { ok: true, stdout: "", stderr: "" },
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [{
        id: "p2",
        type: "page",
        url: "https://example.com",
        webSocketDebuggerUrl: "ws://127.0.0.1:59878/devtools/page/p2",
      }],
    }));
    FakeWebSocket.onSend = (ws, raw) => {
      const parsed = JSON.parse(raw) as { id?: number; method?: string };
      if (typeof parsed.id === "number" && parsed.method !== "Input.dispatchKeyEvent") {
        queueMicrotask(() => ws.emit("message", { data: JSON.stringify({ id: parsed.id, result: {} }) }));
      }
    };

    const unsub = subscribeBrowserStream("user_stream", () => {});
    await vi.waitFor(() =>
      expect(FakeWebSocket.instances.some((w) => w.url.includes("/devtools/page/p2"))).toBe(true),
    );
    const stale = FakeWebSocket.instances.find((w) => w.url.includes("/devtools/page/p2"))!;
    stale.emit("close", {});

    await vi.waitFor(
      () =>
        expect(
          FakeWebSocket.instances.filter((w) => w.url.includes("/devtools/page/p2")).length,
        ).toBe(2),
      { timeout: 3000 },
    );
    const fresh = FakeWebSocket.instances.filter((w) => w.url.includes("/devtools/page/p2"))[1];

    const inputPromise = sendBrowserInput("user_stream", {
      type: "input_keyboard",
      eventType: "keyDown",
      key: "a",
      code: "KeyA",
      modifiers: 0,
    });
    await vi.waitFor(() =>
      expect(fresh.sent.some((s) => s.includes('"Input.dispatchKeyEvent"'))).toBe(true),
    );
    stale.emit("close", {});
    const call = fresh.sent
      .map((s) => JSON.parse(s) as { id: number; method: string })
      .find((m) => m.method === "Input.dispatchKeyEvent")!;
    fresh.emit("message", { data: JSON.stringify({ id: call.id, result: {} }) });
    expect(await inputPromise).toEqual({ ok: true });
    unsub();
  });

  it("selects the page matching the active session instead of the browser's default homepage", async () => {
    getBrowserSessionMock.mockReturnValue({
      id: "sess-target",
      url: "http://localhost:5173/",
      title: "Local app",
      createdAt: Date.now(),
      trust: "trusted-loopback",
      seq: 1,
    });
    runBrowserCliMock.mockImplementation(async (args: string[]) =>
      args[0] === "get" && args[1] === "cdp-url"
        ? { ok: true, stdout: "ws://127.0.0.1:59879/devtools/browser/b", stderr: "" }
        : { ok: true, stdout: "", stderr: "" },
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        {
          id: "homepage",
          type: "page",
          url: "https://www.msn.com/",
          webSocketDebuggerUrl: "ws://127.0.0.1:59879/devtools/page/homepage",
        },
        {
          id: "app",
          type: "page",
          url: "http://localhost:5173/",
          webSocketDebuggerUrl: "ws://127.0.0.1:59879/devtools/page/app",
        },
      ],
    }));

    const unsub = subscribeBrowserStream("user_stream", () => {});
    await vi.waitFor(() =>
      expect(
        FakeWebSocket.instances.some((w) => w.url.includes("/devtools/page/app")),
      ).toBe(true),
    );
    expect(FakeWebSocket.instances.some((w) => w.url.includes("/devtools/page/homepage"))).toBe(false);
    unsub();
  });

  it("never attaches the screencast to the browser's own new-tab page", async () => {
    getBrowserSessionMock.mockReturnValue({
      id: "sess-ntp",
      url: "http://localhost:5173/",
      title: "Local app",
      createdAt: Date.now(),
      trust: "trusted-loopback",
      seq: 1,
    });
    runBrowserCliMock.mockImplementation(async (args: string[]) =>
      args[0] === "get" && args[1] === "cdp-url"
        ? { ok: true, stdout: "ws://127.0.0.1:59881/devtools/browser/b", stderr: "" }
        : { ok: true, stdout: "", stderr: "" },
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        {
          id: "ntp",
          type: "page",
          url: "https://ntp.msn.com/edge/ntp?locale=fr&title=Nouvel%20onglet",
          webSocketDebuggerUrl: "ws://127.0.0.1:59881/devtools/page/ntp",
        },
        {
          id: "app",
          type: "page",
          url: "http://localhost:5173/",
          webSocketDebuggerUrl: "ws://127.0.0.1:59881/devtools/page/app",
        },
      ],
    }));

    const unsub = subscribeBrowserStream("user_stream", () => {});
    await vi.waitFor(() =>
      expect(
        FakeWebSocket.instances.some((w) => w.url.includes("/devtools/page/app")),
      ).toBe(true),
    );
    expect(FakeWebSocket.instances.some((w) => w.url.includes("/devtools/page/ntp"))).toBe(false);
    unsub();
  });

  it("does not attach the screencast to the new-tab feed when the session page is gone", async () => {
    getBrowserSessionMock.mockReturnValue({
      id: "sess-ntp-only",
      url: "http://localhost:5173/",
      title: "Local app",
      createdAt: Date.now(),
      trust: "trusted-loopback",
      seq: 1,
    });
    runBrowserCliMock.mockImplementation(async (args: string[]) =>
      args[0] === "get" && args[1] === "cdp-url"
        ? { ok: true, stdout: "ws://127.0.0.1:59882/devtools/browser/b", stderr: "" }
        : { ok: true, stdout: "", stderr: "" },
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        {
          id: "ntp",
          type: "page",
          url: "https://ntp.msn.com/edge/ntp?locale=fr&title=Nouvel%20onglet",
          webSocketDebuggerUrl: "ws://127.0.0.1:59882/devtools/page/ntp",
        },
      ],
    }));

    const unsub = subscribeBrowserStream("user_stream", () => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(FakeWebSocket.instances.some((w) => w.url.includes("/devtools/page/ntp"))).toBe(false);
    unsub();
  });

  it("does not emit a competing full-resolution screenshot while live screencast frames are flowing", async () => {
    getBrowserSessionMock.mockReturnValue({
      id: "sess-settled",
      url: "https://example.com",
      title: "Example",
      createdAt: Date.now(),
      trust: "public",
      seq: 1,
    });
    runBrowserCliMock.mockImplementation(async (args: string[]) =>
      args[0] === "get" && args[1] === "cdp-url"
        ? { ok: true, stdout: "ws://127.0.0.1:59880/devtools/browser/b", stderr: "" }
        : { ok: true, stdout: "", stderr: "" },
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [{
        id: "p3",
        type: "page",
        url: "https://example.com",
        webSocketDebuggerUrl: "ws://127.0.0.1:59880/devtools/page/p3",
      }],
    }));
    FakeWebSocket.onSend = (ws, raw) => {
      const parsed = JSON.parse(raw) as { id?: number };
      if (typeof parsed.id === "number") {
        queueMicrotask(() => ws.emit("message", { data: JSON.stringify({ id: parsed.id, result: {} }) }));
      }
    };

    const unsub = subscribeBrowserStream("user_stream", () => {});
    await vi.waitFor(() =>
      expect(FakeWebSocket.instances.some((w) => w.url.includes("/devtools/page/p3"))).toBe(true),
    );
    const cdpWs = FakeWebSocket.instances.find((w) => w.url.includes("/devtools/page/p3"))!;
    cdpWs.sent.length = 0;

    cdpWs.emit("message", {
      data: JSON.stringify({
        method: "Page.frameNavigated",
        params: { frame: { id: "f", url: "https://example.com" } },
      }),
    });
    cdpWs.emit("message", {
      data: JSON.stringify({
        method: "Page.screencastFrame",
        params: { data: "iVBORw0KGgoAAAANSUhEUg==", sessionId: 1, metadata: {} },
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(cdpWs.sent.some((s) => s.includes('"Page.captureScreenshot"'))).toBe(false);
    unsub();
  });

  it("refuses input when no browser session is active", async () => {
    getBrowserSessionMock.mockReturnValue(null);
    const res = await sendBrowserInput("user_stream", {
      type: "input_mouse",
      eventType: "mousePressed",
      x: 10,
      y: 10,
      button: "left",
    });
    expect(res.ok).toBe(false);
  });

  it("isolates simultaneous multi-session streams on separate WebSocket ports and aborts connecting socket when closed", async () => {
    getBrowserSessionMock.mockImplementation((k: string) => ({
      id: `sess-${k}`,
      url: "https://example.com",
      title: k,
      createdAt: Date.now(),
      trust: "public",
      seq: 1,
    }));
    runBrowserCliMock.mockImplementation(async (args: string[], sessionKey?: string) => {
      const port = sessionKey === "u1:sa:1" ? 49201 : sessionKey === "u1:sa:2" ? 49202 : 49203;
      if (args[0] === "stream" && args[1] === "status") {
        return { ok: true, stdout: JSON.stringify({ enabled: true, port }), stderr: "" };
      }
      return { ok: true, stdout: "", stderr: "" };
    });

    const s1: BrowserStreamEvent[] = [];
    const s2: BrowserStreamEvent[] = [];
    const unsub1 = subscribeBrowserStream("u1:sa:1", (e) => s1.push(e));
    const unsub2 = subscribeBrowserStream("u1:sa:2", (e) => s2.push(e));

    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const ws1 = FakeWebSocket.instances.find((w) => w.url.includes(":49201/"))!;
    const ws2 = FakeWebSocket.instances.find((w) => w.url.includes(":49202/"))!;
    expect(ws1).toBeDefined();
    expect(ws2).toBeDefined();

    ws1.emit("message", {
      data: JSON.stringify({ type: "frame", seq: 1, data: "f1", metadata: { deviceWidth: 1280, deviceHeight: 800 } }),
    });
    ws2.emit("message", {
      data: JSON.stringify({ type: "frame", seq: 2, data: "f2", metadata: { deviceWidth: 1280, deviceHeight: 800 } }),
    });

    expect(s1.some((e) => e.type === "frame" && e.data === "f1")).toBe(true);
    expect(s1.some((e) => e.type === "frame" && e.data === "f2")).toBe(false);
    expect(s2.some((e) => e.type === "frame" && e.data === "f2")).toBe(true);

    unsub1();
    unsub2();

    // Closing while ensureStreamPort is still pending does not leak a WebSocket
    let resolvePort!: (v: { ok: boolean; stdout: string; stderr: string }) => void;
    runBrowserCliMock.mockImplementationOnce(
      () => new Promise((r) => { resolvePort = r; }),
    );
    const beforeCount = FakeWebSocket.instances.length;
    const unsubCancel = subscribeBrowserStream("u1:cancel", () => {});
    closeBrowserStream("u1:cancel");
    resolvePort({ ok: true, stdout: JSON.stringify({ enabled: true, port: 49204 }), stderr: "" });
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeWebSocket.instances).toHaveLength(beforeCount);
    unsubCancel();
  });

  it("populates windowsVirtualKeyCode/nativeVirtualKeyCode for Backspace, Delete, arrows, and chords without stray text", async () => {
    const bsDown = normalizeKeyboardInput({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "Backspace",
      code: "Backspace",
      modifiers: 0,
    });
    expect(bsDown.windowsVirtualKeyCode).toBe(8);
    expect(bsDown.nativeVirtualKeyCode).toBe(8);
    expect(bsDown.text).toBeUndefined();
    expect(bsDown.unmodifiedText).toBeUndefined();

    const delDown = normalizeKeyboardInput({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "Delete",
      code: "Delete",
      text: "x",
      modifiers: 0,
    });
    expect(delDown.windowsVirtualKeyCode).toBe(46);
    expect(delDown.nativeVirtualKeyCode).toBe(46);
    expect(delDown.text).toBeUndefined();

    const enterDown = normalizeKeyboardInput({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "Enter",
      code: "Enter",
      modifiers: 0,
    });
    expect(enterDown.windowsVirtualKeyCode).toBe(13);
    expect(enterDown.text).toBe("\r");

    const ctrlA = normalizeKeyboardInput({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "a",
      code: "KeyA",
      text: "a",
      modifiers: 2,
    });
    expect(ctrlA.windowsVirtualKeyCode).toBe(65);
    expect(ctrlA.text).toBeUndefined();

    const arrowLeft = normalizeKeyboardInput({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "ArrowLeft",
      code: "ArrowLeft",
      modifiers: 0,
    });
    expect(arrowLeft.windowsVirtualKeyCode).toBe(37);

    getBrowserSessionMock.mockReturnValue({
      id: "sess-kbd",
      url: "https://www.google.com",
      title: "Google",
      createdAt: Date.now(),
      trust: "public",
      seq: 1,
    });
    runBrowserCliMock.mockResolvedValue({
      ok: true,
      stdout: JSON.stringify({ enabled: true, port: 49160 }),
      stderr: "",
    });
    const sentRes = await sendBrowserInput("user_stream", {
      type: "input_keyboard",
      eventType: "keyDown",
      key: "Backspace",
      code: "Backspace",
      modifiers: 0,
    });
    expect(sentRes.ok).toBe(true);
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    const lastKbd = JSON.parse(ws.sent[ws.sent.length - 1]) as Record<string, unknown>;
    expect(lastKbd).toMatchObject({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "Backspace",
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    });
    expect(lastKbd).not.toHaveProperty("text");
  });

  it("streams lossless PNG frames via direct CDP Page.startScreencast and dispatches Backspace over Input.dispatchKeyEvent", async () => {
    getBrowserSessionMock.mockReturnValue({
      id: "sess-cdp",
      url: "https://www.google.com",
      title: "Google",
      createdAt: Date.now(),
      trust: "public",
      seq: 1,
    });
    runBrowserCliMock.mockImplementation(async (args: string[]) => {
      if (args[0] === "get" && args[1] === "cdp-url") {
        return {
          ok: true,
          stdout: "ws://127.0.0.1:59876/devtools/browser/test-id",
          stderr: "",
        };
      }
      return { ok: true, stdout: "", stderr: "" };
    });

    const fetchStub = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        {
          id: "page-1",
          type: "page",
          url: "https://www.google.com",
          webSocketDebuggerUrl: "ws://127.0.0.1:59876/devtools/page/page-1",
        },
      ],
    });
    vi.stubGlobal("fetch", fetchStub);

    // Simulate CDP server ACKs for lifecycle commands while keeping Input.dispatchKeyEvent manual below.
    FakeWebSocket.onSend = (ws, raw) => {
      const parsed = JSON.parse(raw) as { id?: number; method?: string };
      if (
        typeof parsed.id === "number" &&
        parsed.method !== "Input.dispatchKeyEvent" &&
        parsed.method !== "Page.screencastFrameAck"
      ) {
        queueMicrotask(() => {
          ws.emit("message", { data: JSON.stringify({ id: parsed.id, result: {} }) });
        });
      }
    };

    const events: BrowserStreamEvent[] = [];
    const unsub = subscribeBrowserStream("user_stream", (evt) => events.push(evt));

    await vi.waitFor(() =>
      expect(
        FakeWebSocket.instances.some((w) => w.url === "ws://127.0.0.1:59876/devtools/page/page-1"),
      ).toBe(true),
    );
    const cdpWs = FakeWebSocket.instances.find(
      (w) => w.url === "ws://127.0.0.1:59876/devtools/page/page-1",
    )!;
    expect(cdpWs).toBeDefined();

    // Respond to Page.enable, Runtime.enable, Page.stopScreencast, Page.startScreencast
    await vi.waitFor(() =>
      expect(cdpWs.sent.some((raw) => raw.includes('"Page.startScreencast"'))).toBe(true),
    );
    const startCall = cdpWs.sent
      .map((s) => JSON.parse(s) as { id: number; method: string; params?: Record<string, unknown> })
      .find((m) => m.method === "Page.startScreencast");
    expect(startCall?.params).toEqual({
      format: "png",
      maxWidth: 3840,
      maxHeight: 2160,
      everyNthFrame: 1,
    });

    // Emit CDP screencastFrame -> should ack CDP and broadcast lossless PNG frame
    cdpWs.emit("message", {
      data: JSON.stringify({
        method: "Page.screencastFrame",
        params: {
          data: "iVBORw0KGgoAAAANSUhEUg==",
          sessionId: 42,
          metadata: { deviceWidth: 1000, deviceHeight: 700, pageScaleFactor: 1 },
        },
      }),
    });

    expect(
      cdpWs.sent.some(
        (s) => s.includes('"Page.screencastFrameAck"') && s.includes('"sessionId":42'),
      ),
    ).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "frame",
        data: "iVBORw0KGgoAAAANSUhEUg==",
        metadata: expect.objectContaining({ deviceWidth: 1000, deviceHeight: 700 }),
      }),
    );

    // Dispatch Backspace through sendBrowserInput -> resolves CDP call once CDP responds
    const inputPromise = sendBrowserInput("user_stream", {
      type: "input_keyboard",
      eventType: "keyDown",
      key: "Backspace",
      code: "Backspace",
      modifiers: 0,
    });
    await vi.waitFor(() =>
      expect(cdpWs.sent.some((s) => s.includes('"Input.dispatchKeyEvent"'))).toBe(true),
    );
    const kbdCall = cdpWs.sent
      .map((s) => JSON.parse(s) as { id: number; method: string; params?: Record<string, unknown> })
      .find((m) => m.method === "Input.dispatchKeyEvent");
    expect(kbdCall?.params).toMatchObject({
      type: "keyDown",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    });
    expect(kbdCall?.params).not.toHaveProperty("text");

    cdpWs.emit("message", { data: JSON.stringify({ id: kbdCall!.id, result: {} }) });
    expect(await inputPromise).toEqual({ ok: true });

    unsub();
  });

  it("encodes RFC 6455 text frames accurately across 7-bit, 16-bit, and 64-bit payload lengths", () => {
    const small = encodeWsTextFrame("hello");
    expect(small[0]).toBe(0x81);
    expect(small[1]).toBe(5);
    expect(small.subarray(2).toString("utf8")).toBe("hello");

    const mediumPayload = "a".repeat(300);
    const medium = encodeWsTextFrame(mediumPayload);
    expect(medium[0]).toBe(0x81);
    expect(medium[1]).toBe(126);
    expect(medium.readUInt16BE(2)).toBe(300);
    expect(medium.subarray(4).toString("utf8")).toBe(mediumPayload);

    const largePayload = "b".repeat(70_000);
    const large = encodeWsTextFrame(largePayload);
    expect(large[0]).toBe(0x81);
    expect(large[1]).toBe(127);
    expect(Number(large.readBigUInt64BE(2))).toBe(70_000);
    expect(large.subarray(10).length).toBe(70_000);
  });

  it("handles AltGraph printable chars, strips text from navigation keys, dispatches insert_text via CDP, auto-dismisses JS dialogs, ignores iframe URLs, and switches to target=_blank popups", async () => {
    const altGrAt = normalizeKeyboardInput({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "@",
      code: "Digit0",
      modifiers: 3, // Ctrl + Alt (AltGraph)
    });
    expect(altGrAt.text).toBe("@");
    expect(altGrAt.unmodifiedText).toBe("@");

    const esc = normalizeKeyboardInput({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "Escape",
      code: "Escape",
      text: "x",
      modifiers: 0,
    });
    expect(esc.windowsVirtualKeyCode).toBe(27);
    expect(esc.text).toBeUndefined();

    getBrowserSessionMock.mockReturnValue({
      id: "sess-cdp-ux",
      url: "https://example.com",
      title: "Example",
      createdAt: Date.now(),
      trust: "public",
      seq: 1,
    });
    runBrowserCliMock.mockImplementation(async (args: string[]) => {
      if (args[0] === "get" && args[1] === "cdp-url") {
        return {
          ok: true,
          stdout: "ws://127.0.0.1:59877/devtools/browser/test-id",
          stderr: "",
        };
      }
      return { ok: true, stdout: "", stderr: "" };
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => [
          {
            id: "page-main",
            type: "page",
            url: "https://example.com",
            webSocketDebuggerUrl: "ws://127.0.0.1:59877/devtools/page/page-main",
          },
        ],
      }),
    );

    // Build a valid 24-byte PNG header (1000x750) base64 for settled screenshot verification
    const pngHdr = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHdr, 0);
    pngHdr.writeUInt32BE(13, 8);
    pngHdr.write("IHDR", 12, "ascii");
    pngHdr.writeUInt32BE(1000, 16);
    pngHdr.writeUInt32BE(750, 20);
    const fakePngB64 = pngHdr.toString("base64");

    FakeWebSocket.onSend = (ws, raw) => {
      const parsed = JSON.parse(raw) as { id?: number; method?: string };
      if (typeof parsed.id === "number" && parsed.method !== "Page.screencastFrameAck") {
        queueMicrotask(() => {
          if (parsed.method === "Page.getFrameTree") {
            ws.emit("message", {
              data: JSON.stringify({ id: parsed.id, result: { frameTree: { frame: { id: "main-frame" } } } }),
            });
          } else if (parsed.method === "Page.captureScreenshot") {
            ws.emit("message", {
              data: JSON.stringify({ id: parsed.id, result: { data: fakePngB64 } }),
            });
          } else {
            ws.emit("message", { data: JSON.stringify({ id: parsed.id, result: {} }) });
          }
        });
      }
    };

    const events: BrowserStreamEvent[] = [];
    const unsub = subscribeBrowserStream("user_stream", (evt) => events.push(evt));

    await vi.waitFor(() =>
      expect(
        FakeWebSocket.instances.some((w) => w.url.endsWith("/devtools/page/page-main")),
      ).toBe(true),
    );
    const pageWs = FakeWebSocket.instances.find((w) => w.url.endsWith("/devtools/page/page-main"))!;
    const browserWs = FakeWebSocket.instances.find((w) => w.url.includes("/devtools/browser/"))!;

    // 1) insert_text goes over CDP Input.insertText without spawning CLI
    const insertRes = await sendBrowserInput("user_stream", {
      type: "insert_text",
      text: "pasted text",
    });
    expect(insertRes.ok).toBe(true);
    expect(pageWs.sent.some((s) => s.includes('"Input.insertText"') && s.includes("pasted text"))).toBe(true);

    // 2) JS alert auto-dismisses and emits dialog event
    pageWs.emit("message", {
      data: JSON.stringify({
        method: "Page.javascriptDialogOpening",
        params: { type: "alert", message: "Saved!", url: "https://example.com" },
      }),
    });
    expect(
      pageWs.sent.some((s) => s.includes('"Page.handleJavaScriptDialog"') && s.includes('"accept":true')),
    ).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "dialog", dialogType: "alert", message: "Saved!", handled: true }),
    );

    // 3) Child iframe navigatedWithinDocument is ignored, main frame SPA URL updates
    await vi.waitFor(() => expect(pageWs.sent.some((s) => s.includes('"Page.getFrameTree"'))).toBe(true));
    pageWs.emit("message", {
      data: JSON.stringify({
        method: "Page.navigatedWithinDocument",
        params: { frameId: "sub-iframe-1", url: "https://ads.example/embed" },
      }),
    });
    expect(events.some((e) => e.type === "url" && e.url.includes("ads.example"))).toBe(false);

    pageWs.emit("message", {
      data: JSON.stringify({
        method: "Page.navigatedWithinDocument",
        params: { frameId: "main-frame", url: "https://example.com/spa-route" },
      }),
    });
    expect(events).toContainEqual({ type: "url", url: "https://example.com/spa-route" });

    // 4) target="_blank" popup opens and attaches automatically
    browserWs.emit("message", {
      data: JSON.stringify({
        method: "Target.targetInfoChanged",
        params: {
          targetInfo: {
            targetId: "page-popup",
            type: "page",
            openerId: "page-main",
            url: "https://example.com/popup",
          },
        },
      }),
    });
    await vi.waitFor(() =>
      expect(
        FakeWebSocket.instances.some((w) => w.url.endsWith("/devtools/page/page-popup")),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(events).toContainEqual({ type: "url", url: "https://example.com/popup" }),
    );

    unsub();
  });

  it("packs binary frame packets with raw PNG bytes and binary WebSocket opcode 0x02", () => {
    const rawPng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const packet = encodeBinaryFramePacket({
      type: "frame",
      seq: 42,
      data: rawPng.toString("base64"),
      metadata: { deviceWidth: 1280, deviceHeight: 800, deviceScaleFactor: 2 },
    });
    const headerLen = packet.readUInt32BE(0);
    const header = JSON.parse(packet.subarray(4, 4 + headerLen).toString("utf8"));
    expect(header).toEqual({
      type: "frame",
      seq: 42,
      mime: "image/png",
      metadata: { deviceWidth: 1280, deviceHeight: 800, deviceScaleFactor: 2 },
    });
    expect(packet.subarray(4 + headerLen).equals(rawPng)).toBe(true);

    const wsFrame = encodeWsBinaryFrame(packet);
    expect(wsFrame[0]).toBe(0x82);
  });

  it("streams binary frames and bypasses the input promise chain for mouseWheel bursts on the relay", async () => {
    const http = (await import("node:http")).default;
    const { EventEmitter } = await import("node:events");
    let capturedUpgrade: ((req: unknown, sock: unknown, head: Buffer) => void) | null = null;
    const createServerSpy = vi.spyOn(http, "createServer").mockImplementation(() => {
      const fakeServer = new EventEmitter() as EventEmitter & {
        listen: (_port: number, _host: string, cb: () => void) => void;
        address: () => { port: number };
        close: () => void;
      };
      fakeServer.listen = (_port, _host, cb) => {
        queueMicrotask(cb);
      };
      fakeServer.address = () => ({ port: 57543 });
      fakeServer.close = () => {};
      const origOn = fakeServer.on.bind(fakeServer);
      fakeServer.on = (ev: string, fn: (...args: unknown[]) => void) => {
        if (ev === "upgrade") capturedUpgrade = fn as typeof capturedUpgrade;
        return origOn(ev, fn);
      };
      return fakeServer as unknown as ReturnType<typeof http.createServer>;
    });

    try {
      getBrowserSessionMock.mockReturnValue({
        id: "sess-binary",
        url: "https://example.com",
        title: "Example",
        createdAt: Date.now(),
        trust: "public",
        seq: 1,
      });
      runBrowserCliMock.mockImplementation(async (args: string[]) =>
        args[0] === "get" && args[1] === "cdp-url"
          ? { ok: true, stdout: "ws://127.0.0.1:59891/devtools/browser/b", stderr: "" }
          : { ok: true, stdout: "", stderr: "" },
      );
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          json: async () => [
            {
              id: "p-bin",
              type: "page",
              url: "https://example.com",
              webSocketDebuggerUrl: "ws://127.0.0.1:59891/devtools/page/p-bin",
            },
          ],
        }),
      );
      FakeWebSocket.onSend = (ws, raw) => {
        const parsed = JSON.parse(raw) as { id?: number; method?: string };
        // Deliberately hold Input.dispatchKeyEvent pending so we prove mouseWheel does NOT queue behind it.
        if (typeof parsed.id === "number" && parsed.method !== "Input.dispatchKeyEvent") {
          queueMicrotask(() => ws.emit("message", { data: JSON.stringify({ id: parsed.id, result: {} }) }));
        }
      };

      const relayPort = await ensureStreamPort("user_stream");
      expect(relayPort).toBe(57543);
      expect(capturedUpgrade).not.toBeNull();
      const cdpWs = FakeWebSocket.instances.find((w) => w.url.includes("/devtools/page/p-bin"))!;
      expect(cdpWs).toBeDefined();

      const sock = new EventEmitter() as EventEmitter & {
        destroyed: boolean;
        setNoDelay: (noDelay: boolean) => void;
        write: (data: string | Buffer) => boolean;
        destroy: () => void;
        end: (data?: Buffer) => void;
      };
      sock.destroyed = false;
      sock.setNoDelay = () => {};
      sock.destroy = () => {
        sock.destroyed = true;
      };
      sock.end = () => {
        sock.destroyed = true;
      };
      const receivedFrames: Array<{ opcode: number; payload: Buffer }> = [];
      sock.write = (data: string | Buffer) => {
        if (typeof data === "string") return true;
        const opcode = data[0] & 0x0f;
        let len = data[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          len = data.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          len = Number(data.readBigUInt64BE(2));
          off = 10;
        }
        receivedFrames.push({ opcode, payload: data.subarray(off, off + len) });
        return true;
      };

      capturedUpgrade!(
        {
          url: "/?pacing=ack&binary=1",
          headers: {
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            origin: "http://127.0.0.1:3000",
          },
        },
        sock,
        Buffer.alloc(0),
      );

      const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7]);
      cdpWs.emit("message", {
        data: JSON.stringify({
          method: "Page.screencastFrame",
          params: {
            sessionId: 1,
            data: pngBytes.toString("base64"),
            metadata: { deviceWidth: 1280, deviceHeight: 800 },
          },
        }),
      });

      const binFrame = receivedFrames.find((f) => f.opcode === 0x02)!;
      expect(binFrame).toBeDefined();
      const hLen = binFrame.payload.readUInt32BE(0);
      const hdr = JSON.parse(binFrame.payload.subarray(4, 4 + hLen).toString("utf8"));
      expect(hdr.type).toBe("frame");
      expect(hdr.mime).toBe("image/png");
      expect(binFrame.payload.subarray(4 + hLen).equals(pngBytes)).toBe(true);

      // Send an un-acked keyDown (stalls inputChain) followed by a masked mouseWheel WS frame;
      // mouseWheel must still arrive on cdpWs immediately via the synchronous fast path.
      const mask = Buffer.from([1, 2, 3, 4]);
      const sendMasked = (obj: Record<string, unknown>) => {
        const payload = Buffer.from(JSON.stringify(obj), "utf8");
        const out = Buffer.allocUnsafe(2 + 4 + payload.length);
        out[0] = 0x81;
        out[1] = 0x80 | payload.length;
        mask.copy(out, 2);
        for (let i = 0; i < payload.length; i++) out[6 + i] = payload[i] ^ mask[i & 3];
        sock.emit("data", out);
      };
      sendMasked({ type: "input_keyboard", eventType: "keyDown", key: "a", code: "KeyA" });
      sendMasked({ type: "input_mouse", eventType: "mouseWheel", x: 10, y: 20, deltaX: 0, deltaY: 120 });

      expect(cdpWs.sent.some((s) => s.includes('"mouseWheel"'))).toBe(true);
    } finally {
      createServerSpy.mockRestore();
    }
  });
});

describe("configureHighQualityScreencast", () => {
  it("sends lossless png screencast_start over daemon IPC and retries after stop when already active", async () => {
    const fs = await import("node:fs");
    const net = (await import("node:net")).default;
    const os = await import("node:os");
    const path = await import("node:path");
    const { EventEmitter } = await import("node:events");
    const { configureHighQualityScreencast } = await import("./browser-stream");

    const prevSocketDir = process.env.AGENT_BROWSER_SOCKET_DIR;
    const prevFormat = process.env.AGENT_BROWSER_STREAM_FORMAT;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermos-sc-test-"));
    const received: Array<Record<string, unknown>> = [];
    const connectedTargets: Array<unknown> = [];
    let respondAlreadyActiveOnce = true;

    const createConnSpy = vi.spyOn(net, "createConnection").mockImplementation((target: unknown) => {
      connectedTargets.push(target);
      const sock = new EventEmitter() as EventEmitter & {
        setTimeout: (ms: number) => void;
        write: (data: string) => boolean;
        destroy: () => void;
      };
      sock.setTimeout = () => {};
      sock.destroy = () => {};
      sock.write = (raw: string) => {
        const msg = JSON.parse(raw.trim()) as Record<string, unknown>;
        received.push(msg);
        queueMicrotask(() => {
          if (msg.action === "screencast_start" && respondAlreadyActiveOnce) {
            respondAlreadyActiveOnce = false;
            sock.emit(
              "data",
              Buffer.from(
                `${JSON.stringify({ id: msg.id, success: false, error: "Screencast already active" })}\n`,
              ),
            );
            return;
          }
          sock.emit("data", Buffer.from(`${JSON.stringify({ id: msg.id, success: true })}\n`));
        });
        return true;
      };
      queueMicrotask(() => sock.emit("connect"));
      return sock as unknown as ReturnType<typeof net.createConnection>;
    });

    try {
      process.env.AGENT_BROWSER_SOCKET_DIR = tempDir;
      delete process.env.AGENT_BROWSER_STREAM_FORMAT;
      fs.writeFileSync(path.join(tempDir, "sc-session.port"), "54321", "utf8");

      const ok = await configureHighQualityScreencast("sc-session", { force: true });
      expect(ok).toBe(true);
      expect(connectedTargets).toHaveLength(3);
      expect(received.map((m) => m.action)).toEqual([
        "screencast_start",
        "screencast_stop",
        "screencast_start",
      ]);
      expect(received[2]).toMatchObject({
        action: "screencast_start",
        format: "png",
        maxWidth: 3840,
        maxHeight: 2160,
        everyNthFrame: 1,
      });
      expect(received[2]).not.toHaveProperty("quality");

      expect(await configureHighQualityScreencast("../unsafe", { force: true })).toBe(false);
      expect(await configureHighQualityScreencast("missing-session", { force: true })).toBe(false);

      // Scoped session keys containing ':' map to '_' matching agent-browser CLI socket filenames
      fs.writeFileSync(path.join(tempDir, "u1_sa_1.port"), "54322", "utf8");
      const scopedOk = await configureHighQualityScreencast("u1:sa:1", { force: true });
      expect(scopedOk).toBe(true);
    } finally {
      createConnSpy.mockRestore();
      if (prevSocketDir === undefined) delete process.env.AGENT_BROWSER_SOCKET_DIR;
      else process.env.AGENT_BROWSER_SOCKET_DIR = prevSocketDir;
      if (prevFormat === undefined) delete process.env.AGENT_BROWSER_STREAM_FORMAT;
      else process.env.AGENT_BROWSER_STREAM_FORMAT = prevFormat;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
