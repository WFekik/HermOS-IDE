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
      runtimeContextWindows: {},
      activeRuntimeContextByConversation: {},
      compactionByConversation: {},
      providerKeys: [],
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
      runtimeContextWindows: {},
      activeRuntimeContextByConversation: {},
      compactionByConversation: {},
      providerKeys: [],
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

  it("does not fall back to hardcoded 4096 for local providers when context window is unknown", () => {
    useAppStore.setState({
      selectedProvider: "ollama",
      selectedModel: "custom-local-model",
      providers: [
        {
          id: "ollama",
          name: "Ollama",
          description: "Local",
          requiresKey: false,
          models: [{ id: "custom-local-model", name: "custom-local-model" }],
        },
      ],
    });
    renderStatusBar();
    const trigger = screen.getByTestId("context-window-trigger");
    expect(trigger.getAttribute("aria-label")).not.toContain("4k");
    expect(trigger.textContent).not.toContain("4k");
    expect(trigger.textContent).not.toContain("3.7k");
  });

  it("displays auto-detected runtime context window and live usage in StatusBar", () => {
    useAppStore.setState({
      selectedProvider: "lmstudio",
      selectedModel: "auto",
      providers: [
        {
          id: "lmstudio",
          name: "LM Studio",
          description: "Local",
          requiresKey: false,
          models: [{ id: "qwen2.5-coder-32b", name: "Qwen 2.5 Coder 32B", contextWindow: 32768 }],
        },
      ],
      activeRuntimeContextByConversation: {
        "conv-1": {
          provider: "lmstudio",
          model: "qwen2.5-coder-32b",
          contextWindow: 65536,
          maxInputTokens: 58982,
        },
      },
      messages: [
        {
          id: "m-local-1",
          role: "assistant",
          content: "Done",
          createdAt: "2026-01-01T00:00:00Z",
          tokensIn: 12000,
          tokensOut: 200,
          promptTokens: 12000,
          model: "qwen2.5-coder-32b",
          provider: "lmstudio",
        },
      ],
    });
    renderStatusBar();
    const trigger = screen.getByTestId("context-window-trigger");
    expect(trigger.textContent).toContain("12k/59.0k");
  });

  it("shows live compacting status when compaction is active", () => {
    useAppStore.setState({
      compactionByConversation: {
        "conv-1": {
          compactionId: "cmp-sb-1",
          active: true,
          via: "auto",
          phase: "summarizing",
          summaryText: "",
          startedAt: Date.now(),
        },
      },
    });
    renderStatusBar();
    expect(screen.getByText("Compacting context…")).toBeTruthy();
  });

  it("derives the ring denominator from the configured context settings before runtime telemetry exists", () => {
    act(() => {
      useAppStore.setState({
        selectedProvider: "openai",
        selectedModel: "gpt-4o",
        providers: [
          {
            id: "openai",
            name: "OpenAI",
            description: "Cloud",
            requiresKey: true,
            models: [{ id: "gpt-4o", name: "GPT-4o", contextWindow: 100_000 }],
          },
        ],
        activeRuntimeContextByConversation: {},
        runtimeContextWindows: {},
        contextConfig: {
          pruneProtectPercent: 20,
          compactionBufferPercent: 10,
          outputTokenCapPercent: 25,
          tailTurns: 2,
        },
        messages: [
          {
            id: "m-cfg-1",
            role: "assistant",
            content: "Done",
            createdAt: "2026-01-01T00:00:00Z",
            tokensIn: 10_000,
            tokensOut: 100,
            promptTokens: 10_000,
            model: "gpt-4o",
            provider: "openai",
          },
        ],
      });
    });
    renderStatusBar();
    const trigger = screen.getByTestId("context-window-trigger");
    // 100k - 25k output reserve - 10k buffer = 65k effective input budget.
    expect(trigger.getAttribute("aria-label")).toContain("65k");
  });

  it("shows the real post-compaction usage on the ring instead of stale pre-compaction tokens", () => {
    act(() => {
      useAppStore.setState({
        selectedProvider: "openai",
        selectedModel: "gpt-4o",
        providers: [
          {
            id: "openai",
            name: "OpenAI",
            description: "Cloud",
            requiresKey: true,
            models: [{ id: "gpt-4o", name: "GPT-4o", contextWindow: 100_000 }],
          },
        ],
        activeRuntimeContextByConversation: {},
        runtimeContextWindows: {},
        contextConfig: {
          pruneProtectPercent: 20,
          compactionBufferPercent: 10,
          outputTokenCapPercent: 25,
          tailTurns: 2,
        },
        messages: [
          {
            id: "m-stale-1",
            role: "assistant",
            content: "Done",
            createdAt: "2026-01-01T00:00:00Z",
            tokensIn: 80_000,
            tokensOut: 100,
            promptTokens: 80_000,
            model: "gpt-4o",
            provider: "openai",
          },
        ],
        postCompactionUsage: { conversationId: "conv-1", promptTokens: 62_000 },
      });
    });
    renderStatusBar();
    const trigger = screen.getByTestId("context-window-trigger");
    const label = trigger.getAttribute("aria-label") ?? "";
    expect(label).toContain("62k");
    expect(label).not.toContain("80k");
  });

  it("drops the post-compaction snapshot once a fresh usage reading arrives", () => {
    useAppStore.setState({ postCompactionUsage: { conversationId: "conv-1", promptTokens: 62_000 } });
    act(() => {
      useAppStore
        .getState()
        .applyUsage("m-live-1", 100, 10, "gpt-4o", "openai", "conv-1", 0, 0, 0, true);
    });
    expect(useAppStore.getState().postCompactionUsage).toEqual({
      conversationId: "conv-1",
      promptTokens: 62_000,
    });
    act(() => {
      useAppStore
        .getState()
        .applyUsage("m-live-1", 100, 10, "gpt-4o", "openai", "conv-1", 63_500, 0, 0, true);
    });
    expect(useAppStore.getState().postCompactionUsage).toBeNull();
  });

  it("ignores finishCompaction post-compaction usage for inactive conversations", () => {
    act(() => {
      useAppStore.setState({
        activeConversationId: "conv-1",
        postCompactionUsage: { conversationId: "conv-1", promptTokens: 62_000 },
        compactionByConversation: {
          "conv-OTHER": {
            compactionId: "cmp-1",
            active: true,
            via: "auto",
            phase: "summarizing",
            summaryText: "",
            startedAt: Date.now(),
          },
        },
      });
      useAppStore.getState().finishCompaction("conv-OTHER", "cmp-1", {
        activePromptTokens: 9_000,
        keptTokens: 9_000,
      });
    });
    expect(useAppStore.getState().postCompactionUsage).toEqual({
      conversationId: "conv-1",
      promptTokens: 62_000,
    });
  });

  it("ignores a post-compaction snapshot from another conversation", () => {
    act(() => {
      useAppStore.setState({
        selectedProvider: "openai",
        selectedModel: "gpt-4o",
        providers: [
          {
            id: "openai",
            name: "OpenAI",
            description: "Cloud",
            requiresKey: true,
            models: [{ id: "gpt-4o", name: "GPT-4o", contextWindow: 100_000 }],
          },
        ],
        activeRuntimeContextByConversation: {},
        runtimeContextWindows: {},
        contextConfig: {
          pruneProtectPercent: 20,
          compactionBufferPercent: 10,
          outputTokenCapPercent: 25,
          tailTurns: 2,
        },
        messages: [
          {
            id: "m-other-1",
            role: "assistant",
            content: "Done",
            createdAt: "2026-01-01T00:00:00Z",
            tokensIn: 40_000,
            tokensOut: 100,
            promptTokens: 40_000,
            model: "gpt-4o",
            provider: "openai",
          },
        ],
        postCompactionUsage: { conversationId: "conv-OTHER", promptTokens: 5_000 },
      });
    });
    renderStatusBar();
    const trigger = screen.getByTestId("context-window-trigger");
    const label = trigger.getAttribute("aria-label") ?? "";
    expect(label).toContain("40k");
    // The other conversation's snapshot would render as an estimated "~5k".
    expect(label).not.toContain("~5k");
  });

  it("clears postCompactionUsage when switching to a fresh conversation", async () => {
    useAppStore.setState({ postCompactionUsage: { conversationId: "conv-1", promptTokens: 12_000 } });
    await act(async () => {
      await useAppStore.getState().selectConversation("pending-new");
    });
    expect(useAppStore.getState().postCompactionUsage).toBeNull();
  });
});
