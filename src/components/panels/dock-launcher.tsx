"use client";

import * as React from "react";
import { QueryClientContext } from "@tanstack/react-query";
import {
  Search,
  X,
  GitBranch,
  FileCode,
  Terminal as TerminalIcon,
  Globe,
  FileText,
  ListTree,
  TriangleAlert,
  Sparkles,
  ChevronRight,
  ChevronDown,
  Plug,
  Puzzle,
  Bot,
  Loader2,
  ShieldAlert,
  CheckCircle2,
  AlertTriangle,
  Image as ImageIcon,
  Paperclip,
} from "lucide-react";
import { normalizeBrowserUrl } from "@/components/browser/types";
import { getEffectiveAttachments } from "@/components/ide/message-renderer";
import {
  fetchTree,
  workspaceKeys,
  type FileNode,
} from "@/components/workspace/types";
import { baseFileName, isMediaFilePath } from "@/lib/dock-tabs";
import { withInstanceTokenQuery } from "@/lib/instance-token";
import { useInstanceToken } from "@/hooks/use-instance-token";
import { cn, parsePartialJson } from "@/lib/utils";
import type { AttachmentDTO, BackgroundCommandStatusItem } from "@/lib/types";
import { useAppStore, isPendingConversationId, type RightPanelTab } from "@/stores/app-store";

interface LauncherPanelItem {
  id: string;
  label: string;
  keywords: string;
  icon: React.ComponentType<{ className?: string }>;
  panel?: RightPanelTab;
  action?: () => void;
}

interface LauncherSkillEntry {
  key: string;
  name: string;
  description?: string;
}

interface LauncherMediaEntry {
  key: string;
  title: string;
  subtitle?: string;
  src: string;
  filePath?: string;
  mimeType?: string;
  scope: "project" | "conversation";
}

function flattenWorkspaceFiles(nodes: FileNode[], limit = Number.POSITIVE_INFINITY): string[] {
  const out: string[] = [];
  const stack: FileNode[] = [...nodes].reverse();
  while (stack.length > 0 && out.length < limit) {
    const node = stack.pop()!;
    if (node.type === "file") {
      out.push(node.path);
    } else if (node.children && node.children.length > 0) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        stack.push(node.children[i]);
      }
    }
  }
  return out;
}

function splitParentDir(filePath: string): { name: string; dir: string } {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { name: normalized, dir: "" };
  return {
    name: normalized.slice(idx + 1),
    dir: normalized.slice(0, idx),
  };
}

function looksExplicitUrlOrHost(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|::1)(?::\d+)?(?:\/.*)?$/i.test(trimmed)) {
    return true;
  }
  if (/^[a-zA-Z0-9_.-]+:\d+(?:\/.*)?$/.test(trimmed)) return true;
  return false;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function SubagentStatusIcon({ status }: { status: string }) {
  if (status === "running" || status === "pending") {
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />;
  }
  if (status === "awaiting_permission") {
    return <ShieldAlert className="size-3.5 shrink-0 text-amber-500" />;
  }
  if (status === "completed") {
    return <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />;
  }
  return <AlertTriangle className="size-3.5 shrink-0 text-destructive" />;
}

function BgTaskStatusIcon({ item, running }: { item: BackgroundCommandStatusItem; running: boolean }) {
  if (running) {
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />;
  }
  if (item.exitCode !== undefined && item.exitCode !== 0) {
    return <AlertTriangle className="size-3.5 shrink-0 text-destructive" />;
  }
  return <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />;
}

export function DockLauncher() {
  const queryClient = React.useContext(QueryClientContext);
  const instanceToken = useInstanceToken();
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspace?.id ?? null);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const openFiles = useAppStore((s) => s.openFiles);
  const gitStatus = useAppStore((s) => s.gitStatus);
  const refreshGitStatus = useAppStore((s) => s.refreshGitStatus);
  const subagents = useAppStore((s) => s.subagents);
  const refreshSubagents = useAppStore((s) => s.refreshSubagents);
  const backgroundCommands = useAppStore((s) => s.backgroundCommands);
  const fetchBackgroundCommands = useAppStore((s) => s.fetchBackgroundCommands);
  const messages = useAppStore((s) => s.messages);
  const artifactsList = useAppStore((s) => s.artifactsList);
  const skills = useAppStore((s) => s.skills);
  const setRightPanelTab = useAppStore((s) => s.setRightPanelTab);
  const openNewBrowserTab = useAppStore((s) => s.openNewBrowserTab);
  const openFileDockTab = useAppStore((s) => s.openFileDockTab);
  const openMediaDockTab = useAppStore((s) => s.openMediaDockTab);
  const openSubagentDockTab = useAppStore((s) => s.openSubagentDockTab);

  const [query, setQuery] = React.useState("");
  const [highlightedIdx, setHighlightedIdx] = React.useState(0);
  const [extensionsOpen, setExtensionsOpen] = React.useState(false);
  const [workspaceTreeFiles, setWorkspaceTreeFiles] = React.useState<string[]>(() => {
    if (!activeWorkspaceId || !queryClient) return [];
    const cached = queryClient.getQueryData<{ tree?: FileNode[] }>(workspaceKeys.tree);
    return Array.isArray(cached?.tree) ? flattenWorkspaceFiles(cached.tree) : [];
  });
  const resultRefs = React.useRef<Map<string, HTMLButtonElement | null>>(new Map());

  React.useEffect(() => {
    if (gitStatus === null) {
      void refreshGitStatus();
    }
  }, [gitStatus, refreshGitStatus]);

  React.useEffect(() => {
    if (activeConversationId && !isPendingConversationId(activeConversationId)) {
      void refreshSubagents(activeConversationId);
    }
  }, [activeConversationId, refreshSubagents]);

  React.useEffect(() => {
    void fetchBackgroundCommands(activeConversationId ?? undefined);
  }, [activeConversationId, fetchBackgroundCommands]);

  React.useEffect(() => {
    if (!activeWorkspaceId) {
      setWorkspaceTreeFiles([]);
      return;
    }
    let cancelled = false;
    const applyTree = (data?: { tree?: FileNode[] }) => {
      if (cancelled) return;
      const paths = Array.isArray(data?.tree) ? flattenWorkspaceFiles(data.tree) : [];
      setWorkspaceTreeFiles(paths);
    };

    if (queryClient) {
      const cached = queryClient.getQueryData<{ tree?: FileNode[] }>(workspaceKeys.tree);
      if (Array.isArray(cached?.tree)) {
        applyTree(cached);
      } else {
        void queryClient
          .ensureQueryData({
            queryKey: workspaceKeys.tree,
            queryFn: fetchTree,
            staleTime: 30_000,
          })
          .then((res) => applyTree(res))
          .catch(() => {
            if (!cancelled) setWorkspaceTreeFiles([]);
          });
      }
      const unsub = queryClient.getQueryCache().subscribe((event) => {
        if (
          event?.query?.queryKey &&
          JSON.stringify(event.query.queryKey) === JSON.stringify(workspaceKeys.tree)
        ) {
          const next = queryClient.getQueryData<{ tree?: FileNode[] }>(workspaceKeys.tree);
          if (Array.isArray(next?.tree)) applyTree(next);
        }
      });
      return () => {
        cancelled = true;
        unsub();
      };
    }

    fetchTree()
      .then((res) => applyTree(res))
      .catch(() => {
        if (!cancelled) setWorkspaceTreeFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeWorkspaceId, queryClient]);

  const modifiedFiles = React.useMemo(() => {
    if (!gitStatus) return [];
    const seen = new Set<string>();
    const out: { path: string; status: string }[] = [];
    for (const bucket of [gitStatus.staged, gitStatus.modified, gitStatus.untracked]) {
      for (const item of bucket ?? []) {
        if (!item?.path || seen.has(item.path)) continue;
        seen.add(item.path);
        out.push({ path: item.path, status: item.status });
      }
    }
    return out;
  }, [gitStatus]);

  const searchableFiles = React.useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const f of modifiedFiles) {
      if (!seen.has(f.path)) {
        seen.add(f.path);
        out.push(f.path);
      }
    }
    for (const p of workspaceTreeFiles) {
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    for (const p of openFiles) {
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    return out;
  }, [modifiedFiles, workspaceTreeFiles, openFiles]);

  const mediaItems = React.useMemo<LauncherMediaEntry[]>(() => {
    const out: LauncherMediaEntry[] = [];
    const seen = new Set<string>();
    let shotSeq = 0;

    const addShot = (id: string, result: unknown) => {
      if (!result || typeof result !== "object") return;
      const rec = result as { dataUrl?: unknown; path?: unknown };
      const dataUrl = typeof rec.dataUrl === "string" ? rec.dataUrl : "";
      if (!dataUrl.startsWith("data:image/")) return;
      const key = `shot:${id}`;
      if (seen.has(key)) return;
      seen.add(key);
      shotSeq += 1;
      const fileName =
        typeof rec.path === "string" && rec.path.trim()
          ? baseFileName(rec.path)
          : `Screenshot ${shotSeq}.png`;
      out.push({
        key,
        title: fileName,
        subtitle: "Browser capture",
        src: dataUrl,
        mimeType: "image/png",
        scope: "conversation",
      });
    };

    for (const msg of messages) {
      for (const tc of msg.toolCalls ?? []) {
        if (tc.name === "browser_screenshot") addShot(tc.id, tc.result);
      }
      for (const tc of msg.liveToolCalls ?? []) {
        if (tc.name === "browser_screenshot") addShot(tc.id, tc.result);
      }
    }

    for (const artPath of artifactsList) {
      if (!isMediaFilePath(artPath)) continue;
      const key = `artifact:${artPath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const convQuery = activeConversationId
        ? `&conversationId=${encodeURIComponent(activeConversationId)}`
        : "";
      out.push({
        key,
        title: baseFileName(artPath),
        subtitle: "Artifact",
        src: withInstanceTokenQuery(`/api/workspace/file?raw=true&path=${encodeURIComponent(artPath)}${convQuery}`, instanceToken),
        filePath: artPath,
        scope: "conversation",
      });
    }

    let wsMediaCount = 0;
    for (const filePath of searchableFiles) {
      if (wsMediaCount >= 200) break;
      if (!isMediaFilePath(filePath)) continue;
      const key = `file:${filePath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      wsMediaCount += 1;
      const { name, dir } = splitParentDir(filePath);
      out.push({
        key,
        title: name,
        subtitle: dir || "Workspace",
        src: withInstanceTokenQuery(`/api/workspace/file?raw=true&path=${encodeURIComponent(filePath)}`, instanceToken),
        filePath,
        scope: "project",
      });
    }

    return out;
  }, [messages, artifactsList, activeConversationId, searchableFiles, instanceToken]);

  const uploads = React.useMemo(() => {
    const seen = new Set<string>();
    const out: AttachmentDTO[] = [];
    for (const msg of messages) {
      for (const att of getEffectiveAttachments(msg)) {
        const key = att.id || `${att.name}:${att.path ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(att);
      }
    }
    return out;
  }, [messages]);

  const skillsByKey = React.useMemo(() => {
    const map = new Map<string, { name: string; description?: string }>();
    for (const sk of skills) {
      map.set(sk.name.toLowerCase(), { name: sk.name, description: sk.description });
    }
    return map;
  }, [skills]);

  const skillsUsed = React.useMemo<LauncherSkillEntry[]>(() => {
    const map = new Map<string, LauncherSkillEntry>();
    for (const msg of messages) {
      for (const tc of msg.toolCalls ?? []) {
        if (tc.name !== "load_skill") continue;
        const raw = tc.args?.name;
        if (typeof raw !== "string" || !raw.trim()) continue;
        const clean = raw.trim();
        const key = clean.toLowerCase();
        if (!map.has(key)) {
          const meta = skillsByKey.get(key);
          map.set(key, { key, name: meta?.name ?? clean, description: meta?.description });
        }
      }
      for (const tc of msg.liveToolCalls ?? []) {
        if (tc.name !== "load_skill") continue;
        const parsed = tc.parsedArgs ?? parsePartialJson(tc.args);
        const raw = parsed && typeof parsed === "object" ? (parsed as { name?: unknown }).name : undefined;
        if (typeof raw !== "string" || !raw.trim()) continue;
        const clean = raw.trim();
        const key = clean.toLowerCase();
        if (!map.has(key)) {
          const meta = skillsByKey.get(key);
          map.set(key, { key, name: meta?.name ?? clean, description: meta?.description });
        }
      }
    }
    return Array.from(map.values());
  }, [messages, skillsByKey]);

  const primaryActions = React.useMemo<LauncherPanelItem[]>(
    () => [
      { id: "review", label: "Review", keywords: "git review diff changes", icon: GitBranch, panel: "git" },
      { id: "open-file", label: "Open File", keywords: "files workspace editor", icon: FileCode, panel: "files" },
      { id: "terminal", label: "Terminal", keywords: "shell console bash pwsh", icon: TerminalIcon, panel: "terminal" },
      {
        id: "browser",
        label: "Browser",
        keywords: "web preview url",
        icon: Globe,
        action: () => {
          openNewBrowserTab();
        },
      },
      { id: "office", label: "Office", keywords: "docx pptx xlsx pdf document", icon: FileText, panel: "office" },
      { id: "outline", label: "Outline", keywords: "symbols headings structure", icon: ListTree, panel: "outline" },
      { id: "problems", label: "Problems", keywords: "errors warnings diagnostics", icon: TriangleAlert, panel: "problems" },
      { id: "artifacts", label: "Artifacts", keywords: "outputs previews", icon: Sparkles, panel: "artifacts" },
    ],
    [openNewBrowserTab],
  );

  const extensionActions = React.useMemo<LauncherPanelItem[]>(
    () => [
      { id: "plugins", label: "Plugins", keywords: "extensions plugins", icon: Puzzle, panel: "plugins" },
      { id: "mcp", label: "MCP", keywords: "model context protocol servers", icon: Plug, panel: "mcp" },
      { id: "skills", label: "Skills", keywords: "skills instructions", icon: Sparkles, panel: "skills" },
    ],
    [],
  );

  const allPanelActions = React.useMemo(
    () => [
      ...primaryActions,
      ...extensionActions,
      { id: "subagents", label: "Subagents", keywords: "agents background", icon: Bot, panel: "subagents" as const },
    ],
    [primaryActions, extensionActions],
  );

  const trimmedQuery = query.trim();
  const qLower = trimmedQuery.toLowerCase();

  const filteredPanels = React.useMemo(() => {
    if (!qLower) return [];
    return allPanelActions.filter(
      (item) =>
        item.label.toLowerCase().includes(qLower) ||
        (item.panel && item.panel.toLowerCase().includes(qLower)) ||
        item.keywords.includes(qLower),
    );
  }, [allPanelActions, qLower]);

  const filteredFiles = React.useMemo(() => {
    if (!qLower) return [];
    const out: string[] = [];
    for (const p of searchableFiles) {
      if (p.toLowerCase().includes(qLower)) {
        out.push(p);
        if (out.length >= 20) break;
      }
    }
    return out;
  }, [searchableFiles, qLower]);

  const filteredSubagents = React.useMemo(() => {
    if (!qLower) return [];
    return subagents.filter(
      (s) => s.name.toLowerCase().includes(qLower) || (s.task ?? "").toLowerCase().includes(qLower),
    );
  }, [subagents, qLower]);

  const filteredSkills = React.useMemo(() => {
    if (!qLower) return [];
    return skills.filter(
      (s) => s.name.toLowerCase().includes(qLower) || (s.description ?? "").toLowerCase().includes(qLower),
    );
  }, [skills, qLower]);

  const filteredUploads = React.useMemo(() => {
    if (!qLower) return [];
    return uploads.filter((u) => u.name.toLowerCase().includes(qLower));
  }, [uploads, qLower]);

  const filteredMedia = React.useMemo(() => {
    if (!qLower) return [];
    return mediaItems.filter(
      (m) =>
        m.title.toLowerCase().includes(qLower) ||
        (m.filePath ?? "").toLowerCase().includes(qLower) ||
        (m.subtitle ?? "").toLowerCase().includes(qLower),
    );
  }, [mediaItems, qLower]);

  const bgItems = React.useMemo(() => {
    const running = (backgroundCommands.running ?? []).map((item) => ({ item, running: true }));
    const recent = (backgroundCommands.recentCompleted ?? []).map((item) => ({ item, running: false }));
    return [...running, ...recent];
  }, [backgroundCommands]);

  const triggerPanelAction = React.useCallback(
    (item: LauncherPanelItem) => {
      if (item.action) {
        item.action();
      } else if (item.panel) {
        setRightPanelTab(item.panel);
      }
    },
    [setRightPanelTab],
  );

  const handleMediaClick = React.useCallback(
    (entry: LauncherMediaEntry) => {
      openMediaDockTab({
        key: entry.key,
        src: entry.src,
        title: entry.title,
        filePath: entry.filePath,
        mimeType: entry.mimeType,
        scope: entry.scope,
      });
    },
    [openMediaDockTab],
  );

  const handleAttachmentClick = React.useCallback(
    (att: AttachmentDTO) => {
      const cleanPath = att.path
        ? att.path.replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, "")
        : undefined;
      const isImage =
        att.type.toLowerCase().startsWith("image/") ||
        isMediaFilePath(att.name || cleanPath || "");
      if (isImage) {
        const src = withInstanceTokenQuery(
          cleanPath && !att.id
            ? `/api/workspace/file?raw=true&path=${encodeURIComponent(cleanPath)}`
            : `/api/attachments/${encodeURIComponent(att.id)}`,
          instanceToken,
        );
        openMediaDockTab({
          key: att.id ? `att:${att.id}` : `att:${cleanPath ?? att.name}`,
          src,
          title: att.name || "Image",
          filePath: cleanPath,
          mimeType: att.type || undefined,
          sizeBytes: att.size,
          scope: "conversation",
        });
        return;
      }
      if (cleanPath && !att.persisted) {
        openFileDockTab(cleanPath);
        return;
      }
      if (att.id) {
        window.open(
          withInstanceTokenQuery(`/api/attachments/${encodeURIComponent(att.id)}`, instanceToken),
          "_blank",
          "noopener,noreferrer",
        );
      }
    },
    [openFileDockTab, openMediaDockTab, instanceToken],
  );

  const searchEntries = React.useMemo(() => {
    if (!trimmedQuery) return [] as Array<{ id: string; onSelect: () => void }>;
    const list: Array<{ id: string; onSelect: () => void }> = [];
    for (const item of filteredPanels) {
      list.push({ id: `panel:${item.id}`, onSelect: () => triggerPanelAction(item) });
    }
    for (const filePath of filteredFiles) {
      list.push({ id: `file:${filePath}`, onSelect: () => openFileDockTab(filePath) });
    }
    for (const sa of filteredSubagents) {
      list.push({ id: `subagent:${sa.id}`, onSelect: () => openSubagentDockTab(sa.id, sa.name) });
    }
    for (const att of filteredUploads) {
      list.push({
        id: `upload:${att.id || att.name}`,
        onSelect: () => handleAttachmentClick(att),
      });
    }
    for (const item of filteredMedia.slice(0, 10)) {
      list.push({ id: `media:${item.key}`, onSelect: () => handleMediaClick(item) });
    }
    for (const sk of filteredSkills) {
      list.push({ id: `skill:${sk.id}`, onSelect: () => setRightPanelTab("skills") });
    }
    return list;
  }, [
    trimmedQuery,
    filteredPanels,
    filteredFiles,
    filteredSubagents,
    filteredUploads,
    filteredMedia,
    filteredSkills,
    triggerPanelAction,
    openFileDockTab,
    openSubagentDockTab,
    handleAttachmentClick,
    handleMediaClick,
    setRightPanelTab,
  ]);

  const entryIndexById = React.useMemo(() => {
    const map = new Map<string, number>();
    searchEntries.forEach((entry, i) => map.set(entry.id, i));
    return map;
  }, [searchEntries]);

  React.useEffect(() => {
    setHighlightedIdx(0);
  }, [qLower]);

  React.useEffect(() => {
    if (searchEntries.length === 0) {
      setHighlightedIdx(-1);
    } else if (highlightedIdx < 0 || highlightedIdx >= searchEntries.length) {
      setHighlightedIdx(0);
    }
  }, [searchEntries.length, highlightedIdx]);

  const activeHighlightedId =
    highlightedIdx >= 0 && highlightedIdx < searchEntries.length
      ? searchEntries[highlightedIdx].id
      : null;

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" && searchEntries.length > 0) {
      e.preventDefault();
      const next = highlightedIdx < 0 ? 0 : (highlightedIdx + 1) % searchEntries.length;
      setHighlightedIdx(next);
      const id = searchEntries[next]?.id;
      if (id) resultRefs.current.get(id)?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    if (e.key === "ArrowUp" && searchEntries.length > 0) {
      e.preventDefault();
      const next =
        highlightedIdx < 0
          ? searchEntries.length - 1
          : (highlightedIdx - 1 + searchEntries.length) % searchEntries.length;
      setHighlightedIdx(next);
      const id = searchEntries[next]?.id;
      if (id) resultRefs.current.get(id)?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    if (e.key !== "Enter" || !trimmedQuery) return;
    e.preventDefault();

    if (looksExplicitUrlOrHost(trimmedQuery)) {
      openNewBrowserTab(normalizeBrowserUrl(trimmedQuery));
      return;
    }

    if (highlightedIdx >= 0 && highlightedIdx < searchEntries.length) {
      searchEntries[highlightedIdx].onSelect();
      return;
    }

    const exactPanel = allPanelActions.find(
      (p) => p.label.toLowerCase() === qLower || p.panel?.toLowerCase() === qLower,
    );
    if (exactPanel) {
      triggerPanelAction(exactPanel);
      return;
    }

    const exactFile = searchableFiles.find(
      (p) => p.toLowerCase() === qLower || splitParentDir(p).name.toLowerCase() === qLower,
    );
    if (exactFile) {
      openFileDockTab(exactFile);
      return;
    }

    openNewBrowserTab(normalizeBrowserUrl(trimmedQuery));
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-card text-foreground overflow-y-auto px-3 py-3 gap-4">
      <div className="relative shrink-0">
        <Search className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder="Search files, panels, or enter a URL"
          aria-label="Search files, panels, or enter a URL"
          className="h-8 w-full rounded-full border border-border/70 bg-muted/40 ps-8 pe-7 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring transition-colors"
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery("")}
            aria-label="Clear search"
            className="absolute end-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>

      {trimmedQuery ? (
        <div role="listbox" aria-label="Search results" className="flex flex-col gap-3 min-w-0">
          {filteredPanels.length > 0 && (
            <section className="flex flex-col gap-0.5">
              <div className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">Panels</div>
              {filteredPanels.map((item) => {
                const entryId = `panel:${item.id}`;
                const isHighlighted = activeHighlightedId === entryId;
                return (
                  <button
                    key={item.id}
                    ref={(el) => {
                      if (el) resultRefs.current.set(entryId, el);
                      else resultRefs.current.delete(entryId);
                    }}
                    type="button"
                    role="option"
                    aria-selected={isHighlighted}
                    data-highlighted={isHighlighted ? "true" : undefined}
                    onMouseEnter={() => {
                      const idx = entryIndexById.get(entryId);
                      if (idx !== undefined) setHighlightedIdx(idx);
                    }}
                    onClick={() => triggerPanelAction(item)}
                    className={cn(
                      "flex items-center gap-2.5 rounded-md px-2 py-1.5 text-xs text-left transition-colors",
                      isHighlighted
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/60",
                    )}
                  >
                    <item.icon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </section>
          )}

          {filteredFiles.length > 0 && (
            <section className="flex flex-col gap-0.5">
              <div className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">Files</div>
              {filteredFiles.map((filePath) => {
                const { name, dir } = splitParentDir(filePath);
                const entryId = `file:${filePath}`;
                const isHighlighted = activeHighlightedId === entryId;
                return (
                  <button
                    key={filePath}
                    ref={(el) => {
                      if (el) resultRefs.current.set(entryId, el);
                      else resultRefs.current.delete(entryId);
                    }}
                    type="button"
                    role="option"
                    aria-selected={isHighlighted}
                    data-highlighted={isHighlighted ? "true" : undefined}
                    onMouseEnter={() => {
                      const idx = entryIndexById.get(entryId);
                      if (idx !== undefined) setHighlightedIdx(idx);
                    }}
                    onClick={() => openFileDockTab(filePath)}
                    className={cn(
                      "flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-left transition-colors min-w-0",
                      isHighlighted
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/60",
                    )}
                  >
                    <FileCode className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate font-medium">{name}</span>
                    {dir && <span className="truncate text-[11px] text-muted-foreground ms-auto">{dir}</span>}
                  </button>
                );
              })}
            </section>
          )}

          {filteredSubagents.length > 0 && (
            <section className="flex flex-col gap-0.5">
              <div className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">Subagents</div>
              {filteredSubagents.map((sa) => {
                const entryId = `subagent:${sa.id}`;
                const isHighlighted = activeHighlightedId === entryId;
                return (
                  <button
                    key={sa.id}
                    ref={(el) => {
                      if (el) resultRefs.current.set(entryId, el);
                      else resultRefs.current.delete(entryId);
                    }}
                    type="button"
                    role="option"
                    aria-selected={isHighlighted}
                    data-highlighted={isHighlighted ? "true" : undefined}
                    onMouseEnter={() => {
                      const idx = entryIndexById.get(entryId);
                      if (idx !== undefined) setHighlightedIdx(idx);
                    }}
                    onClick={() => openSubagentDockTab(sa.id, sa.name)}
                    className={cn(
                      "flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-left transition-colors min-w-0",
                      isHighlighted
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/60",
                    )}
                  >
                    <SubagentStatusIcon status={sa.status} />
                    <span className="truncate">{sa.name}</span>
                  </button>
                );
              })}
            </section>
          )}

          {filteredUploads.length > 0 && (
            <section className="flex flex-col gap-0.5">
              <div className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">Uploads</div>
              {filteredUploads.map((att) => {
                const entryId = `upload:${att.id || att.name}`;
                const isHighlighted = activeHighlightedId === entryId;
                return (
                  <button
                    key={att.id || att.name}
                    ref={(el) => {
                      if (el) resultRefs.current.set(entryId, el);
                      else resultRefs.current.delete(entryId);
                    }}
                    type="button"
                    role="option"
                    aria-selected={isHighlighted}
                    data-highlighted={isHighlighted ? "true" : undefined}
                    onMouseEnter={() => {
                      const idx = entryIndexById.get(entryId);
                      if (idx !== undefined) setHighlightedIdx(idx);
                    }}
                    onClick={() => handleAttachmentClick(att)}
                    className={cn(
                      "flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-left transition-colors min-w-0",
                      isHighlighted
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/60",
                    )}
                  >
                    {att.type.startsWith("image/") || isMediaFilePath(att.name) ? (
                      <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate">{att.name}</span>
                  </button>
                );
              })}
            </section>
          )}

          {filteredMedia.length > 0 && (
            <section className="flex flex-col gap-0.5">
              <div className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">
                Media &amp; Screenshots
              </div>
              {filteredMedia.slice(0, 10).map((item) => {
                const entryId = `media:${item.key}`;
                const isHighlighted = activeHighlightedId === entryId;
                return (
                  <button
                    key={item.key}
                    ref={(el) => {
                      if (el) resultRefs.current.set(entryId, el);
                      else resultRefs.current.delete(entryId);
                    }}
                    type="button"
                    role="option"
                    aria-selected={isHighlighted}
                    data-highlighted={isHighlighted ? "true" : undefined}
                    onMouseEnter={() => {
                      const idx = entryIndexById.get(entryId);
                      if (idx !== undefined) setHighlightedIdx(idx);
                    }}
                    onClick={() => handleMediaClick(item)}
                    className={cn(
                      "flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-left transition-colors min-w-0",
                      isHighlighted
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/60",
                    )}
                  >
                    <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">{item.title}</span>
                    {item.subtitle && (
                      <span className="truncate text-[11px] text-muted-foreground ms-auto">
                        {item.subtitle}
                      </span>
                    )}
                  </button>
                );
              })}
            </section>
          )}

          {filteredSkills.length > 0 && (
            <section className="flex flex-col gap-0.5">
              <div className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">Skills</div>
              {filteredSkills.map((sk) => {
                const entryId = `skill:${sk.id}`;
                const isHighlighted = activeHighlightedId === entryId;
                return (
                  <button
                    key={sk.id}
                    ref={(el) => {
                      if (el) resultRefs.current.set(entryId, el);
                      else resultRefs.current.delete(entryId);
                    }}
                    type="button"
                    role="option"
                    aria-selected={isHighlighted}
                    data-highlighted={isHighlighted ? "true" : undefined}
                    onMouseEnter={() => {
                      const idx = entryIndexById.get(entryId);
                      if (idx !== undefined) setHighlightedIdx(idx);
                    }}
                    onClick={() => setRightPanelTab("skills")}
                    className={cn(
                      "flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-left transition-colors min-w-0",
                      isHighlighted
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-accent/60",
                    )}
                  >
                    <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">{sk.name}</span>
                  </button>
                );
              })}
            </section>
          )}

          <button
            type="button"
            onClick={() => openNewBrowserTab(normalizeBrowserUrl(trimmedQuery))}
            className="flex items-center gap-2.5 rounded-md border border-border/50 px-2.5 py-1.5 text-xs text-left hover:bg-accent/60 transition-colors min-w-0"
          >
            <Globe className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">Open in Browser: {trimmedQuery}</span>
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-4 min-w-0">
          <section className="flex flex-col gap-0.5">
            {primaryActions.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => triggerPanelAction(item)}
                className="flex items-center justify-between rounded-md px-2 py-1.5 text-xs text-left hover:bg-accent/60 transition-colors"
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <item.icon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.id === "review" && modifiedFiles.length > 0 && (
                  <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
                    {modifiedFiles.length}
                  </span>
                )}
              </button>
            ))}

            <button
              type="button"
              onClick={() => setExtensionsOpen((v) => !v)}
              aria-expanded={extensionsOpen}
              className="flex items-center justify-between rounded-md px-2 py-1.5 text-xs text-left text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors"
            >
              <span className="flex items-center gap-2.5">
                {extensionsOpen ? (
                  <ChevronDown className="size-3.5 shrink-0" />
                ) : (
                  <ChevronRight className="size-3.5 shrink-0" />
                )}
                <span>Extensions</span>
              </span>
            </button>

            {extensionsOpen && (
              <div className="flex flex-col gap-0.5 ps-4">
                {extensionActions.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => triggerPanelAction(item)}
                    className="flex items-center gap-2.5 rounded-md px-2 py-1.5 text-xs text-left hover:bg-accent/60 transition-colors"
                  >
                    <item.icon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">{item.label}</span>
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="flex flex-col gap-1 min-w-0">
            <div className="flex items-center justify-between px-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                Subagents <span className="tabular-nums opacity-75">{subagents.length}</span>
              </span>
              {subagents.length > 0 && (
                <button
                  type="button"
                  onClick={() => setRightPanelTab("subagents")}
                  className="text-[11px] text-muted-foreground hover:text-foreground transition-colors"
                >
                  See all
                </button>
              )}
            </div>
            {subagents.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {subagents.slice(0, 4).map((sa) => (
                  <button
                    key={sa.id}
                    type="button"
                    onClick={() => openSubagentDockTab(sa.id, sa.name)}
                    className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-left hover:bg-accent/60 transition-colors min-w-0"
                  >
                    <SubagentStatusIcon status={sa.status} />
                    <span className="truncate">{sa.name}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="px-2 py-1 text-[11px] text-muted-foreground/75">No subagents yet</div>
            )}
          </section>

          <section className="flex flex-col gap-1 min-w-0">
            <div className="flex items-center justify-between px-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                Background Tasks <span className="tabular-nums opacity-75">{bgItems.length}</span>
              </span>
              {bgItems.length > 5 && (
                <button
                  type="button"
                  onClick={() => setRightPanelTab("terminal")}
                  className="text-[11px] text-muted-foreground hover:text-foreground transition-colors"
                >
                  See all
                </button>
              )}
            </div>
            {bgItems.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {bgItems.slice(0, 5).map(({ item, running }) => (
                  <button
                    key={item.commandId}
                    type="button"
                    onClick={() => setRightPanelTab("terminal")}
                    className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-left hover:bg-accent/60 transition-colors min-w-0"
                  >
                    <BgTaskStatusIcon item={item} running={running} />
                    <span className="truncate font-mono text-[11px]">{item.command}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="px-2 py-1 text-[11px] text-muted-foreground/75">No active background tasks</div>
            )}
          </section>

          <section className="flex flex-col gap-1 min-w-0">
            <div className="flex items-center justify-between px-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                Modified Files <span className="tabular-nums opacity-75">{modifiedFiles.length}</span>
              </span>
              {modifiedFiles.length > 0 && (
                <button
                  type="button"
                  onClick={() => setRightPanelTab("git")}
                  className="text-[11px] text-muted-foreground hover:text-foreground transition-colors"
                >
                  See all
                </button>
              )}
            </div>
            {modifiedFiles.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {modifiedFiles.slice(0, 6).map((file) => {
                  const { name, dir } = splitParentDir(file.path);
                  return (
                    <button
                      key={file.path}
                      type="button"
                      onClick={() => openFileDockTab(file.path)}
                      className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-left hover:bg-accent/60 transition-colors min-w-0"
                    >
                      <FileCode className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{name}</span>
                      {dir && (
                        <span className="truncate text-[11px] text-muted-foreground ms-auto">{dir}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="px-2 py-1 text-[11px] text-muted-foreground/75">Working tree clean</div>
            )}
          </section>

          <section className="flex flex-col gap-1 min-w-0">
            <div className="flex items-center justify-between px-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                Uploads <span className="tabular-nums opacity-75">{uploads.length}</span>
              </span>
            </div>
            {uploads.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {uploads.slice(0, 6).map((att) => {
                  const isImage =
                    att.type.startsWith("image/") || isMediaFilePath(att.name || att.path || "");
                  return (
                    <button
                      key={att.id || `${att.name}:${att.path ?? ""}`}
                      type="button"
                      onClick={() => handleAttachmentClick(att)}
                      className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-left hover:bg-accent/60 transition-colors min-w-0"
                    >
                      {isImage ? (
                        <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span className="truncate">{att.name}</span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="px-2 py-1 text-[11px] text-muted-foreground/75">No uploads in this chat</div>
            )}
          </section>

          <section className="flex flex-col gap-1 min-w-0">
            <div className="flex items-center justify-between px-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                Media &amp; Screenshots <span className="tabular-nums opacity-75">{mediaItems.length}</span>
              </span>
            </div>
            {mediaItems.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {mediaItems.slice(0, 6).map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => handleMediaClick(item)}
                    className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-left hover:bg-accent/60 transition-colors min-w-0"
                  >
                    <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">{item.title}</span>
                    {item.subtitle && (
                      <span className="truncate text-[11px] text-muted-foreground ms-auto">
                        {item.subtitle}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            ) : (
              <div className="px-2 py-1 text-[11px] text-muted-foreground/75">
                No screenshots or image files yet
              </div>
            )}
          </section>

          <section className="flex flex-col gap-1 min-w-0">
            <div className="flex items-center justify-between px-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                Skills Used <span className="tabular-nums opacity-75">{skillsUsed.length}</span>
              </span>
            </div>
            {skillsUsed.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {skillsUsed.map((sk) => (
                  <button
                    key={sk.key}
                    type="button"
                    onClick={() => setRightPanelTab("skills")}
                    className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-left hover:bg-accent/60 transition-colors min-w-0"
                  >
                    <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="truncate">{sk.name}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="px-2 py-1 text-[11px] text-muted-foreground/75">No skills loaded yet</div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
