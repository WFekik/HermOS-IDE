"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/hooks/use-translation";

/* -------------------------------------------------------------------------- *
 * Minimap
 *
 * A VS Code-style minimap for the file editor — a tiny zoomed-out view of
 * the file content rendered as 1–2px-tall rows on the right side of the
 * editor body. Each line becomes a row whose width is proportional to the
 * line's length (capped so very long lines don't fill the whole minimap).
 *
 * Clicking the minimap scrolls the editor to that line (calls onScrollTo).
 * A translucent brand-tinted "viewport" rectangle shows the currently
 * visible portion of the file. The active line (cursor / go-to-line target)
 * is highlighted with a thin brand bar.
 *
 * The minimap is purely visual — it does not render the actual characters
 * (text is too small to read at ~3px). Instead each line is a thin colored
 * bar; the relative density gives the user a structural overview.
 *
 * Props:
 *  - content:    the file content (lines joined by \n).
 *  - onScrollTo: called with a 1-based line number when the user clicks.
 *  - activeLine: 1-based line number of the current cursor / highlight
 *                (or null when none).
 *  - viewport:   { startLine, endLine } describing the currently-visible
 *                range (1-based, inclusive). Used to draw the viewport
 *                rectangle. Optional — when omitted, no rect is drawn.
 *  - className:  optional extra classes for the root element.
 *
 * The component is designed to fill its parent (absolute right edge of the
 * editor body). The parent must be `position: relative`.
 * -------------------------------------------------------------------------- */

export interface MinimapViewport {
  startLine: number;
  endLine: number;
}

export interface MinimapProps {
  content: string;
  /** Optional pre-split lines array to avoid re-splitting large files. */
  lines?: string[];
  onScrollTo: (line: number) => void;
  activeLine?: number | null;
  viewport?: MinimapViewport | null;
  /** 0-based document line offset when `content` is a ranged slice. */
  lineOffset?: number;
  className?: string;
}

/** Cap rendered bar rows and downsample large files proportionally across all lines. */
const DEFAULT_MAX_BARS = 200;
const BAR_STEP_PX = 2;
const MAX_LINE_WIDTH_PCT = 100;
const MIN_LINE_WIDTH_PCT = 6;
const CHARS_PER_FULL_WIDTH = 80;
const MAX_BUCKET_SAMPLES = 16;

export interface MinimapBar {
  pct: number;
  startDocLine: number;
  endDocLine: number;
}

function trimmedStartLength(line: string): number {
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line.charCodeAt(i);
    if (ch !== 32 && ch !== 9 && ch !== 13 && ch !== 10 && ch !== 12 && ch !== 11) break;
    i++;
  }
  return n - i;
}

function linePct(line: string): number {
  const len = trimmedStartLength(line);
  if (len === 0) return MIN_LINE_WIDTH_PCT;
  return Math.max(
    MIN_LINE_WIDTH_PCT,
    Math.min(MAX_LINE_WIDTH_PCT, (len / CHARS_PER_FULL_WIDTH) * 100),
  );
}

export function buildMinimapBars(
  lines: string[],
  maxBars: number,
  lineOffset = 0,
): MinimapBar[] {
  const count = lines.length;
  if (count === 0) return [];
  const cap = Math.max(1, maxBars);

  if (count <= cap) {
    const bars: MinimapBar[] = new Array(count);
    for (let i = 0; i < count; i++) {
      bars[i] = {
        pct: linePct(lines[i]),
        startDocLine: lineOffset + i + 1,
        endDocLine: lineOffset + i + 1,
      };
    }
    return bars;
  }

  const bars: MinimapBar[] = new Array(cap);
  for (let i = 0; i < cap; i++) {
    const startIdx = Math.floor((i * count) / cap);
    const endIdx = Math.max(startIdx, Math.floor(((i + 1) * count) / cap) - 1);
    const span = endIdx - startIdx + 1;
    const step = span > MAX_BUCKET_SAMPLES ? Math.floor(span / MAX_BUCKET_SAMPLES) : 1;
    let maxPct = MIN_LINE_WIDTH_PCT;
    for (let j = startIdx; j <= endIdx; j += step) {
      const p = linePct(lines[j]);
      if (p > maxPct) {
        maxPct = p;
        if (maxPct >= MAX_LINE_WIDTH_PCT) break;
      }
    }
    bars[i] = {
      pct: maxPct,
      startDocLine: lineOffset + startIdx + 1,
      endDocLine: lineOffset + endIdx + 1,
    };
  }
  return bars;
}

function findActiveBarIndex(bars: MinimapBar[], activeLine: number | null | undefined): number {
  if (activeLine == null || bars.length === 0) return -1;
  let lo = 0;
  let hi = bars.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const bar = bars[mid];
    if (activeLine < bar.startDocLine) {
      hi = mid - 1;
    } else if (activeLine > bar.endDocLine) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

const MinimapBars = React.memo(function MinimapBars({
  bars,
  activeBarIdx,
}: {
  bars: MinimapBar[];
  activeBarIdx: number;
}) {
  return (
    <>
      {bars.map((bar, i) => (
        <div
          key={i}
          className={cn(
            "h-px shrink-0 rounded-full",
            i === activeBarIdx ? "bg-brand/80" : "bg-muted-foreground/45",
          )}
          style={{ width: `${bar.pct}%`, minWidth: "2px" }}
        />
      ))}
    </>
  );
});

export const Minimap = React.memo(function Minimap({
  content,
  lines: linesProp,
  onScrollTo,
  activeLine,
  viewport,
  lineOffset = 0,
  className,
}: MinimapProps) {
  const { t } = useTranslation();
  const lines = React.useMemo(
    () => linesProp ?? (content ? content.split("\n") : []),
    [linesProp, content],
  );
  const lineCount = lines.length;

  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const trackRef = React.useRef<HTMLDivElement | null>(null);
  const draggingRef = React.useRef(false);
  const handledPointerDownRef = React.useRef(false);
  const [maxBars, setMaxBars] = React.useState(DEFAULT_MAX_BARS);

  React.useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const h = root.clientHeight;
      if (h > 0) {
        setMaxBars(Math.max(40, Math.floor((h - 4) / BAR_STEP_PX)));
      }
    };
    update();
    const obs = new ResizeObserver(update);
    obs.observe(root);
    return () => obs.disconnect();
  }, []);

  const bars = React.useMemo(
    () => buildMinimapBars(lines, maxBars, lineOffset),
    [lines, maxBars, lineOffset],
  );
  const activeBarIdx = React.useMemo(
    () => findActiveBarIndex(bars, activeLine),
    [bars, activeLine],
  );
  const isDownsampled = lineCount > maxBars;

  const scrollToClientY = React.useCallback(
    (clientY: number) => {
      const target = trackRef.current ?? rootRef.current;
      if (!target || lineCount === 0) return;
      const rect = target.getBoundingClientRect();
      if (rect.height <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
      const localLine = Math.max(1, Math.min(lineCount, Math.round(ratio * (lineCount - 1)) + 1));
      onScrollTo(lineOffset + localLine);
    },
    [lineCount, lineOffset, onScrollTo],
  );

  const handleClick = React.useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (handledPointerDownRef.current) {
        handledPointerDownRef.current = false;
        return;
      }
      scrollToClientY(e.clientY);
    },
    [scrollToClientY],
  );

  const handlePointerDown = React.useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || lineCount === 0) return;
      draggingRef.current = true;
      handledPointerDownRef.current = true;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      scrollToClientY(e.clientY);
    },
    [lineCount, scrollToClientY],
  );

  const handlePointerMove = React.useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current) return;
      scrollToClientY(e.clientY);
    },
    [scrollToClientY],
  );

  const handlePointerEnd = React.useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = false;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  }, []);

  const viewportStyle = React.useMemo<React.CSSProperties | null>(() => {
    if (!viewport || lineCount === 0) return null;
    const localStart = Math.max(1, Math.min(lineCount, viewport.startLine - lineOffset));
    const localEnd = Math.max(localStart, Math.min(lineCount, viewport.endLine - lineOffset));
    const topPct = ((localStart - 1) / lineCount) * 100;
    const heightPct = ((localEnd - localStart + 1) / lineCount) * 100;
    return {
      top: `${topPct}%`,
      height: `max(${heightPct}%, 6px)`,
    };
  }, [viewport, lineCount, lineOffset]);

  const minDocLine = lineOffset + 1;
  const maxDocLine = lineOffset + Math.max(1, lineCount);

  return (
    <div
      ref={rootRef}
      role="slider"
      aria-label={t("minimap_aria")}
      aria-orientation="vertical"
      aria-valuemin={minDocLine}
      aria-valuemax={maxDocLine}
      aria-valuenow={activeLine ?? undefined}
      aria-valuetext={
        activeLine
          ? t("minimap_position", { line: activeLine, total: maxDocLine })
          : undefined
      }
      tabIndex={lineCount > 0 ? 0 : -1}
      onClick={handleClick}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
      onKeyDown={(e) => {
        if (!activeLine) return;
        if (e.key === "ArrowDown") {
          e.preventDefault();
          onScrollTo(Math.min(maxDocLine, activeLine + 1));
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          onScrollTo(Math.max(minDocLine, activeLine - 1));
        } else if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onScrollTo(activeLine);
        }
      }}
      className={cn(
        "absolute end-0 top-0 z-10 h-full w-[60px] cursor-pointer select-none border-s border-border/60 bg-muted/20",
        "px-1 py-0.5",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand/40",
        className,
      )}
    >
      <div
        ref={trackRef}
        className={cn(
          "relative flex w-full flex-col overflow-hidden",
          isDownsampled ? "h-full justify-between" : "justify-start gap-px max-h-full",
        )}
      >
        <MinimapBars bars={bars} activeBarIdx={activeBarIdx} />

        {viewportStyle && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 rounded-sm border border-brand/30 bg-brand/10"
            style={viewportStyle}
          />
        )}
      </div>
    </div>
  );
});
