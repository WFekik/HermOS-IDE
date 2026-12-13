// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { toast } from "sonner";
import {
  BrowserPanel,
  AgentCursorOverlay,
  computeFittedViewportDimensions,
  projectCursorToViewport,
} from "./browser-panel";
import { normalizeBrowserUrl, openBrowser, sendBrowserInput } from "@/components/browser/types";
import {
  buildKeyboardInputPayload,
  isBrowserFocusAddressBarShortcut,
  isComposingKeyEvent,
  isGlobalIdeShortcut,
  isPasteShortcut,
  resolveVirtualKeyCode,
} from "@/components/browser/keyboard";
import {
  isCanvasOneToOne,
  normalizeWheelDelta,
  projectClientPointToDevice,
  sanitizeRemoteCursor,
  snapViewportForDpr,
} from "@/components/browser/viewport";
import { useAppStore } from "@/stores/app-store";
import { apiGet, apiPost } from "@/lib/api-client";

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  ApiRequestError: class ApiRequestError extends Error {
    status = 500;
  },
}));

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock("@/lib/browser-client", () => ({
  subscribeBrowserEvents: vi.fn(() => () => {}),
}));

const nativeMocks = vi.hoisted(() => ({
  getNativeCapabilities: vi.fn().mockResolvedValue(null),
  fetchNativeServerCapabilities: vi.fn().mockResolvedValue(null),
  fetchNativeTargets: vi.fn().mockResolvedValue([]),
  createNativeWebview: vi.fn().mockResolvedValue({ created: true }),
  bindNativeSession: vi.fn().mockResolvedValue(false),
  closeNativeWebview: vi.fn().mockResolvedValue(true),
  setNativeWebviewBounds: vi.fn().mockResolvedValue(true),
  navigateNativeWebview: vi.fn().mockResolvedValue(true),
  focusNativeWebview: vi.fn().mockResolvedValue(true),
  onNativeWebviewNav: vi.fn().mockResolvedValue(null),
  onNativeWebviewPopup: vi.fn().mockResolvedValue(null),
  syncNativeUrl: vi.fn().mockResolvedValue(undefined),
  unbindNativeSession: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/lib/native-browser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/native-browser")>();
  return { ...actual, ...nativeMocks };
});

const loopbackState = vi.hoisted(() => ({ value: true }));

vi.mock("@/components/browser/viewport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/browser/viewport")>();
  return { ...actual, isLoopbackClientHost: () => loopbackState.value };
});

class MockEventSource {
  static instances: MockEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    MockEventSource.instances.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  close() {}
}

function renderPanel() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <BrowserPanel />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe("BrowserPanel Unified Live Preview", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { subscribeBrowserEvents } = await import("@/lib/browser-client");
    vi.mocked(subscribeBrowserEvents).mockImplementation(() => () => {});
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }))));
    useAppStore.setState({
      browserAgentActive: false,
      browserActivity: { active: false, source: null, tool: null, url: null, conversationId: null },
      chatLayoutMode: "normal",
      chatPeekOpen: false,
    });
  });

  afterEach(() => {
    cleanup();
    MockEventSource.instances = [];
    // Native-capability mocks must not leak into screencast-path tests.
    loopbackState.value = true;
    nativeMocks.getNativeCapabilities.mockResolvedValue(null);
    nativeMocks.fetchNativeTargets.mockResolvedValue([]);
    nativeMocks.createNativeWebview.mockResolvedValue({ created: true });
    nativeMocks.bindNativeSession.mockResolvedValue(false);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders unified empty state without 3-mode switcher and shows integrated Chromium install card when missing", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url === "/api/browser/session") return { session: null } as any;
      if (url === "/api/browser/runtime") {
        return {
          status: {
            ready: false,
            source: "none",
            executablePath: null,
            managedDir: "/tmp/runtime",
            installing: false,
          },
        } as any;
      }
      return {} as any;
    });

    renderPanel();

    await waitFor(() => {
      expect(screen.getByText("Download Integrated Chromium")).toBeTruthy();
    });
    expect(screen.queryByText("browser_mirror")).toBeNull();
    expect(screen.queryByText("browser_snapshot")).toBeNull();
  });

  it("renders the native pane and binds the session when a native webview is supported", async () => {
    const TARGET = "ABCDEF0123456789ABCDEF0123456789";
    nativeMocks.getNativeCapabilities.mockResolvedValue({ supported: true, cdpPort: 9222 });
    nativeMocks.fetchNativeServerCapabilities.mockResolvedValue({
      cdpPort: 9222,
      attached: false,
      targetId: null,
    });
    nativeMocks.fetchNativeTargets
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ id: TARGET, type: "page", url: "about:blank" }]);
    nativeMocks.createNativeWebview.mockResolvedValue({ created: true });
    nativeMocks.bindNativeSession.mockResolvedValue(true);

    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url === "/api/browser/session") {
        return {
          session: {
            id: "s-native",
            url: "http://localhost:4200",
            title: "Dev App",
            createdAt: Date.now(),
            trust: "trusted-loopback",
            seq: 1,
          },
        } as any;
      }
      if (url === "/api/browser/downloads") return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return {
          status: {
            ready: true,
            source: "system-edge",
            executablePath: "C:\\Edge\\msedge.exe",
            managedDir: "/tmp/runtime",
            installing: false,
          },
        } as any;
      }
      return {} as any;
    });

    renderPanel();

    await waitFor(() => {
      expect(screen.getByTestId("browser-native-placeholder")).toBeTruthy();
    });
    expect(document.querySelector("canvas")).toBeNull();
    expect(nativeMocks.createNativeWebview).toHaveBeenCalled();
    await waitFor(() => {
      expect(nativeMocks.bindNativeSession).toHaveBeenCalledWith(undefined, TARGET, 9222);
    });

    nativeMocks.getNativeCapabilities.mockResolvedValue(null);
    nativeMocks.fetchNativeTargets.mockResolvedValue([]);
  });

  it("locks the viewport and navigation while a subagent controls the browser, and stops on demand", async () => {
    loopbackState.value = false;
    useAppStore.setState({
      browserAgentActive: true,
      browserActivity: {
        active: true,
        source: "subagent",
        tool: "browser_click",
        url: "http://localhost:4200",
        conversationId: "c1",
        sessionKey: "conv:c1",
      },
      chatLayoutMode: "collapsed",
      chatPeekOpen: false,
    });

    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url === "/api/browser/session") {
        return {
          session: {
            id: "s1",
            url: "http://localhost:4200",
            title: "Dev App",
            createdAt: Date.now(),
            trust: "trusted-loopback",
            seq: 1,
          },
        } as any;
      }
      if (url === "/api/browser/downloads") return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return {
          status: {
            ready: true,
            source: "system-edge",
            executablePath: "C:\\Edge\\msedge.exe",
            managedDir: "/tmp/runtime",
            installing: false,
          },
        } as any;
      }
      return {} as any;
    });

    renderPanel();

    await waitFor(() => {
      expect(screen.getByLabelText("browser_stop_agent")).toBeTruthy();
    });
    // The lock is silent: no controlling strip or overlay text.
    expect(screen.queryByText("Subagent is browsing…")).toBeNull();
    expect(screen.queryByText("browser_agent_controlling")).toBeNull();

    // Peek Chat stays available while the browser itself is locked.
    fireEvent.click(screen.getByLabelText("Peek Chat"));
    expect(useAppStore.getState().chatPeekOpen).toBe(true);

    // Emit a live stream frame and verify the locked viewport renders.
    await waitFor(() => expect(MockEventSource.instances.length).toBeGreaterThan(0));
    const streamEs = MockEventSource.instances.find((i) => i.url === "/api/browser/stream");
    expect(streamEs).toBeDefined();
    act(() => {
      streamEs!.onmessage?.({
        data: JSON.stringify({
          type: "frame",
          seq: 1,
          data: "ZmFrZWpwZWc=",
          metadata: { deviceWidth: 1280, deviceHeight: 720 },
        }),
      });
    });

    await waitFor(() => {
      expect(screen.getByLabelText("Live browser viewport for http://localhost:4200")).toBeTruthy();
    });

    expect(screen.getByTestId("browser-agent-lock")).toBeTruthy();
    expect((screen.getByLabelText("Back") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("browser_url") as HTMLInputElement).disabled).toBe(true);

    // Pointer input must not reach the agent's page while it is locked.
    const viewport = screen.getByLabelText("Live browser viewport for http://localhost:4200");
    fireEvent.mouseDown(viewport, { button: 0, clientX: 50, clientY: 50 });
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith(
      "/api/browser/input",
      expect.objectContaining({ method: "POST" }),
    );

    // The stop control releases the lock and tells the server to stop the agent.
    fireEvent.click(screen.getByLabelText("browser_stop_agent"));
    await waitFor(() => {
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith("/api/browser/stop", {
        sessionKey: "conv:c1",
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("browser-agent-lock")).toBeNull();
    });
    fireEvent.mouseDown(viewport, { button: 0, clientX: 50, clientY: 50 });
    expect(vi.mocked(fetch)).toHaveBeenCalledWith(
      "/api/browser/input",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("shows the agent browser activity trail in the header popover", async () => {
    useAppStore.setState({
      browserActivityTrails: {
        "tab-activity": [
          { id: "s1", tool: "browser_open", url: "http://localhost:4200/", at: 1, done: true },
          { id: "s2", tool: "browser_click", url: "http://localhost:4200/", at: 2, done: false },
        ],
      },
      browserActivityRunIds: { "tab-activity": "run-1" },
      lastBrowserActivityScope: "tab-activity",
    });
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url === "/api/browser/session") return { session: null } as any;
      if (url === "/api/browser/downloads") return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return {
          status: {
            ready: true,
            source: "system-edge",
            executablePath: "C:\\Edge\\msedge.exe",
            managedDir: "/tmp/runtime",
            installing: false,
          },
        } as any;
      }
      return {} as any;
    });

    renderPanel();

    fireEvent.click(await screen.findByLabelText("browser_activity"));
    expect(await screen.findByText("Browser open")).toBeTruthy();
    expect(screen.getByText("Browser click")).toBeTruthy();
    expect(screen.getAllByText("http://localhost:4200/").length).toBeGreaterThan(0);
  });

  it("triggers runtime provisioning via POST /api/browser/runtime", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url === "/api/browser/session") return { session: null } as any;
      if (url === "/api/browser/runtime") {
        return {
          status: {
            ready: false,
            source: "none",
            executablePath: null,
            managedDir: "/tmp/runtime",
            installing: false,
          },
        } as any;
      }
      return {} as any;
    });
    vi.mocked(apiPost).mockResolvedValueOnce({
      ok: true,
      status: {
        ready: true,
        source: "managed",
        executablePath: "/tmp/runtime/chrome",
        managedDir: "/tmp/runtime",
        installing: false,
      },
    } as any);

    renderPanel();
    const btn = await screen.findByText("Download Integrated Chromium");
    fireEvent.click(btn);
    await waitFor(() => {
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith(
        "/api/browser/runtime",
        {},
        expect.objectContaining({ timeoutMs: 300000 }),
      );
    });
  });

  it("wraps navigation and action groups cleanly without overlapping and excludes self-port localhost:3000 quick link", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url === "/api/browser/session") return { session: null } as any;
      if (url === "/api/browser/runtime") {
        return {
          status: {
            ready: true,
            source: "system",
            executablePath: "/usr/bin/chromium",
            managedDir: "/tmp/runtime",
            installing: false,
          },
        } as any;
      }
      return {} as any;
    });

    renderPanel();
    const toolbar = await screen.findByTestId("browser-toolbar");
    const navGroup = screen.getByTestId("browser-toolbar-nav");
    const actionsGroup = screen.getByTestId("browser-toolbar-actions");
    const urlInput = screen.getByLabelText("browser_url");

    expect(toolbar.className).toContain("flex-wrap");
    expect(navGroup.className).toContain("min-w-[260px]");
    expect(navGroup.className).toContain("max-w-full");
    expect(navGroup.className).toContain("overflow-hidden");
    expect(navGroup.className).toContain("flex-1");
    expect(urlInput.parentElement?.className).toContain("min-w-[80px]");
    expect(actionsGroup.className).toContain("shrink-0");
    expect(navGroup.contains(urlInput)).toBe(true);
    expect(actionsGroup.contains(urlInput)).toBe(false);

    expect(screen.queryByText("localhost:3000")).toBeNull();
    expect(screen.queryByText("localhost:5173")).toBeNull();
    expect(screen.getByText("github.com")).toBeTruthy();
  });

  it("displays a dismissible error banner when navigation fails and rejects { ok: false } envelopes defensively", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url === "/api/browser/session") return { session: null } as any;
      if (url === "/api/browser/runtime") {
        return {
          status: {
            ready: true,
            source: "system",
            executablePath: "/usr/bin/chromium",
            managedDir: "/tmp/runtime",
            installing: false,
          },
        } as any;
      }
      return {} as any;
    });

    // 1. Defensive check in types.ts openBrowser
    vi.mocked(apiPost).mockResolvedValueOnce({ ok: false, error: "Target blocked." } as any);
    await expect(openBrowser("https://blocked.test")).rejects.toThrow("Target blocked.");

    // 2. Visible dismissible alert banner in BrowserPanel
    vi.mocked(apiPost).mockRejectedValueOnce(new Error("Browser failed to open page."));
    renderPanel();
    const urlInput = await screen.findByLabelText("browser_url");
    fireEvent.change(urlInput, { target: { value: "github.com" } });
    fireEvent.keyDown(urlInput, { key: "Enter" });

    const banner = await screen.findByTestId("browser-error-banner");
    expect(banner.textContent).toContain("Browser failed to open page.");

    fireEvent.click(screen.getByLabelText("Dismiss browser error"));
    expect(screen.queryByTestId("browser-error-banner")).toBeNull();
  });

  it("attaches wheel listener after liveFrame arrives, projects letterboxed coordinates accurately, sends Enter text, and rejects failed input", async () => {
    loopbackState.value = false;
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url === "/api/browser/session") {
        return {
          session: {
            id: "s-live",
            url: "http://localhost:5173",
            title: "Vite App",
            createdAt: Date.now(),
            trust: "trusted-loopback",
            seq: 1,
          },
        } as any;
      }
      if (url === "/api/browser/downloads") return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return {
          status: {
            ready: true,
            source: "system-edge",
            executablePath: "C:\\Edge\\msedge.exe",
            managedDir: "/tmp/runtime",
            installing: false,
          },
        } as any;
      }
      return {} as any;
    });

    renderPanel();
    await waitFor(() => expect(MockEventSource.instances.length).toBeGreaterThan(0));
    const streamEs = MockEventSource.instances.find((i) => i.url === "/api/browser/stream");
    expect(streamEs).toBeDefined();

    // Emit frame AFTER initial mount (when viewportRef was initially null)
    act(() => {
      streamEs!.onmessage?.({
        data: JSON.stringify({
          type: "frame",
          seq: 1,
          data: "ZmFrZWpwZWc=",
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
        }),
      });
    });

    const viewport = await screen.findByLabelText("Live browser viewport for http://localhost:5173");
    const img = viewport.querySelector("img") as HTMLImageElement;
    expect(img).toBeTruthy();

    // Simulate horizontal letterboxing: 800x400 box for 1280x800 (1.6) frame -> 640x400 image offset +80px left
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 50,
      width: 800,
      height: 400,
      right: 900,
      bottom: 450,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    });

    const wheelEvent = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      clientX: 500, // center of 180..820 -> x = 640
      clientY: 250, // center of 50..450 -> y = 400
      deltaY: 120,
    });
    viewport.dispatchEvent(wheelEvent);
    expect(wheelEvent.defaultPrevented).toBe(true);

    // Click at clientX=340 -> (340-180)/640 * 1280 = 320, clientY=150 -> (150-50)/400 * 800 = 200
    fireEvent.mouseDown(viewport, { button: 0, clientX: 340, clientY: 150 });
    expect(document.activeElement).toBe(viewport);

    fireEvent.keyDown(viewport, { key: "Enter", code: "Enter" });

    const fetchCalls = vi.mocked(fetch).mock.calls.filter((c) => c[0] === "/api/browser/input");
    const payloads = fetchCalls.map((c) => JSON.parse((c[1] as { body: string }).body));

    expect(payloads).toContainEqual(
      expect.objectContaining({ type: "input_mouse", eventType: "mouseWheel", x: 640, y: 400, deltaY: 120 }),
    );
    expect(payloads).toContainEqual(
      expect.objectContaining({ type: "input_mouse", eventType: "mousePressed", x: 320, y: 200 }),
    );
    expect(payloads).toContainEqual(
      expect.objectContaining({ type: "input_keyboard", eventType: "keyDown", key: "Enter", text: "\r" }),
    );

    // sendBrowserInput rejects failed HTTP/envelope responses
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "No active browser session." }), {
        status: 422,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await expect(
      sendBrowserInput({ type: "insert_text", text: "hi" }),
    ).rejects.toThrow("No active browser session.");
  });

  it("resets refs and viewport cleanly on sessionKey change and avoids React re-renders on subsequent same-size frames", async () => {
    loopbackState.value = false;
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session?sessionKey=tab-1")) {
        return {
          session: {
            id: "s1",
            url: "http://localhost:5173",
            title: "Tab 1",
            createdAt: Date.now(),
            trust: "trusted-loopback",
            seq: 1,
          },
        } as any;
      }
      if (url.startsWith("/api/browser/session?sessionKey=tab-2")) {
        return { session: null } as any;
      }
      if (url === "/api/browser/downloads" || url.startsWith("/api/browser/downloads?")) {
        return { downloads: [] } as any;
      }
      if (url === "/api/browser/runtime") {
        return {
          status: {
            ready: true,
            source: "system-edge",
            executablePath: "C:\\Edge\\msedge.exe",
            managedDir: "/tmp/runtime",
            installing: false,
          },
        } as any;
      }
      return {} as any;
    });

    let renders = 0;
    const SpyPanel = ({ sessionKey }: { sessionKey?: string }) => {
      renders += 1;
      return <BrowserPanel sessionKey={sessionKey} />;
    };

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <SpyPanel sessionKey="tab-1" />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(MockEventSource.instances.some((i) => i.url.includes("tab-1"))).toBe(true));
    const stream1 = MockEventSource.instances.find((i) => i.url.includes("tab-1"))!;
    act(() => {
      stream1.onmessage?.({
        data: JSON.stringify({
          type: "frame",
          seq: 1,
          data: "ZnJhbWUx",
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
        }),
      });
    });

    const viewport = await screen.findByLabelText("Live browser viewport for http://localhost:5173");
    const img = viewport.querySelector("img") as HTMLImageElement;
    const rendersAfterFirstFrame = renders;

    act(() => {
      stream1.onmessage?.({
        data: JSON.stringify({
          type: "frame",
          seq: 2,
          data: "ZnJhbWUy",
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
        }),
      });
    });
    await waitFor(() => expect(img.getAttribute("src")).toContain("ZnJhbWUy"));
    expect(renders).toBe(rendersAfterFirstFrame);

    // Switch sessionKey on the live instance -> old session/frame clears cleanly
    rerender(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <SpyPanel sessionKey="tab-2" />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByLabelText("Live browser viewport for http://localhost:5173")).toBeNull();
    });
  });

  it("auto-opens initialUrl with sessionKey scoping, shows rounded omnibox + google.com quick link, and suppresses 'Opened' toasts", async () => {
    loopbackState.value = false;
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) return { session: null } as any;
      if (url.startsWith("/api/browser/downloads")) return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return {
          status: {
            ready: true,
            source: "system-edge",
            executablePath: "C:\\Edge\\msedge.exe",
            managedDir: "/tmp/runtime",
            installing: false,
          },
        } as any;
      }
      return {} as any;
    });
    vi.mocked(apiPost).mockResolvedValueOnce({
      ok: true,
      session: {
        id: "s-init",
        url: "https://google.com",
        title: "Google",
        createdAt: Date.now(),
        trust: "public",
        seq: 1,
      },
      title: "Google",
      snapshot: '- heading "Google"',
      trust: "public",
    } as any);

    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <BrowserPanel sessionKey="tab-omnibox" initialUrl="google.com" />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith(
        "/api/browser/open",
        expect.objectContaining({
          url: "https://google.com",
          sessionKey: "tab-omnibox",
        }),
        expect.anything(),
      );
    });

    // No noisy "Opened ..." toast on navigation
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled();

    // Rounded pill omnibox & scoped stream query
    const urlInput = screen.getByLabelText("browser_url");
    expect(urlInput.parentElement?.className).toContain("rounded-full");
    await waitFor(() => {
      expect(
        MockEventSource.instances.some((i) => i.url === "/api/browser/stream?sessionKey=tab-omnibox"),
      ).toBe(true);
    });
  });

  it("exposes general quick links without hardcoded dev ports in empty state", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) return { session: null } as any;
      if (url === "/api/browser/runtime") {
        return {
          status: {
            ready: true,
            source: "system-edge",
            executablePath: "C:\\Edge\\msedge.exe",
            managedDir: "/tmp/runtime",
            installing: false,
          },
        } as any;
      }
      return {} as any;
    });

    renderPanel();
    expect(await screen.findByText("google.com")).toBeTruthy();
    expect(screen.getByText("github.com")).toBeTruthy();
    expect(screen.queryByText("localhost:5173")).toBeNull();
  });

  it("blocks non-http(s) hrefs on Open in new tab and deduplicates console feed across events/stream", async () => {
    loopbackState.value = false;
    const { subscribeBrowserEvents } = await import("@/lib/browser-client");
    let emitBrowserEvent: ((ev: MessageEvent) => void) | null = null;
    vi.mocked(subscribeBrowserEvents).mockImplementation((onEvt) => {
      emitBrowserEvent = onEvt;
      return () => {};
    });

    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        return {
          session: {
            id: "s-sec",
            url: "javascript:alert(1)",
            title: "Bad",
            createdAt: Date.now(),
            trust: "public",
            seq: 1,
          },
        } as any;
      }
      if (url.startsWith("/api/browser/downloads")) return { downloads: [] } as any;
      if (url.startsWith("/api/browser/console")) return { console: "", errors: "" } as any;
      if (url === "/api/browser/runtime") {
        return { status: { ready: true, source: "system", executablePath: null, managedDir: "", installing: false } } as any;
      }
      return {} as any;
    });

    renderPanel();
    await waitFor(() => expect(MockEventSource.instances.length).toBeGreaterThan(0));
    expect(screen.queryByLabelText("browser_open_new_tab")).toBeNull();

    // Open inspector -> Console tab
    fireEvent.click(screen.getByRole("button", { name: /Show Elements & Console/i }));
    fireEvent.click(screen.getByRole("button", { name: /^Console$/i }));

    const streamEs = MockEventSource.instances.find((i) => i.url === "/api/browser/stream")!;
    act(() => {
      emitBrowserEvent?.(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "console", entry: "hello world" }),
        }),
      );
      streamEs.onmessage?.({
        data: JSON.stringify({ type: "console", entry: "hello world" }),
      });
    });

    expect(screen.getAllByText("hello world")).toHaveLength(1);

    // Clear clears consoleFeed
    fireEvent.click(screen.getByRole("button", { name: /^Clear$/i }));
    await waitFor(() => {
      expect(screen.queryByText("hello world")).toBeNull();
    });
  });

  it("connects via direct loopback WebSocket for full-FPS frames and <1ms input dispatch when mode=info succeeds", async () => {
    class MockWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      static instances: MockWebSocket[] = [];
      readyState = 0;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        MockWebSocket.instances.push(this);
        queueMicrotask(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
        });
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = MockWebSocket.CLOSED;
      }
    }

    vi.stubGlobal("WebSocket", MockWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (input: string) => {
        if (input.includes("mode=info")) {
          return new Response(
            JSON.stringify({ port: 49333, wsUrl: "ws://127.0.0.1:49333/?pacing=ack&maxFps=0" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }));
      }),
    );

    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        return {
          session: {
            id: "s-ws",
            url: "http://localhost:5173",
            title: "WS App",
            createdAt: Date.now(),
            trust: "trusted-loopback",
            seq: 1,
          },
        } as any;
      }
      if (url.startsWith("/api/browser/downloads")) return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return { status: { ready: true, source: "system-edge", executablePath: "msedge.exe", managedDir: "", installing: false } } as any;
      }
      return {} as any;
    });

    renderPanel();

    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0];
    expect(ws.url).toBe("ws://127.0.0.1:49333/?pacing=ack&maxFps=0");

    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: "frame",
          seq: 9,
          data: "ZmFrZWpwZWc=",
          metadata: { deviceWidth: 1024, deviceHeight: 768 },
        }),
      });
    });

    const viewport = await screen.findByLabelText("Live browser viewport for http://localhost:5173");
    expect(viewport.style.width).toBe("1024px");
    expect(viewport.style.height).toBe("768px");

    fireEvent.mouseDown(viewport, { button: 0, clientX: 100, clientY: 100 });
    expect(ws.sent.some((m) => m.includes('"mousePressed"'))).toBe(true);
    // Input bypassed HTTP POST /api/browser/input when WS is open
    const inputHttpCalls = vi.mocked(fetch).mock.calls.filter((c) => c[0] === "/api/browser/input");
    expect(inputHttpCalls).toHaveLength(0);
  });

  it("forwards Backspace/Delete with CDP virtual key codes without double-firing, supports IME composition, and serializes HTTP key input", async () => {
    loopbackState.value = false;
    let resolveFirstFetch!: () => void;
    let firstKeyFetchPending = true;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.type === "input_keyboard" && body.key === "Backspace" && firstKeyFetchPending) {
          firstKeyFetchPending = false;
          await new Promise<void>((resolve) => {
            resolveFirstFetch = resolve;
          });
        }
        return new Response(JSON.stringify({ ok: true }));
      }),
    );

    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        return {
          session: {
            id: "s-kbd",
            url: "https://www.google.com",
            title: "Google",
            createdAt: Date.now(),
            trust: "public",
            seq: 1,
          },
        } as any;
      }
      if (url.startsWith("/api/browser/downloads")) return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return {
          status: { ready: true, source: "system-edge", executablePath: "msedge.exe", managedDir: "", installing: false },
        } as any;
      }
      return {} as any;
    });

    renderPanel();
    await waitFor(() => expect(MockEventSource.instances.length).toBeGreaterThan(0));
    const streamEs = MockEventSource.instances.find((i) => i.url === "/api/browser/stream")!;
    act(() => {
      streamEs.onmessage?.({
        data: JSON.stringify({
          type: "frame",
          seq: 1,
          data: "ZmFrZQ==",
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
        }),
      });
    });

    const viewport = await screen.findByLabelText("Live browser viewport for https://www.google.com");
    fireEvent.mouseDown(viewport, { button: 0, clientX: 200, clientY: 200 });
    expect(document.activeElement).toBe(viewport);

    // 1. Capture-phase native Backspace + Delete while viewport is focused (no double-dispatch)
    const backspaceEvt = new KeyboardEvent("keydown", {
      key: "Backspace",
      code: "Backspace",
      bubbles: true,
      cancelable: true,
    });
    viewport.dispatchEvent(backspaceEvt);
    expect(backspaceEvt.defaultPrevented).toBe(true);

    // Second key arrives while first Backspace HTTP fetch is still pending -> queued in order
    const deleteEvt = new KeyboardEvent("keydown", {
      key: "Delete",
      code: "Delete",
      bubbles: true,
      cancelable: true,
    });
    viewport.dispatchEvent(deleteEvt);
    expect(deleteEvt.defaultPrevented).toBe(true);

    // Before first fetch resolves, Delete must wait in FIFO queue
    const kbdPayloadsBeforeResolve = vi
      .mocked(fetch)
      .mock.calls.filter((c) => c[0] === "/api/browser/input")
      .map((c) => JSON.parse((c[1] as { body: string }).body))
      .filter((p) => p.type === "input_keyboard");
    expect(kbdPayloadsBeforeResolve).toHaveLength(1);
    expect(kbdPayloadsBeforeResolve[0]).toMatchObject({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
    });
    expect(kbdPayloadsBeforeResolve[0].text).toBeUndefined();

    resolveFirstFetch();
    await waitFor(() => {
      const kbdPayloads = vi
        .mocked(fetch)
        .mock.calls.filter((c) => c[0] === "/api/browser/input")
        .map((c) => JSON.parse((c[1] as { body: string }).body))
        .filter((p) => p.type === "input_keyboard");
      expect(kbdPayloads).toHaveLength(2);
      expect(kbdPayloads[1]).toMatchObject({
        type: "input_keyboard",
        eventType: "keyDown",
        key: "Delete",
        code: "Delete",
        windowsVirtualKeyCode: 46,
        nativeVirtualKeyCode: 46,
      });
      expect(kbdPayloads[1].text).toBeUndefined();
    });

    // 2. IME composition ignores intermediate keyDown and commits via insert_text
    fireEvent.compositionStart(viewport);
    fireEvent.keyDown(viewport, { key: "a", code: "KeyA" });
    fireEvent.compositionEnd(viewport, { data: "日本語" });

    await waitFor(() => {
      const calls = vi
        .mocked(fetch)
        .mock.calls.filter((c) => c[0] === "/api/browser/input")
        .map((c) => JSON.parse((c[1] as { body: string }).body));
      expect(calls).toContainEqual({ type: "insert_text", text: "日本語" });
      expect(calls.some((c) => c.type === "input_keyboard" && c.key === "a")).toBe(false);
    });
  });

  it("renders crisp HiDPI live JPEG frames onto canvas with high-quality smoothing", async () => {
    const drawImage = vi.fn();
    const ctxMock = {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low" as ImageSmoothingQuality,
      drawImage,
      clearRect: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctxMock as any);

    const mockBitmap = { width: 1600, height: 1000, close: vi.fn() };
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(mockBitmap));

    class MockWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      static instances: MockWebSocket[] = [];
      readyState = 0;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        MockWebSocket.instances.push(this);
        queueMicrotask(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
        });
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = MockWebSocket.CLOSED;
      }
    }

    vi.stubGlobal("WebSocket", MockWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (input: string) => {
        if (input.includes("mode=info")) {
          return new Response(
            JSON.stringify({ port: 49334, wsUrl: "ws://127.0.0.1:49334/?pacing=ack&maxFps=0" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }));
      }),
    );

    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        return {
          session: {
            id: "s-hidpi",
            url: "https://example.com",
            title: "Example",
            createdAt: Date.now(),
            trust: "public",
            seq: 1,
          },
        } as any;
      }
      if (url.startsWith("/api/browser/downloads")) return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return { status: { ready: true, source: "system-edge", executablePath: "msedge.exe", managedDir: "", installing: false } } as any;
      }
      return {} as any;
    });

    renderPanel();
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0];

    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: "frame",
          seq: 12,
          data: "/9j/ZmFrZWpwZWc=",
          metadata: { deviceWidth: 800, deviceHeight: 500 },
        }),
      });
    });

    const viewport = await screen.findByLabelText("Live browser viewport for https://example.com");
    const canvas = viewport.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas).toBeTruthy();

    await waitFor(() => {
      expect(drawImage).toHaveBeenCalledWith(mockBitmap, 0, 0);
    });
    expect(canvas.width).toBe(1600);
    expect(canvas.height).toBe(1000);
    expect(ctxMock.imageSmoothingEnabled).toBe(true);
    expect(ctxMock.imageSmoothingQuality).toBe("high");
    expect(ws.sent).toContain(JSON.stringify({ type: "ack", seq: 12 }));
    // Live JPEG is the designed format now: no PNG-upgrade polling.
    expect(
      vi.mocked(fetch).mock.calls.some((c) => String(c[0]).includes("upgrade=1")),
    ).toBe(false);
  });

  it("never polls for PNG upgrades across interleaved JPEG/PNG frames", async () => {
    class Socket {
      static OPEN = 1;
      static instances: Socket[] = [];
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() {
        Socket.instances.push(this);
        queueMicrotask(() => {
          this.readyState = Socket.OPEN;
          this.onopen?.();
        });
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", Socket);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (input: string) => {
        if (input.includes("mode=info")) {
          return new Response(
            JSON.stringify({ port: 49500, wsUrl: "ws://127.0.0.1:49500/?pacing=ack" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }));
      }),
    );
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        return {
          session: {
            id: "s-upgrades",
            url: "https://example.com",
            title: "Example",
            createdAt: Date.now(),
            trust: "public",
            seq: 1,
          },
        } as any;
      }
      return {} as any;
    });

    renderPanel();
    await vi.waitFor(() => expect(Socket.instances).toHaveLength(1));
    const ws = Socket.instances[0];
    vi.useFakeTimers();
    try {
      const sendFrame = (jpeg: boolean) =>
        act(() => {
          ws.onmessage?.({
            data: JSON.stringify({
              type: "frame",
              data: jpeg ? "/9j/ZmFrZWpwZWc=" : "iVBORw0KGgoAAAANSUhEUg==",
              metadata: { deviceWidth: 800, deviceHeight: 500 },
            }),
          });
        });

      sendFrame(true);
      act(() => vi.advanceTimersByTime(2600));
      sendFrame(false);
      sendFrame(false);
      act(() => vi.advanceTimersByTime(2600));
      sendFrame(true);
      act(() => vi.advanceTimersByTime(2600));
      sendFrame(true);
      act(() => vi.advanceTimersByTime(2600));
      sendFrame(true);

      const upgrades = vi
        .mocked(fetch)
        .mock.calls.filter((c) => String(c[0]).includes("mode=info&upgrade=1"));
      expect(upgrades).toHaveLength(0);
      await act(async () => {});
    } finally {
      vi.useRealTimers();
    }
  });

  it("displays real OS Downloads directory, live SSE download toast, and quick actions (open / open folder / copy path / copy to workspace)", async () => {
    const { subscribeBrowserEvents } = await import("@/lib/browser-client");
    let emitBrowserEvent: ((ev: MessageEvent) => void) | null = null;
    vi.mocked(subscribeBrowserEvents).mockImplementation((onEvt) => {
      emitBrowserEvent = onEvt;
      return () => {};
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        return {
          session: {
            id: "s-dl",
            url: "https://example.com/files",
            title: "Files",
            createdAt: Date.now(),
            trust: "public",
            seq: 1,
          },
        } as any;
      }
      if (url.startsWith("/api/browser/downloads")) {
        return {
          downloadsDir: "C:\\Users\\Test\\Downloads",
          downloads: [
            {
              fileName: "report.pdf",
              filePath: "C:\\Users\\Test\\Downloads\\report.pdf",
              sizeBytes: 2048,
              modifiedAt: 1700000000000,
              state: "completed",
            },
          ],
        } as any;
      }
      if (url === "/api/browser/runtime") {
        return { status: { ready: true, source: "system-edge", executablePath: "msedge.exe", managedDir: "", installing: false } } as any;
      }
      return {} as any;
    });

    vi.mocked(apiPost).mockResolvedValue({ ok: true } as any);

    renderPanel();

    const trigger = await screen.findByTestId("browser-downloads-trigger");
    await waitFor(() => expect(trigger.textContent).toContain("1"));

    // Emit SSE download event -> updates badge & shows actionable toast with OS path
    act(() => {
      emitBrowserEvent?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "download",
            sessionKey: "u1",
            downloadsDir: "C:\\Users\\Test\\Downloads",
            file: {
              fileName: "archive.zip",
              filePath: "C:\\Users\\Test\\Downloads\\archive.zip",
              sizeBytes: 4096,
              modifiedAt: 1700000005000,
              state: "completed",
            },
          }),
        }),
      );
    });

    expect(vi.mocked(toast.success)).toHaveBeenCalledWith(
      "Downloaded archive.zip",
      expect.objectContaining({
        description: "Saved to C:\\Users\\Test\\Downloads\\archive.zip",
      }),
    );

    // Open popover and verify OS Downloads directory + Open / Folder / Copy path / Copy to workspace
    fireEvent.click(trigger);

    const dirEl = await screen.findByTestId("browser-downloads-dir");
    expect(dirEl.textContent).toBe("C:\\Users\\Test\\Downloads");

    fireEvent.click(screen.getByLabelText("Open report.pdf"));
    await waitFor(() => {
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith(
        "/api/browser/downloads",
        { action: "open", fileName: "report.pdf" },
      );
    });

    fireEvent.click(screen.getByLabelText("Open folder for report.pdf"));
    await waitFor(() => {
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith(
        "/api/browser/downloads",
        { action: "reveal", fileName: "report.pdf" },
      );
    });

    fireEvent.click(screen.getByLabelText("Copy path for report.pdf"));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("C:\\Users\\Test\\Downloads\\report.pdf");
    });

    fireEvent.click(screen.getByLabelText("Copy downloads folder path"));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("C:\\Users\\Test\\Downloads");
    });

    fireEvent.click(screen.getByLabelText("Open downloads folder"));
    await waitFor(() => {
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith(
        "/api/browser/downloads",
        { action: "reveal" },
      );
    });
  });

  it("reports clamped HiDPI viewport dimensions and deviceScaleFactor via ResizeObserver", async () => {
    const origDpr = window.devicePixelRatio;
    Object.defineProperty(window, "devicePixelRatio", { value: 1.5, configurable: true });
    class MockResizeObserver {
      private cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
      }
      observe() {
        this.cb();
      }
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 280,
      height: 520,
      left: 0,
      top: 0,
      right: 280,
      bottom: 520,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        return {
          session: {
            id: "s-dpr",
            url: "https://example.com",
            title: "Example",
            createdAt: Date.now(),
            trust: "public",
            seq: 1,
          },
        } as any;
      }
      if (url.startsWith("/api/browser/downloads")) return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return { status: { ready: true, source: "system-edge", executablePath: "msedge.exe", managedDir: "", installing: false } } as any;
      }
      return {} as any;
    });
    vi.mocked(apiPost).mockResolvedValue({ ok: true } as any);

    renderPanel();

    await waitFor(() => {
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith("/api/browser/viewport", {
        width: 280,
        height: 520,
        deviceScaleFactor: 1.5,
      });
    });

    Object.defineProperty(window, "devicePixelRatio", { value: origDpr, configurable: true });
  });

  it("paints lossless PNG HiDPI frames cleanly without upgrade polling and retries failed viewport syncs", async () => {
    loopbackState.value = false;
    const drawImage = vi.fn();
    const ctxMock = {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low" as ImageSmoothingQuality,
      drawImage,
      clearRect: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctxMock as any);
    const mockBitmap = { width: 2000, height: 1400, close: vi.fn() };
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(mockBitmap));

    const origDpr = window.devicePixelRatio;
    Object.defineProperty(window, "devicePixelRatio", { value: 2, configurable: true });
    let resizeCb: (() => void) | null = null;
    class MockResizeObserver {
      constructor(cb: () => void) {
        resizeCb = cb;
      }
      observe() {
        resizeCb?.();
      }
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 1000,
      height: 700,
      left: 0,
      top: 0,
      right: 1000,
      bottom: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        return {
          session: {
            id: "s-png-retry",
            url: "https://example.com",
            title: "Example",
            createdAt: Date.now(),
            trust: "public",
            seq: 1,
          },
        } as any;
      }
      if (url.startsWith("/api/browser/downloads")) return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return { status: { ready: true, source: "system-edge", executablePath: "msedge.exe", managedDir: "", installing: false } } as any;
      }
      return {} as any;
    });
    vi.mocked(apiPost)
      .mockRejectedValueOnce(new Error("transient launch error"))
      .mockResolvedValue({ ok: true } as any);

    renderPanel();

    await waitFor(() => {
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith("/api/browser/viewport", {
        width: 1000,
        height: 700,
        deviceScaleFactor: 2,
      });
    });

    // Trigger ResizeObserver again after transient failure -> retries instead of sticking at appliedViewportRef
    act(() => {
      resizeCb?.();
    });
    await waitFor(() => {
      expect(vi.mocked(apiPost)).toHaveBeenCalledTimes(2);
    });

    const streamEs = MockEventSource.instances.find((i) => i.url === "/api/browser/stream")!;
    expect(streamEs).toBeDefined();
    act(() => {
      streamEs.onmessage?.({
        data: JSON.stringify({
          type: "frame",
          seq: 1,
          data: "iVBORw0KGgo=",
          metadata: { deviceWidth: 1000, deviceHeight: 700 },
        }),
      });
    });

    const viewport = await screen.findByLabelText("Live browser viewport for https://example.com");
    const canvas = viewport.querySelector("canvas") as HTMLCanvasElement;
    await waitFor(() => expect(drawImage).toHaveBeenCalledWith(mockBitmap, 0, 0));
    expect(canvas.width).toBe(2000);
    expect(canvas.height).toBe(1400);
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith(expect.stringContaining("upgrade=1"));

    Object.defineProperty(window, "devicePixelRatio", { value: origDpr, configurable: true });
  });
});

describe("computeFittedViewportDimensions", () => {
  it("preserves exact 1:1 dimensions when outer container is unmeasured or large enough", () => {
    expect(computeFittedViewportDimensions({ deviceWidth: 1024, deviceHeight: 768 }, null)).toEqual({
      width: 1024,
      height: 768,
    });
    expect(
      computeFittedViewportDimensions(
        { deviceWidth: 1024, deviceHeight: 768 },
        { width: 1200, height: 900 },
      ),
    ).toEqual({
      width: 1024,
      height: 768,
    });
  });

  it("scales proportionally without distorting aspect ratio when outer container is smaller", () => {
    expect(
      computeFittedViewportDimensions(
        { deviceWidth: 1024, deviceHeight: 768 },
        { width: 512, height: 768 },
      ),
    ).toEqual({
      width: 512,
      height: 384,
    });
    expect(
      computeFittedViewportDimensions(
        { deviceWidth: 1024, deviceHeight: 768 },
        { width: 1024, height: 384 },
      ),
    ).toEqual({
      width: 512,
      height: 384,
    });
  });
});

describe("AgentCursorOverlay & projectCursorToViewport", () => {
  afterEach(() => {
    cleanup();
    loopbackState.value = true;
    vi.useRealTimers();
  });

  it("projects device coordinates onto scaled viewport dimensions and clamps out-of-bounds values", () => {
    expect(
      projectCursorToViewport(
        { x: 640, y: 400, width: 120, height: 40 },
        { deviceWidth: 1280, deviceHeight: 800 },
        { width: 640, height: 400 },
      ),
    ).toEqual({ x: 320, y: 200, width: 60, height: 20 });

    expect(
      projectCursorToViewport(
        { x: 5000, y: -20 },
        { deviceWidth: 1280, deviceHeight: 800 },
        { width: 640, height: 400 },
      ),
    ).toEqual({ x: 640, y: 0 });
  });

  it("renders GPU-composited cursor, target box, click ripple, scroll badge, and auto-hides on idle", () => {
    vi.useFakeTimers();

    const { rerender } = render(
      <div className="relative w-[640px] h-[400px]">
        <AgentCursorOverlay
          deviceDims={{ deviceWidth: 1280, deviceHeight: 800 }}
          renderedDims={{ width: 640, height: 400 }}
          cursor={{
            action: "click",
            x: 640,
            y: 400,
            width: 100,
            height: 40,
            label: "@e1",
            ts: 1,
          }}
        />
      </div>,
    );

    const overlay = screen.getByTestId("agent-cursor-overlay");
    expect(overlay.className).toContain("pointer-events-none");
    expect(overlay.className).toContain("opacity-100");

    const pointer = screen.getByTestId("agent-cursor-pointer");
    expect(pointer.style.transform).toBe("translate3d(320px, 200px, 0)");

    const box = screen.getByTestId("agent-cursor-target-box");
    expect(box.style.width).toBe("50px");
    expect(box.style.height).toBe("20px");

    expect(screen.getByTestId("agent-cursor-ripple")).toBeTruthy();
    expect(screen.getByTestId("agent-cursor-badge").textContent).toContain("@e1");

    // Scroll action shows directional badge and removes ripple
    rerender(
      <div className="relative w-[640px] h-[400px]">
        <AgentCursorOverlay
          deviceDims={{ deviceWidth: 1280, deviceHeight: 800 }}
          renderedDims={{ width: 640, height: 400 }}
          cursor={{
            action: "scroll",
            x: 1200,
            y: 780,
            direction: "down",
            deltaY: 300,
            label: "Scroll down",
            ts: 2,
          }}
        />
      </div>,
    );
    expect(screen.queryByTestId("agent-cursor-ripple")).toBeNull();
    const badge = screen.getByTestId("agent-cursor-badge");
    expect(badge.textContent).toContain("Scroll down");
    // Edge-flipping prevents clipping near right/bottom border
    expect(badge.className).toContain("right-2");
    expect(badge.className).toContain("bottom-4");

    // Auto-hides cleanly after brief idle
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByTestId("agent-cursor-overlay").className).toContain("opacity-0");
  });

  it("streams cursor SSE events to AgentCursorOverlay without re-rendering BrowserPanel or refetching session", async () => {
    loopbackState.value = false;
    const { subscribeBrowserEvents } = await import("@/lib/browser-client");
    let emitBrowserEvent: ((ev: MessageEvent) => void) | null = null;
    vi.mocked(subscribeBrowserEvents).mockImplementation((onEvt) => {
      emitBrowserEvent = onEvt;
      return () => {};
    });

    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }))));

    let sessionGetCount = 0;
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        sessionGetCount += 1;
        return {
          session: {
            id: "s-cur",
            url: "http://localhost:5173",
            title: "Cursor App",
            createdAt: Date.now(),
            trust: "trusted-loopback",
            seq: 1,
          },
        } as any;
      }
      if (url.startsWith("/api/browser/downloads")) return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return { status: { ready: true, source: "system-edge", executablePath: "msedge.exe", managedDir: "", installing: false } } as any;
      }
      return {} as any;
    });

    let panelRenders = 0;
    const SpyPanel = () => {
      panelRenders += 1;
      return <BrowserPanel />;
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <SpyPanel />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(MockEventSource.instances.length).toBeGreaterThan(0));
    const streamEs = MockEventSource.instances.find((i) => i.url === "/api/browser/stream")!;
    act(() => {
      streamEs.onmessage?.({
        data: JSON.stringify({
          type: "frame",
          seq: 1,
          data: "ZmFrZQ==",
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
        }),
      });
    });
    await screen.findByLabelText("Live browser viewport for http://localhost:5173");

    const rendersBeforeCursor = panelRenders;
    const sessionCallsBeforeCursor = sessionGetCount;

    act(() => {
      emitBrowserEvent?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "cursor",
            sessionKey: "u1",
            action: "click",
            x: 420,
            y: 260,
            width: 80,
            height: 30,
            label: "@e7",
            ts: Date.now(),
          }),
        }),
      );
    });

    expect(screen.getByTestId("agent-cursor-pointer").style.transform).toBe(
      "translate3d(420px, 260px, 0)",
    );
    expect(screen.getByTestId("agent-cursor-ripple")).toBeTruthy();
    expect(panelRenders).toBe(rendersBeforeCursor);
    expect(sessionGetCount).toBe(sessionCallsBeforeCursor);
  });
});

describe("browser keyboard helpers", () => {
  it("maps Backspace, Delete, Enter, Tab, Navigation keys, Shortcuts, and AltGraph accurately", () => {
    expect(buildKeyboardInputPayload({ key: "Backspace", code: "Backspace" }, "keyDown")).toEqual({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
      modifiers: 0,
    });
    expect(buildKeyboardInputPayload({ key: "Delete", code: "Delete" }, "keyDown")).toEqual({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "Delete",
      code: "Delete",
      windowsVirtualKeyCode: 46,
      nativeVirtualKeyCode: 46,
      modifiers: 0,
    });
    expect(buildKeyboardInputPayload({ key: "Enter", code: "Enter" }, "keyDown")).toMatchObject({
      windowsVirtualKeyCode: 13,
      text: "\r",
      unmodifiedText: "\r",
    });
    expect(buildKeyboardInputPayload({ key: "Tab", code: "Tab" }, "keyDown")).toMatchObject({
      windowsVirtualKeyCode: 9,
      text: "\t",
      unmodifiedText: "\t",
    });
    expect(buildKeyboardInputPayload({ key: "a", code: "KeyA", ctrlKey: true }, "keyDown")).toEqual({
      type: "input_keyboard",
      eventType: "keyDown",
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      modifiers: 2,
    });
    expect(
      buildKeyboardInputPayload({ key: "@", code: "Digit0", ctrlKey: true, altKey: true }, "keyDown"),
    ).toMatchObject({
      text: "@",
      unmodifiedText: "@",
      modifiers: 3,
    });
    expect(resolveVirtualKeyCode("ArrowLeft", "ArrowLeft")).toBe(37);
    expect(resolveVirtualKeyCode("Escape", "Escape")).toBe(27);
    expect(isGlobalIdeShortcut({ key: "k", ctrlKey: true })).toBe(true);
    expect(isGlobalIdeShortcut({ key: "a", ctrlKey: true })).toBe(false);
    expect(isBrowserFocusAddressBarShortcut({ key: "l", ctrlKey: true })).toBe(true);
    expect(isBrowserFocusAddressBarShortcut({ key: "l", ctrlKey: true, shiftKey: true })).toBe(false);
    expect(isPasteShortcut({ key: "v", ctrlKey: true })).toBe(true);
    expect(isPasteShortcut({ key: "Insert", shiftKey: true })).toBe(true);
    expect(isComposingKeyEvent({ key: "Process", code: "KeyA", isComposing: false })).toBe(true);
  });
});

describe("browser 1:1 HiDPI sharpness & interaction polish", () => {
  afterEach(() => {
    cleanup();
    loopbackState.value = true;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("snaps CSS viewport sizes for fractional DPRs so physical pixels are exact integers", () => {
    expect(snapViewportForDpr(901.7, 603.4, 1.25)).toEqual({
      width: 900,
      height: 600,
      deviceScaleFactor: 1.25,
    });
    expect(snapViewportForDpr(901, 601, 1.5)).toEqual({
      width: 900,
      height: 600,
      deviceScaleFactor: 1.5,
    });
    expect(snapViewportForDpr(901, 601, 2)).toEqual({
      width: 901,
      height: 601,
      deviceScaleFactor: 2,
    });
    expect(
      computeFittedViewportDimensions(
        { deviceWidth: 641, deviceHeight: 481, pixelWidth: 801, pixelHeight: 601 },
        { width: 900, height: 700 },
        1.25,
      ),
    ).toEqual({ width: 640.8, height: 480.8 });
    expect(isCanvasOneToOne({ width: 801, height: 601 }, { width: 640.8, height: 480.8 }, 1.25)).toBe(true);
    expect(isCanvasOneToOne({ width: 801, height: 601 }, { width: 640.2, height: 480.4 }, 1.25)).toBe(true);
    expect(isCanvasOneToOne({ width: 1600, height: 1000 }, { width: 800, height: 500 }, 1)).toBe(false);
  });

  it("normalizes wheel deltaMode across pixel/line/page and sanitizes remote cursor styles", () => {
    expect(normalizeWheelDelta(0, 120, 0, 800)).toEqual({ deltaX: 0, deltaY: 120 });
    expect(normalizeWheelDelta(0, 3, 1, 800)).toEqual({ deltaX: 0, deltaY: 99 });
    expect(normalizeWheelDelta(0, 1, 2, 800)).toEqual({ deltaX: 0, deltaY: 680 });
    expect(sanitizeRemoteCursor("pointer")).toBe("pointer");
    expect(sanitizeRemoteCursor("TEXT")).toBe("text");
    expect(sanitizeRemoteCursor("url(evil.png), auto")).toBe("default");
    expect(
      projectClientPointToDevice(
        500,
        250,
        { left: 100, top: 50, width: 800, height: 400 },
        { deviceWidth: 1280, deviceHeight: 800 },
      ),
    ).toEqual({ x: 640, y: 400 });
  });

  it("disables canvas smoothing at 1:1 DPR, tracks drags outside viewport, and supports Ctrl+L / Ctrl+V / cursor_style / clipboard", async () => {
    loopbackState.value = true;
    const origDpr = window.devicePixelRatio;
    Object.defineProperty(window, "devicePixelRatio", { value: 1.5, configurable: true });

    const drawImage = vi.fn();
    const ctxMock = {
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high" as ImageSmoothingQuality,
      drawImage,
      clearRect: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctxMock as any);
    const mockBitmap = { width: 1200, height: 900, close: vi.fn() };
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(mockBitmap));

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    class MockWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      static instances: MockWebSocket[] = [];
      readyState = 0;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        MockWebSocket.instances.push(this);
        queueMicrotask(() => {
          this.readyState = MockWebSocket.OPEN;
          this.onopen?.();
        });
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = MockWebSocket.CLOSED;
      }
    }

    vi.stubGlobal("WebSocket", MockWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (input: string) => {
        if (input.includes("mode=info")) {
          return new Response(
            JSON.stringify({ port: 49335, wsUrl: "ws://127.0.0.1:49335/?pacing=ack&maxFps=0" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }));
      }),
    );

    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        return {
          session: {
            id: "s-polish",
            url: "https://example.com",
            title: "Example",
            createdAt: Date.now(),
            trust: "public",
            seq: 1,
          },
        } as any;
      }
      if (url.startsWith("/api/browser/downloads")) return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return { status: { ready: true, source: "system-edge", executablePath: "msedge.exe", managedDir: "", installing: false } } as any;
      }
      return {} as any;
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <BrowserPanel />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const ws = MockWebSocket.instances[0];

    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({
          type: "frame",
          seq: 1,
          data: "iVBORw0KGgo=",
          metadata: { deviceWidth: 800, deviceHeight: 600 },
        }),
      });
    });

    const viewport = await screen.findByLabelText("Live browser viewport for https://example.com");
    const canvas = viewport.querySelector("canvas") as HTMLCanvasElement;
    await waitFor(() => expect(drawImage).toHaveBeenCalledWith(mockBitmap, 0, 0));

    // 1:1 DPR (800*1.5=1200, 600*1.5=900) disables smoothing and sets pixelated CSS rendering
    expect(ctxMock.imageSmoothingEnabled).toBe(false);
    expect(canvas.style.imageRendering).toBe("pixelated");

    // cursor_style + clipboard_copy telemetry
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: "cursor_style", cursor: "pointer" }) });
      ws.onmessage?.({ data: JSON.stringify({ type: "clipboard_copy", text: "copied snippet" }) });
    });
    expect(viewport.style.cursor).toBe("pointer");
    expect(writeText).toHaveBeenCalledWith("copied snippet");

    // Drag starting inside viewport and releasing on window still dispatches mouseMoved + mouseReleased
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 800,
      height: 600,
      right: 800,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.mouseDown(viewport, { button: 0, buttons: 1, clientX: 100, clientY: 100 });
    act(() => {
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: 900, clientY: 700, buttons: 1, bubbles: true }));
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, buttons: 0, clientX: 900, clientY: 700, bubbles: true }));
    });
    expect(ws.sent.some((m) => m.includes('"mouseMoved"') && m.includes('"buttons":1'))).toBe(true);
    expect(ws.sent.some((m) => m.includes('"mouseReleased"') && m.includes('"x":800'))).toBe(true);

    // Ctrl+V paste sends insert_text once over open WS and suppresses keyUp for v
    fireEvent.keyDown(viewport, { key: "v", code: "KeyV", ctrlKey: true });
    fireEvent.paste(viewport, { clipboardData: { getData: () => "pasted text" } });
    fireEvent.keyUp(viewport, { key: "v", code: "KeyV", ctrlKey: true });

    await waitFor(() => {
      expect(ws.sent).toContain(JSON.stringify({ type: "insert_text", text: "pasted text" }));
    });
    expect(ws.sent.some((m) => m.includes('"keyUp"') && m.includes('"KeyV"'))).toBe(false);

    // Ctrl+L focuses address bar input instead of forwarding to page
    const urlInput = screen.getByLabelText("browser_url") as HTMLInputElement;
    viewport.focus();
    fireEvent.keyDown(viewport, { key: "l", code: "KeyL", ctrlKey: true });
    expect(document.activeElement).toBe(urlInput);
    expect(ws.sent.some((m) => m.includes('"KeyL"'))).toBe(false);

    Object.defineProperty(window, "devicePixelRatio", { value: origDpr, configurable: true });
  });

  it("normalizes :port shorthands and opens initialUrl localhost:<port> even when stale edge://newtab session exists", async () => {
    expect(normalizeBrowserUrl(":5173")).toBe("http://localhost:5173");
    expect(normalizeBrowserUrl(":3001/health")).toBe("http://localhost:3001/health");
    expect(normalizeBrowserUrl("localhost:5173")).toBe("http://localhost:5173");

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        return {
          session: {
            id: "s-stale",
            url: "edge://newtab/",
            title: "New tab",
            createdAt: Date.now(),
            trust: "public",
            seq: 1,
          },
        } as any;
      }
      if (url.startsWith("/api/browser/downloads")) return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return { status: { ready: true, source: "system-edge", executablePath: "msedge.exe", managedDir: "", installing: false } } as any;
      }
      return {} as any;
    });
    vi.mocked(apiPost).mockResolvedValueOnce({
      ok: true,
      session: {
        id: "s-stale",
        url: "http://localhost:5173",
        title: "Local App",
        createdAt: Date.now(),
        trust: "trusted-loopback",
        seq: 2,
      },
      title: "Local App",
      snapshot: "",
      trust: "trusted-loopback",
    } as any);

    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <BrowserPanel sessionKey="tab-local" initialUrl="localhost:5173" />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith(
        "/api/browser/open",
        expect.objectContaining({
          url: "http://localhost:5173",
          sessionKey: "tab-local",
        }),
        expect.anything(),
      );
    });
    const urlInput = screen.getByLabelText("browser_url") as HTMLInputElement;
    expect(urlInput.value).toBe("http://localhost:5173");
  });

  it("decodes binary ArrayBuffer frames, sends binaryFrames config + decode-complete ack, and coalesces wheel bursts per frame", async () => {
    const drawImage = vi.fn();
    const ctxMock = {
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high" as ImageSmoothingQuality,
      drawImage,
      clearRect: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctxMock as any);
    const mockBitmap = { width: 1280, height: 800, close: vi.fn() };
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(mockBitmap));

    class BinaryMockWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      static instances: BinaryMockWebSocket[] = [];
      readyState = 0;
      binaryType = "blob";
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(public url: string) {
        BinaryMockWebSocket.instances.push(this);
        queueMicrotask(() => {
          this.readyState = BinaryMockWebSocket.OPEN;
          this.onopen?.();
        });
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        this.readyState = BinaryMockWebSocket.CLOSED;
      }
    }

    vi.stubGlobal("WebSocket", BinaryMockWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async (input: string) => {
        if (input.includes("mode=info")) {
          return new Response(
            JSON.stringify({ port: 49340, wsUrl: "ws://127.0.0.1:49340/?pacing=ack&maxFps=0" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }));
      }),
    );
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        return {
          session: {
            id: "s-bin",
            url: "https://example.com",
            title: "Example",
            createdAt: Date.now(),
            trust: "public",
            seq: 1,
          },
        } as any;
      }
      if (url.startsWith("/api/browser/downloads")) return { downloads: [] } as any;
      if (url === "/api/browser/runtime") {
        return { status: { ready: true, source: "system-edge", executablePath: "msedge.exe", managedDir: "", installing: false } } as any;
      }
      return {} as any;
    });

    renderPanel();
    await waitFor(() => expect(BinaryMockWebSocket.instances).toHaveLength(1));
    const ws = BinaryMockWebSocket.instances[0];
    expect(ws.binaryType).toBe("arraybuffer");
    expect(ws.sent).toContain(JSON.stringify({ type: "config", binaryFrames: true }));

    // Pack binary frame: [4-byte headerLen][UTF-8 JSON header][PNG bytes]
    const headerBytes = new TextEncoder().encode(
      JSON.stringify({
        type: "frame",
        seq: 9,
        mime: "image/png",
        metadata: { deviceWidth: 1280, deviceHeight: 800 },
      }),
    );
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const packet = new ArrayBuffer(4 + headerBytes.length + pngBytes.length);
    new DataView(packet).setUint32(0, headerBytes.length, false);
    new Uint8Array(packet, 4, headerBytes.length).set(headerBytes);
    new Uint8Array(packet, 4 + headerBytes.length).set(pngBytes);

    act(() => {
      ws.onmessage?.({ data: packet });
    });

    await waitFor(() => {
      expect(ws.sent).toContain(JSON.stringify({ type: "ack", seq: 9 }));
    });
    const viewport = await screen.findByLabelText("Live browser viewport for https://example.com");
    await waitFor(() => expect(drawImage).toHaveBeenCalledWith(mockBitmap, 0, 0));

    // Wheel burst within the same frame dispatches leading edge and coalesces subsequent events
    act(() => {
      viewport.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: 200, clientY: 200, deltaY: 50 }));
      viewport.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: 200, clientY: 200, deltaY: 30 }));
      viewport.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: 200, clientY: 200, deltaY: 20 }));
    });
    await waitFor(() => {
      const wheelMsgs = ws.sent
        .map((s) => JSON.parse(s) as { eventType?: string; deltaY?: number })
        .filter((m) => m.eventType === "mouseWheel");
      const totalDelta = wheelMsgs.reduce((sum, m) => sum + (m.deltaY ?? 0), 0);
      expect(totalDelta).toBe(100);
      expect(wheelMsgs.length).toBeLessThanOrEqual(2);
    });
  });
});
