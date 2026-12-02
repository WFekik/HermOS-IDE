"use client";

import * as React from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ChevronRight,
  ChevronDown,
  Folder,
  FolderOpen,
  FileText,
  FileCode,
  Braces,
  FileImage,
  FileCog,
  Loader2,
  Pencil,
  Trash2,
  Folder as FolderIcon,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { cn } from "@/lib/utils";
import { fileNameIconKind, type FileNameIconKind } from "@/lib/tool-ui-shared";
import { toast } from "sonner";
import { useTranslation } from "@/hooks/use-translation";
import {
  type FileNode,
  baseName,
  dirName,
  joinPath,
  validateFileName,
} from "@/components/workspace/types";
import type { GitStatus, GitFileStatus } from "@/stores/app-store";

const FILE_NAME_ICON: Record<FileNameIconKind, React.ElementType> = {
  code: FileCode,
  json: Braces,
  image: FileImage,
  config: FileCog,
  text: FileText,
};

function FileIcon({ name, className }: { name: string; className?: string }) {
  const Icon = FILE_NAME_ICON[fileNameIconKind(name)];
  return <Icon className={className} />;
}

export interface FlatTreeRow {
  node: FileNode;
  depth: number;
  isOpen: boolean;
  hasChildren: boolean;
  parentPath: string | null;
}

function flattenInto(
  nodes: FileNode[],
  expanded: Set<string>,
  depth: number,
  parentPath: string | null,
  out: FlatTreeRow[],
): void {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const isDir = node.type === "dir";
    const children = node.children;
    const hasChildren = isDir && (children?.length ?? 0) > 0;
    const isOpen = isDir && expanded.has(node.path);
    out.push({ node, depth, isOpen, hasChildren, parentPath });
    if (isDir && isOpen && hasChildren) {
      flattenInto(children!, expanded, depth + 1, node.path, out);
    }
  }
}

/**
 * Flatten only the currently visible nodes (respecting `expanded`) in a single
 * pass with zero intermediate arrays so large repositories render smoothly.
 */
export function flattenFileTree(
  nodes: FileNode[],
  expanded: Set<string>,
  depth = 0,
  parentPath: string | null = null,
): FlatTreeRow[] {
  const out: FlatTreeRow[] = [];
  flattenInto(nodes, expanded, depth, parentPath, out);
  return out;
}

const TREE_ROW_HEIGHT_PX = 28;

export interface FileTreeProps {
  tree: FileNode[];
  selectedPath: string | null;
  expanded: Set<string>;
  onToggleExpand: (path: string) => void;
  onSelectFile: (path: string) => void;
  onRename: (from: string, to: string) => Promise<void>;
  onDelete: (path: string, type: "file" | "dir") => Promise<void>;
  /** Called when the user invokes "New File" / "New Folder" from a directory context menu. */
  onCreateIn?: (dirPath: string, type: "file" | "dir") => void;
  loading?: boolean;
  error?: Error | null;
  onRetry?: () => void;
  gitStatus?: GitStatus | null;
}

export const FileTree = React.memo(function FileTree(props: FileTreeProps) {
  const { t } = useTranslation();
  const {
    tree,
    selectedPath,
    expanded,
    onToggleExpand,
    onSelectFile,
    onRename,
    onDelete,
    onCreateIn,
    loading,
    error,
    onRetry,
    gitStatus,
  } = props;

  const gitMap = React.useMemo(() => {
    const map = new Map<string, GitFileStatus>();
    if (!gitStatus || !gitStatus.isRepo) return map;
    gitStatus.staged?.forEach((c) => map.set(c.path, c.status));
    gitStatus.modified?.forEach((c) => map.set(c.path, c.status));
    gitStatus.untracked?.forEach((c) =>
      map.set(c.path, c.status === "?" ? "U" : c.status),
    );
    return map;
  }, [gitStatus]);

  const flatRows = React.useMemo(
    () => flattenFileTree(tree, expanded),
    [tree, expanded],
  );

  const [renaming, setRenaming] = React.useState<string | null>(null);
  const [renameDraft, setRenameDraft] = React.useState("");
  const [focusedPath, setFocusedPath] = React.useState<string | null>(null);
  const activeFocusedPath =
    focusedPath ?? selectedPath ?? flatRows[0]?.node.path ?? null;

  const [pendingDelete, setPendingDelete] = React.useState<{
    path: string;
    type: "file" | "dir";
  } | null>(null);
  const [deleting, setDeleting] = React.useState(false);

  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const flatRowsRef = React.useRef(flatRows);
  flatRowsRef.current = flatRows;

  const rowVirtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => TREE_ROW_HEIGHT_PX,
    getItemKey: (index) => flatRows[index]?.node.path ?? index,
    overscan: 16,
    initialRect: { width: 280, height: 600 },
  });

  const focusRowByIndex = React.useCallback(
    (index: number) => {
      const target = flatRowsRef.current[index];
      if (!target) return;
      setFocusedPath(target.node.path);
      rowVirtualizer.scrollToIndex(index, { align: "auto" });
      requestAnimationFrame(() => {
        const el = scrollRef.current?.querySelector<HTMLElement>(
          `[data-tree-path="${CSS.escape(target.node.path)}"]`,
        );
        el?.focus();
      });
    },
    [rowVirtualizer],
  );

  const startRename = React.useCallback((node: FileNode) => {
    setRenaming(node.path);
    setRenameDraft(baseName(node.path));
  }, []);

  const commitRename = React.useCallback(async () => {
    if (!renaming) return;
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed === baseName(renaming)) {
      setRenaming(null);
      return;
    }
    const nameError = validateFileName(trimmed);
    if (nameError) {
      toast.error(nameError);
      return;
    }
    const to = joinPath(dirName(renaming), trimmed);
    const from = renaming;
    setRenaming(null);
    setRenameDraft("");
    try {
      await onRename(from, to);
    } catch {
      // caller handles toast
    }
  }, [renaming, renameDraft, onRename]);

  const cancelRename = React.useCallback(() => {
    setRenaming(null);
    setRenameDraft("");
  }, []);

  const handleDeleteRequest = React.useCallback(
    (path: string, type: "file" | "dir") => {
      setPendingDelete({ path, type });
    },
    [],
  );

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await onDelete(pendingDelete.path, pendingDelete.type);
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  if (loading) {
    return (
      <div className="p-3 space-y-1.5">
        {Array.from({ length: 6 }).map((_, i) => (
          <div
            key={i}
            className="h-5 rounded bg-muted/60 animate-pulse"
            style={{ marginInlineStart: `${(i % 3) * 12}px` }}
          />
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4 text-center">
        <p className="text-xs text-muted-foreground">
          {t("failed_to_load_files")}
        </p>
        <Button
          size="sm"
          variant="ghost"
          className="mt-2 h-7 text-xs"
          onClick={onRetry}
        >
          {t("retry")}
        </Button>
      </div>
    );
  }

  if (tree.length === 0) {
    return (
      <div className="p-4 text-center text-xs text-muted-foreground">
        {t("empty_workspace")}
      </div>
    );
  }

  const virtualRows = rowVirtualizer.getVirtualItems();

  return (
    <>
      <div ref={scrollRef} className="h-full min-h-0 overflow-y-auto overflow-x-auto">
        <div
          className="relative py-1.5 pe-2"
          role="tree"
          aria-label={t("workspace_files")}
          style={{ height: `${rowVirtualizer.getTotalSize() + 12}px` }}
        >
          {virtualRows.map((vRow) => {
            const row = flatRows[vRow.index];
            if (!row) return null;
            const isDir = row.node.type === "dir";
            const isRowRenaming = renaming === row.node.path;
            return (
              <VirtualTreeRow
                key={row.node.path}
                row={row}
                index={vRow.index}
                topPx={vRow.start + 6}
                flatRowsRef={flatRowsRef}
                isSelected={!isDir && selectedPath === row.node.path}
                isFocused={activeFocusedPath === row.node.path}
                onFocusPath={setFocusedPath}
                onFocusIndex={focusRowByIndex}
                onToggleExpand={onToggleExpand}
                onSelectFile={onSelectFile}
                onStartRename={startRename}
                onDeleteRequest={handleDeleteRequest}
                onCreateIn={onCreateIn}
                isRenaming={isRowRenaming}
                renameDraft={isRowRenaming ? renameDraft : ""}
                onRenameDraftChange={setRenameDraft}
                onCommitRename={commitRename}
                onCancelRename={cancelRename}
                gitStatus={!isDir ? gitMap.get(row.node.path) : undefined}
              />
            );
          })}
        </div>
      </div>

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(o) => !o && !deleting && setPendingDelete(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingDelete?.type === "dir"
                ? t("delete_folder_q")
                : t("delete_file_q")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              <span className="block text-foreground/90 font-mono break-all">
                {pendingDelete?.path}
              </span>
              <span className="mt-2 block">
                {pendingDelete?.type === "dir"
                  ? t("delete_folder_warn")
                  : t("delete_file_warn")}
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>
              {t("cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleting}
              onClick={(e) => {
                e.preventDefault();
                void confirmDelete();
              }}
            >
              {deleting ? (
                <>
                  <Loader2 className="size-4 animate-spin" /> {t("deleting")}
                </>
              ) : (
                <>
                  <Trash2 className="size-4" /> {t("delete")}
                </>
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
});

interface VirtualTreeRowProps {
  row: FlatTreeRow;
  index: number;
  topPx: number;
  flatRowsRef: React.RefObject<FlatTreeRow[]>;
  isSelected: boolean;
  isFocused: boolean;
  onFocusPath: (path: string) => void;
  onFocusIndex: (index: number) => void;
  onToggleExpand: (path: string) => void;
  onSelectFile: (path: string) => void;
  onStartRename: (node: FileNode) => void;
  onDeleteRequest: (path: string, type: "file" | "dir") => void;
  onCreateIn?: (dirPath: string, type: "file" | "dir") => void;
  isRenaming: boolean;
  renameDraft: string;
  onRenameDraftChange: (v: string) => void;
  onCommitRename: () => Promise<void>;
  onCancelRename: () => void;
  gitStatus: GitFileStatus | undefined;
}

const VirtualTreeRow = React.memo(function VirtualTreeRow({
  row,
  index,
  topPx,
  flatRowsRef,
  isSelected: isActive,
  isFocused,
  onFocusPath,
  onFocusIndex,
  onToggleExpand,
  onSelectFile,
  onStartRename,
  onDeleteRequest,
  onCreateIn,
  isRenaming,
  renameDraft,
  onRenameDraftChange,
  onCommitRename,
  onCancelRename,
  gitStatus,
}: VirtualTreeRowProps) {
  const { t } = useTranslation();
  const { node, depth, isOpen, hasChildren, parentPath } = row;
  const isDir = node.type === "dir";

  let statusColor = "";
  let statusChar = "";
  let statusBadgeColor = "";
  if (gitStatus) {
    statusChar = gitStatus;
    if (gitStatus === "A") {
      statusColor = "text-emerald-600 dark:text-emerald-400 font-medium";
      statusBadgeColor = "text-emerald-600 dark:text-emerald-400";
    } else if (gitStatus === "U" || gitStatus === "?") {
      statusChar = "U";
      statusColor = "text-sky-600 dark:text-sky-400 font-medium";
      statusBadgeColor = "text-sky-600 dark:text-sky-400";
    } else if (gitStatus === "M") {
      statusColor = "text-amber-600 dark:text-amber-400 font-medium";
      statusBadgeColor = "text-amber-600 dark:text-amber-400";
    } else if (gitStatus === "D") {
      statusColor = "text-rose-500 line-through opacity-70";
      statusBadgeColor = "text-rose-500 font-medium";
    } else if (gitStatus === "R") {
      statusColor = "text-purple-600 dark:text-purple-400 font-medium";
      statusBadgeColor = "text-purple-600 dark:text-purple-400";
    }
  }

  const handleClick = () => {
    if (isDir) onToggleExpand(node.path);
    else onSelectFile(node.path);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    const rows = flatRowsRef.current;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      handleClick();
    } else if (e.key === "F2") {
      e.preventDefault();
      onStartRename(node);
    } else if (e.key === "ArrowRight") {
      if (isDir && !isOpen) {
        e.preventDefault();
        onToggleExpand(node.path);
      } else if (isDir && isOpen && hasChildren) {
        e.preventDefault();
        onFocusIndex(Math.min(rows.length - 1, index + 1));
      }
    } else if (e.key === "ArrowLeft") {
      if (isDir && isOpen) {
        e.preventDefault();
        onToggleExpand(node.path);
      } else if (parentPath) {
        const pIdx = rows.findIndex((r) => r.node.path === parentPath);
        if (pIdx >= 0) {
          e.preventDefault();
          onFocusIndex(pIdx);
        }
      }
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      onFocusIndex(Math.min(rows.length - 1, index + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      onFocusIndex(Math.max(0, index - 1));
    } else if (e.key === "Home") {
      e.preventDefault();
      onFocusIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      onFocusIndex(Math.max(0, rows.length - 1));
    }
  };

  const padLeft = 8 + depth * 12;

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          role="treeitem"
          data-tree-path={node.path}
          aria-level={depth + 1}
          aria-expanded={isDir ? isOpen : undefined}
          aria-selected={isActive || undefined}
          tabIndex={isFocused ? 0 : -1}
          onClick={handleClick}
          onFocus={() => onFocusPath(node.path)}
          onKeyDown={handleKeyDown}
          className={cn(
            "group absolute inset-x-0 flex h-7 cursor-pointer items-center gap-1 rounded-sm pe-2 text-xs touch-manipulation overflow-hidden",
            "outline-none focus-visible:ring-1 focus-visible:ring-ring/60",
            isActive
              ? "bg-accent text-accent-foreground"
              : "hover:bg-accent/60",
          )}
          style={{
            top: `${topPx}px`,
            paddingInlineStart: padLeft,
          }}
          title={node.path}
        >
          {isDir ? (
            <>
              {hasChildren ? (
                isOpen ? (
                  <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                )
              ) : (
                <span className="w-3 shrink-0" />
              )}
              {isOpen ? (
                <FolderOpen className="size-3.5 shrink-0 text-brand" />
              ) : (
                <Folder className="size-3.5 shrink-0 text-brand" />
              )}
            </>
          ) : (
            <>
              <span className="w-3 shrink-0" />
              <FileIcon
                name={node.name}
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            </>
          )}

          {isRenaming ? (
            <Input
              autoFocus
              value={renameDraft}
              onChange={(e) => onRenameDraftChange(e.target.value)}
              onBlur={() => void onCommitRename()}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  void onCommitRename();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  onCancelRename();
                }
              }}
              onClick={(e) => e.stopPropagation()}
              className="h-4 px-1 py-0 text-xs font-mono leading-none"
            />
          ) : (
            <span className={cn("min-w-0 truncate font-mono", statusColor)}>
              {node.name}
            </span>
          )}

          {!isRenaming && statusChar && (
            <span
              className={cn(
                "ms-1.5 px-1 rounded-[3px] text-[10px] font-bold font-mono border select-none shrink-0",
                statusBadgeColor === "text-emerald-600 dark:text-emerald-400"
                  ? "bg-emerald-500/10 border-emerald-500/20"
                  : statusBadgeColor === "text-sky-600 dark:text-sky-400"
                    ? "bg-sky-500/10 border-sky-500/20"
                    : statusBadgeColor === "text-amber-600 dark:text-amber-400"
                      ? "bg-amber-500/10 border-amber-500/20"
                      : statusBadgeColor === "text-rose-500"
                        ? "bg-rose-500/10 border-rose-500/20"
                        : "bg-purple-500/10 border-purple-500/20",
                statusBadgeColor,
              )}
              title={
                gitStatus === "A"
                  ? t("git_status_added")
                  : gitStatus === "M"
                    ? t("git_status_modified")
                    : gitStatus === "D"
                      ? t("git_status_deleted")
                      : gitStatus === "R"
                        ? t("git_status_renamed")
                        : t("git_status_untracked")
              }
            >
              {statusChar}
            </span>
          )}

          {!isRenaming && isDir && hasChildren && (
            <span className="ms-auto text-[10px] text-muted-foreground/70 font-mono">
              {node.children!.length}
            </span>
          )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-44">
        <ContextMenuItem
          onSelect={() => {
            if (isDir) onToggleExpand(node.path);
            else onSelectFile(node.path);
          }}
        >
          {isDir ? (isOpen ? t("collapse") : t("expand")) : t("open")}
        </ContextMenuItem>
        {isDir && onCreateIn && (
          <>
            <ContextMenuItem onSelect={() => onCreateIn(node.path, "file")}>
              <FileText className="size-3.5" /> {t("new_file")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => onCreateIn(node.path, "dir")}>
              <FolderIcon className="size-3.5" /> {t("new_folder")}
            </ContextMenuItem>
          </>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => onStartRename(node)}>
          <Pencil className="size-3.5" /> {t("rename")}
        </ContextMenuItem>
        <ContextMenuItem
          variant="destructive"
          onSelect={() => onDeleteRequest(node.path, node.type)}
        >
          <Trash2 className="size-3.5" /> {t("delete")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
});
