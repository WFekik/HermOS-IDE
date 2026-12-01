"use client";

import * as React from "react";
import {
  Plus,
  Search,
  Pin,
  Trash2,
  Pencil,
  MessageSquare,
  Folder,
  Settings,
  X,
  SearchX,
  ChevronDown,
  ChevronRight,
  Sparkles,
  CheckSquare,
  Square,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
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
import { ProjectSelector } from "@/components/ide/project-selector";
import { useAppStore } from "@/stores/app-store";
import { useTranslation } from "@/hooks/use-translation";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { isMacPlatform } from "@/lib/platform";
import { displayConversationTitle } from "@/lib/conversation-title";
import type { ConversationDTO } from "@/lib/types";

interface SidebarProps {
  onNavigate?: () => void;
  onOpenSettings?: () => void;
  onOpenCommand?: () => void;
}

export const Sidebar = React.memo(function Sidebar({ onNavigate, onOpenSettings, onOpenCommand }: SidebarProps) {
  const conversations = useAppStore((s) => s.conversations);
  const pendingConversations = useAppStore((s) => s.pendingConversations);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const selectConversation = useAppStore((s) => s.selectConversation);
  const createConversation = useAppStore((s) => s.createConversation);
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const togglePin = useAppStore((s) => s.togglePin);
  const renameConversation = useAppStore((s) => s.renameConversation);
  const loading = useAppStore((s) => s.loadingConversations);
  const searchConversations = useAppStore((s) => s.searchConversations);
  const streamingStateByConversation = useAppStore((s) => s.streamingStateByConversation);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedProjectId = useAppStore((s) => s.selectedProjectId);
  const collapsedProjects = useAppStore((s) => s.collapsedProjects);
  const selectProject = useAppStore((s) => s.selectProject);
  const toggleProjectCollapse = useAppStore((s) => s.toggleProjectCollapse);
  const renameWorkspace = useAppStore((s) => s.renameWorkspace);
  const deleteWorkspace = useAppStore((s) => s.deleteWorkspace);
  const bulkSelectMode = useAppStore((s) => s.bulkSelectMode);
  const selectedConversationIds = useAppStore((s) => s.selectedConversationIds);
  const bulkDeleting = useAppStore((s) => s.bulkDeleting);
  const setBulkSelectMode = useAppStore((s) => s.setBulkSelectMode);
  const toggleConversationSelected = useAppStore((s) => s.toggleConversationSelected);
  const selectAllConversations = useAppStore((s) => s.selectAllConversations);
  const clearSelectedConversations = useAppStore((s) => s.clearSelectedConversations);
  const bulkDeleteConversations = useAppStore((s) => s.bulkDeleteConversations);
  const { t } = useTranslation();
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => setMounted(true), []);
  const isMac = mounted && isMacPlatform();

  const [query, setQuery] = React.useState("");
  const [debouncedQuery, setDebouncedQuery] = React.useState("");
  const [serverResults, setServerResults] = React.useState<ConversationDTO[] | null>(null);
  const [deleteId, setDeleteId] = React.useState<string | null>(null);
  const [bulkDeleteConfirmOpen, setBulkDeleteConfirmOpen] = React.useState(false);

  // Project rename state
  const [renamingProjectId, setRenamingProjectId] = React.useState<string | null>(null);
  const [renameDraft, setRenameDraft] = React.useState("");
  const renameInputRef = React.useRef<HTMLInputElement | null>(null);

  // Project close confirmation
  const [confirmDeleteId, setConfirmCloseId] = React.useState<string | null>(null);

  const startRename = React.useCallback((ws: { id: string; name: string }) => {
    setRenamingProjectId(ws.id);
    setRenameDraft(ws.name);
    // Focus the input after render.
    requestAnimationFrame(() => renameInputRef.current?.focus());
  }, []);

  const commitRename = React.useCallback(async (workspaceId: string) => {
    const next = renameDraft.trim();
    if (!next || next.length > 64) {
      toast.error(t("project_name_length"));
      cancelRename();
      return;
    }
    if (renamingProjectId !== workspaceId) return;
    const ok = await renameWorkspace(workspaceId, next);
    if (ok) {
      toast.success(t("project_renamed"));
    } else {
      toast.error(t("rename_failed"));
    }
    setRenamingProjectId(null);
  }, [renameDraft, renamingProjectId, renameWorkspace, t]);

  const cancelRename = React.useCallback(() => {
    setRenamingProjectId(null);
    setRenameDraft("");
  }, []);

  const handleDeleteProject = React.useCallback(async (workspaceId: string) => {
    const ok = await deleteWorkspace(workspaceId);
    setConfirmCloseId(null);
    if (ok) {
      toast.success(t("project_closed"));
    } else {
      toast.error(t("delete_failed"));
    }
  }, [deleteWorkspace, t]);

  React.useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), 250);
    return () => clearTimeout(t);
  }, [query]);

  React.useEffect(() => {
    const q = debouncedQuery.trim();
    if (q.length < 3) {
      setServerResults(null);
      return;
    }
    let cancelled = false;
    searchConversations(q)
      .then((results) => {
        if (cancelled) return;
        setServerResults(results);
      })
      .catch(() => {
        if (cancelled) return;
        setServerResults(null);
      });
    return () => { cancelled = true; };
  }, [debouncedQuery, searchConversations]);

  const filtered = React.useMemo(() => {
    const all = [...conversations, ...pendingConversations] as ConversationDTO[];
    const sorted = [...all].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });
    const q = debouncedQuery.trim().toLowerCase();
    if (!q) return sorted;
    if (serverResults) {
      const ids = new Set(serverResults.map((c) => c.id));
      // Pending conversations have no server counterpart; include them if their title matches.
      const pendingMatches = sorted.filter(
        (c) => c.id.startsWith("pending-") && c.title.toLowerCase().includes(q),
      );
      const serverFiltered = sorted.filter((c) => ids.has(c.id));
      const merged = [...serverFiltered];
      for (const p of pendingMatches) {
        if (!merged.some((m) => m.id === p.id)) merged.push(p);
      }
      return merged;
    }
    return sorted.filter((c) => c.title.toLowerCase().includes(q));
  }, [conversations, pendingConversations, debouncedQuery, serverResults]);

  const clearSearch = React.useCallback(() => {
    setQuery("");
    setDebouncedQuery("");
    setServerResults(null);
  }, []);

  const onNew = async (workspaceId?: string) => {
    try {
      await createConversation(workspaceId ? { workspaceId } : undefined);
      toast.success(t("cmd_new_conversation"));
      onNavigate?.();
    } catch {
      toast.error(t("conversation_create_failed"));
    }
  };

  const isSearching = debouncedQuery.trim().length > 0;

  // Build project groups from ALL workspaces, plus an orphan bucket for
  // conversations whose workspaceId is absent or no longer exists.
  const projectsWithConversations = React.useMemo(() => {
    const workspaceIds = new Set(workspaces.map((w) => w.id));
    const convByWs = new Map<string, ConversationDTO[]>();
    const orphans: ConversationDTO[] = [];
    for (const c of filtered) {
      if (c.workspaceId && workspaceIds.has(c.workspaceId)) {
        let arr = convByWs.get(c.workspaceId);
        if (!arr) { arr = []; convByWs.set(c.workspaceId, arr); }
        arr.push(c);
      } else {
        orphans.push(c);
      }
    }
    const grouped = workspaces.map((w) => ({
      workspace: w,
      conversations: convByWs.get(w.id) ?? [],
    }));
    return { grouped, orphans };
  }, [filtered, workspaces]);

  // Always show all projects — selecting a project only highlights it,
  // never hides the others.
  const visible = projectsWithConversations;

  return (
    <aside className="relative flex h-full w-full min-w-0 flex-col bg-sidebar text-sidebar-foreground overflow-hidden">
      <Button
        variant="ghost"
        size="sm"
        className="md:hidden absolute end-2 top-2 z-10 size-7 p-0"
        aria-label={t("close")}
        onClick={onNavigate}
      >
        <X className="size-4" />
      </Button>

      {/* Top Header with project selector */}
      <div className="flex items-center px-3 pt-3 pb-1 pe-10 md:pe-3">
        <ProjectSelector className="flex-1 min-w-0" createOnSwitch={false} />
      </div>

      <div className="px-3 py-1.5 space-y-1.5">
        <div className="relative flex items-center gap-1">
          <div className="relative flex-1 min-w-0">
            <Search className="absolute start-2.5 top-1/2 -translate-y-1/2 size-3 text-muted-foreground pointer-events-none" />
            <Input
              placeholder={t("search_conversations")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  if (query) {
                    e.preventDefault();
                    clearSearch();
                  } else if (bulkSelectMode) {
                    e.preventDefault();
                    setBulkSelectMode(false);
                  }
                }
              }}
              className="h-7.5 ps-7.5 pe-7 text-xs bg-sidebar-accent/30 border-sidebar-border/50 rounded-lg focus-visible:ring-1"
              aria-label={t("search_conversations")}
            />
            {query && (
              <Button
                variant="ghost"
                size="sm"
                aria-label={t("clear")}
                onClick={clearSearch}
                className="absolute end-1 top-1/2 -translate-y-1/2 size-5 p-0 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </Button>
            )}
          </div>
          {conversations.length > 0 && (
            <Button
              variant={bulkSelectMode ? "secondary" : "ghost"}
              size="sm"
              className="size-7.5 p-0 shrink-0 text-muted-foreground hover:text-foreground"
              onClick={() => setBulkSelectMode(!bulkSelectMode)}
              aria-label={bulkSelectMode ? t("cancel") : t("ks_select_all_conversations")}
              title={t("ks_select_all_conversations")}
            >
              <CheckSquare className="size-3.5" />
            </Button>
          )}
        </div>
        {bulkSelectMode && (
          <div
            className="flex items-center justify-between gap-1 rounded-md border bg-sidebar-accent/40 px-2 py-1 text-[11px]"
            role="toolbar"
            aria-label={t("ks_select_all_conversations")}
          >
            <span className="font-mono text-muted-foreground tabular-nums">
              {selectedConversationIds.size}
            </span>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-[11px]"
                onClick={() =>
                  selectedConversationIds.size === conversations.length
                    ? clearSelectedConversations()
                    : selectAllConversations()
                }
              >
                {selectedConversationIds.size === conversations.length
                  ? t("clear")
                  : (t("all") !== "all" ? t("all") : "All")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-[11px] text-destructive hover:text-destructive"
                disabled={selectedConversationIds.size === 0 || bulkDeleting}
                onClick={() => setBulkDeleteConfirmOpen(true)}
              >
                <Trash2 className="size-3 me-1" />
                {t("delete")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-[11px]"
                onClick={() => setBulkSelectMode(false)}
              >
                {t("cancel")}
              </Button>
            </div>
          </div>
        )}
      </div>

      <ScrollArea className="flex-1 min-h-0">
        <div className="px-2 py-1 space-y-2">
          {loading && filtered.length === 0 ? (
            <div className="space-y-1.5 px-1 pt-1">
              {[...Array(4)].map((_, i) => (
                <div key={i} className="h-7 rounded-lg bg-accent/40 animate-pulse" />
              ))}
            </div>
          ) : (
            <>
              {visible.grouped.map(({ workspace, conversations: convs }) => {
                const isSelected = selectedProjectId === workspace.id;
                const isCollapsed = collapsedProjects.includes(workspace.id);
                const isRenaming = renamingProjectId === workspace.id;
                return (
                  <div key={workspace.id} className="space-y-0.5">
                    {/* Project header */}
                    <div
                      className={cn(
                        "group flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs cursor-pointer transition-colors",
                        isSelected
                          ? "bg-sidebar-accent/70 text-foreground font-medium"
                          : "text-muted-foreground hover:bg-sidebar-accent/40 hover:text-foreground",
                      )}
                      onClick={() => {
                        if (!isRenaming) selectProject(isSelected ? null : workspace.id);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setConfirmCloseId(workspace.id);
                      }}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          selectProject(isSelected ? null : workspace.id);
                        }
                      }}
                    >
                      <button
                        type="button"
                        className="size-4 p-0 shrink-0 flex items-center justify-center text-muted-foreground hover:text-foreground rounded"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleProjectCollapse(workspace.id);
                        }}
                        aria-label={isCollapsed ? t("expand_project") : t("collapse_project")}
                      >
                        {isCollapsed ? (
                          <ChevronRight className="size-3" />
                        ) : (
                          <ChevronDown className="size-3" />
                        )}
                      </button>
                      <Folder className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground transition-colors" />
                      {isRenaming ? (
                        <Input
                          ref={renameInputRef}
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={() => void commitRename(workspace.id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") { e.preventDefault(); void commitRename(workspace.id); }
                            if (e.key === "Escape") { e.preventDefault(); cancelRename(); }
                          }}
                          onClick={(e) => e.stopPropagation()}
                          maxLength={64}
                          className="h-6 text-xs font-medium px-1.5 py-0 flex-1 min-w-0"
                        />
                      ) : (
                        <span className="truncate font-medium flex-1 min-w-0 text-foreground/90" title={workspace.name}>
                          {workspace.name}
                        </span>
                      )}

                      <div className="ms-auto flex items-center gap-0.5 shrink-0">
                        {convs.length > 0 && !isCollapsed && (
                          <span className="text-[10px] text-muted-foreground/60 tabular-nums px-1 group-hover:hidden">
                            {convs.length}
                          </span>
                        )}
                        {/* Actions on hover */}
                        <div className="hidden group-hover:flex group-focus-within:flex items-center gap-0.5 shrink-0">
                          <Button
                            variant="ghost"
                            size="sm"
                            className="size-5 p-0 text-muted-foreground hover:text-foreground"
                            onClick={(e) => { e.stopPropagation(); void onNew(workspace.id); }}
                            aria-label={t("new_chat_in", { name: workspace.name })}
                            title={t("new_chat")}
                          >
                            <Plus className="size-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="size-5 p-0 text-muted-foreground hover:text-foreground"
                            onClick={(e) => { e.stopPropagation(); startRename(workspace); }}
                            aria-label={t("rename_x", { name: workspace.name })}
                            title={t("rename")}
                          >
                            <Pencil className="size-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="size-5 p-0 text-muted-foreground hover:text-destructive"
                            onClick={(e) => { e.stopPropagation(); setConfirmCloseId(workspace.id); }}
                            aria-label={t("delete_x", { name: workspace.name })}
                            title={t("delete")}
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        </div>
                      </div>
                    </div>

                    {/* Project conversations */}
                    {!isCollapsed && convs.length > 0 && (
                      <div className="ms-3 ps-2 border-s border-sidebar-border/30 space-y-0.5">
                        {convs.map((c) => {
                          const active = c.id === activeConversationId;
                          return (
                            <MemoizedConversationRow
                              key={c.id}
                              conversation={c}
                              active={active}
                              streaming={streamingStateByConversation[c.id]?.isStreaming ?? false}
                              query={debouncedQuery.trim()}
                              bulkSelectMode={bulkSelectMode}
                              selected={selectedConversationIds.has(c.id)}
                              onToggleSelect={() => toggleConversationSelected(c.id)}
                              onSelect={() => {
                                selectConversation(c.id);
                                onNavigate?.();
                              }}
                              onPin={() => void togglePin(c.id)}
                              onDelete={() => setDeleteId(c.id)}
                              onRename={(title) => renameConversation(c.id, title)}
                            />
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Orphan conversations (no workspace or deleted workspace) */}
              {visible.orphans.length > 0 && (
                <div className="space-y-0.5 pt-1">
                  <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
                    {t("general")}
                  </div>
                  <div className="space-y-0.5">
                    {visible.orphans.map((c) => {
                      const active = c.id === activeConversationId;
                      return (
                        <MemoizedConversationRow
                          key={c.id}
                          conversation={c}
                          active={active}
                          streaming={streamingStateByConversation[c.id]?.isStreaming ?? false}
                          query={debouncedQuery.trim()}
                          bulkSelectMode={bulkSelectMode}
                          selected={selectedConversationIds.has(c.id)}
                          onToggleSelect={() => toggleConversationSelected(c.id)}
                          onSelect={() => {
                            selectConversation(c.id);
                            onNavigate?.();
                          }}
                          onPin={() => void togglePin(c.id)}
                          onDelete={() => setDeleteId(c.id)}
                          onRename={(title) => renameConversation(c.id, title)}
                        />
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Empty state */}
              {visible.grouped.length === 0 && visible.orphans.length === 0 && !loading && (
                <div className="px-2 py-6 text-xs text-muted-foreground text-center">
                  {debouncedQuery ? (
                    <div className="flex flex-col items-center gap-1.5">
                      <SearchX className="size-4 text-muted-foreground/60" />
                      <span>{t("no_conversations")}</span>
                      <button
                        type="button"
                        onClick={clearSearch}
                        className="text-[11px] text-brand hover:underline"
                      >
                        {t("clear")}
                      </button>
                    </div>
                  ) : (
                    t("no_conversations")
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </ScrollArea>

      <div className="border-t border-sidebar-border p-2 space-y-1 shrink-0 min-w-0">
        <Button
          variant="outline"
          size="sm"
          className="w-full justify-start text-xs h-8 px-2.5 gap-2 min-w-0"
          onClick={() => {
            onNavigate?.();
            onOpenCommand?.();
          }}
        >
          <Search className="size-3.5 shrink-0" />
          <span className="truncate flex-1 text-start min-w-0">{t("quick_switch")}</span>
          <Badge variant="secondary" className="ms-auto text-[10px] font-mono shrink-0">
            {isMac ? "⌘K" : "Ctrl K"}
          </Badge>
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-start text-xs h-8 px-2.5 gap-2 min-w-0"
          onClick={() => {
            onNavigate?.();
            onOpenSettings?.();
          }}
        >
          <Settings className="size-3.5 shrink-0" />
          <span className="truncate flex-1 text-start min-w-0">{t("settings")}</span>
        </Button>
      </div>

      <AlertDialog open={deleteId !== null} onOpenChange={(o) => !o && setDeleteId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("delete_conversation_title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("delete_conversation_desc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={async () => {
                if (!deleteId) return;
                const ok = await deleteConversation(deleteId);
                setDeleteId(null);
                if (ok) toast.success(t("delete"));
              }}
            >
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={bulkDeleteConfirmOpen} onOpenChange={setBulkDeleteConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("delete_conversation_title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("delete_conversation_desc")} ({selectedConversationIds.size})
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={async () => {
                const ids = Array.from(selectedConversationIds).filter(
                  (id) => !id.startsWith("pending-"),
                );
                setBulkDeleteConfirmOpen(false);
                if (ids.length > 0) {
                  await bulkDeleteConversations(ids);
                }
                setBulkSelectMode(false);
              }}
            >
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmDeleteId !== null} onOpenChange={(o) => !o && setConfirmCloseId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("delete_project_title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("delete_project_desc")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => { if (confirmDeleteId) void handleDeleteProject(confirmDeleteId); }}
            >
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
});

/**
 * A single conversation row in the sidebar. When `showProjectBadge` is true,
 * a small folder dot is shown to indicate it belongs to a project.
 */
function ConversationRow({
  conversation,
  active,
  streaming,
  query,
  bulkSelectMode,
  selected,
  onToggleSelect,
  onSelect,
  onPin,
  onDelete,
  onRename,
}: {
  conversation: ConversationDTO;
  active: boolean;
  streaming: boolean;
  query: string;
  bulkSelectMode: boolean;
  selected: boolean;
  onToggleSelect: () => void;
  onSelect: () => void;
  onPin: () => void;
  onDelete: () => void;
  onRename: (title: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const generateTitle = useAppStore((s) => s.generateConversationTitle);
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(conversation.title);
  const [saving, setSaving] = React.useState(false);
  const [titling, setTitling] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const displayTitle = displayConversationTitle(conversation.title, t);

  const handleAutoTitle = async (e: React.MouseEvent) => {
    e.stopPropagation();
    setTitling(true);
    try {
      const newTitle = await generateTitle(conversation.id, { force: true });
      if (newTitle) toast.success(newTitle);
    } catch {
      toast.error(t("auto_title_failed") || "Title generation failed");
    } finally {
      setTitling(false);
    }
  };

  React.useEffect(() => {
    if (!editing) setDraft(conversation.title);
  }, [conversation.title, editing]);

  React.useEffect(() => {
    if (editing) {
      const el = inputRef.current;
      if (el) { el.focus(); el.select(); }
    }
  }, [editing]);

  const startRename = (e: React.MouseEvent) => {
    e.stopPropagation();
    setDraft(conversation.title);
    setEditing(true);
  };

  const cancel = () => {
    setDraft(conversation.title);
    setEditing(false);
  };

  const commit = async () => {
    const next = draft.trim();
    if (next.length < 1 || next.length > 100) {
      toast.error(t("title_length_error"));
      cancel();
      return;
    }
    if (next === conversation.title) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      const ok = await onRename(next);
      if (ok) {
        setEditing(false);
        toast.success(t("renamed"));
      } else {
        cancel();
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("rename_failed"));
      cancel();
    } finally {
      setSaving(false);
    }
  };

  const isPending = conversation.id.startsWith("pending-");

  return (
    <div
      className={cn(
        "group relative flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs cursor-pointer transition-colors",
        active
          ? "bg-sidebar-accent text-foreground font-medium"
          : "text-muted-foreground hover:bg-sidebar-accent/50 hover:text-foreground",
        bulkSelectMode && selected && "bg-brand/10 text-foreground",
        editing && "cursor-default",
        isPending && "opacity-60 italic",
      )}
      onClick={() => {
        if (editing) return;
        if (bulkSelectMode) {
          if (!isPending) onToggleSelect();
          return;
        }
        onSelect();
      }}
      role="button"
      tabIndex={0}
      aria-pressed={bulkSelectMode ? selected : undefined}
      onKeyDown={(e) => {
        if (editing) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (bulkSelectMode) {
            if (!isPending) onToggleSelect();
          } else {
            onSelect();
          }
        }
      }}
    >
      {bulkSelectMode && !isPending ? (
        selected ? (
          <CheckSquare className="size-3.5 shrink-0 text-brand" />
        ) : (
          <Square className="size-3.5 shrink-0 text-muted-foreground/60" />
        )
      ) : (
        <MessageSquare
          className={cn(
            "size-3.5 shrink-0 transition-colors",
            active ? "text-brand" : "text-muted-foreground/60 group-hover:text-foreground",
            isPending && "text-muted-foreground/40",
          )}
        />
      )}
      <div className="flex-1 min-w-0">
        {editing ? (
          <Input
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); void commit(); }
              else if (e.key === "Escape") { e.preventDefault(); cancel(); }
            }}
            onClick={(e) => e.stopPropagation()}
            disabled={saving}
            maxLength={100}
            aria-label={t("conversation_title")}
            className="h-6 text-xs font-medium px-1.5 py-0"
          />
        ) : (
          <div className="flex items-center gap-1.5 min-w-0" title={displayTitle}>
            {streaming && (
              <span className="size-1.5 rounded-full bg-brand animate-pulse shrink-0" />
            )}
            <span className="truncate text-xs leading-snug flex-1 min-w-0 font-normal">
              <HighlightedTitle title={displayTitle} query={query} />
            </span>
          </div>
        )}
      </div>

      {/* Hover actions */}
      {!editing && !bulkSelectMode && (
        <div className="hidden group-hover:flex group-focus-within:flex items-center gap-0.5 shrink-0">
          {!isPending && (
            <Button
              variant="ghost"
              size="sm"
              className="size-5 p-0 text-muted-foreground hover:text-foreground"
              aria-label={conversation.pinned ? t("unpin") : t("pin")}
              onClick={(e) => { e.stopPropagation(); onPin(); }}
            >
              <Pin className={cn("size-3", conversation.pinned ? "text-brand fill-brand" : "text-muted-foreground")} />
            </Button>
          )}
          {!isPending && (
            <Button
              variant="ghost"
              size="sm"
              className="size-5 p-0 text-muted-foreground hover:text-foreground"
              aria-label={t("auto_title") || "Auto-generate title"}
              title={t("auto_title") || "Auto-generate title"}
              disabled={titling}
              onClick={handleAutoTitle}
            >
              <Sparkles className={cn("size-3", titling && "animate-spin text-brand")} />
            </Button>
          )}
          <Button variant="ghost" size="sm" className="size-5 p-0 text-muted-foreground hover:text-foreground" aria-label={t("rename")} onClick={startRename}>
            <Pencil className="size-3 text-muted-foreground" />
          </Button>
          <Button variant="ghost" size="sm" className="size-5 p-0 text-muted-foreground hover:text-destructive" aria-label={t("delete")} onClick={(e) => { e.stopPropagation(); onDelete(); }}>
            <Trash2 className="size-3" />
          </Button>
        </div>
      )}
      {!editing && conversation.pinned && !isPending && (
        <Pin className="size-3 text-brand fill-brand shrink-0 group-hover:hidden" aria-hidden />
      )}
    </div>
  );
}

const MemoizedConversationRow = React.memo(ConversationRow, (prev, next) => {
  return (
    prev.active === next.active &&
    prev.streaming === next.streaming &&
    prev.query === next.query &&
    prev.bulkSelectMode === next.bulkSelectMode &&
    prev.selected === next.selected &&
    prev.conversation.id === next.conversation.id &&
    prev.conversation.title === next.conversation.title &&
    prev.conversation.pinned === next.conversation.pinned &&
    prev.conversation.updatedAt === next.conversation.updatedAt
  );
});

function HighlightedTitle({ title, query }: { title: string; query: string }) {
  if (!query) return <>{title}</>;
  const q = query.toLowerCase();
  const lower = title.toLowerCase();
  const idx = lower.indexOf(q);
  if (idx === -1) return <>{title}</>;
  const before = title.slice(0, idx);
  const match = title.slice(idx, idx + query.length);
  const after = title.slice(idx + query.length);
  return (
    <>
      {before}
      <mark className="bg-transparent text-brand font-semibold">{match}</mark>
      {after}
    </>
  );
}
