// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import { Sidebar } from "./sidebar";
import { useAppStore } from "@/stores/app-store";

vi.mock("@/components/ide/project-selector", () => ({
  ProjectSelector: () => <div data-testid="project-selector" />,
}));

afterEach(cleanup);

describe("Sidebar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      language: "en",
      workspaces: [
        { id: "ws-1", name: "Alpha", rootDir: "/alpha", isActive: true },
      ],
      conversations: [
        {
          id: "c-ws",
          title: "Workspace Chat",
          workspaceId: "ws-1",
          mode: "agent",
          pinned: false,
          provider: "openai",
          model: "gpt-4o",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          id: "c-orphan",
          title: "Orphan Chat",
          workspaceId: null,
          mode: "agent",
          pinned: false,
          provider: "openai",
          model: "gpt-4o",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      pendingConversations: [],
      activeConversationId: "c-ws",
      loadingConversations: false,
      streamingStateByConversation: {},
      selectedProjectId: null,
      collapsedProjects: [],
      bulkSelectMode: false,
      selectedConversationIds: new Set<string>(),
      bulkDeleting: false,
    });
  });

  it("renders orphan conversations alongside workspace-grouped conversations", () => {
    render(<Sidebar />);
    expect(screen.getByText("Workspace Chat")).toBeTruthy();
    expect(screen.getByText("Orphan Chat")).toBeTruthy();
  });

  it("renders bulk-select toolbar and toggles selection when bulkSelectMode is enabled", () => {
    useAppStore.setState({
      bulkSelectMode: true,
      selectedConversationIds: new Set(["c-ws"]),
    });
    render(<Sidebar />);
    const toolbar = screen.getByRole("toolbar");
    expect(toolbar).toBeTruthy();
    expect(within(toolbar).getByText("1")).toBeTruthy();

    fireEvent.click(screen.getByText("Orphan Chat"));
    expect(useAppStore.getState().selectedConversationIds.has("c-orphan")).toBe(true);
  });

  it("calls onNavigate when selecting a conversation or opening settings", () => {
    const onNavigate = vi.fn();
    const onOpenSettings = vi.fn();
    useAppStore.setState({ selectConversation: vi.fn().mockResolvedValue(undefined) });

    render(<Sidebar onNavigate={onNavigate} onOpenSettings={onOpenSettings} />);
    fireEvent.click(screen.getByText("Workspace Chat"));
    expect(onNavigate).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /settings/i }));
    expect(onNavigate).toHaveBeenCalledTimes(2);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});
