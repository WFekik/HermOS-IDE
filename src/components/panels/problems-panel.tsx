"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  XCircle,
  Info,
  CheckCircle2,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/app-store";
import { useTranslation } from "@/hooks/use-translation";
import { tOr } from "@/lib/i18n";
import {
  fetchLspDiagnostics,
  workspaceKeys,
  type LspDiagnostic,
} from "@/components/workspace/types";

type ScopeMode = "file" | "workspace";
type SeverityFilter = "all" | "error" | "warning";

export function ProblemsPanel() {
  const { t, language } = useTranslation();
  const langKey = language ?? "en";
  const queryClient = useQueryClient();

  const activeWorkspaceId = useAppStore((s) => s.activeWorkspace?.id ?? null);
  const activeFileTab = useAppStore((s) => s.activeFileTab);
  const splitEditorOpen = useAppStore((s) => s.splitEditorOpen);
  const splitEditorFile = useAppStore((s) => s.splitEditorFile);
  const splitEditorActive = useAppStore((s) => s.splitEditorActive);

  const focusedPath =
    splitEditorOpen && splitEditorActive === "right" && splitEditorFile
      ? splitEditorFile
      : activeFileTab;

  const [scope, setScope] = React.useState<ScopeMode>(
    focusedPath ? "file" : "workspace",
  );
  const [severityFilter, setSeverityFilter] =
    React.useState<SeverityFilter>("all");

  // Keep file scope usable when opening a file from empty state
  React.useEffect(() => {
    if (!focusedPath && scope === "file") {
      setScope("workspace");
    }
  }, [focusedPath, scope]);

  const queryPath = scope === "file" ? (focusedPath ?? undefined) : undefined;

  const diagQuery = useQuery({
    queryKey: [
      ...workspaceKeys.lspDiagnostics(queryPath),
      activeWorkspaceId ?? "__default__",
    ],
    queryFn: () => fetchLspDiagnostics(queryPath),
    enabled: scope === "workspace" || !!focusedPath,
    staleTime: 2_000,
  });

  const allDiagnostics: LspDiagnostic[] = diagQuery.data?.diagnostics ?? [];
  const filteredDiagnostics = React.useMemo(() => {
    if (severityFilter === "all") return allDiagnostics;
    if (severityFilter === "error") {
      return allDiagnostics.filter((d) => d.severity === "error");
    }
    return allDiagnostics.filter(
      (d) => d.severity === "warning" || d.severity === "info" || d.severity === "hint",
    );
  }, [allDiagnostics, severityFilter]);

  const errors = React.useMemo(
    () => allDiagnostics.filter((d) => d.severity === "error").length,
    [allDiagnostics],
  );
  const warnings = React.useMemo(
    () => allDiagnostics.filter((d) => d.severity === "warning").length,
    [allDiagnostics],
  );

  const jump = (d: LspDiagnostic) => {
    if (!d.path || d.path.startsWith("(")) return;
    const targetSide =
      splitEditorOpen && splitEditorActive === "right" ? "right" : "left";
    window.dispatchEvent(
      new CustomEvent("hermos:open-file", {
        detail: {
          path: d.path,
          line: d.line,
          column: d.col,
          side: targetSide,
        },
      }),
    );
  };

  const refresh = () => {
    void queryClient.invalidateQueries({
      queryKey: workspaceKeys.lspDiagnostics(queryPath),
    });
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-card">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-3 py-1.5">
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!focusedPath}
            onClick={() => setScope("file")}
            className={cn(
              "rounded px-2 py-0.5 text-[11px] transition-colors disabled:opacity-40",
              scope === "file"
                ? "bg-accent text-accent-foreground font-medium"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {tOr("problems_scope_file", "Current file", langKey)}
          </button>
          <button
            type="button"
            onClick={() => setScope("workspace")}
            className={cn(
              "rounded px-2 py-0.5 text-[11px] transition-colors",
              scope === "workspace"
                ? "bg-accent text-accent-foreground font-medium"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {tOr("problems_scope_workspace", "Workspace", langKey)}
          </button>
        </div>

        <div className="flex items-center gap-1.5 text-[11px]">
          <button
            type="button"
            onClick={() =>
              setSeverityFilter((f) => (f === "error" ? "all" : "error"))
            }
            className={cn(
              "inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
              severityFilter === "error"
                ? "bg-destructive/15 text-destructive"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <XCircle className="size-3 text-red-500" />
            {t("problems_errors", { count: errors })}
          </button>
          <button
            type="button"
            onClick={() =>
              setSeverityFilter((f) => (f === "warning" ? "all" : "warning"))
            }
            className={cn(
              "inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
              severityFilter === "warning"
                ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <AlertTriangle className="size-3 text-amber-500" />
            {t("problems_warnings", { count: warnings })}
          </button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-6"
            onClick={refresh}
            disabled={diagQuery.isFetching}
            aria-label={tOr("refresh_diagnostics", "Refresh problems", langKey)}
          >
            {diagQuery.isFetching ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <RefreshCw className="size-3" />
            )}
          </Button>
        </div>
      </div>

      {diagQuery.data?.truncated && (
        <div className="border-b bg-amber-500/10 px-3 py-1 text-[10px] text-amber-700 dark:text-amber-300">
          {tOr(
            "problems_truncated",
            "Showing capped diagnostics from workspace language server.",
            langKey,
          )}
        </div>
      )}

      {scope === "file" && !focusedPath ? (
        <div className="flex h-full items-center justify-center p-6 text-center">
          <p className="text-xs text-muted-foreground">
            {t("problems_no_file")}
          </p>
        </div>
      ) : diagQuery.isLoading ? (
        <div className="flex h-full items-center justify-center p-6">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      ) : diagQuery.error ? (
        <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
          <AlertTriangle className="size-5 text-amber-500" />
          <p className="text-xs text-muted-foreground">
            {diagQuery.error instanceof Error
              ? diagQuery.error.message
              : t("problems_panel_error")}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1 text-xs"
            onClick={refresh}
          >
            <RefreshCw className="size-3" /> {t("retry")}
          </Button>
        </div>
      ) : filteredDiagnostics.length === 0 ? (
        <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
          <CheckCircle2 className="size-5 text-emerald-600 dark:text-emerald-400" />
          <p className="text-xs text-muted-foreground">
            {diagQuery.data?.serverAvailable === false
              ? t("problems_unsupported")
              : t("problems_clean")}
          </p>
        </div>
      ) : (
        <div
          className="min-h-0 flex-1 overflow-y-auto"
          role="list"
          aria-label={t("problems")}
        >
          {filteredDiagnostics.map((d, i) => (
            <button
              key={`${d.path}-${d.source}-${d.code ?? ""}-${d.line}-${d.col}-${i}`}
              type="button"
              role="listitem"
              onClick={() => jump(d)}
              className="flex w-full items-start gap-2 border-b border-border/40 px-3 py-1.5 text-start hover:bg-accent/30"
            >
              {d.severity === "error" ? (
                <XCircle className="mt-0.5 size-3.5 shrink-0 text-red-500" />
              ) : d.severity === "warning" ? (
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
              ) : (
                <Info className="mt-0.5 size-3.5 shrink-0 text-sky-500" />
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs text-foreground/90">
                  {d.message}
                </span>
                <span className="mt-0.5 flex items-center gap-2 font-mono text-[10px] text-muted-foreground">
                  {scope === "workspace" && (
                    <span className="truncate max-w-[200px] text-foreground/70">
                      {d.path}
                    </span>
                  )}
                  <span>
                    {t("problems_location", {
                      line: d.line,
                      column: d.col,
                      rule: d.code ? `${d.source}:${d.code}` : d.source,
                    })}
                  </span>
                  {d.source && (
                    <Badge
                      variant="outline"
                      className="h-3.5 px-1 text-[9px] font-mono"
                    >
                      {d.source}
                    </Badge>
                  )}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
