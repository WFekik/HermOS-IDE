// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import { QuestionPromptCard, QUESTION_AUTO_TIMEOUT_MS } from "./question-prompt";
import { useAppStore, type QuestionPromptState } from "@/stores/app-store";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function makePrompt(overrides: Partial<QuestionPromptState> = {}): QuestionPromptState {
  return {
    id: "q-1",
    toolCallId: "tc-1",
    conversationId: "conv-1",
    questions: [
      {
        question: "Which database should we use?",
        options: ["PostgreSQL", "SQLite", "MySQL"],
        isMultiSelect: false,
      },
    ],
    createdAt: Date.now(),
    ...overrides,
  };
}

describe("QuestionPromptCard", () => {
  it("submits single-select and multi-select answers cleanly", async () => {
    useAppStore.setState({ language: "en" });
    const onResolve = vi.fn().mockResolvedValue(true);

    render(
      <QuestionPromptCard
        prompt={makePrompt({
          questions: [
            {
              question: "Pick features to enable",
              options: ["Auth", "Caching", "Search"],
              isMultiSelect: true,
            },
          ],
        })}
        onResolve={onResolve}
      />,
    );

    const submitBtn = screen.getByRole("button", { name: "Submit Answer" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Auth/ }));
    fireEvent.click(screen.getByRole("button", { name: /Search/ }));
    expect(submitBtn.disabled).toBe(false);

    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(onResolve).toHaveBeenCalledTimes(1);
    });
    expect(onResolve).toHaveBeenCalledWith({
      answers: [
        {
          questionIndex: 0,
          question: "Pick features to enable",
          selectedOptions: ["Auth", "Search"],
          text: undefined,
        },
      ],
      selectedOptions: ["Auth", "Search"],
      text: undefined,
    });
  });

  it("pins header and Submit Answer footer with bounded scrollable body for long multi-option lists", async () => {
    useAppStore.setState({ language: "en" });
    const onResolve = vi.fn().mockResolvedValue(true);
    const options = Array.from({ length: 18 }, (_, i) => `Option ${i + 1} with detailed description`);

    render(
      <QuestionPromptCard
        prompt={makePrompt({
          questions: [
            {
              question: "Choose a deployment target from the full list below",
              options,
              isMultiSelect: false,
            },
          ],
        })}
        onResolve={onResolve}
      />,
    );

    const card = screen.getByTestId("question-prompt-card");
    const body = screen.getByTestId("question-prompt-body");
    const footer = screen.getByTestId("question-prompt-footer");
    const submitBtn = screen.getByRole("button", { name: "Submit Answer" });

    expect(card.className).toContain("max-h-[min(52vh,420px)]");
    expect(card.className).toContain("flex-col");
    expect(body.className).toContain("flex-1");
    expect(body.className).toContain("min-h-0");
    expect(body.className).toContain("overflow-y-auto");
    expect(footer.className).toContain("shrink-0");
    expect(body.contains(submitBtn)).toBe(false);
    expect(footer.contains(submitBtn)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Option 18/ }));
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(onResolve).toHaveBeenCalledWith(
        expect.objectContaining({
          selectedOptions: ["Option 18 with detailed description"],
        }),
      );
    });
  });

  it("renders a clickable jump button to review an earlier unanswered question and supports Ctrl+Enter", async () => {
    useAppStore.setState({ language: "en" });
    const onResolve = vi.fn().mockResolvedValue(true);

    render(
      <QuestionPromptCard
        prompt={makePrompt({
          questions: [
            { question: "First question: environment?", options: ["Staging", "Prod"] },
            { question: "Second question: region?", options: ["US", "EU"] },
          ],
        })}
        onResolve={onResolve}
      />,
    );

    // Jump straight to Q2 via the step indicator without answering Q1
    fireEvent.click(screen.getByRole("button", { name: "Go to Question 2" }));
    expect(screen.getByText("Second question: region?")).toBeTruthy();

    // Answer Q2 — Submit remains disabled because Q1 is unanswered
    fireEvent.click(screen.getByRole("button", { name: /EU/ }));
    const submitBtn = screen.getByRole("button", { name: "Submit Answer" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Actionable jump button navigates back to Q1
    const reviewBtn = screen.getByRole("button", { name: "Review unanswered (Q1)" });
    fireEvent.click(reviewBtn);

    expect(screen.getByText("First question: environment?")).toBeTruthy();

    // Ctrl+1 must NOT toggle option 1, plain 1 DOES toggle option 1
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "1", ctrlKey: true });
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.keyDown(dialog, { key: "1" });
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(false);

    // Ctrl+Enter advances to Q2, then Ctrl+Enter submits when all answered
    fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true });
    expect(screen.getByText("Second question: region?")).toBeTruthy();

    fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true });
    await waitFor(() => {
      expect(onResolve).toHaveBeenCalledTimes(1);
    });
    expect(onResolve).toHaveBeenCalledWith({
      answers: [
        { questionIndex: 0, question: "First question: environment?", selectedOptions: ["Staging"], text: undefined },
        { questionIndex: 1, question: "Second question: region?", selectedOptions: ["EU"], text: undefined },
      ],
      selectedOptions: ["Staging"],
      text: undefined,
    });
  });

  it("resets submitting state when onResolve rejects or returns false so the user can retry", async () => {
    useAppStore.setState({ language: "en" });
    let rejectFirst!: (err: Error) => void;
    const onResolve = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    render(<QuestionPromptCard prompt={makePrompt()} onResolve={onResolve} />);

    fireEvent.click(screen.getByRole("button", { name: /PostgreSQL/ }));
    const submitBtn = screen.getByRole("button", { name: "Submit Answer" }) as HTMLButtonElement;

    // First attempt: pending promise keeps Submit disabled
    fireEvent.click(submitBtn);
    expect(submitBtn.disabled).toBe(true);

    // Rejecting resets submitting so Submit is clickable again
    await act(async () => {
      rejectFirst(new Error("Network error"));
    });
    expect(submitBtn.disabled).toBe(false);

    // Second attempt: returning false (store transient error) resets submitting too
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(onResolve).toHaveBeenCalledTimes(2);
      expect(submitBtn.disabled).toBe(false);
    });

    // Third attempt: succeeds
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(onResolve).toHaveBeenCalledTimes(3);
    });
  });

  it("handles ISO string createdAt safely without NaN and auto-resolves on timeout", async () => {
    vi.useFakeTimers();
    useAppStore.setState({ language: "en" });
    const onResolve = vi.fn().mockResolvedValue(true);

    render(
      <QuestionPromptCard
        prompt={makePrompt({
          createdAt: new Date(Date.now()).toISOString() as unknown as number,
        })}
        onResolve={onResolve}
      />,
    );

    expect(screen.queryByText(/NaN/)).toBeNull();
    expect(screen.getByText("5:00")).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(QUESTION_AUTO_TIMEOUT_MS + 1000);
    });

    expect(onResolve).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "User did not answer within timeout. Proceed using best judgment.",
      }),
    );
  });

  it("never permanently locks Submit when hidden/revealed by Activity or if card remains mounted after resolve", async () => {
    vi.useFakeTimers();
    useAppStore.setState({ language: "en" });
    let rejectFirst!: (err: Error) => void;
    const onResolve = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true);

    const ActivityComp = (React as unknown as {
      Activity?: React.ComponentType<{ mode: "visible" | "hidden"; children: React.ReactNode }>;
    }).Activity;

    if (ActivityComp) {
      const { rerender } = render(
        <ActivityComp mode="visible">
          <QuestionPromptCard prompt={makePrompt()} onResolve={onResolve} />
        </ActivityComp>,
      );

      fireEvent.click(screen.getByRole("button", { name: /PostgreSQL/ }));
      const submitBtn = screen.getByRole("button", { name: "Submit Answer" }) as HTMLButtonElement;
      fireEvent.click(submitBtn);
      expect(submitBtn.disabled).toBe(true);

      // Hide via React.Activity while submit promise is still pending, then reject & reveal
      rerender(
        <ActivityComp mode="hidden">
          <QuestionPromptCard prompt={makePrompt()} onResolve={onResolve} />
        </ActivityComp>,
      );
      await act(async () => {
        rejectFirst(new Error("Offline"));
      });
      rerender(
        <ActivityComp mode="visible">
          <QuestionPromptCard prompt={makePrompt()} onResolve={onResolve} />
        </ActivityComp>,
      );

      const revealedBtn = screen.getByRole("button", { name: "Submit Answer" }) as HTMLButtonElement;
      expect(revealedBtn.disabled).toBe(false);

      // Even if onResolve returns true without unmounting the card, fallback timer unlocks Submit
      fireEvent.click(revealedBtn);
      await act(async () => {
        await Promise.resolve();
      });
      expect(onResolve).toHaveBeenCalledTimes(2);
      await act(async () => {
        vi.advanceTimersByTime(450);
      });
      expect(revealedBtn.disabled).toBe(false);

      fireEvent.click(revealedBtn);
      await act(async () => {
        await Promise.resolve();
      });
      expect(onResolve).toHaveBeenCalledTimes(3);
    } else {
      render(<QuestionPromptCard prompt={makePrompt()} onResolve={onResolve} />);
      fireEvent.click(screen.getByRole("button", { name: /PostgreSQL/ }));
      const submitBtn = screen.getByRole("button", { name: "Submit Answer" }) as HTMLButtonElement;
      fireEvent.click(submitBtn);
      await act(async () => {
        rejectFirst(new Error("Offline"));
      });
      expect(submitBtn.disabled).toBe(false);
    }
  });

  it("ignores whitespace-only options so Submit stays disabled until a valid answer is provided", () => {
    useAppStore.setState({ language: "en" });
    const onResolve = vi.fn().mockResolvedValue(true);

    render(
      <QuestionPromptCard
        prompt={makePrompt({
          questions: [{ question: "Provide details", options: ["   ", ""] }],
        })}
        onResolve={onResolve}
      />,
    );

    const submitBtn = screen.getByRole("button", { name: "Submit Answer" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /^1$/ })).toBeNull();

    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "Custom input" } });
    expect(submitBtn.disabled).toBe(false);
  });
});
