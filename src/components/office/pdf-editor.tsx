"use client";

import * as React from "react";
import { Check, Loader2, RotateCcw, Save, RefreshCw, Type, Undo2, X } from "lucide-react";
import { PDFViewer, type ThemeConfig, type Viewer } from "@embedpdf/viewer-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { getInstanceToken, INSTANCE_TOKEN_HEADER } from "@/lib/instance-token";
import { useIsDarkMode } from "@/components/office/use-is-dark-mode";

interface PdfNativeEditorProps {
  docPath: string;
  workspaceId?: string | null;
  updatedAt?: number;
  refreshNonce?: number;
  onSaved: (nextUpdatedAt?: number) => void;
}

interface InlineEditAnchor {
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  originalText: string;
}

const PDF_VIEWER_STYLE: React.CSSProperties = { width: "100%", height: "100%" };
const MAX_ROLLBACK_SNAPSHOTS = 20;

const EMBEDPDF_ENGINE = {
  assetsUrl: "/embedpdf/",
  worker: "/embedpdf/embedpdf-worker.js",
  encoderWorker: "/embedpdf/encoder-worker.js",
} as const;

const EMBEDPDF_FEATURES = {
  annotations: true,
  "annotations.text": true,
  shapes: true,
  comments: true,
  stamps: true,
  signatures: true,
  "signatures.statusBar": true,
  forms: true,
  "forms.filling": true,
  "forms.building": true,
  redaction: true,
  pages: true,
  search: true,
  text: true,
  thumbnails: true,
  outline: true,
  "outline.editing": true,
  attachments: true,
  snapshots: true,
  documents: false,
} as const;

const PDF_THEME_LIGHT: ThemeConfig = {
  preference: "light",
  light: {
    accent: "#34B3BC",
    background: "#FFFFFF",
    surface: "#F9F9F9",
    "surface-raised": "#FFFFFF",
    text: "#000000",
    "text-muted": "#737373",
    border: "#E0E0E0",
    hover: "#F0F0F0",
    canvas: "#F2F2F2",
    "page-background": "#FFFFFF",
  },
};

const PDF_THEME_DARK: ThemeConfig = {
  preference: "dark",
  dark: {
    accent: "#33E3F0",
    background: "#000000",
    surface: "#0D0D0D",
    "surface-raised": "#141414",
    text: "#FFFFFF",
    "text-muted": "#8C8C8C",
    border: "#242424",
    hover: "#1A1A1A",
    canvas: "#0A0A0A",
    "page-background": "#FFFFFF",
  },
};

function buildFileEndpoint(docPath: string, workspaceId?: string | null): string {
  const params = new URLSearchParams({ path: docPath });
  if (workspaceId) params.set("workspaceId", workspaceId);
  return `/api/office/file?${params.toString()}`;
}

function clampInlinePosition(
  x: number,
  y: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number; width: number; height: number } {
  const clampedHeight = Math.max(14, Math.min(48, Math.round(height)));
  const clampedWidth = Math.max(40, Math.min(viewportWidth > 64 ? viewportWidth - 64 : 600, Math.round(width)));
  const maxLeft = Math.max(4, viewportWidth - clampedWidth - 48);
  const maxTop = Math.max(4, viewportHeight - clampedHeight - 4);
  return {
    x: viewportWidth > 0 ? Math.max(4, Math.min(maxLeft, Math.round(x))) : Math.max(4, Math.round(x)),
    y: viewportHeight > 0 ? Math.max(4, Math.min(maxTop, Math.round(y))) : Math.max(4, Math.round(y)),
    width: clampedWidth,
    height: clampedHeight,
  };
}

function findEmbedPdfStageSurface(
  composedPath: EventTarget[],
  stage: ReturnType<Viewer["tryGet"]> | null,
): HTMLElement | null {
  const stageObj = stage as
    | (NonNullable<ReturnType<Viewer["tryGet"]>> & {
        getViewportSize?: () => { width: number; height: number };
      })
    | null;
  const vpSize = stageObj?.getViewportSize?.();
  let fallback: HTMLElement | null = null;
  for (const node of composedPath) {
    if (!(node instanceof HTMLElement)) continue;
    const isSurfaceStyle =
      node.style.touchAction === "none" &&
      node.style.overflow === "hidden" &&
      node.style.position === "relative";
    if (isSurfaceStyle && !fallback) fallback = node;
    if (vpSize && vpSize.width > 0 && vpSize.height > 0) {
      const r = node.getBoundingClientRect();
      if (
        isSurfaceStyle &&
        Math.abs(r.width - vpSize.width) <= 3 &&
        Math.abs(r.height - vpSize.height) <= 3
      ) {
        return node;
      }
    }
  }
  if (fallback) return fallback;
  if (vpSize && vpSize.width > 0 && vpSize.height > 0) {
    for (const node of composedPath) {
      if (!(node instanceof HTMLElement)) continue;
      const r = node.getBoundingClientRect();
      if (
        Math.abs(r.width - vpSize.width) <= 2 &&
        Math.abs(r.height - vpSize.height) <= 2 &&
        node.style.position === "relative"
      ) {
        return node;
      }
    }
  }
  return null;
}

function isInteractiveChromeEvent(e: React.PointerEvent<HTMLDivElement>): boolean {
  const path = typeof e.nativeEvent.composedPath === "function" ? e.nativeEvent.composedPath() : [];
  for (const node of path) {
    if (!(node instanceof Element)) continue;
    if (node.getAttribute("data-testid") === "pdf-inline-editor") return true;
    const tag = node.tagName;
    if (tag === "BUTTON" || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    const role = node.getAttribute("role");
    if (
      role === "toolbar" ||
      role === "tablist" ||
      role === "tab" ||
      role === "menubar" ||
      role === "menu" ||
      role === "menuitem" ||
      role === "button" ||
      role === "dialog"
    ) {
      return true;
    }
    if (node.hasAttribute("data-epdf-panel") || node.hasAttribute("data-epdf-page-menu")) return true;
  }
  return false;
}

export function PdfNativeEditor({
  docPath,
  workspaceId,
  updatedAt,
  refreshNonce = 0,
  onSaved,
}: PdfNativeEditorProps) {
  const isDark = useIsDarkMode();
  const deferredIsDark = React.useDeferredValue(isDark);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const viewportRef = React.useRef<HTMLDivElement | null>(null);
  const inlineInputRef = React.useRef<HTMLInputElement | null>(null);
  const viewerRef = React.useRef<Viewer | null>(null);
  const detachSelectionRef = React.useRef<(() => void) | null>(null);
  const pointerDownRef = React.useRef<{ x: number; y: number } | null>(null);
  const lastPointerRef = React.useRef<{ x: number; y: number } | null>(null);
  const stageSurfaceRef = React.useRef<HTMLElement | null>(null);
  const originalBytesRef = React.useRef<Uint8Array | null>(null);
  const rollbackStackRef = React.useRef<Uint8Array[]>([]);
  const savingRef = React.useRef(false);
  const replacingRef = React.useRef(false);
  const loadAbortRef = React.useRef<AbortController | null>(null);
  const baseUpdatedAtRef = React.useRef<number | undefined>(updatedAt);
  const lastRefreshNonceRef = React.useRef(refreshNonce);

  const [pdfBytes, setPdfBytes] = React.useState<Uint8Array | null>(null);
  const [viewerRev, setViewerRev] = React.useState(0);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [externalChanged, setExternalChanged] = React.useState(false);
  const [reloadNonce, setReloadNonce] = React.useState(0);
  const [rollbackCount, setRollbackCount] = React.useState(0);
  const [inlineEdit, setInlineEdit] = React.useState<InlineEditAnchor | null>(null);
  const [replacementText, setReplacementText] = React.useState("");
  const [replacing, setReplacing] = React.useState(false);

  const clearInlineEdit = React.useCallback(() => {
    setInlineEdit(null);
    setReplacementText("");
  }, []);

  const openInlineEditorFromSelection = React.useCallback(
    async (viewer: Viewer) => {
      const sel = viewer.tryGet("selection") as
        | (NonNullable<ReturnType<Viewer["tryGet"]>> & {
            readText?: () => Promise<string>;
            getAnchor?: () => {
              page: unknown;
              bounds: { x: number; y: number; width: number; height: number };
            } | null;
          })
        | null;
      if (!sel) return;
      const rawText = (await sel.readText?.().catch(() => "")) ?? "";
      const text = rawText.replace(/\r?\n/g, " ").replace(/\s{2,}/g, " ").trim();
      if (!text) {
        clearInlineEdit();
        return;
      }
      const vpRect = viewportRef.current?.getBoundingClientRect();
      const vpW = vpRect?.width ?? 0;
      const vpH = vpRect?.height ?? 0;
      const surfaceRect = stageSurfaceRef.current?.isConnected
        ? stageSurfaceRef.current.getBoundingClientRect()
        : undefined;
      const offsetX = surfaceRect && vpRect ? surfaceRect.left - vpRect.left : 0;
      const offsetY = surfaceRect && vpRect ? surfaceRect.top - vpRect.top : 0;

      let rawX = lastPointerRef.current?.x ?? 24;
      let rawY = lastPointerRef.current?.y ?? 64;
      let rawWidth = Math.max(48, Math.min(420, text.length * 7.2 + 8));
      let rawHeight = 18;

      const anchor = sel.getAnchor?.();
      const stage = viewer.tryGet("stage");
      if (anchor && stage && typeof stage.pageRectToViewport === "function") {
        const projected = stage.pageRectToViewport(
          anchor.page as Parameters<typeof stage.pageRectToViewport>[0],
          anchor.bounds,
        );
        if (projected) {
          // Convert stage-local coordinates to viewportRef coordinates so toolbars/sidebars never shift placement.
          rawX = projected.x + offsetX;
          rawY = projected.y + offsetY;
          rawWidth = Math.max(40, projected.width + 6);
          rawHeight = Math.max(14, projected.height + 2);
        }
      }

      const pos = clampInlinePosition(rawX, rawY, rawWidth, rawHeight, vpW, vpH);
      const fontSize = Math.max(9, Math.min(28, Math.round(pos.height * 0.78)));
      setReplacementText(text);
      setInlineEdit({
        x: pos.x,
        y: pos.y,
        width: pos.width,
        height: pos.height,
        fontSize,
        originalText: text,
      });
    },
    [clearInlineEdit],
  );

  const attachSelectionListeners = React.useCallback(
    (viewer: Viewer) => {
      detachSelectionRef.current?.();
      detachSelectionRef.current = null;

      let unsubCommitted: (() => void) | undefined;
      let unsubCleared: (() => void) | undefined;

      const bindSelection = (selection: ReturnType<Viewer["tryGet"]> | null) => {
        unsubCommitted?.();
        unsubCleared?.();
        unsubCommitted = undefined;
        unsubCleared = undefined;
        if (!selection || typeof selection !== "object") return;
        const sel = selection as NonNullable<ReturnType<Viewer["tryGet"]>> & {
          onCommitted?: (cb: () => void) => () => void;
          onCleared?: (cb: () => void) => () => void;
        };

        unsubCommitted = sel.onCommitted?.(() => {
          void openInlineEditorFromSelection(viewer);
        });

        unsubCleared = sel.onCleared?.(() => {
          if (!replacingRef.current) {
            clearInlineEdit();
          }
        });
      };

      const unsubWatch =
        typeof viewer.watch === "function"
          ? viewer.watch(
              () => viewer.tryGet("selection"),
              (nextSelection) => bindSelection(nextSelection),
              { immediate: true },
            )
          : undefined;

      if (!unsubWatch) {
        bindSelection(viewer.tryGet("selection"));
      }

      detachSelectionRef.current = () => {
        unsubWatch?.();
        unsubCommitted?.();
        unsubCleared?.();
      };
    },
    [clearInlineEdit, openInlineEditorFromSelection],
  );

  React.useEffect(() => {
    if (inlineEdit && inlineInputRef.current) {
      inlineInputRef.current.focus();
      inlineInputRef.current.select();
    }
  }, [inlineEdit]);

  const loadPdf = React.useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;

    setLoading(true);
    setLoadError(null);
    clearInlineEdit();
    try {
      const token = await getInstanceToken();
      if (controller.signal.aborted) return;
      const headers: Record<string, string> = {};
      if (token) headers[INSTANCE_TOKEN_HEADER] = token;
      const res = await fetch(buildFileEndpoint(docPath, workspaceId), {
        headers,
        cache: "no-store",
        credentials: "include",
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(text || `Failed to load PDF (${res.status})`);
      }
      const xUpdatedAt = res.headers.get("x-updated-at");
      const lm = res.headers.get("last-modified");
      const parsedHeaderMs = xUpdatedAt ? Number.parseInt(xUpdatedAt, 10) : NaN;
      if (Number.isFinite(parsedHeaderMs) && parsedHeaderMs > 0) {
        baseUpdatedAtRef.current = parsedHeaderMs;
      } else if (updatedAt !== undefined) {
        baseUpdatedAtRef.current = updatedAt;
      } else if (lm) {
        const ms = Date.parse(lm);
        if (Number.isFinite(ms)) baseUpdatedAtRef.current = ms;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (controller.signal.aborted) return;
      originalBytesRef.current = bytes;
      rollbackStackRef.current = [];
      setRollbackCount(0);
      setPdfBytes(bytes);
      setViewerRev((v) => v + 1);
      setExternalChanged(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      setLoadError(err instanceof Error ? err.message : "Failed to load PDF document.");
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [docPath, workspaceId, updatedAt, clearInlineEdit]);

  React.useEffect(() => {
    void loadPdf();
    return () => {
      loadAbortRef.current?.abort();
      detachSelectionRef.current?.();
      detachSelectionRef.current = null;
      viewerRef.current = null;
      stageSurfaceRef.current = null;
    };
    // Only reload on path/workspace change or explicit reload.
  }, [docPath, workspaceId, reloadNonce]);

  React.useEffect(() => {
    const nonceChanged = refreshNonce !== lastRefreshNonceRef.current;
    const mtimeChanged =
      updatedAt !== undefined &&
      baseUpdatedAtRef.current !== undefined &&
      updatedAt !== baseUpdatedAtRef.current;
    if (!nonceChanged && !mtimeChanged) return;
    lastRefreshNonceRef.current = refreshNonce;
    // Skip watcher echoes for our own just-saved revision.
    if (!mtimeChanged && updatedAt !== undefined && updatedAt === baseUpdatedAtRef.current) {
      return;
    }
    const activeDoc = viewerRef.current?.documents.getActive();
    if (activeDoc?.hasUnsavedChanges || rollbackStackRef.current.length > 0) {
      setExternalChanged(true);
    } else {
      if (updatedAt !== undefined) baseUpdatedAtRef.current = updatedAt;
      setReloadNonce((n) => n + 1);
    }
  }, [updatedAt, refreshNonce]);

  const handleApplyInlineEdit = React.useCallback(async () => {
    const viewer = viewerRef.current;
    if (!viewer || replacingRef.current) return;
    const redaction = viewer.tryGet("redaction");
    if (!redaction) {
      toast.error("In-place text replacement is unavailable in this viewer.");
      return;
    }
    replacingRef.current = true;
    setReplacing(true);
    try {
      const preEditBytes = await viewer.documents.download().catch(() => null);
      // EmbedPDF requires lowercase standard font names (e.g. "helvetica", not "Helvetica").
      redaction.updateSettings({
        overlay: {
          fill: "#FFFFFF",
          text: {
            color: "#111827",
            fontFamily: "helvetica",
            fontSize: 0,
          },
        },
      });
      const { marks } = await redaction.markSelection();
      if (!marks || marks.length === 0) {
        toast.info("Click on text inside the PDF page to edit it.");
        clearInlineEdit();
        return;
      }
      const nextText = replacementText;
      await Promise.all(
        marks.map((mark) =>
          redaction.updateLabel(mark.ref, {
            overlayText: nextText.length > 0 ? nextText : null,
            repeat: false,
          }),
        ),
      );
      await redaction.apply(marks.map((m) => m.ref));
      if (preEditBytes) {
        const snapshot = new Uint8Array(preEditBytes);
        const nextStack = [...rollbackStackRef.current, snapshot];
        if (nextStack.length > MAX_ROLLBACK_SNAPSHOTS) nextStack.shift();
        rollbackStackRef.current = nextStack;
        setRollbackCount(nextStack.length);
      }
      clearInlineEdit();
      toast.success(
        nextText.length > 0
          ? "Updated PDF text in place. Use Undo to roll back, or Save PDF to keep."
          : "Removed PDF text. Use Undo to roll back, or Save PDF to keep.",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update selected text.");
    } finally {
      replacingRef.current = false;
      setReplacing(false);
    }
  }, [replacementText, clearInlineEdit]);

  const handleUndo = React.useCallback(() => {
    clearInlineEdit();
    if (rollbackStackRef.current.length > 0) {
      const nextStack = rollbackStackRef.current.slice(0, -1);
      const restored = rollbackStackRef.current[rollbackStackRef.current.length - 1];
      rollbackStackRef.current = nextStack;
      setRollbackCount(nextStack.length);
      setPdfBytes(new Uint8Array(restored));
      setViewerRev((v) => v + 1);
      toast.info("Rolled back last PDF edit.");
      return;
    }
    const viewer = viewerRef.current;
    if (viewer?.commands?.canExecute?.("history:undo")) {
      void viewer.commands.execute("history:undo");
      toast.info("Undid last action.");
    }
  }, [clearInlineEdit]);

  const handleRevert = React.useCallback(() => {
    clearInlineEdit();
    if (originalBytesRef.current) {
      rollbackStackRef.current = [];
      setRollbackCount(0);
      setPdfBytes(new Uint8Array(originalBytesRef.current));
      setViewerRev((v) => v + 1);
      toast.info("Reverted PDF to last saved state.");
      return;
    }
    setReloadNonce((n) => n + 1);
  }, [clearInlineEdit]);

  const handleAddTextTool = React.useCallback(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    clearInlineEdit();
    void viewer.commands?.execute("tool:free-text");
  }, [clearInlineEdit]);

  const handleSave = React.useCallback(async () => {
    const viewer = viewerRef.current;
    if (!viewer || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const bytes = await viewer.documents.download();
      const token = await getInstanceToken();
      const headers: Record<string, string> = {
        "Content-Type": "application/pdf",
      };
      if (token) headers[INSTANCE_TOKEN_HEADER] = token;
      if (baseUpdatedAtRef.current !== undefined) {
        headers["x-expected-updated-at"] = String(baseUpdatedAtRef.current);
      }
      const res = await fetch(buildFileEndpoint(docPath, workspaceId), {
        method: "PUT",
        headers,
        body: new Uint8Array(bytes),
        credentials: "include",
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        updatedAt?: number;
      };
      if (res.status === 409) {
        setExternalChanged(true);
      }
      if (!res.ok || !data.ok) {
        toast.error(data.error || `Failed to save PDF (${res.status}).`);
        return;
      }
      originalBytesRef.current = new Uint8Array(bytes);
      rollbackStackRef.current = [];
      setRollbackCount(0);
      baseUpdatedAtRef.current = data.updatedAt;
      setExternalChanged(false);
      toast.success("Saved PDF changes to disk.");
      onSaved(data.updatedAt);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save PDF.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [docPath, workspaceId, onSaved]);

  const handleViewerReady = React.useCallback(
    (viewer: Viewer) => {
      viewerRef.current = viewer;
      attachSelectionListeners(viewer);
    },
    [attachSelectionListeners],
  );

  const handleViewportPointerDown = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isInteractiveChromeEvent(e)) {
      pointerDownRef.current = null;
      return;
    }
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    pointerDownRef.current = {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  }, []);

  const handleViewportPointerUp = React.useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (isInteractiveChromeEvent(e)) {
        pointerDownRef.current = null;
        return;
      }
      const rect = viewportRef.current?.getBoundingClientRect();
      if (!rect) return;
      const upX = e.clientX - rect.left;
      const upY = e.clientY - rect.top;
      lastPointerRef.current = { x: upX, y: upY };

      const down = pointerDownRef.current;
      pointerDownRef.current = null;
      if (!down || Math.hypot(upX - down.x, upY - down.y) > 5) return;

      const viewer = viewerRef.current;
      if (!viewer) return;
      const stage = viewer.tryGet("stage");
      const selection = viewer.tryGet("selection");
      if (!stage || !selection || typeof stage.getPageAt !== "function") return;

      // Resolve EmbedPDF's inner stage surface (may live inside Shadow DOM) so toolbar/sidebar offsets match exactly.
      const composedPath =
        typeof e.nativeEvent.composedPath === "function" ? e.nativeEvent.composedPath() : [];
      const cachedSurface = stageSurfaceRef.current?.isConnected ? stageSurfaceRef.current : null;
      const surface = findEmbedPdfStageSurface(composedPath, stage) ?? cachedSurface;
      stageSurfaceRef.current = surface;
      const surfaceRect = surface?.getBoundingClientRect() ?? rect;
      const stageX = e.clientX - surfaceRect.left;
      const stageY = e.clientY - surfaceRect.top;

      const hit = stage.getPageAt({ x: stageX, y: stageY });
      if (!hit) return;

      const selected =
        (typeof selection.selectLineAt === "function" &&
          selection.selectLineAt(hit.ref, hit.point)) ||
        (typeof selection.selectWordAt === "function" &&
          selection.selectWordAt(hit.ref, hit.point));
      if (selected) {
        void openInlineEditorFromSelection(viewer);
      }
    },
    [openInlineEditorFromSelection],
  );

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const activeEl = document.activeElement;
      const inOurEditor =
        !activeEl ||
        activeEl === document.body ||
        Boolean(rootRef.current?.contains(activeEl));
      if (!inOurEditor) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (!savingRef.current) void handleSave();
      } else if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        e.key.toLowerCase() === "z" &&
        activeEl?.tagName !== "INPUT" &&
        activeEl?.tagName !== "TEXTAREA" &&
        rollbackStackRef.current.length > 0
      ) {
        e.preventDefault();
        handleUndo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave, handleUndo]);

  return (
    <div ref={rootRef} className="flex-1 min-h-0 flex flex-col bg-background" data-testid="native-pdf-editor">
      <div className="min-h-8 shrink-0 border-b border-border bg-card px-2 py-1 flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-[11px] text-muted-foreground truncate min-w-0">
          Click text on the page to edit directly
        </span>
        <div className="flex flex-wrap items-center gap-1 shrink-0">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs gap-1"
            disabled={loading || !pdfBytes || rollbackCount === 0}
            onClick={handleUndo}
            title="Roll back the last applied PDF edit (Ctrl+Z)"
          >
            <Undo2 className="size-3" />
            <span className="hidden sm:inline">Undo</span>
            {rollbackCount > 0 && (
              <span className="text-[10px] text-muted-foreground tabular-nums">({rollbackCount})</span>
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs gap-1"
            disabled={saving || loading || !pdfBytes || rollbackCount === 0}
            onClick={handleRevert}
            title="Revert all unsaved edits back to the last saved PDF"
          >
            <RotateCcw className="size-3" />
            <span className="hidden sm:inline">Revert</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs gap-1"
            disabled={loading || !pdfBytes}
            onClick={handleAddTextTool}
            title="Click anywhere on the page to insert text"
          >
            <Type className="size-3" />
            <span className="hidden sm:inline">Add text</span>
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            className="h-6 px-2.5 text-xs gap-1 bg-brand text-brand-foreground hover:opacity-90 border-0"
            disabled={saving || loading || !pdfBytes}
            onClick={() => void handleSave()}
          >
            {saving ? <Loader2 className="size-3 animate-spin" /> : <Save className="size-3" />}
            Save PDF
          </Button>
        </div>
      </div>

      {externalChanged && (
        <div className="px-3 py-1 border-b border-amber-500/30 bg-amber-500/10 flex items-center justify-between gap-2 text-xs text-amber-700 dark:text-amber-300 shrink-0">
          <span>This PDF changed on disk while you had unsaved edits.</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-[11px] gap-1"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            <RefreshCw className="size-3" />
            Reload latest
          </Button>
        </div>
      )}

      <div
        ref={viewportRef}
        onPointerDown={handleViewportPointerDown}
        onPointerUp={handleViewportPointerUp}
        className="hermos-pdf-shell relative flex-1 min-h-0 overflow-hidden"
      >
        {loading ? (
          <div className="flex-1 h-full flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading PDFium engine...
          </div>
        ) : loadError ? (
          <div className="p-6 text-xs text-destructive">{loadError}</div>
        ) : pdfBytes ? (
          <PDFViewer
            key={`${docPath}:${reloadNonce}:${viewerRev}`}
            src={pdfBytes}
            engine={EMBEDPDF_ENGINE}
            features={EMBEDPDF_FEATURES}
            theme={deferredIsDark ? PDF_THEME_DARK : PDF_THEME_LIGHT}
            onReady={handleViewerReady}
            style={PDF_VIEWER_STYLE}
          />
        ) : null}

        {inlineEdit && (
          <div
            data-testid="pdf-inline-editor"
            style={{
              left: `${inlineEdit.x}px`,
              top: `${inlineEdit.y}px`,
              height: `${inlineEdit.height}px`,
            }}
            className="absolute z-30 flex items-center"
          >
            <input
              ref={inlineInputRef}
              type="text"
              value={replacementText}
              onChange={(e) => setReplacementText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleApplyInlineEdit();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  clearInlineEdit();
                }
              }}
              placeholder="Empty to erase"
              aria-label="Edit selected PDF text"
              style={{
                width: `${inlineEdit.width}px`,
                height: `${inlineEdit.height}px`,
                fontSize: `${inlineEdit.fontSize}px`,
                lineHeight: `${inlineEdit.height}px`,
              }}
              className="bg-white text-neutral-900 px-0.5 m-0 border-0 border-b border-brand rounded-none outline-none shadow-none placeholder:text-neutral-400"
            />
            <div className="ms-1 flex items-center gap-0.5 rounded bg-popover/95 border border-border/70 px-0.5 py-0.5 shadow-sm">
              <button
                type="button"
                disabled={replacing}
                aria-label="Apply inline PDF edit"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void handleApplyInlineEdit()}
                className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-sm bg-brand text-brand-foreground hover:opacity-90 disabled:opacity-50"
              >
                {replacing ? <Loader2 className="size-2.5 animate-spin" /> : <Check className="size-2.5" />}
              </button>
              <button
                type="button"
                aria-label="Cancel inline PDF edit"
                onMouseDown={(e) => e.preventDefault()}
                onClick={clearInlineEdit}
                className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="size-2.5" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
