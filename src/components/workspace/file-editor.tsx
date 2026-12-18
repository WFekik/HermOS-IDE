"use client";

import * as React from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  normalizePrismLanguage,
  tokenizePrismLines,
  type PrismLine,
} from "@/lib/prism";
import { useTheme } from "@/components/theme/theme-provider";
import { toast } from "sonner";
import {
  FileText,
  Pencil,
  Save,
  Copy,
  Check,
  X,
  Loader2,
  AlertTriangle,
  RotateCw,
  Wand2,
  Hash,
  Eye,
  EyeOff,
  Columns2,
  Sparkles,
  Search,
  ChevronUp,
  ChevronDown,
  ChevronRight,
  Replace,
  AlertCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  formatBytes,
  langFromPath,
  isFormattablePath,
  isBinaryPlaceholder,
  formatFile,
  autosaveFile,
  syncLspDiagnostics,
  clearLspBuffer,
  fetchLspHover,
  fetchLspDefinition,
  fetchLspCompletions,
  type WorkspaceFile,
  type WriteResponse,
  type SaveFileOptions,
  type LspDiagnostic,
  type LspHoverResult,
  type LspLocation,
  type LspCompletionItem,
} from "@/components/workspace/types";
import {
  EDITOR_LINE_HEIGHT_PX,
  EDITOR_PADDING_BOTTOM_PX,
  EDITOR_PADDING_LEFT_PX,
  EDITOR_PADDING_TOP_PX,
  applyAutoClosePair,
  applyEnterAutoIndent,
  applyPairBackspace,
  applyTabIndent,
  findMatches,
  getSelectionSlice,
  isPartialWorkspaceFile,
  lineColToOffset,
  offsetToLineColFromLines,
  spliceLines,
  spliceTextRange,
  type LineCol,
  type SelectionSlice,
} from "@/components/workspace/editor-utils";
import { DiffViewer } from "@/components/ide/diff-viewer";
import { ApiRequestError } from "@/lib/api-client";
import { withInstanceTokenUrl } from "@/lib/instance-token";
import { subscribeWatch } from "@/lib/watch-client";
import { Minimap } from "@/components/workspace/minimap";
import { BreadcrumbBar } from "@/components/workspace/breadcrumb-bar";
import { InlineAiLens } from "@/components/ide/inline-ai-lens";
import { MediaPanel } from "@/components/panels/media-panel";
import { isMediaFilePath } from "@/lib/dock-tabs";
import { useAppStore } from "@/stores/app-store";
import { useTranslation } from "@/hooks/use-translation";
import { tOr } from "@/lib/i18n";

/** A line-range request. `null` = default read (full file). */
export interface FileRange {
  start: number;
  end: number;
}

export type EditorSide = "left" | "right";

export interface FileEditorProps {
  path: string | null;
  file: WorkspaceFile | undefined;
  loading: boolean;
  error: Error | null;
  /** Current range being viewed (null = default read). */
  range: FileRange | null;
  onSave: (
    path: string,
    content: string,
    opts?: SaveFileOptions,
  ) => Promise<WriteResponse | void>;
  onAutosave?: (
    path: string,
    content: string,
    opts?: SaveFileOptions,
  ) => Promise<WriteResponse | void>;
  onRetry?: () => void;
  /** Load the full file cleanly (stitching chunks if >500KB). */
  onLoadFull: () => void;
  /** Load a specific line range. Capped at MAX_RANGE per request. */
  onLoadRange: (start: number, end: number) => void;
  /** Reset to the default file read (drops any active range). */
  onLoadDefault: () => void;
  /** Called when watch detects an external modification while buffer is clean. */
  onExternalChange?: () => void;
  side?: EditorSide;
  isActive?: boolean;
  onFocusSide?: () => void;
  onCloseSplit?: () => void;
}

const AUTOSAVE_DEBOUNCE_MS = 1400;
const DIAGNOSTICS_DEBOUNCE_MS = 450;
const HOVER_DEBOUNCE_MS = 260;
const COMPLETIONS_DEBOUNCE_MS = 160;
const SLICE_PAGE_SIZE = 1000;

const HIGHLIGHT_PAGE_LINES = 120;
const HIGHLIGHT_PAGE_CACHE_LIMIT = 24;
const MAX_HIGHLIGHT_LINE_CHARS = 2500;

const HighlightedCodeLine = React.memo(function HighlightedCodeLine({
  tokens,
  topPx,
  paddingLeftPx,
}: {
  tokens: PrismLine;
  topPx: number;
  paddingLeftPx: number;
}) {
  return (
    <div
      aria-hidden
      className="pointer-events-none select-none absolute left-0 right-0 whitespace-pre"
      style={{
        top: `${topPx}px`,
        height: `${EDITOR_LINE_HEIGHT_PX}px`,
        paddingLeft: `${paddingLeftPx}px`,
        paddingRight: "16px",
        fontFamily: "var(--font-mono)",
        fontSize: "12px",
        lineHeight: `${EDITOR_LINE_HEIGHT_PX}px`,
        tabSize: 2,
      }}
    >
      {tokens.map((token, i) =>
        token.color ? (
          <span key={i} style={{ color: token.color }}>
            {token.text}
          </span>
        ) : (
          <React.Fragment key={i}>{token.text}</React.Fragment>
        ),
      )}
    </div>
  );
});

export function FileEditor({
  path,
  file,
  loading,
  error,
  range,
  onSave,
  onAutosave,
  onRetry,
  onLoadFull,
  onLoadRange,
  onLoadDefault,
  onExternalChange,
  side = "left",
  isActive = true,
  onFocusSide,
  onCloseSplit,
}: FileEditorProps) {
  const { t, language } = useTranslation();
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";
  const langKey = language ?? "en";

  const [draft, setDraft] = React.useState("");
  const [hasEdited, setHasEdited] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [autosaveState, setAutosaveState] = React.useState<
    "idle" | "saving" | "saved"
  >("idle");
  const [copied, setCopied] = React.useState(false);

  const [conflictState, setConflictState] = React.useState<
    null | "external" | "save-409"
  >(null);

  const [formatBusy, setFormatBusy] = React.useState(false);
  const [formatResult, setFormatResult] = React.useState<{
    path: string;
    oldContent: string;
    newContent: string;
  } | null>(null);
  const [formatApplyBusy, setFormatApplyBusy] = React.useState(false);

  const [gotoOpen, setGotoOpen] = React.useState(false);
  const [gotoValue, setGotoValue] = React.useState("");
  const [gotoError, setGotoError] = React.useState<string | null>(null);

  const [lensOpen, setLensOpen] = React.useState(false);
  const [lensSlice, setLensSlice] = React.useState<SelectionSlice | null>(null);

  const [findOpen, setFindOpen] = React.useState(false);
  const [replaceOpen, setReplaceOpen] = React.useState(false);
  const [findQuery, setFindQuery] = React.useState("");
  const [replaceQuery, setReplaceQuery] = React.useState("");
  const [caseSensitive, setCaseSensitive] = React.useState(false);
  const [activeMatchIdx, setActiveMatchIdx] = React.useState(0);

  const [cursor, setCursor] = React.useState<LineCol>({ line: 1, col: 1 });
  const [highlightedLine, setHighlightedLine] = React.useState<number | null>(
    null,
  );
  const highlightTimer = React.useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  const minimapViewportRef = React.useRef<HTMLDivElement | null>(null);

  // LSP state
  const [diagnostics, setDiagnostics] = React.useState<LspDiagnostic[]>([]);
  const [hoverInfo, setHoverInfo] = React.useState<{
    line: number;
    col: number;
    result: LspHoverResult | null;
    diagnostic?: LspDiagnostic;
  } | null>(null);
  const [definitionsPicker, setDefinitionsPicker] = React.useState<
    LspLocation[] | null
  >(null);
  const [completions, setCompletions] = React.useState<{
    items: LspCompletionItem[];
    line: number;
    col: number;
    selectedIdx: number;
    prefixStartOffset: number;
  } | null>(null);

  const editorBodyRef = React.useRef<HTMLDivElement | null>(null);
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const findInputRef = React.useRef<HTMLInputElement | null>(null);
  const measureRef = React.useRef<HTMLSpanElement | null>(null);
  const [charWidth, setCharWidth] = React.useState(7.2);

  // Concurrency baseline refs (track disk state without clobbering edits)
  const baseContentRef = React.useRef<string>("");
  const baseHashRef = React.useRef<string | undefined>(undefined);
  const baseMtimeRef = React.useRef<number | undefined>(undefined);
  const lastSelfWriteAtRef = React.useRef<number>(0);

  // Pending scroll/jump resolved once target line enters loaded range
  const pendingJumpRef = React.useRef<{ line: number; col?: number } | null>(
    null,
  );

  const fileWatchEnabled = useAppStore((s) => s.fileWatchEnabled);
  const toggleFileWatchEnabled = useAppStore((s) => s.toggleFileWatchEnabled);
  const setFileWatchConnected = useAppStore((s) => s.setFileWatchConnected);
  const closeFileTab = useAppStore((s) => s.closeFileTab);
  const setFileTabDirty = useAppStore((s) => s.setFileTabDirty);
  const splitEditorOpen = useAppStore((s) => s.splitEditorOpen);
  const toggleSplitEditor = useAppStore((s) => s.toggleSplitEditor);
  const setRightPanelTab = useAppStore((s) => s.setRightPanelTab);
  const setEditorCursor = useAppStore((s) => s.setEditorCursor);

  const isBinaryFile =
    file?.isBinary === true || isBinaryPlaceholder(file?.content ?? "");
  const isPartialFile = isPartialWorkspaceFile(file);
  const readOnly = isBinaryFile || isPartialFile || !file;

  const activeContent = hasEdited ? draft : (file?.content ?? "");
  const dirty =
    hasEdited &&
    file != null &&
    !isPartialFile &&
    !isBinaryFile &&
    draft !== baseContentRef.current;

  const linesCacheRef = React.useRef<{ content: string; lines: string[] } | null>(null);
  const lines = React.useMemo(() => {
    const prev = linesCacheRef.current;
    const next =
      prev && prev.content !== activeContent
        ? spliceLines(prev.lines, prev.content, activeContent)
        : activeContent.split("\n");
    linesCacheRef.current = { content: activeContent, lines: next };
    return next;
  }, [activeContent]);
  const totalLines = file?.totalLines ?? (activeContent ? lines.length : 0);
  const visibleStart = file?.startLine ?? range?.start ?? 1;
  const lineOffset = Math.max(0, visibleStart - 1);
  const visibleEnd = isPartialFile
    ? (file?.endLine ?? range?.end ?? lineOffset + lines.length)
    : lineOffset + lines.length;
  const isRangeView =
    range !== null || file?.startLine !== undefined || isPartialFile;

  const draftRef = React.useRef(draft);
  const hasEditedRef = React.useRef(hasEdited);
  const fileRef = React.useRef(file);
  React.useEffect(() => {
    draftRef.current = draft;
    hasEditedRef.current = hasEdited;
    fileRef.current = file;
  }, [draft, hasEdited, file]);
  const prevFileRef = React.useRef<WorkspaceFile | undefined>(undefined);

  // Reset per-file state when path switches
  const prevPathRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    const oldPath = prevPathRef.current;
    if (oldPath && oldPath !== path) {
      void clearLspBuffer(oldPath).catch(() => {});
    }
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (hoverAbortRef.current) {
      hoverAbortRef.current.abort();
      hoverAbortRef.current = null;
    }
    if (compTimerRef.current) {
      clearTimeout(compTimerRef.current);
      compTimerRef.current = null;
    }
    if (compAbortRef.current) {
      compAbortRef.current.abort();
      compAbortRef.current = null;
    }
    prevPathRef.current = path;
    prevFileRef.current = undefined;
    setHasEdited(false);
    setDraft("");
    setAutosaveState("idle");
    setConflictState(null);
    setFormatResult(null);
    setGotoOpen(false);
    setGotoValue("");
    setGotoError(null);
    setLensOpen(false);
    setLensSlice(null);
    setHighlightedLine(null);
    setDiagnostics([]);
    setHoverInfo(null);
    setDefinitionsPicker(null);
    setCompletions(null);
    baseContentRef.current = "";
    baseHashRef.current = undefined;
    baseMtimeRef.current = undefined;
  }, [path]);

  React.useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      if (hoverAbortRef.current) hoverAbortRef.current.abort();
      if (compTimerRef.current) clearTimeout(compTimerRef.current);
      if (compAbortRef.current) compAbortRef.current.abort();
    };
  }, []);

  // Sync baseline only when a fresh/changed file response arrives while clean
  React.useEffect(() => {
    if (!file || file.path !== path) return;
    const prev = prevFileRef.current;
    const fileChanged =
      !prev ||
      prev.path !== file.path ||
      prev.content !== file.content ||
      prev.hash !== file.hash ||
      prev.mtimeMs !== file.mtimeMs;
    if (!fileChanged) return;
    prevFileRef.current = file;
    if (!hasEditedRef.current || draftRef.current === baseContentRef.current) {
      baseContentRef.current = file.content;
      baseHashRef.current = file.hash;
      baseMtimeRef.current = file.mtimeMs;
      if (hasEditedRef.current) {
        setHasEdited(false);
        setDraft("");
      }
    }
  }, [file, path]);

  // Report dirty state to tab bar
  React.useEffect(() => {
    if (!path) return;
    setFileTabDirty(path, dirty);
  }, [path, dirty, setFileTabDirty]);

  React.useEffect(() => {
    return () => {
      if (path) setFileTabDirty(path, false);
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
    };
  }, [path, setFileTabDirty]);

  // Report active editor cursor to global StatusBar store
  React.useEffect(() => {
    if (!isActive) return;
    if (!path || !file) {
      setEditorCursor(null);
      return;
    }
    setEditorCursor(cursor);
  }, [isActive, path, file, cursor, setEditorCursor]);

  React.useEffect(() => {
    return () => {
      if (isActive) setEditorCursor(null);
    };
  }, [isActive, setEditorCursor]);

  // Warn on window close if dirty
  React.useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  // Measure exact monospace character advance width for caret/hover alignment
  React.useLayoutEffect(() => {
    const el = measureRef.current;
    if (!el) return;
    const w = el.getBoundingClientRect().width;
    if (w > 10) setCharWidth(w / 10);
  }, [path, isDark]);

  // Virtualizer for syntax-highlighted rows & gutter
  const rowVirtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => EDITOR_LINE_HEIGHT_PX,
    overscan: 10,
    initialRect: { width: 800, height: 600 },
  });

  const virtualItems = rowVirtualizer.getVirtualItems();
  const firstRenderedIdx = virtualItems[0]?.index ?? 0;
  const lastRenderedIdx =
    virtualItems[virtualItems.length - 1]?.index ??
    Math.min(lines.length - 1, 59);

  // Sync minimap viewport from scrollRef (rAF-throttled). The viewport rect is
  // mutated directly on its DOM node so scrolling causes no per-frame state.
  React.useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !file) {
      return;
    }
    let rafId: number | null = null;
    const updateMinimap = () => {
      const top = scroller.scrollTop;
      const h = scroller.clientHeight;
      if (h <= 0 || lines.length === 0) return;
      const localStart = Math.max(
        1,
        Math.floor((top - EDITOR_PADDING_TOP_PX) / EDITOR_LINE_HEIGHT_PX) + 1,
      );
      const localEnd = Math.max(
        localStart,
        Math.floor((top + h - EDITOR_PADDING_TOP_PX) / EDITOR_LINE_HEIGHT_PX) + 1,
      );
      const vpEl = minimapViewportRef.current;
      if (vpEl) {
        vpEl.style.top = `${((localStart - 1) / lines.length) * 100}%`;
        vpEl.style.height = `max(${((localEnd - localStart + 1) / lines.length) * 100}%, 6px)`;
      }
    };
    const scheduleScrollUpdate = () => {
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          updateMinimap();
        });
      } else {
        updateMinimap();
      }
    };
    const scheduleResizeUpdate = () => {
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          updateMinimap();
        });
      } else {
        updateMinimap();
      }
    };
    updateMinimap();
    scroller.addEventListener("scroll", scheduleScrollUpdate, { passive: true });
    window.addEventListener("resize", scheduleResizeUpdate);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      scroller.removeEventListener("scroll", scheduleScrollUpdate);
      window.removeEventListener("resize", scheduleResizeUpdate);
    };
  }, [file, lineOffset, lines.length]);

  const dirtyRef = React.useRef(dirty);
  React.useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  // Keep SSE watch connected even while editing so dirty conflicts are surfaced
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    if (!path || !fileWatchEnabled || typeof EventSource === "undefined") {
      setFileWatchConnected(false);
      return;
    }

    let disposed = false;
    const unsubscribe = subscribeWatch(
      "/api/workspace/watch",
      (ev) => {
        if (disposed) return;
        let payload: { path?: string; event?: string } | null = null;
        try {
          payload = JSON.parse(ev.data) as { path?: string; event?: string };
        } catch {
          return;
        }
        if (!payload || payload.path !== path) return;
        if (payload.event === "delete") {
          closeFileTab(path);
          toast.warning(t("file_was_deleted"), { description: path });
          return;
        }
        if (payload.event === "change" || payload.event === "rename") {
          if (Date.now() - lastSelfWriteAtRef.current < 2200) return;
          if (dirtyRef.current) {
            setConflictState("external");
          } else {
            onExternalChange?.();
          }
        }
      },
      (connected) => {
        if (!disposed) setFileWatchConnected(connected);
      },
    );

    return () => {
      disposed = true;
      unsubscribe();
      setFileWatchConnected(false);
    };
  }, [path, fileWatchEnabled, closeFileTab, onExternalChange, setFileWatchConnected, t]);

  const updateDraft = React.useCallback(
    (nextValue: string) => {
      if (readOnly) return;
      setHasEdited(true);
      setDraft(nextValue);
      setAutosaveState("idle");
      if (conflictState === "save-409") setConflictState(null);
    },
    [readOnly, conflictState],
  );

  const commitWriteResult = React.useCallback(
    (writtenContent: string, res?: WriteResponse | void) => {
      lastSelfWriteAtRef.current = Date.now();
      baseContentRef.current = writtenContent;
      if (res && typeof res === "object") {
        if (res.hash !== undefined) baseHashRef.current = res.hash;
        if (res.mtimeMs !== undefined) baseMtimeRef.current = res.mtimeMs;
      }
      if (fileRef.current?.content === writtenContent) {
        setHasEdited(false);
        setDraft("");
      } else {
        setHasEdited(true);
        setDraft(writtenContent);
      }
      setConflictState(null);
    },
    [],
  );

  const save = React.useCallback(
    async (forceOverwrite = false) => {
      if (!path || !file || readOnly || !dirty) return;
      setSaving(true);
      try {
        const opts: SaveFileOptions | undefined = forceOverwrite
          ? undefined
          : {
              expectedHash: baseHashRef.current,
              expectedMtimeMs: baseMtimeRef.current,
            };
        const res = await onSave(path, draft, opts);
        commitWriteResult(draft, res);
        setAutosaveState("saved");
      } catch (e) {
        if (e instanceof ApiRequestError && e.status === 409) {
          setConflictState("save-409");
        }
      } finally {
        setSaving(false);
      }
    },
    [path, file, readOnly, dirty, draft, onSave, commitWriteResult],
  );

  const cancelEdit = React.useCallback(() => {
    if (path && hasEdited) {
      void clearLspBuffer(path).catch(() => {});
    }
    setHasEdited(false);
    setDraft("");
    setConflictState(null);
    setAutosaveState("idle");
  }, [path, hasEdited]);

  // Debounced background autosave
  React.useEffect(() => {
    if (!path || !file || readOnly || !dirty || saving || conflictState) {
      return;
    }
    const contentSnapshot = draft;
    const expectedHash = baseHashRef.current;
    const expectedMtimeMs = baseMtimeRef.current;

    const timer = window.setTimeout(() => {
      setAutosaveState("saving");
      const runner =
        onAutosave ??
        ((p: string, c: string, o?: SaveFileOptions) => autosaveFile(p, c, o));
      void runner(path, contentSnapshot, { expectedHash, expectedMtimeMs })
        .then((res) => {
          lastSelfWriteAtRef.current = Date.now();
          if (res && typeof res === "object") {
            if (res.hash !== undefined) baseHashRef.current = res.hash;
            if (res.mtimeMs !== undefined) baseMtimeRef.current = res.mtimeMs;
          }
          baseContentRef.current = contentSnapshot;
          if (draftRef.current === contentSnapshot && fileRef.current?.content === contentSnapshot) {
            setHasEdited(false);
            setDraft("");
          }
          setAutosaveState("saved");
        })
        .catch((e) => {
          setAutosaveState("idle");
          if (e instanceof ApiRequestError && e.status === 409) {
            setConflictState("save-409");
          }
        });
    }, AUTOSAVE_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [path, file, readOnly, dirty, draft, saving, conflictState, onAutosave]);

  // Live LSP Diagnostics sync
  React.useEffect(() => {
    if (!path || !file || isBinaryFile || isPartialFile || loading || error) {
      setDiagnostics([]);
      return;
    }
    const ac = new AbortController();
    const timer = window.setTimeout(() => {
      void syncLspDiagnostics(
        path,
        hasEdited ? activeContent : undefined,
        { signal: ac.signal },
      )
        .then((res) => {
          if (!ac.signal.aborted) {
            setDiagnostics(Array.isArray(res.diagnostics) ? res.diagnostics : []);
          }
        })
        .catch(() => {});
    }, hasEdited ? DIAGNOSTICS_DEBOUNCE_MS : 60);

    return () => {
      ac.abort();
      window.clearTimeout(timer);
    };
  }, [path, file, isBinaryFile, isPartialFile, loading, error, hasEdited, activeContent]);

  // Scroll + highlight + optional caret placement
  const scrollToLine = React.useCallback(
    (lineNo: number, col?: number, opts?: { instant?: boolean }) => {
      const localLine = Math.max(1, lineNo - lineOffset);
      const scroller = scrollRef.current;
      if (scroller) {
        const targetY =
          EDITOR_PADDING_TOP_PX + (localLine - 1) * EDITOR_LINE_HEIGHT_PX;
        const centered = Math.max(0, targetY - scroller.clientHeight / 3);
        scroller.scrollTo({ top: centered, behavior: opts?.instant ? "auto" : "smooth" });
      }
      setHighlightedLine(lineNo);
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
      highlightTimer.current = setTimeout(
        () => setHighlightedLine(null),
        1400,
      );

      if (col !== undefined && textareaRef.current && !isPartialFile) {
        const offset = lineColToOffset(activeContent, lineNo, col, lineOffset);
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(offset, offset);
        setCursor({ line: lineNo, col });
      }
    },
    [lineOffset, activeContent, isPartialFile],
  );

  // Fulfill deferred jump as soon as target line enters loaded file range
  React.useEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending || !file || loading) return;
    if (pending.line >= visibleStart && pending.line <= visibleEnd) {
      pendingJumpRef.current = null;
      requestAnimationFrame(() => scrollToLine(pending.line, pending.col));
    }
  }, [file, loading, visibleStart, visibleEnd, scrollToLine]);

  const navigateToLine = React.useCallback(
    (lineNo: number, col?: number, opts?: { instant?: boolean }) => {
      const needRangeLoad =
        !!path && (lineNo < visibleStart || lineNo > visibleEnd);
      if (needRangeLoad) {
        pendingJumpRef.current = { line: lineNo, col };
        const newStart = Math.max(1, lineNo - 20);
        const newEnd =
          totalLines > 0 ? Math.min(totalLines, lineNo + 20) : lineNo + 20;
        onLoadRange(newStart, newEnd);
        return;
      }
      scrollToLine(lineNo, col, opts);
    },
    [path, visibleStart, visibleEnd, totalLines, onLoadRange, scrollToLine],
  );

  const openInlineAiLens = React.useCallback(() => {
    if (!file || isBinaryFile || isPartialFile) return;
    const ta = textareaRef.current;
    const start = ta?.selectionStart ?? 0;
    const end = ta?.selectionEnd ?? start;
    const slice = getSelectionSlice(activeContent, start, end, lineOffset);
    setLensSlice(slice);
    setLensOpen(true);
  }, [file, isBinaryFile, isPartialFile, activeContent, lineOffset]);

  // Keyboard shortcuts (Save, Inline AI, Find, Replace)
  React.useEffect(() => {
    if (!isActive || !file) return;
    const handler = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (key === "s") {
        e.preventDefault();
        if (!saving && dirty) void save();
      } else if (key === "i") {
        e.preventDefault();
        openInlineAiLens();
      } else if (key === "f") {
        e.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
      } else if (key === "h" && !readOnly) {
        e.preventDefault();
        setFindOpen(true);
        setReplaceOpen(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [isActive, file, saving, dirty, save, openInlineAiLens, readOnly]);

  const openGoto = React.useCallback(() => {
    setGotoValue("");
    setGotoError(null);
    setGotoOpen(true);
  }, []);

  React.useEffect(() => {
    const handler = (e: Event) => {
      if (!isActive) return;
      const detail = (e as CustomEvent<{ side?: "left" | "right" }>).detail;
      if (detail?.side && detail.side !== side) return;
      if (path) openGoto();
    };
    window.addEventListener("hermos:go-to-line", handler);
    return () => window.removeEventListener("hermos:go-to-line", handler);
  }, [path, openGoto, isActive, side]);

  React.useEffect(() => {
    const handler = (e: Event) => {
      if (!isActive) return;
      const detail = (
        e as CustomEvent<{ line: number; column?: number; side?: "left" | "right" }>
      ).detail;
      if (!detail || typeof detail.line !== "number") return;
      if (detail.side && detail.side !== side) return;
      navigateToLine(detail.line, detail.column);
    };
    window.addEventListener("hermos:scroll-to-line", handler as EventListener);
    return () =>
      window.removeEventListener("hermos:scroll-to-line", handler as EventListener);
  }, [isActive, side, navigateToLine]);

  // Find & Replace matching
  const matches = React.useMemo(
    () => (findOpen && findQuery ? findMatches(activeContent, findQuery, { caseSensitive }) : []),
    [findOpen, findQuery, activeContent, caseSensitive],
  );

  React.useEffect(() => {
    if (matches.length === 0) {
      setActiveMatchIdx(0);
    } else if (activeMatchIdx >= matches.length) {
      setActiveMatchIdx(0);
    }
  }, [matches.length, activeMatchIdx]);

  const jumpToMatch = React.useCallback(
    (idx: number) => {
      if (matches.length === 0) return;
      const wrapped = ((idx % matches.length) + matches.length) % matches.length;
      setActiveMatchIdx(wrapped);
      const m = matches[wrapped];
      const scroller = scrollRef.current;
      if (scroller) {
        const y =
          EDITOR_PADDING_TOP_PX + (m.line - 1) * EDITOR_LINE_HEIGHT_PX;
        scroller.scrollTo({
          top: Math.max(0, y - scroller.clientHeight / 3),
          behavior: "smooth",
        });
      }
      if (textareaRef.current && !isPartialFile) {
        textareaRef.current.setSelectionRange(m.start, m.end);
      }
    },
    [matches, isPartialFile],
  );

  const handleReplaceCurrent = () => {
    if (readOnly || matches.length === 0) return;
    const m = matches[activeMatchIdx] ?? matches[0];
    const next = spliceTextRange(activeContent, m.start, m.end, replaceQuery);
    updateDraft(next);
  };

  const handleReplaceAll = () => {
    if (readOnly || !findQuery || matches.length === 0) return;
    let out = "";
    let lastIdx = 0;
    for (const m of matches) {
      out += activeContent.slice(lastIdx, m.start) + replaceQuery;
      lastIdx = m.end;
    }
    out += activeContent.slice(lastIdx);
    updateDraft(out);
  };

  const submitGoto = async () => {
    if (!path) return;
    const n = parseInt(gotoValue.trim(), 10);
    if (!Number.isFinite(n) || n < 1) {
      setGotoError(t("enter_positive_line_number"));
      return;
    }
    if (totalLines > 0 && n > totalLines) {
      setGotoError(t("line_number_out_of_range", { max: totalLines }));
      return;
    }
    setGotoOpen(false);
    navigateToLine(n);
  };

  const copy = async () => {
    if (!file) return;
    try {
      await navigator.clipboard.writeText(activeContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {}
  };

  const canFormat =
    !!path &&
    isFormattablePath(path) &&
    !dirty &&
    !isPartialFile &&
    !isBinaryFile &&
    !!file;

  const runFormat = async () => {
    if (!path || !canFormat) return;
    setFormatBusy(true);
    try {
      const res = await formatFile(path);
      if (res.unchanged) {
        toast.success(t("file_already_formatted"));
        return;
      }
      if (!res.ok) {
        toast.error(res.error ?? t("format_failed"), {
          description: res.detail,
        });
        return;
      }
      if (res.newContent === undefined || res.oldContent === undefined) {
        toast.error(t("format_failed_no_content"));
        return;
      }
      setFormatResult({
        path,
        oldContent: res.oldContent,
        newContent: res.newContent,
      });
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : t("format_failed");
      toast.error(msg);
    } finally {
      setFormatBusy(false);
    }
  };

  const applyFormat = async () => {
    if (!formatResult || !path) return;
    setFormatApplyBusy(true);
    try {
      if (
        file &&
        formatResult.oldContent !== undefined &&
        activeContent !== formatResult.oldContent
      ) {
        toast.error(t("format_stale"), {
          description: t("format_stale_desc"),
        });
        setFormatResult(null);
        return;
      }
      const res = await onSave(path, formatResult.newContent, {
        expectedHash: baseHashRef.current,
        expectedMtimeMs: baseMtimeRef.current,
      });
      commitWriteResult(formatResult.newContent, res);
      setFormatResult(null);
      toast.success(t("file_formatted"));
    } catch (e) {
      const msg = e instanceof ApiRequestError ? e.message : t("apply_failed");
      toast.error(msg);
    } finally {
      setFormatApplyBusy(false);
    }
  };

  // Caret sync & LSP completion trigger helpers
  const syncCursorFromTextarea = React.useCallback(
    (ta: HTMLTextAreaElement, _textValue = ta.value) => {
      const pos = offsetToLineColFromLines(lines, ta.selectionStart ?? 0, lineOffset);
      setCursor((prev) =>
        prev.line === pos.line && prev.col === pos.col ? prev : pos,
      );
      return pos;
    },
    [lineOffset, lines],
  );

  const compAbortRef = React.useRef<AbortController | null>(null);
  const compTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const triggerCompletions = React.useCallback(
    (
      textVal: string,
      caretOffset: number,
      triggerChar?: string,
      immediate = false,
    ) => {
      if (!path || readOnly || isPartialFile) return;
      if (compTimerRef.current) clearTimeout(compTimerRef.current);
      if (compAbortRef.current) compAbortRef.current.abort();

      const before = textVal.slice(Math.max(0, caretOffset - 64), caretOffset);
      const wordMatch = before.match(/[a-zA-Z0-9_$]+$/);
      const prefixLen = wordMatch ? wordMatch[0].length : 0;
      const shouldQuery =
        immediate || triggerChar === "." || prefixLen >= 1;
      if (!shouldQuery) {
        setCompletions(null);
        return;
      }

      const pos = offsetToLineColFromLines(lines, caretOffset, lineOffset);
      const ac = new AbortController();
      compAbortRef.current = ac;

      compTimerRef.current = setTimeout(() => {
        void fetchLspCompletions(
          path,
          pos.line,
          pos.col,
          triggerChar,
          textVal,
          { signal: ac.signal },
        )
          .then((res) => {
            if (ac.signal.aborted) return;
            if (!res.items?.length) {
              setCompletions(null);
              return;
            }
            setCompletions({
              items: res.items.slice(0, 30),
              line: pos.line,
              col: pos.col,
              selectedIdx: 0,
              prefixStartOffset: caretOffset - prefixLen,
            });
          })
          .catch(() => {
            if (!ac.signal.aborted) setCompletions(null);
          });
      }, immediate ? 0 : COMPLETIONS_DEBOUNCE_MS);
    },
    [path, readOnly, isPartialFile, lineOffset, lines],
  );

  const applyCompletionItem = React.useCallback(
    (item: LspCompletionItem) => {
      const ta = textareaRef.current;
      if (!completions || !ta || readOnly) return;
      const caret = ta.selectionStart ?? completions.prefixStartOffset;
      const insertText = item.insertText || item.label;
      const nextValue = spliceTextRange(
        activeContent,
        completions.prefixStartOffset,
        caret,
        insertText,
      );
      const nextCaret = completions.prefixStartOffset + insertText.length;
      updateDraft(nextValue);
      setCompletions(null);
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.focus();
          textareaRef.current.setSelectionRange(nextCaret, nextCaret);
          syncCursorFromTextarea(textareaRef.current, nextValue);
        }
      });
    },
    [completions, readOnly, activeContent, updateDraft, syncCursorFromTextarea],
  );

  // Hover + Ctrl/Cmd+Click definition handlers
  const hoverAbortRef = React.useRef<AbortController | null>(null);
  const hoverTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  const stagePosFromMouse = React.useCallback(
    (e: React.MouseEvent<HTMLElement>): LineCol | null => {
      const ta = textareaRef.current;
      if (!ta) return null;
      const rect = ta.getBoundingClientRect();
      const x = e.clientX - rect.left - EDITOR_PADDING_LEFT_PX;
      const y = e.clientY - rect.top - EDITOR_PADDING_TOP_PX;
      if (x < 0 || y < 0) return null;
      const localLine = Math.max(
        1,
        Math.min(lines.length, Math.floor(y / EDITOR_LINE_HEIGHT_PX) + 1),
      );
      const col = Math.max(1, Math.floor(x / charWidth) + 1);
      return { line: lineOffset + localLine, col };
    },
    [lines.length, charWidth, lineOffset],
  );

  const handleTextareaMouseMove = React.useCallback(
    (e: React.MouseEvent<HTMLTextAreaElement>) => {
      if (!path || !file || isBinaryFile || isPartialFile) return;
      const pos = stagePosFromMouse(e);
      if (!pos) return;
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      if (hoverAbortRef.current) hoverAbortRef.current.abort();

      const matchingDiag = diagnostics.find(
        (d) =>
          d.line === pos.line &&
          pos.col >= Math.max(1, d.col - 1) &&
          pos.col <= Math.max(d.endCol + 1, d.col + 2),
      );

      hoverTimerRef.current = setTimeout(() => {
        const ac = new AbortController();
        hoverAbortRef.current = ac;
        void fetchLspHover(
          path,
          pos.line,
          pos.col,
          hasEdited ? activeContent : undefined,
          { signal: ac.signal },
        )
          .then((res) => {
            if (ac.signal.aborted) return;
            if (!res.hover && !matchingDiag) {
              setHoverInfo(null);
              return;
            }
            setHoverInfo({
              line: pos.line,
              col: pos.col,
              result: res.hover,
              diagnostic: matchingDiag,
            });
          })
          .catch(() => {
            if (!ac.signal.aborted && matchingDiag) {
              setHoverInfo({
                line: pos.line,
                col: pos.col,
                result: null,
                diagnostic: matchingDiag,
              });
            }
          });
      }, HOVER_DEBOUNCE_MS);
    },
    [
      path,
      file,
      isBinaryFile,
      isPartialFile,
      stagePosFromMouse,
      diagnostics,
      hasEdited,
      activeContent,
    ],
  );

  const handleTextareaMouseLeave = React.useCallback(() => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    if (hoverAbortRef.current) hoverAbortRef.current.abort();
    setHoverInfo(null);
  }, []);

  const jumpToLspLocation = React.useCallback(
    (loc: LspLocation) => {
      setDefinitionsPicker(null);
      if (loc.path === path) {
        navigateToLine(loc.line, loc.col);
        return;
      }
      if (!loc.external) {
        window.dispatchEvent(
          new CustomEvent("hermos:open-file", {
            detail: {
              path: loc.path,
              line: loc.line,
              column: loc.col,
              side,
            },
          }),
        );
      }
    },
    [path, navigateToLine, side],
  );

  const handleTextareaMouseDown = React.useCallback(
    (e: React.MouseEvent<HTMLTextAreaElement>) => {
      onFocusSide?.();
      setDefinitionsPicker(null);
      if (!(e.metaKey || e.ctrlKey) || !path || isBinaryFile || isPartialFile) {
        return;
      }
      const pos = stagePosFromMouse(e);
      if (!pos) return;
      void fetchLspDefinition(
        path,
        pos.line,
        pos.col,
        hasEdited ? activeContent : undefined,
      )
        .then((res) => {
          const locs = res.locations ?? [];
          if (locs.length === 1) {
            jumpToLspLocation(locs[0]);
          } else if (locs.length > 1) {
            setDefinitionsPicker(locs);
          }
        })
        .catch(() => {});
    },
    [
      onFocusSide,
      path,
      isBinaryFile,
      isPartialFile,
      stagePosFromMouse,
      hasEdited,
      activeContent,
      jumpToLspLocation,
    ],
  );

  const applyEditMutation = (
    mut: { value: string; selectionStart: number; selectionEnd: number },
    ta: HTMLTextAreaElement,
  ) => {
    updateDraft(mut.value);
    requestAnimationFrame(() => {
      ta.setSelectionRange(mut.selectionStart, mut.selectionEnd);
      syncCursorFromTextarea(ta, mut.value);
    });
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const ta = e.currentTarget;
    if (completions && completions.items.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setCompletions((prev) =>
          prev
            ? {
                ...prev,
                selectedIdx: (prev.selectedIdx + 1) % prev.items.length,
              }
            : null,
        );
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setCompletions((prev) =>
          prev
            ? {
                ...prev,
                selectedIdx:
                  (prev.selectedIdx - 1 + prev.items.length) % prev.items.length,
              }
            : null,
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        applyCompletionItem(completions.items[completions.selectedIdx]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setCompletions(null);
        return;
      }
    }

    if (e.ctrlKey && e.code === "Space" && !readOnly) {
      e.preventDefault();
      triggerCompletions(activeContent, ta.selectionStart ?? 0, undefined, true);
      return;
    }

    if (readOnly) return;

    const selStart = ta.selectionStart ?? 0;
    const selEnd = ta.selectionEnd ?? selStart;

    if (e.key === "Tab") {
      e.preventDefault();
      applyEditMutation(
        applyTabIndent(activeContent, selStart, selEnd, e.shiftKey),
        ta,
      );
      return;
    }

    if (e.key === "Backspace") {
      const mut = applyPairBackspace(activeContent, selStart, selEnd);
      if (mut) {
        e.preventDefault();
        applyEditMutation(mut, ta);
      }
      return;
    }

    if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      applyEditMutation(
        applyEnterAutoIndent(activeContent, selStart, selEnd),
        ta,
      );
      return;
    }

    if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1) {
      const mut = applyAutoClosePair(activeContent, selStart, selEnd, e.key);
      if (mut) {
        e.preventDefault();
        applyEditMutation(mut, ta);
      }
    }
  };

  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (readOnly) return;
    const nextValue = e.target.value;
    const caret = e.target.selectionStart ?? 0;
    updateDraft(nextValue);
    syncCursorFromTextarea(e.target, nextValue);
    const typedChar = caret > 0 ? nextValue[caret - 1] : undefined;
    triggerCompletions(
      nextValue,
      caret,
      typedChar === "." ? "." : undefined,
      false,
    );
  };

  const maxColsRaw = React.useMemo(() => {
    let m = 80;
    for (const l of lines) {
      if (l.length > m) m = l.length;
    }
    return m;
  }, [lines]);
  // Stage width derives from maxCols — debounce so per-keystroke rescans
  // don't resize the stage mid-typing (brief staleness is invisible).
  const [maxCols, setMaxCols] = React.useState(80);
  React.useEffect(() => {
    const t = setTimeout(() => setMaxCols(maxColsRaw), 250);
    return () => clearTimeout(t);
  }, [maxColsRaw]);

  const lang = path ? langFromPath(path) : "text";
  const prismLang = React.useMemo(() => normalizePrismLanguage(lang), [lang]);

  const pageTokenCache = React.useMemo(
    () => new Map<number, PrismLine[]>(),
    [lines, prismLang, isDark],
  );

  const getPageTokens = React.useCallback(
    (pageIndex: number): PrismLine[] => {
      const cached = pageTokenCache.get(pageIndex);
      if (cached) {
        pageTokenCache.delete(pageIndex);
        pageTokenCache.set(pageIndex, cached);
        return cached;
      }
      const start = pageIndex * HIGHLIGHT_PAGE_LINES;
      const pageLines = lines.slice(start, start + HIGHLIGHT_PAGE_LINES);
      let hasLongLine = false;
      for (let i = 0; i < pageLines.length; i++) {
        if (pageLines[i].length > MAX_HIGHLIGHT_LINE_CHARS) {
          hasLongLine = true;
          break;
        }
      }
      const tokens = hasLongLine
        ? pageLines.map((line) => {
            if (!line) return [];
            if (line.length > MAX_HIGHLIGHT_LINE_CHARS) return [{ text: line }];
            return tokenizePrismLines(line, prismLang, isDark)[0] ?? [];
          })
        : tokenizePrismLines(pageLines.join("\n"), prismLang, isDark);
      pageTokenCache.set(pageIndex, tokens);
      if (pageTokenCache.size > HIGHLIGHT_PAGE_CACHE_LIMIT) {
        const oldest = pageTokenCache.keys().next().value;
        if (oldest !== undefined) pageTokenCache.delete(oldest);
      }
      return tokens;
    },
    [pageTokenCache, lines, prismLang, isDark],
  );

  const firstHighlightPage = Math.floor(firstRenderedIdx / HIGHLIGHT_PAGE_LINES);
  const lastHighlightPage = Math.floor(lastRenderedIdx / HIGHLIGHT_PAGE_LINES);
  const renderedHighlightPages = React.useMemo(() => {
    const pages = new Map<number, PrismLine[]>();
    for (let page = firstHighlightPage; page <= lastHighlightPage; page++) {
      pages.set(page, getPageTokens(page));
    }
    return pages;
  }, [firstHighlightPage, lastHighlightPage, getPageTokens]);

  React.useEffect(() => {
    const adjacentPages = [firstHighlightPage - 1, lastHighlightPage + 1];
    let idleHandle: number | null = null;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const prefetch = () => {
      for (const page of adjacentPages) {
        if (
          page >= 0 &&
          page * HIGHLIGHT_PAGE_LINES < lines.length
        ) {
          getPageTokens(page);
        }
      }
    };
    if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
      idleHandle = window.requestIdleCallback(prefetch, { timeout: 300 });
    } else {
      timeoutHandle = setTimeout(prefetch, 0);
    }
    return () => {
      if (
        idleHandle !== null &&
        typeof window !== "undefined" &&
        typeof window.cancelIdleCallback === "function"
      ) {
        window.cancelIdleCallback(idleHandle);
      }
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    };
  }, [firstHighlightPage, lastHighlightPage, getPageTokens, lines.length]);

  const visibleMatches = React.useMemo(() => {
    if (matches.length === 0) return [];
    let lo = 0;
    let hi = matches.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (matches[mid].line - 1 < firstRenderedIdx) lo = mid + 1;
      else hi = mid;
    }
    const out: Array<{ match: (typeof matches)[number]; idx: number }> = [];
    for (let i = lo; i < matches.length; i++) {
      const m = matches[i];
      if (m.line - 1 > lastRenderedIdx) break;
      out.push({ match: m, idx: i });
    }
    return out;
  }, [matches, firstRenderedIdx, lastRenderedIdx]);

  const { diagByLine, errorCount, warningCount } = React.useMemo(() => {
    const map = new Map<number, LspDiagnostic[]>();
    let errors = 0;
    let warnings = 0;
    for (const d of diagnostics) {
      if (d.severity === "error") errors++;
      else if (d.severity === "warning") warnings++;
      const list = map.get(d.line);
      if (list) list.push(d);
      else map.set(d.line, [d]);
    }
    return { diagByLine: map, errorCount: errors, warningCount: warnings };
  }, [diagnostics]);

  if (!path) {
    return (
      <div
        className="flex h-full items-center justify-center p-6"
        onMouseDown={onFocusSide}
        onFocus={onFocusSide}
      >
        <div className="text-center">
          <FileText className="mx-auto size-8 text-muted-foreground/40" />
          <p className="mt-2 text-xs text-muted-foreground">
            {t("select_file_to_view_or_edit")}
          </p>
        </div>
      </div>
    );
  }

  const showSplitToggle = side === "left" && !!file && !dirty;
  const showCloseSplit = side === "right";
  const showMinimap = !!file && !loading && !error && !isBinaryFile && lines.length >= 30;

  const gutterDigits = Math.max(2, String(lineOffset + lines.length).length);
  const gutterWidthPx = Math.max(40, gutterDigits * 8 + 20);
  const totalHeightPx =
    EDITOR_PADDING_TOP_PX +
    lines.length * EDITOR_LINE_HEIGHT_PX +
    EDITOR_PADDING_BOTTOM_PX;
  const minStageWidthPx = Math.max(
    320,
    Math.ceil(maxCols * charWidth + EDITOR_PADDING_LEFT_PX + 48),
  );

  return (
    <div
      className={cn(
        "flex h-full flex-col",
        side === "left" && !isActive && splitEditorOpen && "opacity-95",
        side === "right" && !isActive && "opacity-95",
      )}
      onMouseDown={onFocusSide}
      onFocus={onFocusSide}
    >
      {/* Header Toolbar */}
      <div className="@container/toolbar flex h-9 w-full shrink-0 items-center gap-2 border-b px-3 overflow-x-auto no-scrollbar">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          {path && <BreadcrumbBar path={path} inline className="min-w-0 shrink" />}
          {dirty && (
            <span
              className="size-1.5 shrink-0 rounded-full bg-brand"
              aria-label={t("unsaved_changes")}
            />
          )}
          {autosaveState === "saving" && (
            <span className="hidden @[580px]/toolbar:inline shrink-0 text-[10px] text-muted-foreground">
              {tOr("editor_autosaving", "Autosaving…", langKey)}
            </span>
          )}
          {autosaveState === "saved" && !dirty && (
            <span className="hidden @[580px]/toolbar:inline shrink-0 text-[10px] text-emerald-500">
              {tOr("editor_autosaved", "Autosaved", langKey)}
            </span>
          )}
          {file && (
            <span className="hidden @[520px]/toolbar:inline shrink-0 text-[10px] text-muted-foreground font-mono">
              {formatBytes(file.size)}
            </span>
          )}
          {totalLines > 0 && (
            <span className="hidden @[520px]/toolbar:inline shrink-0 font-mono text-[10px] text-muted-foreground">
              L{visibleStart}-L{visibleEnd}
            </span>
          )}
          {(errorCount > 0 || warningCount > 0) && (
            <button
              type="button"
              onClick={() => setRightPanelTab("problems")}
              className="shrink-0 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-mono hover:bg-muted"
              title={t("problems")}
            >
              {errorCount > 0 && (
                <span className="text-destructive">{errorCount}E</span>
              )}
              {warningCount > 0 && (
                <span className="text-amber-500">{warningCount}W</span>
              )}
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <HeaderIconButton
            label={t("inline_ai_lens_shortcut")}
            onClick={openInlineAiLens}
            disabled={!file || loading || isBinaryFile || isPartialFile}
          >
            <Sparkles className={cn("size-3", lensOpen ? "text-brand" : "")} />
          </HeaderIconButton>
          <HeaderIconButton
            label={tOr("editor_find_shortcut", "Find / Replace (⌘F)", langKey)}
            onClick={() => {
              setFindOpen((v) => !v);
              requestAnimationFrame(() => findInputRef.current?.focus());
            }}
            disabled={!file || loading}
          >
            <Search className={cn("size-3", findOpen ? "text-brand" : "")} />
          </HeaderIconButton>
          <HeaderIconButton
            label={t("go_to_line_shortcut")}
            onClick={openGoto}
            disabled={!file || loading}
          >
            <Hash className="size-3" />
          </HeaderIconButton>
          <HeaderIconButton
            label={t("format_file")}
            onClick={() => void runFormat()}
            disabled={!canFormat || formatBusy}
          >
            {formatBusy ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <Wand2 className="size-3" />
            )}
          </HeaderIconButton>
          <HeaderIconButton
            label={
              fileWatchEnabled
                ? t("file_watch_on_desc")
                : t("file_watch_off_desc")
            }
            onClick={toggleFileWatchEnabled}
            disabled={!file}
          >
            {fileWatchEnabled ? (
              <Eye className="size-3 text-brand" />
            ) : (
              <EyeOff className="size-3 text-muted-foreground" />
            )}
          </HeaderIconButton>
          {showSplitToggle && (
            <HeaderIconButton
              label={
                splitEditorOpen
                  ? t("close_split_editor_shortcut")
                  : t("split_editor_shortcut")
              }
              onClick={toggleSplitEditor}
            >
              <Columns2
                className={cn(
                  "size-3",
                  splitEditorOpen ? "text-brand" : "text-muted-foreground",
                )}
              />
            </HeaderIconButton>
          )}
          {showCloseSplit && (
            <HeaderIconButton
              label={t("close_split_shortcut")}
              onClick={() => onCloseSplit?.()}
            >
              <X className="size-3" />
            </HeaderIconButton>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="h-6 gap-1 px-2 text-[11px]"
            onClick={copy}
            disabled={!file}
            aria-label={t("copy_file_contents")}
          >
            {copied ? (
              <>
                <Check className="size-3 text-brand" /> {t("copied")}
              </>
            ) : (
              <>
                <Copy className="size-3" /> {t("copy")}
              </>
            )}
          </Button>
          {dirty ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 gap-1 px-2 text-[11px]"
                onClick={cancelEdit}
                disabled={saving}
              >
                <X className="size-3" /> {t("cancel")}
              </Button>
              <Button
                size="sm"
                variant="default"
                className="h-6 gap-1 px-2 text-[11px] bg-brand text-brand-foreground hover:bg-brand/90"
                onClick={() => void save()}
                disabled={saving || isPartialFile}
              >
                {saving ? (
                  <>
                    <Loader2 className="size-3 animate-spin" /> {t("saving")}
                  </>
                ) : (
                  <>
                    <Save className="size-3" /> {t("save")}
                  </>
                )}
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              className="h-6 gap-1 px-2 text-[11px]"
              onClick={() => {
                if (isPartialFile) {
                  onLoadFull();
                  return;
                }
                textareaRef.current?.focus();
              }}
              disabled={!file || loading || isBinaryFile}
              title={
                isBinaryFile
                  ? t("binary_not_editable")
                  : isPartialFile
                    ? tOr(
                        "load_full_to_edit",
                        "Load full file before editing",
                        langKey,
                      )
                    : undefined
              }
            >
              <Pencil className="size-3" /> {t("edit")}
            </Button>
          )}
        </div>
      </div>

      {/* Truncation / Partial File Guard Banner */}
      {file && !loading && !error && (isPartialFile || isRangeView) && (
        <div
          role="status"
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-[11px]",
            isPartialFile
              ? "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/20"
              : "bg-muted/40 text-muted-foreground",
          )}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span className="truncate">
              {isPartialFile
                ? tOr(
                    "editor_partial_file_banner",
                    `Partial view (lines ${visibleStart}–${visibleEnd} of ${totalLines}). Editing is locked until the full file is loaded.`,
                    langKey,
                  )
                : tOr(
                    "editor_range_view_banner",
                    `Viewing lines ${visibleStart}–${visibleEnd} of ${totalLines}.`,
                    langKey,
                  )}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {isPartialFile && visibleStart > 1 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                onClick={() => {
                  const prevStart = Math.max(1, visibleStart - SLICE_PAGE_SIZE);
                  onLoadRange(prevStart, Math.max(prevStart, visibleStart - 1));
                }}
              >
                {tOr("editor_prev_slice", "Prev", langKey)}
              </Button>
            )}
            {isPartialFile && totalLines > visibleEnd && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                onClick={() => {
                  const nextStart = visibleEnd + 1;
                  onLoadRange(
                    nextStart,
                    Math.min(totalLines, nextStart + SLICE_PAGE_SIZE - 1),
                  );
                }}
              >
                {tOr("editor_next_slice", "Next", langKey)}
              </Button>
            )}
            {isPartialFile ? (
              <Button
                type="button"
                size="sm"
                variant="default"
                className="h-6 px-2 text-[11px] bg-amber-600 text-white hover:bg-amber-700"
                onClick={onLoadFull}
              >
                {tOr("editor_load_full_file", "Load full file", langKey)}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                onClick={onLoadDefault}
              >
                {tOr("editor_show_full_file", "Show full file", langKey)}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Optimistic Concurrency / External Conflict Banner */}
      {conflictState && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-[11px] text-destructive"
        >
          <div className="flex items-center gap-1.5">
            <AlertCircle className="size-3.5 shrink-0" />
            <span>
              {conflictState === "save-409"
                ? tOr(
                    "editor_conflict_save",
                    "Save conflict: file changed on disk since you started editing.",
                    langKey,
                  )
                : tOr(
                    "editor_conflict_external",
                    "File changed externally on disk while you have unsaved edits.",
                    langKey,
                  )}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={() => {
                cancelEdit();
                onExternalChange?.();
                onRetry?.();
              }}
            >
              {tOr("editor_reload_disk", "Reload from disk", langKey)}
            </Button>
            {conflictState === "save-409" ? (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                className="h-6 px-2 text-[11px]"
                onClick={() => void save(true)}
                disabled={saving}
              >
                {tOr("editor_overwrite_disk", "Overwrite", langKey)}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[11px]"
                onClick={() => setConflictState(null)}
              >
                {tOr("editor_keep_mine", "Keep my edits", langKey)}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Inline Find & Replace Bar */}
      {findOpen && file && !loading && !error && (
        <div className="flex flex-col gap-1.5 border-b bg-muted/30 px-3 py-1.5">
          <div className="flex items-center gap-1.5">
            {!readOnly && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-6 shrink-0"
                aria-label={tOr("editor_toggle_replace", "Toggle replace", langKey)}
                onClick={() => setReplaceOpen((v) => !v)}
              >
                {replaceOpen ? (
                  <ChevronDown className="size-3" />
                ) : (
                  <ChevronRight className="size-3" />
                )}
              </Button>
            )}
            <Input
              ref={findInputRef}
              value={findQuery}
              onChange={(e) => {
                setFindQuery(e.target.value);
                setActiveMatchIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setFindOpen(false);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  jumpToMatch(e.shiftKey ? activeMatchIdx - 1 : activeMatchIdx + 1);
                }
              }}
              placeholder={tOr("editor_find_placeholder", "Find in file…", langKey)}
              className="h-6 max-w-[220px] font-mono text-xs"
            />
            <Button
              type="button"
              size="sm"
              variant={caseSensitive ? "secondary" : "ghost"}
              className="h-6 px-1.5 font-mono text-[10px]"
              onClick={() => setCaseSensitive((v) => !v)}
              title={tOr("editor_match_case", "Match case", langKey)}
            >
              Aa
            </Button>
            <span className="font-mono text-[10px] text-muted-foreground min-w-[54px]">
              {findQuery
                ? matches.length > 0
                  ? `${activeMatchIdx + 1}/${matches.length}`
                  : tOr("editor_no_matches", "0 results", langKey)
                : ""}
            </span>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-6"
              disabled={matches.length === 0}
              aria-label={tOr("editor_prev_match", "Previous match", langKey)}
              onClick={() => jumpToMatch(activeMatchIdx - 1)}
            >
              <ChevronUp className="size-3" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-6"
              disabled={matches.length === 0}
              aria-label={tOr("editor_next_match", "Next match", langKey)}
              onClick={() => jumpToMatch(activeMatchIdx + 1)}
            >
              <ChevronDown className="size-3" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-6 ms-auto"
              aria-label={t("close")}
              onClick={() => setFindOpen(false)}
            >
              <X className="size-3" />
            </Button>
          </div>
          {replaceOpen && !readOnly && (
            <div className="flex items-center gap-1.5 ps-7">
              <Input
                value={replaceQuery}
                onChange={(e) => setReplaceQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setFindOpen(false);
                  }
                }}
                placeholder={tOr("editor_replace_placeholder", "Replace with…", langKey)}
                className="h-6 max-w-[220px] font-mono text-xs"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 gap-1 px-2 text-[11px]"
                disabled={matches.length === 0}
                onClick={handleReplaceCurrent}
              >
                <Replace className="size-3" />
                {tOr("editor_replace", "Replace", langKey)}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                disabled={matches.length === 0}
                onClick={handleReplaceAll}
              >
                {tOr("editor_replace_all", "All", langKey)}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Inline AI Lens */}
      {path && lensOpen && lensSlice && (
        <div className="px-3">
          <InlineAiLens
            path={path}
            selectedCode={lensSlice.selectedCode}
            fullContent={activeContent}
            startLine={lensSlice.startLine}
            endLine={lensSlice.endLine}
            onAccept={(newCode) => {
              const updated = spliceTextRange(
                activeContent,
                lensSlice.replaceStart,
                lensSlice.replaceEnd,
                newCode,
              );
              updateDraft(updated);
              setLensSlice(null);
            }}
            onClose={() => setLensOpen(false)}
          />
        </div>
      )}

      {/* Main Editor Body */}
      <div
        ref={editorBodyRef}
        className="relative min-h-0 flex-1 flex flex-col"
        data-editor-body="true"
      >
        {loading ? (
          <div className="space-y-2 p-4">
            <div className="h-3 w-1/3 rounded bg-muted/60 animate-pulse" />
            <div className="h-3 w-2/3 rounded bg-muted/60 animate-pulse" />
            <div className="h-3 w-1/2 rounded bg-muted/60 animate-pulse" />
            <div className="h-3 w-3/4 rounded bg-muted/60 animate-pulse" />
            <div className="h-3 w-2/5 rounded bg-muted/60 animate-pulse" />
          </div>
        ) : error ? (
          <div className="flex h-full items-center justify-center p-6">
            <div className="text-center">
              <AlertTriangle className="mx-auto size-7 text-amber-500" />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("could_not_load_file")}
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground/70 font-mono break-all">
                {error.message}
              </p>
              {onRetry && (
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-3 h-7 gap-1 text-xs"
                  onClick={onRetry}
                >
                  <RotateCw className="size-3" /> {t("retry")}
                </Button>
              )}
            </div>
          </div>
        ) : file && path && (file.isImage || isMediaFilePath(path)) ? (
          <div className="min-h-0 flex-1 overflow-hidden">
            <MediaPanel
              src={withInstanceTokenUrl(`/api/workspace/file?raw=true&path=${encodeURIComponent(path)}`)}
              title={path.split(/[\\/]/).pop() || path}
              filePath={path}
              mimeType={file.mimeType}
              sizeBytes={file.size}
            />
          </div>
        ) : file ? (
          <>
            <div className="relative min-h-0 flex-1 flex bg-card">
              <div
                ref={scrollRef}
                data-code-scroller="true"
                className="relative flex-1 overflow-auto font-mono text-[12px] leading-[20px]"
              >
                {/* Hidden width probe for charWidth alignment */}
                <span
                  ref={measureRef}
                  aria-hidden
                  className="pointer-events-none invisible absolute whitespace-pre font-mono text-[12px] leading-[20px]"
                >
                  MMMMMMMMMM
                </span>

                <div
                  className="relative flex min-w-full"
                  style={{ height: `${totalHeightPx}px` }}
                >
                  {/* Sticky Virtualized Line-Number Gutter */}
                  <div
                    aria-hidden
                    className="sticky left-0 z-20 shrink-0 select-none border-e border-border/40 bg-card/95 text-end font-mono text-[12px] leading-[20px] text-muted-foreground/60"
                    style={{
                      width: `${gutterWidthPx}px`,
                      height: `${totalHeightPx}px`,
                    }}
                  >
                    {virtualItems.map((vRow) => {
                      const docLineNo = lineOffset + vRow.index + 1;
                      const isHighlighted = highlightedLine === docLineNo;
                      const isActiveCursor = cursor.line === docLineNo;
                      const lineDiags = diagByLine.get(docLineNo);
                      const hasErr = lineDiags?.some(
                        (d) => d.severity === "error",
                      );
                      const hasWarn = lineDiags?.some(
                        (d) => d.severity === "warning",
                      );
                      return (
                        <div
                          key={vRow.key}
                          data-line={String(docLineNo)}
                          onClick={() => scrollToLine(docLineNo, 1)}
                          className={cn(
                            "absolute inset-x-0 flex items-center justify-end gap-1 px-2 cursor-pointer",
                            isHighlighted && "bg-brand/20 text-brand",
                            !isHighlighted &&
                              isActiveCursor &&
                              "text-foreground font-medium",
                          )}
                          style={{
                            top: `${EDITOR_PADDING_TOP_PX + vRow.index * EDITOR_LINE_HEIGHT_PX}px`,
                            height: `${EDITOR_LINE_HEIGHT_PX}px`,
                          }}
                        >
                          {(hasErr || hasWarn) && (
                            <span
                              className={cn(
                                "size-1.5 rounded-full shrink-0",
                                hasErr ? "bg-destructive" : "bg-amber-500",
                              )}
                              title={lineDiags?.[0]?.message}
                            />
                          )}
                          <span>{docLineNo}</span>
                        </div>
                      );
                    })}
                  </div>

                  {/* Synced Code Stage */}
                  <div
                    className="relative flex-1"
                    style={{
                      height: `${totalHeightPx}px`,
                      minWidth: `${minStageWidthPx}px`,
                    }}
                  >
                    {/* Active line + Go-to-line highlight bands */}
                    <div
                      aria-hidden
                      className="pointer-events-none absolute inset-0"
                    >
                      {virtualItems.map((vRow) => {
                        const docLineNo = lineOffset + vRow.index + 1;
                        const isHighlighted = highlightedLine === docLineNo;
                        const isCaretLine = cursor.line === docLineNo;
                        if (!isHighlighted && !isCaretLine) return null;
                        return (
                          <div
                            key={vRow.key}
                            className={cn(
                              "absolute inset-x-0",
                              isHighlighted ? "bg-brand/15" : "bg-muted/25",
                            )}
                            style={{
                              top: `${EDITOR_PADDING_TOP_PX + vRow.index * EDITOR_LINE_HEIGHT_PX}px`,
                              height: `${EDITOR_LINE_HEIGHT_PX}px`,
                            }}
                          />
                        );
                      })}

                      {/* Search match highlights (visible rows only) */}
                      {visibleMatches.map(({ match: m, idx }) => {
                        const isCurrent = idx === activeMatchIdx;
                        return (
                          <div
                            key={`${m.start}-${idx}`}
                            className={cn(
                              "absolute rounded-[2px]",
                              isCurrent
                                ? "bg-amber-500/45 ring-1 ring-amber-400"
                                : "bg-amber-400/20",
                            )}
                            style={{
                              top: `${EDITOR_PADDING_TOP_PX + (m.line - 1) * EDITOR_LINE_HEIGHT_PX + 2}px`,
                              left: `${EDITOR_PADDING_LEFT_PX + (m.col - 1) * charWidth}px`,
                              width: `${Math.max(charWidth, m.length * charWidth)}px`,
                              height: `${EDITOR_LINE_HEIGHT_PX - 4}px`,
                            }}
                          />
                        );
                      })}

                      {/* Inline LSP Diagnostic Squiggles (visible rows only) */}
                      {diagByLine.size > 0 &&
                        virtualItems.flatMap((vRow) => {
                          const docLineNo = lineOffset + vRow.index + 1;
                          const lineDiags = diagByLine.get(docLineNo);
                          if (!lineDiags) return [];
                          return lineDiags.map((d, idx) => {
                            const startCol = Math.max(1, d.col);
                            const spanCols =
                              d.endLine === d.line
                                ? Math.max(1, d.endCol - startCol)
                                : 8;
                            return (
                              <div
                                key={`${d.line}:${d.col}:${idx}`}
                                className={cn(
                                  "absolute border-b-2 border-dotted",
                                  d.severity === "error"
                                    ? "border-destructive bg-destructive/10"
                                    : d.severity === "warning"
                                      ? "border-amber-500 bg-amber-500/10"
                                      : "border-sky-500",
                                )}
                                style={{
                                  top: `${EDITOR_PADDING_TOP_PX + vRow.index * EDITOR_LINE_HEIGHT_PX}px`,
                                  left: `${EDITOR_PADDING_LEFT_PX + (startCol - 1) * charWidth}px`,
                                  width: `${Math.max(charWidth, spanCols * charWidth)}px`,
                                  height: `${EDITOR_LINE_HEIGHT_PX - 2}px`,
                                }}
                              />
                            );
                          });
                        })}
                    </div>

                    {/* Virtualized syntax-highlighted rows: tokens stay stable while scrolling */}
                    {virtualItems.map((vRow) => {
                      const pageIndex = Math.floor(vRow.index / HIGHLIGHT_PAGE_LINES);
                      const lineTokens =
                        renderedHighlightPages.get(pageIndex)?.[
                          vRow.index % HIGHLIGHT_PAGE_LINES
                        ] ?? [];
                      return (
                        <HighlightedCodeLine
                          key={vRow.key}
                          tokens={lineTokens}
                          topPx={EDITOR_PADDING_TOP_PX + vRow.index * EDITOR_LINE_HEIGHT_PX}
                          paddingLeftPx={EDITOR_PADDING_LEFT_PX}
                        />
                      );
                    })}

                    {/* Synced Transparent Input Surface */}
                    <textarea
                      ref={textareaRef}
                      value={activeContent}
                      readOnly={readOnly}
                      onChange={handleTextareaChange}
                      onKeyDown={handleTextareaKeyDown}
                      onSelect={(e) => syncCursorFromTextarea(e.currentTarget)}
                      onClick={(e) => {
                        setCompletions(null);
                        syncCursorFromTextarea(e.currentTarget);
                      }}
                      onKeyUp={(e) => syncCursorFromTextarea(e.currentTarget)}
                      onMouseDown={handleTextareaMouseDown}
                      onMouseMove={handleTextareaMouseMove}
                      onMouseLeave={handleTextareaMouseLeave}
                      wrap="off"
                      spellCheck={false}
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      aria-label={t("edit_file_contents")}
                      className="absolute inset-0 z-10 h-full w-full resize-none overflow-hidden bg-transparent text-transparent caret-foreground whitespace-pre selection:bg-brand/25 focus:outline-none"
                      style={{
                        paddingTop: `${EDITOR_PADDING_TOP_PX}px`,
                        paddingBottom: `${EDITOR_PADDING_BOTTOM_PX}px`,
                        paddingLeft: `${EDITOR_PADDING_LEFT_PX}px`,
                        paddingRight: "16px",
                        fontSize: "12px",
                        lineHeight: `${EDITOR_LINE_HEIGHT_PX}px`,
                        fontFamily: "var(--font-mono)",
                        tabSize: 2,
                      }}
                    />

                    {/* LSP Hover Tooltip */}
                    {hoverInfo && (
                      <div
                        role="tooltip"
                        className="pointer-events-none absolute z-30 max-w-md rounded-md border bg-popover px-2.5 py-1.5 text-[11px] shadow-lg"
                        style={{
                          top: `${
                            EDITOR_PADDING_TOP_PX +
                            (hoverInfo.line - lineOffset) *
                              EDITOR_LINE_HEIGHT_PX +
                            4
                          }px`,
                          left: `${Math.max(
                            EDITOR_PADDING_LEFT_PX,
                            EDITOR_PADDING_LEFT_PX +
                              (hoverInfo.col - 1) * charWidth,
                          )}px`,
                        }}
                      >
                        {hoverInfo.diagnostic && (
                          <div
                            className={cn(
                              "mb-1 font-medium",
                              hoverInfo.diagnostic.severity === "error"
                                ? "text-destructive"
                                : "text-amber-500",
                            )}
                          >
                            {hoverInfo.diagnostic.message}
                          </div>
                        )}
                        {hoverInfo.result?.contents && (
                          <pre className="whitespace-pre-wrap font-mono text-[11px] text-foreground/90">
                            {hoverInfo.result.contents}
                          </pre>
                        )}
                      </div>
                    )}

                    {/* LSP Autocomplete Popup */}
                    {completions && completions.items.length > 0 && (
                      <div
                        role="listbox"
                        aria-label={tOr(
                          "editor_completions",
                          "Completions",
                          langKey,
                        )}
                        className="absolute z-40 max-h-48 w-64 overflow-y-auto rounded-md border bg-popover p-1 shadow-xl"
                        style={{
                          top: `${
                            EDITOR_PADDING_TOP_PX +
                            (completions.line - lineOffset) *
                              EDITOR_LINE_HEIGHT_PX +
                            2
                          }px`,
                          left: `${Math.max(
                            EDITOR_PADDING_LEFT_PX,
                            EDITOR_PADDING_LEFT_PX +
                              (completions.col - 1) * charWidth,
                          )}px`,
                        }}
                      >
                        {completions.items.map((item, idx) => (
                          <button
                            key={`${item.label}-${idx}`}
                            type="button"
                            role="option"
                            aria-selected={idx === completions.selectedIdx}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              applyCompletionItem(item);
                            }}
                            className={cn(
                              "flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left font-mono text-[11px]",
                              idx === completions.selectedIdx
                                ? "bg-accent text-accent-foreground"
                                : "hover:bg-accent/50",
                            )}
                          >
                            <span className="truncate">{item.label}</span>
                            <span className="shrink-0 text-[10px] text-muted-foreground">
                              {item.kind}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}

                    {/* Multiple Go-To-Definition Picker */}
                    {definitionsPicker && definitionsPicker.length > 1 && (
                      <div className="absolute z-40 max-h-48 w-72 overflow-y-auto rounded-md border bg-popover p-1.5 shadow-xl top-3 left-3">
                        <div className="flex items-center justify-between px-1.5 pb-1 text-[10px] font-medium text-muted-foreground">
                          <span>
                            {tOr(
                              "editor_definitions",
                              "Definitions",
                              langKey,
                            )}
                          </span>
                          <button
                            type="button"
                            onClick={() => setDefinitionsPicker(null)}
                            className="hover:text-foreground"
                          >
                            <X className="size-3" />
                          </button>
                        </div>
                        {definitionsPicker.map((loc, idx) => (
                          <button
                            key={`${loc.path}:${loc.line}:${idx}`}
                            type="button"
                            onClick={() => jumpToLspLocation(loc)}
                            className="flex w-full items-center justify-between rounded px-2 py-1 text-left font-mono text-[11px] hover:bg-accent"
                          >
                            <span className="truncate">{loc.path}</span>
                            <span className="ms-2 shrink-0 text-muted-foreground">
                              :{loc.line}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {showMinimap && (
                <Minimap
                  content={activeContent}
                  lines={lines}
                  lineOffset={lineOffset}
                  onScrollTo={(line) => navigateToLine(line, undefined, { instant: true })}
                  activeLine={highlightedLine ?? cursor.line}
                  viewportRef={minimapViewportRef}
                  className="static"
                />
              )}
            </div>

            {/* Footer Status Strip */}
            <div className="flex items-center justify-between border-t bg-muted/30 px-3 py-1">
              <div className="flex items-center gap-2">
                <Badge
                  variant="outline"
                  className="text-[10px] font-mono uppercase"
                >
                  {lang}
                </Badge>
                <span className="text-[10px] font-mono text-muted-foreground">
                  Ln {cursor.line}, Col {cursor.col}
                </span>
              </div>
              <span className="text-[10px] text-muted-foreground font-mono">
                {lineOffset > 0
                  ? t("lines_range", {
                      start: lineOffset + 1,
                      end: lineOffset + lines.length,
                    })
                  : t("lines_count", { count: lines.length })}
              </span>
            </div>
          </>
        ) : null}
      </div>

      {/* Format Preview Dialog */}
      <Dialog
        open={formatResult !== null}
        onOpenChange={(o) => {
          if (!o && !formatApplyBusy) setFormatResult(null);
        }}
      >
        <DialogContent className="sm:max-w-3xl p-0 gap-0 overflow-hidden">
          <DialogHeader className="px-4 py-3 border-b">
            <DialogTitle className="text-sm font-semibold flex items-center gap-2">
              <Wand2 className="size-4 text-brand" />
              {t("format_preview")}
            </DialogTitle>
            <DialogDescription className="text-xs">
              {t("format_preview_desc")}
            </DialogDescription>
          </DialogHeader>
          <div className="p-3 max-h-[60vh] overflow-y-auto">
            {formatResult && (
              <DiffViewer
                path={formatResult.path}
                oldContent={formatResult.oldContent}
                newContent={formatResult.newContent}
                hideApply
                className="border-0 rounded-none"
              />
            )}
          </div>
          <DialogFooter className="px-4 py-3 border-t bg-muted/30">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setFormatResult(null)}
              disabled={formatApplyBusy}
            >
              {t("cancel")}
            </Button>
            <Button
              size="sm"
              onClick={() => void applyFormat()}
              disabled={formatApplyBusy}
              className="gap-1 bg-brand text-brand-foreground hover:bg-brand/90"
            >
              {formatApplyBusy ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" /> {t("applying")}
                </>
              ) : (
                <>
                  <Check className="size-3.5" /> {t("apply")}
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Go To Line Dialog */}
      <Dialog open={gotoOpen} onOpenChange={(o) => !o && setGotoOpen(false)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold flex items-center gap-2">
              <Hash className="size-4 text-brand" />
              {t("go_to_line")}
            </DialogTitle>
            <DialogDescription className="text-xs">
              {t("enter_line_number", {
                max: totalLines > 0 ? totalLines : "…",
              })}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor="goto-line-input">{t("line_number")}</Label>
            <Input
              id="goto-line-input"
              type="number"
              min={1}
              max={totalLines > 0 ? totalLines : undefined}
              placeholder={t("line_number")}
              value={gotoValue}
              onChange={(e) => {
                setGotoValue(e.target.value);
                setGotoError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void submitGoto();
                }
              }}
              autoFocus
              spellCheck={false}
              autoComplete="off"
            />
            {gotoError && (
              <p className="text-[11px] text-destructive">{gotoError}</p>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setGotoOpen(false)}
            >
              {t("cancel")}
            </Button>
            <Button
              size="sm"
              onClick={() => void submitGoto()}
              disabled={!gotoValue.trim()}
              className="gap-1 bg-brand text-brand-foreground hover:bg-brand/90"
            >
              {t("go")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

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
          className="size-6 p-0"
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
