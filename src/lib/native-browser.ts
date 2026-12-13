"use client";

import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "@/lib/tauri";
import { apiPost } from "@/lib/api-client";

/**
 * Native browser pane client (Windows/WebView2): Tauri child-webview
 * commands + the server-side CDP bind that lets the agent drive the exact
 * page the user sees. Every helper degrades to a no-op/false outside Tauri
 * so the screencast renderer remains the universal fallback.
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

export async function getNativeCapabilities(): Promise<NativeCapabilities | null> {
  if (!isTauri()) return null;
  try {
    return await invoke<NativeCapabilities>("browser_native_capabilities");
  } catch {
    return null;
  }
}

export async function createNativeWebview(
  label: string,
  url: string,
  bounds: NativeBounds,
): Promise<{ created: boolean } | null> {
  if (!isTauri()) return null;
  try {
    const created = await invoke<boolean>("browser_webview_create", {
      label,
      url,
      x: bounds.x,
      y: bounds.y,
      w: Math.max(1, bounds.w),
      h: Math.max(1, bounds.h),
    });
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
    await invoke("browser_webview_set_bounds", {
      label,
      x: bounds.x,
      y: bounds.y,
      w: bounds.w,
      h: bounds.h,
      visible: bounds.visible,
    });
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
      const res = await fetch("/api/browser/native", {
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
  for (const t of after) {
    if (!beforeIds.has(t.id) && !isMainWindowTarget(t)) push(t);
  }
  if (ordered.length === 0 && opts?.preferredUrl) {
    for (const t of after) {
      if (!isMainWindowTarget(t) && t.url === opts.preferredUrl) push(t);
    }
  }
  // No generic any-page fallback: claiming an arbitrary target could steal
  // another pane's just-created page before its owner binds it.
  return ordered;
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
