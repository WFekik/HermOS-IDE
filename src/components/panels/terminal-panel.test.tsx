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

describe("TerminalPanel", () => {
  const runTerminal = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    vi.mocked(apiGet).mockResolvedValue({
      file: {
        content: JSON.stringify({
          scripts: { test: "vitest run", build: "next build" },
        }),
      },
    });
    runTerminal.mockResolvedValue({
      ok: true,
      stdout: "\x1b[32mPASS\x1b[0m all green\n",
      stderr: "",
      exitCode: 0,
      durationMs: 120,
      shell: "bash",
    });
    useAppStore.setState({
      activeWorkspace: { id: "ws-term", name: "demo", isActive: true, rootDir: "C:/repo" },
      runTerminal,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("supports multiple terminal tabs, quick script runners, and running commands", async () => {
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
      expect(runTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ command: "git status" }),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });
    expect(await screen.findByText(/all green/)).toBeDefined();

    // Run quick task pill
    fireEvent.click(testBtn);
    await waitFor(() => {
      expect(runTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ command: "npm run test" }),
        expect.any(Object),
      );
    });
  });

  it("discovers HTML+CSS+Python tasks from tree and supports custom user tasks", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string, opts?: { query?: Record<string, string> }) => {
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
      expect(runTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ command: "python app.py" }),
        expect.any(Object),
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
      expect(runTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ command: "python -m py_compile app.py" }),
        expect.any(Object),
      );
    });
  });

  it("preserves target workspace localStorage on switch, aborts in-flight command, executes echo via shell, and assigns unique #N tab names", async () => {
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
    runTerminal.mockImplementation(
      (_req: unknown, opts?: { signal?: AbortSignal }) =>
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

    // echo commands execute through runTerminal (so redirection / $VAR works)
    const input = screen.getByLabelText("terminal_input_aria") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "echo $HOME > out.txt" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(runTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ command: "echo $HOME > out.txt" }),
        expect.any(Object),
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
    expect(capturedSignal?.aborted).toBe(true);
    const savedB = JSON.parse(window.localStorage.getItem("hermos:terminal:tabs:ws-b") || "[]");
    expect(savedB[0].lines.some((l: { text: string }) => l.text === "ws-b-saved-output")).toBe(true);
  });
});
