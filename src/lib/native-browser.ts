"use client";

import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "@/lib/tauri";
import { apiPost } from "@/lib/api-client";
import { fetchWithInstanceToken } from "@/lib/instance-token";

/**
 * Native browser pane client (Windows/WebView2): Tauri child-webview
 * commands + the server-side CDP bind that lets the agent drive the exact
 * page the user sees. Every helper degrades to a no-op/false outside Tauri.
 */

export interface NativeCapabilities {
  supported: boolean;
  cdpPort: number | null;
}

export interface NativeCdpTarget {
  id: string;
  type: string;
  url: string;
}

export interface NativeBounds {
  x: number;
  y: number;
  w: number;
  h: number;
  visible: boolean;
  /** Physical overlay rects the pane must stay clear of (window-region holes). */
  clips?: NativeClipRect[];
  /** When false, disables direct user input on the child HWND while keeping live paint & CDP active. */
  interactive?: boolean;
}

export interface NativeClipRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const LABEL_PREFIX = "hermos-browser-";

/** Short stable hash so session keys differing only by punctuation stay unique. */
function shortKeyHash(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16).padStart(8, "0").slice(0, 6);
}

/** Deterministic Tauri label for a browser session's child webview. */
export function nativeWebviewLabel(sessionKey?: string | null): string {
  const clean = (sessionKey?.trim() || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${LABEL_PREFIX}${clean.slice(0, 56)}-${shortKeyHash(sessionKey?.trim() || "default")}`;
}

/**
 * Convert a CSS-pixel placeholder rect to physical child-webview bounds.
 * Invisible when the panel is collapsed/hidden or an overlay covers it.
 */
export function computeNativeBounds(
  rect: { left: number; top: number; width: number; height: number },
  scaleFactor: number,
  visible: boolean,
): NativeBounds {
  const sf = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const x = Math.round(rect.left * sf);
  const y = Math.round(rect.top * sf);
  const w = Math.max(0, Math.round(rect.width * sf));
  const h = Math.max(0, Math.round(rect.height * sf));
  if (!visible || w < 2 || h < 2) {
    return { x, y, w: 0, h: 0, visible: false };
  }
  return { x, y, w, h, visible: true };
}

/**
 * Exact physical rect for a window-region hole. Rounds each edge to the
 * nearest physical pixel: outward rounding systematically exposes up to a
 * full pixel of panel background around the overlay, which reads as a
 * rectangular frame on light pages. Overlay borders are a physical pixel
 * or more at supported scale factors, so nearest-edge error (<= 0.5px)
 * never visibly shaves them.
 */
export function computeNativeClipBounds(
  rect: { left: number; top: number; width: number; height: number },
  scaleFactor: number,
): NativeClipRect {
  const sf = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const x = Math.round(rect.left * sf);
  const y = Math.round(rect.top * sf);
  const right = Math.round((rect.left + rect.width) * sf);
  const bottom = Math.round((rect.top + rect.height) * sf);
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
}

export interface FittedFrameDims {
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

/** Clamped devicePixelRatio used for 1:1 HiDPI sizing (legacy panel logic). */
export function getNormalizedDevicePixelRatio(): number {
  if (typeof window === "undefined") return 1;
  const raw = window.devicePixelRatio;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 1;
  return Math.min(3, Math.max(1, Number(raw.toFixed(2))));
}

/**
 * Snap CSS viewport dimensions to integer multiples that yield whole
 * physical pixels at fractional DPRs (legacy panel logic), so the pane
 * rasterizes 1:1 without fractional resampling blur.
 */
export function snapViewportForDpr(
  rawWidth: number,
  rawHeight: number,
  dpr: number,
): { width: number; height: number; deviceScaleFactor: number } {
  const normalizedDpr = Math.min(3, Math.max(1, Number((dpr || 1).toFixed(2))));
  const clampedW = Math.max(240, Math.min(3840, Math.floor(rawWidth)));
  const clampedH = Math.max(200, Math.min(2160, Math.floor(rawHeight)));
  const scaledHundredths = Math.round(normalizedDpr * 100);
  const step = 100 / gcd(scaledHundredths, 100);
  if (step > 1 && step <= 16) {
    return {
      width: Math.max(240, Math.floor(clampedW / step) * step),
      height: Math.max(200, Math.floor(clampedH / step) * step),
      deviceScaleFactor: normalizedDpr,
    };
  }
  return { width: clampedW, height: clampedH, deviceScaleFactor: normalizedDpr };
}

/** Legacy fitted-size logic: exact device size when it fits, else proportional scale-down. */
export function computeFittedViewportDimensions(
  frameDims: FittedFrameDims,
  outerSize: { width: number; height: number } | null,
  dpr = 1,
): { width: number; height: number } {
  const dw = Math.max(1, frameDims.deviceWidth);
  const dh = Math.max(1, frameDims.deviceHeight);
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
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
 * Legacy fitted rect: snap the outer box to a DPR-aligned device size,
 * fit it inside the outer box preserving aspect, and center it. This is
 * the exact box the old canvas viewport occupied; the native pane must
 * land in the same box or it visibly overflows/misaligns.
 */
export function computeFittedNativeRect(
  outer: { left: number; top: number; width: number; height: number },
  dpr: number,
): { left: number; top: number; width: number; height: number } {
  const measured = snapViewportForDpr(outer.width, outer.height, dpr);
  const fitted = computeFittedViewportDimensions(
    {
      deviceWidth: measured.width,
      deviceHeight: measured.height,
      pixelWidth: measured.width * dpr,
      pixelHeight: measured.height * dpr,
    },
    { width: outer.width, height: outer.height },
    dpr,
  );
  return {
    left: outer.left + (outer.width - fitted.width) / 2,
    top: outer.top + (outer.height - fitted.height) / 2,
    width: fitted.width,
    height: fitted.height,
  };
}

export async function getNativeCapabilities(): Promise<NativeCapabilities | null> {
  if (!isTauri()) return null;
  try {
    return await invoke<NativeCapabilities>("browser_native_capabilities");
  } catch {
    return null;
  }
}

/**
 * Invoke with a hard timeout: a wedged Rust-side dispatch (main-thread
 * stall during creation/bounds churn) must surface as failure through the
 * existing recovery paths instead of hanging the serialized bounds queue
 * (and the pane) forever.
 */
async function invokeWithTimeout<T>(
  cmd: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<T> {
  return Promise.race([
    invoke<T>(cmd, args),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`invoke timeout: ${cmd}`)), timeoutMs),
    ),
  ]) as Promise<T>;
}

export async function createNativeWebview(
  label: string,
  url: string,
  bounds: NativeBounds,
): Promise<{ created: boolean } | null> {
  if (!isTauri()) return null;
  try {
    const created = await invokeWithTimeout<boolean>(
      "browser_webview_create",
      {
        label,
        url,
        x: bounds.x,
        y: bounds.y,
        w: Math.max(1, bounds.w),
        h: Math.max(1, bounds.h),
      },
      15000,
    );
    return { created };
  } catch {
    return null;
  }
}

export async function setNativeWebviewBounds(
  label: string,
  bounds: NativeBounds,
): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    await invokeWithTimeout<void>(
      "browser_webview_set_bounds",
      {
        label,
        x: bounds.x,
        y: bounds.y,
        w: bounds.w,
        h: bounds.h,
        visible: bounds.visible,
        clips: bounds.clips ?? [],
        interactive: bounds.interactive ?? true,
      },
      10000,
    );
    return true;
  } catch {
    return false;
  }
}

export async function navigateNativeWebview(label: string, url: string): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    await invoke("browser_webview_navigate", { label, url });
    return true;
  } catch {
    return false;
  }
}

export async function focusNativeWebview(label: string): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    await invoke("browser_webview_focus", { label });
    return true;
  } catch {
    return false;
  }
}

export async function closeNativeWebview(label: string): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    await invoke("browser_webview_close", { label });
    return true;
  } catch {
    return false;
  }
}

export interface NativeNavPayload {
  label: string;
  url: string;
}

/** Subscribe to child-webview navigation events (label-filtered by caller). */
export async function onNativeWebviewNav(
  handler: (payload: NativeNavPayload) => void,
): Promise<(() => void) | null> {
  return listenNativeWebviewEvent("hermos-browser-nav", handler);
}

/** Subscribe to popup requests (target=_blank/window.open) from a pane. */
export async function onNativeWebviewPopup(
  handler: (payload: NativeNavPayload) => void,
): Promise<(() => void) | null> {
  return listenNativeWebviewEvent("hermos-browser-popup", handler);
}

async function listenNativeWebviewEvent(
  eventName: string,
  handler: (payload: NativeNavPayload) => void,
): Promise<(() => void) | null> {
  if (!isTauri()) return null;
  try {
    const { listen } = await import("@tauri-apps/api/event");
    return await listen<NativeNavPayload>(eventName, (event) => {
      if (event.payload && typeof event.payload.url === "string") {
        handler(event.payload);
      }
    });
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Server-side CDP binding (agent attach to the visible page)
 * ------------------------------------------------------------------ */

async function postNativeAction<T>(body: Record<string, unknown>): Promise<T | null> {
  try {
    return await apiPost<T>("/api/browser/native", body);
  } catch {
    return null;
  }
}

export async function fetchNativeTargets(
  sessionKey?: string | null,
  cdpPort?: number | null,
): Promise<NativeCdpTarget[]> {
  const res = await postNativeAction<{ targets?: NativeCdpTarget[] }>({
    action: "targets",
    ...(sessionKey ? { sessionKey } : {}),
    ...(cdpPort ? { cdpPort } : {}),
  });
  return Array.isArray(res?.targets) ? res.targets : [];
}

function withScope(body: Record<string, unknown>, sessionKey?: string | null) {
  return sessionKey ? { ...body, sessionKey } : body;
}

export async function bindNativeSession(
  sessionKey: string | undefined | null,
  targetId: string,
  cdpPort?: number | null,
): Promise<boolean> {
  const res = await postNativeAction<{ attached?: boolean }>(
    withScope({ action: "bind", targetId, ...(cdpPort ? { cdpPort } : {}) }, sessionKey),
  );
  return res?.attached === true;
}

export async function unbindNativeSession(
  sessionKey: string | undefined | null,
  opts?: { keepalive?: boolean },
): Promise<boolean> {
  if (opts?.keepalive && typeof fetch === "function") {
    try {
      const res = await fetchWithInstanceToken("/api/browser/native", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        credentials: "include",
        keepalive: true,
        body: JSON.stringify(withScope({ action: "unbind" }, sessionKey)),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
  const res = await postNativeAction<{ attached?: boolean }>(
    withScope({ action: "unbind" }, sessionKey),
  );
  return res?.attached === false;
}

export async function syncNativeUrl(
  sessionKey: string | undefined | null,
  url: string,
): Promise<void> {
  await postNativeAction(withScope({ action: "url", url }, sessionKey));
}

/** The IDE shell page itself (loopback URL carrying the `?v=` version tag). */
export function isMainWindowTarget(target: NativeCdpTarget): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/.*\?v=/.test(target.url);
}

/**
 * Ordered bind candidates after creating a child webview: the server's
 * previously bound target first (idempotent remount), then newly appeared
 * targets (snapshot-diff), then any non-shell page whose URL matches the
 * desired start URL. Empty when nothing bindable is visible yet.
 */
export function pickNativeBindCandidates(
  before: NativeCdpTarget[],
  after: NativeCdpTarget[],
  opts?: { preferredTargetId?: string | null; preferredUrl?: string | null },
): NativeCdpTarget[] {
  const beforeIds = new Set(before.map((t) => t.id));
  const ordered: NativeCdpTarget[] = [];
  const seen = new Set<string>();
  const push = (t: NativeCdpTarget) => {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      ordered.push(t);
    }
  };
  if (opts?.preferredTargetId) {
    for (const t of after) {
      if (t.id === opts.preferredTargetId && !isMainWindowTarget(t)) push(t);
    }
  }
  const fresh = after.filter((t) => !beforeIds.has(t.id) && !isMainWindowTarget(t));
  // When multiple panes mount in parallel, match the newly created target
  // whose URL corresponds to this pane before falling back to any new target.
  if (opts?.preferredUrl) {
    for (const t of fresh) {
      if (urlsEquivalent(t.url, opts.preferredUrl)) push(t);
    }
  }
  for (const t of fresh) {
    push(t);
  }
  if (ordered.length === 0 && opts?.preferredUrl) {
    for (const t of after) {
      if (!isMainWindowTarget(t) && urlsEquivalent(t.url, opts.preferredUrl)) push(t);
    }
  }
  // No generic any-page fallback: claiming an arbitrary target could steal
  // another pane's just-created page before its owner binds it.
  return ordered;
}

/**
 * URL equality tolerant of redirect normalization (`https://google.com`
 * vs `https://www.google.com/`, trailing slash): bind candidates must
 * match the pane the user actually sees after redirects settle.
 */
export function urlsEquivalent(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    const host = (u: URL) => u.hostname.replace(/^www\./, "");
    const path = (u: URL) => (u.pathname === "/" ? "" : u.pathname);
    return (
      ua.protocol === ub.protocol &&
      host(ua) === host(ub) &&
      path(ua) === path(ub) &&
      ua.search === ub.search
    );
  } catch {
    return a === b;
  }
}

export interface NativeServerCapabilities {
  cdpPort: number | null;
  attached: boolean;
  targetId: string | null;
}

export async function fetchNativeServerCapabilities(
  sessionKey?: string | null,
): Promise<NativeServerCapabilities | null> {
  return postNativeAction<NativeServerCapabilities>(
    withScope({ action: "capabilities" }, sessionKey),
  );
}
