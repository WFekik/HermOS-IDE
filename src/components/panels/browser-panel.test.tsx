// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { toast } from "sonner";
import { BrowserPanel } from "./browser-panel";
import { normalizeBrowserUrl, openBrowser } from "@/components/browser/types";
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

    expect((screen.getByLabelText("Back") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("browser_url") as HTMLInputElement).disabled).toBe(true);

    // The stop control releases the lock and tells the server to stop the agent.
    fireEvent.click(screen.getByLabelText("browser_stop_agent"));
    await waitFor(() => {
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith("/api/browser/stop", {
        sessionKey: "conv:c1",
      });
    });

    await waitFor(() => {
      expect((screen.getByLabelText("Back") as HTMLButtonElement).disabled).toBe(false);
    });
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

  it("auto-opens initialUrl with sessionKey scoping, shows rounded omnibox + google.com quick link, and suppresses 'Opened' toasts", async () => {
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

    // Rounded pill omnibox
    const urlInput = screen.getByLabelText("browser_url");
    expect(urlInput.parentElement?.className).toContain("rounded-full");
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

  it("blocks non-http(s) hrefs on Open in new tab and shows console feed from events", async () => {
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
    await waitFor(() => expect(screen.getByLabelText("browser_url")).toBeTruthy());
    expect(screen.queryByLabelText("browser_open_new_tab")).toBeNull();

    // Open inspector -> Console tab (wait for the polled session to enable it)
    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: /Show Elements & Console/i }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: /Show Elements & Console/i }));
    fireEvent.click(screen.getByRole("button", { name: /^Console$/i }));

    act(() => {
      emitBrowserEvent?.(
        new MessageEvent("message", {
          data: JSON.stringify({ type: "console", entry: "hello world" }),
        }),
      );
    });

    expect(screen.getAllByText("hello world")).toHaveLength(1);

    // Clear clears consoleFeed
    fireEvent.click(screen.getByRole("button", { name: /^Clear$/i }));
    await waitFor(() => {
      expect(screen.queryByText("hello world")).toBeNull();
    });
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

});

describe("browser 1:1 HiDPI sharpness & interaction polish", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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

  it("starts the element picker and dispatches submitted comments to the agent event bus", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/browser/session")) {
        return {
          session: {
            id: "s-pick",
            url: "http://localhost:3000",
            title: "App",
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

    vi.mocked(apiPost).mockImplementation(async (_url: string, body: unknown) => {
      const action = (body as { action?: string })?.action;
      if (action === "start") return { ok: true, active: true } as any;
      if (action === "poll") {
        return {
          ok: true,
          active: false,
          hasSelection: false,
          cancelled: false,
          submitted: {
            id: "el_pick_1",
            mode: "send",
            element: {
              selector: "#cta",
              tag: "button",
              textSnippet: "Buy now",
              rect: { x: 10, y: 20, width: 100, height: 40 },
              url: "http://localhost:3000",
              title: "App",
            },
            comment: "Make this button rounded",
            createdAt: Date.now(),
          },
        } as any;
      }
      return { ok: true } as any;
    });

    const received: unknown[] = [];
    const onComment = (ev: Event) => {
      received.push((ev as CustomEvent).detail);
    };
    window.addEventListener("hermos:browser-element-comment", onComment);

    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <BrowserPanel />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const pickBtn = await screen.findByRole("button", { name: "Select element & comment for agent" });
    await waitFor(() => expect((pickBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(pickBtn);

    await waitFor(() => {
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith(
        "/api/browser/picker",
        { action: "start" },
      );
    });

    await waitFor(
      () => {
        expect(received).toHaveLength(1);
      },
      { timeout: 2500 },
    );
    expect((received[0] as { comment: string }).comment).toBe("Make this button rounded");
    window.removeEventListener("hermos:browser-element-comment", onComment);
  });

});
