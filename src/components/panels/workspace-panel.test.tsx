// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WorkspacePanel } from "./workspace-panel";
import { useAppStore } from "@/stores/app-store";
import { createDockTabForPanel, fileDockTabId, panelDockTabId } from "@/lib/dock-tabs";

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({
    language: "en",
    t: (k: string, opts?: Record<string, unknown>) =>
      opts && "count" in opts ? `${k}:${opts.count}` : k,
  }),
}));

vi.mock("@/hooks/use-is-desktop", () => ({
  useIsDesktop: () => false,
}));

vi.mock("@/lib/watch-client", () => ({
  subscribeWatch: vi.fn(() => () => {}),
}));

vi.mock("@/components/workspace/file-tree", () => ({
  FileTree: ({
    tree,
    onSelectFile,
    onRename,
  }: {
    tree: Array<{ path: string; name: string; type: string }>;
    onSelectFile: (p: string) => void;
    onRename?: (from: string, to: string) => Promise<void>;
  }) => (
    <div data-testid="mock-file-tree">
      {tree.map((node) => (
        <button
          key={node.path}
          type="button"
          onClick={() => onSelectFile(node.path)}
        >
          {node.path}
        </button>
      ))}
      {onRename && (
        <button type="button" onClick={() => void onRename("README.md", "GUIDE.md")}>
          rename-readme
        </button>
      )}
    </div>
  ),
}));

vi.mock("@/components/workspace/file-editor", () => ({
  FileEditor: ({ path }: { path: string | null }) => (
    <div data-testid="mock-file-editor" data-editor-path={path ?? ""}>
      editing:{path}
    </div>
  ),
}));

vi.mock("@/components/workspace/command-bar", () => ({
  CommandBar: () => <div data-testid="mock-command-bar" />,
}));

vi.mock("@/components/workspace/open-folder-dialog", () => ({
  OpenFolderDialog: () => null,
}));

vi.mock("@/components/workspace/types", async () => {
  const actual = await vi.importActual<typeof import("@/components/workspace/types")>(
    "@/components/workspace/types",
  );
  return {
    ...actual,
    fetchWorkspaceInfo: vi.fn().mockResolvedValue({
      id: "ws-1",
      name: "walid",
      rootDir: "/ws/walid",
      isDefault: false,
    }),
    fetchTree: vi.fn().mockResolvedValue({
      tree: [
        { name: "README.md", path: "README.md", type: "file" },
        { name: "tsconfig.app.json", path: "tsconfig.app.json", type: "file" },
      ],
    }),
    fetchFile: vi.fn().mockResolvedValue({
      path: "tsconfig.app.json",
      content: "{}\n",
      size: 3,
      truncated: false,
    }),
    listWorkspaces: vi.fn().mockResolvedValue([]),
    renamePath: vi.fn().mockResolvedValue({ from: "README.md", to: "GUIDE.md" }),
  };
});

function renderWithClient(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>{ui}</TooltipProvider>
    </QueryClientProvider>,
  );
}

describe("WorkspacePanel dock mode layout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      activeWorkspace: { id: "ws-1", name: "walid", rootDir: "/ws/walid", isDefault: false },
      openFiles: ["README.md"],
      activeFileTab: "README.md",
      dirtyFileTabs: [],
      splitEditorOpen: false,
      splitEditorFile: null,
      splitEditorActive: "left",
      openDockTabs: [createDockTabForPanel("files")],
      activeDockTabId: panelDockTabId("files"),
      rightPanelTab: "files",
      rightPanelOpen: true,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("shows only the full-height FileTree in Explorer mode (dockFilePath=null) and opens a Dock tab when choosing a file", async () => {
    renderWithClient(<WorkspacePanel dockFilePath={null} />);

    await waitFor(() => expect(screen.getByTestId("mock-file-tree")).toBeTruthy());
    expect(screen.getByText("walid")).toBeTruthy();
    expect(screen.getByRole("button", { name: "new_file" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "hide_file_tree" })).toBeNull();
    expect(screen.queryByTestId("mock-file-editor")).toBeNull();
    expect(screen.queryByTestId("mock-command-bar")).toBeNull();
    expect(screen.queryByRole("tablist", { name: "open_files" })).toBeNull();

    // Choosing a file from the explorer opens a dedicated file Dock tab and focuses it
    const fileBtn = await screen.findByRole("button", { name: "tsconfig.app.json" });
    fireEvent.click(fileBtn);

    await waitFor(() => {
      const state = useAppStore.getState();
      expect(state.activeDockTabId).toBe(fileDockTabId("tsconfig.app.json"));
      expect(state.openDockTabs.some((t) => t.id === fileDockTabId("tsconfig.app.json"))).toBe(true);
    });
  });

  it("shows only the focused FileEditor without workspace chrome, FileTree, inner FileTabBar, or CommandBar in single-file mode", async () => {
    renderWithClient(<WorkspacePanel dockFilePath="tsconfig.app.json" />);

    await waitFor(() => {
      const editor = screen.getByTestId("mock-file-editor");
      expect(editor.getAttribute("data-editor-path")).toBe("tsconfig.app.json");
    });
    expect(screen.queryByTestId("mock-file-tree")).toBeNull();
    expect(screen.queryByTestId("mock-command-bar")).toBeNull();
    expect(screen.queryByRole("tablist", { name: "open_files" })).toBeNull();
    expect(screen.queryByText("walid")).toBeNull();
    expect(screen.queryByRole("button", { name: "new_file" })).toBeNull();
  });

  it("routes hermos:open-file events into dedicated Dock tabs", async () => {
    renderWithClient(<WorkspacePanel dockFilePath={null} />);

    act(() => {
      window.dispatchEvent(
        new CustomEvent("hermos:open-file", { detail: { path: "src/index.ts", line: 12 } }),
      );
    });

    await waitFor(() => {
      const state = useAppStore.getState();
      expect(state.activeDockTabId).toBe(fileDockTabId("src/index.ts"));
      expect(state.openDockTabs.some((t) => t.filePath === "src/index.ts")).toBe(true);
    });
  });

  it("updates splitEditorFile when the right-split file is renamed", async () => {
    useAppStore.setState({ splitEditorOpen: true, splitEditorFile: "README.md" });
    renderWithClient(<WorkspacePanel dockFilePath={null} />);

    const renameBtn = await screen.findByRole("button", { name: "rename-readme" });
    fireEvent.click(renameBtn);

    await waitFor(() => {
      expect(useAppStore.getState().splitEditorFile).toBe("GUIDE.md");
    });
  });

  it("defers listWorkspaces until Open Folder is triggered and avoids initial-mount query invalidation", async () => {
    const types = await import("@/components/workspace/types");
    renderWithClient(<WorkspacePanel dockFilePath={null} />);

    await screen.findByRole("button", { name: "tsconfig.app.json" });
    expect(types.listWorkspaces).not.toHaveBeenCalled();
    expect(types.fetchTree).toHaveBeenCalledTimes(1);
  });
});
