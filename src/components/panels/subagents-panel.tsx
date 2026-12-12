"use client";

import * as React from "react";
import { formatDistanceToNow } from "date-fns";
import {
  Bot,
  Trash2,
  RefreshCw,
  AlertTriangle,
  Clock,
  ChevronRight,
  Loader2,
  Compass,
  ShieldAlert,
  Square,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAppStore, isPendingConversationId } from "@/stores/app-store";
import { panelDockTabId, subagentDockTabId } from "@/lib/dock-tabs";
import { subscribeSubagentStream } from "@/lib/subagent-stream-client";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/hooks/use-translation";
import { SubagentChatPanel } from "./subagent-chat-panel";
import type { Subagent, SubagentStatus } from "@/stores/app-store";

/* ------------------------------------------------------------------ *
 * subagents-panel.tsx — subagent status panel.
 *
 * Mounted as a tab in the right panel (after Office). Shows subagents
 * spawned by the main agent (or manually via the Spawn button). The
 * panel:
 *
 *   - subscribes to live SSE events from
 *     GET /api/agents/subagents/stream?conversationId=<id> for real-time
 *     updates (no polling),
 *   - renders each subagent as a card with name, status badge, task,
 *     created-time, an indeterminate progress bar for running ones,
 *     and a result preview (first 200 chars) for completed ones with
 *     a "Show full" expand toggle,
 *   - exposes a Spawn dialog that POSTs to /api/agents/subagents,
 *   - exposes a Delete button per card (DELETE /api/agents/subagents/[id]).
 *
 * The store owns the subagents array (per active conversation) so the
 * TaskProgress indicator can derive "N subagents running" from the
 * same source of truth. Errors are surfaced via toasts; the panel
 * itself shows graceful empty / loading / unavailable states instead
 * of crashing when the backend endpoint isn't ready yet.
 * ------------------------------------------------------------------ */

const TERMINAL_STATUSES: ReadonlySet<SubagentStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export function SubagentsPanel() {
  const { t } = useTranslation();
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const subagents = useAppStore((s) => s.subagents);
  const loading = useAppStore((s) => s.subagentsLoading);
  const error = useAppStore((s) => s.subagentsError);
  const subagentsConversationId = useAppStore((s) => s.subagentsConversationId);
  const refreshSubagents = useAppStore((s) => s.refreshSubagents);
  const deleteSubagent = useAppStore((s) => s.deleteSubagent);
  const stopSubagent = useAppStore((s) => s.stopSubagent);
  const activeSubagentId = useAppStore((s) => s.activeSubagentId);
  const setActiveSubagentId = useAppStore((s) => s.setActiveSubagentId);
  const activeDockTabId = useAppStore((s) => s.activeDockTabId);
  const openDockTabs = useAppStore((s) => s.openDockTabs);
  const [inlineSubagentId, setInlineSubagentId] = React.useState<string | null>(null);

  React.useEffect(() => {
    setInlineSubagentId(null);
  }, [activeConversationId]);

  // Live SSE subscription — replaces polling. On mount / conversation
  // change, open an EventSource to /api/agents/subagents/stream and
  // push received subagent arrays directly into the store.
  React.useEffect(() => {
    if (!activeConversationId) return;
    // Pending conversations have no DB row yet — nothing to stream.
    if (isPendingConversationId(activeConversationId)) {
      useAppStore.getState().clearSubagentsForPending();
      return;
    }
    if (typeof EventSource === "undefined") {
      // Fallback: single fetch when EventSource not available.
      void refreshSubagents(activeConversationId);
      return;
    }

    // Mark this conversation as active so applySubagentStreamEvent/setSubagents updates cleanly.
    useAppStore.getState().prepareSubagentsStream(activeConversationId);

    const unsubscribe = subscribeSubagentStream(activeConversationId, {
      onSnapshot: (list) => {
        useAppStore.getState().applySubagentStreamEvent({
          type: "snapshot",
          conversationId: activeConversationId,
          subagents: list,
        });
      },
      onUpdate: (list) => {
        useAppStore.getState().applySubagentStreamEvent({
          type: "update",
          conversationId: activeConversationId,
          subagents: list,
        });
      },
      onPartial: (sessionId, partial) => {
        useAppStore.getState().applySubagentStreamEvent({
          type: "partial",
          conversationId: activeConversationId,
          sessionId,
          partial,
        });
      },
    });

    return () => {
      unsubscribe();
    };
  }, [activeConversationId, refreshSubagents]);

  const handleDelete = React.useCallback(
    async (s: Subagent) => {
      try {
        await deleteSubagent(s.id);
        toast.success(t("subagent_removed", { name: s.name }));
      } catch (e) {
        toast.error(
          e instanceof Error ? e.message : t("failed_remove_subagent"),
        );
      }
    },
    [deleteSubagent, t],
  );

  const handleStop = React.useCallback(
    async (s: Subagent) => {
      try {
        await stopSubagent(s.id);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : t("cancelled"));
      }
    },
    [stopSubagent, t],
  );

  const handleSelect = React.useCallback((id: string) => {
    setInlineSubagentId(id);
  }, []);

  const runningCount = React.useMemo(
    () => subagents.filter((s) => !TERMINAL_STATUSES.has(s.status)).length,
    [subagents],
  );
  const isStale = subagentsConversationId !== activeConversationId;
  const isClaimedByDockTab = Boolean(
    activeSubagentId &&
      activeDockTabId === panelDockTabId("subagents") &&
      openDockTabs.some((tab) => tab.id === subagentDockTabId(activeSubagentId)),
  );
  const effectiveInlineSubagentId =
    inlineSubagentId ?? (!isClaimedByDockTab ? activeSubagentId : null);

  if (effectiveInlineSubagentId) {
    return (
      <SubagentChatPanel
        subagentId={effectiveInlineSubagentId}
        onBack={() => {
          setInlineSubagentId(null);
          if (!isClaimedByDockTab) setActiveSubagentId(null);
        }}
      />
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 border-b">
        <div className="flex items-center gap-2">
          <Bot className="size-4 text-brand" />
          <span className="text-sm font-medium">{t("subagents")}</span>
          <Badge variant="secondary" className="text-[10px] h-4">
            {subagents.length}
          </Badge>
          {runningCount > 0 && (
            <span className="inline-flex items-center gap-1 text-[9px] font-mono font-medium px-1.5 py-0.5 rounded-full bg-brand/10 text-brand border border-brand/20">
              <span className="size-1.5 rounded-full bg-brand animate-pulse" />
              {t("subagents_running_count", { count: runningCount })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="sm"
                variant="ghost"
                className="size-7 p-0"
                onClick={() =>
                  activeConversationId &&
                  void refreshSubagents(activeConversationId)
                }
                disabled={!activeConversationId}
                aria-label={t("refresh_subagents")}
              >
                <RefreshCw
                  className={cn(
                    "size-3.5",
                    loading && !isStale && "animate-spin",
                  )}
                />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t("refresh")}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* List */}
      <ScrollArea className="flex-1 min-h-0">
        {!activeConversationId ? (
          <div className="flex h-full flex-col items-center justify-center p-6 text-center">
            <Bot className="size-7 text-muted-foreground/40" />
            <p className="mt-2 text-sm font-medium">{t("no_conversation_selected")}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {t("select_conversation_subagents")}
            </p>
          </div>
        ) : isStale || (loading && subagents.length === 0) ? (
          <SubagentsSkeleton />
        ) : error && subagents.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
            <AlertTriangle className="size-5 text-amber-500" />
            <p className="text-xs text-amber-600 dark:text-amber-400">{error}</p>
            <Button
              size="sm"
              variant="outline"
              className="h-7 gap-1 text-xs"
              onClick={() => void refreshSubagents(activeConversationId)}
            >
              <RefreshCw className="size-3" />
              {t("retry")}
            </Button>
          </div>
        ) : subagents.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center p-6 text-center">
            <Bot className="size-7 text-muted-foreground/40" />
            <p className="mt-2 text-sm font-medium">{t("no_subagents")}</p>
            <p className="mt-1 text-xs text-muted-foreground max-w-[240px]">
              {t("no_subagents_desc")}
            </p>
          </div>
        ) : (
          <ul className="p-2 space-y-1.5">
            {subagents.map((s) => (
              <SubagentCard
                key={s.id}
                subagent={s}
                onDelete={handleDelete}
                onStop={handleStop}
                onSelect={handleSelect}
              />
            ))}
          </ul>
        )}
      </ScrollArea>
    </div>
  );
}

/* ------------------------------ Subagent card ------------------------------ */

const SubagentCard = React.memo(
  function SubagentCardInner({
    subagent,
    onDelete,
    onStop,
    onSelect,
  }: {
    subagent: Subagent;
    onDelete: (subagent: Subagent) => void;
    onStop: (subagent: Subagent) => void;
    onSelect: (id: string) => void;
  }) {
    const { t } = useTranslation();
    const status = subagent.status;
    const isRunning = status === "running";
    const isPending = status === "pending";

    const createdLabel = React.useMemo(() => {
      try {
        return formatDistanceToNow(new Date(subagent.createdAt), {
          addSuffix: true,
        });
      } catch {
        return "";
      }
    }, [subagent.createdAt]);

    return (
      <li
        className={cn(
          "group relative overflow-hidden rounded-lg border border-border/60 bg-card/80 dark:bg-zinc-950/40 transition-all duration-200 shadow-2xs hover:border-zinc-300 dark:hover:border-zinc-700 hover:bg-accent/20 dark:hover:bg-zinc-900/50 hover:shadow-xs",
          status === "failed" && "border-rose-500/30 hover:border-rose-500/50",
          status === "awaiting_permission" && "border-amber-500/40 hover:border-amber-500/60",
          status === "completed" && "border-emerald-500/20 hover:border-emerald-500/40"
        )}
      >
        <button
          type="button"
          onClick={() => onSelect(subagent.id)}
          className="block w-full p-3 text-start cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-lg"
        >
          <div className="flex items-start justify-between gap-2 pe-6">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <StatusDot name={subagent.name} task={subagent.task} />
              <span className="text-xs font-semibold text-foreground truncate tracking-tight" title={subagent.name}>
                {subagent.name}
              </span>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <StatusBadge status={status} />
              <ChevronRight
                aria-hidden="true"
                className="size-3.5 text-muted-foreground/40 group-hover:text-muted-foreground group-hover:translate-x-0.5 transition-all shrink-0"
              />
            </div>
          </div>

          <p
            className="mt-1.5 text-[11px] text-muted-foreground/85 line-clamp-2 leading-relaxed font-normal"
            title={subagent.task}
          >
            {subagent.task}
          </p>

          <div className="mt-2 flex items-center justify-between text-[10px] text-muted-foreground/60 font-mono">
            <div className="flex items-center gap-1.5 truncate">
              <Clock className="size-2.5 shrink-0" />
              <span>{createdLabel}</span>
            </div>
          </div>

          {/* Awaiting-approval notice for blocked subagents */}
          {status === "awaiting_permission" && subagent.pendingPermission && (
            <div
              className="mt-2 flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/5 px-2 py-1 text-[10px] text-amber-600 dark:text-amber-400 font-mono truncate"
              title={subagent.pendingPermission.target}
            >
              <ShieldAlert className="size-3 shrink-0" />
              <span className="truncate">{subagent.pendingPermission.target}</span>
            </div>
          )}

          {/* Error message for failed subagents */}
          {status === "failed" && subagent.error && (
            <div className="mt-2 rounded border border-rose-500/20 bg-rose-500/5 px-2 py-1 text-[10px] text-rose-500 font-mono truncate" title={subagent.error}>
              {subagent.error}
            </div>
          )}
        </button>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="sm"
              variant="ghost"
              className="absolute top-2.5 end-2.5 z-10 size-5 p-0 text-muted-foreground/60 hover:text-rose-500 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 transition-opacity"
              onClick={(e) => {
                e.stopPropagation();
                onDelete(subagent);
              }}
              aria-label={t("delete_subagent", { name: subagent.name })}
            >
              <Trash2 className="size-3" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="left">{t("delete")}</TooltipContent>
        </Tooltip>

        {!TERMINAL_STATUSES.has(status) && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="sm"
                variant="ghost"
                className="absolute bottom-1.5 end-2 z-10 h-5 gap-1 px-1.5 text-[10px] text-muted-foreground/70 hover:text-rose-500"
                onClick={(e) => {
                  e.stopPropagation();
                  onStop(subagent);
                }}
                aria-label={t("stop_agent")}
              >
                <Square className="size-2.5 fill-current" />
                {t("stop")}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="left">{t("stop_agent")}</TooltipContent>
          </Tooltip>
        )}

        {/* Ultra-thin progress bar for running / pending subagents */}
        {(isRunning || isPending) && (
          <div className="absolute bottom-0 start-0 end-0 h-[2px] bg-muted/20 overflow-hidden">
            {subagent.progress != null &&
            typeof subagent.progress === "number" &&
            subagent.progress > 0 ? (
              <div
                className="h-full bg-gradient-to-r from-emerald-500 to-teal-500 transition-[width] duration-300"
                style={{
                  width: `${Math.min(100, Math.max(0, subagent.progress * 100))}%`,
                }}
              />
            ) : (
              <div className="h-full w-1/3 bg-gradient-to-r from-emerald-500 via-teal-500 to-emerald-500 hermos-indeterminate" />
            )}
          </div>
        )}
      </li>
    );
  },
  (prev, next) => {
    const a = prev.subagent;
    const b = next.subagent;
    return (
      prev.onDelete === next.onDelete &&
      prev.onSelect === next.onSelect &&
      a.id === b.id &&
      a.name === b.name &&
      a.task === b.task &&
      a.status === b.status &&
      a.createdAt === b.createdAt &&
      a.progress === b.progress &&
      a.error === b.error &&
      a.pendingPermission?.approvalId === b.pendingPermission?.approvalId &&
      a.pendingPermission?.target === b.pendingPermission?.target
    );
  },
);

function StatusDot({ name, task }: { name?: string; task?: string }) {
  const text = `${name || ""} ${task || ""}`.toLowerCase();
  const isExplore = text.includes("explore") || text.includes("architect") || text.includes("research") || text.includes("review") || text.includes("inspect") || text.includes("read-only") || text.includes("plan");

  if (isExplore) {
    return <Compass className="size-3.5 text-brand shrink-0" />;
  }
  return <Bot className="size-3.5 text-brand shrink-0" />;
}

function StatusBadge({ status }: { status: SubagentStatus }) {
  const { t } = useTranslation();
  if (status === "running") {
    return <Loader2 className="size-3.5 text-brand animate-spin shrink-0" />;
  }
  if (status === "awaiting_permission") {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-mono text-amber-600 dark:text-amber-400 font-medium shrink-0">
        <ShieldAlert className="size-3" />
        {t("awaiting_permission")}
      </span>
    );
  }
  if (status === "completed") {
    return <span className="text-[10px] font-mono text-brand font-medium">{t("completed")}</span>;
  }
  if (status === "failed") {
    return <span className="text-[10px] font-mono text-rose-600 dark:text-rose-400 font-medium">{t("failed")}</span>;
  }
  return null;
}

/* ------------------------------ Skeleton ------------------------------ */

function SubagentsSkeleton() {
  return (
    <div className="p-2 space-y-2">
      {Array.from({ length: 3 }).map((_, i) => (
        <div
          key={i}
          className="rounded-lg border border-border/40 bg-card/50 p-3 space-y-2"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="size-2 rounded-full bg-muted/60 animate-pulse" />
              <div className="h-3 w-24 rounded bg-muted/60 animate-pulse" />
            </div>
            <div className="h-3.5 w-14 rounded-full bg-muted/60 animate-pulse" />
          </div>
          <div className="h-3.5 w-full rounded bg-muted/60 animate-pulse" />
          <div className="h-3 w-2/3 rounded bg-muted/40 animate-pulse" />
        </div>
      ))}
    </div>
  );
}
