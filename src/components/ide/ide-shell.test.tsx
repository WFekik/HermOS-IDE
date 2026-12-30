// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";
import { IdeShell } from "./ide-shell";
import { useAppStore } from "@/stores/app-store";
import { createDockTabForPanel, panelDockTabId } from "@/lib/dock-tabs";

let browserEventCb: ((evt: MessageEvent<string>) => void) | null = null;
let mobileState = false;
let chatViewMountCount = 0;

vi.mock("@/lib/browser-client", () => ({
  subscribeBrowserEvents: (cb: (evt: MessageEvent<string>) => void) => {
    browserEventCb = cb;
    return () => {
      browserEventCb = null;
    };
  },
}));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mobileState,
  useIsTablet: () => false,
}));

vi.mock("@/hooks/use-subagent-permissions", () => ({
  useSubagentPermissionStream: () => {},
}));

const tauriWindowMock = vi.hoisted(() => ({
  isFullscreen: vi.fn(async () => false),
  setFullscreen: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => tauriWindowMock,
}));

const streamMock = vi.fn(async () => {});
vi.mock("@/hooks/use-chat-stream", () => ({
  useChatStreamActions: () => ({
    stream: streamMock,
    stop: vi.fn(),
  }),
}));

vi.mock("@/components/ide/chat-view", () => ({
  ChatView: function MockChatView() {
    const [val, setVal] = React.useState(0);
    React.useEffect(() => {
      chatViewMountCount += 1;
    }, []);
    return (
      <div data-testid="chat-view">
        <button type="button" onClick={() => setVal((v) => v + 1)}>
          chat-state:{val}
        </button>
      </div>
    );
  },
}));

vi.mock("@/components/ide/sidebar", () => ({
  Sidebar: ({ onNavigate }: { onNavigate?: () => void }) => (
    <div data-testid="sidebar">
      <button type="button" onClick={onNavigate}>
        close-mobile-sidebar
      </button>
      <button type="button">sidebar-second-btn</button>
    </div>
  ),
}));

vi.mock("@/components/ide/top-bar", () => ({
  TopBar: () => <div data-testid="top-bar" />,
}));

vi.mock("@/components/ide/status-bar", () => ({
  StatusBar: () => <div data-testid="status-bar" />,
}));

vi.mock("@/components/ide/task-progress", () => ({
  TaskProgress: () => null,
}));

vi.mock("@/components/ide/command-palette", () => ({
  CommandPalette: () => null,
}));

vi.mock("@/components/ide/keyboard-shortcuts", () => ({
  KeyboardShortcuts: () => null,
}));

vi.mock("@/components/panels/find-in-files-panel", () => ({
  FindInFilesPanel: () => null,
}));

vi.mock("@/components/panels/right-panel", () => ({
  RIGHT_PANEL_TABS: [
    { value: "files", label: "Files", icon: () => null },
    { value: "browser", label: "Browser", icon: () => null },
  ],
  RightPanel: () => <div data-testid="right-panel" />,
}));

vi.mock("@/components/ui/resizable", () => {
  const LayoutCtx = React.createContext<{
    sizes: Record<string, number>;
    registerSize: (id: string, defaultSize: number) => void;
    collapseById: (id: string) => void;
    expandById: (id: string) => void;
    resizeById: (id: string, size: number) => void;
    isCollapsedById: (id: string) => boolean;
  }>({
    sizes: {},
    registerSize: () => {},
    collapseById: () => {},
    expandById: () => {},
    resizeById: () => {},
    isCollapsedById: () => false,
  });

  function collectPanelIds(node: React.ReactNode, out: { id: string; defaultSize: number }[] = []) {
    React.Children.forEach(node, (child) => {
      if (!React.isValidElement(child)) return;
      const props = child.props as Record<string, unknown>;
      if (child.type === ResizablePanel && typeof props.id === "string") {
        out.push({ id: props.id, defaultSize: typeof props.defaultSize === "number" ? props.defaultSize : 50 });
      } else if (props.children) {
        collectPanelIds(props.children as React.ReactNode, out);
      }
    });
    return out;
  }

  const ResizablePanelGroup = React.forwardRef(function MockGroup(
    { children, className }: { children?: React.ReactNode; className?: string },
    ref: React.ForwardedRef<{ getLayout: () => number[]; setLayout: (l: number[]) => void }>,
  ) {
    const panels = collectPanelIds(children);
    const panelKey = panels.map((p) => p.id).join(",");
    const [sizes, setSizes] = React.useState<Record<string, number>>(() => {
      const total = panels.reduce((a, b) => a + b.defaultSize, 0) || 100;
      return Object.fromEntries(panels.map((p) => [p.id, (p.defaultSize / total) * 100]));
    });

    React.useEffect(() => {
      setSizes((prev) => {
        const next: Record<string, number> = {};
        const missing = panels.some((p) => prev[p.id] == null);
        const extra = Object.keys(prev).some((k) => !panels.some((p) => p.id === k));
        if (!missing && !extra) return prev;
        const total = panels.reduce((a, b) => a + b.defaultSize, 0) || 100;
        for (const p of panels) next[p.id] = (p.defaultSize / total) * 100;
        return next;
      });
    }, [panelKey]);

    const panelIdsRef = React.useRef(panels.map((p) => p.id));
    panelIdsRef.current = panels.map((p) => p.id);
    const sizesRef = React.useRef(sizes);
    sizesRef.current = sizes;

    React.useImperativeHandle(ref, () => ({
      getLayout: () => panelIdsRef.current.map((id) => sizesRef.current[id] ?? 0),
      setLayout: (layout: number[]) => {
        const ids = panelIdsRef.current;
        const next: Record<string, number> = {};
        ids.forEach((id, i) => {
          next[id] = layout[i] ?? 0;
        });
        sizesRef.current = next;
        setSizes(next);
      },
    }));

    const ctxVal = React.useMemo(
      () => ({
        sizes,
        registerSize: () => {},
        collapseById: (id: string) => setSizes((s) => ({ ...s, [id]: 0 })),
        expandById: (id: string) => setSizes((s) => ({ ...s, [id]: s[id] === 0 ? 52 : s[id] })),
        resizeById: (id: string, sz: number) => setSizes((s) => ({ ...s, [id]: sz })),
        isCollapsedById: (id: string) => (sizesRef.current[id] ?? 50) === 0,
      }),
      [sizes],
    );

    return (
      <LayoutCtx.Provider value={ctxVal}>
        <div data-slot="resizable-panel-group" className={className}>
          {children}
        </div>
      </LayoutCtx.Provider>
    );
  });

  const ResizablePanel = React.forwardRef(function MockPanel(
    { id, defaultSize = 50, children, className }: { id?: string; defaultSize?: number; children?: React.ReactNode; className?: string },
    ref: React.ForwardedRef<Record<string, unknown>>,
  ) {
    const ctx = React.useContext(LayoutCtx);
    const size = (id ? ctx.sizes[id] : undefined) ?? defaultSize;
    React.useImperativeHandle(ref, () => ({
      collapse: () => id && ctx.collapseById(id),
      expand: () => id && ctx.expandById(id),
      resize: (sz: number) => id && ctx.resizeById(id, sz),
      getSize: () => size,
      isCollapsed: () => (id ? ctx.isCollapsedById(id) : false),
      getId: () => id ?? "",
    }));
    return (
      <div
        data-panel=""
        data-panel-id={id}
        data-panel-size={size.toFixed(1)}
        className={className}
      >
        {children}
      </div>
    );
  });

  const ResizableHandle = ({ className }: { className?: string }) => (
    <div data-panel-resize-handle-id="handle" className={className} />
  );

  return { ResizablePanelGroup, ResizablePanel, ResizableHandle };
});

vi.mock("next/dynamic", () => ({
  default: () => () => null,
}));

afterEach(cleanup);

describe("IdeShell", () => {
  beforeEach(() => {
    mobileState = false;
    browserEventCb = null;
    chatViewMountCount = 0;
    useAppStore.setState({
      language: "en",
      sidebarCollapsed: false,
      rightPanelOpen: false,
      rightPanelTab: "files",
      openDockTabs: [createDockTabForPanel("files")],
      activeDockTabId: panelDockTabId("files"),
      dockConvTabsByConversation: {},
      dockActiveConvTabByConversation: {},
      chatLayoutMode: "normal",
      preBrowserLayout: null,
      userPinnedChatLayout: false,
      browserAutoFocusDismissed: false,
      chatPeekOpen: false,
      browserActivity: { active: false, source: null, tool: null, url: null, conversationId: null },
      browserAgentActive: false,
      activeConversationId: "conv-1",
      messages: [],
      permissionPrompt: null,
      permissionPromptsByConversation: {},
      questionPrompt: null,
      questionPromptsByConversation: {},
      subagents: [],
    });
  });

  it("auto-opens browser in compact split (keeping Chat visible) on first browser activity, and stays pinned once restored", () => {
    const { container } = render(<IdeShell />);
    expect(chatViewMountCount).toBe(1);
    const chatBtn = screen.getByText("chat-state:0");
    fireEvent.click(chatBtn);
    expect(screen.getByText("chat-state:1")).toBeTruthy();

    act(() => {
      browserEventCb?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "activity",
            active: true,
            source: "subagent",
            tool: "browser_open",
            url: "http://localhost:3001",
            conversationId: "conv-1",
          }),
        }),
      );
    });

    const st = useAppStore.getState();
    expect(st.rightPanelTab).toBe("browser");
    expect(st.rightPanelOpen).toBe(true);
    expect(st.chatLayoutMode).toBe("compact");
    expect(st.sidebarCollapsed).toBe(true);
    expect(container.querySelector('[data-panel-id="main"]')?.getAttribute("data-panel-size")).toBe("36.0");
    expect(container.querySelector('[data-panel-id="right-panel"]')?.getAttribute("data-panel-size")).toBe("64.0");
    expect(screen.getByText("chat-state:1")).toBeTruthy();

    // User restores normal split while agent is still active; layout pins so subsequent
    // tool calls never hijack or re-expand the browser over chat.
    act(() => {
      useAppStore.getState().restoreChatLayout();
    });
    expect(useAppStore.getState().chatLayoutMode).toBe("normal");
    expect(useAppStore.getState().userPinnedChatLayout).toBe(true);

    act(() => {
      useAppStore.getState().setBrowserActivity({ active: false });
      useAppStore.getState().setBrowserActivity({
        active: true,
        source: "agent",
        tool: "browser_click",
        url: "http://localhost:3001/next",
        conversationId: "conv-1",
      });
    });

    expect(useAppStore.getState().chatLayoutMode).toBe("normal");
    expect(screen.getByText("chat-state:1")).toBeTruthy();
  });

  it("auto-opens Peek Drawer when a permission prompt arrives while collapsed", () => {
    useAppStore.setState({ chatLayoutMode: "collapsed", rightPanelOpen: true, rightPanelTab: "browser" });
    render(<IdeShell />);
    expect(screen.queryByLabelText("Chat Peek")).toBeNull();

    act(() => {
      useAppStore.setState({
        permissionPrompt: {
          id: "perm-1",
          toolCallId: "tc-1",
          toolName: "run_command",
          action: "command.run",
          createdAt: Date.now(),
          target: "npm test",
          conversationId: "conv-1",
        },
      });
    });

    expect(useAppStore.getState().chatPeekOpen).toBe(true);
    expect(screen.getByLabelText("Chat Peek")).toBeTruthy();
  });

  it("renders mobile Sidebar overlay drawer and closes on onNavigate", () => {
    mobileState = true;
    render(<IdeShell />);
    act(() => {
      useAppStore.setState({ sidebarCollapsed: false });
    });

    const closeBtn = screen.getByText("close-mobile-sidebar");
    fireEvent.click(closeBtn);
    expect(useAppStore.getState().sidebarCollapsed).toBe(true);
  });

  it("mounts ChatCollapsedRail outside ResizablePanelGroup and expands right-panel to 100% on collapse, restoring on expand", () => {
    const { container } = render(<IdeShell />);

    act(() => {
      useAppStore.getState().focusBrowserPanel({
        mode: "collapsed",
        tab: "browser",
        collapseSidebar: true,
        currentLayout: [25, 52, 23],
      });
    });

    const groupEl = container.querySelector('[data-slot="resizable-panel-group"]');
    expect(groupEl).toBeTruthy();

    // Every child inside ResizablePanelGroup must be a panel or resize handle (no rails inside)
    const nonPanelChildren = Array.from(groupEl!.children).filter(
      (el) => !el.hasAttribute("data-panel") && !el.hasAttribute("data-panel-resize-handle-id"),
    );
    expect(nonPanelChildren).toEqual([]);

    // ChatCollapsedRail sits outside ResizablePanelGroup
    const expandBtn = screen.getByRole("button", { name: "Expand" });
    expect(groupEl!.contains(expandBtn)).toBe(false);

    const rightPanelEl = container.querySelector('[data-panel-id="right-panel"]') as HTMLElement | null;
    const mainPanelEl = container.querySelector('[data-panel-id="main"]') as HTMLElement | null;
    expect(rightPanelEl).toBeTruthy();
    expect(mainPanelEl).toBeTruthy();
    expect(rightPanelEl!.getAttribute("data-panel-size")).toBe("100.0");
    expect(mainPanelEl!.getAttribute("data-panel-size")).toBe("0.0");

    fireEvent.click(expandBtn);

    const restoredMainEl = container.querySelector('[data-panel-id="main"]') as HTMLElement | null;
    const restoredRightEl = container.querySelector('[data-panel-id="right-panel"]') as HTMLElement | null;
    const restoredSidebarEl = container.querySelector('[data-panel-id="sidebar"]') as HTMLElement | null;
    expect(restoredSidebarEl?.getAttribute("data-panel-size")).toBe("25.0");
    expect(restoredMainEl?.getAttribute("data-panel-size")).toBe("52.0");
    expect(restoredRightEl?.getAttribute("data-panel-size")).toBe("23.0");
  });

  it("opens compact split once when browserActivity.active flips true, ignores unrelated conversations, and stays dismissed when right panel is closed", () => {
    const { container } = render(<IdeShell />);

    // Unrelated background conversation activity does not touch active layout
    act(() => {
      browserEventCb?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "activity",
            active: true,
            source: "agent",
            tool: "browser_open",
            url: "https://other-conv.example",
            conversationId: "conv-other",
          }),
        }),
      );
    });
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    expect(useAppStore.getState().browserActivity.active).toBe(false);

    act(() => {
      useAppStore.getState().setBrowserActivity({
        active: true,
        source: "agent",
        tool: "browser_open",
        url: "https://example.com",
        conversationId: "conv-1",
      });
    });

    const st1 = useAppStore.getState();
    expect(st1.chatLayoutMode).toBe("compact");
    expect(st1.sidebarCollapsed).toBe(true);
    expect(st1.rightPanelTab).toBe("browser");
    expect(st1.rightPanelOpen).toBe(true);
    const rightEl = container.querySelector('[data-panel-id="right-panel"]') as HTMLElement | null;
    expect(rightEl?.getAttribute("data-panel-size")).toBe("64.0");

    // Closing the right panel while browsing dismisses auto-open for subsequent tool calls
    act(() => {
      useAppStore.getState().setRightPanelOpen(false);
    });
    expect(useAppStore.getState().rightPanelOpen).toBe(false);
    expect(useAppStore.getState().browserAutoFocusDismissed).toBe(true);

    act(() => {
      useAppStore.getState().setBrowserActivity({ active: false });
      useAppStore.getState().setBrowserActivity({
        active: true,
        source: "agent",
        tool: "browser_click",
        url: "https://example.org",
        conversationId: "conv-1",
      });
    });

    const st2 = useAppStore.getState();
    expect(st2.rightPanelOpen).toBe(false);
    expect(st2.chatLayoutMode).toBe("normal");
  });

  it("opens parallel subagent browser tabs in background without stealing focus when user is on terminal", () => {
    act(() => {
      useAppStore.setState({
        rightPanelOpen: true,
        rightPanelTab: "terminal",
        openDockTabs: [createDockTabForPanel("terminal")],
        activeDockTabId: panelDockTabId("terminal"),
      });
    });

    render(<IdeShell />);

    act(() => {
      browserEventCb?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "activity",
            active: true,
            source: "subagent",
            tool: "browser_open",
            url: "https://example.com/one",
            sessionKey: "sa:sub-1",
            parentConversationId: "conv-1",
          }),
        }),
      );
      browserEventCb?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "activity",
            active: true,
            source: "subagent",
            tool: "browser_open",
            url: "https://example.org/two",
            sessionKey: "sa:sub-2",
            parentConversationId: "conv-1",
          }),
        }),
      );
    });

    const st = useAppStore.getState();
    expect(st.rightPanelTab).toBe("terminal");
    expect(st.activeDockTabId).toBe(panelDockTabId("terminal"));
    expect(st.chatLayoutMode).toBe("normal");
    const browserTabs = st.openDockTabs.filter((t) => t.kind === "browser");
    expect(browserTabs.map((t) => t.sessionKey)).toEqual(["sa:sub-1", "sa:sub-2"]);
  });

  it("does not re-render root IdeShell on streaming text deltas when chat is expanded", () => {
    let shellRenders = 0;
    render(
      <React.Profiler
        id="ide-shell"
        onRender={() => {
          shellRenders += 1;
        }}
      >
        <IdeShell />
      </React.Profiler>,
    );
    const baseline = shellRenders;

    act(() => {
      useAppStore.setState({
        messages: [
          { id: "m1", role: "assistant", content: "Streaming token 1", createdAt: "2026-01-01T00:00:00Z" },
        ],
      });
      useAppStore.setState({
        messages: [
          { id: "m1", role: "assistant", content: "Streaming token 1 token 2", createdAt: "2026-01-01T00:00:00Z" },
        ],
      });
    });

    expect(shellRenders).toBe(baseline);
  });

  it("sets accessible landmark/toggle attributes on ChatCollapsedRail and offsets ChatPeekDrawer when sidebar is expanded", async () => {
    streamMock.mockClear();
    useAppStore.setState({
      sidebarCollapsed: false,
      chatLayoutMode: "collapsed",
      chatPeekOpen: false,
      rightPanelOpen: true,
      rightPanelTab: "browser",
      enabledTools: ["read_file", "grep"],
      ensureRealConversation: vi.fn(async (id?: string) => id ?? "conv-1"),
    });

    render(<IdeShell />);

    const rail = screen.getByLabelText("Collapsed chat");
    expect(rail.tagName).toBe("ASIDE");

    const peekBtn = screen.getByRole("button", { name: "Open chat peek" });
    expect(peekBtn.getAttribute("aria-expanded")).toBe("false");
    expect(peekBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(peekBtn);

    const peekSection = screen.getByLabelText("Chat Peek");
    expect(peekSection.getAttribute("data-state")).toBe("open");
    expect(peekSection.className).not.toContain("start-[100px]");
    expect(peekBtn.getAttribute("aria-expanded")).toBe("true");
    expect(peekBtn.getAttribute("aria-pressed")).toBe("true");

    // Passing enabledTools from sendQuick
    const input = screen.getByPlaceholderText(/Ask anything/i);
    fireEvent.change(input, { target: { value: "Hello peek" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await vi.waitFor(() => {
      expect(streamMock).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Hello peek",
          enabledTools: ["read_file", "grep"],
        }),
        "Hello peek",
      );
    });

    // Escape closes Peek Drawer
    fireEvent.keyDown(window, { key: "Escape" });
    expect(useAppStore.getState().chatPeekOpen).toBe(false);

    // When sidebar is collapsed, ChatPeekDrawer uses start-[100px]
    act(() => {
      useAppStore.setState({ sidebarCollapsed: true, chatPeekOpen: true });
    });
    expect(screen.getByLabelText("Chat Peek").className).toContain("start-[100px]");
  });

  it("keeps ChatPeekDrawer input enabled and queues follow-ups while the agent is streaming on the browser", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({ ok: true }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const appendSpy = vi.fn();

    try {
      useAppStore.setState({
        sidebarCollapsed: true,
        chatLayoutMode: "collapsed",
        chatPeekOpen: true,
        rightPanelOpen: true,
        rightPanelTab: "browser",
        isStreaming: true,
        streamingStateByConversation: {
          "conv-1": { isStreaming: true, streamingMessageId: "msg-stream" },
        },
        ensureRealConversation: vi.fn(async (id?: string) => id ?? "conv-1"),
        appendUserMessage: appendSpy,
      });

      render(<IdeShell />);

      const input = screen.getByPlaceholderText(/Ask anything/i) as HTMLInputElement;
      expect(input.disabled).toBe(false);

      fireEvent.change(input, { target: { value: "Follow up while browsing" } });
      const queueBtn = screen.getByRole("button", { name: /Queue/i });
      fireEvent.click(queueBtn);

      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/agents/chat/queue",
          expect.objectContaining({ method: "POST" }),
        );
      });
      expect(appendSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          role: "user",
          content: "Follow up while browsing",
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("marks mobile drawer backdrop aria-hidden, traps Tab focus, and restores focus on close", () => {
    mobileState = true;
    const triggerBtn = document.createElement("button");
    triggerBtn.textContent = "outside-trigger";
    document.body.appendChild(triggerBtn);
    triggerBtn.focus();

    try {
      render(<IdeShell />);
      act(() => {
        useAppStore.setState({ sidebarCollapsed: false });
      });

      const dialog = screen.getByRole("dialog", { name: "Show sidebar" });
      const backdrop = dialog.querySelector('[aria-hidden="true"]');
      expect(backdrop).toBeTruthy();

      const firstBtn = screen.getByText("close-mobile-sidebar");
      const lastBtn = screen.getByText("sidebar-second-btn");
      expect(document.activeElement).toBe(firstBtn);

      // Shift+Tab from first element wraps to last element inside drawer
      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(lastBtn);

      // Tab from last element wraps back to first element inside drawer
      fireEvent.keyDown(window, { key: "Tab" });
      expect(document.activeElement).toBe(firstBtn);

      // Closing restores focus to triggerBtn
      fireEvent.click(firstBtn);
      expect(useAppStore.getState().sidebarCollapsed).toBe(true);
      expect(document.activeElement).toBe(triggerBtn);
    } finally {
      triggerBtn.remove();
    }
  });

  it("renders QuestionPromptCard inside ChatPeekDrawer with scrollable wrapper and clickable Submit Answer", async () => {
    const resolveSpy = vi.fn().mockResolvedValue(true);
    const prompt = {
      id: "q-peek-1",
      toolCallId: "tc-peek-1",
      conversationId: "conv-1",
      questions: [
        {
          question: "Which environment should I test?",
          options: ["Local", "Staging", "Production"],
        },
      ],
      createdAt: Date.now(),
    };
    useAppStore.setState({
      sidebarCollapsed: true,
      chatLayoutMode: "collapsed",
      chatPeekOpen: true,
      rightPanelOpen: true,
      rightPanelTab: "browser",
      questionPrompt: prompt,
      questionPromptsByConversation: { "conv-1": prompt },
      resolveQuestionPrompt: resolveSpy,
    });

    render(<IdeShell />);

    const wrapper = screen.getByTestId("chat-peek-prompt-wrapper");
    expect(wrapper.className).not.toContain("overflow-hidden");
    expect(wrapper.className).toContain("overflow-y-auto");
    expect(wrapper.className).toContain("max-h-[70%]");

    fireEvent.click(screen.getByRole("button", { name: /Staging/ }));
    fireEvent.click(screen.getByRole("button", { name: "Submit Answer" }));

    await vi.waitFor(() => {
      expect(resolveSpy).toHaveBeenCalledWith(
        "q-peek-1",
        expect.objectContaining({
          selectedOptions: ["Staging"],
        }),
      );
    });
  });

  it("blocks Mouse4/Mouse5 and BrowserBack/Alt+ArrowLeft back-navigation in Tauri desktop shell", () => {
    const winObj = window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> };
    const prevTauri = winObj.__TAURI_INTERNALS__;
    winObj.__TAURI_INTERNALS__ = { invoke: vi.fn() };
    try {
      render(<IdeShell />);

      const backKeyEv = new KeyboardEvent("keydown", { key: "BrowserBack", cancelable: true });
      window.dispatchEvent(backKeyEv);
      expect(backKeyEv.defaultPrevented).toBe(true);

      const altLeftEv = new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, cancelable: true });
      window.dispatchEvent(altLeftEv);
      expect(altLeftEv.defaultPrevented).toBe(true);

      const mouse4Ev = new MouseEvent("mousedown", { button: 3, cancelable: true });
      window.dispatchEvent(mouse4Ev);
      expect(mouse4Ev.defaultPrevented).toBe(true);

      const mouse5Ev = new MouseEvent("mouseup", { button: 4, cancelable: true });
      window.dispatchEvent(mouse5Ev);
      expect(mouse5Ev.defaultPrevented).toBe(true);

      // Left click remains unaffected
      const leftClickEv = new MouseEvent("mousedown", { button: 0, cancelable: true });
      window.dispatchEvent(leftClickEv);
      expect(leftClickEv.defaultPrevented).toBe(false);
    } finally {
      if (prevTauri === undefined) delete winObj.__TAURI_INTERNALS__;
      else winObj.__TAURI_INTERNALS__ = prevTauri;
    }
  });

  it("toggles native Tauri fullscreen on F11 in both directions", async () => {
    const winObj = window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> };
    const prevTauri = winObj.__TAURI_INTERNALS__;
    winObj.__TAURI_INTERNALS__ = { invoke: vi.fn() };
    tauriWindowMock.isFullscreen.mockClear();
    tauriWindowMock.setFullscreen.mockClear();
    tauriWindowMock.isFullscreen.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    try {
      render(<IdeShell />);

      const enterEv = new KeyboardEvent("keydown", { key: "F11", cancelable: true });
      window.dispatchEvent(enterEv);
      expect(enterEv.defaultPrevented).toBe(true);
      await waitFor(() => expect(tauriWindowMock.setFullscreen).toHaveBeenCalledWith(true));

      const exitEv = new KeyboardEvent("keydown", { key: "F11", cancelable: true });
      window.dispatchEvent(exitEv);
      expect(exitEv.defaultPrevented).toBe(true);
      await waitFor(() => expect(tauriWindowMock.setFullscreen).toHaveBeenCalledWith(false));
    } finally {
      if (prevTauri === undefined) delete winObj.__TAURI_INTERNALS__;
      else winObj.__TAURI_INTERNALS__ = prevTauri;
    }
  });
});
