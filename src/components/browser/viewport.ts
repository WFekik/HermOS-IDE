"use client";

import type { BrowserViewportConfig } from "@/components/browser/types";

export interface StreamFrameDims {
  deviceWidth: number;
  deviceHeight: number;
  pixelWidth?: number;
  pixelHeight?: number;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

/**
 * Returns the clamped devicePixelRatio used for 1:1 HiDPI canvas and backend sync.
 */
export function getNormalizedDevicePixelRatio(): number {
  if (typeof window === "undefined") return 1;
  const raw = window.devicePixelRatio;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 1;
  return Math.min(3, Math.max(1, Number(raw.toFixed(2))));
}

/**
 * Snaps CSS viewport dimensions to integer multiples that yield whole physical pixels
 * at fractional DPRs (e.g. 1.25 -> multiple of 4px, 1.5 -> multiple of 2px) so
 * Chromium screencast bitmaps align 1:1 with screen pixels without fractional blur.
 */
export function snapViewportForDpr(
  rawWidth: number,
  rawHeight: number,
  dpr: number,
): BrowserViewportConfig {
  const normalizedDpr = Math.min(3, Math.max(1, Number((dpr || 1).toFixed(2))));
  const clampedW = Math.max(240, Math.min(1920, Math.floor(rawWidth)));
  const clampedH = Math.max(200, Math.min(1440, Math.floor(rawHeight)));
  const scaledHundredths = Math.round(normalizedDpr * 100);
  const step = 100 / gcd(scaledHundredths, 100);
  if (step > 1 && step <= 16) {
    return {
      width: Math.max(240, Math.floor(clampedW / step) * step),
      height: Math.max(200, Math.floor(clampedH / step) * step),
      deviceScaleFactor: normalizedDpr,
    };
  }
  return {
    width: clampedW,
    height: clampedH,
    deviceScaleFactor: normalizedDpr,
  };
}

/**
 * Fits a remote browser frame into the outer panel while preserving its exact aspect ratio
 * and avoiding fractional scaling when the container is large enough for a 1:1 pixel match.
 */
export function computeFittedViewportDimensions(
  frameDims: {
    deviceWidth: number;
    deviceHeight: number;
    pixelWidth?: number;
    pixelHeight?: number;
  },
  outerSize: { width: number; height: number } | null,
  dpr = 1,
): { width: number; height: number } {
  const dw = Math.max(1, frameDims.deviceWidth);
  const dh = Math.max(1, frameDims.deviceHeight);
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;

  // When exact bitmap pixel dims are available at native DPR, derive CSS box from
  // pixelDims / dpr so physical pixels map 1:1 even if Chromium rounded by 1px.
  let nativeW = dw;
  let nativeH = dh;
  if (
    typeof frameDims.pixelWidth === "number" &&
    typeof frameDims.pixelHeight === "number" &&
    frameDims.pixelWidth > 0 &&
    frameDims.pixelHeight > 0
  ) {
    const exactCssW = frameDims.pixelWidth / safeDpr;
    const exactCssH = frameDims.pixelHeight / safeDpr;
    if (Math.abs(exactCssW - dw) <= 1.5 && Math.abs(exactCssH - dh) <= 1.5) {
      nativeW = Number(exactCssW.toFixed(4));
      nativeH = Number(exactCssH.toFixed(4));
    }
  }

  if (!outerSize || outerSize.width <= 0 || outerSize.height <= 0) {
    return { width: nativeW, height: nativeH };
  }
  if (outerSize.width + 0.01 >= nativeW && outerSize.height + 0.01 >= nativeH) {
    return { width: nativeW, height: nativeH };
  }
  const scale = Math.min(outerSize.width / dw, outerSize.height / dh);
  return {
    width: Math.max(1, Math.floor(dw * scale)),
    height: Math.max(1, Math.floor(dh * scale)),
  };
}

/**
 * Returns true when the decoded bitmap's pixel dimensions match the canvas's physical
 * screen footprint 1:1 (allowing sub-pixel CSS layout tolerance < 0.75px).
 */
export function isCanvasOneToOne(
  bitmap: { width: number; height: number },
  cssSize: { width: number; height: number },
  dpr: number,
): boolean {
  if (
    bitmap.width <= 0 ||
    bitmap.height <= 0 ||
    cssSize.width <= 0 ||
    cssSize.height <= 0 ||
    !Number.isFinite(dpr) ||
    dpr <= 0
  ) {
    return false;
  }
  // Sub-pixel rounding at fractional DPRs can leave up to ~1px of drift even
  // when the bitmap is still 1:1; a tighter cutoff flips smoothing off/on
  // between frames and produces visible grain.
  return (
    Math.abs(bitmap.width - cssSize.width * dpr) <= 1 &&
    Math.abs(bitmap.height - cssSize.height * dpr) <= 1
  );
}

/**
 * Maps a client pointer coordinate inside the rendered canvas/img box (accounting for
 * any object-contain letterboxing) into remote device CSS coordinates.
 */
export function projectClientPointToDevice(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  deviceDims: { deviceWidth: number; deviceHeight: number },
): { x: number; y: number } {
  const w = Math.max(1, deviceDims.deviceWidth);
  const h = Math.max(1, deviceDims.deviceHeight);
  if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };

  const targetAspect = w / h;
  const boxAspect = rect.width / rect.height;
  let renderW = rect.width;
  let renderH = rect.height;
  let offsetX = 0;
  let offsetY = 0;
  if (boxAspect > targetAspect) {
    renderW = rect.height * targetAspect;
    offsetX = (rect.width - renderW) / 2;
  } else if (boxAspect < targetAspect) {
    renderH = rect.width / targetAspect;
    offsetY = (rect.height - renderH) / 2;
  }

  const relX = (clientX - (rect.left + offsetX)) / renderW;
  const relY = (clientY - (rect.top + offsetY)) / renderH;
  return {
    x: Math.max(0, Math.min(w, Math.round(relX * w))),
    y: Math.max(0, Math.min(h, Math.round(relY * h))),
  };
}

/**
 * Normalizes DOM WheelEvent deltas across pixel (0), line (1), and page (2) modes.
 */
export function normalizeWheelDelta(
  deltaX: number,
  deltaY: number,
  deltaMode: number,
  pageHeight: number,
): { deltaX: number; deltaY: number } {
  let factor = 1;
  if (deltaMode === 1) {
    factor = 33;
  } else if (deltaMode === 2) {
    factor = Math.max(200, Math.round(pageHeight * 0.85));
  }
  return {
    deltaX: Number((deltaX * factor).toFixed(2)),
    deltaY: Number((deltaY * factor).toFixed(2)),
  };
}

export function isLoopbackClientHost(): boolean {
  if (typeof window === "undefined" || typeof WebSocket === "undefined") return false;
  const proto = window.location.protocol.toLowerCase();
  if (proto === "tauri:" || proto === "file:" || proto === "app:") {
    return true;
  }
  const host = window.location.hostname.toLowerCase();
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "tauri.localhost"
  );
}

export function isLoopbackWsUrl(wsUrl: string | null | undefined): wsUrl is string {
  if (!wsUrl || typeof wsUrl !== "string") return false;
  return (
    wsUrl.startsWith("ws://127.0.0.1:") ||
    wsUrl.startsWith("ws://localhost:") ||
    wsUrl.startsWith("ws://[::1]:")
  );
}

const ALLOWED_CURSORS = new Set([
  "auto",
  "default",
  "none",
  "context-menu",
  "help",
  "pointer",
  "progress",
  "wait",
  "cell",
  "crosshair",
  "text",
  "vertical-text",
  "alias",
  "copy",
  "move",
  "no-drop",
  "not-allowed",
  "grab",
  "grabbing",
  "e-resize",
  "n-resize",
  "ne-resize",
  "nw-resize",
  "s-resize",
  "se-resize",
  "sw-resize",
  "w-resize",
  "ew-resize",
  "ns-resize",
  "nesw-resize",
  "nwse-resize",
  "col-resize",
  "row-resize",
  "all-scroll",
  "zoom-in",
  "zoom-out",
]);

export function sanitizeRemoteCursor(cursor: unknown): string {
  if (typeof cursor !== "string") return "default";
  const normalized = cursor.trim().toLowerCase();
  return ALLOWED_CURSORS.has(normalized) ? normalized : "default";
}
