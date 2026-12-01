// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProblemsPanel } from "./problems-panel";
import { useAppStore } from "@/stores/app-store";
import { apiGet } from "@/lib/api-client";

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
}));

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({
    language: "en",
    t: (key: string, params?: Record<string, unknown>) => {
      if (params?.count !== undefined) return `${key}:${params.count}`;
      if (params?.line !== undefined) return `L${params.line}:C${params.column}`;
      return key;
    },
  }),
}));

function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("ProblemsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      activeWorkspace: { id: "ws1", name: "repo", isActive: true },
      activeFileTab: "src/app.ts",
      splitEditorOpen: true,
      splitEditorFile: "src/right.ts",
      splitEditorActive: "right",
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("fetches real LSP diagnostics, filters by severity, and dispatches side-aware open-file events", async () => {
    vi.mocked(apiGet).mockResolvedValue({
      diagnostics: [
        {
          path: "src/right.ts",
          source: "typescript",
          code: 2322,
          message: "Type 'string' is not assignable to type 'number'.",
          severity: "error",
          line: 12,
          col: 5,
          endLine: 12,
          endCol: 10,
        },
        {
          path: "src/right.ts",
          source: "typescript",
          code: 6133,
          message: "'unused' is declared but its value is never read.",
          severity: "warning",
          line: 3,
          col: 7,
          endLine: 3,
          endCol: 13,
        },
      ],
      truncated: false,
      source: "typescript",
      serverAvailable: true,
      path: "src/right.ts",
    });

    const dispatched: CustomEvent[] = [];
    const listener = (e: Event) => dispatched.push(e as CustomEvent);
    window.addEventListener("hermos:open-file", listener);

    renderWithQuery(<ProblemsPanel />);

    expect(await screen.findByText(/Type 'string' is not assignable/)).toBeDefined();
    expect(screen.getByText(/'unused' is declared/)).toBeDefined();
    expect(apiGet).toHaveBeenCalledWith("/api/lsp/diagnostics", {
      query: { path: "src/right.ts" },
    });

    // Filter to errors only
    fireEvent.click(screen.getByText("problems_errors:1"));
    expect(screen.queryByText(/'unused' is declared/)).toBeNull();
    expect(screen.getByText(/Type 'string' is not assignable/)).toBeDefined();

    // Jump to error -> preserves right split pane side + line/col
    fireEvent.click(screen.getByText(/Type 'string' is not assignable/));
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].detail).toEqual({
      path: "src/right.ts",
      line: 12,
      column: 5,
      side: "right",
    });

    // Switch to workspace scope
    fireEvent.click(screen.getByText("Workspace"));
    await waitFor(() => {
      expect(apiGet).toHaveBeenCalledWith("/api/lsp/diagnostics", { query: undefined });
    });

    window.removeEventListener("hermos:open-file", listener);
  });
});
