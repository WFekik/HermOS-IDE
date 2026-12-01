// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SubagentsPanel } from "./subagents-panel";
import { useAppStore } from "@/stores/app-store";
import { createDockTabForPanel, createSubagentDockTab, panelDockTabId } from "@/lib/dock-tabs";

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("@/lib/subagent-stream-client", () => ({
  subscribeSubagentStream: vi.fn(() => () => {}),
}));

vi.mock("./subagent-chat-panel", () => ({
  SubagentChatPanel: ({ subagentId, onBack }: { subagentId: string; onBack: () => void }) => (
    <div data-testid="inline-subagent-chat" data-subagent-id={subagentId}>
      <button type="button" onClick={onBack}>
        Back
      </button>
    </div>
  ),
}));

describe("SubagentsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      activeConversationId: "conv-1",
      subagentsConversationId: "conv-1",
      subagentsLoading: false,
      subagentsError: null,
      activeSubagentId: "sa-1",
      openDockTabs: [
        createDockTabForPanel("subagents"),
        createSubagentDockTab("sa-1", "Researcher"),
      ],
      activeDockTabId: panelDockTabId("subagents"),
      subagents: [
        {
          id: "sa-1",
          conversationId: "conv-1",
          name: "Researcher",
          task: "Audit panels",
          status: "completed",
          createdAt: "2026-11-28T00:00:00.000Z",
          updatedAt: "2026-11-28T00:00:00.000Z",
        },
      ],
      refreshSubagents: vi.fn().mockResolvedValue(undefined),
      deleteSubagent: vi.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(cleanup);

  it("does not collide with activeSubagentId from an open subagent:<id> dock tab and renders 1 card action button + delete button", () => {
    render(
      <TooltipProvider>
        <SubagentsPanel />
      </TooltipProvider>,
    );

    // List view remains visible when activeDockTabId is panel:subagents and sa-1 has its own dock tab
    expect(screen.queryByTestId("inline-subagent-chat")).toBeNull();
    expect(screen.getByText("Researcher")).toBeTruthy();

    // Only 1 card action button + 1 delete button inside the card <li>
    const cardItem = screen.getByText("Researcher").closest("li")!;
    const cardButtons = cardItem.querySelectorAll("button");
    expect(cardButtons).toHaveLength(2);

    // Clicking the card opens inline SubagentChatPanel
    fireEvent.click(cardButtons[0]);
    expect(screen.getByTestId("inline-subagent-chat").getAttribute("data-subagent-id")).toBe("sa-1");
  });
});
