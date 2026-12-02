// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { CommandBar } from "./command-bar";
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

describe("CommandBar", () => {
  const originalFetch = globalThis.fetch;
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.fetch = fetchMock;
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url === "/api/workspace/tree") {
        return {
          workspace: { id: "ws-rust", name: "rust-app" },
          tree: [{ name: "Cargo.toml", path: "Cargo.toml", type: "file" }],
        };
      }
      return { file: { content: "" } };
    });
    useAppStore.setState({
      activeWorkspace: { id: "ws-rust", name: "rust-app", isActive: true, rootDir: "C:/rust-app" },
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    cleanup();
  });

  it("streams live stdout before completion, shows duration badge, and discovers non-Node quick actions", async () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    fetchMock.mockImplementationOnce(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ type: "start", command: "cargo check", cwd: "C:/rust-app", startedAt: 1 })}\n\n`),
          );
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ type: "chunk", stream: "stdout", text: "Checking crate...\n" })}\n\n`),
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    render(<CommandBar />);

    const cargoCheckBtn = await screen.findByRole("button", { name: "cargo check" });
    expect(screen.getByRole("button", { name: "cargo test" })).toBeDefined();

    fireEvent.click(cargoCheckBtn);

    // Output is visible LIVE while still running
    expect(await screen.findByText(/Checking crate/)).toBeDefined();
    expect(screen.getAllByText("terminal_running").length).toBeGreaterThan(0);

    // Finish stream
    act(() => {
      streamController?.enqueue(
        encoder.encode(`data: ${JSON.stringify({ type: "done", ok: true, exitCode: 0, durationMs: 310, command: "cargo check", cwd: "C:/rust-app" })}\n\n`),
      );
      streamController?.close();
    });

    await waitFor(() => {
      expect(screen.getAllByText(/exit 0 · 310ms/).length).toBeGreaterThan(0);
    });
  });

  it("aborts an in-flight command when Stop is clicked", async () => {
    let capturedSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce(
      (_url: unknown, opts?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = opts?.signal;
          opts?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
          });
        }),
    );

    render(<CommandBar />);
    const input = screen.getByLabelText("workspace_command");
    fireEvent.change(input, { target: { value: "sleep 30" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const stopBtn = await screen.findByRole("button", { name: "terminal_stop" });
    fireEvent.click(stopBtn);

    expect(capturedSignal?.aborted).toBe(true);
    await waitFor(() => {
      expect(screen.getByText("terminal_stopped")).toBeDefined();
    });
  });
});
