// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { FileEditor } from "@/components/workspace/file-editor";
import { ApiRequestError } from "@/lib/api-client";

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({
    language: "en",
    t: (k: string) => k,
  }),
}));

vi.mock("@/lib/watch-client", () => ({
  subscribeWatch: vi.fn(() => () => {}),
}));

vi.mock("@/lib/api-client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api-client")>("@/lib/api-client");
  return {
    ...actual,
    apiGet: vi.fn().mockResolvedValue({
      diagnostics: [],
      source: "none",
      serverAvailable: false,
      truncated: false,
      path: null,
    }),
    apiPost: vi.fn().mockResolvedValue({
      diagnostics: [],
      source: "none",
      serverAvailable: false,
      truncated: false,
      path: null,
    }),
    apiDelete: vi.fn().mockResolvedValue({ ok: true }),
  };
});

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: () => number }) => ({
    getTotalSize: () => count * estimateSize(),
    getVirtualItems: () =>
      Array.from({ length: Math.min(count, 50) }, (_, index) => ({
        key: index,
        index,
        start: index * estimateSize(),
        size: estimateSize(),
      })),
    scrollToIndex: vi.fn(),
  }),
}));

describe("FileEditor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("blocks direct editing on truncated files until onLoadFull is clicked, preventing partial-file data loss", () => {
    const onLoadFull = vi.fn();
    render(
      <FileEditor
        path="src/big.ts"
        file={{
          path: "src/big.ts",
          content: "line1\nline2",
          size: 700_000,
          truncated: true,
          startLine: 1,
          endLine: 2,
          totalLines: 5000,
        }}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onSave={vi.fn()}
        onLoadFull={onLoadFull}
        range={null}
        onLoadRange={vi.fn()}
        onLoadDefault={vi.fn()}
      />,
    );

    expect(screen.getByText(/Partial view \(lines 1–2 of 5000\)/i)).toBeDefined();
    const textarea = screen.getByRole("textbox", { name: "edit_file_contents" }) as HTMLTextAreaElement;
    expect(textarea.readOnly).toBe(true);

    const loadFullBtn = screen.getByRole("button", { name: /Load full file/i });
    fireEvent.click(loadFullBtn);
    expect(onLoadFull).toHaveBeenCalledTimes(1);
  });

  it("keeps syntax highlighting rendered while scrolling instead of flashing plain text", async () => {
    const content = Array.from(
      { length: 300 },
      (_, i) => `const line${i} = ${i};`,
    ).join("\n");

    render(
      <FileEditor
        path="src/large.ts"
        file={{
          path: "src/large.ts",
          content,
          size: content.length,
          truncated: false,
        }}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onSave={vi.fn()}
        range={null}
        onLoadFull={vi.fn()}
        onLoadRange={vi.fn()}
        onLoadDefault={vi.fn()}
      />,
    );

    const scroller = document.querySelector('[data-code-scroller="true"]') as HTMLElement;
    expect(scroller).not.toBeNull();
    const hasColoredKeyword = () =>
      Array.from(document.querySelectorAll("span")).some(
        (span) =>
          span.textContent === "const" &&
          (span.getAttribute("style") ?? "").includes("color:"),
      );
    expect(hasColoredKeyword()).toBe(true);

    await act(async () => {
      for (let i = 0; i < 4; i++) {
        fireEvent.scroll(scroller);
        await new Promise<void>((resolve) => {
          if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(() => resolve());
          } else {
            setTimeout(resolve, 20);
          }
        });
      }
    });

    expect(hasColoredKeyword()).toBe(true);
  });

  it("sends optimistic concurrency hash/mtimeMs on save and shows conflict banner on HTTP 409", async () => {
    const onSave = vi.fn().mockRejectedValue(
      new ApiRequestError("File modified on disk", "CONFLICT", 409),
    );
    const onExternalChange = vi.fn();

    render(
      <FileEditor
        path="src/file.ts"
        file={{
          path: "src/file.ts",
          content: "const a = 1;",
          size: 12,
          truncated: false,
          hash: "hash-123",
          mtimeMs: 1700000000,
        }}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onSave={onSave}
        onExternalChange={onExternalChange}
        range={null}
        onLoadFull={vi.fn()}
        onLoadRange={vi.fn()}
        onLoadDefault={vi.fn()}
      />,
    );

    const textarea = screen.getByRole("textbox", { name: "edit_file_contents" }) as HTMLTextAreaElement;
    expect(textarea.readOnly).toBe(false);
    fireEvent.change(textarea, { target: { value: "const a = 2;" } });

    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith("src/file.ts", "const a = 2;", {
        expectedHash: "hash-123",
        expectedMtimeMs: 1700000000,
      });
    });

    expect(await screen.findByText(/Save conflict: file changed on disk/i)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /Reload from disk/i }));
    expect(onExternalChange).toHaveBeenCalledTimes(1);
  });

  it("renders BreadcrumbBar inline inside a single compact header toolbar without a second path row", () => {
    render(
      <FileEditor
        path="src/app/file.ts"
        file={{
          path: "src/app/file.ts",
          content: "const x = 1;",
          size: 12,
          truncated: false,
        }}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onSave={vi.fn()}
        range={null}
        onLoadFull={vi.fn()}
        onLoadRange={vi.fn()}
        onLoadDefault={vi.fn()}
      />,
    );

    const navs = screen.getAllByRole("navigation", { name: "file_path" });
    expect(navs).toHaveLength(1);
    expect(screen.getByText("file.ts")).toBeDefined();
  });

  it("keeps visible edited text after autosave even before file.content prop updates", async () => {
    vi.useFakeTimers();
    try {
      const onAutosave = vi.fn().mockResolvedValue({
        path: "src/auto.ts",
        hash: "hash-2",
        mtimeMs: 1700000100,
      });

      render(
        <FileEditor
          path="src/auto.ts"
          file={{
            path: "src/auto.ts",
            content: "const v = 1;",
            size: 12,
            truncated: false,
            hash: "hash-1",
            mtimeMs: 1700000000,
          }}
          loading={false}
          error={null}
          range={null}
          onSave={vi.fn()}
          onAutosave={onAutosave}
          onLoadFull={vi.fn()}
          onLoadRange={vi.fn()}
          onLoadDefault={vi.fn()}
        />,
      );

      const textarea = screen.getByRole("textbox", { name: "edit_file_contents" }) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: "const v = 42;" } });
      expect(textarea.value).toBe("const v = 42;");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });

      expect(onAutosave).toHaveBeenCalledWith("src/auto.ts", "const v = 42;", {
        expectedHash: "hash-1",
        expectedMtimeMs: 1700000000,
      });
      expect(textarea.value).toBe("const v = 42;");
      expect(screen.queryByRole("button", { name: /save/i })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
