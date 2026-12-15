// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { TerminalPanel } from "./terminal-panel";
import { useAppStore } from "@/stores/app-store";
import { apiGet } from "@/lib/api-client";

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({
    language: "en",
    t: (k: string) => k,
  }),
}));

function makeSseResponse(
  events: Array<Record<string, unknown>>,
): Response {
  const encoder = new TextEncoder();
  const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("TerminalPanel", () => {
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    globalThis.fetch = fetchMock;
    vi.mocked(apiGet).mockResolvedValue({
      file: {
        content: JSON.stringify({
          scripts: { test: "vitest run", build: "tsc --noEmit" },
        }),
      },
    });
    fetchMock.mockImplementation(async () =>
      makeSseResponse([
        { type: "start", command: "test", startedAt: 1 },
        { type: "chunk", stream: "stdout", text: "\x1b[32mPASS\x1b[0m all green\n" },
        { type: "done", ok: true, exitCode: 0, durationMs: 120, command: "test" },
      ]),
    );
    useAppStore.setState({
      activeWorkspace: { id: "ws-term", name: "demo", isActive: true, rootDir: "C:/repo" },
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  it("supports multiple terminal tabs, quick script runners, and streaming commands with duration footer", async () => {
    render(<TerminalPanel />);

    // Quick task pills loaded from package.json
    const testBtn = await screen.findByRole("button", { name: "test" });
    expect(screen.getByRole("button", { name: "build" })).toBeDefined();

    // Add second terminal tab
    fireEvent.click(screen.getByRole("button", { name: /new terminal tab/i }));
    expect(screen.getByText(/#2$/)).toBeDefined();

    // Run command via prompt input
    const input = screen.getByLabelText("terminal_input_aria");
    fireEvent.change(input, { target: { value: "git status" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/terminal/run",
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining('"command":"git status"'),
        }),
      );
    });
    expect(await screen.findByText(/all green/)).toBeDefined();
    expect(await screen.findByText(/exit 0 · 120ms/)).toBeDefined();

    // Run quick task pill
    fireEvent.click(testBtn);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/terminal/run",
        expect.objectContaining({
          body: expect.stringContaining('"command":"npm run test"'),
        }),
      );
    });
  });

  it("streams chunks live before command exits and overwrites \\r progress lines", async () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    fetchMock.mockImplementationOnce(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ type: "start", command: "progress", startedAt: 1 })}\n\n`),
          );
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ type: "chunk", stream: "stdout", text: "Progress 10%" })}\n\n`),
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    render(<TerminalPanel />);
    const input = screen.getByLabelText("terminal_input_aria");
    fireEvent.change(input, { target: { value: "python train.py" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // Chunk 1 appears BEFORE the stream closes
    expect(await screen.findByText("Progress 10%")).toBeDefined();

    // Emit \r overwrite and final done
    act(() => {
      streamController?.enqueue(
        encoder.encode(`data: ${JSON.stringify({ type: "chunk", stream: "stdout", text: "\rProgress 100%\n" })}\n\n`),
      );
      streamController?.enqueue(
        encoder.encode(`data: ${JSON.stringify({ type: "done", ok: true, exitCode: 0, durationMs: 850, command: "python train.py" })}\n\n`),
      );
      streamController?.close();
    });

    expect(await screen.findByText("Progress 100%")).toBeDefined();
    expect(screen.queryByText("Progress 10%")).toBeNull();
    expect(await screen.findByText(/exit 0 · 850ms/)).toBeDefined();
  });

  it("discovers HTML+CSS+Python tasks from tree, handles empty repos without Next.js assumptions, and supports custom user tasks", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string, opts?: { query?: Record<string, unknown> }) => {
      if (url === "/api/workspace/tree") {
        return {
          workspace: { id: "ws-1", name: "Demo" },
          tree: [
            { name: "index.html", path: "index.html", type: "file" },
            { name: "style.css", path: "style.css", type: "file" },
            { name: "app.py", path: "app.py", type: "file" },
            { name: "tests", path: "tests", type: "dir", children: [{ name: "test_app.py", path: "tests/test_app.py", type: "file" }] },
          ],
        };
      }
      if (url === "/api/workspace/file" && opts?.query?.path === "package.json") {
        throw new Error("Should not probe absent package.json");
      }
      return { file: { content: "" } };
    });

    render(<TerminalPanel />);

    const pyBtn = await screen.findByRole("button", { name: "run app.py" });
    expect(screen.getByRole("button", { name: "pytest" })).toBeDefined();
    expect(screen.getByRole("button", { name: "serve html" })).toBeDefined();

    fireEvent.click(pyBtn);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/terminal/run",
        expect.objectContaining({
          body: expect.stringContaining('"command":"python app.py"'),
        }),
      );
    });

    // User can define and run custom command buttons
    fireEvent.click(screen.getByRole("button", { name: "Add custom task" }));
    fireEvent.change(screen.getByLabelText("Custom task label"), {
      target: { value: "check py" },
    });
    fireEvent.change(screen.getByLabelText("Custom task command"), {
      target: { value: "python -m py_compile app.py" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    const customBtn = await screen.findByRole("button", { name: "check py" });
    fireEvent.click(customBtn);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/terminal/run",
        expect.objectContaining({
          body: expect.stringContaining('"command":"python -m py_compile app.py"'),
        }),
      );
    });
  });

  it("shows graceful empty-task state when workspace has no build/test markers", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url === "/api/workspace/tree") {
        return {
          workspace: { id: "ws-empty", name: "Notes" },
          tree: [{ name: "README.md", path: "README.md", type: "file" }],
        };
      }
      return { file: { content: "" } };
    });

    render(<TerminalPanel />);
    expect(await screen.findByText("No project tasks detected")).toBeDefined();
    expect(screen.getByRole("button", { name: "Add custom task" })).toBeDefined();
  });

  it("preserves target workspace localStorage on switch, keeps in-flight command running, executes echo via shell, and assigns unique #N tab names", async () => {
    window.localStorage.setItem(
      "hermos:terminal:tabs:ws-b",
      JSON.stringify([
        {
          id: "b-1",
          title: "bash #1",
          shell: "bash",
          lines: [{ id: "l-b", kind: "out", text: "ws-b-saved-output" }],
          history: ["ls -la"],
        },
      ]),
    );

    let capturedSignal: AbortSignal | undefined;
    fetchMock.mockImplementation(
      (_url: unknown, opts?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = opts?.signal;
          opts?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
        }),
    );

    const { rerender } = render(<TerminalPanel />);

    // Tablist/tab ARIA & unique #N naming after closing #1
    const tablist = screen.getByRole("tablist");
    expect(tablist).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /new terminal tab/i }));
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getAllByRole("button", { name: /close terminal tab/i })[0]);
    fireEvent.click(screen.getByRole("button", { name: /new terminal tab/i }));
    const tabTitles = screen.getAllByRole("tab").map((el) => el.getAttribute("aria-label"));
    expect(new Set(tabTitles).size).toBe(2);

    // echo commands execute through /api/terminal/run
    const input = screen.getByLabelText("terminal_input_aria") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "echo $HOME > out.txt" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/terminal/run",
        expect.objectContaining({
          body: expect.stringContaining('"command":"echo $HOME > out.txt"'),
        }),
      );
    });

    // Switch workspace while command is still running -> ws-b saved output is NOT overwritten
    act(() => {
      useAppStore.setState({
        activeWorkspace: { id: "ws-b", name: "beta", isActive: true, rootDir: "C:/beta" },
      });
    });
    rerender(<TerminalPanel />);

    expect(await screen.findByText("ws-b-saved-output")).toBeTruthy();
    expect(capturedSignal?.aborted).toBe(false);
    const savedB = JSON.parse(window.localStorage.getItem("hermos:terminal:tabs:ws-b") || "[]");
    expect(savedB[0].lines.some((l: { text: string }) => l.text === "ws-b-saved-output")).toBe(true);
  });

  it("keeps the command running and replays buffered output when the panel unmounts mid-command", async () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ type: "start", command: "sleep 1", startedAt: 1 })}\n\n`,
                ),
              );
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
    );

    const { unmount } = render(<TerminalPanel />);
    const input = screen.getByLabelText("terminal_input_aria");
    fireEvent.change(input, { target: { value: "sleep 1" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    act(() => {
      streamController?.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ type: "chunk", stream: "stdout", text: "partial output\\n" })}\n\n`,
        ),
      );
    });
    expect(await screen.findByText(/partial output/)).toBeDefined();

    unmount();

    await act(async () => {
      streamController?.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ type: "done", ok: true, exitCode: 0, durationMs: 10, command: "sleep 1" })}\n\n`,
        ),
      );
      streamController?.close();
    });

    render(<TerminalPanel />);
    expect(await screen.findByText(/partial output/)).toBeDefined();
    expect(await screen.findByText(/exit 0/)).toBeDefined();
  });
});
