// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { SubagentChatPanel } from "./subagent-chat-panel";
import { apiGet } from "@/lib/api-client";
import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
}));

vi.mock("@/lib/subagent-stream-client", () => ({
  subscribeSubagentStream: vi.fn(() => () => {}),
}));

vi.mock("@/components/ide/message-renderer", () => ({
  MessageRenderer: ({ message }: { message: { content: string } }) => (
    <div data-testid="message-renderer">{message.content}</div>
  ),
}));

describe("SubagentChatPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(cleanup);

  it("hides executor background-command wake messages from the transcript", async () => {
    vi.mocked(apiGet).mockResolvedValue({
      subagent: {
        id: "sa-1",
        status: "completed",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      messages: [
        { role: "user", content: "Run the tests" },
        { role: "assistant", content: "Running them now" },
        {
          role: "user",
          content:
            "[System: Background command completed]\n--- STDOUT ---\ninternal-only-output",
        },
      ],
    });

    render(
      <TooltipProvider>
        <SubagentChatPanel subagentId="sa-1" onBack={() => {}} />
      </TooltipProvider>,
    );

    await waitFor(() => expect(screen.getByText("Run the tests")).toBeTruthy());
    expect(screen.getByText("Running them now")).toBeTruthy();
    expect(screen.queryByText(/internal-only-output/)).toBeNull();
  });

  it("shows the subagent's own context window ring with live usage", async () => {
    vi.mocked(apiGet).mockResolvedValue({
      subagent: {
        id: "sa-ctx",
        status: "running",
        createdAt: "2026-01-01T00:00:00.000Z",
        contextWindow: 128_000,
        maxInputTokens: 100_000,
        promptTokens: 32_000,
        promptTokensEstimated: false,
        completionTokens: 1_200,
      },
      messages: [{ role: "user", content: "Work on the task" }],
    });

    render(
      <TooltipProvider>
        <SubagentChatPanel subagentId="sa-ctx" onBack={() => {}} />
      </TooltipProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("subagent-context-usage")).toBeTruthy());
    expect(screen.getByTestId("context-window-trigger")).toBeTruthy();
    expect(screen.getByText("32k/100k")).toBeTruthy();
  });

  it("renders auto-compaction markers as a context-compacted card", async () => {
    vi.mocked(apiGet).mockResolvedValue({
      subagent: {
        id: "sa-compact",
        status: "running",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      messages: [
        { role: "user", content: "Do work" },
        {
          role: "user",
          content: '<context_summary compacted="true">\nEarlier work summary\n</context_summary>',
        },
        { role: "assistant", content: "Continuing from the summary" },
      ],
    });

    render(
      <TooltipProvider>
        <SubagentChatPanel subagentId="sa-compact" onBack={() => {}} />
      </TooltipProvider>,
    );

    await waitFor(() => expect(screen.getByText("context_compacted")).toBeTruthy());
    expect(screen.getByText("Earlier work summary")).toBeTruthy();
    expect(screen.queryByText(/<context_summary/)).toBeNull();
  });
});
