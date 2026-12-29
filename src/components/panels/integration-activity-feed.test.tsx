// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { IntegrationActivityFeed } from "./integration-activity-feed";
import { useAppStore } from "@/stores/app-store";

describe("IntegrationActivityFeed", () => {
  beforeEach(() => {
    useAppStore.setState({
      integrationActivity: [
        {
          id: "m1",
          kind: "mcp",
          name: "github",
          tool: "list_issues",
          status: "running",
          args: { repo: "WFekik/HermOS-IDE" },
          source: "agent",
          startedAt: Date.now() - 500,
        },
        {
          id: "p1",
          kind: "plugin",
          name: "slack-webhook",
          tool: "slack_send_message",
          status: "done",
          result: { ok: true },
          durationMs: 245,
          source: "manual",
          startedAt: Date.now() - 2000,
          finishedAt: Date.now() - 1755,
        },
      ],
    });
  });

  afterEach(cleanup);

  it("filters entries by kind and clears only the active kind", () => {
    render(<IntegrationActivityFeed kind="mcp" />);

    expect(screen.getByText(/Running 1 MCP call/i)).toBeTruthy();
    expect(screen.getByText("github")).toBeTruthy();
    expect(screen.getByText("list_issues")).toBeTruthy();
    expect(screen.queryByText("slack-webhook")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Clear/i }));
    expect(useAppStore.getState().integrationActivity).toHaveLength(1);
    expect(useAppStore.getState().integrationActivity[0].kind).toBe("plugin");
  });
});
