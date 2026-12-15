// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { RightPanel } from "./right-panel";
import { DockLauncher } from "./dock-launcher";
import { useAppStore } from "@/stores/app-store";
import { createDockTabForPanel, panelDockTabId } from "@/lib/dock-tabs";
import { workspaceKeys } from "@/components/workspace/types";

vi.mock("next/dynamic", () => ({
  default: (loader: () => Promise<{ default: React.ComponentType<Record<string, unknown>> }>) => {
    const src = loader.toString();
    const key = src.includes("terminal-panel")
      ? "terminal"
      : src.includes("git-panel")
        ? "git"
        : src.includes("workspace-panel")
          ? "files"
          : src.includes("browser-panel")
            ? "browser"
            : src.includes("subagent-chat-panel")
              ? "subagent-chat"
              : src.includes("media-panel")
                ? "media"
                : "other";
    return function MockDynamicPanel(props: Record<string, unknown>) {
      const [count, setCount] = React.useState(0);
      return (
        <div
          data-testid={`panel-${key}`}
          data-session-key={typeof props.sessionKey === "string" ? props.sessionKey : undefined}
          data-initial-url={typeof props.initialUrl === "string" ? props.initialUrl : undefined}
          data-media-src={typeof props.src === "string" ? props.src : undefined}
          data-media-title={typeof props.title === "string" ? props.title : undefined}
          data-dock-file-path={
            props.dockFilePath === null
              ? "explorer"
              : typeof props.dockFilePath === "string"
                ? props.dockFilePath
                : undefined
          }
        >
          <button type="button" onClick={() => setCount((c) => c + 1)}>
            {key}:{count}
          </button>
        </div>
      );
    };
  },
}));

afterEach(cleanup);

describe("RightPanel dynamic dock and keep-alive", () => {
  beforeEach(() => {
    useAppStore.setState({
      language: "en",
      rightPanelTab: "terminal",
      rightPanelOpen: true,
      openDockTabs: [createDockTabForPanel("terminal")],
      activeDockTabId: panelDockTabId("terminal"),
      activeWorkspace: null,
      activeConversationId: null,
      gitStatus: {
        isRepo: true,
        branch: "main",
        staged: [],
        modified: [{ path: "src/app/page.tsx", status: "M" }],
        untracked: [],
      },
      subagents: [],
      backgroundCommands: { running: [], recentCompleted: [], hydrated: true, serverBootId: null },
      messages: [],
      skills: [],
    });
  });

  it("lazy-mounts visited tabs and preserves DOM and state across switches", async () => {
    render(
      <TooltipProvider>
        <RightPanel />
      </TooltipProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("panel-terminal")).toBeTruthy());
    expect(screen.queryByTestId("panel-git")).toBeNull();

    const termNode = screen.getByTestId("panel-terminal");
    fireEvent.click(screen.getByText("terminal:0"));
    expect(screen.getByText("terminal:1")).toBeTruthy();

    act(() => {
      useAppStore.setState({ rightPanelTab: "git" });
    });

    await waitFor(() => expect(screen.getByTestId("panel-git")).toBeTruthy());

    act(() => {
      useAppStore.setState({ rightPanelTab: "terminal" });
    });

    await waitFor(() => expect(screen.getByText("terminal:1")).toBeTruthy());
    expect(screen.getByTestId("panel-terminal")).toBe(termNode);
  });

  it("opens Launcher from +, launches multiple browser tabs and files, and unmounts closed tabs", async () => {
    render(
      <TooltipProvider>
        <RightPanel />
      </TooltipProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("panel-terminal")).toBeTruthy());

    fireEvent.click(screen.getByTestId("dock-add-tab-btn"));

    const searchInput = await screen.findByPlaceholderText("Search files, panels, or enter a URL");
    expect(screen.getByText("Review")).toBeTruthy();
    expect(screen.getByText("Modified Files")).toBeTruthy();
    expect(screen.getByText("page.tsx")).toBeTruthy();

    // Expand Extensions section
    fireEvent.click(screen.getByText("Extensions"));
    expect(screen.getByText("Plugins")).toBeTruthy();
    expect(screen.getByText("MCP")).toBeTruthy();
    expect(screen.getByText("Skills")).toBeTruthy();

    // Launch a browser tab via omnibox Enter
    fireEvent.change(searchInput, { target: { value: "localhost:5173" } });
    fireEvent.keyDown(searchInput, { key: "Enter" });

    await waitFor(() => {
      const browserPanels = screen.getAllByTestId("panel-browser");
      expect(browserPanels.length).toBe(1);
      expect(browserPanels[0].getAttribute("data-initial-url")).toBe("http://localhost:5173");
    });

    // Open a second concurrent browser tab via + -> Browser
    fireEvent.click(screen.getByTestId("dock-add-tab-btn"));
    const browserRow = await screen.findByRole("button", { name: "Browser" });
    fireEvent.click(browserRow);

    await waitFor(() => {
      const browserPanels = screen.getAllByTestId("panel-browser");
      expect(browserPanels.length).toBe(2);
      const keys = browserPanels.map((el) => el.getAttribute("data-session-key"));
      expect(new Set(keys).size).toBe(2);
    });

    // Closing the Terminal tab removes and unmounts it immediately
    fireEvent.click(screen.getByRole("button", { name: "Close Terminal" }));
    await waitFor(() => expect(screen.queryByTestId("panel-terminal")).toBeNull());
  });

  it("shares one WorkspacePanel mount across files + file:* tabs and counts only invoked load_skill tools in Skills Used", async () => {
    act(() => {
      useAppStore.setState({
        rightPanelTab: "files",
        openDockTabs: [createDockTabForPanel("files")],
        activeDockTabId: panelDockTabId("files"),
        skills: [
          {
            id: "sk-1",
            name: "unused-installed-skill",
            type: "skill",
            version: "1.0.0",
            source: "local",
            enabled: true,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
        messages: [
          {
            id: "m-1",
            role: "assistant",
            content: "",
            createdAt: "2026-01-01T00:00:00.000Z",
            toolCalls: [{ id: "tc-1", name: "load_skill", args: { name: "docx" } }],
          },
        ],
      });
    });

    render(
      <TooltipProvider>
        <RightPanel />
      </TooltipProvider>,
    );

    await waitFor(() => {
      const panel = screen.getByTestId("panel-files");
      expect(panel.getAttribute("data-dock-file-path")).toBe("explorer");
    });

    act(() => {
      useAppStore.getState().openFileDockTab("src/app/page.tsx");
    });

    await waitFor(() => expect(screen.getByRole("button", { name: "Close page.tsx" })).toBeTruthy());
    expect(screen.getAllByTestId("panel-files")).toHaveLength(1);
    expect(screen.getByTestId("panel-files").getAttribute("data-dock-file-path")).toBe("src/app/page.tsx");

    // Switching back to the Files dock tab switches WorkspacePanel back to explorer mode
    fireEvent.click(screen.getByRole("tab", { name: /files/i }));
    await waitFor(() => {
      expect(screen.getByTestId("panel-files").getAttribute("data-dock-file-path")).toBe("explorer");
    });

    fireEvent.click(screen.getByTestId("dock-add-tab-btn"));
    expect(await screen.findByText("docx")).toBeTruthy();
    expect(screen.queryByText("unused-installed-skill")).toBeNull();

    // Closing both files & page.tsx unmounts WorkspacePanel cleanly
    fireEvent.click(screen.getByRole("button", { name: "Close page.tsx" }));
    expect(screen.getAllByTestId("panel-files")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Close Files" }));
    await waitFor(() => expect(screen.queryByTestId("panel-files")).toBeNull());
  });

  it("renders Subagents, Background Tasks, and Uploads in DockLauncher and routes clicks cleanly", async () => {
    act(() => {
      useAppStore.setState({
        rightPanelTab: "files",
        openDockTabs: [createDockTabForPanel("files")],
        activeDockTabId: panelDockTabId("files"),
        subagents: [
          {
            id: "sa-9",
            conversationId: "c-1",
            name: "QA Researcher",
            task: "Inspect",
            status: "running",
            createdAt: "2026-11-28T00:00:00.000Z",
            updatedAt: "2026-11-28T00:00:00.000Z",
          },
        ],
        backgroundCommands: {
          running: [
            {
              commandId: "bg-1",
              execId: "e-1",
              conversationId: "c-1",
              command: "npm run dev",
              startedAt: 1000,
              elapsedMs: 500,
              status: "running",
            },
          ],
          recentCompleted: [],
          hydrated: true,
          serverBootId: "boot-1",
        },
        messages: [
          {
            id: "m-up",
            role: "user",
            content: "Please check this",
            createdAt: "2026-11-28T00:00:00.000Z",
            attachments: [
              {
                id: "att-1",
                name: "mockup.png",
                type: "image/png",
                size: 2048,
              },
            ],
          },
        ],
      });
    });

    render(
      <TooltipProvider>
        <RightPanel />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByTestId("dock-add-tab-btn"));

    expect(await screen.findByText("Subagents")).toBeTruthy();
    expect(screen.getByText("QA Researcher")).toBeTruthy();
    expect(screen.getByText("Background Tasks")).toBeTruthy();
    expect(screen.getByText("npm run dev")).toBeTruthy();
    expect(screen.getByText("Uploads")).toBeTruthy();
    expect(screen.getByText("mockup.png")).toBeTruthy();

    // Clicking Background Task opens Terminal tab
    fireEvent.click(screen.getByRole("button", { name: /npm run dev/i }));
    await waitFor(() => expect(screen.getByTestId("panel-terminal")).toBeTruthy());

    // Re-open Launcher and click Subagent -> opens SubagentChatPanel tab
    fireEvent.click(screen.getByTestId("dock-add-tab-btn"));
    fireEvent.click(await screen.findByRole("button", { name: /QA Researcher/i }));
    await waitFor(() => expect(screen.getByTestId("panel-subagent-chat")).toBeTruthy());
  });

  it("opens JPG/JPEG uploads, workspace images, and browser screenshots in dedicated Media Dock tabs", async () => {
    const shotDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    act(() => {
      useAppStore.setState({
        rightPanelTab: "files",
        openDockTabs: [createDockTabForPanel("files")],
        activeDockTabId: panelDockTabId("files"),
        gitStatus: {
          isRepo: true,
          branch: "main",
          staged: [],
          modified: [{ path: "assets/cover.jpg", status: "M" }],
          untracked: [],
        },
        messages: [
          {
            id: "m-media-1",
            role: "user",
            content: "Check image",
            createdAt: "2026-11-28T00:00:00.000Z",
            attachments: [
              {
                id: "att-jpg-1",
                name: "hero.jpeg",
                type: "image/jpeg",
                size: 4096,
              },
            ],
          },
          {
            id: "m-media-2",
            role: "assistant",
            content: "Captured page",
            createdAt: "2026-11-28T00:00:05.000Z",
            toolCalls: [
              {
                id: "tc-shot-1",
                name: "browser_screenshot",
                args: {},
                result: { dataUrl: shotDataUrl },
              },
            ],
          },
        ],
      });
    });

    render(
      <TooltipProvider>
        <RightPanel />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByTestId("dock-add-tab-btn"));
    expect(await screen.findByText("hero.jpeg")).toBeTruthy();
    expect(screen.getByText("Media & Screenshots")).toBeTruthy();
    expect(screen.getByText("Screenshot 1.png")).toBeTruthy();
    expect(screen.getAllByText("cover.jpg").length).toBeGreaterThanOrEqual(1);

    // Click JPEG upload -> opens dedicated Media Dock tab (not a modal Dialog)
    fireEvent.click(screen.getByRole("button", { name: /hero\.jpeg/i }));
    await waitFor(() => {
      const mediaEl = screen.getByTestId("panel-media");
      expect(mediaEl.getAttribute("data-media-src")).toBe("/api/attachments/att-jpg-1");
      expect(mediaEl.getAttribute("data-media-title")).toBe("hero.jpeg");
    });

    // Open launcher and click captured Screenshot -> opens dedicated PNG Media tab alongside
    fireEvent.click(screen.getByTestId("dock-add-tab-btn"));
    fireEvent.click(await screen.findByRole("button", { name: /Screenshot 1\.png/i }));
    await waitFor(() => {
      const panels = screen.getAllByTestId("panel-media");
      expect(panels.some((p) => p.getAttribute("data-media-src") === shotDataUrl)).toBe(true);
    });

    // Opening a .jpg file via openFileDockTab routes directly to Media Dock tab
    act(() => {
      useAppStore.getState().openFileDockTab("assets/cover.jpg");
    });
    await waitFor(() => {
      const panels = screen.getAllByTestId("panel-media");
      expect(
        panels.some(
          (p) => p.getAttribute("data-media-src") === "/api/workspace/file?raw=true&path=assets%2Fcover.jpg",
        ),
      ).toBe(true);
    });
  });

  it("supports direct role=tab children and ArrowLeft/ArrowRight/Home/End keyboard switching", async () => {
    act(() => {
      useAppStore.setState({
        rightPanelTab: "files",
        openDockTabs: [
          createDockTabForPanel("files"),
          createDockTabForPanel("terminal"),
          createDockTabForPanel("git"),
        ],
        activeDockTabId: panelDockTabId("files"),
      });
    });

    render(
      <TooltipProvider>
        <RightPanel />
      </TooltipProvider>,
    );

    const tablist = screen.getByRole("tablist");
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    for (const tabEl of tabs) {
      expect(tabEl.parentElement).toBe(tablist);
    }

    fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    expect(useAppStore.getState().activeDockTabId).toBe(panelDockTabId("terminal"));

    fireEvent.keyDown(tabs[1], { key: "End" });
    expect(useAppStore.getState().activeDockTabId).toBe(panelDockTabId("git"));

    fireEvent.keyDown(tabs[2], { key: "ArrowLeft" });
    expect(useAppStore.getState().activeDockTabId).toBe(panelDockTabId("terminal"));

    fireEvent.keyDown(tabs[1], { key: "Home" });
    expect(useAppStore.getState().activeDockTabId).toBe(panelDockTabId("files"));
  });

  it("navigates DockLauncher matches with ArrowDown/ArrowUp and opens highlighted file on Enter across >500 cached files", () => {
    const qc = new QueryClient();
    const manyFiles = Array.from({ length: 650 }, (_, i) => ({
      name: `mod-${i}.ts`,
      path: `src/mod-${i}.ts`,
      type: "file" as const,
    }));
    qc.setQueryData(workspaceKeys.tree, { workspace: { id: "ws-1", name: "repo" }, tree: manyFiles });

    useAppStore.setState({
      activeWorkspace: { id: "ws-1", name: "repo", rootDir: "/repo", isActive: true },
      openDockTabs: [createDockTabForPanel("files")],
      activeDockTabId: "launcher",
      gitStatus: { isRepo: true, branch: "main", staged: [], modified: [], untracked: [] },
    });

    render(
      <QueryClientProvider client={qc}>
        <DockLauncher />
      </QueryClientProvider>,
    );

    const input = screen.getByPlaceholderText("Search files, panels, or enter a URL");
    fireEvent.change(input, { target: { value: "mod-64" } });

    const options = screen.getAllByRole("option");
    expect(options.length).toBeGreaterThan(2);
    expect(options[0].getAttribute("aria-selected")).toBe("true");

    // ArrowDown highlights mod-640.ts (index 1) and Enter opens it instead of Google-searching
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "Enter" });

    const state = useAppStore.getState();
    expect(state.activeDockTabId).toBe("file:src/mod-640.ts");
    expect(state.openDockTabs.some((t) => t.kind === "browser")).toBe(false);
  });

  it("exposes unified focus/restore button in expanded and collapsed tab bar headers", async () => {
    useAppStore.setState({ chatLayoutMode: "normal", userPinnedChatLayout: false });
    render(
      <TooltipProvider>
        <RightPanel />
      </TooltipProvider>,
    );

    const maxBtn = screen.getByTestId("dock-maximize-btn");
    expect(maxBtn.getAttribute("aria-label")).toBe("Focus right panel");
    fireEvent.click(maxBtn);
    expect(useAppStore.getState().chatLayoutMode).toBe("collapsed");
    expect(maxBtn.getAttribute("aria-label")).toBe("Restore split view");

    // Collapse the tab bar and ensure focus toggle stays visible and functional
    fireEvent.click(screen.getByRole("button", { name: "Hide tabs" }));
    const collapsedMaxBtn = screen.getByTestId("dock-maximize-btn");
    expect(collapsedMaxBtn.getAttribute("aria-label")).toBe("Restore split view");
    fireEvent.click(collapsedMaxBtn);
    expect(useAppStore.getState().chatLayoutMode).toBe("normal");
  });
});
