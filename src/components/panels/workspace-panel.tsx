"use client";

import * as React from "react";
import {
  useQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Folder,
  FolderOpen,
  FilePlus,
  FolderPlus,
  RefreshCw,
  Loader2,
  FileText,
  Folder as FolderIcon,
  X,
  Columns2,
  Search,
  FileCode,
  Braces,
  FileImage,
  FileCog,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
} from "@/components/ui/resizable";
import { FileTree } from "@/components/workspace/file-tree";
import {
  FileEditor,
  type FileRange,
  type EditorSide,
} from "@/components/workspace/file-editor";
import { OpenFolderDialog } from "@/components/workspace/open-folder-dialog";
import { CommandBar } from "@/components/workspace/command-bar";
import {
  workspaceKeys,
  fetchWorkspaceInfo,
  fetchTree,
  fetchFile,
  fetchFileRange,
  fetchFullFile,
  putFile,
  autosaveFile,
  createFile,
  deleteFile,
  renamePath,
  openWorkspace,
  listWorkspaces,
  joinPath,
  baseName,
  type FileNode,
  type WorkspaceFile,
  type SaveFileOptions,
  type WriteResponse,
} from "@/components/workspace/types";
import { useAppStore } from "@/stores/app-store";
import { useIsDesktop } from "@/hooks/use-is-desktop";
import { ApiRequestError } from "@/lib/api-client";
import { fetchWithInstanceToken } from "@/lib/instance-token";
import { subscribeWatch } from "@/lib/watch-client";
import { cn } from "@/lib/utils";
import { pickFolder } from "@/lib/tauri";
import { useTranslation } from "@/hooks/use-translation";

// WorkspacePanel — exported entry point.
//
// Uses the global QueryClient from <Providers> so cache persists across tab
// switches instead of refetching the entire tree on every mount.

const EMPTY_TREE: FileNode[] = [];

export interface WorkspacePanelProps {
  /**
   * When `null`: dedicated Explorer view (`Files` dock tab) — full-height file tree only.
   * When a non-empty string: dedicated Single-File Editor view (`file:` dock tab) — full-height editor only.
   * When `undefined`: standalone split view with inline CommandBar.
   */
  dockFilePath?: string | null;
}

export function WorkspacePanel({ dockFilePath }: WorkspacePanelProps = {}) {
  return <WorkspacePanelInner dockFilePath={dockFilePath} />;
}

function WorkspacePanelInner({ dockFilePath }: WorkspacePanelProps) {
  const isExplorerDock = dockFilePath === null;
  const isSingleFileDock =
    typeof dockFilePath === "string" && dockFilePath.length > 0;
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const isDesktop = useIsDesktop();

  const openFiles = useAppStore((s) => s.openFiles);
  const activeFileTab = useAppStore((s) => s.activeFileTab);
  const openFileTab = useAppStore((s) => s.openFileTab);
  const openFileDockTab = useAppStore((s) => s.openFileDockTab);
  const closeFileTab = useAppStore((s) => s.closeFileTab);
  const closeDockTab = useAppStore((s) => s.closeDockTab);
  const setActiveFileTab = useAppStore((s) => s.setActiveFileTab);

  const splitEditorOpen = useAppStore((s) => s.splitEditorOpen);
  const splitEditorFile = useAppStore((s) => s.splitEditorFile);
  const splitEditorActive = useAppStore((s) => s.splitEditorActive);
  const setSplitEditorFile = useAppStore((s) => s.setSplitEditorFile);
  const setSplitEditorActive = useAppStore((s) => s.setSplitEditorActive);
  const setSplitEditorOpen = useAppStore((s) => s.setSplitEditorOpen);
  const setRightPanelTab = useAppStore((s) => s.setRightPanelTab);

  const gitStatus = useAppStore((s) => s.gitStatus);
  const refreshGitStatus = useAppStore((s) => s.refreshGitStatus);
  const refreshWorkspaces = useAppStore((s) => s.refreshWorkspaces);
  const switchWorkspace = useAppStore((s) => s.switchWorkspace);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);

  const [treeCollapsed, setTreeCollapsed] = React.useState(false);
  const [openFolderOpen, setOpenFolderOpen] = React.useState(false);

  const workspaceQuery = useQuery({
    queryKey: workspaceKeys.info,
    queryFn: fetchWorkspaceInfo,
  });

  const treeQuery = useQuery({
    queryKey: workspaceKeys.tree,
    queryFn: fetchTree,
    enabled: !!workspaceQuery.data && (!isSingleFileDock || splitEditorOpen),
  });

  const listQuery = useQuery({
    queryKey: workspaceKeys.list,
    queryFn: listWorkspaces,
    enabled: openFolderOpen,
  });

  const [expanded, setExpanded] = React.useState<Set<string>>(
    () => new Set<string>(),
  );
  const [createOpen, setCreateOpen] = React.useState<{
    type: "file" | "dir";
    dir: string;
  } | null>(null);

  // Handle "Open Folder" — uses native OS dialog in desktop mode
  async function handleOpenNativeFolder() {
    if (!isDesktop) {
      setOpenFolderOpen(true);
      return;
    }
    try {
      const selected = await pickFolder();
      if (selected && typeof selected === "string") {
        const res = await fetchWithInstanceToken("/api/workspace/from-folder", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: selected }),
        });
        if (res.ok) {
          const data = await res.json();
          const wsData = data.workspace ?? data;
          if (wsData?.id) {
            // switchWorkspace returns false on any non-404/405 failure —
            // sync the store's workspace list so the UI still converges.
            const switched = await switchWorkspace(wsData.id, wsData.name);
            if (!switched) void refreshWorkspaces();
          } else {
            void refreshWorkspaces();
          }
          void refreshGitStatus();
          void queryClient.invalidateQueries({ queryKey: workspaceKeys.list });
          void queryClient.invalidateQueries({ queryKey: workspaceKeys.info });
          void queryClient.invalidateQueries({ queryKey: workspaceKeys.tree });
          toast.success(
            t("folder_opened_name", { name: wsData.name ?? selected }),
          );
        } else {
          toast.error(t("open_folder_as_workspace_failed"));
        }
      }
    } catch (err) {
      console.error("Native folder dialog error:", err);
    }
  }

  // Use the store's activeWorkspace (updated immediately on project switch)
  // as the source of truth. Falls back to the React Query result on first load.
  const ws = activeWorkspace ?? workspaceQuery.data ?? null;
  const hasWs = !!ws;

  // Auto-expand the root directory once when the tree first loads.
  const didAutoExpand = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (
      ws &&
      treeQuery.data &&
      didAutoExpand.current !== ws.id &&
      expanded.size === 0
    ) {
      didAutoExpand.current = ws.id;
      const topDirs = treeQuery.data.tree
        .filter((n) => n.type === "dir")
        .map((n) => n.path);
      if (topDirs.length > 0) {
        setExpanded(new Set(topDirs));
      }
    }
  }, [ws, treeQuery.data, expanded.size]);

  // Invalidate tree/file queries only when switching from one workspace to another
  // (never on initial mount/hydration).
  const prevWsIdRef = React.useRef<string | null | undefined>(ws?.id);
  React.useEffect(() => {
    const prevId = prevWsIdRef.current;
    prevWsIdRef.current = ws?.id;
    if (!prevId || !ws?.id || prevId === ws.id) return;
    setExpanded(new Set());
    didAutoExpand.current = null;
    void queryClient.invalidateQueries({ queryKey: workspaceKeys.tree });
    void queryClient.invalidateQueries({ queryKey: workspaceKeys.list });
    void queryClient.invalidateQueries({ queryKey: ["workspace", "file"] });
  }, [ws?.id, queryClient]);

  // Real-time file-watch listener (shared multiplexed SSE client — see
  // @/lib/watch-client) to synchronize the file tree & git status. Events
  // are debounced (500ms) so rapid file churn (npm install, git checkout,
  // etc.) triggers at most one refresh cycle, not hundreds per second.
  React.useEffect(() => {
    if (typeof window === "undefined" || !hasWs) return;
    if (typeof EventSource === "undefined") return;

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleRefresh = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void queryClient.invalidateQueries({ queryKey: workspaceKeys.tree });
        void queryClient.invalidateQueries({ queryKey: workspaceKeys.lspDiagnostics() });
        void queryClient.invalidateQueries({ queryKey: ["workspace", "symbols"] });
        void refreshGitStatus();
      }, 500);
    };

    const unsubscribe = subscribeWatch("/api/workspace/watch", () => {
      scheduleRefresh();
    });

    return () => {
      unsubscribe();
      if (debounceTimer) clearTimeout(debounceTimer);
    };
  }, [hasWs, queryClient, refreshGitStatus]);

  const [pendingOpenJump, setPendingOpenJump] = React.useState<{
    path: string;
    line: number;
    column?: number;
    side: EditorSide;
    seq: number;
  } | null>(null);

  React.useEffect(() => {
    const handler = (e: Event) => {
      const detail = (
        e as CustomEvent<{
          path: string;
          side?: "left" | "right";
          line?: number;
          column?: number;
        }>
      ).detail;
      if (!detail?.path) return;
      const s = useAppStore.getState();
      const targetRight =
        s.splitEditorOpen &&
        (detail.side === "right" ||
          (detail.side === undefined && s.splitEditorActive === "right"));
      const targetSide: EditorSide = targetRight ? "right" : "left";

      if (targetRight) {
        s.setSplitEditorFile(detail.path);
      } else {
        openFileDockTab(detail.path);
      }
      if (
        typeof detail.line === "number" &&
        Number.isFinite(detail.line) &&
        detail.line >= 1
      ) {
        const line = Math.floor(detail.line);
        const column =
          typeof detail.column === "number" &&
          Number.isFinite(detail.column) &&
          detail.column >= 1
            ? Math.floor(detail.column)
            : undefined;
        setPendingOpenJump({
          path: detail.path,
          line,
          column,
          side: targetSide,
          seq: Date.now(),
        });
      }
    };
    window.addEventListener("hermos:open-file", handler as EventListener);
    return () => {
      window.removeEventListener("hermos:open-file", handler as EventListener);
    };
  }, [openFileDockTab]);

  // Listen for `hermos:open-folder` events from the breadcrumb bar —
  // expand the clicked directory in the file tree and switch to the
  // Files tab so the user can see the expanded directory.
  React.useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (!detail || typeof detail !== "string") return;
      setRightPanelTab("files");
      // Expand the directory itself and every ancestor so it's visible.
      setExpanded((prev) => {
        const next = new Set(prev);
        const parts = detail.split("/").filter(Boolean);
        let acc = "";
        for (const p of parts) {
          acc = acc ? `${acc}/${p}` : p;
          next.add(acc);
        }
        return next;
      });
    };
    window.addEventListener("hermos:open-folder", handler as EventListener);
    return () => {
      window.removeEventListener("hermos:open-folder", handler as EventListener);
    };
  }, [setRightPanelTab]);

  // Consume the store's `openFolderDialogRequested` flag. The
  // ProjectSelector sets this flag. When this panel mounts
  // (after the tab switch + animation), the flag is still true.
  // In desktop mode, open the native OS folder picker directly.
  // In web mode, open the web-based dialog.
  const openFolderDialogRequested = useAppStore(
    (s) => s.openFolderDialogRequested,
  );
  const clearOpenFolderDialogRequest = useAppStore(
    (s) => s.clearOpenFolderDialogRequest,
  );
  React.useEffect(() => {
    if (openFolderDialogRequested) {
      if (isDesktop) {
        void handleOpenNativeFolder();
      } else {
        setOpenFolderOpen(true);
      }
      clearOpenFolderDialogRequest();
    }
  }, [openFolderDialogRequested, clearOpenFolderDialogRequest, isDesktop]);

  const openMut = useMutation({
    mutationFn: (name: string) => openWorkspace(name),
    onSuccess: (info) => {
      toast.success(t("folder_opened_name", { name: info.name }));
      void queryClient.invalidateQueries({ queryKey: workspaceKeys.all });
      // Switch workspace and update selectedProjectId + active conversation.
      if (info?.id) {
        void useAppStore.getState().switchWorkspace(info.id, info.name).then((ok) => {
          // switchWorkspace returns false on any non-404/405 failure —
          // sync the store's workspace list so the UI still converges.
          if (!ok) void useAppStore.getState().refreshWorkspaces();
        });
      } else {
        void useAppStore.getState().refreshWorkspaces();
      }
    },
    onError: (e) => {
      toast.error(e instanceof Error ? e.message : t("folder_open_failed"));
    },
  });

  const saveMut = useMutation({
    mutationFn: ({
      path,
      content,
      opts,
    }: {
      path: string;
      content: string;
      opts?: SaveFileOptions;
    }) => putFile(path, content, opts),
    onSuccess: (data, vars) => {
      toast.success(t("file_saved"));
      let hadFileCache = false;
      queryClient.setQueryData<WorkspaceFile>(workspaceKeys.file(vars.path), (prev) => {
        if (!prev) return prev;
        hadFileCache = true;
        return {
          ...prev,
          content: vars.content,
          hash: data?.hash ?? prev.hash,
          mtimeMs: data?.mtimeMs ?? prev.mtimeMs,
          size: data?.bytes ?? prev.size,
        };
      });
      let hadFullCache = false;
      queryClient.setQueryData<WorkspaceFile>(workspaceKeys.fileFull(vars.path), (prev) => {
        if (!prev) return prev;
        hadFullCache = true;
        return {
          ...prev,
          content: vars.content,
          hash: data?.hash ?? prev.hash,
          mtimeMs: data?.mtimeMs ?? prev.mtimeMs,
          size: data?.bytes ?? prev.size,
        };
      });
      if (!hadFileCache) {
        void queryClient.invalidateQueries({ queryKey: workspaceKeys.file(vars.path) });
      }
      if (!hadFullCache) {
        void queryClient.invalidateQueries({ queryKey: workspaceKeys.fileFull(vars.path) });
      }
      void queryClient.invalidateQueries({ queryKey: ["workspace", "file-range", vars.path] });
      void queryClient.invalidateQueries({ queryKey: workspaceKeys.tree });
      void queryClient.invalidateQueries({
        queryKey: workspaceKeys.lspDiagnostics(vars.path),
      });
      void queryClient.invalidateQueries({
        queryKey: workspaceKeys.lspDiagnostics(),
      });
      void queryClient.invalidateQueries({ queryKey: ["workspace", "symbols"] });
    },
    onError: (e) => {
      toast.error(e instanceof Error ? e.message : t("save_failed"));
    },
  });

  const createMut = useMutation({
    mutationFn: ({
      path,
      type,
      content,
    }: {
      path: string;
      type: "file" | "dir";
      content?: string;
    }) => createFile(path, type, content),
    onSuccess: (_data, vars) => {
      toast.success(
        vars.type === "dir" ? t("folder_created") : t("file_created"),
      );
      // Reveal parent dir in the tree and select the new file.
      const parent = vars.path.split("/").slice(0, -1).join("/");
      if (parent) {
        setExpanded((prev) => {
          const next = new Set(prev);
          next.add(parent);
          return next;
        });
      }
      if (vars.type === "file") openFileDockTab(vars.path);
      void queryClient.invalidateQueries({ queryKey: workspaceKeys.tree });
    },
    onError: (e) => {
      toast.error(e instanceof Error ? e.message : t("create_failed"));
    },
  });

  const deleteMut = useMutation({
    mutationFn: (path: string) => deleteFile(path),
    onSuccess: (_data, path) => {
      toast.success(t("deleted"));
      // Close the deleted tab AND any open files beneath a deleted dir
      // (including the right split pane) — otherwise the next save would
      // silently recreate deleted content.
      const state = useAppStore.getState();
      const prefix = `${path}/`;
      for (const open of [...state.openFiles]) {
        if (open === path || open.startsWith(prefix)) {
          closeDockTab(`file:${open}`);
          closeFileTab(open);
        }
      }
      for (const dt of [...state.openDockTabs]) {
        if (
          (dt.kind === "file" || dt.kind === "media") &&
          dt.filePath &&
          (dt.filePath === path || dt.filePath.startsWith(prefix))
        ) {
          closeDockTab(dt.id);
        }
      }
      if (state.splitEditorFile === path || state.splitEditorFile?.startsWith(prefix)) {
        state.setSplitEditorFile(null);
      }
      void queryClient.invalidateQueries({ queryKey: workspaceKeys.tree });
    },
    onError: (e) => {
      toast.error(e instanceof Error ? e.message : t("delete_failed"));
    },
  });

  const renameMut = useMutation({
    mutationFn: ({ from, to, overwrite }: { from: string; to: string; overwrite?: boolean }) =>
      renamePath(from, to, { overwrite }),
    onSuccess: (_data, vars) => {
      toast.success(t("renamed"));
      // If the renamed file was open as a tab, swap the path cleanly.
      const state = useAppStore.getState();
      const wasOpen =
        state.openFiles.includes(vars.from) ||
        state.openDockTabs.some(
          (dt) => (dt.kind === "file" || dt.kind === "media") && dt.filePath === vars.from,
        );
      if (wasOpen) {
        closeDockTab(`file:${vars.from}`);
        closeDockTab(`media:file:${vars.from}`);
        closeFileTab(vars.from);
        openFileDockTab(vars.to);
      }
      const prefix = `${vars.from}/`;
      if (state.splitEditorFile === vars.from) {
        state.setSplitEditorFile(vars.to);
      } else if (state.splitEditorFile?.startsWith(prefix)) {
        state.setSplitEditorFile(`${vars.to}${state.splitEditorFile.slice(vars.from.length)}`);
      }
      void queryClient.invalidateQueries({ queryKey: workspaceKeys.tree });
      void queryClient.invalidateQueries({
        queryKey: workspaceKeys.file(vars.from),
      });
    },
    onError: (e, vars) => {
      const msg = e instanceof Error ? e.message : t("rename_failed");
      if (/already exists/i.test(msg)) {
        // Discoverable overwrite: the backend refuses by default, so offer
        // Replace explicitly instead of failing silently.
        toast.error(msg, {
          action: {
            label: t("replace"),
            onClick: () => renameMut.mutate({ from: vars.from, to: vars.to, overwrite: true }),
          },
          duration: 8000,
        });
        return;
      }
      toast.error(msg);
    },
  });

  const toggleExpand = React.useCallback((path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const handleSelectFile = React.useCallback(
    (path: string) => {
      if (!isExplorerDock && splitEditorOpen && splitEditorActive === "right") {
        setSplitEditorFile(path);
        return;
      }
      openFileDockTab(path);
    },
    [isExplorerDock, splitEditorOpen, splitEditorActive, setSplitEditorFile, openFileDockTab],
  );

  // Clicking a tab in the file-tab bar:
  // - If the tab is currently the right-side file: focus the right pane.
  // - Else if the tab is currently the active (left) file: focus the left pane.
  // - Else: open it on whichever pane is currently active (left or right).
  // This makes the tab bar useful in split mode (you can swap either side
  // by clicking a tab while that side is focused) without forcing a
  // specific drag-and-drop gesture.
  const handleTabSelect = (path: string) => {
    if (!splitEditorOpen) {
      setActiveFileTab(path);
      return;
    }
    if (path === splitEditorFile) {
      setSplitEditorActive("right");
      return;
    }
    if (path === activeFileTab) {
      setSplitEditorActive("left");
      return;
    }
    // Not currently shown on either side — open on the focused side.
    if (splitEditorActive === "right") {
      setSplitEditorFile(path);
    } else {
      setActiveFileTab(path);
    }
  };

  const handleSave = React.useCallback(
    async (
      path: string,
      content: string,
      opts?: SaveFileOptions,
    ): Promise<WriteResponse> => {
      return saveMut.mutateAsync({ path, content, opts });
    },
    [saveMut],
  );

  const handleDelete = React.useCallback(
    async (path: string) => {
      await deleteMut.mutateAsync(path);
    },
    [deleteMut],
  );

  const handleRename = React.useCallback(
    async (from: string, to: string) => {
      await renameMut.mutateAsync({ from, to });
    },
    [renameMut],
  );

  const handleCreateIn = React.useCallback((dirPath: string, type: "file" | "dir") => {
    setCreateOpen({ type, dir: dirPath });
  }, []);

  const handleHeaderNew = (type: "file" | "dir") => {
    setCreateOpen({ type, dir: "" });
  };

  const refreshAll = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: workspaceKeys.all });
  }, [queryClient]);

  const onResult = (result: {
    blocked?: boolean;
    reason?: string;
    exitCode: number;
  }) => {
    if (result.blocked) {
      toast.warning(
        t("blocked_reason", { reason: result.reason ?? "command not allowed" }),
      );
    }
  };

  const treeData = treeQuery.data?.tree ?? EMPTY_TREE;
  const totalNodes = React.useMemo(() => countNodes(treeData), [treeData]);
  const wsName = ws?.name ?? null;

  // Render
  return (
    <div className="flex h-full min-w-0 flex-col bg-card">
      {!isSingleFileDock && (
        <div className="flex h-9 shrink-0 items-center justify-between border-b px-3">
          <div className="flex min-w-0 items-center gap-1.5">
            <Folder className="size-3.5 shrink-0 text-brand" />
            <span
              className="truncate text-xs font-medium min-w-0"
              title={wsName ?? undefined}
            >
              {wsName ?? t("no_folder_open")}
            </span>
            {treeQuery.data && (
              <Badge
                variant="outline"
                className="ms-0.5 h-4 px-1 text-[10px] font-mono text-muted-foreground shrink-0"
              >
                {t("files_count", { count: totalNodes })}
              </Badge>
            )}
            {treeQuery.isFetching && !treeQuery.isLoading && (
              <Loader2 className="size-3 animate-spin text-muted-foreground shrink-0" />
            )}
          </div>
          <div className="flex shrink-0 items-center gap-0.5 ms-1">
            <HeaderIconButton
              label={t("new_file")}
              onClick={() => handleHeaderNew("file")}
              disabled={!hasWs}
            >
              <FilePlus className="size-3.5" />
            </HeaderIconButton>
            <HeaderIconButton
              label={t("new_folder")}
              onClick={() => handleHeaderNew("dir")}
              disabled={!hasWs}
            >
              <FolderPlus className="size-3.5" />
            </HeaderIconButton>
            <HeaderIconButton
              label={t("refresh")}
              onClick={refreshAll}
              disabled={!hasWs}
            >
              <RefreshCw
                className={cnIcon(treeQuery.isFetching || workspaceQuery.isFetching)}
              />
            </HeaderIconButton>
            {!isExplorerDock && (
              <HeaderIconButton
                label={treeCollapsed ? t("show_file_tree") : t("hide_file_tree")}
                onClick={() => setTreeCollapsed((v) => !v)}
                disabled={!hasWs}
              >
                {treeCollapsed ? (
                  <PanelLeftOpen className="size-3.5" />
                ) : (
                  <PanelLeftClose className="size-3.5" />
                )}
              </HeaderIconButton>
            )}
          </div>
        </div>
      )}

      {!hasWs && !workspaceQuery.isLoading ? (
        <NoWorkspace onOpen={handleOpenNativeFolder} />
      ) : isSingleFileDock ? (
        <div className="min-h-0 flex-1">
          {splitEditorOpen ? (
            <SplitEditorContainer
              leftPath={dockFilePath}
              rightPath={splitEditorFile}
              splitEditorActive={splitEditorActive}
              onSave={handleSave}
              onPickRightFile={(p) => setSplitEditorFile(p)}
              onCloseSplit={() => setSplitEditorOpen(false)}
              onActivateLeft={() => setSplitEditorActive("left")}
              onActivateRight={() => setSplitEditorActive("right")}
              treeData={treeData}
              pendingJump={pendingOpenJump}
              onClearPendingJump={() => setPendingOpenJump(null)}
            />
          ) : (
            <FileEditorContainer
              path={dockFilePath}
              onSave={handleSave}
              side="left"
              isActive
              onFocusSide={() => setSplitEditorActive("left")}
              pendingJump={pendingOpenJump}
              onClearPendingJump={() => setPendingOpenJump(null)}
            />
          )}
        </div>
      ) : isExplorerDock ? (
        <div className="min-h-0 flex-1">
          <FileTree
            tree={treeData}
            selectedPath={activeFileTab}
            expanded={expanded}
            onToggleExpand={toggleExpand}
            onSelectFile={handleSelectFile}
            onRename={handleRename}
            onDelete={handleDelete}
            onCreateIn={handleCreateIn}
            gitStatus={gitStatus}
            loading={treeQuery.isLoading}
            error={
              treeQuery.error instanceof ApiRequestError
                ? treeQuery.error
                : treeQuery.error
                ? toError(treeQuery.error)
                : null
            }
            onRetry={() => void treeQuery.refetch()}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1">
          <ResizablePanelGroup direction="horizontal" autoSaveId="hermos-ws-split">
            {!treeCollapsed && (
              <>
                <ResizablePanel
                  id="ws-tree"
                  order={1}
                  defaultSize={38}
                  minSize={20}
                  maxSize={60}
                  className="min-w-0 md:min-w-[140px]"
                >
                  <FileTree
                    tree={treeData}
                    selectedPath={activeFileTab}
                    expanded={expanded}
                    onToggleExpand={toggleExpand}
                    onSelectFile={handleSelectFile}
                    onRename={handleRename}
                    onDelete={handleDelete}
                    onCreateIn={handleCreateIn}
                    gitStatus={gitStatus}
                    loading={treeQuery.isLoading}
                    error={
                      treeQuery.error instanceof ApiRequestError
                        ? treeQuery.error
                        : treeQuery.error
                        ? toError(treeQuery.error)
                        : null
                    }
                    onRetry={() => void treeQuery.refetch()}
                  />
                </ResizablePanel>
                <ResizableHandle withHandle />
              </>
            )}
            <ResizablePanel id="ws-editor" order={2} defaultSize={treeCollapsed ? 100 : 62} minSize={30} className="min-w-0 md:min-w-[200px]">
              <div className="flex h-full flex-col">
                {openFiles.length > 0 && (
                  <FileTabBar
                    openFiles={openFiles}
                    activeFileTab={activeFileTab}
                    onSelect={(p) => handleTabSelect(p)}
                    onClose={closeFileTab}
                    splitEditorOpen={splitEditorOpen}
                    splitEditorFile={splitEditorFile}
                    splitEditorActive={splitEditorActive}
                  />
                )}
                <div className="min-h-0 flex-1">
                  {splitEditorOpen ? (
                    <SplitEditorContainer
                      leftPath={activeFileTab}
                      rightPath={splitEditorFile}
                      splitEditorActive={splitEditorActive}
                      onSave={handleSave}
                      onPickRightFile={(p) => setSplitEditorFile(p)}
                      onCloseSplit={() => setSplitEditorOpen(false)}
                      onActivateLeft={() => setSplitEditorActive("left")}
                      onActivateRight={() => setSplitEditorActive("right")}
                      treeData={treeData}
                      pendingJump={pendingOpenJump}
                      onClearPendingJump={() => setPendingOpenJump(null)}
                    />
                  ) : (
                    <FileEditorContainer
                      path={activeFileTab}
                      onSave={handleSave}
                      side="left"
                      isActive
                      onFocusSide={() => setSplitEditorActive("left")}
                      pendingJump={pendingOpenJump}
                      onClearPendingJump={() => setPendingOpenJump(null)}
                    />
                  )}
                </div>
              </div>
            </ResizablePanel>
          </ResizablePanelGroup>
        </div>
      )}

      {!isExplorerDock && !isSingleFileDock && (
        <CommandBar
          disabled={!hasWs}
          disabledReason={t("open_folder_to_run_commands")}
          cwdLabel={wsName ?? undefined}
          onResult={onResult}
        />
      )}

      <OpenFolderDialog
        open={openFolderOpen}
        onOpenChange={setOpenFolderOpen}
        workspaces={listQuery.data ?? []}
        listLoading={listQuery.isLoading}
        activeName={wsName}
        onOpen={async (name) => {
          await openMut.mutateAsync(name);
        }}
      />

      <CreateNodeDialog
        open={createOpen !== null}
        onOpenChange={(o) => !o && setCreateOpen(null)}
        type={createOpen?.type ?? "file"}
        dir={createOpen?.dir ?? ""}
        onSubmit={async (name) => {
          if (!createOpen) return;
          const path = joinPath(createOpen.dir, name);
          await createMut.mutateAsync({
            path,
            type: createOpen.type,
            content: createOpen.type === "file" ? "" : undefined,
          });
          setCreateOpen(null);
        }}
        submitting={createMut.isPending}
      />
    </div>
  );
}

// File editor container — owns the per-path file-content query and the
// range state (for lazy-loading large files). Switches between the default
// read (which the backend may truncate) and an explicit line-range read.

interface PendingJumpTarget {
  path: string;
  line: number;
  column?: number;
  side: EditorSide;
  seq: number;
}

function FileEditorContainer({
  path,
  onSave,
  side = "left",
  isActive = true,
  onFocusSide,
  onCloseSplit,
  pendingJump,
  onClearPendingJump,
}: {
  path: string | null;
  onSave: (
    path: string,
    content: string,
    opts?: SaveFileOptions,
  ) => Promise<WriteResponse | void>;
  side?: EditorSide;
  isActive?: boolean;
  onFocusSide?: () => void;
  onCloseSplit?: () => void;
  pendingJump?: PendingJumpTarget | null;
  onClearPendingJump?: () => void;
}) {
  const queryClient = useQueryClient();
  const [readMode, setReadMode] = React.useState<
    | { kind: "default" }
    | { kind: "full" }
    | { kind: "range"; start: number; end: number }
  >({ kind: "default" });

  React.useEffect(() => {
    setReadMode({ kind: "default" });
  }, [path]);

  const queryKey = React.useMemo(() => {
    if (!path) return ["workspace", "file", "__none__"] as const;
    if (readMode.kind === "full") return workspaceKeys.fileFull(path);
    if (readMode.kind === "range") {
      return workspaceKeys.fileRange(path, readMode.start, readMode.end);
    }
    return workspaceKeys.file(path);
  }, [path, readMode]);

  const fileQuery = useQuery<WorkspaceFile>({
    queryKey,
    queryFn: () => {
      if (!path) throw new Error("No path");
      if (readMode.kind === "full") {
        const cachedDefault = queryClient.getQueryData<WorkspaceFile>(workspaceKeys.file(path));
        return fetchFullFile(path, cachedDefault?.totalLines);
      }
      if (readMode.kind === "range") {
        return fetchFileRange(path, readMode.start, readMode.end);
      }
      return fetchFile(path);
    },
    enabled: !!path,
    staleTime: 60_000,
    gcTime: 5 * 60_000,
  });

  React.useEffect(() => {
    if (
      !pendingJump ||
      pendingJump.side !== side ||
      pendingJump.path !== path ||
      !fileQuery.data ||
      fileQuery.data.path !== path ||
      fileQuery.isLoading
    ) {
      return;
    }
    const { line, column } = pendingJump;
    onClearPendingJump?.();
    requestAnimationFrame(() => {
      window.dispatchEvent(
        new CustomEvent("hermos:scroll-to-line", {
          detail: { line, column, side },
        }),
      );
    });
  }, [pendingJump, side, path, fileQuery.data, fileQuery.isLoading, onClearPendingJump]);

  const handleLoadFull = React.useCallback(() => {
    setReadMode({ kind: "full" });
  }, []);

  const handleLoadRange = React.useCallback((start: number, end: number) => {
    setReadMode({ kind: "range", start, end });
  }, []);

  const handleLoadDefault = React.useCallback(() => {
    setReadMode({ kind: "default" });
  }, []);

  const handleRetry = React.useCallback(() => {
    if (path) void queryClient.invalidateQueries({ queryKey });
  }, [path, queryClient, queryKey]);

  const handleExternalChange = React.useCallback(() => {
    if (path) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }, [path, queryClient, queryKey]);

  const activeRange: FileRange | null =
    readMode.kind === "range"
      ? { start: readMode.start, end: readMode.end }
      : null;

  const handleAutosave = React.useCallback(
    async (
      targetPath: string,
      content: string,
      opts?: SaveFileOptions,
    ): Promise<WriteResponse> => {
      const res = await autosaveFile(targetPath, content, opts);
      const patchCached = (prev: WorkspaceFile | undefined) =>
        prev
          ? {
              ...prev,
              content,
              hash: res?.hash ?? prev.hash,
              mtimeMs: res?.mtimeMs ?? prev.mtimeMs,
              size: res?.bytes ?? prev.size,
            }
          : prev;
      queryClient.setQueryData<WorkspaceFile>(workspaceKeys.file(targetPath), patchCached);
      queryClient.setQueryData<WorkspaceFile>(workspaceKeys.fileFull(targetPath), patchCached);
      return res;
    },
    [queryClient],
  );

  return (
    <FileEditor
      path={path}
      file={fileQuery.data}
      loading={fileQuery.isLoading && !!path}
      error={
        fileQuery.error instanceof ApiRequestError
          ? fileQuery.error
          : fileQuery.error
          ? toError(fileQuery.error)
          : null
      }
      range={activeRange}
      onSave={onSave}
      onAutosave={handleAutosave}
      onRetry={handleRetry}
      onLoadFull={handleLoadFull}
      onLoadRange={handleLoadRange}
      onLoadDefault={handleLoadDefault}
      side={side}
      isActive={isActive}
      onFocusSide={onFocusSide}
      onCloseSplit={onCloseSplit}
      onExternalChange={handleExternalChange}
    />
  );
}

// SplitEditorContainer — renders two FileEditorContainer instances side by
// side inside a resizable PanelGroup. The left side always shows the
// active file tab; the right side shows `splitEditorFile` (or an empty
// state with a file picker when splitEditorFile is null).
//
// Each side gets its own FileEditorContainer so the two files have
// independent file-content queries, range state, edit state, and
// scroll position. The `splitEditorActive` prop drives which side is
// marked `isActive` (so global keyboard shortcuts like ⌘L only open
// the go-to-line dialog on the focused side).

function SplitEditorContainer({
  leftPath,
  rightPath,
  splitEditorActive,
  onSave,
  onPickRightFile,
  onCloseSplit,
  onActivateLeft,
  onActivateRight,
  treeData,
  pendingJump,
  onClearPendingJump,
}: {
  leftPath: string | null;
  rightPath: string | null;
  splitEditorActive: "left" | "right";
  onSave: (
    path: string,
    content: string,
    opts?: SaveFileOptions,
  ) => Promise<WriteResponse | void>;
  onPickRightFile: (path: string) => void;
  onCloseSplit: () => void;
  onActivateLeft: () => void;
  onActivateRight: () => void;
  treeData: FileNode[];
  pendingJump?: PendingJumpTarget | null;
  onClearPendingJump?: () => void;
}) {
  const { t } = useTranslation();
  const [pickerOpen, setPickerOpen] = React.useState(false);

  if (!rightPath) {
    return (
      <>
        <ResizablePanelGroup direction="horizontal" autoSaveId="hermos-ws-split-editor">
          <ResizablePanel id="split-left" order={1} defaultSize={50} minSize={25} className="min-w-0 md:min-w-[180px]">
            <FileEditorContainer
              path={leftPath}
              onSave={onSave}
              side="left"
              isActive={splitEditorActive === "left"}
              onFocusSide={onActivateLeft}
              pendingJump={pendingJump}
              onClearPendingJump={onClearPendingJump}
            />
          </ResizablePanel>
          <ResizableHandle withHandle />
          <ResizablePanel id="split-right" order={2} defaultSize={50} minSize={25} className="min-w-0 md:min-w-[180px]">
            <div
              className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center"
              onMouseDown={onActivateRight}
              onFocus={onActivateRight}
            >
              <Columns2 className="size-7 text-muted-foreground/40" />
              <p className="text-xs text-muted-foreground">
                {t("no_file_right_side")}
              </p>
              <p className="text-[11px] text-muted-foreground/70">
                {t("pick_file_side_by_side_desc")}
              </p>
              <Button
                size="sm"
                variant="outline"
                className="mt-1 gap-1"
                onClick={() => {
                  onActivateRight();
                  setPickerOpen(true);
                }}
              >
                <Search className="size-3.5" /> {t("pick_file")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="mt-1 h-7 gap-1 text-[11px] text-muted-foreground"
                onClick={onCloseSplit}
              >
                <X className="size-3" /> {t("close_split")}
              </Button>
            </div>
          </ResizablePanel>
        </ResizablePanelGroup>
        {pickerOpen && (
          <SplitFilePicker
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            treeData={treeData}
            onPick={(p) => {
              onPickRightFile(p);
              setPickerOpen(false);
            }}
          />
        )}
      </>
    );
  }

  return (
    <ResizablePanelGroup direction="horizontal" autoSaveId="hermos-ws-split-editor">
      <ResizablePanel id="split-left" order={1} defaultSize={50} minSize={25} className="min-w-0 md:min-w-[180px]">
        <FileEditorContainer
          path={leftPath}
          onSave={onSave}
          side="left"
          isActive={splitEditorActive === "left"}
          onFocusSide={onActivateLeft}
          pendingJump={pendingJump}
          onClearPendingJump={onClearPendingJump}
        />
      </ResizablePanel>
      <ResizableHandle withHandle />
      <ResizablePanel id="split-right" order={2} defaultSize={50} minSize={25} className="min-w-0 md:min-w-[180px]">
        <FileEditorContainer
          path={rightPath}
          onSave={onSave}
          side="right"
          isActive={splitEditorActive === "right"}
          onFocusSide={onActivateRight}
          onCloseSplit={onCloseSplit}
          pendingJump={pendingJump}
          onClearPendingJump={onClearPendingJump}
        />
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}

// SplitFilePicker — a small dialog with a filterable list of every file in
// the workspace tree. Used to pick the right-side file when the split
// editor opens with splitEditorFile === null.

function SplitFilePicker({
  open,
  onOpenChange,
  treeData,
  onPick,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  treeData: FileNode[];
  onPick: (path: string) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = React.useState("");
  const inputRef = React.useRef<HTMLInputElement | null>(null);

  const allFiles = React.useMemo(() => flattenFiles(treeData), [treeData]);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allFiles.slice(0, 100);
    return allFiles
      .filter((f) => f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q))
      .slice(0, 100);
  }, [allFiles, query]);

  React.useEffect(() => {
    if (open) {
      setQuery("");
      const t = setTimeout(() => inputRef.current?.focus(), 60);
      return () => clearTimeout(t);
    }
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md p-0 gap-0 overflow-hidden">
        <DialogHeader className="px-4 py-3 border-b">
          <DialogTitle className="text-sm font-semibold flex items-center gap-2">
            <Columns2 className="size-4 text-brand" />
            {t("pick_file_right_side_title")}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {t("choose_file_split_desc")}
          </DialogDescription>
        </DialogHeader>
        <div className="border-b p-3">
          <div className="relative">
            <Search className="pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("filter_files_placeholder")}
              className="h-8 ps-7 text-xs"
              spellCheck={false}
              autoComplete="off"
            />
          </div>
        </div>
        <ScrollArea className="max-h-[320px]">
          {filtered.length === 0 ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              {t("no_matching_files")}
            </div>
          ) : (
            <ul className="py-1">
              {filtered.map((f) => (
                <li key={f.path}>
                  <button
                    type="button"
                    onClick={() => onPick(f.path)}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-start text-xs hover:bg-accent transition-colors"
                  >
                    <PickerFileIcon name={f.name} />
                    <span className="truncate font-mono">{f.name}</span>
                    <span className="ms-auto truncate text-[10px] text-muted-foreground/80">
                      {f.path}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}

function flattenFiles(nodes: FileNode[], acc: { path: string; name: string }[] = []) {
  for (const n of nodes) {
    if (n.type === "file") {
      acc.push({ path: n.path, name: n.name });
    } else if (n.type === "dir" && n.children) {
      flattenFiles(n.children, acc);
    }
  }
  return acc;
}

function PickerFileIcon({ name }: { name: string }) {
  const lower = name.toLowerCase();
  if (
    lower.endsWith(".ts") ||
    lower.endsWith(".tsx") ||
    lower.endsWith(".js") ||
    lower.endsWith(".jsx") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs") ||
    lower === "package.json"
  ) {
    return <FileCode className="size-3.5 shrink-0 text-brand" />;
  }
  if (lower.endsWith(".json")) return <Braces className="size-3.5 shrink-0 text-muted-foreground" />;
  if (
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".gif") ||
    lower.endsWith(".svg") ||
    lower.endsWith(".webp")
  ) {
    return <FileImage className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (
    lower === "dockerfile" ||
    lower.endsWith(".env") ||
    lower.endsWith(".toml") ||
    lower.endsWith(".ini") ||
    lower.endsWith(".config.js")
  ) {
    return <FileCog className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return <FileText className="size-3.5 shrink-0 text-muted-foreground" />;
}

// File tab bar — VS Code-style row of open-file tabs above the editor.
//
// When the split editor is open, each tab shows an "L" or "R" badge
// indicating which side it's currently on (the active left file or the
// right split file). Other open tabs (not currently shown on either side)
// render without a badge.

function FileTabBar({
  openFiles,
  activeFileTab,
  onSelect,
  onClose,
  splitEditorOpen,
  splitEditorFile,
  splitEditorActive,
}: {
  openFiles: string[];
  activeFileTab: string | null;
  onSelect: (path: string) => void;
  onClose: (path: string) => void;
  splitEditorOpen: boolean;
  splitEditorFile: string | null;
  splitEditorActive: "left" | "right";
}) {
  const { t } = useTranslation();
  const dirtyFileTabs = useAppStore((s) => s.dirtyFileTabs);
  const isDirty = React.useCallback((p: string) => dirtyFileTabs.includes(p), [dirtyFileTabs]);

  const requestClose = React.useCallback(
    (p: string) => {
      if (isDirty(p)) {
        // Dirty guard: don't silently drop edits. The tab stays open; the
        // user discards explicitly via the toast action (or saves in-editor).
        toast.warning(t("unsaved_changes"), {
          description: p,
          action: {
            label: t("discard_changes"),
            onClick: () => onClose(p),
          },
          duration: 8000,
        });
        return;
      }
      onClose(p);
    },
    [isDirty, onClose, t],
  );

  const focusTab = React.useCallback(
    (idx: number) => {
      const next = openFiles[idx];
      if (next) onSelect(next);
    },
    [openFiles, onSelect],
  );

  return (
    <div
      className="flex h-9 shrink-0 items-stretch border-b bg-muted/20 overflow-x-auto hermos-tabs-scroll"
      role="tablist"
      aria-label={t("open_files")}
    >
      {openFiles.map((p, idx) => {
        const isActive = p === activeFileTab;
        // In split mode, both the active (left) file and the right-side
        // file are "shown" simultaneously — both tabs get the active look.
        const isRight = splitEditorOpen && p === splitEditorFile;
        const isLeft = splitEditorOpen && p === activeFileTab;
        // Only one side is "focused" at a time — that tab gets an extra
        // inset ring so the user can see which side keyboard shortcuts
        // (like ⌘L go-to-line) will target.
        const isFocused =
          splitEditorOpen &&
          ((splitEditorActive === "left" && isLeft) ||
            (splitEditorActive === "right" && isRight));
        const name = baseName(p);
        const dirty = isDirty(p);
        return (
          <div
            key={p}
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onSelect(p)}
            onMouseDown={(e) => {
              // Middle-click closes the tab (all browsers fire mousedown for
              // the wheel button; click does not). Guard dirty the same way.
              if (e.button === 1) {
                e.preventDefault();
                requestClose(p);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect(p);
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                focusTab((idx + 1) % openFiles.length);
              } else if (e.key === "ArrowLeft") {
                e.preventDefault();
                focusTab((idx - 1 + openFiles.length) % openFiles.length);
              } else if (e.key === "Home") {
                e.preventDefault();
                focusTab(0);
              } else if (e.key === "End") {
                e.preventDefault();
                focusTab(openFiles.length - 1);
              }
            }}
            title={dirty ? t("unsaved_changes_title", { path: p }) : p}
            className={cnTab(isActive || isRight, isFocused)}
          >
            {splitEditorOpen && (isLeft || isRight) && (
              <Badge
                variant="outline"
                className={cn(
                  "h-4 shrink-0 px-1 text-[10px] font-mono uppercase leading-none",
                  isLeft
                    ? "border-brand/40 bg-brand/10 text-brand"
                    : "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400",
                )}
                aria-label={isLeft ? t("left_side") : t("right_side")}
              >
                {isLeft ? "L" : "R"}
              </Badge>
            )}
            <span className="truncate font-mono text-xs">{name}</span>
            {dirty && (
              <span
                className="size-1.5 shrink-0 rounded-full bg-amber-500"
                aria-label={t("unsaved_changes")}
                title={t("unsaved_changes")}
              />
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                requestClose(p);
              }}
              className="ms-1 inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground/70 hover:bg-accent hover:text-foreground"
              aria-label={t("close_file_name", { name })}
            >
              <X className="size-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function cnTab(isActive: boolean, focused = false): string {
  const base =
    "group flex h-9 shrink-0 items-center gap-1.5 border-e border-border/60 px-3 cursor-pointer transition-colors max-w-[16rem]";
  if (isActive) {
    return cn(
      base,
      "bg-card text-foreground border-b-2 border-b-brand -mb-px",
      focused && "ring-1 ring-inset ring-brand/30",
    );
  }
  return cn(
    base,
    "bg-transparent text-muted-foreground hover:bg-accent/40 hover:text-foreground",
  );
}

// Empty state — no workspace open

function NoWorkspace({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <div className="text-center">
        <FolderOpen className="mx-auto size-9 text-muted-foreground/40" />
        <p className="mt-2 text-sm font-medium">{t("no_folder_open")}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("open_folder_browse_desc")}
        </p>
        <Button
          size="sm"
          variant="outline"
          className="mt-3 gap-1"
          onClick={onOpen}
        >
          <FolderOpen className="size-3.5" /> {t("open_folder")}
        </Button>
      </div>
    </div>
  );
}

// Create node dialog (New file / New folder)

function CreateNodeDialog({
  open,
  onOpenChange,
  type,
  dir,
  onSubmit,
  submitting,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  type: "file" | "dir";
  dir: string;
  onSubmit: (name: string) => Promise<void>;
  submitting: boolean;
}) {
  const { t } = useTranslation();
  const [name, setName] = React.useState("");
  const inputRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    if (open) {
      setName("");
      const t = setTimeout(() => inputRef.current?.focus(), 60);
      return () => clearTimeout(t);
    }
  }, [open]);

  const title = type === "dir" ? t("new_folder") : t("new_file");
  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    await onSubmit(trimmed);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !submitting && onOpenChange(o)}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {dir
              ? t("create_inside_dir", { dir })
              : t("create_in_root")}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <Label htmlFor="create-name">{t("name")}</Label>
          <Input
            id="create-name"
            ref={inputRef}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void submit();
              }
            }}
            placeholder={type === "dir" ? "components" : "index.ts"}
            disabled={submitting}
            spellCheck={false}
            autoComplete="off"
          />
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            {t("cancel")}
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={submitting || !name.trim()}
            className="gap-1 bg-brand text-brand-foreground hover:bg-brand/90"
          >
            {submitting ? (
              <Loader2 className="size-4 animate-spin" />
            ) : type === "dir" ? (
              <FolderIcon className="size-4" />
            ) : (
              <FileText className="size-4" />
            )}
            {t("create")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Small helpers

function HeaderIconButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          className="size-7 p-0"
          onClick={onClick}
          disabled={disabled}
          aria-label={label}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

function countNodes(nodes: FileNode[]): number {
  let n = 0;
  for (const node of nodes) {
    if (node.type === "file") n += 1;
    if (node.children) n += countNodes(node.children);
  }
  return n;
}

function toError(e: unknown): Error {
  if (e instanceof Error) return e;
  return new Error(String(e));
}

function cnIcon(spinning: boolean): string {
  return spinning ? "size-3.5 animate-spin" : "size-3.5";
}
