// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";
import { ChatView } from "./chat-view";
import { isInternalAgentMessage, isInternalBackgroundCommandMessage } from "@/lib/ai/internal-messages";
import { useAppStore } from "@/stores/app-store";

const subStreamSpy = vi.fn((..._args: unknown[]) => () => {});
const scrollToOffsetSpy = vi.fn();

vi.mock("@/lib/subagent-stream-client", () => ({
  subscribeSubagentStream: (...args: unknown[]) => subStreamSpy(...args),
}));

vi.mock("@/hooks/use-chat-stream", () => ({
  useChatStreamActions: () => ({
    stream: vi.fn(),
    regenerate: vi.fn(),
    stop: vi.fn(),
  }),
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 500,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        key: index,
        index,
        start: index * 500,
        size: 500,
      })),
    measureElement: () => {},
    scrollToIndex: () => {},
    scrollToOffset: scrollToOffsetSpy,
  }),
}));

vi.mock("@/components/ide/composer", () => ({
  Composer: () => <div data-testid="composer" />,
}));

vi.mock("@/components/ide/message-renderer", () => ({
  MessageRenderer: ({ message }: { message: { content: string } }) => <div>{message.content}</div>,
  MarkdownContent: ({ content }: { content: string }) => <div>{content}</div>,
  cleanUserMessageContent: (s: string) => s,
}));

afterEach(cleanup);

describe("ChatView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as unknown as { EventSource?: unknown }).EventSource = vi.fn();
    useAppStore.setState({
      language: "en",
      activeConversationId: "conv-1",
      conversations: [],
      messages: [
        {
          id: "msg-u1",
          role: "user",
          content: "Hello agent",
          createdAt: new Date().toISOString(),
        },
      ],
      scrollPositions: {},
      streamingStateByConversation: {},
      queuedAnsweredByConversation: {},
      rateLimitRetry: null,
      editingMessageId: null,
    });
  });

  it("subscribes to subagents via shared subscribeSubagentStream", () => {
    render(<ChatView />);
    expect(subStreamSpy).toHaveBeenCalledWith(
      "conv-1",
      expect.objectContaining({ onWake: expect.any(Function) }),
    );
  });

  it("wires the Edit button on UserMessageRow to editingMessageId and composerDraft", () => {
    render(<ChatView />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(useAppStore.getState().editingMessageId).toBe("msg-u1");
    expect(useAppStore.getState().composerDraft).toBe("Hello agent");
  });

  it("waits until uncached messages hydrate before restoring scroll offset", async () => {
    useAppStore.setState({
      activeConversationId: "conv-uncached",
      messages: [],
      scrollPositions: { "conv-uncached": 240 },
    });
    const { rerender } = render(<ChatView />);
    expect(scrollToOffsetSpy).not.toHaveBeenCalled();

    act(() => {
      useAppStore.setState({
        messages: [
          {
            id: "msg-hydrated",
            role: "user",
            content: "Hydrated message",
            createdAt: new Date().toISOString(),
          },
        ],
      });
    });
    rerender(<ChatView />);
    await waitFor(() => expect(scrollToOffsetSpy).toHaveBeenCalledWith(240));
  });

  it("filters internal background command wake/delivery user messages from ChatView transcript and jump rail", () => {
    expect(isInternalBackgroundCommandMessage("[System: Background command finished]\nstdout: ok")).toBe(true);
    expect(isInternalBackgroundCommandMessage("[Background command completed: npm run dev]")).toBe(true);
    expect(isInternalBackgroundCommandMessage("Please run npm run dev")).toBe(false);
    expect(
      isInternalAgentMessage(
        "Note: Your previous response did not use the required tool_call format. To call a tool...",
      ),
    ).toBe(true);
    expect(isInternalAgentMessage("Your previous response was empty. Please respond or call a tool.")).toBe(true);
    expect(isInternalAgentMessage("[SYSTEM ERROR: Output loop detected. You produced identical")).toBe(true);
    expect(
      isInternalAgentMessage("Please proceed and output your response or execute the necessary tools."),
    ).toBe(true);
    expect(isInternalAgentMessage("Please run npm run dev")).toBe(false);

    useAppStore.setState({
      activeConversationId: "conv-bg-filter",
      messages: [
        {
          id: "msg-real-1",
          role: "user",
          content: "Start the server",
          createdAt: new Date(1000).toISOString(),
        },
        {
          id: "msg-internal-1",
          role: "user",
          content: "[System: Background command finished]\ncommand: npm run dev\nexitCode: 0\nstdout:\nServer listening",
          createdAt: new Date(2000).toISOString(),
        },
        {
          id: "msg-internal-2",
          role: "user",
          content: "[Background command completed: npm test]\nAll 10 tests passed",
          createdAt: new Date(3000).toISOString(),
        },
        {
          id: "msg-internal-3",
          role: "user",
          content: "[SYSTEM ERROR: Output loop detected. You produced identical text output in consecutive iterations]",
          createdAt: new Date(3500).toISOString(),
        },
        {
          id: "msg-asst-1",
          role: "assistant",
          content: "The server is up and ready.",
          createdAt: new Date(4000).toISOString(),
        },
      ],
    });

    const { container } = render(<ChatView />);
    expect(screen.getByText("Start the server")).toBeTruthy();
    expect(screen.getByText("The server is up and ready.")).toBeTruthy();
    expect(screen.queryByText(/Background command finished/)).toBeNull();
    expect(screen.queryByText(/Background command completed/)).toBeNull();
    expect(screen.queryByText(/Server listening/)).toBeNull();
    expect(container.querySelectorAll("[data-message-id]").length).toBe(2);
  });

  it("restores the saved scroll offset when returning to a conversation via an empty intermediate one", async () => {
    useAppStore.setState({
      activeConversationId: "conv-back",
      conversations: [],
      messages: [
        { id: "m-back", role: "user", content: "Earlier conversation", createdAt: new Date(1000).toISOString() },
      ],
      scrollPositions: { "conv-back": 320 },
    });
    const { rerender } = render(<ChatView />);

    // Switch to a new/pending conversation (no transcript, no saved offset).
    act(() => {
      useAppStore.setState({
        activeConversationId: "conv-pending-empty",
        messages: [],
      });
    });
    rerender(<ChatView />);

    // Return to the earlier conversation: the restore must fire again — the
    // once-per-conversation ref must not carry across the empty intermediate.
    act(() => {
      useAppStore.setState({
        activeConversationId: "conv-back",
        messages: [
          { id: "m-back", role: "user", content: "Earlier conversation", createdAt: new Date(1000).toISOString() },
        ],
      });
    });
    rerender(<ChatView />);
    await waitFor(() => expect(scrollToOffsetSpy).toHaveBeenCalledWith(320));
  });

  it("renders delivered subagent_report messages as result lines, not raw XML dumps", () => {
    useAppStore.setState({
      activeConversationId: "conv-sa-report",
      messages: [
        {
          id: "msg-sa-ok",
          role: "user",
          content:
            '<subagent_report name="review-tauri" trusted="untrusted">\n## Summary\nTauri shell review\n</subagent_report>',
          createdAt: new Date(1000).toISOString(),
        },
        {
          id: "msg-sa-failed",
          role: "user",
          content:
            '<subagent_report name="broken-worker" status="failed" trusted="untrusted">\nBoom\n</subagent_report>',
          createdAt: new Date(2000).toISOString(),
        },
        {
          id: "msg-sa-legacy",
          role: "user",
          content: '<subagent_report name="legacy-worker">\nDone\n</subagent_report>',
          createdAt: new Date(3000).toISOString(),
        },
        {
          id: "msg-sa-cancelled",
          role: "user",
          content:
            '<subagent_report name="stopped-worker" trusted="untrusted" status="cancelled">\nCancelled by user.\n</subagent_report>',
          createdAt: new Date(4000).toISOString(),
        },
        {
          id: "msg-sa-legacy-prefix",
          role: "user",
          content: "[Subagent results] legacy-analyst: Done",
          createdAt: new Date(5000).toISOString(),
        },
        {
          id: "msg-sa-legacy-failed",
          role: "user",
          content: "[Subagent failed] legacy-broken: Boom",
          createdAt: new Date(6000).toISOString(),
        },
      ],
    });

    const { container } = render(<ChatView />);
    expect(screen.getByText("messaged from review-tauri")).toBeTruthy();
    expect(screen.getByText("messaged from broken-worker — failed")).toBeTruthy();
    expect(screen.getByText("messaged from legacy-worker")).toBeTruthy();
    expect(screen.getByText("messaged from stopped-worker — cancelled")).toBeTruthy();
    expect(screen.getByText("messaged from legacy-analyst")).toBeTruthy();
    expect(screen.getByText("messaged from legacy-broken — failed")).toBeTruthy();
    expect(container.querySelectorAll('[role="separator"]')).toHaveLength(6);
    // Raw report bodies must never be dumped into the transcript.
    expect(screen.queryByText(/Tauri shell review/)).toBeNull();
    expect(screen.queryByText(/Boom/)).toBeNull();
    expect(screen.queryByText(/Cancelled by user/)).toBeNull();
    expect(container.querySelectorAll("[data-message-id]").length).toBe(6);
  });

  it("renders non-blocking LiveCompactionBanner while compacting and clears it on finishCompaction", () => {
    useAppStore.setState({
      activeConversationId: "conv-cmp",
      messages: [
        {
          id: "msg-1",
          role: "user",
          content: "Keep going",
          createdAt: new Date(1000).toISOString(),
        },
      ],
      compactionByConversation: {
        "conv-cmp": {
          compactionId: "cmp-live-1",
          active: true,
          via: "auto",
          phase: "summarizing",
          droppedCount: 8,
          tokensBefore: 28000,
          summaryText: "## Goal\nRefactor streaming pipeline",
          startedAt: Date.now(),
        },
      },
    });

    render(<ChatView />);
    const banner = screen.getByTestId("live-compaction-banner");
    expect(banner).toBeTruthy();
    expect(banner.textContent).toContain("Compacting context");
    expect(banner.textContent).toContain("8 msgs");
    expect(banner.textContent).toContain("~28K tok");
    expect(banner.textContent).toContain("Refactor streaming pipeline");
    expect(screen.getByTestId("composer")).toBeTruthy();

    act(() => {
      useAppStore.getState().finishCompaction("conv-cmp", "cmp-live-1", {
        via: "auto",
        dropped: 8,
        keptTokens: 5000,
        summaryMessage: {
          id: "sum-final-1",
          role: "user",
          content: '<context_summary compacted="true">\n## Goal\nRefactor streaming pipeline\n</context_summary>',
          createdAt: new Date(2000).toISOString(),
        },
      });
    });

    expect(screen.queryByTestId("live-compaction-banner")).toBeNull();
    expect(screen.getByText("Context Compacted")).toBeTruthy();
  });

  it("shows Queued badge, enables Edit while streaming, and cancels queued message via store", async () => {
    const cancelSpy = vi.fn(async () => true);
    useAppStore.setState({
      activeConversationId: "conv-q-ui",
      streamingStateByConversation: {
        "conv-q-ui": { isStreaming: true, streamingMessageId: "asst-live" },
      },
      messages: [
        {
          id: "msg-queued-1",
          role: "user",
          content: "Queued follow-up",
          createdAt: new Date().toISOString(),
        },
      ],
      queuedMessagesByConversation: {
        "conv-q-ui": [
          {
            id: "msg-queued-1",
            conversationId: "conv-q-ui",
            text: "Queued follow-up",
            createdAt: new Date().toISOString(),
          },
        ],
      },
      cancelQueuedMessage: cancelSpy,
    });

    render(<ChatView />);
    expect(screen.getByText("Queued")).toBeTruthy();
    const editBtn = screen.getByRole("button", { name: "Edit" }) as HTMLButtonElement;
    expect(editBtn.disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Cancel queued message" }));
    await waitFor(() => {
      expect(cancelSpy).toHaveBeenCalledWith("conv-q-ui", "msg-queued-1");
    });
  });

  it("disables CSS overflow anchoring on the virtualized scroll container", () => {
    const { container } = render(<ChatView />);
    const scrollEl = container.querySelector(".overflow-y-auto");
    expect(scrollEl?.className).toContain("[overflow-anchor:none]");
  });

  it("hides empty finalized assistant rows left by silent /compact", () => {
    act(() => {
      useAppStore.setState({
      activeConversationId: "conv-1",
      messages: [
        {
          id: "msg-u2",
          role: "user",
          content: "Please continue",
          createdAt: new Date().toISOString(),
        },
        {
          id: "msg-empty-assistant",
          role: "assistant",
          content: "",
          createdAt: new Date().toISOString(),
        },
      ],
      });
    });
    const { container } = render(<ChatView />);
    expect(container.querySelector('[data-message-id="msg-empty-assistant"]')).toBeNull();
    expect(container.querySelector('[data-message-id="msg-u2"]')).not.toBeNull();
  });

  it("shows floating jump-to-bottom button when scrolled up and hides it on click", () => {
    act(() => {
      useAppStore.setState({
        activeConversationId: "conv-1",
        messages: [
          { id: "m1", role: "user", content: "Hello", createdAt: new Date().toISOString() },
          { id: "m2", role: "assistant", content: "World", createdAt: new Date().toISOString() },
        ],
      });
    });
    const { container } = render(<ChatView />);
    const scrollEl = container.querySelector(".overflow-y-auto") as HTMLDivElement;
    Object.defineProperty(scrollEl, "scrollHeight", { value: 1200, configurable: true });
    Object.defineProperty(scrollEl, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(scrollEl, "scrollTop", { value: 200, configurable: true, writable: true });

    expect(screen.queryByTestId("chat-jump-bottom")).toBeNull();
    fireEvent.scroll(scrollEl);
    const jumpBtn = screen.getByTestId("chat-jump-bottom");
    expect(jumpBtn).toBeTruthy();

    fireEvent.click(jumpBtn);
    expect(screen.queryByTestId("chat-jump-bottom")).toBeNull();
  });
});
