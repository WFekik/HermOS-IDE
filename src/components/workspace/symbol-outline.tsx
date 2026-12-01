"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  SquareFunction,
  Box,
  SquareStack,
  Type,
  Braces,
  ArrowDownToLine,
  ArrowUpFromLine,
  Loader2,
  AlertTriangle,
  RefreshCw,
  FileText,
  ListTree,
  ChevronRight,
  ChevronDown,
  Search,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { apiGet, ApiRequestError } from "@/lib/api-client";
import { useAppStore } from "@/stores/app-store";
import { useTranslation } from "@/hooks/use-translation";
import { tOr } from "@/lib/i18n";
import type { LspSymbolNode } from "@/components/workspace/types";

interface SymbolInfo {
  name: string;
  kind:
    | "function"
    | "class"
    | "interface"
    | "type"
    | "const"
    | "export"
    | "import";
  line: number;
  exportName?: string;
  params?: string;
}

interface SymbolsResponse {
  symbols: SymbolInfo[];
  tree?: LspSymbolNode[];
  path: string;
  language: string | null;
  engine?: string;
}

const SUPPORTED_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".rs",
  ".py",
  ".pyi",
  ".go",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hh",
  ".hpp",
]);

function isSupportedPath(path: string | null): boolean {
  if (!path) return false;
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return false;
  return SUPPORTED_EXTS.has(lower.slice(dot));
}

function SymbolKindIcon({ kind, className }: { kind: string; className?: string }) {
  switch (kind.toLowerCase()) {
    case "function":
    case "method":
    case "constructor":
      return <SquareFunction className={className} aria-hidden />;
    case "class":
    case "struct":
    case "module":
    case "namespace":
      return <Box className={className} aria-hidden />;
    case "interface":
    case "enum":
      return <SquareStack className={className} aria-hidden />;
    case "type":
    case "typeparameter":
      return <Type className={className} aria-hidden />;
    case "export":
      return <ArrowUpFromLine className={className} aria-hidden />;
    case "import":
      return <ArrowDownToLine className={className} aria-hidden />;
    default:
      return <Braces className={className} aria-hidden />;
  }
}

export interface SymbolOutlineProps {
  path?: string | null;
  className?: string;
}

export function SymbolOutline({ path: pathProp, className }: SymbolOutlineProps) {
  const { t, language } = useTranslation();
  const langKey = language ?? "en";
  const queryClient = useQueryClient();

  const activeWorkspaceId = useAppStore((s) => s.activeWorkspace?.id ?? null);
  const activeFileTab = useAppStore((s) => s.activeFileTab);
  const splitEditorOpen = useAppStore((s) => s.splitEditorOpen);
  const splitEditorFile = useAppStore((s) => s.splitEditorFile);
  const splitEditorActive = useAppStore((s) => s.splitEditorActive);
  const editorCursor = useAppStore((s) => s.editorCursor);

  const path =
    pathProp !== undefined
      ? pathProp
      : splitEditorOpen && splitEditorActive === "right" && splitEditorFile
        ? splitEditorFile
        : activeFileTab;

  const supported = isSupportedPath(path);
  const [filter, setFilter] = React.useState("");
  const [collapsedNodes, setCollapsedNodes] = React.useState<Set<string>>(
    () => new Set(),
  );

  React.useEffect(() => {
    setCollapsedNodes(new Set());
    setFilter("");
  }, [path]);

  const queryKey = React.useMemo(
    () => ["workspace", "symbols", activeWorkspaceId ?? "__default__", path] as const,
    [activeWorkspaceId, path],
  );

  const symbolsQuery = useQuery({
    queryKey,
    queryFn: async () => {
      try {
        return await apiGet<SymbolsResponse>("/api/workspace/symbols", {
          query: { path: path! },
          timeoutMs: 60_000,
        });
      } catch (e) {
        if (e instanceof ApiRequestError && e.status === 404) {
          return {
            symbols: [],
            tree: [],
            path: path!,
            language: null,
            engine: "none",
          };
        }
        throw e;
      }
    },
    enabled: !!path && supported,
    staleTime: 2_000,
  });

  const refresh = React.useCallback(() => {
    if (!path || !supported) return;
    void queryClient.invalidateQueries({ queryKey });
  }, [path, supported, queryClient, queryKey]);

  const handleSymbolClick = React.useCallback(
    (line: number, col = 1) => {
      if (typeof window === "undefined" || !path) return;
      const side =
        splitEditorOpen && splitEditorActive === "right" ? "right" : "left";
      window.dispatchEvent(
        new CustomEvent("hermos:open-file", {
          detail: { path, line, column: col, side },
        }),
      );
    },
    [path, splitEditorOpen, splitEditorActive],
  );

  const toggleNode = React.useCallback((nodeKey: string) => {
    setCollapsedNodes((prev) => {
      const next = new Set(prev);
      if (next.has(nodeKey)) next.delete(nodeKey);
      else next.add(nodeKey);
      return next;
    });
  }, []);

  const tree = React.useMemo(
    () => symbolsQuery.data?.tree ?? [],
    [symbolsQuery.data?.tree],
  );
  const flatSymbols = React.useMemo(
    () => (symbolsQuery.data?.symbols ?? []).slice().sort((a, b) => a.line - b.line),
    [symbolsQuery.data?.symbols],
  );
  const engine = symbolsQuery.data?.engine;
  const totalCount =
    tree.length > 0 ? countTreeNodes(tree) : flatSymbols.length;

  const q = filter.trim().toLowerCase();
  const filteredFlat = React.useMemo(
    () => (q ? flatSymbols.filter((s) => s.name.toLowerCase().includes(q)) : flatSymbols),
    [flatSymbols, q],
  );
  const filteredTree = React.useMemo(
    () => (q ? filterTreeNodes(tree, q) : tree),
    [tree, q],
  );

  const cursorLine = editorCursor?.line ?? null;
  const activeFlatLine = React.useMemo(() => {
    if (cursorLine === null || filteredFlat.length === 0) return null;
    let best: number | null = null;
    for (const sym of filteredFlat) {
      if (sym.line <= cursorLine && (best === null || sym.line >= best)) {
        best = sym.line;
      }
    }
    return best;
  }, [cursorLine, filteredFlat]);

  const activeTreeKey = React.useMemo(() => {
    if (cursorLine === null || filteredTree.length === 0) return null;
    return findActiveTreeNodeKey(filteredTree, cursorLine);
  }, [cursorLine, filteredTree]);

  if (!path) {
    return (
      <OutlineEmpty
        icon={<FileText className="size-7 text-muted-foreground/40" />}
        title={t("no_file_open")}
        body={t("open_file_outline_desc")}
      />
    );
  }

  if (!supported) {
    return (
      <OutlineEmpty
        icon={<ListTree className="size-7 text-muted-foreground/40" />}
        title={t("no_symbols_file")}
        body={t("symbols_supported_exts_desc")}
      />
    );
  }

  if (symbolsQuery.isLoading) {
    return <OutlineSkeleton />;
  }

  if (symbolsQuery.error) {
    const errMsg =
      symbolsQuery.error instanceof ApiRequestError
        ? symbolsQuery.error.message
        : "Failed to load symbols";
    return (
      <div className={cn("flex h-full flex-col", className)}>
        <OutlineHeader
          path={path}
          count={null}
          onRefresh={refresh}
          refreshing={symbolsQuery.isFetching}
        />
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="text-center">
            <AlertTriangle className="mx-auto size-7 text-amber-500" />
            <p className="mt-2 text-xs text-muted-foreground">{errMsg}</p>
            <Button
              size="sm"
              variant="outline"
              className="mt-3 h-7 gap-1 text-xs"
              onClick={refresh}
            >
              <RefreshCw className="size-3" /> {t("retry")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (totalCount === 0) {
    return (
      <div className={cn("flex h-full flex-col", className)}>
        <OutlineHeader
          path={path}
          count={0}
          engine={engine}
          onRefresh={refresh}
          refreshing={symbolsQuery.isFetching}
        />
        <OutlineEmpty
          icon={<ListTree className="size-7 text-muted-foreground/40" />}
          title={t("no_symbols_found")}
          body={t("no_symbols_found_desc")}
        />
      </div>
    );
  }

  return (
    <div className={cn("flex h-full flex-col", className)}>
      <OutlineHeader
        path={path}
        count={totalCount}
        engine={engine}
        onRefresh={refresh}
        refreshing={symbolsQuery.isFetching}
      />
      <div className="border-b px-2.5 py-1.5">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute start-2 size-3 text-muted-foreground" />
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={tOr("filter_symbols", "Filter symbols…", langKey)}
            className="h-6 ps-6 text-xs"
          />
        </div>
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {tree.length > 0 && filteredTree.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 p-6 text-center">
            <p className="text-xs text-muted-foreground">
              {tOr("no_matching_symbols", "No matching symbols", langKey)}
            </p>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              onClick={() => setFilter("")}
            >
              {t("clear_search")}
            </Button>
          </div>
        ) : filteredTree.length > 0 ? (
          <ul className="py-1" role="tree" aria-label={t("symbols_in_file")}>
            {filteredTree.map((node, i) => (
              <SymbolTreeBranch
                key={`${node.name}-${node.line}-${i}`}
                node={node}
                depth={0}
                nodeKey={`${node.name}:${node.line}:${i}`}
                collapsedNodes={collapsedNodes}
                forceExpand={!!q}
                activeTreeKey={activeTreeKey}
                onToggle={toggleNode}
                onSelect={handleSymbolClick}
              />
            ))}
          </ul>
        ) : filteredFlat.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 p-6 text-center">
            <p className="text-xs text-muted-foreground">
              {tOr("no_matching_symbols", "No matching symbols", langKey)}
            </p>
            {q && (
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[11px]"
                onClick={() => setFilter("")}
              >
                {t("clear_search")}
              </Button>
            )}
          </div>
        ) : (
          <ul className="py-1" role="list" aria-label={t("symbols_in_file")}>
            {filteredFlat.map((sym, i) => {
              const label =
                sym.kind === "export" && sym.exportName
                  ? `export ${sym.exportName}`
                  : sym.name;
              const isCursorActive = activeFlatLine === sym.line;
              return (
                <li key={`${sym.line}-${sym.kind}-${i}`}>
                  <button
                    type="button"
                    aria-current={isCursorActive ? "location" : undefined}
                    data-active={isCursorActive ? "true" : undefined}
                    onClick={() => handleSymbolClick(sym.line, 1)}
                    className={cn(
                      "group flex w-full items-center gap-2 px-3 py-1 text-start text-xs transition-colors",
                      isCursorActive
                        ? "bg-brand/10 text-brand font-medium"
                        : "hover:bg-accent/60 focus-visible:bg-accent/60",
                      "focus-visible:outline-none",
                    )}
                    title={`${sym.kind} • line ${sym.line}`}
                  >
                    <SymbolKindIcon kind={sym.kind} className="size-3.5 shrink-0 text-brand" />
                    <span
                      className={cn(
                        "min-w-0 flex-1 truncate font-mono",
                        isCursorActive ? "text-brand" : "text-foreground/90",
                      )}
                    >
                      {label}
                    </span>
                    {sym.params && (
                      <span className="hidden shrink-0 truncate font-mono text-[10px] text-muted-foreground/70 sm:inline max-w-[120px]">
                        {sym.params}
                      </span>
                    )}
                    <span className="shrink-0 tabular-nums text-[10px] text-muted-foreground/70">
                      {sym.line}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </ScrollArea>
    </div>
  );
}

function SymbolTreeBranch({
  node,
  depth,
  nodeKey,
  collapsedNodes,
  forceExpand,
  activeTreeKey,
  onToggle,
  onSelect,
}: {
  node: LspSymbolNode;
  depth: number;
  nodeKey: string;
  collapsedNodes: Set<string>;
  forceExpand: boolean;
  activeTreeKey: string | null;
  onToggle: (key: string) => void;
  onSelect: (line: number, col: number) => void;
}) {
  const hasChildren = (node.children?.length ?? 0) > 0;
  const isOpen = forceExpand || !collapsedNodes.has(nodeKey);
  const isCursorActive = activeTreeKey === nodeKey;

  return (
    <li>
      <div
        data-active={isCursorActive ? "true" : undefined}
        className={cn(
          "group flex w-full items-center gap-1 pe-3 py-1 text-xs",
          isCursorActive ? "bg-brand/10 text-brand font-medium" : "hover:bg-accent/60",
        )}
        style={{ paddingInlineStart: `${8 + depth * 12}px` }}
      >
        {hasChildren ? (
          <button
            type="button"
            onClick={() => onToggle(nodeKey)}
            className="flex size-4 shrink-0 items-center justify-center rounded hover:bg-muted"
            aria-label={isOpen ? "Collapse" : "Expand"}
          >
            {isOpen ? (
              <ChevronDown className="size-3 text-muted-foreground" />
            ) : (
              <ChevronRight className="size-3 text-muted-foreground" />
            )}
          </button>
        ) : (
          <span className="w-4 shrink-0" />
        )}
        <button
          type="button"
          aria-current={isCursorActive ? "location" : undefined}
          onClick={() => onSelect(node.line, node.col)}
          className="flex min-w-0 flex-1 items-center gap-2 text-start focus-visible:outline-none"
          title={`${node.kind} • line ${node.line}`}
        >
          <SymbolKindIcon kind={node.kind} className="size-3.5 shrink-0 text-brand" />
          <span
            className={cn(
              "min-w-0 flex-1 truncate font-mono",
              isCursorActive ? "text-brand" : "text-foreground/90",
            )}
          >
            {node.name}
          </span>
          {node.detail && (
            <span className="hidden truncate font-mono text-[10px] text-muted-foreground/70 sm:inline max-w-[100px]">
              {node.detail}
            </span>
          )}
          <span className="shrink-0 tabular-nums text-[10px] text-muted-foreground/70">
            {node.line}
          </span>
        </button>
      </div>
      {hasChildren && isOpen && (
        <ul>
          {node.children!.map((child, idx) => (
            <SymbolTreeBranch
              key={`${nodeKey}:${child.name}:${child.line}:${idx}`}
              node={child}
              depth={depth + 1}
              nodeKey={`${nodeKey}:${child.name}:${child.line}:${idx}`}
              collapsedNodes={collapsedNodes}
              forceExpand={forceExpand}
              activeTreeKey={activeTreeKey}
              onToggle={onToggle}
              onSelect={onSelect}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function findActiveTreeNodeKey(
  nodes: LspSymbolNode[],
  line: number,
  prefix = "",
): string | null {
  let bestKey: string | null = null;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const key = prefix
      ? `${prefix}:${node.name}:${node.line}:${i}`
      : `${node.name}:${node.line}:${i}`;
    const inSpan =
      node.endLine !== undefined && node.endLine >= node.line
        ? line >= node.line && line <= node.endLine
        : line >= node.line;
    if (inSpan) {
      bestKey = key;
      if (node.children && node.children.length > 0) {
        const childHit = findActiveTreeNodeKey(node.children, line, key);
        if (childHit) bestKey = childHit;
      }
    }
  }
  return bestKey;
}

function countTreeNodes(nodes: LspSymbolNode[]): number {
  let count = 0;
  for (const n of nodes) {
    count += 1 + (n.children ? countTreeNodes(n.children) : 0);
  }
  return count;
}

function filterTreeNodes(nodes: LspSymbolNode[], q: string): LspSymbolNode[] {
  const out: LspSymbolNode[] = [];
  for (const n of nodes) {
    const filteredChildren = n.children ? filterTreeNodes(n.children, q) : [];
    if (n.name.toLowerCase().includes(q) || filteredChildren.length > 0) {
      out.push({
        ...n,
        children: filteredChildren.length > 0 ? filteredChildren : n.children,
      });
    }
  }
  return out;
}

function OutlineHeader({
  path,
  count,
  engine,
  onRefresh,
  refreshing,
}: {
  path: string;
  count: number | null;
  engine?: string;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const { t } = useTranslation();
  const name = path.split("/").pop() ?? path;
  return (
    <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b px-3">
      <div className="flex min-w-0 items-center gap-1.5">
        <ListTree className="size-3.5 shrink-0 text-brand" />
        <span className="truncate font-mono text-xs" title={path}>
          {name}
        </span>
        {count !== null && (
          <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
            {count}
          </span>
        )}
        {engine && engine !== "none" && (
          <Badge variant="outline" className="h-4 px-1 text-[9px] font-mono">
            {engine}
          </Badge>
        )}
      </div>
      <Button
        size="sm"
        variant="ghost"
        className="size-6 shrink-0 p-0"
        onClick={onRefresh}
        disabled={refreshing}
        aria-label={t("refresh_symbols")}
      >
        {refreshing ? (
          <Loader2 className="size-3 animate-spin" />
        ) : (
          <RefreshCw className="size-3" />
        )}
      </Button>
    </div>
  );
}

function OutlineEmpty({
  icon,
  title,
  body,
}: {
  icon: React.ReactNode;
  title: string;
  body: string;
}) {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <div className="text-center">
        <div className="mx-auto flex size-9 items-center justify-center">
          {icon}
        </div>
        <p className="mt-2 text-xs font-medium">{title}</p>
        <p className="mt-1 text-[11px] text-muted-foreground">{body}</p>
      </div>
    </div>
  );
}

function OutlineSkeleton() {
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b px-3">
        <div className="size-3.5 shrink-0 rounded bg-muted/60 animate-pulse" />
        <div className="h-3 w-24 shrink-0 rounded bg-muted/60 animate-pulse" />
        <div className="ms-auto size-3 shrink-0 rounded bg-muted/60 animate-pulse" />
      </div>
      <div className="flex-1 space-y-1 p-2">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="flex items-center gap-2 px-2 py-1">
            <div className="size-3.5 shrink-0 rounded bg-muted/60 animate-pulse" />
            <div
              className="h-3 shrink-0 rounded bg-muted/60 animate-pulse"
              style={{ width: `${60 + ((i * 17) % 80)}px` }}
            />
            <div className="ms-auto h-2.5 w-6 shrink-0 rounded bg-muted/40 animate-pulse" />
          </div>
        ))}
      </div>
    </div>
  );
}
