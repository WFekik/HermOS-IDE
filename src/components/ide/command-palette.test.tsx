// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { CommandPalette, invalidateCommandPaletteTreeCache } from "./command-palette";
import { useAppStore } from "@/stores/app-store";

const apiGetMock = vi.fn();

vi.mock("@/lib/api-client", () => ({
  apiGet: (...args: unknown[]) => apiGetMock(...args),
  ApiRequestError: class ApiRequestError extends Error {},
}));

vi.mock("@/components/theme/theme-provider", () => ({
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    setTheme: vi.fn(),
  }),
}));

vi.mock("@/components/panels/right-panel", () => ({
  RIGHT_PANEL_TABS: [
    { value: "files", label: "Files", icon: () => null },
  ],
}));

describe("CommandPalette & SymbolsGroup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateCommandPaletteTreeCache();
    Element.prototype.scrollIntoView = vi.fn();
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    apiGetMock.mockImplementation(async (url: string, opts?: { query?: { path?: string } }) => {
      if (url === "/api/workspace/symbols") {
        if (opts?.query?.path === "src/split.ts") {
          return {
            symbols: [{ name: "splitHelper", kind: "function", line: 42 }],
          };
        }
        return {
          symbols: [
            { name: "IdeShell", kind: "function", line: 101 },
            { name: "ChatPeekDrawer", kind: "function", line: 958 },
          ],
        };
      }
      if (url === "/api/workspace/tree") {
        return {
          workspace: { id: "ws-1", name: "HermOS" },
          tree: [{ name: "src/app.ts", path: "src/app.ts", type: "file" }],
        };
      }
      return {};
    });

    useAppStore.setState({
      language: "en",
      commandOpen: true,
      activeFileTab: "src/components/ide/ide-shell.tsx",
      splitEditorOpen: false,
      splitEditorFile: null,
      splitEditorActive: "left",
      rightPanelTab: "browser",
      conversations: [],
      recentCommands: [],
    });
  });

  afterEach(cleanup);

  it("renders DialogTitle inside DialogContent with accessible dialog role", async () => {
    render(<CommandPalette />);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeTruthy();
    expect(screen.getByText("Command Palette")).toBeTruthy();
    expect(dialog.contains(screen.getByText("Command Palette"))).toBe(true);
  });

  it("loads SymbolsGroup for the active file, filters @ queries, and jumps to line on select", async () => {
    const openFileEvents: Array<{ path: string; line?: number }> = [];
    const listener = (ev: Event) => {
      openFileEvents.push((ev as CustomEvent<{ path: string; line?: number }>).detail);
    };
    window.addEventListener("hermos:open-file", listener);

    try {
      render(<CommandPalette />);

      await waitFor(() => {
        expect(apiGetMock).toHaveBeenCalledWith("/api/workspace/symbols", {
          query: { path: "src/components/ide/ide-shell.tsx" },
        });
      });

      expect(await screen.findByText("IdeShell")).toBeTruthy();
      expect(screen.getByText(":101")).toBeTruthy();

      const input = screen.getByPlaceholderText(/Type a command/i);
      fireEvent.change(input, { target: { value: "@ChatPeek" } });

      let chatPeekOption: HTMLElement | undefined;
      await waitFor(() => {
        const options = screen.getAllByRole("option");
        chatPeekOption = options.find((el) => el.textContent?.includes("ChatPeekDrawer"));
        expect(chatPeekOption).toBeTruthy();
        expect(options.some((el) => el.textContent?.includes("IdeShell"))).toBe(false);
      });

      fireEvent.click(chatPeekOption!);

      expect(useAppStore.getState().rightPanelTab).toBe("files");
      expect(useAppStore.getState().commandOpen).toBe(false);
      expect(openFileEvents).toContainEqual({
        path: "src/components/ide/ide-shell.tsx",
        line: 958,
      });
    } finally {
      window.removeEventListener("hermos:open-file", listener);
    }
  });

  it("targets splitEditorFile when split editor is open with right pane active", async () => {
    useAppStore.setState({
      splitEditorOpen: true,
      splitEditorFile: "src/split.ts",
      splitEditorActive: "right",
    });

    render(<CommandPalette />);

    await waitFor(() => {
      expect(apiGetMock).toHaveBeenCalledWith("/api/workspace/symbols", {
        query: { path: "src/split.ts" },
      });
    });
    expect(await screen.findByText("splitHelper")).toBeTruthy();
    expect(screen.getByText(":42")).toBeTruthy();
  });
});
