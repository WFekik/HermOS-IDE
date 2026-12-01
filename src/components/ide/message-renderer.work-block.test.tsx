// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MessageRenderer, SubagentBlock } from "@/components/ide/message-renderer";
import { useAppStore, type UIMessage } from "@/stores/app-store";

afterEach(cleanup);

beforeEach(() => {
  useAppStore.setState({
    language: "en",
    thinkingExpanded: {},
    subagents: [],
    subagentsById: {},
    activeSubagentId: null,
    rightPanelOpen: false,
    rightPanelTab: "files",
  });
});

function turn(latencyMs: number | undefined): UIMessage {
  return {
    id: "m1",
    role: "assistant",
    content: "All done.",
    thinking: "Checking the project.",
    createdAt: new Date().toISOString(),
    latencyMs,
    liveToolCalls: [
      { id: "t1", name: "read_file", args: JSON.stringify({ path: "a.ts" }), parsedArgs: { path: "a.ts" }, status: "done" },
    ],
  } as unknown as UIMessage;
}

describe("AgentWorkBlock — worked-for duration", () => {
  it("renders a bare 'Worked' when the persisted latency is 0", () => {
    render(<MessageRenderer message={turn(0)} />);

    expect(screen.getByText(/^Worked\b/)).toBeTruthy();
    expect(screen.queryByText(/0ms/)).toBeNull();
  });

  it("renders a bare 'Worked' when latency is missing", () => {
    render(<MessageRenderer message={turn(undefined)} />);

    expect(screen.getByText(/^Worked\b/)).toBeTruthy();
    expect(screen.queryByText(/0ms/)).toBeNull();
  });

  it("keeps the duration for measured turns", () => {
    render(<MessageRenderer message={turn(2_500)} />);

    expect(screen.getByText(/Worked for 2\.5s/)).toBeTruthy();
  });

  it("preserves the rendered answer DOM node without opacity flicker across streaming -> done", () => {
    const base = {
      id: "m-stream",
      role: "assistant" as const,
      content: "Final verified summary.",
      createdAt: new Date().toISOString(),
      segments: [
        { kind: "thinking" as const, id: "seg-think", content: "Checking code." },
        { kind: "text" as const, id: "seg-answer", content: "Final verified summary." },
      ],
      liveToolCalls: [],
      streaming: true,
    };

    const { rerender } = render(<MessageRenderer message={base as unknown as UIMessage} />);
    const answerNode = screen.getByText("Final verified summary.");
    const wrapper = answerNode.closest(".prose-sm") as HTMLElement | null;
    expect(wrapper?.style.opacity).not.toBe("0");

    rerender(<MessageRenderer message={{ ...base, streaming: false, latencyMs: 1200 } as unknown as UIMessage} />);
    expect(screen.getByText("Final verified summary.")).toBe(answerNode);
  });

  it("opens a spawning SubagentBlock matched by name even before tc.result carries an id", () => {
    useAppStore.setState({
      subagents: [
        {
          id: "sa-spawn-1",
          conversationId: "c1",
          name: "explorer",
          task: "Inspect auth",
          status: "running",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
    });
    render(
      <SubagentBlock
        tc={{
          id: "tc-sub",
          name: "spawn_subagent",
          args: JSON.stringify({ name: "explorer", task: "Inspect auth" }),
          parsedArgs: { name: "explorer", task: "Inspect auth" },
          status: "running",
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(useAppStore.getState().activeSubagentId).toBe("sa-spawn-1");
    expect(useAppStore.getState().rightPanelTab).toBe("subagents");
    expect(useAppStore.getState().rightPanelOpen).toBe(true);
  });
});
