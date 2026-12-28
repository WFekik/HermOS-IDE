import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  browserOpen,
  getBrowserSession,
  browserClose,
  browserSnapshot,
  browserClick,
  browserType,
  browserPress,
  browserScroll,
  browserDownload,
  browserWait,
  browserConsole,
  browserErrors,
  browserReload,
  browserHover,
  browserSelect,
  browserExtractText,
  syncSessionState,
  findAgentBrowserCommand,
  resolveBrowserDownloadPath,
  copyDownloadToWorkspace,
  browserEvents,
  emitBrowserActivity,
  emitBrowserCursor,
  type BrowserCursorEvent,
  resolveBrowserExecutablePath,
  buildBrowserLaunchArgs,
  getBrowserRuntimeStatus,
  getManagedBrowserDir,
  resolveScopedBrowserKey,
  listBrowserSessions,
  browserSetViewport,
  getOsDownloadsDir,
  getBrowserDownloadDir,
  sanitizeDownloadFilename,
  listBrowserDownloads,
  openBrowserDownload,
  revealBrowserDownload,
  runBrowserCli,
  beginBrowserControlScope,
  endBrowserControlScope,
  registerBrowserControl,
  isBrowserControlStopped,
  isBrowserSessionControlledByAgent,
  stopBrowserControl,
  toCliSessionName,
} from "./browser";
import path from "path";
import os from "os";
import { mkdtemp, writeFile, rm, readFile } from "fs/promises";
import { normalizeBrowserUrl } from "@/components/browser/types";
import { classifyBrowserTrust } from "./browser-trust";

import { EventEmitter } from "events";

// Mock the CLI transport so tests can exercise the full open/action paths
// without spawning a real headless browser.
const execFileMock = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("child_process", () => ({
  execFile: execFileMock,
  spawn: spawnMock,
}));

function makeMockChild(
  responder: () => { code: number; stdout?: string; stderr?: string; emitClose?: boolean },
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
    if (res.emitClose !== false) {
      child.emit("close", res.code, null);
    }
  });
  return child;
}

function makeHangingChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { destroy: ReturnType<typeof vi.fn> };
    stderr: EventEmitter & { destroy: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  child.kill = vi.fn(() => {
    setImmediate(() => {
      child.emit("exit", null, "SIGKILL");
      child.emit("close", null, "SIGKILL");
    });
  });
  return child;
}

// SSRF check would fail-closed on DNS failure for example.com in test env
// (no real DNS). Mock it to allow the test URL while keeping real SSRF
// logic for the dedicated SSRF test below.
const mockCheckUrlHost = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ssrf", async () => {
  const actual = await vi.importActual<typeof import("@/lib/ssrf")>("@/lib/ssrf");
  return {
    ...actual,
    checkUrlHost: mockCheckUrlHost,
  };
});

/** Fake agent-browser CLI results keyed by the invoked subcommand. */
function mockCliSuccess() {
  spawnMock.mockImplementation((_cmd: string, args: string[]) =>
    makeMockChild(() => {
      const joined = (args ?? []).join(" ");
      let out = "";
      if (joined.includes("get title")) out = "Mock Page Title";
      else if (joined.includes("get url")) out = "https://example.com/final";
      else if (joined.includes("snapshot")) out = '- link "Example Domain"';
      return { code: 0, stdout: out };
    }),
  );
}

describe("Browser Session Registry", () => {
  beforeEach(async () => {
    execFileMock.mockReset();
    spawnMock.mockReset();
    mockCliSuccess();
    mockCheckUrlHost.mockReset();
    // Default: allow all hosts (tests that need SSRF blocking set their own mock)
    mockCheckUrlHost.mockResolvedValue(null);
    // Clean up test sessions (bare userId keys — one shared browser per user).
    await browserClose("user_A");
    await browserClose("user_B");
    await browserClose("default");
  });

  it("returns null for nonexistent user sessions", () => {
    expect(getBrowserSession("user_A")).toBeNull();
    expect(getBrowserSession("user_B")).toBeNull();
  });

  it("rejects snapshot when no session exists for that specific user", async () => {
    const res = await browserSnapshot("user_uninitialized");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("No active browser session");
  });

  it("rejects SSRF on private/loopback address in browserOpen", async () => {
    mockCheckUrlHost.mockResolvedValue("Requests to link-local, metadata, or unspecified addresses are not allowed.");
    const res = await browserOpen("http://169.254.169.254/latest/meta-data", "user_A");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("Requests to link-local, metadata, or unspecified addresses are not allowed.");
  });

  it("rejects invalid characters in session key and sanitizes correctly", async () => {
    const res = await browserSnapshot("user:evil;rm -rf /");
    expect(res.ok).toBe(false);
  });

  it("reuses the same session object across opens instead of minting a new browser", async () => {
    mockCliSuccess();
    const first = await browserOpen("https://example.com", "user_A");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const firstSeq = first.session.seq;

    const second = await browserOpen("https://example.com/two", "user_A");
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.session.id).toBe(first.session.id);
    expect(second.session.seq).toBeGreaterThan(firstSeq);
    expect(getBrowserSession("user_A")?.id).toBe(first.session.id);
  });

  it("serializes concurrent CLI commands for the same session", async () => {
    let active = 0;
    let maxActive = 0;
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const child = makeMockChild(() => {
        const joined = (args ?? []).join(" ");
        let out = "";
        if (joined.includes("get title")) out = "Mock Page Title";
        else if (joined.includes("get url")) out = "https://example.com/final";
        else if (joined.includes("snapshot")) out = '- link "Example Domain"';
        return { code: 0, stdout: out };
      });
      child.once("close", () => {
        active -= 1;
      });
      return child;
    });

    const opened = await browserOpen("https://example.com", "user_A");
    expect(opened.ok).toBe(true);

    await Promise.all([
      browserClick("user_A", "@e1"),
      browserSnapshot("user_A"),
      browserReload("user_A"),
    ]);

    expect(maxActive).toBe(1);
  });

  it("agent tools and the panel share ONE session under the same userId key", async () => {
    mockCliSuccess();
    // Agent path opens through its session key...
    const opened = await browserOpen("https://example.com", "user_A");
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    // ...and the panel path resolves the exact same session object.
    // The session URL follows the LIVE page (post-redirect), not just the
    // requested URL — the mock CLI reports .../final as the live URL.
    const seen = getBrowserSession("user_A");
    expect(seen).not.toBeNull();
    expect(seen!.url).toBe("https://example.com/final");
    expect(seen!.title).toBe("Mock Page Title");
    expect(seen!.trust).toBe("public");
    expect(typeof seen!.seq).toBe("number");

    // Snapshot reads hit the same shared session too.
    const snap = await browserSnapshot("user_A");
    expect(snap.ok).toBe(true);

    await browserClose("user_A");
    expect(getBrowserSession("user_A")).toBeNull();
  });

  it("installs network guards as batch command strings (not stdin-JSON arrays)", async () => {
    mockCliSuccess();
    const opened = await browserOpen("https://example.com", "user_guards");
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    // Find the `batch` invocation: every route must be a single command
    // string ("network route <glob> --abort") — JSON-array argv is stdin-only
    // and would silently install nothing.
    const batchCall = spawnMock.mock.calls.find((c: unknown[]) =>
      (c[1] as string[]).includes("batch"),
    );
    expect(batchCall).toBeDefined();
    const argv = batchCall![1] as string[];
    // Host-anchored, multi-segment (`/**`) globs with explicit-port twins —
    // portless-only or single-segment patterns would fail open on
    // `host:port/...` and `/latest/meta-data/...` shapes.
    expect(argv).toContain("network route *://169.254.169.254/** --abort");
    expect(argv).toContain("network route *://169.254.169.254:*/** --abort");
    expect(argv).toContain("network route *://10.*/** --abort");
    expect(argv).toContain("network route *://172.20.*/** --abort");
    expect(argv).toContain("network route *://localhost:*/** --abort");
    expect(argv).toContain("network route *://*.localhost:*/** --abort");
    for (const a of argv) {
      expect(a.startsWith("["), `must not be a JSON array: ${a}`).toBe(false);
    }
    await browserClose("user_guards");
  });

  it("resolves native binary directly, configures stream quality 100 + 4K max bounds + HiDPI 2x viewport, and shares state via globalThis", async () => {
    mockCliSuccess();
    const cmdInfo = findAgentBrowserCommand();
    const opened = await browserOpen("https://example.com", "user_portable");
    expect(opened.ok).toBe(true);

    expect(spawnMock).toHaveBeenCalled();
    const firstCallArgs = spawnMock.mock.calls[0];
    expect(firstCallArgs[0]).toBe(cmdInfo.cmd);
    const opts = firstCallArgs[2] as { env?: Record<string, string> };
    expect(opts.env?.AGENT_BROWSER_DOWNLOAD_PATH).toBe(getBrowserDownloadDir("user_portable"));

    const viewportCall = spawnMock.mock.calls.find((c: unknown[]) => {
      const a = c[1] as string[];
      return a.includes("set") && a.includes("viewport") && a.includes("2");
    });
    expect(viewportCall).toBeDefined();

    const g = globalThis as { __hermosBrowserSessions?: Map<string, unknown>; __hermosBrowserEvents?: unknown };
    expect(g.__hermosBrowserSessions?.has("user_portable")).toBe(true);
    expect(g.__hermosBrowserEvents).toBe(browserEvents);

    await browserClose("user_portable");
  });
});

describe("Browser session target hijack recovery", () => {
  const MSN_NTP = "https://ntp.msn.com/edge/ntp?locale=fr&title=Nouvel%20onglet";
  const APP_URL = "http://localhost:5173/";

  /**
   * Emulates a browser whose tab binding was lost: the daemon rebinds the
   * session to the engine's own new-tab page (Edge opens it after a crash).
   */
  function mockReloadedBrowser(state: { url: string; calls: string[]; failOpen?: boolean }) {
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const argv = args ?? [];
        const joined = argv.join(" ");
        state.calls.push(joined);
        const openIdx = argv.indexOf("open");
        if (openIdx >= 0) {
          if (state.failOpen) return { code: 1, stderr: "browser is gone" };
          const target = argv[openIdx + 1] ?? "";
          if (target && !target.startsWith("--")) state.url = target;
          return { code: 0, stdout: "✓ Opened" };
        }
        if (joined.includes("get url")) return { code: 0, stdout: state.url };
        if (joined.includes("get title")) {
          return {
            code: 0,
            stdout: state.url.includes("ntp.msn.com") ? "Nouvel onglet" : "Todo App",
          };
        }
        if (joined.includes("snapshot")) {
          return {
            code: 0,
            stdout: state.url.includes("ntp.msn.com")
              ? '- link "MSN feed" [ref=e1]'
              : '- textbox "task input" [ref=e2]',
          };
        }
        return { code: 0, stdout: "" };
      }),
    );
  }

  it("re-opens the session page when the browser lands on its new-tab feed", async () => {
    const state = { url: "", calls: [] as string[], failOpen: false };
    mockReloadedBrowser(state);

    const opened = await browserOpen(APP_URL, "user_hijack_open");
    expect(opened.ok).toBe(true);
    expect(getBrowserSession("user_hijack_open")?.url).toBe(APP_URL);

    // The browser process died and was relaunched onto Edge's new-tab page.
    state.url = MSN_NTP;

    const snap = await browserSnapshot("user_hijack_open");
    expect(snap.ok).toBe(true);
    expect(snap.ok && snap.snapshot).toContain("task input");
    expect(snap.ok && snap.snapshot).not.toContain("MSN feed");
    expect(state.calls.filter((c) => c.includes(`open ${APP_URL}`)).length).toBe(2);

    await browserClose("user_hijack_open");
  });

  it("keeps the session bound to its page instead of adopting the new-tab feed", async () => {
    const state = { url: "", calls: [] as string[], failOpen: false };
    mockReloadedBrowser(state);

    await browserOpen(APP_URL, "user_hijack_sync");
    state.url = MSN_NTP;

    const synced = await syncSessionState("user_hijack_sync");
    expect(synced.url).toBe(APP_URL);
    expect(getBrowserSession("user_hijack_sync")?.url).toBe(APP_URL);

    await browserClose("user_hijack_sync");
  });

  it("keeps the session URL when the restore itself fails", async () => {
    const state = { url: "", calls: [] as string[], failOpen: false };
    mockReloadedBrowser(state);

    await browserOpen(APP_URL, "user_hijack_failed");
    state.url = MSN_NTP;
    state.failOpen = true;

    const synced = await syncSessionState("user_hijack_failed");
    expect(synced.url).toBe(APP_URL);
    expect(getBrowserSession("user_hijack_failed")?.url).toBe(APP_URL);

    await browserClose("user_hijack_failed");
  });

  it("re-binds the session before clicking when the tab binding was lost", async () => {
    const state = { url: "", calls: [] as string[], failOpen: false };
    mockReloadedBrowser(state);

    await browserOpen(APP_URL, "user_hijack_click");
    state.url = MSN_NTP;

    const res = await browserClick("@e2", "user_hijack_click");
    expect(res.ok).toBe(true);
    expect(res.ok && res.snapshot).toContain("task input");

    const restoreIdx = state.calls.findIndex((c) => c.includes(`open ${APP_URL}`));
    const clickIdx = state.calls.findIndex((c) => c.includes("click e2"));
    expect(restoreIdx).toBeGreaterThanOrEqual(0);
    expect(clickIdx).toBeGreaterThan(restoreIdx);

    await browserClose("user_hijack_click");
  });

  it("extracts the session page text instead of the new-tab feed", async () => {
    const state = { url: "", calls: [] as string[], failOpen: false };
    mockReloadedBrowser(state);

    await browserOpen(APP_URL, "user_hijack_extract");
    state.url = MSN_NTP;

    const extracted = await browserExtractText("user_hijack_extract");
    expect(extracted.ok).toBe(true);
    expect(extracted.ok && extracted.text).toContain("task input");
    expect(extracted.ok && extracted.text).not.toContain("MSN feed");

    await browserClose("user_hijack_extract");
  });
});

describe("Browser URL Normalization & Local Dev Classification", () => {
  it("preserves explicit http:// and https:// URLs", () => {
    expect(normalizeBrowserUrl("http://localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeBrowserUrl("https://example.com/docs")).toBe("https://example.com/docs");
    expect(normalizeBrowserUrl("http://192.168.1.10:8080")).toBe("http://192.168.1.10:8080");
    expect(normalizeBrowserUrl("http://plain-http.org")).toBe("http://plain-http.org");
  });

  it("normalizes localhost and loopback IP with or without port to http://", () => {
    expect(normalizeBrowserUrl("localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeBrowserUrl("localhost:5173/dashboard")).toBe("http://localhost:5173/dashboard");
    expect(normalizeBrowserUrl("localhost")).toBe("http://localhost");
    expect(normalizeBrowserUrl("127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(normalizeBrowserUrl("0.0.0.0:8080")).toBe("http://0.0.0.0:8080");
    expect(normalizeBrowserUrl("::1:3000")).toBe("http://::1:3000");
  });

  it("normalizes LAN / private IPs and host-port combinations to http://", () => {
    expect(normalizeBrowserUrl("192.168.1.100:3000")).toBe("http://192.168.1.100:3000");
    expect(normalizeBrowserUrl("10.0.0.5:8000")).toBe("http://10.0.0.5:8000");
    expect(normalizeBrowserUrl("172.20.0.2:3000")).toBe("http://172.20.0.2:3000");
    expect(normalizeBrowserUrl("my-dev-box:3000")).toBe("http://my-dev-box:3000");
    expect(normalizeBrowserUrl("vite-app:5173/page")).toBe("http://vite-app:5173/page");
  });

  it("normalizes public domain names to https://", () => {
    expect(normalizeBrowserUrl("github.com")).toBe("https://github.com");
    expect(normalizeBrowserUrl("developer.mozilla.org/en-US")).toBe("https://developer.mozilla.org/en-US");
    expect(normalizeBrowserUrl("news.ycombinator.com")).toBe("https://news.ycombinator.com");
  });

  it("falls back to Google search for queries", () => {
    expect(normalizeBrowserUrl("react router tutorial")).toBe("https://www.google.com/search?q=react%20router%20tutorial");
    expect(normalizeBrowserUrl("hello world")).toBe("https://www.google.com/search?q=hello%20world");
    expect(normalizeBrowserUrl("")).toBe("");
  });

  it("classifies loopback as trusted-loopback, LAN/mDNS as local-network", () => {
    expect(classifyBrowserTrust("http://localhost:3000").tier).toBe("trusted-loopback");
    expect(classifyBrowserTrust("http://127.0.0.1:5173").tier).toBe("trusted-loopback");
    expect(classifyBrowserTrust("http://[::1]:3000").tier).toBe("trusted-loopback");
    expect(classifyBrowserTrust("http://site.localhost:3000").tier).toBe("trusted-loopback");
    expect(classifyBrowserTrust("http://192.168.1.50:3000").tier).toBe("local-network");
    expect(classifyBrowserTrust("http://10.0.0.1:8000").tier).toBe("local-network");
    expect(classifyBrowserTrust("http://172.16.0.5:3000").tier).toBe("local-network");
    expect(classifyBrowserTrust("http://app.local:3000").tier).toBe("local-network");
    // Unspecified addresses are never trusted, even though normalization
    // keeps them as http URLs.
    expect(classifyBrowserTrust("http://0.0.0.0:8080").tier).toBe("public");
  });

  it("classifies public internet domains as public", () => {
    expect(classifyBrowserTrust("https://example.com").tier).toBe("public");
    expect(classifyBrowserTrust("http://plain-http.org").tier).toBe("public");
    expect(classifyBrowserTrust("https://github.com/WFekik/HermOS-IDE").tier).toBe("public");
  });
});

describe("Browser stale-ref recovery (unknown ref)", () => {
  beforeEach(async () => {
    execFileMock.mockReset();
    spawnMock.mockReset();
    mockCheckUrlHost.mockReset();
    mockCheckUrlHost.mockResolvedValue(null);
    // Install a benign CLI stub BEFORE cleanup: browserClose shells out
    // when a session exists, and a bare reset mock never emits exit (hang).
    spawnMock.mockImplementation(() => makeMockChild(() => ({ code: 0, stdout: "" })));
    await browserClose("user_click");
    await browserClose("default");
  });

  /** CLI fails `click`/`fill` with "Unknown ref", succeeds snapshots. */
  function mockCliUnknownRef() {
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const joined = (args ?? []).join(" ");
        if (/\bclick\b/.test(joined) || /\bfill\b/.test(joined)) {
          return {
            code: 1,
            stderr: "Command failed: agent-browser.js click e234\nUnknown ref: e234\n",
          };
        }
        if (joined.includes("get title")) return { code: 0, stdout: "Mock Page Title" };
        if (joined.includes("get url")) return { code: 0, stdout: "https://example.com/final" };
        if (joined.includes("snapshot")) return { code: 0, stdout: '- link "Fresh Result" [@e999]' };
        return { code: 0, stdout: "" };
      }),
    );
  }

  it("click on a stale ref fails WITH a fresh snapshot + actionable error (no format flap)", async () => {
    mockCliSuccess();
    const opened = await browserOpen("https://example.com", "user_click");
    expect(opened.ok).toBe(true);

    mockCliUnknownRef();
    const res = await browserClick("@e234", "user_click");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    // Names the dead ref and kills the @eN/eN format flap.
    expect(res.error).toContain("@e234");
    expect(res.error).toMatch(/do NOT flap|fresh snapshot/i);
    // Fresh snapshot rides along so the agent retries a live ref.
    expect("snapshot" in res && res.snapshot).toContain("@e999");
  });

  it("type on a stale ref recovers the same way", async () => {
    mockCliSuccess();
    const opened = await browserOpen("https://example.com", "user_click");
    expect(opened.ok).toBe(true);

    mockCliUnknownRef();
    const res = await browserType("@e10", "hello", "user_click");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("@e10");
    expect("snapshot" in res && res.snapshot).toContain("@e999");
  });

  it("rejects malformed @refs and empty/newline selectors without touching the CLI", async () => {
    mockCliSuccess();
    await browserOpen("https://example.com", "user_click");
    spawnMock.mockClear();
    expect((await browserClick("@not-a-ref", "user_click")).ok).toBe(false);
    expect((await browserClick("   ", "user_click")).ok).toBe(false);
    expect((await browserClick("#ok\nmalicious", "user_click")).ok).toBe(false);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("supports CSS selectors for click, type, hover, select, and scrollintoview", async () => {
    mockCliSuccess();
    await browserOpen("https://example.com", "user_css");
    spawnMock.mockClear();

    const c = await browserClick("#submit-btn", "user_css");
    expect(c.ok).toBe(true);
    const clickCall = spawnMock.mock.calls.find((call: unknown[]) =>
      (call[1] as string[]).includes("click"),
    );
    expect(clickCall?.[1]).toContain("#submit-btn");

    const t = await browserType("input[name='q']", "hello", "user_css");
    expect(t.ok).toBe(true);

    const h = await browserHover(".menu-trigger", "user_css");
    expect(h.ok).toBe(true);

    const sel = await browserSelect("#country", "FR", "user_css");
    expect(sel.ok).toBe(true);

    const sc = await browserScroll("down", 250, "user_css", { toElement: "#footer" });
    expect(sc.ok).toBe(true);

    await browserClose("user_css");
  });

  it("supports chorded keys in browserPress and falls back to inserttext in browserType", async () => {
    mockCliSuccess();
    await browserOpen("https://example.com", "user_keys");

    const p = await browserPress("Control+a", "user_keys");
    expect(p.ok).toBe(true);
    expect((await browserPress("Shift+Enter", "user_keys")).ok).toBe(true);
    expect((await browserPress("Control+Alt+Delete+Extra", "user_keys")).ok).toBe(false);

    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const joined = (args ?? []).join(" ");
        if (joined.includes("fill")) {
          return { code: 1, stderr: "Element is not an <input>" };
        }
        if (joined.includes("get title")) return { code: 0, stdout: "Title" };
        if (joined.includes("get url")) return { code: 0, stdout: "https://example.com/" };
        if (joined.includes("snapshot")) return { code: 0, stdout: '- textbox "Editor"' };
        return { code: 0, stdout: "" };
      }),
    );

    const typed = await browserType("[contenteditable='true']", "rich text", "user_keys");
    expect(typed.ok).toBe(true);
    const insertCall = spawnMock.mock.calls.find((c: unknown[]) =>
      (c[1] as string[]).includes("inserttext"),
    );
    expect(insertCall).toBeDefined();
    await browserClose("user_keys");
  });

  it("supports wait, reload, console, errors, and activity events", async () => {
    mockCliSuccess();
    await browserOpen("https://example.com", "user_extra");

    expect((await browserWait({ text: "Loaded" }, "user_extra")).ok).toBe(true);
    expect((await browserReload("user_extra")).ok).toBe(true);
    expect((await browserConsole({}, "user_extra")).ok).toBe(true);
    expect((await browserErrors({}, "user_extra")).ok).toBe(true);

    const seen: unknown[] = [];
    const fn = (e: unknown) => seen.push(e);
    browserEvents.on("activity", fn);
    emitBrowserActivity("user_extra", { active: true, source: "subagent", tool: "browser_open" });
    browserEvents.off("activity", fn);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ sessionKey: "user_extra", active: true, source: "subagent" });

    await browserClose("user_extra");
  });

  it("downloads files into isolated dir, blocks traversal, and copies safely to workspace", async () => {
    const tmpWs = await mkdtemp(path.join(os.tmpdir(), "hermos-dl-ws-"));
    try {
      mockCliSuccess();
      await browserOpen("https://example.com", "user_dl");

      spawnMock.mockImplementation((_cmd: string, args: string[]) => {
        const dlIdx = (args ?? []).indexOf("download");
        if (dlIdx >= 0) {
          const outPath = args[dlIdx + 2];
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
          void writeFile(outPath, "hello-download").then(() => {
            stdout.emit("data", "saved");
            child.exitCode = 0;
            child.emit("exit", 0, null);
            child.emit("close", 0, null);
          });
          return child;
        }
        return makeMockChild(() => ({ code: 0, stdout: "" }));
      });

      const dl = await browserDownload("@e1", "report.txt", "user_dl");
      expect(dl.ok).toBe(true);
      if (!dl.ok) return;
      expect(dl.fileName).toBe("report.txt");
      expect(dl.sizeBytes).toBe(14);

      const badPath = await resolveBrowserDownloadPath("user_dl", "../secret.txt");
      expect(badPath.ok).toBe(false);

      const badCopy = await copyDownloadToWorkspace("user_dl", "report.txt", tmpWs, "../../escape.txt");
      expect(badCopy.ok).toBe(false);

      const goodCopy = await copyDownloadToWorkspace("user_dl", "report.txt", tmpWs, "assets/report.txt");
      expect(goodCopy.ok).toBe(true);
      const wsContent = await readFile(path.join(tmpWs, "assets", "report.txt"), "utf8");
      expect(wsContent).toBe("hello-download");

      await rm(dl.path, { force: true });
      await browserClose("user_dl");
    } finally {
      await rm(tmpWs, { recursive: true, force: true });
    }
  });
});

describe("Zero-Chrome Integrated Browser Runtime Resolution", () => {
  it("prioritizes AGENT_BROWSER_EXECUTABLE_PATH when present", () => {
    const custom = "C:\\custom\\chromium.exe";
    const r = resolveBrowserExecutablePath({
      platform: "win32",
      env: { AGENT_BROWSER_EXECUTABLE_PATH: custom } as any,
      exists: (p) => p === custom,
      readdir: () => [],
    });
    expect(r).toEqual({ executablePath: custom, source: "env" });
  });

  it("prefers managed integrated Chromium over system browsers", () => {
    const managedDir = getManagedBrowserDir();
    const managedExe = path.join(managedDir, "chromium-1234", "chrome.exe");
    const edgeExe = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const r = resolveBrowserExecutablePath({
      platform: "win32",
      env: { "PROGRAMFILES(X86)": "C:\\Program Files (x86)" } as any,
      homeDir: "C:\\Users\\dev",
      exists: (p) => p === managedDir || p === path.join(managedDir, "chromium-1234") || p === managedExe || p === edgeExe,
      readdir: (p) => (p === managedDir ? ["chromium-1234"] : p === path.join(managedDir, "chromium-1234") ? ["chrome.exe"] : []),
    });
    expect(r).toEqual({ executablePath: managedExe, source: "managed" });
  });

  it("auto-detects preinstalled Microsoft Edge on Windows and prefers it over external ms-playwright caches", () => {
    const edgeExe = path.win32.join("C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe");
    const msPlaywrightDir = path.win32.join("C:\\Users\\dev\\AppData\\Local", "ms-playwright");
    const pwChromiumDir = path.win32.join(msPlaywrightDir, "chromium-1228");
    const pwChromeExe = path.win32.join(pwChromiumDir, "chrome.exe");
    const r = resolveBrowserExecutablePath({
      platform: "win32",
      env: {
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
        PROGRAMFILES: "C:\\Program Files",
        LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      } as any,
      homeDir: "C:\\Users\\dev",
      exists: (p) =>
        p === edgeExe ||
        p === msPlaywrightDir ||
        p === pwChromiumDir ||
        p === pwChromeExe,
      readdir: (p) =>
        p === msPlaywrightDir
          ? ["chromium-1228"]
          : p === pwChromiumDir
            ? ["chrome.exe"]
            : [],
    });
    expect(r).toEqual({ executablePath: edgeExe, source: "system-edge" });
  });

  it("prevents elevated Windows Chromium from exiting before the CDP port is ready", () => {
    const windowsArgs = buildBrowserLaunchArgs({
      sessionKey: "user_edge",
      platform: "win32",
      env: {} as any,
    });
    expect(windowsArgs).toContain("--do-not-de-elevate");
    expect(windowsArgs).toContain("--disable-blink-features=AutomationControlled");

    const existingArgs = buildBrowserLaunchArgs({
      sessionKey: "user_edge",
      platform: "win32",
      env: { AGENT_BROWSER_ARGS: "--do-not-de-elevate,--disable-features=msDownloadsHub" } as any,
    });
    expect(existingArgs.filter((a) => a === "--do-not-de-elevate")).toHaveLength(1);
    expect(existingArgs.filter((a) => a === "--disable-features=msDownloadsHub")).toHaveLength(1);

    const linuxArgs = buildBrowserLaunchArgs({
      sessionKey: "user_linux",
      platform: "linux",
      env: {} as any,
    });
    expect(linuxArgs).not.toContain("--do-not-de-elevate");
  });

  it("prefers chrome-headless-shell over chrome in external ms-playwright cache fallback", () => {
    const msPlaywrightDir = path.win32.join("C:\\Users\\dev\\AppData\\Local", "ms-playwright");
    const pwChromiumDir = path.win32.join(msPlaywrightDir, "chromium-1228");
    const pwShellDir = path.win32.join(msPlaywrightDir, "chromium_headless_shell-1228");
    const pwChromeExe = path.win32.join(pwChromiumDir, "chrome.exe");
    const pwShellExe = path.win32.join(pwShellDir, "chrome-headless-shell.exe");
    const r = resolveBrowserExecutablePath({
      platform: "win32",
      env: {
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
        PROGRAMFILES: "C:\\Program Files",
        LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      } as any,
      homeDir: "C:\\Users\\dev",
      exists: (p) =>
        p === msPlaywrightDir ||
        p === pwChromiumDir ||
        p === pwShellDir ||
        p === pwChromeExe ||
        p === pwShellExe,
      readdir: (p) =>
        p === msPlaywrightDir
          ? ["chromium-1228", "chromium_headless_shell-1228"]
          : p === pwChromiumDir
            ? ["chrome.exe"]
            : p === pwShellDir
              ? ["chrome-headless-shell.exe"]
              : [],
    });
    expect(r).toEqual({ executablePath: pwShellExe, source: "managed" });
  });

  it("auto-detects system Chromium on Linux and returns none when absent", () => {
    const rFound = resolveBrowserExecutablePath({
      platform: "linux",
      env: {} as any,
      homeDir: "/home/dev",
      exists: (p) => p === "/usr/bin/chromium",
      readdir: () => [],
    });
    expect(rFound).toEqual({ executablePath: "/usr/bin/chromium", source: "system-chromium" });

    const rMissing = resolveBrowserExecutablePath({
      platform: "linux",
      env: {} as any,
      homeDir: "/home/dev",
      exists: () => false,
      readdir: () => [],
    });
    expect(rMissing).toEqual({ executablePath: null, source: "none" });
    expect(getBrowserRuntimeStatus().managedDir).toBe(getManagedBrowserDir());
  });

  it("surfaces daemon empty-response errors instead of silently retrying commands", async () => {
    const prevExec = process.env.AGENT_BROWSER_EXECUTABLE_PATH;
    process.env.AGENT_BROWSER_EXECUTABLE_PATH = process.execPath;
    try {
      let call = 0;
      spawnMock.mockImplementation(() => {
        call += 1;
        return makeMockChild(() =>
          call === 1
            ? {
                code: 1,
                stderr:
                  "Invalid response: EOF while parsing a value at line 1 column 0 (the command produced no output)",
              }
            : { code: 0, stdout: "https://example.com" },
        );
      });

      const res = await browserOpen("https://example.com", "retry_user");
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain("Invalid response");
      // Exactly one launch attempt: no hidden re-execution of the command.
      expect(call).toBe(1);
    } finally {
      if (prevExec === undefined) delete process.env.AGENT_BROWSER_EXECUTABLE_PATH;
      else process.env.AGENT_BROWSER_EXECUTABLE_PATH = prevExec;
    }
  });

  it("resolves runCli on exit even when Windows daemon keeps stdout/stderr pipes open without close EOF", async () => {
    mockCheckUrlHost.mockResolvedValue(null);
    const createdChildren: Array<{
      stdout: { destroy: ReturnType<typeof vi.fn> };
      stderr: { destroy: ReturnType<typeof vi.fn> };
    }> = [];
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      const child = makeMockChild(() => {
        const joined = (args ?? []).join(" ");
        let out = "";
        if (joined.includes("get title")) out = "Unclosed Pipe Title";
        else if (joined.includes("get url")) out = "https://example.com/live";
        else if (joined.includes("snapshot")) out = '- heading "Live"';
        return { code: 0, stdout: out, emitClose: false };
      });
      createdChildren.push(child);
      return child;
    });

    const t0 = Date.now();
    const opened = await browserOpen("https://example.com/live", "user_pipe");
    const elapsedMs = Date.now() - t0;

    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.title).toBe("Unclosed Pipe Title");
    }
    expect(elapsedMs).toBeLessThan(2000);
    expect(createdChildren.length).toBeGreaterThan(0);
    for (const c of createdChildren) {
      expect(c.stdout.destroy).toHaveBeenCalled();
      expect(c.stderr.destroy).toHaveBeenCalled();
    }
    await browserClose("user_pipe");
  });

  it("enforces resolveScopedBrowserKey confinement, lists only user-scoped sessions, clamps viewport, and includes anti-bot flag in AGENT_BROWSER_ARGS", async () => {
    expect(resolveScopedBrowserKey("user_A", null)).toBe("user_A");
    expect(resolveScopedBrowserKey("user_A", "default")).toBe("user_A");
    expect(resolveScopedBrowserKey("user_A", "sa:sub-1")).toBe("user_A:sa:sub-1");
    expect(resolveScopedBrowserKey("user_A", "user_A:sa:sub-1")).toBe("user_A:sa:sub-1");
    expect(resolveScopedBrowserKey("user_A", "user_B:secret")).toBe("user_A:user_B:secret");
    expect(resolveScopedBrowserKey("user_A", "../evil;rm")).toBe("user_A:.._evil_rm");

    mockCheckUrlHost.mockResolvedValue(null);
    mockCliSuccess();

    await browserOpen("https://a.example", "user_A");
    await browserOpen("https://sub.example", "user_A:sa:sub-1");
    await browserOpen("https://b.example", "user_B:sa:other");

    const spawnEnv = spawnMock.mock.calls[0]?.[2]?.env as NodeJS.ProcessEnv | undefined;
    expect(spawnEnv?.AGENT_BROWSER_ARGS).toContain("--disable-blink-features=AutomationControlled");
    expect(spawnEnv?.AGENT_BROWSER_ARGS).toContain("--force-device-scale-factor=2");

    // Explicit DPR passed to browserOpen locks --force-device-scale-factor for that session
    await browserOpen("https://hidpi.example", "user_A:sa:hidpi", {
      viewport: { width: 1000, height: 700, deviceScaleFactor: 1.5 },
    });
    const hidpiEnv = spawnMock.mock.calls.find(
      (c: unknown[]) =>
        Array.isArray(c[1]) &&
        c[1].includes("https://hidpi.example") &&
        (c[2] as { env?: NodeJS.ProcessEnv })?.env?.AGENT_BROWSER_ARGS?.includes(
          "--force-device-scale-factor=1.5",
        ),
    );
    expect(hidpiEnv).toBeDefined();
    await browserClose("user_A:sa:hidpi");

    const userASessions = listBrowserSessions("user_A");
    expect(userASessions.map((s) => s.sessionKey).sort()).toEqual(["user_A", "user_A:sa:sub-1"]);

    // browserSetViewport clamps out-of-range dimensions & DPR (up to 3, preserving fractional DPR) and rejects missing sessions
    const vpOk = await browserSetViewport(
      { width: 4000, height: 100, deviceScaleFactor: 4 },
      "user_A:sa:sub-1",
    );
    expect(vpOk.ok).toBe(true);
    const vpCall = spawnMock.mock.calls.find(
      (c: unknown[]) =>
        Array.isArray(c[1]) &&
        c[1].includes("viewport") &&
        c[1].includes("3840") &&
        c[1].includes("200") &&
        c[1].includes("3"),
    );
    expect(vpCall).toBeDefined();

    // Fractional Windows HiDPI (e.g. 1.25 / 1.5) is preserved without rounding blur
    await browserSetViewport({ width: 1000, height: 700, deviceScaleFactor: 1.5 }, "user_A:sa:sub-1");
    const fractionalCall = spawnMock.mock.calls.find(
      (c: unknown[]) =>
        Array.isArray(c[1]) &&
        c[1].includes("viewport") &&
        c[1].includes("1000") &&
        c[1].includes("700") &&
        c[1].includes("1.5"),
    );
    expect(fractionalCall).toBeDefined();

    const vpMissing = await browserSetViewport({ width: 1280, height: 800 }, "user_A:missing");
    expect(vpMissing.ok).toBe(false);

    await browserClose("user_A");
    await browserClose("user_A:sa:sub-1");
    await browserClose("user_B:sa:other");
  });

  it("blocks symlink escapes in copyDownloadToWorkspace", async () => {
    const { symlink, mkdir, realpath, lstat } = await import("fs/promises");
    const tmpBase = await mkdtemp(path.join(os.tmpdir(), "hermos-dl-sym-"));
    const wsRoot = path.join(tmpBase, "ws");
    const outsideDir = path.join(tmpBase, "outside");
    await mkdir(wsRoot, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const { getBrowserDownloadDir } = await import("./browser");
    const userDlDir = getBrowserDownloadDir("user_sym");
    await mkdir(userDlDir, { recursive: true });
    const dlFile = path.join(userDlDir, "payload.txt");
    await writeFile(dlFile, "hello");
    const linkParent = path.join(wsRoot, "escape-dir");
    try {
      let useSimulatedRealpath = false;
      try {
        await symlink(outsideDir, linkParent, process.platform === "win32" ? "junction" : "dir");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") {
          useSimulatedRealpath = true;
          await mkdir(linkParent, { recursive: true });
        } else {
          throw err;
        }
      }
      const res = await copyDownloadToWorkspace(
        "user_sym",
        "payload.txt",
        wsRoot,
        "escape-dir/out.txt",
        useSimulatedRealpath
          ? ({
              lstat,
              realpath: async (p: string) => {
                if (path.resolve(String(p)) === path.resolve(linkParent)) {
                  return outsideDir;
                }
                return realpath(p);
              },
            } as any)
          : undefined,
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/symlink/i);
    } finally {
      await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
      await rm(dlFile, { force: true }).catch(() => {});
    }
  });

  it("checks SSRF { blocked } in browserScroll and browserHover", async () => {
    mockCheckUrlHost.mockResolvedValue(null);
    mockCliSuccess();
    await browserOpen("https://example.com", "user_ssrf_act");

    try {
      // Simulate redirect to blocked URL on next getUrl call after scroll/hover.
      mockCheckUrlHost.mockResolvedValue("Requests to link-local, metadata, or unspecified addresses are not allowed.");
      const scrollRes = await browserScroll("down", 200, "user_ssrf_act");
      expect(scrollRes.ok).toBe(false);
      if (!scrollRes.ok) expect(scrollRes.error).toMatch(/SSRF policy blocked/i);

      const hoverRes = await browserHover("@e1", "user_ssrf_act");
      expect(hoverRes.ok).toBe(false);
      if (!hoverRes.ok) expect(hoverRes.error).toMatch(/SSRF policy blocked/i);
    } finally {
      mockCheckUrlHost.mockResolvedValue(null);
      await browserClose("user_ssrf_act");
    }
  });

  it("emits change(null) when pruneStaleSessions evicts an expired session", async () => {
    mockCheckUrlHost.mockResolvedValue(null);
    mockCliSuccess();
    await browserOpen("https://example.com", "user_prune");
    const sess = getBrowserSession("user_prune");
    expect(sess).not.toBeNull();
    // Force expiration past 30min SESSION_TTL_MS.
    sess!.createdAt = Date.now() - 31 * 60 * 1000;

    const changes: Array<{ sessionKey: string; session: unknown }> = [];
    const onChange = (ev: { sessionKey: string; session: unknown }) => changes.push(ev);
    browserEvents.on("change", onChange);
    try {
      expect(getBrowserSession("user_prune")).toBeNull();
      expect(changes.some((c) => c.sessionKey === "user_prune" && c.session === null)).toBe(true);
    } finally {
      browserEvents.off("change", onChange);
    }
  });
});

describe("Browser Realtime Cursor Telemetry", () => {
  beforeEach(async () => {
    execFileMock.mockReset();
    spawnMock.mockReset();
    mockCheckUrlHost.mockReset();
    mockCheckUrlHost.mockResolvedValue(null);
    spawnMock.mockImplementation(() => makeMockChild(() => ({ code: 0, stdout: "" })));
    await browserClose("user_cursor");
  });

  it("emitBrowserCursor normalizes payload and emits cursor events on browserEvents", () => {
    const events: BrowserCursorEvent[] = [];
    const onCursor = (ev: BrowserCursorEvent) => events.push(ev);
    browserEvents.on("cursor", onCursor);
    try {
      emitBrowserCursor(" user_cursor ", {
        action: "click",
        x: 123.6,
        y: 45.4,
        width: 80.2,
        height: 32.8,
        label: "@e1",
        ts: 1700000000000,
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        sessionKey: "user_cursor",
        action: "click",
        x: 124,
        y: 45,
        width: 80,
        height: 33,
        label: "@e1",
        ts: 1700000000000,
      });
    } finally {
      browserEvents.off("cursor", onCursor);
    }
  });

  it("emits move -> action cursor telemetry with bounding box center for click, hover, type, and select", async () => {
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const joined = (args ?? []).join(" ");
        if (joined.includes("get box")) {
          return {
            code: 0,
            stdout: JSON.stringify({
              success: true,
              data: { box: { x: 100, y: 200, width: 120, height: 40 } },
            }),
          };
        }
        if (joined.includes("get title")) return { code: 0, stdout: "Cursor App" };
        if (joined.includes("get url")) return { code: 0, stdout: "https://example.com/" };
        if (joined.includes("snapshot")) return { code: 0, stdout: '- button "Go" [@e1]' };
        return { code: 0, stdout: "" };
      }),
    );

    await browserOpen("https://example.com", "user_cursor");

    const seen: BrowserCursorEvent[] = [];
    const onCursor = (ev: BrowserCursorEvent) => {
      if (ev.sessionKey === "user_cursor") seen.push(ev);
    };
    browserEvents.on("cursor", onCursor);
    try {
      const clickRes = await browserClick("@e1", "user_cursor");
      expect(clickRes.ok).toBe(true);
      expect(seen.slice(0, 2)).toMatchObject([
        { action: "move", x: 160, y: 220, width: 120, height: 40, label: "@e1" },
        { action: "click", x: 160, y: 220, width: 120, height: 40, label: "@e1" },
      ]);

      seen.length = 0;
      const hoverRes = await browserHover("@e1", "user_cursor");
      expect(hoverRes.ok).toBe(true);
      expect(seen.slice(0, 2)).toMatchObject([
        { action: "move", x: 160, y: 220, label: "@e1" },
        { action: "hover", x: 160, y: 220, label: "@e1" },
      ]);

      seen.length = 0;
      const typeRes = await browserType("@e1", "secret-input", "user_cursor", { submit: true });
      expect(typeRes.ok).toBe(true);
      expect(seen).toEqual([
        expect.objectContaining({ action: "move", x: 160, y: 220, label: "@e1" }),
        expect.objectContaining({ action: "type", x: 160, y: 220, label: "Typing" }),
        expect.objectContaining({ action: "press", x: 160, y: 220, label: "Enter" }),
      ]);

      seen.length = 0;
      const selRes = await browserSelect("@e1", "opt-a", "user_cursor");
      expect(selRes.ok).toBe(true);
      expect(seen).toEqual([
        expect.objectContaining({ action: "move", x: 160, y: 220, label: "@e1" }),
        expect.objectContaining({ action: "select", x: 160, y: 220, label: "opt-a" }),
      ]);
    } finally {
      browserEvents.off("cursor", onCursor);
      await browserClose("user_cursor");
    }
  });

  it("falls back to viewport center/last coordinates when get box fails or hangs, and emits scroll/press/idle", async () => {
    mockCliSuccess();
    await browserOpen("https://example.com", "user_cursor", {
      viewport: { width: 1000, height: 600 },
    });

    const seen: BrowserCursorEvent[] = [];
    const onCursor = (ev: BrowserCursorEvent) => {
      if (ev.sessionKey === "user_cursor") seen.push(ev);
    };
    browserEvents.on("cursor", onCursor);
    try {
      // Simulate get box failing while click still succeeds
      spawnMock.mockImplementation((_cmd: string, args: string[]) =>
        makeMockChild(() => {
          const joined = (args ?? []).join(" ");
          if (joined.includes("get box")) return { code: 1, stderr: "timeout" };
          if (joined.includes("get title")) return { code: 0, stdout: "Title" };
          if (joined.includes("get url")) return { code: 0, stdout: "https://example.com/" };
          if (joined.includes("snapshot")) return { code: 0, stdout: '- button "Ok"' };
          return { code: 0, stdout: "" };
        }),
      );

      const clickRes = await browserClick("#btn", "user_cursor");
      expect(clickRes.ok).toBe(true);
      expect(seen).toEqual([
        expect.objectContaining({ action: "move", x: 500, y: 300, label: "#btn" }),
        expect.objectContaining({ action: "click", x: 500, y: 300, label: "#btn" }),
      ]);

      seen.length = 0;
      const scrollRes = await browserScroll("down", 350, "user_cursor");
      expect(scrollRes.ok).toBe(true);
      expect(seen[0]).toMatchObject({
        action: "scroll",
        x: 500,
        y: 300,
        deltaX: 0,
        deltaY: 350,
        direction: "down",
        label: "Scroll down",
      });

      seen.length = 0;
      const pressRes = await browserPress("Escape", "user_cursor");
      expect(pressRes.ok).toBe(true);
      expect(seen[0]).toMatchObject({
        action: "press",
        x: 500,
        y: 300,
        label: "Escape",
      });

      seen.length = 0;
      await browserClose("user_cursor");
      expect(seen.some((e) => e.action === "idle")).toBe(true);
    } finally {
      browserEvents.off("cursor", onCursor);
    }
  });
});

describe("Browser OS Downloads, Collision Handling, Open/Reveal & Key Dispatch", () => {
  beforeEach(async () => {
    execFileMock.mockReset();
    spawnMock.mockReset();
    mockCheckUrlHost.mockReset();
    mockCheckUrlHost.mockResolvedValue(null);
    mockCliSuccess();
    await browserClose("user_dl_os");
    await browserClose("user_press_fix");
  });

  it("resolves OS Downloads directory cleanly across Windows, macOS, and Linux", () => {
    expect(
      getOsDownloadsDir({
        platform: "win32",
        homeDir: "C:\\Users\\Alice",
        env: { USERPROFILE: "C:\\Users\\Alice" } as any,
        exists: (p) => p === "C:\\Users\\Alice\\Downloads",
      }),
    ).toBe("C:\\Users\\Alice\\Downloads");

    expect(
      getOsDownloadsDir({
        platform: "win32",
        homeDir: "C:\\Users\\Alice",
        env: { USERPROFILE: "C:\\Users\\Alice", OneDrive: "C:\\Users\\Alice\\OneDrive" } as any,
        exists: (p) => p === "C:\\Users\\Alice\\OneDrive\\Downloads",
      }),
    ).toBe("C:\\Users\\Alice\\OneDrive\\Downloads");

    expect(
      getOsDownloadsDir({
        platform: "darwin",
        homeDir: "/Users/alice",
        env: {} as any,
      }),
    ).toBe(path.posix.join("/Users/alice", "Downloads"));

    expect(
      getOsDownloadsDir({
        platform: "linux",
        homeDir: "/home/alice",
        env: {} as any,
        exists: (p) => p === path.posix.join("/home/alice", ".config", "user-dirs.dirs"),
        readFileSync: () => 'XDG_DOWNLOAD_DIR="$HOME/CustomDownloads"\n',
      }),
    ).toBe("/home/alice/CustomDownloads");
  });

  it("sanitizes filenames safely, handles collisions without overwriting, and tracks metadata + open/reveal", async () => {
    expect(sanitizeDownloadFilename("../../evil:name?.pdf")).toBe("evil_name_.pdf");
    expect(sanitizeDownloadFilename("CON.txt")).toBe("_CON.txt");
    expect(sanitizeDownloadFilename("   ..   ")).toMatch(/^download-\d+\.bin$/);

    const prevDlEnv = process.env.HERMOS_DOWNLOADS_DIR;
    const isolatedDlDir = await mkdtemp(path.join(os.tmpdir(), "hermos-dl-os-"));
    process.env.HERMOS_DOWNLOADS_DIR = isolatedDlDir;

    await browserOpen("https://example.com/files", "user_dl_os");
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      const dlIdx = (args ?? []).indexOf("download");
      if (dlIdx >= 0) {
        const outPath = args[dlIdx + 2];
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
        void writeFile(outPath, "file-payload-" + path.basename(outPath)).then(() => {
          stdout.emit("data", "saved");
          child.exitCode = 0;
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
        return child;
      }
      return makeMockChild(() => ({ code: 0, stdout: "" }));
    });

    const dlEvents: Array<{ sessionKey: string; downloadsDir?: string; file: { fileName: string } }> = [];
    const onDl = (ev: { sessionKey: string; downloadsDir?: string; file: { fileName: string } }) =>
      dlEvents.push(ev);
    browserEvents.on("download", onDl);

    const createdPaths: string[] = [];
    try {
      const first = await browserDownload("@e1", "summary.txt", "user_dl_os");
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      createdPaths.push(first.filePath);
      expect(first.fileName).toBe("summary.txt");
      expect(first.downloadsDir).toBe(getBrowserDownloadDir("user_dl_os"));

      // Second download of same filename collides safely into "summary (1).txt"
      const second = await browserDownload("@e1", "summary.txt", "user_dl_os");
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      createdPaths.push(second.filePath);
      expect(second.fileName).toBe("summary (1).txt");

      const listed = await listBrowserDownloads("user_dl_os");
      expect(listed.map((d) => d.fileName)).toEqual(
        expect.arrayContaining(["summary.txt", "summary (1).txt"]),
      );
      expect(listed.find((d) => d.fileName === "summary.txt")).toMatchObject({
        downloadsDir: getBrowserDownloadDir("user_dl_os"),
        url: "https://example.com/final",
        state: "completed",
      });
      expect(dlEvents.some((e) => e.file.fileName === "summary (1).txt" && e.downloadsDir)).toBe(true);

      const spawnCalls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
      const fakeSpawn = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
        spawnCalls.push({ cmd, args, opts });
        return { on: vi.fn(), unref: vi.fn() };
      }) as unknown as typeof import("child_process").spawn;

      const openRes = await openBrowserDownload("user_dl_os", "summary.txt", {
        platform: "win32",
        spawnFn: fakeSpawn,
      });
      expect(openRes.ok).toBe(true);
      expect(spawnCalls[0]).toMatchObject({
        cmd: "explorer.exe",
        args: [first.filePath.replace(/\//g, "\\")],
        opts: expect.objectContaining({ shell: false, detached: true }),
      });

      const revealFileRes = await revealBrowserDownload("user_dl_os", "summary.txt", {
        platform: "win32",
        spawnFn: fakeSpawn,
      });
      expect(revealFileRes.ok).toBe(true);
      expect(spawnCalls[1]).toMatchObject({
        cmd: "explorer.exe",
        args: [`/select,"${first.filePath.replace(/\//g, "\\")}"`],
        opts: expect.objectContaining({ shell: false, windowsVerbatimArguments: true }),
      });

      const revealDirRes = await revealBrowserDownload("user_dl_os", undefined, {
        platform: "darwin",
        spawnFn: fakeSpawn,
      });
      expect(revealDirRes.ok).toBe(true);
      expect(spawnCalls[2]).toMatchObject({
        cmd: "open",
        args: [getBrowserDownloadDir("user_dl_os")],
      });

      expect((await openBrowserDownload("user_dl_os", "../secret.txt", { spawnFn: fakeSpawn })).ok).toBe(false);
      expect((await revealBrowserDownload("user_dl_os", "../secret.txt", { spawnFn: fakeSpawn })).ok).toBe(false);
    } finally {
      browserEvents.off("download", onDl);
      for (const p of createdPaths) {
        await rm(p, { force: true }).catch(() => {});
      }
      await browserClose("user_dl_os");
      if (prevDlEnv === undefined) delete process.env.HERMOS_DOWNLOADS_DIR;
      else process.env.HERMOS_DOWNLOADS_DIR = prevDlEnv;
      await rm(isolatedDlDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("normalizes Ctrl+ chords, spacebar, and clears contenteditable before inserttext on fallback", async () => {
    await browserOpen("https://www.google.com", "user_press_fix");
    spawnMock.mockClear();

    expect((await browserPress("Backspace", "user_press_fix")).ok).toBe(true);
    expect((await browserPress("Delete", "user_press_fix")).ok).toBe(true);
    expect((await browserPress(" ", "user_press_fix")).ok).toBe(true);
    expect((await browserPress("Ctrl+a", "user_press_fix")).ok).toBe(true);
    expect((await browserPress("F5", "user_press_fix")).ok).toBe(true);

    const pressCalls = spawnMock.mock.calls
      .filter((c: unknown[]) => Array.isArray(c[1]) && c[1].includes("press"))
      .map((c: unknown[]) => c[1] as string[]);
    expect(pressCalls.some((a) => a.includes("Space"))).toBe(true);
    expect(pressCalls.some((a) => a.includes("Control+a"))).toBe(true);
    expect(pressCalls.some((a) => a.includes("F5"))).toBe(true);

    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const joined = (args ?? []).join(" ");
        if (joined.includes("fill")) return { code: 1, stderr: "Not an input" };
        if (joined.includes("get title")) return { code: 0, stdout: "Google" };
        if (joined.includes("get url")) return { code: 0, stdout: "https://www.google.com/" };
        if (joined.includes("snapshot")) return { code: 0, stdout: '- textbox "Search"' };
        return { code: 0, stdout: "" };
      }),
    );
    spawnMock.mockClear();
    const typed = await browserType("textarea[name='q']", "new query", "user_press_fix");
    expect(typed.ok).toBe(true);
    const cmds = spawnMock.mock.calls.map((c: unknown[]) => (c[1] as string[]).join(" "));
    expect(cmds.some((s) => s.includes("press Control+a"))).toBe(true);
    expect(cmds.some((s) => s.includes("press Backspace"))).toBe(true);
    expect(cmds.some((s) => s.includes("keyboard inserttext new query"))).toBe(true);

    await browserClose("user_press_fix");
  });

  it("captures downloads via click + directory watch on Windows/Edge without calling agent-browser download, and suppresses msDownloadsHub", async () => {
    const prevDlEnv = process.env.HERMOS_DOWNLOADS_DIR;
    const isolatedDlDir = await mkdtemp(path.join(os.tmpdir(), "hermos-dl-click-"));
    process.env.HERMOS_DOWNLOADS_DIR = isolatedDlDir;

    try {
      mockCliSuccess();
      await browserOpen("https://example.com/dl", "user_dl_click");

      // Verify --disable-features=msDownloadsHub is passed to prevent Edge downloads-hub tab hijack
      const openEnv = (spawnMock.mock.calls[0]?.[2] as { env?: Record<string, string> })?.env;
      expect(openEnv?.AGENT_BROWSER_ARGS).toContain("--disable-features=msDownloadsHub");

      let clickCount = 0;
      spawnMock.mockImplementation((_cmd: string, args: string[]) => {
        if ((args ?? []).includes("click")) {
          clickCount++;
          const outName = clickCount === 1 ? "e2e-report.txt" : "e2e-report (1).txt";
          const child = makeMockChild(() => ({ code: 0, stdout: "Done" }));
          void writeFile(path.join(isolatedDlDir, outName), `report-${clickCount}`);
          return child;
        }
        return makeMockChild(() => ({ code: 0, stdout: "" }));
      });

      const r1 = await browserDownload("#dl-link", undefined, "user_dl_click");
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      expect(r1.fileName).toBe("e2e-report.txt");
      expect(
        spawnMock.mock.calls.some(
          (c: unknown[]) =>
            Array.isArray(c[1]) && c[1].includes("download") && !c[1].includes("attr"),
        ),
      ).toBe(false);

      const r2 = await browserDownload("#dl-link", undefined, "user_dl_click");
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      expect(r2.fileName).toBe("e2e-report (1).txt");
    } finally {
      await browserClose("user_dl_click");
      if (prevDlEnv === undefined) delete process.env.HERMOS_DOWNLOADS_DIR;
      else process.env.HERMOS_DOWNLOADS_DIR = prevDlEnv;
      await rm(isolatedDlDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("launches onto about:blank with --no-first-run instead of bare open (MSN/edge://newtab), and normalizes bare localhost:port", async () => {
    mockCliSuccess();
    const res = await browserOpen("localhost:5173/app", "user_msn_fix");
    expect(res.ok).toBe(true);

    const openCalls = spawnMock.mock.calls
      .filter((c: unknown[]) => Array.isArray(c[1]) && (c[1] as string[]).includes("open"))
      .map((c: unknown[]) => c[1] as string[]);
    expect(openCalls.length).toBeGreaterThanOrEqual(2);
    expect(openCalls[0]).toContain("about:blank");
    expect(openCalls[1]).toContain("http://localhost:5173/app");

    const env = (spawnMock.mock.calls[0]?.[2] as { env?: Record<string, string> })?.env;
    expect(env?.AGENT_BROWSER_ARGS).toContain("--no-first-run");
    expect(env?.AGENT_BROWSER_ARGS).toContain("--no-default-browser-check");

    await browserClose("user_msn_fix");
  });

  it("retries transient ERR_CONNECTION_REFUSED on loopback dev servers and skips redundant about:blank on in-session navigation", async () => {
    let loopbackAttempts = 0;
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const openIdx = args.indexOf("open");
        const targetUrl = openIdx >= 0 ? args[openIdx + 1] : undefined;
        if (targetUrl === "http://localhost:4321/") {
          loopbackAttempts++;
          if (loopbackAttempts === 1) {
            return { code: 1, stderr: "net::ERR_CONNECTION_REFUSED at http://localhost:4321/" };
          }
        }
        if (args.includes("get") && args.includes("url")) {
          return { code: 0, stdout: "http://localhost:4321/" };
        }
        if (args.includes("get") && args.includes("title")) {
          return { code: 0, stdout: "Astro Dev" };
        }
        return { code: 0, stdout: '- heading "App"' };
      }),
    );

    const first = await browserOpen("http://localhost:4321/", "user_retry_loopback");
    expect(first.ok).toBe(true);
    expect(loopbackAttempts).toBe(2);

    // Navigating within an existing session goes straight to the new URL without about:blank
    spawnMock.mockClear();
    const second = await browserOpen("http://localhost:4321/about", "user_retry_loopback");
    expect(second.ok).toBe(true);
    const openTargets = spawnMock.mock.calls
      .filter((c: unknown[]) => Array.isArray(c[1]) && (c[1] as string[]).includes("open"))
      .map((c: unknown[]) => {
        const a = c[1] as string[];
        return a[a.indexOf("open") + 1];
      });
    expect(openTargets).toEqual(["http://localhost:4321/about"]);

    await browserClose("user_retry_loopback");
  });

  it("falls back to 127.0.0.1 when localhost keeps refusing (IPv4-only dev server)", async () => {
    const openTargets: string[] = [];
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const openIdx = args.indexOf("open");
        if (openIdx >= 0) {
          const target = args[openIdx + 1];
          openTargets.push(target);
          if (target.startsWith("http://localhost:4322")) {
            return { code: 1, stderr: "net::ERR_CONNECTION_REFUSED at http://localhost:4322/" };
          }
        }
        if (args.includes("get") && args.includes("url")) {
          return { code: 0, stdout: "http://127.0.0.1:4322/" };
        }
        if (args.includes("get") && args.includes("title")) {
          return { code: 0, stdout: "IPv4 App" };
        }
        return { code: 0, stdout: '- heading "App"' };
      }),
    );

    const res = await browserOpen("http://localhost:4322/", "user_ipv4_fallback");
    expect(res.ok).toBe(true);
    expect(openTargets).toContain("http://127.0.0.1:4322/");

    await browserClose("user_ipv4_fallback");
  }, 15000);

  it("restores the last good page and explains a refused loopback port", async () => {
    const openTargets: string[] = [];
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const openIdx = args.indexOf("open");
        if (openIdx >= 0) {
          const target = args[openIdx + 1];
          openTargets.push(target);
          if (target.includes(":4999")) {
            return { code: 1, stderr: "net::ERR_CONNECTION_REFUSED at http://localhost:4999/" };
          }
        }
        if (args.includes("get") && args.includes("url")) {
          return { code: 0, stdout: "http://localhost:4323/" };
        }
        if (args.includes("get") && args.includes("title")) {
          return { code: 0, stdout: "Good App" };
        }
        return { code: 0, stdout: '- heading "App"' };
      }),
    );

    const first = await browserOpen("http://localhost:4323/", "user_refused_restore");
    expect(first.ok).toBe(true);
    openTargets.length = 0;

    const failed = await browserOpen("http://localhost:4999/", "user_refused_restore");
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.error).toContain("not accepting connections");
    expect(failed.error).toContain("listening on another port");
    // The browser is left on the last good page, not on Chromium's error doc.
    expect(openTargets[openTargets.length - 1]).toBe("http://localhost:4323/");

    await browserClose("user_refused_restore");
  }, 20000);
});

describe("Agent browser control", () => {
  it("locks for the whole run, then releases without refusing later browser use", async () => {
    const scope = "conv:browser-run-1";
    const browserKey = "u1:conv:browser-run-1";
    const runId = beginBrowserControlScope(scope);
    expect(runId).toBeTruthy();
    expect(isBrowserControlStopped(scope)).toBe(false);

    const events: Array<Record<string, unknown>> = [];
    const onActivity = (payload: Record<string, unknown>) => events.push(payload);
    browserEvents.on("activity", onActivity);
    expect(
      registerBrowserControl(scope, browserKey, {
        source: "agent",
        tool: "browser_click",
        url: "http://localhost:5173/",
      }),
    ).toBe(runId);
    expect(isBrowserSessionControlledByAgent(browserKey)).toBe(true);
    endBrowserControlScope(scope);
    expect(isBrowserSessionControlledByAgent(browserKey)).toBe(false);
    browserEvents.off("activity", onActivity);

    expect(events.at(-1)).toMatchObject({
      scopeKey: scope,
      runId,
      active: false,
      tool: "browser_click",
    });
    // Ending a run is not a stop: the browser stays usable.
    expect(isBrowserControlStopped(scope)).toBe(false);
  });

  it("refuses CLI work after a user stop and re-enables it on the next run", async () => {
    const scope = "conv:browser-stop-1";
    const browserKey = "u1:conv:browser-stop-1";
    beginBrowserControlScope(scope);
    registerBrowserControl(scope, browserKey, { source: "agent", url: "http://localhost:5173/" });
    const events: Array<Record<string, unknown>> = [];
    const onActivity = (payload: Record<string, unknown>) => events.push(payload);
    browserEvents.on("activity", onActivity);
    expect(stopBrowserControl(scope)).toBe(true);
    browserEvents.off("activity", onActivity);

    expect(isBrowserControlStopped(scope)).toBe(true);
    expect(events.at(-1)).toMatchObject({ scopeKey: scope, active: false, tool: "browser_stop" });

    // The stop blocks further AGENT calls (the tool wrapper checks
    // isBrowserControlStopped); direct/user CLI calls stay usable.
    const res = await runBrowserCli(["get", "url"], browserKey);
    expect(res.ok).toBe(true);

    // The next agent turn re-enables browser control.
    beginBrowserControlScope(scope);
    expect(isBrowserControlStopped(scope)).toBe(false);
  });

  it("releases a stale lock when a new run starts without an end event", () => {
    const scope = "conv:browser-stale-lock";
    beginBrowserControlScope(scope);
    registerBrowserControl(scope, "u1:conv:browser-stale-lock", {
      source: "agent",
      tool: "browser_open",
    });
    const events: Array<Record<string, unknown>> = [];
    const onActivity = (payload: Record<string, unknown>) => events.push(payload);
    browserEvents.on("activity", onActivity);
    beginBrowserControlScope(scope);
    browserEvents.off("activity", onActivity);
    expect(events.at(-1)).toMatchObject({ scopeKey: scope, active: false });
  });

  it("kills the CLI process currently driving the session on stop", async () => {    const scope = "conv:browser-stop-2";
    const browserKey = "u1:conv:browser-stop-2";
    beginBrowserControlScope(scope);
    registerBrowserControl(scope, browserKey, { source: "agent" });
    const child = makeHangingChild();
    spawnMock.mockReturnValue(child);

    const pending = runBrowserCli(["eval", "1+1"], browserKey);
    await new Promise((r) => setTimeout(r, 20));
    expect(stopBrowserControl(scope)).toBe(true);
    expect(isBrowserSessionControlledByAgent(browserKey)).toBe(false);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");

    const res = await pending;
    expect(res.ok).toBe(false);
  });

  it("unroutes public private-host guards BEFORE opening a loopback URL and skips redundant same-tier guard installs", async () => {
    const key = "user_guard_transition";
    const calls: string[] = [];
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const joined = (args ?? []).join(" ");
        calls.push(joined);
        if (joined.includes("get url")) {
          return { code: 0, stdout: calls.some((c) => c.includes("open http://localhost:5173")) ? "http://localhost:5173/" : "https://example.com/" };
        }
        if (joined.includes("get title")) return { code: 0, stdout: "Test Page" };
        if (joined.includes("snapshot")) return { code: 0, stdout: '- heading "Ok"' };
        return { code: 0, stdout: "" };
      }),
    );

    const pub1 = await browserOpen("https://example.com/", key);
    expect(pub1.ok).toBe(true);
    const firstBatchCount = calls.filter((c) => c.includes("batch network route")).length;
    expect(firstBatchCount).toBe(1);

    // Same-tier public -> public skips redundant batch network route reinstall
    calls.length = 0;
    const pub2 = await browserOpen("https://example.com/other", key);
    expect(pub2.ok).toBe(true);
    expect(calls.some((c) => c.includes("batch network route"))).toBe(false);

    // Transition public -> loopback MUST unroute BEFORE opening localhost
    calls.length = 0;
    const local = await browserOpen("http://localhost:5173/", key);
    expect(local.ok).toBe(true);
    const unrouteIdx = calls.findIndex((c) => c.includes("network unroute"));
    const openLocalIdx = calls.findIndex((c) => c.includes("open http://localhost:5173/"));
    expect(unrouteIdx).toBeGreaterThanOrEqual(0);
    expect(openLocalIdx).toBeGreaterThan(unrouteIdx);

    await browserClose(key);
  });

  it("isolates colliding sanitized CLI session names while keeping clean keys unchanged", () => {
    expect(toCliSessionName("user_A")).toBe("user_A");
    expect(toCliSessionName("u:conv:1")).not.toBe(toCliSessionName("u_conv_1"));
    expect(toCliSessionName("u:a.b")).not.toBe(toCliSessionName("u:a_b"));
  });

  it("shares CLI chains, native bind gates, and control maps via globalThis across route chunks", () => {
    const g = globalThis as Record<string, unknown>;
    expect(g.__hermosBrowserCliChains).toBeInstanceOf(Map);
    expect(g.__hermosBrowserNativeBindGates).toBeInstanceOf(Map);
    expect(g.__hermosBrowserControls).toBeInstanceOf(Map);
    expect(g.__hermosBrowserActiveCliChildren).toBeInstanceOf(Map);
    expect(g.__hermosBrowserStoppedKeys).toBeInstanceOf(Set);
  });

  it("strips ANSI codes, classifies DNS/timeout errors, and skips contenteditable fallback on missing element", async () => {
    const key = "user_err_polish";
    mockCliSuccess();
    const okOpen = await browserOpen("https://example.com/", key);
    expect(okOpen.ok).toBe(true);

    // DNS failure returns immediately with clean message (no ANSI codes)
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const joined = (args ?? []).join(" ");
        if (joined.includes("open https://bad.invalid")) {
          return { code: 1, stderr: "\x1b[31mnet::ERR_NAME_NOT_RESOLVED\x1b[0m" };
        }
        return { code: 0, stdout: "https://example.com/" };
      }),
    );
    const dnsFail = await browserOpen("https://bad.invalid/", key);
    expect(dnsFail.ok).toBe(false);
    if (!dnsFail.ok) {
      expect(dnsFail.error).not.toContain("\x1b[");
      expect(dnsFail.error).toContain("DNS resolution failed");
    }

    // Missing element in browserType fails fast without clicking/Control+a/Backspace/inserttext
    const typeCalls: string[] = [];
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const joined = (args ?? []).join(" ");
        typeCalls.push(joined);
        if (joined.includes("fill")) return { code: 1, stderr: "Element not found: #missing" };
        return { code: 0, stdout: "" };
      }),
    );
    const missType = await browserType("#missing", "hello", key);
    expect(missType.ok).toBe(false);
    expect(typeCalls.some((c) => c.includes("keyboard inserttext"))).toBe(false);
    expect(typeCalls.some((c) => c.includes("press Control+a"))).toBe(false);

    await browserClose(key);
  });

  it("retries idempotent read-only snapshot once on transient daemon EOF error", async () => {
    const key = "user_eof_read";
    mockCliSuccess();
    expect((await browserOpen("https://example.com/", key)).ok).toBe(true);

    let snapAttempts = 0;
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const joined = (args ?? []).join(" ");
        if (joined.includes("snapshot")) {
          snapAttempts++;
          if (snapAttempts === 1) {
            return { code: 1, stderr: "Invalid response: EOF while parsing" };
          }
          return { code: 0, stdout: '- button "Retry OK"' };
        }
        return { code: 0, stdout: "https://example.com/" };
      }),
    );
    const snap = await browserSnapshot(key);
    expect(snap.ok).toBe(true);
    expect(snapAttempts).toBe(2);
    await browserClose(key);
  });

  it("recovers from Chrome exited early by closing stale daemon and switching to an ephemeral profile", async () => {
    const key = "user_early_exit";
    const calls: string[][] = [];
    let failedOnce = false;
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const argv = [...(args ?? [])];
        calls.push(argv);
        const joined = argv.join(" ");
        if (!failedOnce && joined.includes("open about:blank")) {
          failedOnce = true;
          return {
            code: 1,
            stderr: "Chrome exited early (exit code: 0) without writing DevToolsActivePort",
          };
        }
        if (joined.includes("get url")) return { code: 0, stdout: "https://www.youtube.com/" };
        if (joined.includes("get title")) return { code: 0, stdout: "YouTube" };
        if (joined.includes("snapshot")) return { code: 0, stdout: '- link "Home"' };
        return { code: 0, stdout: "" };
      }),
    );

    const res = await browserOpen("https://www.youtube.com/", key);
    expect(res.ok).toBe(true);
    expect(calls.some((a) => a.includes("close"))).toBe(true);
    const retryOpen = calls.filter((a) => a.includes("open") && a.includes("https://www.youtube.com/"));
    expect(retryOpen.length).toBeGreaterThanOrEqual(1);
    expect(retryOpen[0]).not.toContain("--profile");
    await browserClose(key);
  });

  it("recovers when an existing session hits Chrome exited early while opening a new URL", async () => {
    const key = "user_early_exit_existing";
    mockCliSuccess();
    expect((await browserOpen("https://example.com/", key)).ok).toBe(true);

    let crashedOnce = false;
    const calls: string[][] = [];
    spawnMock.mockImplementation((_cmd: string, args: string[]) =>
      makeMockChild(() => {
        const argv = [...(args ?? [])];
        calls.push(argv);
        const joined = argv.join(" ");
        if (!crashedOnce && joined.includes("open https://www.youtube.com/")) {
          crashedOnce = true;
          return {
            code: 1,
            stderr: "Chrome exited early (exit code: 21) without writing DevToolsActivePort",
          };
        }
        if (joined.includes("get url")) return { code: 0, stdout: "https://www.youtube.com/" };
        if (joined.includes("get title")) return { code: 0, stdout: "YouTube" };
        if (joined.includes("snapshot")) return { code: 0, stdout: '- link "YouTube"' };
        return { code: 0, stdout: "" };
      }),
    );

    const next = await browserOpen("https://www.youtube.com/", key);
    expect(next.ok).toBe(true);
    expect(crashedOnce).toBe(true);
    expect(calls.some((a) => a.includes("close"))).toBe(true);
    await browserClose(key);
  });
});
