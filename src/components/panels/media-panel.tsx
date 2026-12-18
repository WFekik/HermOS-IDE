"use client";

import * as React from "react";
import {
  Download,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  RotateCw,
  ZoomIn,
  ZoomOut,
  AlertTriangle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useInstanceToken } from "@/hooks/use-instance-token";
import { withInstanceTokenQuery } from "@/lib/instance-token";
import { cn } from "@/lib/utils";

export interface MediaPanelProps {
  src: string;
  title: string;
  filePath?: string;
  mimeType?: string;
  sizeBytes?: number;
}

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3];

function formatMediaBytes(bytes?: number): string | null {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function inferFormatLabel(title: string, mimeType?: string): string {
  if (mimeType) {
    const sub = mimeType.split("/")[1]?.split(";")[0]?.trim();
    if (sub) {
      if (sub.toLowerCase().includes("svg")) return "SVG";
      return sub.toUpperCase();
    }
  }
  const ext = title.split(".").pop()?.trim();
  return ext ? ext.toUpperCase() : "IMAGE";
}

function appendCacheBuster(url: string, nonce: number): string {
  if (!url || nonce <= 0 || url.startsWith("data:") || url.startsWith("blob:")) {
    return url;
  }
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}_t=${nonce}`;
}

export const MediaPanel = React.memo(function MediaPanel({
  src,
  title,
  filePath,
  mimeType,
  sizeBytes,
}: MediaPanelProps) {
  const [reloadNonce, setReloadNonce] = React.useState(0);
  const [zoom, setZoom] = React.useState<"fit" | number>("fit");
  const [naturalDims, setNaturalDims] = React.useState<{ width: number; height: number } | null>(null);
  const [status, setStatus] = React.useState<"loading" | "ready" | "error">("loading");
  const imgRef = React.useRef<HTMLImageElement | null>(null);
  const instanceToken = useInstanceToken();

  const resolvedSrc = React.useMemo(
    () => withInstanceTokenQuery(src, instanceToken),
    [src, instanceToken],
  );
  const effectiveSrc = React.useMemo(
    () => appendCacheBuster(resolvedSrc, reloadNonce),
    [resolvedSrc, reloadNonce],
  );

  React.useLayoutEffect(() => {
    setZoom("fit");
    if (!effectiveSrc) {
      setNaturalDims(null);
      setStatus("error");
      return;
    }
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalDims({ width: img.naturalWidth, height: img.naturalHeight });
      setStatus("ready");
      return;
    }
    setNaturalDims(null);
    setStatus("loading");
  }, [effectiveSrc]);

  const formatLabel = React.useMemo(() => inferFormatLabel(title, mimeType), [title, mimeType]);
  const sizeLabel = React.useMemo(() => formatMediaBytes(sizeBytes), [sizeBytes]);

  const imgStyle = React.useMemo<React.CSSProperties | undefined>(
    () =>
      zoom === "fit" || !naturalDims
        ? undefined
        : {
            width: `${Math.round(naturalDims.width * zoom)}px`,
            height: `${Math.round(naturalDims.height * zoom)}px`,
            maxWidth: "none",
            maxHeight: "none",
          },
    [zoom, naturalDims],
  );

  const handleZoomOut = React.useCallback(() => {
    setZoom((prev) => {
      const cur = prev === "fit" ? 1 : prev;
      for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
        if (ZOOM_STEPS[i] < cur - 0.01) return ZOOM_STEPS[i];
      }
      return ZOOM_STEPS[0];
    });
  }, []);

  const handleZoomIn = React.useCallback(() => {
    setZoom((prev) => {
      const cur = prev === "fit" ? 1 : prev;
      for (let i = 0; i < ZOOM_STEPS.length; i += 1) {
        if (ZOOM_STEPS[i] > cur + 0.01) return ZOOM_STEPS[i];
      }
      return ZOOM_STEPS[ZOOM_STEPS.length - 1];
    });
  }, []);

  return (
    <div data-testid="media-panel" className="flex h-full min-h-0 flex-col bg-card text-foreground">
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-background/95 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate text-xs font-medium" title={filePath ?? title}>
            {title}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground shrink-0">
            {formatLabel}
          </span>
          {naturalDims && (
            <span className="hidden sm:inline font-mono text-[10px] text-muted-foreground tabular-nums shrink-0">
              {naturalDims.width}×{naturalDims.height}
            </span>
          )}
          {sizeLabel && (
            <span className="hidden sm:inline font-mono text-[10px] text-muted-foreground tabular-nums shrink-0">
              {sizeLabel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="size-7 rounded-full p-0"
            onClick={handleZoomOut}
            disabled={!src || status === "error"}
            aria-label="Zoom out"
            title="Zoom out"
          >
            <ZoomOut className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant={zoom === "fit" ? "secondary" : "ghost"}
            className="h-6 rounded-full px-2 text-[10px] font-medium tabular-nums"
            onClick={() => setZoom((z) => (z === "fit" ? 1 : "fit"))}
            disabled={!src || status === "error"}
            aria-label={zoom === "fit" ? "Reset to 100%" : "Fit to view"}
            title={zoom === "fit" ? "Click for 100%" : "Click to fit"}
          >
            {zoom === "fit" ? (
              <span className="inline-flex items-center gap-1">
                <Maximize2 className="size-2.5" />
                Fit
              </span>
            ) : (
              `${Math.round(zoom * 100)}%`
            )}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="size-7 rounded-full p-0"
            onClick={handleZoomIn}
            disabled={!src || status === "error"}
            aria-label="Zoom in"
            title="Zoom in"
          >
            <ZoomIn className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="size-7 rounded-full p-0"
            onClick={() => setReloadNonce((n) => n + 1)}
            disabled={!src}
            aria-label="Reload media"
            title="Reload media"
          >
            <RotateCw className={cn("size-3.5", status === "loading" && "animate-spin")} />
          </Button>
          {resolvedSrc && (
            <a
              href={resolvedSrc}
              download={title}
              className="inline-flex size-7 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
              aria-label="Download media"
              title="Download"
            >
              <Download className="size-3.5" />
            </a>
          )}
        </div>
      </div>

      <div className="relative min-h-0 flex-1 overflow-auto bg-muted/25 flex items-center justify-center p-4">
        {!src ? (
          <div className="flex flex-col items-center gap-2 text-xs text-muted-foreground">
            <AlertTriangle className="size-5 text-amber-500" />
            <span>No media source available.</span>
          </div>
        ) : (
          <>
            {status === "loading" && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                <Loader2 className="size-5 animate-spin text-muted-foreground" />
              </div>
            )}
            {status === "error" ? (
              <div className="flex flex-col items-center gap-2 text-center p-6">
                <AlertTriangle className="size-5 text-amber-500" />
                <p className="text-xs text-muted-foreground max-w-xs">
                  Unable to render inline preview for <span className="font-mono text-foreground">{title}</span>.
                </p>
                <div className="flex items-center gap-2 mt-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={() => setReloadNonce((n) => n + 1)}
                  >
                    Retry
                  </Button>
                  <a
                    href={resolvedSrc}
                    download={title}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                  >
                    <Download className="size-3.5" />
                    Download
                  </a>
                </div>
              </div>
            ) : (
              <img
                ref={imgRef}
                src={effectiveSrc}
                alt={title}
                decoding="async"
                onLoad={(e) => {
                  const img = e.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setNaturalDims({ width: img.naturalWidth, height: img.naturalHeight });
                  }
                  setStatus("ready");
                }}
                onError={() => setStatus("error")}
                style={imgStyle}
                className={cn(
                  "rounded-md border border-border/50 shadow-sm bg-[length:16px_16px] bg-background select-none transition-opacity",
                  zoom === "fit" && "max-h-full max-w-full w-auto h-auto object-contain",
                  status === "loading" ? "opacity-0" : "opacity-100",
                )}
                draggable={false}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
});
