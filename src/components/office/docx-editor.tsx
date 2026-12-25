"use client";

import * as React from "react";
import { Loader2, Save, RotateCcw, RefreshCw } from "lucide-react";
import { DocxEditor, type DocxEditorRef } from "@eigenpal/docx-editor-react";
import "@eigenpal/docx-editor-react/styles.css";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { apiPost } from "@/lib/api-client";
import { getInstanceToken, INSTANCE_TOKEN_HEADER } from "@/lib/instance-token";
import { useIsDarkMode } from "@/components/office/use-is-dark-mode";
import {
  extractChartInfoFromSrc,
  prepareDocxDocument,
  type EmbeddedChartSrcInfo,
  type PreparedDocxDocument,
} from "@/components/office/docx-charts";
import { findResizableImageAtPoint, hasNativeResizableElement } from "@/components/office/docx-chart-hit";
import { maskMergedCellResizeHandles } from "@/components/office/docx-table-handles";

const CONVERTIBLE_DATA_URI_RE =
  /^data:(image\/(?:x-emf|emf|x-wmf|wmf|tiff|tif)|application\/octet-stream);base64,/i;
const MAX_CONVERSION_CACHE_ENTRIES = 32;
const DOCX_EDITOR_STYLE: React.CSSProperties = { width: "100%", height: "100%" };
const renderEmptyLogo = () => null;

interface DocxNativeEditorProps {
  docPath: string;
  workspaceId?: string | null;
  updatedAt?: number;
  refreshNonce?: number;
  onSaved: (nextUpdatedAt?: number) => void;
}

function buildFileEndpoint(docPath: string, workspaceId?: string | null): string {
  const params = new URLSearchParams({ path: docPath });
  if (workspaceId) params.set("workspaceId", workspaceId);
  return `/api/office/file?${params.toString()}`;
}

export function DocxNativeEditor({
  docPath,
  workspaceId,
  updatedAt,
  refreshNonce = 0,
  onSaved,
}: DocxNativeEditorProps) {
  const isDark = useIsDarkMode();
  const deferredIsDark = React.useDeferredValue(isDark);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const editorRef = React.useRef<DocxEditorRef | null>(null);
  const shellRef = React.useRef<HTMLDivElement | null>(null);
  const conversionCacheRef = React.useRef<Map<string, Promise<string | null>>>(new Map());
  const dirtyRef = React.useRef(false);
  const savingRef = React.useRef(false);
  const baseUpdatedAtRef = React.useRef<number | undefined>(updatedAt);
  const initializedRef = React.useRef(false);
  const lastRefreshNonceRef = React.useRef(refreshNonce);
  const loadAbortRef = React.useRef<AbortController | null>(null);

  const [buffer, setBuffer] = React.useState<ArrayBuffer | null>(null);
  const [prepared, setPrepared] = React.useState<PreparedDocxDocument | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [dirty, setDirty] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [externalChanged, setExternalChanged] = React.useState(false);
  const [reloadNonce, setReloadNonce] = React.useState(0);

  const setDirtyState = React.useCallback((next: boolean) => {
    dirtyRef.current = next;
    setDirty(next);
  }, []);

  const loadDocument = React.useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;

    setLoading(true);
    setLoadError(null);
    setPrepared(null);
    initializedRef.current = false;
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
        throw new Error(text || `Failed to load document (${res.status})`);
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
      const ab = await res.arrayBuffer();
      if (controller.signal.aborted) return;
      let nextPrepared: PreparedDocxDocument | null = null;
      try {
        nextPrepared = await prepareDocxDocument(ab);
      } catch {
        nextPrepared = null;
      }
      if (controller.signal.aborted) return;
      conversionCacheRef.current.clear();
      setPrepared(nextPrepared);
      setBuffer(ab);
      setDirtyState(false);
      setExternalChanged(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      setLoadError(err instanceof Error ? err.message : "Failed to load .docx document.");
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [docPath, workspaceId, updatedAt, setDirtyState]);

  React.useEffect(() => {
    void loadDocument();
    return () => {
      loadAbortRef.current?.abort();
    };
    // Only reload when the target file changes or user explicitly requests reload.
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
    if (dirtyRef.current) {
      setExternalChanged(true);
    } else {
      if (updatedAt !== undefined) baseUpdatedAtRef.current = updatedAt;
      setReloadNonce((n) => n + 1);
    }
  }, [updatedAt, refreshNonce]);

  React.useEffect(() => {
    const shell = shellRef.current;
    if (!shell || !buffer || typeof ResizeObserver === "undefined") return;
    let lastZoom = -1;
    let raf = 0;
    const fitToWidth = () => {
      raf = 0;
      // Defer heavy page zoom relayout until panel drag completes so resizing stays smooth at 60fps.
      if (document.body.dataset.resizing === "true") return;
      const ref = editorRef.current;
      if (!ref || typeof ref.setZoom !== "function") return;
      const pageEl = shell.querySelector<HTMLElement>(".layout-page");
      const rawPageW = pageEl?.offsetWidth || 816;
      const availW = shell.clientWidth - 36;
      if (!(availW > 120) || !(rawPageW > 0)) return;
      const nextZoom = Math.min(1, Math.max(0.45, Math.floor((availW / rawPageW) * 100) / 100));
      if (Math.abs(nextZoom - lastZoom) < 0.02) return;
      lastZoom = nextZoom;
      ref.setZoom(nextZoom);
    };
    const schedule = () => {
      if (raf || document.body.dataset.resizing === "true") return;
      raf = requestAnimationFrame(fitToWidth);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(shell);
    const bodyObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            if (document.body.dataset.resizing !== "true") schedule();
          })
        : null;
    bodyObserver?.observe(document.body, {
      attributes: true,
      attributeFilter: ["data-resizing"],
    });
    schedule();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      observer.disconnect();
      bodyObserver?.disconnect();
    };
  }, [buffer, reloadNonce]);

  const persistBuffer = React.useCallback(
    async (nextBuf: ArrayBuffer) => {
      if (savingRef.current) return;
      savingRef.current = true;
      setSaving(true);
      try {
        const token = await getInstanceToken();
        const headers: Record<string, string> = {
          "Content-Type":
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        };
        if (token) headers[INSTANCE_TOKEN_HEADER] = token;
        if (baseUpdatedAtRef.current !== undefined) {
          headers["x-expected-updated-at"] = String(baseUpdatedAtRef.current);
        }
        const res = await fetch(buildFileEndpoint(docPath, workspaceId), {
          method: "PUT",
          headers,
          body: nextBuf,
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
          toast.error(data.error || `Failed to save document (${res.status}).`);
          return;
        }
        baseUpdatedAtRef.current = data.updatedAt;
        setDirtyState(false);
        setExternalChanged(false);
        toast.success("Saved .docx document to disk.");
        onSaved(data.updatedAt);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to save document.");
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [docPath, workspaceId, onSaved, setDirtyState],
  );

  const restoreSavedDocument = React.useCallback(
    async (saved: ArrayBuffer) => {
      const restore = prepared?.restoreOnSave;
      if (!restore) return saved;
      try {
        return await restore(saved);
      } catch {
        return saved;
      }
    },
    [prepared],
  );

  const handleSave = React.useCallback(async () => {
    if (!editorRef.current || savingRef.current) return;
    const saved = await editorRef.current.save();
    if (!saved) {
      toast.error("Nothing to save yet.");
      return;
    }
    await persistBuffer(await restoreSavedDocument(saved));
  }, [persistBuffer, restoreSavedDocument]);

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

  React.useEffect(() => {
    const container = shellRef.current;
    if (!container || !buffer) return;
    let cancelled = false;

    const requestConversion = (rawSrc: string): Promise<string | null> => {
      const cache = conversionCacheRef.current;
      const existing = cache.get(rawSrc);
      if (existing) return existing;
      if (cache.size >= MAX_CONVERSION_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      const promise = apiPost<{ ok?: boolean; dataUri?: string }>(
        "/api/office/convert-image",
        { dataUri: rawSrc },
      )
        .then((res) => (res?.ok && typeof res.dataUri === "string" ? res.dataUri : null))
        .catch(() => null);
      cache.set(rawSrc, promise);
      return promise;
    };

    const healImage = (img: HTMLImageElement) => {
      const state = img.dataset.hermosConvertState;
      if (state === "pending" || state === "done" || state === "failed") return;
      const rawSrc = img.getAttribute("src") || "";
      if (!CONVERTIBLE_DATA_URI_RE.test(rawSrc)) return;
      img.dataset.hermosConvertState = "pending";
      void requestConversion(rawSrc).then((nextUri) => {
        if (cancelled) return;
        if (nextUri) {
          img.dataset.hermosConvertState = "done";
          img.setAttribute("src", nextUri);
        } else {
          img.dataset.hermosConvertState = "failed";
        }
      });
    };

    const scanBrokenImages = () => {
      const imgs = container.querySelectorAll("img");
      imgs.forEach((img) => {
        if (img.naturalWidth === 0) healImage(img);
      });
    };

    const onError = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLImageElement) healImage(target);
    };

    // Capture-phase listener catches image decode failures (error does not bubble).
    container.addEventListener("error", onError, true);
    scanBrokenImages();

    return () => {
      cancelled = true;
      container.removeEventListener("error", onError, true);
    };
  }, [buffer, reloadNonce]);

  React.useEffect(() => {
    const container = shellRef.current;
    if (!container || !buffer) return;
    let raf = 0;
    const run = () => {
      raf = 0;
      maskMergedCellResizeHandles(container);
    };
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(run);
    };
    schedule();
    if (typeof MutationObserver === "undefined") {
      return () => {
        if (raf) cancelAnimationFrame(raf);
      };
    }
    // Observe structural updates only so handle style writes cannot loop.
    const observer = new MutationObserver(schedule);
    observer.observe(container, { childList: true, subtree: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [buffer, reloadNonce]);

  // Tag embedded Word charts for crisp resize re-rendering and sense charts/images
  // across their full bounds even when an empty paragraph or cell overlay covers them.
  React.useEffect(() => {
    const container = shellRef.current;
    if (!container || !buffer) return;
    const chartInfoCache = new Map<string, EmbeddedChartSrcInfo | null>();
    let selectedImg: HTMLImageElement | null = null;
    let hoveredEl: HTMLElement | null = null;
    let redispatching = false;
    let suppressNextClick = false;
    let suppressClickTimer: number | null = null;

    const getChartInfo = (node: EventTarget | null): EmbeddedChartSrcInfo | null => {
      if (!(node instanceof HTMLImageElement)) return null;
      const src = node.getAttribute("src") || "";
      if (!src.startsWith("data:image/svg+xml;base64,")) return null;
      let info = chartInfoCache.get(src);
      if (info === undefined) {
        info = extractChartInfoFromSrc(src);
        if (chartInfoCache.size >= 64) {
          const oldest = chartInfoCache.keys().next().value;
          if (oldest !== undefined) chartInfoCache.delete(oldest);
        }
        chartInfoCache.set(src, info);
      }
      if (info) node.dataset.hermosChart = "true";
      return info;
    };

    const resolveImageNode = (el: HTMLElement): HTMLImageElement | null =>
      el instanceof HTMLImageElement ? el : el.querySelector("img");

    const readCommittedSize = (img: HTMLImageElement): { w: number; h: number } => {
      const styleW = Number.parseFloat(img.style.width);
      const styleH = Number.parseFloat(img.style.height);
      const w = Number.isFinite(styleW) && styleW > 0 ? Math.round(styleW) : Math.round(img.width);
      // Eigenpal sets style.height="auto" + aspectRatio on inline images, so img.height holds the committed height.
      const h = Number.isFinite(styleH) && styleH > 0 ? Math.round(styleH) : Math.round(img.height);
      return { w, h };
    };

    const syncChartImages = () => {
      const rerender = prepared?.rerenderChartSrc;
      container.querySelectorAll("img").forEach((img) => {
        const info = getChartInfo(img);
        if (!info || !rerender) return;
        const { w, h } = readCommittedSize(img);
        if (!(w >= 40) || !(h >= 40)) return;
        if (info.width > 0 && info.height > 0 && Math.abs(w - info.width) < 4 && Math.abs(h - info.height) < 4) {
          return;
        }
        const nextSrc = rerender(info.docPrId, w, h);
        if (nextSrc && nextSrc !== img.getAttribute("src")) {
          if (chartInfoCache.size >= 64) {
            const oldest = chartInfoCache.keys().next().value;
            if (oldest !== undefined) chartInfoCache.delete(oldest);
          }
          chartInfoCache.set(nextSrc, { docPrId: info.docPrId, width: w, height: h });
          img.setAttribute("src", nextSrc);
        }
      });
    };

    const clearHover = () => {
      if (hoveredEl) {
        delete hoveredEl.dataset.hermosChartHovered;
        hoveredEl = null;
      }
      delete container.dataset.hermosOverChart;
    };

    const clearSelection = () => {
      if (selectedImg) {
        delete selectedImg.dataset.hermosChartSelected;
        selectedImg = null;
      }
    };

    const clearDomRangeInsideShell = () => {
      const sel = window.getSelection?.();
      if (!sel || sel.isCollapsed) return;
      if (
        (sel.anchorNode && container.contains(sel.anchorNode)) ||
        (sel.focusNode && container.contains(sel.focusNode))
      ) {
        sel.removeAllRanges();
      }
    };

    const clearClickSuppression = () => {
      suppressNextClick = false;
      if (suppressClickTimer !== null) {
        window.clearTimeout(suppressClickTimer);
        suppressClickTimer = null;
      }
    };

    const onMouseMove = (e: MouseEvent) => {
      if (e.target instanceof HTMLImageElement) getChartInfo(e.target);
      const hit = findResizableImageAtPoint(container, e.clientX, e.clientY, e.target);
      if (hit === hoveredEl) return;
      clearHover();
      if (hit) {
        hoveredEl = hit;
        hit.dataset.hermosChartHovered = "true";
        container.dataset.hermosOverChart = "true";
      }
    };

    const onMouseLeave = () => {
      clearHover();
    };

    const onPointerDown = (e: MouseEvent) => {
      if (redispatching) return;
      clearClickSuppression();
      if (e.button !== 0) return;

      const directTarget = e.target;
      if (directTarget instanceof HTMLImageElement) getChartInfo(directTarget);

      const hit = findResizableImageAtPoint(container, e.clientX, e.clientY, directTarget);
      if (!hit) {
        clearSelection();
        return;
      }

      const img = resolveImageNode(hit);
      const isChart = Boolean(img && getChartInfo(img));
      const isNative = hasNativeResizableElement(hit);
      const isDirectHit = e.target instanceof Node && (hit === e.target || hit.contains(e.target));
      clearDomRangeInsideShell();

      if (isDirectHit) {
        // Let Eigenpal handle native selection and 8-handle resizing whenever mapped.
        if (isNative) {
          clearSelection();
          return;
        }
        if (isChart && img) {
          e.preventDefault();
          e.stopPropagation();
          if (selectedImg && selectedImg !== img) {
            delete selectedImg.dataset.hermosChartSelected;
          }
          selectedImg = img;
          selectedImg.dataset.hermosChartSelected = "true";
          const active = document.activeElement;
          if (active instanceof HTMLElement && active.isContentEditable) {
            active.blur();
          }
        }
        return;
      }

      // Click was intercepted by an empty paragraph/cell wrapper over the chart or image.
      e.preventDefault();
      e.stopPropagation();
      suppressNextClick = true;
      suppressClickTimer = window.setTimeout(clearClickSuppression, 400);

      if (isNative) {
        clearSelection();
        redispatching = true;
        try {
          hit.dispatchEvent(
            new MouseEvent("mousedown", {
              bubbles: true,
              cancelable: true,
              clientX: e.clientX,
              clientY: e.clientY,
              button: 0,
              buttons: 1,
            }),
          );
        } finally {
          redispatching = false;
        }
        return;
      }

      if (isChart && img) {
        if (selectedImg && selectedImg !== img) {
          delete selectedImg.dataset.hermosChartSelected;
        }
        selectedImg = img;
        selectedImg.dataset.hermosChartSelected = "true";
        const active = document.activeElement;
        if (active instanceof HTMLElement && active.isContentEditable) {
          active.blur();
        }
      }
    };

    const onClick = (e: MouseEvent) => {
      if (suppressNextClick) {
        clearClickSuppression();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const target = e.target;
      if (
        target instanceof HTMLImageElement &&
        getChartInfo(target) &&
        !hasNativeResizableElement(target)
      ) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && selectedImg) {
        clearSelection();
      }
    };

    syncChartImages();
    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(syncChartImages)
        : null;
    observer?.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["width", "height", "style"],
    });
    container.addEventListener("mousemove", onMouseMove, true);
    container.addEventListener("mouseleave", onMouseLeave);
    container.addEventListener("mousedown", onPointerDown, true);
    container.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      observer?.disconnect();
      clearClickSuppression();
      container.removeEventListener("mousemove", onMouseMove, true);
      container.removeEventListener("mouseleave", onMouseLeave);
      container.removeEventListener("mousedown", onPointerDown, true);
      container.removeEventListener("click", onClick, true);
      window.removeEventListener("keydown", onKeyDown);
      clearHover();
      clearSelection();
    };
  }, [buffer, prepared, reloadNonce]);

  const handleEditorChange = React.useCallback(() => {
    if (!initializedRef.current) {
      initializedRef.current = true;
      return;
    }
    setDirtyState(true);
  }, [setDirtyState]);

  const handleEditorSave = React.useCallback(
    (ab: ArrayBuffer) => {
      void (async () => {
        await persistBuffer(await restoreSavedDocument(ab));
      })();
    },
    [persistBuffer, restoreSavedDocument],
  );

  const handleEditorError = React.useCallback((err: Error) => {
    toast.error(err.message || "Document editor error.");
  }, []);

  const renderTitleBarRight = React.useCallback(
    () => (
      <div className="flex items-center gap-1.5 shrink-0 pe-1">
        {dirty ? (
          <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400 whitespace-nowrap">
            • Unsaved
          </span>
        ) : (
          <span className="text-[11px] text-muted-foreground whitespace-nowrap hidden sm:inline">
            Synced
          </span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 px-2 text-xs gap-1"
          disabled={!dirty || saving}
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          <RotateCcw className="size-3" />
          Revert
        </Button>
        <Button
          type="button"
          variant="default"
          size="sm"
          className="h-6 px-2.5 text-xs gap-1 border-0 bg-[var(--brand)] text-[var(--brand-foreground)] hover:opacity-90"
          disabled={saving || loading || !buffer}
          onClick={() => void handleSave()}
        >
          {saving ? <Loader2 className="size-3 animate-spin" /> : <Save className="size-3" />}
          Save
        </Button>
      </div>
    ),
    [dirty, saving, loading, buffer, handleSave],
  );

  return (
    <div ref={rootRef} className="flex-1 min-h-0 flex flex-col bg-background" data-testid="native-docx-editor">
      {externalChanged && (
        <div className="px-3 py-1 border-b border-amber-500/30 bg-amber-500/10 flex items-center justify-between gap-2 text-xs text-amber-700 dark:text-amber-300 shrink-0">
          <span>This document changed on disk while you had unsaved edits.</span>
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

      <div ref={shellRef} className="relative flex-1 min-h-0 overflow-hidden hermos-docx-shell">
        {loading ? (
          <div className="flex-1 h-full flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading Word document...
          </div>
        ) : loadError ? (
          <div className="p-6 text-xs text-destructive">{loadError}</div>
        ) : buffer ? (
          <DocxEditor
            key={`editor:${docPath}:${reloadNonce}`}
            ref={editorRef}
            document={prepared ? prepared.document : undefined}
            documentBuffer={prepared ? undefined : buffer}
            documentNameEditable={false}
            mode="editing"
            colorMode={deferredIsDark ? "dark" : "light"}
            showToolbar
            showRuler
            showFileOpen={false}
            showHelpMenu={false}
            showOutlineButton
            showZoomControl
            disableFindReplaceShortcuts={false}
            renderLogo={renderEmptyLogo}
            renderTitleBarRight={renderTitleBarRight}
            onChange={handleEditorChange}
            onSave={handleEditorSave}
            onError={handleEditorError}
            style={DOCX_EDITOR_STYLE}
          />
        ) : null}
      </div>
    </div>
  );
}
