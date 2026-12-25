"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

const HANDLES: Array<{ pos: ResizeHandle; x: number; y: number; cursor: string }> = [
  { pos: "nw", x: 0, y: 0, cursor: "nw-resize" },
  { pos: "n", x: 0.5, y: 0, cursor: "ns-resize" },
  { pos: "ne", x: 1, y: 0, cursor: "ne-resize" },
  { pos: "e", x: 1, y: 0.5, cursor: "ew-resize" },
  { pos: "se", x: 1, y: 1, cursor: "se-resize" },
  { pos: "s", x: 0.5, y: 1, cursor: "ns-resize" },
  { pos: "sw", x: 0, y: 1, cursor: "sw-resize" },
  { pos: "w", x: 0, y: 0.5, cursor: "ew-resize" },
];

export interface XlsxDrawingBoxProps {
  left: number;
  top: number;
  width: number;
  height: number;
  selected: boolean;
  label: string;
  testId?: string;
  onSelect: () => void;
  onChangeFrame: (next: { left: number; top: number; width: number; height: number }) => void;
  children: React.ReactNode;
}

const MIN_SIZE_PX = 36;

export const XlsxDrawingBox = React.memo(function XlsxDrawingBox({
  left,
  top,
  width,
  height,
  selected,
  label,
  testId,
  onSelect,
  onChangeFrame,
  children,
}: XlsxDrawingBoxProps) {
  const [dragging, setDragging] = React.useState(false);

  const startMove = React.useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      onSelect();
      setDragging(true);

      const startX = e.clientX;
      const startY = e.clientY;
      const baseLeft = left;
      const baseTop = top;
      const baseW = width;
      const baseH = height;

      const onMove = (ev: PointerEvent) => {
        onChangeFrame({
          left: Math.max(0, Math.round(baseLeft + (ev.clientX - startX))),
          top: Math.max(0, Math.round(baseTop + (ev.clientY - startY))),
          width: baseW,
          height: baseH,
        });
      };
      const onUp = () => {
        setDragging(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [left, top, width, height, onSelect, onChangeFrame],
  );

  const startResize = React.useCallback(
    (handle: ResizeHandle, e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      onSelect();

      const startX = e.clientX;
      const startY = e.clientY;
      const baseLeft = left;
      const baseTop = top;
      const baseW = width;
      const baseH = height;

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        let nextLeft = baseLeft;
        let nextTop = baseTop;
        let nextW = baseW;
        let nextH = baseH;

        if (handle.includes("e")) nextW = Math.max(MIN_SIZE_PX, baseW + dx);
        if (handle.includes("s")) nextH = Math.max(MIN_SIZE_PX, baseH + dy);
        if (handle.includes("w")) {
          const proposed = Math.max(MIN_SIZE_PX, baseW - dx);
          nextLeft = Math.max(0, baseLeft + (baseW - proposed));
          nextW = proposed;
        }
        if (handle.includes("n")) {
          const proposed = Math.max(MIN_SIZE_PX, baseH - dy);
          nextTop = Math.max(0, baseTop + (baseH - proposed));
          nextH = proposed;
        }

        if ((handle === "nw" || handle === "ne" || handle === "sw" || handle === "se") && !ev.shiftKey && baseW > 0 && baseH > 0) {
          const scale = Math.max(nextW / baseW, nextH / baseH);
          const lockedW = Math.max(MIN_SIZE_PX, Math.round(baseW * scale));
          const lockedH = Math.max(MIN_SIZE_PX, Math.round(baseH * scale));
          if (handle.includes("w")) nextLeft = Math.max(0, baseLeft + (baseW - lockedW));
          if (handle.includes("n")) nextTop = Math.max(0, baseTop + (baseH - lockedH));
          nextW = lockedW;
          nextH = lockedH;
        }

        onChangeFrame({
          left: Math.round(nextLeft),
          top: Math.round(nextTop),
          width: Math.round(nextW),
          height: Math.round(nextH),
        });
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [left, top, width, height, onSelect, onChangeFrame],
  );

  return (
    <div
      data-testid={testId}
      data-selected={selected ? "true" : undefined}
      aria-label={label}
      onPointerDown={startMove}
      style={{
        position: "absolute",
        left: `${left}px`,
        top: `${top}px`,
        width: `${width}px`,
        height: `${height}px`,
        cursor: dragging ? "grabbing" : "grab",
      }}
      className={cn(
        "pointer-events-auto select-none outline-none",
        selected
          ? "ring-2 ring-[var(--brand)] z-[15]"
          : "hover:ring-1 hover:ring-[var(--brand)]/60",
      )}
    >
      {children}
      {selected &&
        HANDLES.map((h) => (
          <div
            key={h.pos}
            data-resize-handle={h.pos}
            onPointerDown={(e) => startResize(h.pos, e)}
            style={{
              position: "absolute",
              left: `calc(${h.x * 100}% - 4px)`,
              top: `calc(${h.y * 100}% - 4px)`,
              width: "8px",
              height: "8px",
              cursor: h.cursor,
            }}
            className="rounded-xs bg-white border border-[var(--brand)] shadow-xs z-20"
          />
        ))}
    </div>
  );
});
