// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { ComputerMiniBar } from "./computer-mini-bar";

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(async () => ({ pending: [] })),
  apiPost: vi.fn(async () => ({ ok: true })),
}));

vi.mock("@/lib/computer-use", () => ({
  getComputerSession: vi.fn(async () => ({
    sessionId: "cu-1",
    phase: "observing",
    mode: "ask",
    frameCount: 0,
    actionCount: 0,
  })),
  pauseComputerSession: vi.fn(async () => ({ phase: "paused_by_user" })),
  stopComputerSession: vi.fn(async () => ({ phase: "stopped" })),
  resizeComputerFloatingBar: vi.fn(async () => {}),
  restoreComputerMainWindow: vi.fn(async () => {}),
  sendComputerMiniPrompt: vi.fn(async () => {}),
}));

import { apiGet, apiPost } from "@/lib/api-client";
import {
  resizeComputerFloatingBar,
  restoreComputerMainWindow,
  sendComputerMiniPrompt,
} from "@/lib/computer-use";

describe("ComputerMiniBar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
    delete (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
  });

  afterEach(cleanup);

  it("expands/collapses from the HermOS logo, sends prompts, and restores the IDE", async () => {
    const onClose = vi.fn();
    render(<ComputerMiniBar standalone onClose={onClose} />);

    const input = await screen.findByPlaceholderText("Guide HermOS…");
    fireEvent.change(input, { target: { value: "minimize chrome" } });
    fireEvent.click(screen.getByRole("button", { name: "Send prompt" }));

    await waitFor(() => {
      expect(sendComputerMiniPrompt).toHaveBeenCalledWith("minimize chrome");
    });

    // Collapse to HermOS logo orb (shrinks native window to 64x68), then re-expand (440x68)
    fireEvent.click(screen.getByRole("button", { name: "Collapse HermOS bar" }));
    expect(screen.queryByPlaceholderText("Guide HermOS…")).toBeNull();
    expect(resizeComputerFloatingBar).toHaveBeenLastCalledWith(68, 64);
    fireEvent.click(screen.getByRole("button", { name: "Expand HermOS input bar" }));
    expect(await screen.findByPlaceholderText("Guide HermOS…")).toBeTruthy();
    expect(resizeComputerFloatingBar).toHaveBeenLastCalledWith(68, 440);

    // Restore IDE
    fireEvent.click(screen.getByRole("button", { name: "Restore HermOS IDE" }));
    await waitFor(() => {
      expect(restoreComputerMainWindow).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("supports live voice steering via SpeechRecognition and auto-sends final speech", async () => {
    const startMock = vi.fn();
    const stopMock = vi.fn();
    let captureOnResult: ((e: unknown) => void) | null = null;

    class MockSpeechRecognition {
      lang = "en-US";
      continuous = false;
      interimResults = true;
      private _onresult: ((e: unknown) => void) | null = null;
      get onresult() {
        return this._onresult;
      }
      set onresult(fn: ((e: unknown) => void) | null) {
        this._onresult = fn;
        captureOnResult = fn;
      }
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start = startMock;
      stop = stopMock;
    }

    (window as unknown as { SpeechRecognition: unknown }).SpeechRecognition = MockSpeechRecognition;

    render(<ComputerMiniBar standalone />);
    const micBtn = await screen.findByRole("button", { name: "Start voice input" });
    fireEvent.click(micBtn);

    expect(startMock).toHaveBeenCalledTimes(1);
    expect(screen.getByPlaceholderText("Listening…")).toBeTruthy();

    act(() => {
      captureOnResult?.({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: "open calculator" } }],
      });
    });

    await waitFor(() => {
      expect(sendComputerMiniPrompt).toHaveBeenCalledWith("open calculator");
    });
  });

  it("preserves existing text, deduplicates repeated final speech events, and ignores stale onend", async () => {
    const instances: MockRec[] = [];
    class MockRec {
      lang = "en-US";
      continuous = false;
      interimResults = true;
      onresult: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start = vi.fn();
      stop = vi.fn();
      abort = vi.fn();
      constructor() {
        instances.push(this);
      }
    }
    (window as unknown as { SpeechRecognition: unknown }).SpeechRecognition = MockRec;

    render(<ComputerMiniBar standalone />);
    const input = await screen.findByPlaceholderText("Guide HermOS…");
    fireEvent.change(input, { target: { value: "please" } });

    const micBtn = await screen.findByRole("button", { name: "Start voice input" });
    fireEvent.click(micBtn);
    const first = instances[0];

    // Rapid stop + restart: stale onend from first must not cancel second.
    fireEvent.click(await screen.findByRole("button", { name: "Stop voice input" }));
    fireEvent.click(await screen.findByRole("button", { name: "Start voice input" }));
    const second = instances[1];
    act(() => {
      first.onend?.();
    });
    expect(screen.getByRole("button", { name: "Stop voice input" })).toBeTruthy();

    // Repeated final results for one utterance must only send once, preserving prefix.
    act(() => {
      second.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: "open notepad" } }],
      });
      second.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: "open notepad" } }],
      });
    });
    await waitFor(() => {
      expect(sendComputerMiniPrompt).toHaveBeenCalledTimes(1);
      expect(sendComputerMiniPrompt).toHaveBeenCalledWith("please open notepad");
    });
  });

  it("maps WebView2 network voice error to a clear message", async () => {
    const instances: Array<{ onerror: ((e: unknown) => void) | null }> = [];
    class MockRec {
      lang = "en-US";
      continuous = false;
      interimResults = true;
      onresult: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start = vi.fn();
      stop = vi.fn();
      constructor() {
        instances.push(this);
      }
    }
    (window as unknown as { SpeechRecognition: unknown }).SpeechRecognition = MockRec;

    render(<ComputerMiniBar standalone />);
    fireEvent.click(await screen.findByRole("button", { name: "Start voice input" }));
    act(() => {
      instances[0]?.onerror?.({ error: "network" });
    });
    expect(await screen.findByPlaceholderText(/Unavailable here — press Win\+H\.|Speech service unavailable\./)).toBeTruthy();
  });

  it("renders pending permission approval above the pill and resolves it in standalone mode", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url === "/api/permissions/pending") {
        return {
          pending: [
            {
              id: "pa_0123456789abcdef",
              toolName: "computer_action",
              action: "command.outside_workspace",
              target: "minimize_all",
            },
          ],
        };
      }
      return { pending: [] };
    });

    render(<ComputerMiniBar standalone />);
    expect(await screen.findByTestId("computer-mini-permission-card")).toBeTruthy();
    expect(screen.getByText("computer_action")).toBeTruthy();
    expect(screen.getByText("minimize_all")).toBeTruthy();
    // Non-durable outside_workspace action must never offer Always Allow.
    expect(screen.queryByRole("button", { name: "Always" })).toBeNull();
    expect(resizeComputerFloatingBar).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith("/api/permissions/pending", {
        id: "pa_0123456789abcdef",
        decision: "allow",
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("computer-mini-permission-card")).toBeNull();
    });
  });

  it("renders pending agent question above the pill and submits answer in standalone mode", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url === "/api/agents/questions/pending") {
        return {
          pending: [
            {
              id: "q_0123456789abcdef",
              createdAt: Date.now(),
              questions: [
                {
                  question: "Which browser should I open?",
                  options: ["Chrome", "Edge"],
                },
              ],
            },
          ],
        };
      }
      return { pending: [] };
    });

    render(<ComputerMiniBar standalone />);
    expect(await screen.findByTestId("computer-mini-question-card")).toBeTruthy();
    expect(screen.getByText("Which browser should I open?")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edge" }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith("/api/agents/questions/pending", {
        id: "q_0123456789abcdef",
        answers: [
          {
            questionIndex: 0,
            question: "Which browser should I open?",
            selectedOptions: ["Edge"],
          },
        ],
      });
    });
  });
});
