// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ToolCallCard } from "@/components/ide/tool-call-card";
import { useAppStore, type LiveToolCall } from "@/stores/app-store";

const initialStopBg = useAppStore.getState().stopBackgroundCommand;

beforeEach(() => {
  useAppStore.setState({
    activeConversationId: "conv-1",
    backgroundCommands: {
      running: [],
      recentCompleted: [],
      hydrated: false,
      serverBootId: null,
    },
    stopBackgroundCommand: initialStopBg,
  });
});

afterEach(cleanup);

function shellTc(status: LiveToolCall["status"], resultOverride?: unknown): LiveToolCall {
  return {
    id: "t1",
    name: "run_command",
    args: JSON.stringify({ command: "Test-Path node_modules/jsdom" }),
    parsedArgs: { command: "Test-Path node_modules/jsdom" },
    status,
    result: resultOverride !== undefined
      ? resultOverride
      : status === "error"
      ? { exitCode: 1, stdout: "", stderr: "not found" }
      : { exitCode: 0, stdout: "True", stderr: "" },
  };
}

describe("ToolCallCard — command labels & background states", () => {
  it("labels a failed command as failed, never as executed", () => {
    render(<ToolCallCard tc={shellTc("error")} />);

    expect(screen.getByText("Command failed")).toBeTruthy();
    expect(screen.queryByText("Executed")).toBeNull();
  });

  it("keeps the executed label for successful commands", () => {
    render(<ToolCallCard tc={shellTc("done")} />);

    expect(screen.getByText("Executed")).toBeTruthy();
    expect(screen.queryByText("Command failed")).toBeNull();
  });

  it("labels a background running command as running, never as executed", () => {
    render(
      <ToolCallCard
        tc={shellTc("running", {
          status: "running",
          running: true,
          commandId: "c1:cmd_1",
          command: "npm test",
          note: "Command is running in background",
        })}
      />,
    );

    expect(screen.getByText("Running…")).toBeTruthy();
    expect(screen.queryByText("Executed")).toBeNull();
  });

  it("labels a command with done status but running result payload as running, never as executed", () => {
    render(
      <ToolCallCard
        tc={shellTc("done", {
          status: "running",
          running: true,
          commandId: "c1:cmd_2",
          command: "pytest",
        })}
      />,
    );

    expect(screen.getByText("Running…")).toBeTruthy();
    expect(screen.queryByText("Executed")).toBeNull();
  });

  it("labels a failed non-shell tool as failed", () => {
    render(
      <ToolCallCard
        tc={{
          id: "t2",
          name: "mcp_call",
          args: JSON.stringify({ tool: "do_thing" }),
          parsedArgs: { tool: "do_thing" },
          status: "error",
          result: { error: "server unreachable" },
        }}
      />,
    );

    expect(screen.getByText("Failed")).toBeTruthy();
  });

  it("renders readable labels for browser, lsp, and load_skill tools", () => {
    render(
      <>
        <ToolCallCard
          tc={{
            id: "b1",
            name: "browser_open",
            args: JSON.stringify({ url: "http://localhost:3000" }),
            parsedArgs: { url: "http://localhost:3000" },
            status: "done",
          }}
        />
        <ToolCallCard
          tc={{
            id: "l1",
            name: "lsp_diagnostics",
            args: JSON.stringify({ path: "src/index.ts" }),
            parsedArgs: { path: "src/index.ts" },
            status: "done",
          }}
        />
        <ToolCallCard
          tc={{
            id: "s1",
            name: "load_skill",
            args: JSON.stringify({ skill: "code-review" }),
            parsedArgs: { skill: "code-review" },
            status: "done",
          }}
        />
      </>,
    );

    expect(screen.getByText("Browser open")).toBeTruthy();
    expect(screen.getByText("LSP diagnostics")).toBeTruthy();
    expect(screen.getByText("Loaded skill")).toBeTruthy();
  });

  it("renders readable labels for live OOXML office tools", () => {
    render(
      <>
        <ToolCallCard
          tc={{
            id: "o2",
            name: "office_inspect",
            args: JSON.stringify({ path: "docs/report.docx" }),
            parsedArgs: { path: "docs/report.docx" },
            status: "done",
          }}
        />
        <ToolCallCard
          tc={{
            id: "o3",
            name: "office_edit_docx",
            args: JSON.stringify({ path: "docs/report.docx" }),
            parsedArgs: { path: "docs/report.docx" },
            status: "done",
          }}
        />
        <ToolCallCard
          tc={{
            id: "o4",
            name: "office_edit_pptx",
            args: JSON.stringify({ path: "decks/pitch.pptx" }),
            parsedArgs: { path: "decks/pitch.pptx" },
            status: "done",
          }}
        />
        <ToolCallCard
          tc={{
            id: "o5",
            name: "office_edit_xlsx",
            args: JSON.stringify({ path: "sheets/budget.xlsx" }),
            parsedArgs: { path: "sheets/budget.xlsx" },
            status: "done",
          }}
        />
      </>,
    );

    expect(screen.getByText("Inspected document")).toBeTruthy();
    expect(screen.getByText("Edited Word doc")).toBeTruthy();
    expect(screen.getByText("Edited presentation")).toBeTruthy();
    expect(screen.getByText("Edited spreadsheet")).toBeTruthy();
  });

  it("uses compact w-fit width and borderless pill when collapsed and expands to w-full on click", () => {
    render(<ToolCallCard tc={shellTc("done")} />);
    const card = screen.getByTestId("tool-call-card");
    expect(card.classList.contains("w-fit")).toBe(true);
    expect(card.classList.contains("max-w-full")).toBe(true);
    expect(card.classList.contains("w-full")).toBe(false);
    expect(card.classList.contains("rounded-full")).toBe(true);
    expect(card.classList.contains("border-transparent")).toBe(true);

    const toggle = screen.getByRole("button", { expanded: false });
    fireEvent.click(toggle);
    expect(card.classList.contains("w-full")).toBe(true);
    expect(card.classList.contains("rounded-xl")).toBe(true);
  });

  it("renders failed shell commands with neutral styling instead of amber or red alerts", () => {
    render(<ToolCallCard tc={shellTc("error")} />);
    const card = screen.getByTestId("tool-call-card");
    expect(card.className).not.toMatch(/border-red-500|bg-red-500|amber/);
    expect(screen.getByText("Command failed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const exitBadge = screen.getByText(/^exit 1$/i);
    expect(exitBadge.className).not.toMatch(/text-red-500|amber/);
    expect(exitBadge.className).toContain("text-muted-foreground");
  });

  it("shows an inline Stop button for running background commands and stops without expanding", () => {
    const stopSpy = vi.fn(async () => true);
    useAppStore.setState({ stopBackgroundCommand: stopSpy });

    render(
      <ToolCallCard
        tc={shellTc("done", {
          status: "running",
          running: true,
          commandId: "c1:cmd_stop",
          command: "npm run dev",
        })}
      />,
    );

    const stopBtn = screen.getByRole("button", { name: "Stop command" });
    expect(stopBtn.className).not.toMatch(/amber|yellow/);
    expect(stopBtn.className).toContain("border-border/60");
    fireEvent.click(stopBtn);
    expect(stopSpy).toHaveBeenCalledWith("c1:cmd_stop", "conv-1");
    expect(screen.getByTestId("tool-call-card").className).toContain("w-fit");
  });

  it("reconciles ended or dead background commands once backgroundCommands is hydrated", () => {
    useAppStore.setState({
      backgroundCommands: {
        running: [],
        recentCompleted: [
          {
            commandId: "c1:cmd_done",
            execId: "exec-1",
            conversationId: "conv-1",
            command: "npm test",
            startedAt: 1000,
            elapsedMs: 400,
            status: "stopped",
            exitCode: 143,
            completedAt: 1400,
          },
        ],
        hydrated: true,
        serverBootId: "boot-1",
      },
    });

    const { rerender } = render(
      <ToolCallCard
        tc={shellTc("done", {
          status: "running",
          running: true,
          commandId: "c1:cmd_done",
          command: "npm test",
        })}
      />,
    );

    expect(screen.getByText("Stopped")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop command" })).toBeNull();

    rerender(
      <ToolCallCard
        tc={shellTc("done", {
          status: "running",
          running: true,
          commandId: "c1:cmd_missing_after_restart",
          command: "node server.js",
        })}
      />,
    );

    expect(screen.getByText("Stopped / ended on server")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop command" })).toBeNull();
  });

  it("stops spinning immediately when reconcileBackgroundCommandUpdate settles a tc with status='running'", () => {
    useAppStore.setState({
      activeConversationId: "conv-1",
      backgroundCommands: {
        running: [
          {
            commandId: "conv-1:cmd_wait",
            execId: "exec-wait",
            conversationId: "conv-1",
            command: "Test-Path node_modules/jsdom",
            startedAt: 1000,
            elapsedMs: 200,
            status: "running",
          },
        ],
        recentCompleted: [],
        hydrated: true,
        serverBootId: "boot-1",
      },
    });

    const { container } = render(<ToolCallCard tc={shellTc("running", undefined)} />);
    expect(screen.getByText("Running…")).toBeTruthy();
    expect(container.querySelector(".animate-spin")).toBeTruthy();

    act(() => {
      useAppStore.getState().reconcileBackgroundCommandUpdate({
        commandId: "conv-1:cmd_wait",
        execId: "exec-wait",
        conversationId: "conv-1",
        command: "Test-Path node_modules/jsdom",
        startedAt: 1000,
        elapsedMs: 400,
        status: "stopped",
        exitCode: 143,
        completedAt: 1400,
      });
    });

    expect(screen.getByText("Stopped")).toBeTruthy();
    expect(screen.queryByText("Running…")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop command" })).toBeNull();
    expect(container.querySelector(".animate-spin")).toBeNull();
  });

  it("does not re-render non-background ToolCallCard when backgroundCommands updates", () => {
    let renderCount = 0;
    const readTc: LiveToolCall = {
      id: "r-static",
      name: "read_file",
      args: JSON.stringify({ path: "src/app.ts" }),
      parsedArgs: { path: "src/app.ts" },
      status: "done",
      result: { content: "export const a = 1;" },
    };

    render(
      <React.Profiler
        id="tool-call-card"
        onRender={() => {
          renderCount += 1;
        }}
      >
        <ToolCallCard tc={readTc} />
      </React.Profiler>,
    );

    const initialRenders = renderCount;
    act(() => {
      useAppStore.setState({
        backgroundCommands: {
          running: [
            {
              commandId: "other-cmd",
              execId: "exec-other",
              conversationId: "conv-1",
              command: "npm run dev",
              startedAt: 1000,
              elapsedMs: 5000,
              status: "running",
            },
          ],
          recentCompleted: [],
          hydrated: true,
          serverBootId: "boot-1",
        },
      });
    });

    expect(renderCount).toBe(initialRenders);
  });

  it("validates dataUrl images and opens screenshots via openMediaDockTab without unsafe href links", () => {
    useAppStore.setState({ openDockTabs: [], activeDockTabId: null });

    const { rerender } = render(
      <ToolCallCard
        defaultOpen
        tc={{
          id: "shot-bad",
          name: "browser_screenshot",
          args: "{}",
          status: "done",
          result: { dataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" },
        }}
      />,
    );

    // Unsafe SVG dataUrl is rejected: no img or anchor rendered
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();

    const validPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    rerender(
      <ToolCallCard
        defaultOpen
        tc={{
          id: "shot-good",
          name: "browser_screenshot",
          args: "{}",
          status: "done",
          result: { dataUrl: validPng },
        }}
      />,
    );

    expect(screen.queryByRole("link")).toBeNull();
    const img = screen.getByRole("img", { name: "Screenshot" }) as HTMLImageElement;
    expect(img.getAttribute("src")).toBe(validPng);

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    const tabs = useAppStore.getState().openDockTabs;
    expect(tabs.some((tab) => tab.kind === "media" && tab.mediaSrc === validPng)).toBe(true);
  });

  it("renders rich MCP and plugin tool cards with formatted content and Open panel jump button", () => {
    useAppStore.setState({ rightPanelTab: "files", rightPanelOpen: false });
    render(
      <>
        <ToolCallCard
          defaultOpen
          tc={{
            id: "mcp-rich-1",
            name: "mcp_call",
            args: JSON.stringify({ server: "github", tool: "list_issues" }),
            parsedArgs: { server: "github", tool: "list_issues" },
            status: "done",
            ok: true,
            result: {
              server: "github",
              tool: "list_issues",
              durationMs: 120,
              result: [{ type: "text", text: '{"issues":4}' }],
            },
          }}
        />
        <ToolCallCard
          defaultOpen
          tc={{
            id: "plug-rich-1",
            name: "plugin_call",
            args: JSON.stringify({ plugin: "slack-webhook", tool: "slack_send_message" }),
            parsedArgs: { plugin: "slack-webhook", tool: "slack_send_message" },
            status: "done",
            ok: true,
            result: {
              plugin: "slack-webhook",
              tool: "slack_send_message",
              durationMs: 85,
              output: { ok: true, sent: true },
            },
          }}
        />
      </>,
    );

    expect(screen.getByText("github · list_issues")).toBeTruthy();
    expect(screen.getByText("slack-webhook · slack_send_message")).toBeTruthy();
    expect(screen.getByText(/"issues": 4/)).toBeTruthy();
    expect(screen.getByText(/"sent": true/)).toBeTruthy();
    expect(screen.getByText("120ms")).toBeTruthy();
    expect(screen.getByText("85ms")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Open in MCP/i }));
    expect(useAppStore.getState().rightPanelTab).toBe("mcp");
    expect(useAppStore.getState().rightPanelOpen).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Open in Plugins/i }));
    expect(useAppStore.getState().rightPanelTab).toBe("plugins");
  });
});
