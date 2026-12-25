"use client";

import * as React from "react";
import { Loader2, Save, RotateCcw, Eye, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import type { RealXlsxView } from "@/lib/office/ooxml-viewer";
import {
  diffUniverCellsToEditOps,
  realXlsxViewToUniverWorkbook,
  sheetIdForIndex,
  type UniverWorkbookSnapshot,
} from "@/lib/office/univer-adapter";
import { apiPost, ApiRequestError } from "@/lib/api-client";
import { useIsDarkMode } from "@/components/office/use-is-dark-mode";

import "@univerjs/preset-sheets-core/lib/index.css";

interface UniverSheetViewerProps {
  docPath: string;
  workspaceId?: string | null;
  updatedAt?: number;
  view: RealXlsxView;
  onSaved: (nextUpdatedAt?: number) => void;
  onExitEdit: () => void;
}

// Univer CommandType.MUTATION === 2; filter to sheet data mutations after init.
const UNIVER_MUTATION_TYPE = 2;
const NON_DATA_SHEET_MUTATION_RE = /(set-selections|active-sheet|scroll|zoom|hover|focus|freeze-sync)/i;

export function UniverSheetViewer({
  docPath,
  workspaceId,
  updatedAt,
  view,
  onSaved,
  onExitEdit,
}: UniverSheetViewerProps) {
  const isDark = useIsDarkMode();
  const rootRef = React.useRef<HTMLDivElement>(null);
  const hostRef = React.useRef<HTMLDivElement>(null);
  const univerApiRef = React.useRef<{
    getActiveWorkbook?: () => { save?: () => unknown } | null;
    toggleDarkMode?: (dark: boolean) => void;
  } | null>(null);
  const dirtyRef = React.useRef(false);
  const savingRef = React.useRef(false);
  const baseViewRef = React.useRef<RealXlsxView>(view);
  const baseUpdatedAtRef = React.useRef<number | undefined>(updatedAt);
  const mountedUpdatedAtRef = React.useRef<number | undefined>(updatedAt);

  const [ready, setReady] = React.useState(false);
  const [dirty, setDirty] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [externalChanged, setExternalChanged] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [mountNonce, setMountNonce] = React.useState(0);

  const setDirtyState = React.useCallback((next: boolean) => {
    dirtyRef.current = next;
    setDirty(next);
  }, []);

  // Detect external updates (e.g., agent edited the file) without clobbering unsaved user edits.
  React.useEffect(() => {
    if (updatedAt === undefined || updatedAt === mountedUpdatedAtRef.current) return;
    if (dirtyRef.current) {
      setExternalChanged(true);
    } else {
      baseViewRef.current = view;
      baseUpdatedAtRef.current = updatedAt;
      mountedUpdatedAtRef.current = updatedAt;
      setExternalChanged(false);
      setMountNonce((n) => n + 1);
    }
  }, [updatedAt, view]);

  React.useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let cancelled = false;
    let initialized = false;
    let disposeUniver: (() => void) | null = null;
    const container = document.createElement("div");
    container.style.width = "100%";
    container.style.height = "100%";
    host.appendChild(container);
    setReady(false);
    setDirtyState(false);
    setExternalChanged(false);
    setLoadError(null);

    const viewSnapshot = baseViewRef.current;
    mountedUpdatedAtRef.current = baseUpdatedAtRef.current;

    void (async () => {
      try {
        const [{ createUniver, LocaleType, mergeLocales }, { UniverSheetsCorePreset }, enUS] =
          await Promise.all([
            import("@univerjs/presets"),
            import("@univerjs/preset-sheets-core"),
            import("@univerjs/preset-sheets-core/locales/en-US"),
          ]);
        if (cancelled) return;

        const localeModule = (enUS as { default?: Record<string, unknown> }).default ?? enUS;
        const { univer, univerAPI } = createUniver({
          locale: LocaleType.EN_US,
          locales: {
            [LocaleType.EN_US]: mergeLocales(localeModule as never),
          },
          presets: [UniverSheetsCorePreset({ container })],
        });

        univerApiRef.current = univerAPI as unknown as {
          getActiveWorkbook?: () => { save?: () => unknown } | null;
          toggleDarkMode?: (dark: boolean) => void;
        };

        const initialData = realXlsxViewToUniverWorkbook(
          viewSnapshot,
          `hermos-${docPath}`,
          docPath.split(/[/\\]/).pop() || "Workbook",
        );
        const created = univerAPI.createWorkbook(initialData as never) as {
          setActiveSheet?: (sheetId: string) => unknown;
        } | undefined;
        if (viewSnapshot.activeSheetIndex > 0) {
          try {
            created?.setActiveSheet?.(sheetIdForIndex(viewSnapshot.activeSheetIndex));
          } catch {
            /* ignore invalid active sheet index */
          }
        }

        try {
          univerAPI.toggleDarkMode?.(document.documentElement.classList.contains("dark"));
        } catch {
          /* ignore if theme API unavailable */
        }

        const disposable = univerAPI.addEvent(
          univerAPI.Event.CommandExecuted,
          (cmd: { id?: string; type?: number }) => {
            if (!initialized || !cmd?.id) return;
            if (cmd.type !== UNIVER_MUTATION_TYPE) return;
            if (!cmd.id.startsWith("sheet.mutation.")) return;
            if (NON_DATA_SHEET_MUTATION_RE.test(cmd.id)) return;
            setDirtyState(true);
          },
        );

        disposeUniver = () => {
          try {
            disposable?.dispose?.();
          } catch {
            /* ignore */
          }
          try {
            univer.dispose();
          } catch {
            /* ignore */
          }
        };
        initialized = true;
        setReady(true);
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : "Failed to initialize Univer spreadsheet editor.");
        }
      }
    })();

    return () => {
      cancelled = true;
      initialized = false;
      univerApiRef.current = null;
      const cleanup = disposeUniver;
      // Defer disposal for React 19 StrictMode commit safety.
      queueMicrotask(() => {
        cleanup?.();
        container.remove();
      });
    };
  }, [docPath, mountNonce, setDirtyState]);

  const handleReloadLatest = React.useCallback(() => {
    baseViewRef.current = view;
    baseUpdatedAtRef.current = updatedAt;
    mountedUpdatedAtRef.current = updatedAt;
    setExternalChanged(false);
    setMountNonce((n) => n + 1);
  }, [view, updatedAt]);

  const handleSave = React.useCallback(async () => {
    if (savingRef.current) return;
    const workbook = univerApiRef.current?.getActiveWorkbook?.();
    if (!workbook?.save) return;
    const snapshot = workbook.save() as UniverWorkbookSnapshot;
    const { operations, modifiedCells } = diffUniverCellsToEditOps(baseViewRef.current, snapshot);
    if (operations.length === 0) {
      setDirtyState(false);
      toast.info("No cell changes to save.");
      return;
    }

    savingRef.current = true;
    setSaving(true);
    try {
      const data = await apiPost<{ ok: boolean; updatedAt?: number; modifiedCells?: number }>(
        "/api/office/document",
        {
          path: docPath,
          ...(workspaceId ? { workspaceId } : {}),
          ...(baseUpdatedAtRef.current !== undefined
            ? { expectedUpdatedAt: baseUpdatedAtRef.current }
            : {}),
          operations,
        },
      );
      if (!data?.ok) {
        toast.error("Failed to save spreadsheet.");
        return;
      }
      baseUpdatedAtRef.current = data.updatedAt;
      mountedUpdatedAtRef.current = data.updatedAt;
      // Apply saved cell values to the diff baseline so reverting a cell later persists properly.
      const prevBase = baseViewRef.current;
      const nextSheets = prevBase.sheets.map((s) => {
        const sheetOps = operations.filter(
          (op): op is Extract<typeof op, { type: "set_cells" }> =>
            op.type === "set_cells" && op.sheet === s.name,
        );
        if (sheetOps.length === 0) return s;
        const cellMap = new Map(s.cells.map((c) => [`${c.row}:${c.col}`, c]));
        for (const op of sheetOps) {
          for (const [ref, rawVal] of Object.entries(op.cells ?? {})) {
            const match = /^([A-Za-z]+)(\d+)$/.exec(ref);
            if (!match) continue;
            let col = 0;
            for (const ch of match[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
            const row = Number.parseInt(match[2], 10);
            const key = `${row}:${col}`;
            if (rawVal === null || rawVal === undefined) {
              cellMap.delete(key);
            } else {
              const isFormula = typeof rawVal === "string" && rawVal.startsWith("=");
              const existing = cellMap.get(key);
              const valueType = isFormula
                ? "formula"
                : typeof rawVal === "number"
                  ? "number"
                  : typeof rawVal === "boolean"
                    ? "boolean"
                    : "string";
              cellMap.set(key, {
                row,
                col,
                ref: `${match[1].toUpperCase()}${row}`,
                raw: rawVal as string | number | boolean,
                valueType,
                formattedValue: isFormula ? (existing?.formattedValue ?? "") : String(rawVal),
                ...(isFormula ? { formula: rawVal as string } : {}),
                ...(existing?.style ? { style: existing.style } : {}),
              });
            }
          }
        }
        return { ...s, cells: Array.from(cellMap.values()) };
      });
      baseViewRef.current = { ...prevBase, sheets: nextSheets };
      setDirtyState(false);
      setExternalChanged(false);
      toast.success(`Saved ${modifiedCells} cell${modifiedCells === 1 ? "" : "s"} to disk.`);
      onSaved(data.updatedAt);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 409) {
        setExternalChanged(true);
      }
      toast.error(err instanceof Error ? err.message : "Failed to save spreadsheet.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [docPath, workspaceId, onSaved, setDirtyState]);

  React.useEffect(() => {
    if (!ready) return;
    const raf = requestAnimationFrame(() => {
      React.startTransition(() => {
        try {
          univerApiRef.current?.toggleDarkMode?.(isDark);
        } catch {
          /* ignore if theme API unavailable */
        }
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [isDark, ready]);

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        const activeEl = document.activeElement;
        if (
          activeEl &&
          activeEl !== document.body &&
          rootRef.current &&
          !rootRef.current.contains(activeEl)
        ) {
          return;
        }
        e.preventDefault();
        if (!savingRef.current) void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave]);

  return (
    <div ref={rootRef} className="flex-1 min-h-0 flex flex-col bg-background" data-testid="univer-sheet-editor">
      <div className="h-8 shrink-0 border-b border-border bg-card/60 px-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs text-muted-foreground min-w-0">
          <span className="font-medium text-foreground truncate">Univer Sheet Editor</span>
          {dirty ? (
            <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
              • Unsaved changes
            </span>
          ) : (
            <span className="text-[11px] text-muted-foreground">Synced with file</span>
          )}
          {view.truncated && (
            <span className="text-[11px] text-amber-600 dark:text-amber-400 truncate">
              (Large workbook preview window)
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 text-xs gap-1"
            disabled={!dirty || saving}
            onClick={() => setMountNonce((n) => n + 1)}
          >
            <RotateCcw className="size-3" />
            Revert
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            className="h-7 text-xs gap-1"
            disabled={saving || !ready}
            onClick={() => void handleSave()}
          >
            {saving ? <Loader2 className="size-3 animate-spin" /> : <Save className="size-3" />}
            Save
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 text-xs gap-1"
            onClick={onExitEdit}
          >
            <Eye className="size-3" />
            Preview
          </Button>
        </div>
      </div>
      {externalChanged && (
        <div className="px-3 py-1.5 border-b border-amber-500/30 bg-amber-500/10 flex items-center justify-between gap-2 text-xs text-amber-700 dark:text-amber-300 shrink-0">
          <span>This spreadsheet changed on disk while you had unsaved edits.</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-[11px] gap-1"
            onClick={handleReloadLatest}
          >
            <RefreshCw className="size-3" />
            Reload latest
          </Button>
        </div>
      )}
      <div className="relative flex-1 min-h-0">
        {loadError ? (
          <div className="p-6 text-xs text-destructive">{loadError}</div>
        ) : (
          !ready && (
            <div className="absolute inset-0 z-10 flex items-center justify-center gap-2 bg-background/80 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Loading Univer spreadsheet canvas...
            </div>
          )
        )}
        <div ref={hostRef} className="w-full h-full" />
      </div>
    </div>
  );
}
