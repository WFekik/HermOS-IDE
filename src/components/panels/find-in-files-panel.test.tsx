// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { FindInFilesPanel } from "./find-in-files-panel";
import { useAppStore } from "@/stores/app-store";
import { apiGet } from "@/lib/api-client";

const stableT = (k: string) => k;
vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({ t: stableT }),
}));

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
  ApiRequestError: class ApiRequestError extends Error {
    status = 500;
  },
}));

describe("FindInFilesPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({ findInFilesOpen: true });
  });

  afterEach(() => {
    cleanup();
  });

  it("greps workspace matches and dispatches hermos:open-file when clicking a match", async () => {
    vi.mocked(apiGet).mockResolvedValue({
      query: "needle",
      workspace: { name: "demo" },
      matches: [
        {
          path: "src/app.ts",
          line: 14,
          column: 7,
          preview: "const needle = true;",
          matchStart: 6,
          matchEnd: 12,
        },
      ],
    });

    const openedEvents: Array<{ path: string; line?: number; column?: number }> = [];
    const listener = (e: Event) => {
      openedEvents.push((e as CustomEvent<{ path: string; line?: number; column?: number }>).detail);
    };
    window.addEventListener("hermos:open-file", listener);

    try {
      render(<FindInFilesPanel />);
      const input = screen.getByLabelText("search_query_aria");
      fireEvent.change(input, { target: { value: "needle" } });

      const matchBtn = await screen.findByLabelText("open_at_line", {}, { timeout: 3000 });
      fireEvent.click(matchBtn);

      await waitFor(() => {
        expect(openedEvents).toContainEqual({ path: "src/app.ts", line: 14, column: 7 });
      });
    } finally {
      window.removeEventListener("hermos:open-file", listener);
    }
  });
});
