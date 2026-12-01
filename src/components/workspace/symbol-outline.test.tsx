// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SymbolOutline } from "./symbol-outline";
import { useAppStore } from "@/stores/app-store";
import { apiGet } from "@/lib/api-client";

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({ t: (k: string) => k, language: "en" }),
}));

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
  ApiRequestError: class ApiRequestError extends Error {
    status = 500;
  },
}));

describe("SymbolOutline", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      activeWorkspace: { id: "ws-1", name: "demo", rootDir: "/demo", isActive: true },
      activeFileTab: "src/index.ts",
      splitEditorOpen: false,
      splitEditorFile: null,
      splitEditorActive: "left",
      editorCursor: { line: 14, col: 3 },
    });
  });

  afterEach(cleanup);

  it("highlights the symbol at editorCursor.line and shows an empty-filter message on 0 matches", async () => {
    vi.mocked(apiGet).mockResolvedValue({
      path: "src/index.ts",
      language: "typescript",
      engine: "ts",
      symbols: [
        { name: "alpha", kind: "function", line: 3 },
        { name: "beta", kind: "function", line: 12 },
      ],
      tree: [
        { name: "alpha", kind: "function", line: 3, col: 1, endLine: 9, endCol: 1 },
        { name: "beta", kind: "function", line: 12, col: 1, endLine: 20, endCol: 1 },
      ],
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <SymbolOutline />
      </QueryClientProvider>,
    );

    const betaBtn = await screen.findByRole("button", { name: /beta/i });
    expect(betaBtn.getAttribute("aria-current")).toBe("location");
    const alphaBtn = screen.getByRole("button", { name: /alpha/i });
    expect(alphaBtn.getAttribute("aria-current")).toBeNull();

    const filterInput = screen.getByPlaceholderText("Filter symbols…");
    fireEvent.change(filterInput, { target: { value: "doesNotExist" } });

    await waitFor(() => {
      expect(screen.getByText("No matching symbols")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "clear_search" }));
    expect(await screen.findByRole("button", { name: /beta/i })).toBeTruthy();
  });
});
