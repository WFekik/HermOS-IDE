"use client";

import * as React from "react";
import {
  Presentation,
  FileText,
  FileType,
  FileSpreadsheet,
  Download,
  RefreshCw,
  Sparkles,
  Check,
  LayoutGrid,
  ChevronDown,
  ExternalLink,
  AlertCircle,
  Pencil,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAppStore } from "@/stores/app-store";
import { apiGet } from "@/lib/api-client";
import { withInstanceTokenQuery } from "@/lib/instance-token";
import { useInstanceToken } from "@/hooks/use-instance-token";
import { subscribeWatch } from "@/lib/watch-client";
import type {
  OfficeRealView,
  RealXlsxView,
  XlsxCellView,
  XlsxSheetWindow,
} from "@/lib/office/ooxml-viewer";
import {
  inferOfficeDocType,
  type WorkspaceOfficeDocumentMeta as WorkspaceOfficeDoc,
} from "@/lib/office/types";
import { RealXlsxViewer } from "@/components/office/xlsx-viewer";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/hooks/use-translation";

const OFFICE_EXT_RE = /\.(docx|pptx|xlsx|xlsm|csv|tsv|pdf)$/i;
const OFFICE_CLIENT_CACHE_MAX = 12;

const LazyUniverSheetViewer = React.lazy(() =>
  import("@/components/office/univer-sheet-viewer").then((m) => ({
    default: m.UniverSheetViewer,
  })),
);

const LazyDocxNativeEditor = React.lazy(() =>
  import("@/components/office/docx-editor").then((m) => ({
    default: m.DocxNativeEditor,
  })),
);

const LazyPptxNativeEditor = React.lazy(() =>
  import("@/components/office/pptx-editor").then((m) => ({
    default: m.PptxNativeEditor,
  })),
);

const LazyPdfNativeEditor = React.lazy(() =>
  import("@/components/office/pdf-editor").then((m) => ({
    default: m.PdfNativeEditor,
  })),
);

interface CachedOfficeDocument {
  realView: OfficeRealView | null;
  updatedAt?: number;
  nonce: number;
}

const officeClientViewCache = new Map<string, CachedOfficeDocument>();

export function clearOfficePanelCache(): void {
  officeClientViewCache.clear();
}

function getCachedOfficeDoc(key: string): CachedOfficeDocument | undefined {
  const hit = officeClientViewCache.get(key);
  if (!hit) return undefined;
  officeClientViewCache.delete(key);
  officeClientViewCache.set(key, hit);
  return hit;
}

function setCachedOfficeDoc(key: string, entry: CachedOfficeDocument): void {
  if (officeClientViewCache.has(key)) {
    officeClientViewCache.delete(key);
  }
  while (officeClientViewCache.size >= OFFICE_CLIENT_CACHE_MAX) {
    const oldest = officeClientViewCache.keys().next().value;
    if (oldest === undefined) break;
    officeClientViewCache.delete(oldest);
  }
  officeClientViewCache.set(key, entry);
}

function inferOfficeBadge(docPath: string, realView: OfficeRealView | null): string {
  if (realView?.kind === "xlsx") return realView.format.toUpperCase();
  const lower = docPath.toLowerCase();
  if (lower.endsWith(".xlsm")) return "XLSM";
  if (lower.endsWith(".xlsx")) return "XLSX";
  if (lower.endsWith(".csv")) return "CSV";
  if (lower.endsWith(".tsv")) return "TSV";
  if (lower.endsWith(".pptx")) return "PPTX";
  if (lower.endsWith(".pdf")) return "PDF";
  return "DOCX";
}

function OfficeDocTypeIcon({
  type,
  className = "w-4 h-4",
}: {
  type: "presentation" | "document" | "spreadsheet" | "pdf";
  className?: string;
}) {
  if (type === "presentation") {
    return <Presentation className={cn("text-brand shrink-0", className)} />;
  }
  if (type === "spreadsheet") {
    return <FileSpreadsheet className={cn("text-emerald-500 shrink-0", className)} />;
  }
  if (type === "pdf") {
    return <FileText className={cn("text-rose-500 shrink-0", className)} />;
  }
  return <FileType className={cn("text-blue-500 shrink-0", className)} />;
}

function buildOfficeFileUrl(
  docPath: string,
  workspaceId: string | undefined,
  options: { download?: boolean; disposition?: "inline" | "attachment"; cacheBust?: number } = {},
  instanceToken: string | null = null,
): string {
  const params = new URLSearchParams({ path: docPath });
  if (workspaceId) params.set("workspaceId", workspaceId);
  if (options.download) params.set("download", "1");
  if (options.disposition) params.set("disposition", options.disposition);
  if (options.cacheBust && options.cacheBust > 0) {
    params.set("v", String(options.cacheBust));
  }
  return withInstanceTokenQuery(`/api/office/file?${params.toString()}`, instanceToken);
}

export function OfficePanel() {
  const { t } = useTranslation();
  const instanceToken = useInstanceToken();
  const activeOfficePath = useAppStore((s) => s.activeOfficePath);
  const setActiveOfficePath = useAppStore((s) => s.setActiveOfficePath);
  const officeRefreshNonce = useAppStore((s) => s.officeRefreshNonce);
  const setComposerDraft = useAppStore((s) => s.setComposerDraft);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);

  const [documents, setDocuments] = React.useState<WorkspaceOfficeDoc[]>([]);
  const [loadingDocs, setLoadingDocs] = React.useState(false);
  const [realView, setRealView] = React.useState<OfficeRealView | null>(null);
  const [loadingRealView, setLoadingRealView] = React.useState(false);
  const [watchNonce, setWatchNonce] = React.useState(0);
  const [loadingSheetWindow, setLoadingSheetWindow] = React.useState(false);
  const [activeDocUpdatedAt, setActiveDocUpdatedAt] = React.useState<number | undefined>(undefined);
  const [xlsxViewMode, setXlsxViewMode] = React.useState<"univer" | "preview" | null>(null);
  const [fullUniverView, setFullUniverView] = React.useState<RealXlsxView | null>(null);
  const [loadingFullUniverView, setLoadingFullUniverView] = React.useState(false);

  const fetchSeqRef = React.useRef(0);
  const viewSeqRef = React.useRef(0);
  const loadedRealKeyRef = React.useRef<string | null>(null);
  const tRef = React.useRef(t);
  React.useEffect(() => {
    tRef.current = t;
  }, [t]);

  const fetchDocuments = React.useCallback(
    async (overrideWsId?: string) => {
      const seq = ++fetchSeqRef.current;
      setLoadingDocs(true);
      const wsId = overrideWsId ?? activeWorkspace?.id;
      const wsQuery = wsId ? `&workspaceId=${encodeURIComponent(wsId)}` : "";
      try {
        const res = await apiGet<{ ok: boolean; documents: WorkspaceOfficeDoc[] }>(
          `/api/office/document?action=list${wsQuery}`,
        );
        if (seq !== fetchSeqRef.current) return;
        if (res?.ok && Array.isArray(res.documents)) {
          setDocuments(res.documents);
        }
      } catch {
        /* ignore background poll failures */
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoadingDocs(false);
        }
      }
    },
    [activeWorkspace?.id],
  );

  // Immediate workspace isolation: clear stale state when active workspace changes
  const lastWsIdRef = React.useRef<string | undefined>(activeWorkspace?.id);
  React.useEffect(() => {
    if (activeWorkspace?.id !== lastWsIdRef.current) {
      lastWsIdRef.current = activeWorkspace?.id;
      fetchSeqRef.current++;
      viewSeqRef.current++;
      loadedRealKeyRef.current = null;
      setRealView(null);
      setActiveDocUpdatedAt(undefined);
      setDocuments([]);
      setActiveOfficePath(null);
      void fetchDocuments(activeWorkspace?.id);
    }
  }, [activeWorkspace?.id, setActiveOfficePath, fetchDocuments]);

  // Initial fetch scoped to workspace (updates arrive via workspace watch & officeRefreshNonce)
  React.useEffect(() => {
    void fetchDocuments();
  }, [fetchDocuments]);

  // Live workspace watch: reload Office documents & active Real View on disk edits
  React.useEffect(() => {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let shouldRefreshActive = false;

    const unsubscribe = subscribeWatch("/api/workspace/watch", (ev) => {
      let payload: { path?: string; event?: string } | null = null;
      try {
        payload = JSON.parse(ev.data) as { path?: string; event?: string };
      } catch {
        payload = null;
      }
      const changedPath = payload?.path?.replace(/\\/g, "/");
      if (changedPath && !OFFICE_EXT_RE.test(changedPath)) return;

      const wsPrefix = `${activeWorkspace?.id ?? ""}:`;
      if (changedPath) {
        const docKey = `${wsPrefix}${changedPath}`;
        officeClientViewCache.delete(docKey);
      } else {
        for (const k of Array.from(officeClientViewCache.keys())) {
          if (k.startsWith(wsPrefix)) officeClientViewCache.delete(k);
        }
      }

      const curActive = useAppStore.getState().activeOfficePath?.replace(/\\/g, "/");
      if (!changedPath || changedPath === curActive) {
        shouldRefreshActive = true;
      }

      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void fetchDocuments();
        if (shouldRefreshActive) {
          shouldRefreshActive = false;
          setWatchNonce((n) => n + 1);
        }
      }, 250);
    });

    return () => {
      unsubscribe();
      if (debounceTimer) clearTimeout(debounceTimer);
    };
  }, [fetchDocuments, activeWorkspace?.id]);

  // Refresh document list whenever agent triggers an office refresh
  React.useEffect(() => {
    if (officeRefreshNonce > 0) {
      const wsPrefix = `${activeWorkspace?.id ?? ""}:`;
      for (const k of Array.from(officeClientViewCache.keys())) {
        if (k.startsWith(wsPrefix)) officeClientViewCache.delete(k);
      }
      void fetchDocuments();
    }
  }, [officeRefreshNonce, fetchDocuments, activeWorkspace?.id]);

  const combinedNonce = officeRefreshNonce + watchNonce;

  // Load real OOXML / PDF view whenever activeOfficePath or refresh nonce changes
  React.useEffect(() => {
    if (!activeOfficePath) {
      loadedRealKeyRef.current = null;
      setRealView(null);
      setActiveDocUpdatedAt(undefined);
      return;
    }

    const docTypeForPath = inferOfficeDocType(activeOfficePath);
    if (
      docTypeForPath === "document" ||
      docTypeForPath === "presentation" ||
      docTypeForPath === "pdf"
    ) {
      loadedRealKeyRef.current = null;
      setRealView(null);
      setLoadingRealView(false);
      setActiveDocUpdatedAt(undefined);
      return;
    }

    const cacheKey = `${activeWorkspace?.id ?? ""}:${activeOfficePath}`;
    const key = `${cacheKey}:${combinedNonce}`;
    if (loadedRealKeyRef.current === key) return;

    const isPathChange =
      !loadedRealKeyRef.current ||
      !loadedRealKeyRef.current.startsWith(`${cacheKey}:`);
    if (isPathChange) {
      setXlsxViewMode(null);
      setFullUniverView(null);
      setActiveDocUpdatedAt(undefined);
    }

    // Serve immediately from client LRU cache when switching back to an unmodified document
    const cached = getCachedOfficeDoc(cacheKey);
    if (cached && cached.nonce === combinedNonce) {
      loadedRealKeyRef.current = key;
      setRealView(cached.realView);
      setActiveDocUpdatedAt(cached.updatedAt);
      setLoadingRealView(false);
      return;
    }

    let cancelled = false;
    const seq = ++viewSeqRef.current;
    const wsQuery = activeWorkspace?.id
      ? `&workspaceId=${encodeURIComponent(activeWorkspace.id)}`
      : "";

    void (async () => {
      setLoadingRealView(true);
      try {
        const res = await apiGet<{
          ok: boolean;
          document?: {
            updatedAt?: number;
            realView?: OfficeRealView;
          };
        }>(`/api/office/document?path=${encodeURIComponent(activeOfficePath)}&windowed=1${wsQuery}`);
        if (cancelled || seq !== viewSeqRef.current) return;
        if (res?.ok && res.document) {
          loadedRealKeyRef.current = key;
          const nextView = res.document.realView ?? null;
          setRealView(nextView);
          setActiveDocUpdatedAt(res.document.updatedAt);
          setFullUniverView(null);
          setCachedOfficeDoc(cacheKey, {
            realView: nextView,
            updatedAt: res.document.updatedAt,
            nonce: combinedNonce,
          });
        }
      } catch {
        if (!cancelled && seq === viewSeqRef.current && isPathChange) {
          toast.error(tRef.current("office_manifest_failed"));
        }
      } finally {
        if (!cancelled && seq === viewSeqRef.current) {
          setLoadingRealView(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeOfficePath, activeWorkspace?.id, combinedNonce]);

  const handleRequestSheetWindow = React.useCallback(
    async (sheetIndex: number, rowStart: number, rowEnd: number) => {
      if (!activeOfficePath) return;
      const wsQuery = activeWorkspace?.id
        ? `&workspaceId=${encodeURIComponent(activeWorkspace.id)}`
        : "";
      const cacheKey = `${activeWorkspace?.id ?? ""}:${activeOfficePath}`;
      setLoadingSheetWindow(true);
      try {
        const res = await apiGet<{
          ok: boolean;
          sheetIndex: number;
          rowStart: number;
          rowEnd: number;
          totalRows: number;
          hasMore: boolean;
          cells: XlsxCellView[];
        }>(
          `/api/office/document?path=${encodeURIComponent(activeOfficePath)}&action=sheet-window&sheetIndex=${sheetIndex}&rowStart=${rowStart}&rowEnd=${rowEnd}${wsQuery}`,
        );
        if (!res?.ok || !Array.isArray(res.cells)) return;
        setRealView((prev) => {
          if (!prev || prev.kind !== "xlsx") return prev;
          const nextSheets = prev.sheets.map((s) => {
            if (s.index !== res.sheetIndex) return s;
            const mergedMap = new Map<string, XlsxCellView>();
            for (const c of s.cells) mergedMap.set(`${c.row}:${c.col}`, c);
            for (const c of res.cells) mergedMap.set(`${c.row}:${c.col}`, c);
            const prevWin = s.window;
            const nextWindow: XlsxSheetWindow = {
              rowStart: prevWin && !prevWin.deferred ? Math.min(prevWin.rowStart, res.rowStart) : res.rowStart,
              rowEnd: prevWin && !prevWin.deferred ? Math.max(prevWin.rowEnd, res.rowEnd) : res.rowEnd,
              totalRows: res.totalRows,
              hasMore: res.hasMore,
              deferred: false,
            };
            return {
              ...s,
              cells: Array.from(mergedMap.values()),
              window: nextWindow,
            };
          });
          const nextView: RealXlsxView = { ...prev, sheets: nextSheets };
          const existing = getCachedOfficeDoc(cacheKey);
          if (existing) {
            setCachedOfficeDoc(cacheKey, { ...existing, realView: nextView });
          }
          return nextView;
        });
      } catch {
        /* ignore transient sheet slice error */
      } finally {
        setLoadingSheetWindow(false);
      }
    },
    [activeOfficePath, activeWorkspace?.id],
  );

  const hasSheetOverlays =
    realView?.kind === "xlsx" &&
    realView.sheets.some((s) => (s.charts?.length ?? 0) > 0 || (s.images?.length ?? 0) > 0);
  const resolvedXlsxMode: "univer" | "preview" =
    realView?.kind === "xlsx"
      ? (xlsxViewMode ?? (hasSheetOverlays ? "preview" : "univer"))
      : "preview";
  const needsFullUniverFetch =
    realView?.kind === "xlsx" &&
    resolvedXlsxMode === "univer" &&
    !fullUniverView &&
    realView.sheets.some((s) => s.window?.hasMore || s.window?.deferred);

  // Hydrate the unwindowed workbook before mounting Univer so edits never diff against truncated/deferred sheets.
  React.useEffect(() => {
    if (!needsFullUniverFetch || !activeOfficePath) return;
    let cancelled = false;
    const wsQuery = activeWorkspace?.id
      ? `&workspaceId=${encodeURIComponent(activeWorkspace.id)}`
      : "";
    setLoadingFullUniverView(true);
    void (async () => {
      try {
        const res = await apiGet<{
          ok: boolean;
          document?: { updatedAt?: number; realView?: OfficeRealView };
        }>(`/api/office/document?path=${encodeURIComponent(activeOfficePath)}${wsQuery}`);
        if (cancelled) return;
        if (res?.ok && res.document?.realView?.kind === "xlsx") {
          setFullUniverView(res.document.realView);
          if (res.document.updatedAt !== undefined) {
            setActiveDocUpdatedAt(res.document.updatedAt);
          }
        } else {
          toast.error("Could not load full workbook for editing; showing preview.");
          setXlsxViewMode("preview");
        }
      } catch {
        if (!cancelled) {
          toast.error("Could not load full workbook for editing; showing preview.");
          setXlsxViewMode("preview");
        }
      } finally {
        if (!cancelled) setLoadingFullUniverView(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [needsFullUniverFetch, activeOfficePath, activeWorkspace?.id]);

  const handleSelectDoc = (docPath: string) => {
    setActiveOfficePath(docPath);
  };

  const handleTriggerPrompt = React.useCallback(
    (prompt: string) => {
      setComposerDraft(prompt);
      requestAnimationFrame(() => {
        const ta = (document.getElementById("hermos-chat-composer") ||
          document.querySelector('textarea[data-composer="true"]') ||
          document.querySelector("textarea")) as HTMLTextAreaElement | null;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(prompt.length, prompt.length);
        }
      });
      toast.success(t("office_prompt_loaded"));
    },
    [setComposerDraft, t],
  );

  const activeDocType = activeOfficePath ? inferOfficeDocType(activeOfficePath) : null;
  const activeDocBadge = activeOfficePath ? inferOfficeBadge(activeOfficePath, realView) : "DOCX";
  const activeDocTitle =
    (realView &&
      (realView.kind === "docx" ||
        realView.kind === "pptx" ||
        realView.kind === "pdf" ||
        realView.kind === "xlsx") &&
      realView.title) ||
    activeOfficePath?.split("/").pop() ||
    "Document";

  const activeDocMeta = React.useMemo(
    () =>
      activeOfficePath
        ? documents.find((d) => d.path === activeOfficePath || d.relPath === activeOfficePath)
        : undefined,
    [documents, activeOfficePath],
  );
  const activeDocBust = activeDocMeta?.updatedAt ?? combinedNonce;

  const inlineFileUrl = activeOfficePath
    ? buildOfficeFileUrl(
        activeOfficePath,
        activeWorkspace?.id,
        {
          disposition: "inline",
          cacheBust: activeDocBust || undefined,
        },
        instanceToken,
      )
    : "";
  const downloadFileUrl = activeOfficePath
    ? buildOfficeFileUrl(
        activeOfficePath,
        activeWorkspace?.id,
        {
          download: true,
          cacheBust: activeDocBust || undefined,
        },
        instanceToken,
      )
    : "";

  // =========================================================================
  // EMPTY STATE & DOCUMENT HUB (When no active document is selected)
  // =========================================================================
  if (!activeOfficePath) {
    return (
      <div className="flex flex-col h-full bg-background select-none overflow-y-auto">
        <div className="p-6 max-w-2xl mx-auto w-full">
          {documents.length > 0 ? (
            <div className="space-y-6">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-brand/10 border border-brand/20 flex items-center justify-center text-brand shrink-0">
                    <LayoutGrid className="w-5 h-5" />
                  </div>
                  <div>
                    <h2 className="text-base font-semibold text-foreground">
                      Workspace Office Documents
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      Select a document to inspect or edit live with the AI agent.
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={loadingDocs}
                  onClick={() => void fetchDocuments()}
                  className="h-8 w-8 text-muted-foreground hover:text-foreground shrink-0"
                  title="Refresh Office documents"
                >
                  <RefreshCw className={cn("w-4 h-4", loadingDocs && "animate-spin")} />
                </Button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {documents.map((d) => (
                  <button
                    key={d.path}
                    type="button"
                    onClick={() => handleSelectDoc(d.path)}
                    className="p-3.5 rounded-xl border border-border/80 bg-card/60 hover:bg-accent/40 hover:border-brand/40 transition-all text-start group flex items-start gap-3 cursor-pointer shadow-xs"
                  >
                    <div className="p-2 rounded-lg bg-background border border-border/60 group-hover:scale-105 transition-transform shrink-0">
                      <OfficeDocTypeIcon type={d.type} className="w-4 h-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold text-foreground truncate group-hover:text-brand transition-colors">
                        {d.name}
                      </div>
                      <div className="text-[11px] text-muted-foreground truncate mt-0.5">
                        {d.relPath || d.path}
                      </div>
                      <div className="flex items-center gap-2 text-[10px] text-muted-foreground/80 mt-2 font-mono">
                        <span>{d.size ? `${Math.round(d.size / 1024)} KB` : "0 KB"}</span>
                        <span>•</span>
                        <span>{new Date(d.updatedAt).toLocaleDateString()}</span>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center text-center max-w-md mx-auto pt-12">
              <div className="w-14 h-14 rounded-2xl bg-brand/10 border border-brand/20 flex items-center justify-center text-brand mb-5 shadow-xs">
                <FileText className="w-7 h-7" />
              </div>
              <h2 className="text-base font-semibold tracking-tight text-foreground mb-2">
                Office Document Viewer
              </h2>
              <p className="text-xs text-muted-foreground leading-relaxed mb-5">
                No Office documents in this workspace yet — open or ask the agent to inspect/edit{" "}
                <code className="font-mono text-foreground">.docx</code>,{" "}
                <code className="font-mono text-foreground">.pptx</code>,{" "}
                <code className="font-mono text-foreground">.xlsx</code>,{" "}
                <code className="font-mono text-foreground">.csv</code>, or{" "}
                <code className="font-mono text-foreground">.pdf</code> files.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loadingDocs}
                onClick={() => void fetchDocuments()}
                className="h-8 text-xs gap-1.5"
              >
                <RefreshCw className={cn("w-3.5 h-3.5", loadingDocs && "animate-spin")} />
                <span>Scan workspace</span>
              </Button>
            </div>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // REAL FORMAT OFFICE VIEWER (Native .pdf, Word .docx, PowerPoint .pptx)
  // =========================================================================
  return (
    <div
      tabIndex={0}
      className="flex flex-col h-full bg-background border-s border-border select-none overflow-hidden focus:outline-none"
    >
      {/* Top Toolbar */}
      <div className="h-8 border-b border-border px-2 flex items-center justify-between gap-1 shrink-0 bg-card/50 backdrop-blur-sm">
        <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs font-medium gap-1.5 max-w-[220px] truncate hover:bg-accent/60 shrink-0"
              >
                <OfficeDocTypeIcon type={activeDocType ?? "document"} className="w-3.5 h-3.5" />
                <span className="truncate font-semibold">{activeDocTitle}</span>
                <ChevronDown className="w-3 h-3 opacity-50 shrink-0 ms-0.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-72">
              <div className="px-2 py-1.5 text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">
                Workspace Documents ({documents.length})
              </div>
              <DropdownMenuSeparator />
              {documents.map((d) => (
                <DropdownMenuItem
                  key={d.path}
                  onClick={() => handleSelectDoc(d.path)}
                  className="text-xs cursor-pointer flex items-center gap-2"
                >
                  <OfficeDocTypeIcon type={d.type} className="w-3.5 h-3.5" />
                  <span className="truncate font-medium flex-1">{d.name}</span>
                  {activeOfficePath === d.path && (
                    <Check className="w-3.5 h-3.5 text-brand shrink-0" />
                  )}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => setActiveOfficePath(null)}
                className="text-xs cursor-pointer flex items-center gap-2 text-muted-foreground"
              >
                <LayoutGrid className="w-3.5 h-3.5 shrink-0" />
                <span>All Workspace Documents</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Badge variant="outline" className="text-[9px] font-mono px-1.5 py-0 uppercase shrink-0 font-semibold">
            {activeDocBadge}
          </Badge>

          {activeWorkspace?.name && (
            <Badge
              variant="secondary"
              className="text-[9px] font-mono px-1.5 py-0 shrink-0 opacity-80 max-w-[110px] truncate"
              title={`Active Project: ${activeWorkspace.name}`}
            >
              {activeWorkspace.name}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {activeDocType === "pdf" && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => {
                    if (inlineFileUrl) {
                      window.open(inlineFileUrl, "_blank", "noopener,noreferrer");
                    }
                  }}
                  className="h-7 w-7 text-muted-foreground hover:text-foreground"
                  title="Open Externally"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Open Externally</TooltipContent>
            </Tooltip>
          )}

          {realView?.kind === "xlsx" && (
            <Button
              type="button"
              variant={resolvedXlsxMode === "univer" ? "secondary" : "outline"}
              size="sm"
              onClick={() =>
                setXlsxViewMode(resolvedXlsxMode === "univer" ? "preview" : "univer")
              }
              className="h-7 px-2 text-xs gap-1"
              title={
                resolvedXlsxMode === "univer"
                  ? "Switch to static preview with charts/images"
                  : "Open interactive Univer spreadsheet editor"
              }
            >
              <Pencil className="w-3 h-3" />
              <span className="hidden sm:inline">
                {resolvedXlsxMode === "univer" ? "Preview" : "Edit in Univer"}
              </span>
            </Button>
          )}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => {
                  if (activeOfficePath) {
                    const cacheKey = `${activeWorkspace?.id ?? ""}:${activeOfficePath}`;
                    officeClientViewCache.delete(cacheKey);
                  }
                  setWatchNonce((n) => n + 1);
                }}
                className="h-7 w-7 text-muted-foreground hover:text-foreground"
                title="Reload Document"
              >
                <RefreshCw className={cn("w-3.5 h-3.5", loadingRealView && "animate-spin")} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">Reload Document</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => handleTriggerPrompt(`In @${activeOfficePath}, please `)}
                className="h-7 w-7 text-muted-foreground hover:text-brand"
              >
                <Sparkles className="w-3.5 h-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t("ask_agent_refine")}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => {
                  if (downloadFileUrl) {
                    window.open(downloadFileUrl, "_blank", "noopener,noreferrer");
                  }
                }}
                className="h-7 w-7 text-muted-foreground hover:text-foreground"
                title={t("download_file")}
              >
                <Download className="w-3.5 h-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t("download_file")}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
        {activeDocType === "pdf" && activeOfficePath ? (
          <React.Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                <RefreshCw className="w-4 h-4 animate-spin" />
                <span>Loading PDF editor...</span>
              </div>
            }
          >
            <LazyPdfNativeEditor
              key={`${activeWorkspace?.id ?? ""}:${activeOfficePath}`}
              docPath={activeOfficePath}
              workspaceId={activeWorkspace?.id}
              updatedAt={activeDocUpdatedAt ?? activeDocMeta?.updatedAt}
              refreshNonce={combinedNonce}
              onSaved={(nextUpdatedAt) => {
                if (nextUpdatedAt !== undefined) setActiveDocUpdatedAt(nextUpdatedAt);
                void fetchDocuments();
              }}
            />
          </React.Suspense>
        ) : activeDocType === "document" && activeOfficePath ? (
          <React.Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                <RefreshCw className="w-4 h-4 animate-spin" />
                <span>Loading Word editor...</span>
              </div>
            }
          >
            <LazyDocxNativeEditor
              key={`${activeWorkspace?.id ?? ""}:${activeOfficePath}`}
              docPath={activeOfficePath}
              workspaceId={activeWorkspace?.id}
              updatedAt={activeDocUpdatedAt ?? activeDocMeta?.updatedAt}
              refreshNonce={combinedNonce}
              onSaved={(nextUpdatedAt) => {
                if (nextUpdatedAt !== undefined) setActiveDocUpdatedAt(nextUpdatedAt);
                void fetchDocuments();
              }}
            />
          </React.Suspense>
        ) : activeDocType === "presentation" && activeOfficePath ? (
          <React.Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                <RefreshCw className="w-4 h-4 animate-spin" />
                <span>Loading PowerPoint editor...</span>
              </div>
            }
          >
            <LazyPptxNativeEditor
              key={`${activeWorkspace?.id ?? ""}:${activeOfficePath}`}
              docPath={activeOfficePath}
              workspaceId={activeWorkspace?.id}
              updatedAt={activeDocUpdatedAt ?? activeDocMeta?.updatedAt}
              refreshNonce={combinedNonce}
              onSaved={(nextUpdatedAt) => {
                if (nextUpdatedAt !== undefined) setActiveDocUpdatedAt(nextUpdatedAt);
                void fetchDocuments();
              }}
            />
          </React.Suspense>
        ) : loadingRealView && !realView ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <RefreshCw className="w-4 h-4 animate-spin" />
            <span>Loading real document format...</span>
          </div>
        ) : realView?.kind === "xlsx" ? (
          resolvedXlsxMode === "univer" && activeOfficePath ? (
            loadingFullUniverView || needsFullUniverFetch ? (
              <div className="flex-1 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                <RefreshCw className="w-4 h-4 animate-spin" />
                <span>Loading full workbook for Univer editor...</span>
              </div>
            ) : (
              <React.Suspense
                fallback={
                  <div className="flex-1 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    <span>Loading interactive sheet editor...</span>
                  </div>
                }
              >
                <LazyUniverSheetViewer
                  key={`${activeWorkspace?.id ?? ""}:${activeOfficePath}`}
                  docPath={activeOfficePath}
                  workspaceId={activeWorkspace?.id}
                  updatedAt={activeDocUpdatedAt ?? activeDocMeta?.updatedAt}
                  view={fullUniverView ?? realView}
                  onSaved={(nextUpdatedAt) => {
                    if (nextUpdatedAt !== undefined) setActiveDocUpdatedAt(nextUpdatedAt);
                    const cacheKey = `${activeWorkspace?.id ?? ""}:${activeOfficePath}`;
                    officeClientViewCache.delete(cacheKey);
                    loadedRealKeyRef.current = null;
                    void fetchDocuments();
                  }}
                  onExitEdit={() => setXlsxViewMode("preview")}
                />
              </React.Suspense>
            )
          ) : (
            <RealXlsxViewer
              key={`${activeWorkspace?.id ?? ""}:${activeOfficePath}`}
              view={realView}
              onRequestSheetWindow={handleRequestSheetWindow}
              loadingSheetWindow={loadingSheetWindow}
            />
          )
        ) : realView?.kind === "error" ? (
          <div className="flex-1 overflow-y-auto p-6 flex flex-col items-center justify-center gap-4">
            <div className="max-w-lg w-full rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 space-y-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-amber-600 dark:text-amber-300">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>Could not parse {realView.fileType.toUpperCase()} layout</span>
              </div>
              <p className="text-xs text-muted-foreground">{realView.error}</p>
              {realView.extractedText && (
                <pre className="mt-2 max-h-64 overflow-y-auto rounded-md border border-border bg-background/80 p-3 text-xs whitespace-pre-wrap select-text">
                  {realView.extractedText}
                </pre>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
