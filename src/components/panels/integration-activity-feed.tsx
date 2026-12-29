"use client";

import * as React from "react";
import {
  Activity,
  Bot,
  CheckCircle2,
  ChevronDown,
  Loader2,
  Play,
  Trash2,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { ScrollArea } from "@/components/ui/scroll-area";
import { IntegrationLogo } from "@/components/brand/integration-logo";
import { IntegrationContentRenderer } from "@/components/brand/integration-content";
import { useAppStore } from "@/stores/app-store";
import { cn } from "@/lib/utils";
import type { IntegrationActivityEntry } from "@/lib/types";

function formatDuration(ms?: number): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatRelativeTime(ts: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function SourceBadge({ source }: { source: IntegrationActivityEntry["source"] }) {
  if (source === "manual") {
    return (
      <Badge variant="outline" className="h-4 px-1 text-[9px] gap-0.5 font-normal">
        <Play className="size-2.5" /> Test
      </Badge>
    );
  }
  return (
    <Badge variant="secondary" className="h-4 px-1 text-[9px] gap-0.5 font-normal">
      <Bot className="size-2.5 text-brand" /> {source === "subagent" ? "Subagent" : "Agent"}
    </Badge>
  );
}

/**
 * Live execution inspector for MCP server and plugin tool calls.
 * Surfaces running agent calls in real time with brand logos, arguments,
 * formatted outputs, latency, and errors.
 */
export function IntegrationActivityFeed({ kind }: { kind: "mcp" | "plugin" }) {
  const allEntries = useAppStore((s) => s.integrationActivity);
  const clearActivity = useAppStore((s) => s.clearIntegrationActivity);

  const entries = React.useMemo(
    () => allEntries.filter((entry) => entry.kind === kind),
    [allEntries, kind],
  );
  const runningEntries = React.useMemo(
    () => entries.filter((entry) => entry.status === "running"),
    [entries],
  );

  const label = kind === "mcp" ? "MCP" : "Plugin";

  return (
    <div className="flex h-full flex-col min-h-0">
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b bg-muted/15 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0 text-xs">
          <Activity
            className={cn(
              "size-3.5 shrink-0",
              runningEntries.length > 0 ? "text-brand animate-pulse" : "text-muted-foreground",
            )}
          />
          <span className="font-medium truncate">
            {runningEntries.length > 0
              ? `Running ${runningEntries.length} ${label} call${runningEntries.length === 1 ? "" : "s"}…`
              : `${label} Execution Stream`}
          </span>
        </div>
        {entries.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-[11px] gap-1 text-muted-foreground hover:text-foreground shrink-0"
            onClick={() => clearActivity(kind)}
          >
            <Trash2 className="size-3" /> Clear
          </Button>
        )}
      </div>

      <ScrollArea className="flex-1 min-h-0">
        <div className="p-3 space-y-2">
          {entries.length === 0 ? (
            <div className="rounded-lg border border-dashed p-6 text-center space-y-1.5">
              <Activity className="size-7 text-muted-foreground/40 mx-auto" />
              <div className="text-xs font-medium">No live {label} calls yet</div>
              <p className="text-[11px] text-muted-foreground">
                When the agent invokes {kind === "mcp" ? "an MCP server tool" : "a plugin tool"} (or you run a test), it streams here in real time.
              </p>
            </div>
          ) : (
            entries.map((entry, idx) => {
              const duration = formatDuration(entry.durationMs);
              const hasArgs =
                entry.args && typeof entry.args === "object" && Object.keys(entry.args).length > 0;
              return (
                <div
                  key={entry.id}
                  className={cn(
                    "rounded-lg border bg-background overflow-hidden transition-colors",
                    entry.status === "running" && "border-brand/45 ring-1 ring-brand/20",
                    entry.status === "error" && "border-destructive/35",
                  )}
                >
                  <Collapsible defaultOpen={idx === 0 || entry.status === "running"}>
                    <CollapsibleTrigger asChild>
                      <button
                        type="button"
                        className="flex w-full items-center gap-2 px-2.5 py-2 text-start hover:bg-muted/30 transition-colors"
                      >
                        <div className="relative flex size-6 items-center justify-center rounded-md border bg-muted/30 shrink-0">
                          <IntegrationLogo name={entry.name} kind={kind} size={14} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-medium truncate">
                              <bdi>{entry.name}</bdi>
                            </span>
                            <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-foreground truncate max-w-[160px]">
                              {entry.tool}
                            </code>
                            <SourceBadge source={entry.source} />
                          </div>
                          <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground mt-0.5">
                            <span>{formatRelativeTime(entry.startedAt)}</span>
                            {duration && (
                              <>
                                <span>·</span>
                                <span className="font-mono tabular-nums">{duration}</span>
                              </>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {entry.status === "running" ? (
                            <Loader2 className="size-3.5 animate-spin text-brand" aria-label="Running" />
                          ) : entry.status === "error" ? (
                            <XCircle className="size-3.5 text-destructive" aria-label="Error" />
                          ) : (
                            <CheckCircle2 className="size-3.5 text-emerald-500" aria-label="Completed" />
                          )}
                          <ChevronDown className="size-3 text-muted-foreground" />
                        </div>
                      </button>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <div className="border-t bg-muted/15 px-2.5 py-2 space-y-2">
                        {hasArgs && (
                          <div className="space-y-1">
                            <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                              Arguments
                            </div>
                            <pre className="overflow-y-auto max-h-36 whitespace-pre-wrap break-words rounded-md border bg-black/5 dark:bg-black/30 px-2 py-1.5 font-mono text-[10.5px] text-foreground/85">
                              {JSON.stringify(entry.args, null, 2)}
                            </pre>
                          </div>
                        )}
                        <div className="space-y-1">
                          <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                            {entry.status === "running"
                              ? "Status"
                              : entry.status === "error"
                                ? "Error"
                                : "Output"}
                          </div>
                          {entry.status === "running" ? (
                            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground py-1">
                              <Loader2 className="size-3 animate-spin text-brand" />
                              Waiting for {kind === "mcp" ? "MCP server" : "plugin"} response…
                            </div>
                          ) : (
                            <IntegrationContentRenderer
                              value={entry.result}
                              error={entry.error}
                              maxHeightClass="max-h-56"
                            />
                          )}
                        </div>
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                </div>
              );
            })
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
