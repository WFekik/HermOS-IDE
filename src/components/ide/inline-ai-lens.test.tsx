// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { InlineAiLens } from "./inline-ai-lens";
import { apiPost } from "@/lib/api-client";

vi.mock("@/lib/api-client", () => ({
  apiPost: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({
    language: "en",
    t: (k: string) => k,
  }),
}));

vi.mock("@/components/ide/diff-viewer", () => ({
  DiffViewer: ({ oldContent, newContent }: { oldContent: string; newContent: string }) => (
    <div data-testid="diff-viewer">
      {oldContent} -&gt; {newContent}
    </div>
  ),
}));

describe("InlineAiLens", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("sends selection bounds, renders DiffViewer, and passes modified code on Accept", async () => {
    vi.mocked(apiPost).mockResolvedValue({
      ok: true,
      modifiedCode: "const x = 42;",
    });
    const onAccept = vi.fn();
    const onClose = vi.fn();

    render(
      <InlineAiLens
        path="src/math.ts"
        selectedCode="const x = 1;"
        fullContent={"// header\nconst x = 1;\n// footer"}
        startLine={2}
        endLine={2}
        onAccept={onAccept}
        onClose={onClose}
      />,
    );

    expect(screen.getByText("L2-L2")).toBeDefined();
    fireEvent.change(screen.getByPlaceholderText("inline_ai_placeholder"), {
      target: { value: "change to 42" },
    });
    fireEvent.click(screen.getByRole("button", { name: /edit/i }));

    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith("/api/workspace/inline-edit", {
        path: "src/math.ts",
        instruction: "change to 42",
        code: "const x = 1;",
        fullContent: "// header\nconst x = 1;\n// footer",
        startLine: 2,
        endLine: 2,
      });
    });

    expect(await screen.findByTestId("diff-viewer")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /accept/i }));
    expect(onAccept).toHaveBeenCalledWith("const x = 42;");
    expect(onClose).toHaveBeenCalled();
  });

  it("surfaces inline-edit HTTP errors in an alert", async () => {
    vi.mocked(apiPost).mockRejectedValue(new Error("AI provider quota exceeded"));

    render(
      <InlineAiLens
        path="src/math.ts"
        selectedCode="const x = 1;"
        onAccept={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText("inline_ai_placeholder"), {
      target: { value: "refactor" },
    });
    fireEvent.click(screen.getByRole("button", { name: /edit/i }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("AI provider quota exceeded");
  });
});
