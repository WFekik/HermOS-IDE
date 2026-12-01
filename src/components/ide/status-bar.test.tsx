// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { StatusBar } from "./status-bar";
import { useAppStore } from "@/stores/app-store";

afterEach(cleanup);

function renderStatusBar() {
  return render(
    <TooltipProvider>
      <StatusBar />
    </TooltipProvider>,
  );
}

describe("StatusBar", () => {
  beforeEach(() => {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    useAppStore.setState({
      language: "en",
      isStreaming: false,
      activeConversationId: "conv-1",
      composerMode: "agent",
      selectedProvider: "openai",
      selectedModel: "gpt-4o",
      providers: [],
      messages: [],
      activeWorkspace: null,
      activeFileTab: "src/index.ts",
      editorCursor: { line: 42, col: 7 },
      contextTrimmed: null,
      backgroundCommands: {
        running: [],
        recentCompleted: [],
        hydrated: false,
        serverBootId: null,
      },
    });
  });

  it("displays editor cursor line and column when a file is open", () => {
    renderStatusBar();
    expect(screen.getByText("Ln 42, Col 7")).toBeTruthy();
  });

  it("cycles composerMode when clicking the mode indicator", () => {
    renderStatusBar();
    const modeBtn = screen.getByText("Agent").closest("button");
    expect(modeBtn).toBeTruthy();
    fireEvent.click(modeBtn!);
    expect(useAppStore.getState().composerMode).toBe("chat");
    fireEvent.click(screen.getByText("Chat").closest("button")!);
    expect(useAppStore.getState().composerMode).toBe("architect");
  });

  it("renders pure-CSS streaming dots while streaming", () => {
    useAppStore.setState({ isStreaming: true });
    const { container } = renderStatusBar();
    const dots = container.querySelectorAll(".hermos-dot-wave");
    expect(dots.length).toBe(3);
  });

  it("shows BackgroundCommandsIndicator popover with running/recent commands and stop/clear actions", () => {
    const stopSpy = vi.fn(async () => true);
    const stopAllSpy = vi.fn(async () => 1);
    const clearSpy = vi.fn(async () => {});
    useAppStore.setState({
      stopBackgroundCommand: stopSpy,
      stopAllBackgroundCommands: stopAllSpy,
      clearRecentBackgroundCommands: clearSpy,
      fetchBackgroundCommands: vi.fn(async () => {}),
      backgroundCommands: {
        running: [
          {
            commandId: "cmd-1",
            execId: "exec-1",
            conversationId: "conv-1",
            command: "npm run dev",
            startedAt: Date.now() - 5000,
            elapsedMs: 5000,
            status: "running",
          },
        ],
        recentCompleted: [
          {
            commandId: "cmd-0",
            execId: "exec-0",
            conversationId: "conv-1",
            command: "npm test",
            startedAt: Date.now() - 20000,
            elapsedMs: 1200,
            status: "completed",
            exitCode: 0,
            completedAt: Date.now() - 18800,
          },
        ],
        hydrated: true,
        serverBootId: "boot-1",
      },
    });

    renderStatusBar();
    const trigger = screen.getByTestId("bg-commands-trigger");
    expect(trigger.textContent).toContain("1 running");

    fireEvent.click(trigger);
    expect(screen.getByText("Background commands")).toBeTruthy();
    expect(screen.getByText("npm run dev")).toBeTruthy();
    expect(screen.getByText("npm test")).toBeTruthy();
    expect(screen.getByText("Completed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Stop npm run dev" }));
    expect(stopSpy).toHaveBeenCalledWith("cmd-1", "conv-1");

    fireEvent.click(screen.getByRole("button", { name: "Stop all" }));
    expect(stopAllSpy).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(clearSpy).toHaveBeenCalled();
  });

  it("does not re-render StatusBar or re-scan messages on streaming text deltas", () => {
    const fetchBgSpy = vi.fn(async () => {});
    let renderCount = 0;
    const msgList = [
      { id: "m1", role: "user" as const, content: "hi", createdAt: "2026-01-01T00:00:00Z" },
      {
        id: "m2",
        role: "assistant" as const,
        content: "Hello",
        streaming: true,
        createdAt: "2026-01-01T00:00:01Z",
        liveToolCalls: [],
      },
    ];
    useAppStore.setState({
      isStreaming: true,
      streamingMessageId: "m2",
      messages: msgList,
      fetchBackgroundCommands: fetchBgSpy,
    });

    render(
      <TooltipProvider>
        <React.Profiler
          id="status-bar"
          onRender={() => {
            renderCount += 1;
          }}
        >
          <StatusBar />
        </React.Profiler>
      </TooltipProvider>,
    );

    const afterMountRenders = renderCount;
    expect(fetchBgSpy).not.toHaveBeenCalled();

    // Simulate multiple streaming text deltas (content changes, stats & liveToolCalls unchanged)
    act(() => {
      for (let i = 1; i <= 5; i++) {
        useAppStore.setState({
          messages: [
            msgList[0],
            { ...msgList[1], content: `Hello world ${i}` },
          ],
        });
      }
    });

    expect(renderCount).toBe(afterMountRenders);
  });
});
