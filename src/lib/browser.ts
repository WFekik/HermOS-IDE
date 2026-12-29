import { ChildProcess, execFile, spawn } from "child_process";
import { accessSync, chmodSync, constants, existsSync, readdirSync, readFileSync, watch, type FSWatcher } from "fs";
import { mkdir, readFile, writeFile, unlink, readdir, stat, lstat, realpath, copyFile, rename } from "fs/promises";
import path from "path";
import os from "os";
import { randomUUID } from "crypto";
import { SCREENSHOT_DIR, APP_DATA_DIR, safeUserId } from "@/lib/paths";
import { checkUrlHost } from "@/lib/ssrf";
import { classifyBrowserTrust, type BrowserTrustTier } from "@/lib/browser-trust";
import { isBrowserInternalPageUrl } from "@/lib/browser-targets";
import {
  buildAckPickerScript,
  buildPollPickerScript,
  buildStartPickerScript,
  buildStopPickerScript,
  sanitizePickerPollPayload,
  type BrowserPickerPollResult,
} from "@/lib/browser-picker";
import { EventEmitter } from "events";

const browserGlobal = globalThis as typeof globalThis & {
  __hermosBrowserEvents?: EventEmitter;
  __hermosBrowserSessions?: Map<string, BrowserSession>;
  __hermosBrowserStateSeq?: number;
  __hermosBrowserViewports?: Map<string, { width: number; height: number; deviceScaleFactor?: number }>;
  __hermosBrowserViewportSeqs?: Map<string, number>;
  __hermosBrowserDprs?: Map<string, number>;
  __hermosBrowserLastCursor?: Map<string, { x: number; y: number }>;
  __hermosBrowserCursorIdleTimers?: Map<string, ReturnType<typeof setTimeout>>;
  __hermosBrowserNativeBindings?: Map<
    string,
    { targetId: string; port: number; url: string; verifiedAt: number }
  >;
  __hermosBrowserNativeGhost?: Map<string, { at: number; x: number; y: number }>;
  __hermosBrowserNativePinned?: Set<string>;
  __hermosBrowserDownloads?: Map<string, BrowserDownloadItem[]>;
  __hermosBrowserDownloadsLoaded?: boolean;
  __hermosBrowserDownloadWatcher?: FSWatcher | null;
  __hermosBrowserDownloadBaseline?: Set<string>;
  __hermosBrowserDownloadTimers?: Map<string, ReturnType<typeof setTimeout>>;
  __hermosBrowserDownloadEmitted?: Map<string, number>;
  __hermosBrowserCliChains?: Map<string, Promise<unknown>>;
  __hermosBrowserNativeBindGates?: Map<string, Promise<void>>;
  __hermosBrowserControls?: Map<string, BrowserControlState>;
  __hermosBrowserActiveCliChildren?: Map<string, Set<ChildProcess>>;
  __hermosBrowserStoppedKeys?: Set<string>;
  __hermosBrowserGuardTiers?: Map<string, "public" | "local">;
  __hermosBrowserInFlightNavs?: Map<string, number>;
  __hermosBrowserNavGenerations?: Map<string, number>;
  __hermosBrowserCliCmdCache?: { cmd: string; prefixArgs: string[] } | null;
  __hermosBrowserRuntimeExecCache?: {
    envExec: string;
    value: { executablePath: string | null; source: BrowserRuntimeSource };
    at: number;
  } | null;
  __hermosBrowserCreatedDirs?: Set<string>;
  __hermosBrowserEphemeralProfiles?: Set<string>;
  __hermosBrowserExecOverrides?: Map<string, string>;
};

// Shared across Next.js route chunks via globalThis so SSE/stream/input routes see one live state.
export const browserEvents: EventEmitter =
  browserGlobal.__hermosBrowserEvents ??
  (() => {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(100);
    browserGlobal.__hermosBrowserEvents = emitter;
    return emitter;
  })();

export type BrowserActorSource = "user" | "agent" | "subagent";

export interface BrowserActivityEvent {
  sessionKey: string;
  /** User-facing scope (`conv:<id>` / `sa:<id>`) used for dock tabs and locking. */
  scopeKey?: string;
  /** Identifies one agent/subagent run; steps reset when it changes. */
  runId?: string;
  active: boolean;
  source: BrowserActorSource;
  tool?: string;
  url?: string;
  conversationId?: string;
  parentConversationId?: string;
}

export type BrowserDownloadState = "completed" | "in_progress" | "failed";

export interface BrowserDownloadItem {
  fileName: string;
  filePath: string;
  downloadsDir: string;
  sizeBytes: number;
  modifiedAt: number;
  url?: string;
  state?: BrowserDownloadState;
}

export interface BrowserScrollMetrics {
  x: number;
  y: number;
  maxX: number;
  maxY: number;
  viewportWidth: number;
  viewportHeight: number;
}

export type BrowserCursorAction =
  | "move"
  | "click"
  | "type"
  | "scroll"
  | "press"
  | "hover"
  | "select"
  | "idle";

export interface BrowserCursorEvent {
  sessionKey: string;
  action: BrowserCursorAction;
  x: number;
  y: number;
  width?: number;
  height?: number;
  deltaX?: number;
  deltaY?: number;
  direction?: "up" | "down" | "left" | "right";
  label?: string;
  ts: number;
}

const DEFAULT_VIEWPORT_SIZE = { width: 1280, height: 800 };
const CURSOR_IDLE_TIMEOUT_MS = 2600;
const BOX_LOOKUP_TIMEOUT_MS = 450;

const viewportBySession: Map<string, { width: number; height: number; deviceScaleFactor?: number }> =
  browserGlobal.__hermosBrowserViewports ??
  (() => {
    const map = new Map<string, { width: number; height: number; deviceScaleFactor?: number }>();
    browserGlobal.__hermosBrowserViewports = map;
    return map;
  })();

const viewportSeqBySession: Map<string, number> =
  browserGlobal.__hermosBrowserViewportSeqs ??
  (() => {
    const map = new Map<string, number>();
    browserGlobal.__hermosBrowserViewportSeqs = map;
    return map;
  })();

const dprBySession: Map<string, number> =
  browserGlobal.__hermosBrowserDprs ??
  (() => {
    const map = new Map<string, number>();
    browserGlobal.__hermosBrowserDprs = map;
    return map;
  })();

interface NativeBinding {
  targetId: string;
  port: number;
  url: string;
  verifiedAt: number;
}

/** Native-pane bindings: sessionKey -> WebView2 CDP target + port it is pinned to. */
const nativeBindings: Map<string, NativeBinding> =
  browserGlobal.__hermosBrowserNativeBindings ??
  (() => {
    const map = new Map<string, NativeBinding>();
    browserGlobal.__hermosBrowserNativeBindings = map;
    return map;
  })();

const nativeCursorGhostState: Map<string, { at: number; x: number; y: number }> =
  browserGlobal.__hermosBrowserNativeGhost ??
  (() => {
    const map = new Map<string, { at: number; x: number; y: number }>();
    browserGlobal.__hermosBrowserNativeGhost = map;
    return map;
  })();

/** Sessions whose agent-browser daemon has completed the tab+pin attach. */
const nativePinnedKeys: Set<string> =
  browserGlobal.__hermosBrowserNativePinned ??
  (() => {
    const set = new Set<string>();
    browserGlobal.__hermosBrowserNativePinned = set;
    return set;
  })();

/** In-flight pane binds: an open must never decide it is sessionless first. */
const nativeBindGates: Map<string, Promise<void>> =
  browserGlobal.__hermosBrowserNativeBindGates ??
  (() => {
    const map = new Map<string, Promise<void>>();
    browserGlobal.__hermosBrowserNativeBindGates = map;
    return map;
  })();

const guardTierBySession: Map<string, "public" | "local"> =
  browserGlobal.__hermosBrowserGuardTiers ??
  (() => {
    const map = new Map<string, "public" | "local">();
    browserGlobal.__hermosBrowserGuardTiers = map;
    return map;
  })();

const inFlightNavBySession: Map<string, number> =
  browserGlobal.__hermosBrowserInFlightNavs ??
  (() => {
    const map = new Map<string, number>();
    browserGlobal.__hermosBrowserInFlightNavs = map;
    return map;
  })();

const navGenerationBySession: Map<string, number> =
  browserGlobal.__hermosBrowserNavGenerations ??
  (() => {
    const map = new Map<string, number>();
    browserGlobal.__hermosBrowserNavGenerations = map;
    return map;
  })();

function bumpNavGeneration(key: string): number {
  const next = ((navGenerationBySession.get(key) ?? 0) + 1) % Number.MAX_SAFE_INTEGER;
  navGenerationBySession.set(key, next);
  return next;
}

function beginInFlightNav(key: string): void {
  inFlightNavBySession.set(key, (inFlightNavBySession.get(key) ?? 0) + 1);
}

function endInFlightNav(key: string): void {
  const next = (inFlightNavBySession.get(key) ?? 0) - 1;
  if (next <= 0) inFlightNavBySession.delete(key);
  else inFlightNavBySession.set(key, next);
}

const createdDirsCache: Set<string> =
  browserGlobal.__hermosBrowserCreatedDirs ??
  (() => {
    const set = new Set<string>();
    browserGlobal.__hermosBrowserCreatedDirs = set;
    return set;
  })();

/** Sessions forced onto an ephemeral profile after a locked/crashed profile exit. */
const ephemeralProfileSessions: Set<string> =
  browserGlobal.__hermosBrowserEphemeralProfiles ??
  (() => {
    const set = new Set<string>();
    browserGlobal.__hermosBrowserEphemeralProfiles = set;
    return set;
  })();

/** Per-session executable override when the default Chromium binary exited early. */
const executableOverrideBySession: Map<string, string> =
  browserGlobal.__hermosBrowserExecOverrides ??
  (() => {
    const map = new Map<string, string>();
    browserGlobal.__hermosBrowserExecOverrides = map;
    return map;
  })();

const PROFILE_LOCK_FILES = [
  "SingletonLock",
  "SingletonCookie",
  "SingletonSocket",
  "lockfile",
  "DevToolsActivePort",
] as const;

async function cleanupStaleProfileLocks(profileDir: string): Promise<void> {
  for (const name of PROFILE_LOCK_FILES) {
    try {
      await unlink(path.join(profileDir, name));
    } catch {
      /* file absent or still held by a live orphan process */
    }
  }
}

function isBrowserLaunchCrashError(error: string | undefined): boolean {
  return (
    !!error &&
    /Chrome exited early|exited before providing DevTools URL|without writing DevToolsActivePort|Failed to create temp profile|ProcessSingleton|profile appears to be in use|SingletonLock/i.test(
      error,
    )
  );
}

async function ensureDirCached(dir: string): Promise<boolean> {
  if (createdDirsCache.has(dir)) return true;
  try {
    await mkdir(dir, { recursive: true });
    createdDirsCache.add(dir);
    return true;
  } catch {
    return false;
  }
}

async function waitForNativeBind(key: string): Promise<void> {
  for (;;) {
    const gate = nativeBindGates.get(key);
    if (!gate) return;
    await gate;
    if (nativeBindGates.get(key) === gate) return;
  }
}

export function parseNativeCdpPort(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/** Loopback WebView2 CDP port injected by the Tauri shell (Windows only). */
export function getNativeCdpPort(): number | null {
  return parseNativeCdpPort(process.env.HERMOS_WEBVIEW_CDP_PORT);
}

export function isNativeAttached(sessionKey = "default"): boolean {
  return nativeBindings.has(getCleanSessionKey(sessionKey));
}

export function getNativeBindingTargetId(sessionKey = "default"): string | null {
  return nativeBindings.get(getCleanSessionKey(sessionKey))?.targetId ?? null;
}

export function getNativeBindingPort(sessionKey = "default"): number | null {
  return nativeBindings.get(getCleanSessionKey(sessionKey))?.port ?? null;
}

function clearNativeBinding(key: string): void {
  nativeBindings.delete(key);
  nativePinnedKeys.delete(key);
  nativeCursorGhostState.delete(key);
}

/** Clear only if the binding is still the one the caller captured. */
function clearNativeBindingIf(key: string, expected: NativeBinding): void {
  if (nativeBindings.get(key) === expected) clearNativeBinding(key);
}

export function getSessionLaunchDpr(sessionKey = "default"): number {
  return dprBySession.get(getCleanSessionKey(sessionKey)) ?? 2;
}

const lastCursorBySession: Map<string, { x: number; y: number }> =
  browserGlobal.__hermosBrowserLastCursor ??
  (() => {
    const map = new Map<string, { x: number; y: number }>();
    browserGlobal.__hermosBrowserLastCursor = map;
    return map;
  })();

const cursorIdleTimers: Map<string, ReturnType<typeof setTimeout>> =
  browserGlobal.__hermosBrowserCursorIdleTimers ??
  (() => {
    const map = new Map<string, ReturnType<typeof setTimeout>>();
    browserGlobal.__hermosBrowserCursorIdleTimers = map;
    return map;
  })();

function clearCursorIdleTimer(key: string): void {
  const existing = cursorIdleTimers.get(key);
  if (existing !== undefined) {
    clearTimeout(existing);
    cursorIdleTimers.delete(key);
  }
}

function getFallbackCursorCoords(key: string): { x: number; y: number } {
  const last = lastCursorBySession.get(key);
  if (last) return { ...last };
  const vp = viewportBySession.get(key) ?? DEFAULT_VIEWPORT_SIZE;
  return {
    x: Math.round(vp.width / 2),
    y: Math.round(vp.height / 2),
  };
}

function scheduleCursorIdle(key: string): void {
  clearCursorIdleTimer(key);
  const timer = setTimeout(() => {
    cursorIdleTimers.delete(key);
    const coords = getFallbackCursorCoords(key);
    emitBrowserCursor(key, { action: "idle", x: coords.x, y: coords.y });
  }, CURSOR_IDLE_TIMEOUT_MS);
  if (typeof timer.unref === "function") timer.unref();
  cursorIdleTimers.set(key, timer);
}

export function emitBrowserCursor(
  sessionKey: string,
  event: Omit<BrowserCursorEvent, "sessionKey" | "ts"> & { ts?: number },
): void {
  const key = getCleanSessionKey(sessionKey);
  clearCursorIdleTimer(key);
  const ts = typeof event.ts === "number" && Number.isFinite(event.ts) ? event.ts : Date.now();
  const payload: BrowserCursorEvent = {
    sessionKey: key,
    action: event.action,
    x: Number.isFinite(event.x) ? Math.round(event.x) : 0,
    y: Number.isFinite(event.y) ? Math.round(event.y) : 0,
    ...(typeof event.width === "number" && Number.isFinite(event.width)
      ? { width: Math.max(0, Math.round(event.width)) }
      : {}),
    ...(typeof event.height === "number" && Number.isFinite(event.height)
      ? { height: Math.max(0, Math.round(event.height)) }
      : {}),
    ...(typeof event.deltaX === "number" && Number.isFinite(event.deltaX)
      ? { deltaX: Math.round(event.deltaX) }
      : {}),
    ...(typeof event.deltaY === "number" && Number.isFinite(event.deltaY)
      ? { deltaY: Math.round(event.deltaY) }
      : {}),
    ...(event.direction ? { direction: event.direction } : {}),
    ...(event.label ? { label: event.label.slice(0, 80) } : {}),
    ts,
  };
  if (event.action !== "idle") {
    lastCursorBySession.set(key, { x: payload.x, y: payload.y });
  }
  browserEvents.emit("cursor", payload);
  maybeEmitNativeCursorGhost(key, payload);
}

/**
 * Native panes paint above the DOM, so the panel's cursor overlay can never
 * show the agent's pointer. Instead an injected ghost element inside the
 * page itself tracks agent cursor events (recreated after navigations).
 */

function buildNativeCursorGhostScript(payload: BrowserCursorEvent): string {
  const opacity = payload.action === "idle" ? "0" : "1";
  return `(function(){var el=document.getElementById('__hermos_agent_cursor__');if(!el){el=document.createElement('div');el.id='__hermos_agent_cursor__';el.style.cssText='position:fixed;left:0;top:0;pointer-events:none;z-index:2147483647;will-change:transform;transition:opacity 180ms ease;';el.innerHTML='<svg width="26" height="26" viewBox="0 0 26 26" fill="none"><path d="M5 2 L5 19.5 L9.8 15.8 L12.3 22 L14.9 20.9 L12.4 14.8 L18.5 14.8 Z" fill="#6366f1" stroke="#ffffff" stroke-width="1.7" stroke-linejoin="round"/></svg>';document.documentElement.appendChild(el);}el.style.transform='translate(${payload.x}px,${payload.y}px)';el.style.opacity='${opacity}';})();`;
}

function maybeEmitNativeCursorGhost(key: string, payload: BrowserCursorEvent): void {
  if (!nativeBindings.has(key)) return;
  if (stoppedBrowserKeys.has(key) || inFlightNavBySession.has(key) || cliChains.has(key)) return;
  const now = Date.now();
  const prev = nativeCursorGhostState.get(key);
  const important = payload.action !== "move" && payload.action !== "hover";
  if (
    !important &&
    prev &&
    now - prev.at < 50 &&
    Math.abs(payload.x - prev.x) < 6 &&
    Math.abs(payload.y - prev.y) < 6
  ) {
    return;
  }
  nativeCursorGhostState.set(key, { at: now, x: payload.x, y: payload.y });
  // Direct (unqueued) eval with a short timeout: ghost updates must never
  // stall the serialized agent-action FIFO behind a hung page.
  void runCliOnce(["eval", buildNativeCursorGhostScript(payload)], key, {
    timeoutMs: 3000,
  }).catch(() => {});
}

export function emitBrowserActivity(
  sessionKey: string,
  event: Omit<BrowserActivityEvent, "sessionKey">,
): void {
  browserEvents.emit("activity", {
    sessionKey: getCleanSessionKey(sessionKey),
    ...event,
  });
}

export function emitBrowserDownload(sessionKey: string, file: BrowserDownloadItem): void {
  browserEvents.emit("download", {
    sessionKey: getCleanSessionKey(sessionKey),
    downloadsDir: file.downloadsDir,
    file,
  });
}

export function emitBrowserConsole(sessionKey: string, entry: unknown): void {
  browserEvents.emit("console", {
    sessionKey: getCleanSessionKey(sessionKey),
    entry,
  });
}

/** Shown to the agent after the user stops its browser control mid-run. */
export const BROWSER_STOPPED_MESSAGE =
  "The user stopped agent control of the browser. Do not call browser tools again in this turn; respond to the user instead.";

interface BrowserControlState {
  browserKey: string;
  /** Identifies one agent/subagent run; the panel groups activity steps by it. */
  runId: string;
  stopped: boolean;
  /** True once the agent actually drove the browser in this run. */
  engaged: boolean;
  source: BrowserActorSource;
  tool?: string;
  url?: string;
  conversationId?: string;
  parentConversationId?: string;
}

const browserControls: Map<string, BrowserControlState> =
  browserGlobal.__hermosBrowserControls ??
  (() => {
    const map = new Map<string, BrowserControlState>();
    browserGlobal.__hermosBrowserControls = map;
    return map;
  })();

const activeCliChildren: Map<string, Set<ChildProcess>> =
  browserGlobal.__hermosBrowserActiveCliChildren ??
  (() => {
    const map = new Map<string, Set<ChildProcess>>();
    browserGlobal.__hermosBrowserActiveCliChildren = map;
    return map;
  })();

const stoppedBrowserKeys: Set<string> =
  browserGlobal.__hermosBrowserStoppedKeys ??
  (() => {
    const set = new Set<string>();
    browserGlobal.__hermosBrowserStoppedKeys = set;
    return set;
  })();

function normalizeControlKey(activityKey: string): string {
  return getCleanSessionKey(activityKey);
}

/**
 * Start a new agent/subagent run: browser control is available again and the
 * UI lock starts disengaged. Returns the run id carried by activity events.
 */
export function beginBrowserControlScope(activityKey: string): string {
  const key = normalizeControlKey(activityKey);
  const runId = randomUUID();
  const state = browserControls.get(key);
  if (state) {
    // A previous run that never emitted its end (crash, lost SSE) must not
    // leave the panel locked forever.
    if (state.engaged) {
      emitBrowserActivity(state.browserKey, {
        scopeKey: key,
        runId: state.runId,
        active: false,
        source: state.source,
        tool: state.tool,
        url: state.url,
        conversationId: state.conversationId,
        parentConversationId: state.parentConversationId,
      });
    }
    state.stopped = false;
    state.engaged = false;
    state.runId = runId;
    stoppedBrowserKeys.delete(state.browserKey);
    stoppedBrowserKeys.delete(key);
    return runId;
  }
  stoppedBrowserKeys.delete(key);
  browserControls.set(key, {
    browserKey: key,
    runId,
    stopped: false,
    engaged: false,
    source: "agent",
  });
  return runId;
}

/** Record the browser a run is driving; returns the run id for activity events. */
export function registerBrowserControl(
  activityKey: string,
  browserKey: string,
  meta: Pick<
    BrowserControlState,
    "source" | "tool" | "url" | "conversationId" | "parentConversationId"
  >,
): string {
  const key = normalizeControlKey(activityKey);
  const state = browserControls.get(key);
  if (state) {
    state.browserKey = browserKey;
    state.engaged = true;
    Object.assign(state, meta);
    return state.runId;
  }
  const runId = randomUUID();
  browserControls.set(key, {
    browserKey,
    runId,
    stopped: false,
    engaged: true,
    ...meta,
  });
  return runId;
}

export function isBrowserControlStopped(activityKey: string): boolean {
  const state = browserControls.get(normalizeControlKey(activityKey));
  return Boolean(state?.stopped || (state && stoppedBrowserKeys.has(state.browserKey)));
}

/** True when an agent/subagent run is actively driving this browser session key. */
export function isBrowserSessionControlledByAgent(sessionKey: string): boolean {
  const key = getCleanSessionKey(sessionKey);
  for (const state of browserControls.values()) {
    if (state.engaged && !state.stopped && state.browserKey === key) {
      return true;
    }
  }
  return false;
}

/**
 * End of the run: release the UI lock if the agent engaged the browser. The
 * lock spans the whole run (not each tool call) so the user cannot act on the
 * agent's browser behind its back.
 */
export function endBrowserControlScope(activityKey: string, runId?: string): void {
  const key = normalizeControlKey(activityKey);
  const state = browserControls.get(key);
  if (!state || !state.engaged) return;
  // A superseded run must not unlock the browser of the run that replaced it.
  if (runId && state.runId !== runId) return;
  state.engaged = false;
  emitBrowserActivity(state.browserKey, {
    scopeKey: key,
    runId: state.runId,
    active: false,
    source: state.source,
    tool: state.tool,
    url: state.url,
    conversationId: state.conversationId,
    parentConversationId: state.parentConversationId,
  });
  browserControls.delete(key);
}

/**
 * User-initiated stop: reject further browser tool calls for this scope, kill
 * the CLI process currently driving the session, and release the UI lock.
 */
export function stopBrowserControl(activityKey: string): boolean {
  const key = normalizeControlKey(activityKey);
  const state = browserControls.get(key);
  if (!state) return false;
  state.stopped = true;
  state.engaged = false;
  stoppedBrowserKeys.add(state.browserKey);

  const children = activeCliChildren.get(state.browserKey);
  if (children) {
    for (const child of Array.from(children)) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* process may have exited between the stop request and the kill */
      }
    }
  }

  emitBrowserActivity(state.browserKey, {
    scopeKey: key,
    runId: state.runId,
    active: false,
    source: state.source,
    tool: "browser_stop",
    url: state.url,
    conversationId: state.conversationId,
    parentConversationId: state.parentConversationId,
  });
  return true;
}

function trackCliChild(browserKey: string, child: ChildProcess): void {
  const children = activeCliChildren.get(browserKey) ?? new Set<ChildProcess>();
  children.add(child);
  activeCliChildren.set(browserKey, children);
}

function untrackCliChild(browserKey: string, child: ChildProcess): void {
  const children = activeCliChildren.get(browserKey);
  if (!children) return;
  children.delete(child);
  if (children.size === 0) activeCliChildren.delete(browserKey);
}

class BrowserProcessSupervisor {
  private activeProcesses = new Set<ChildProcess>();
  private isShuttingDown = false;

  constructor() {
    this.registerSignalHandlers();
  }

  public register(child?: ChildProcess): void {
    if (!child) return;
    if (this.isShuttingDown) {
      try {
        child.kill?.("SIGKILL");
      } catch { /* ignore */ }
      return;
    }
    this.activeProcesses.add(child);
    if (typeof child.once === "function") {
      child.once("close", () => this.activeProcesses.delete(child));
      child.once("exit", () => this.activeProcesses.delete(child));
    }
  }

  public unregister(child?: ChildProcess): void {
    if (!child) return;
    this.activeProcesses.delete(child);
  }

  public async shutdownAll(timeoutMs = 1500): Promise<void> {
    if (this.activeProcesses.size === 0) return;
    this.isShuttingDown = true;

    const killPromises: Promise<void>[] = [];

    for (const child of Array.from(this.activeProcesses)) {
      killPromises.push(
        new Promise((resolve) => {
          if (child.killed || child.exitCode !== null) {
            this.activeProcesses.delete(child);
            return resolve();
          }

          let forceTimer: NodeJS.Timeout | null = null;

          const cleanup = () => {
            if (forceTimer) clearTimeout(forceTimer);
            this.activeProcesses.delete(child);
            resolve();
          };

          child.once("close", cleanup);
          child.once("exit", cleanup);

          try {
            child.kill("SIGTERM");
          } catch {
            this.activeProcesses.delete(child);
            return resolve();
          }

          forceTimer = setTimeout(() => {
            try {
              if (!child.killed && child.exitCode === null) {
                child.kill("SIGKILL");
              }
            } catch { /* ignore */ }
            cleanup();
          }, timeoutMs);
        })
      );
    }

    await Promise.all(killPromises);
  }

  private registerSignalHandlers(): void {
    if (typeof process === "undefined") return;

    const handleSignal = async (_signal: string) => {
      await this.shutdownAll(1500);
    };

    process.once("SIGINT", () => void handleSignal("SIGINT"));
    process.once("SIGTERM", () => void handleSignal("SIGTERM"));
    process.once("beforeExit", () => void handleSignal("beforeExit"));
  }
}

export const browserSupervisor = new BrowserProcessSupervisor();

/**
 * Headless browser driver wrapping `agent-browser` CLI with multi-tenant session isolation,
 * strict input validation, timeouts, sanitized subprocess environment, and safe error returns.
 */

export function findAgentBrowserCli(): string {
  const candidates: string[] = [];

  candidates.push(
    path.resolve(process.cwd(), "node_modules", "agent-browser", "bin", "agent-browser.js"),
    path.resolve(process.cwd(), ".next-build", "standalone", "node_modules", "agent-browser", "bin", "agent-browser.js"),
    path.resolve(process.cwd(), "_up_", ".next-build", "standalone", "node_modules", "agent-browser", "bin", "agent-browser.js"),
  );

  const execDir = path.dirname(process.execPath);
  candidates.push(
    path.join(execDir, "node_modules", "agent-browser", "bin", "agent-browser.js"),
    path.join(execDir, "resources", "node_modules", "agent-browser", "bin", "agent-browser.js"),
    path.join(execDir, "..", "node_modules", "agent-browser", "bin", "agent-browser.js"),
    path.join(execDir, "..", "Resources", "node_modules", "agent-browser", "bin", "agent-browser.js"),
  );

  if (typeof __dirname !== "undefined") {
    let dir = __dirname;
    for (let i = 0; i < 10; i++) {
      candidates.push(
        path.join(dir, "node_modules", "agent-browser", "bin", "agent-browser.js"),
        path.join(dir, "standalone", "node_modules", "agent-browser", "bin", "agent-browser.js"),
        path.join(dir, ".next-build", "standalone", "node_modules", "agent-browser", "bin", "agent-browser.js"),
      );
      const parent = path.dirname(dir);
      if (!parent || parent === dir) break;
      dir = parent;
    }
  }

  for (const candidate of candidates) {
    try {
      if (existsSync(/*turbopackIgnore: true*/ candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return candidates[0];
}

function getNativeBinaryName(): string | null {
  const osKey =
    process.platform === "win32"
      ? "win32"
      : process.platform === "darwin"
        ? "darwin"
        : process.platform === "linux"
          ? "linux"
          : null;
  if (!osKey) return null;
  let archKey =
    process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : null;
  if (!archKey) return null;
  if (osKey === "win32" && archKey === "arm64") {
    archKey = "x64";
  }
  const ext = osKey === "win32" ? ".exe" : "";
  return `agent-browser-${osKey}-${archKey}${ext}`;
}

/**
 * Resolve the direct native `agent-browser` binary when present alongside the
 * JS shim (avoiding an extra `node.exe` process spawn on every command), falling
 * back to `[process.execPath, [cliJsPath, ...]]`.
 */
export function findAgentBrowserCommand(): { cmd: string; prefixArgs: string[] } {
  const cached = browserGlobal.__hermosBrowserCliCmdCache;
  if (cached) {
    try {
      if (existsSync(/*turbopackIgnore: true*/ cached.cmd)) return cached;
    } catch {
      /* cache invalid */
    }
    browserGlobal.__hermosBrowserCliCmdCache = null;
  }
  const cliPath = findAgentBrowserCli();
  const binName = getNativeBinaryName();
  if (binName) {
    const binDir = path.dirname(cliPath);
    const nativePath = path.join(binDir, binName);
    try {
      if (existsSync(/*turbopackIgnore: true*/ nativePath)) {
        if (process.platform !== "win32") {
          try {
            accessSync(nativePath, constants.X_OK);
          } catch {
            try {
              chmodSync(nativePath, 0o755);
            } catch {
              const fallback = { cmd: process.execPath, prefixArgs: [cliPath] };
              browserGlobal.__hermosBrowserCliCmdCache = fallback;
              return fallback;
            }
          }
        }
        const resolved = { cmd: nativePath, prefixArgs: [] };
        browserGlobal.__hermosBrowserCliCmdCache = resolved;
        return resolved;
      }
    } catch {
      /* fall through to JS wrapper */
    }
  }
  const fallback = { cmd: process.execPath, prefixArgs: [cliPath] };
  browserGlobal.__hermosBrowserCliCmdCache = fallback;
  return fallback;
}

const TIMEOUT_MS = 30_000;
const MAX_BUFFER = 10_000_000;
const MAX_URL_LEN = 2000;
const MAX_TEXT_LEN = 2000;
const MAX_SELECTOR_LEN = 500;

const REF_RE = /^@e\d+$/;
const SCROLL_DIRS = new Set(["up", "down", "left", "right"]);
const KEY_ALLOWLIST = new Set([
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "Space",
  "Insert",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);
const CHORD_KEY_RE =
  /^(?:(?:Control|Ctrl|Shift|Alt|Meta)\+){1,3}(?:[a-zA-Z0-9]|Enter|Tab|Escape|Backspace|Delete|Space|Insert|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|F[1-9]|F1[0-2])$/;

export interface BrowserSession {
  id: string;
  url: string;
  title: string;
  createdAt: number;
  /** Trust tier of the session URL — drives UI badges and permissions. */
  trust: BrowserTrustTier;
  /** Monotonic state version — lets the panel discard stale poll responses. */
  seq: number;
}

function nextSeq(): number {
  const next = ((browserGlobal.__hermosBrowserStateSeq ?? 0) + 1) % Number.MAX_SAFE_INTEGER;
  browserGlobal.__hermosBrowserStateSeq = next;
  return next;
}

function emitSessionChange(key: string, session: BrowserSession | null): void {
  browserEvents.emit("change", {
    sessionKey: key,
    session: session ? { ...session } : null,
  });
}

const sessions: Map<string, BrowserSession> =
  browserGlobal.__hermosBrowserSessions ??
  (() => {
    const map = new Map<string, BrowserSession>();
    browserGlobal.__hermosBrowserSessions = map;
    return map;
  })();

const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 200;
const MAX_CLOSES_PER_PRUNE = 10;

function touchSession(key: string): void {
  const s = sessions.get(key);
  if (s) s.createdAt = Date.now();
}

function clearSessionCursorState(key: string): void {
  const hadCursor = lastCursorBySession.has(key);
  const coords = getFallbackCursorCoords(key);
  clearCursorIdleTimer(key);
  viewportBySession.delete(key);
  viewportSeqBySession.delete(key);
  dprBySession.delete(key);
  lastCursorBySession.delete(key);
  if (hadCursor) {
    emitBrowserCursor(key, { action: "idle", x: coords.x, y: coords.y });
  }
}

function isSessionBusy(key: string): boolean {
  if (cliChains.has(key) || inFlightNavBySession.has(key)) return true;
  for (const state of browserControls.values()) {
    if (state.engaged && state.browserKey === key) return true;
  }
  return false;
}

function clearSessionRuntimeCaches(key: string): void {
  guardTierBySession.delete(key);
  inFlightNavBySession.delete(key);
  navGenerationBySession.delete(key);
  ephemeralProfileSessions.delete(key);
  executableOverrideBySession.delete(key);
}

function pruneStaleSessions(): void {
  const now = Date.now();
  if (sessions.size === 0) return;
  let closes = 0;
  const evict = (key: string) => {
    const binding = nativeBindings.get(key);
    sessions.delete(key);
    clearNativeBinding(key);
    clearSessionRuntimeCaches(key);
    clearSessionCursorState(key);
    emitSessionChange(key, null);
    if (closes < MAX_CLOSES_PER_PRUNE) {
      closes++;
      if (binding) {
        void runCliOnce(["close"], key, {
          cliSession: nativeCliSessionName(key, binding),
        }).catch(() => {});
      } else {
        void runCli(["close"], key);
      }
    }
  };
  if (sessions.size > MAX_SESSIONS) {
    const sorted = Array.from(sessions.entries())
      .filter(([key]) => !isSessionBusy(key))
      .sort((a, b) => a[1].createdAt - b[1].createdAt);
    const excess = sessions.size - MAX_SESSIONS;
    for (let i = 0; i < Math.min(excess, sorted.length); i++) {
      evict(sorted[i][0]);
    }
  }
  for (const [key, s] of sessions) {
    if (now - s.createdAt > SESSION_TTL_MS && !isSessionBusy(key)) evict(key);
  }
  stopDownloadsWatcherIfIdle();
}

export function getCleanSessionKey(sessionKey = "default"): string {
  return sessionKey.trim() || "default";
}

/** Map a scoped session key to the safe filename/CLI session token used by agent-browser. */
export function toCliSessionName(sessionKey = "default"): string {
  return safeUserId(getCleanSessionKey(sessionKey));
}

/**
 * CLI session name for a native pane binding. Scoping by CDP target keeps the
 * daemon that drives a pane from ever reusing state attached to another pane
 * or to an owned Chromium under the same logical session key.
 */
function nativeCliSessionName(sessionKey: string, binding: NativeBinding): string {
  return `${toCliSessionName(sessionKey)}-n-${binding.targetId.slice(0, 8)}`;
}

/**
 * Confinement helper for multi-session browser tabs: every scoped session key
 * is strictly anchored under `${userId}` (or `${userId}:${scope}`), preventing
 * cross-tenant access even when a client supplies an arbitrary `sessionKey`.
 */
export function resolveScopedBrowserKey(userId: string, scope?: string | null): string {
  const cleanUser = getCleanSessionKey(userId);
  const raw = typeof scope === "string" ? scope.trim() : "";
  if (!raw || raw === "default" || raw === cleanUser) return cleanUser;
  const prefix = `${cleanUser}:`;
  const suffix = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
  const cleanSuffix = suffix
    .replace(/[^a-zA-Z0-9._:-]/g, "_")
    .replace(/^:+|:+$/g, "")
    .slice(0, 120);
  if (!cleanSuffix || cleanSuffix === "default") return cleanUser;
  return `${cleanUser}:${cleanSuffix}`;
}

export function listBrowserSessions(userId: string): Array<BrowserSession & { sessionKey: string }> {
  const cleanUser = getCleanSessionKey(userId);
  pruneStaleSessions();
  const prefix = `${cleanUser}:`;
  const list: Array<BrowserSession & { sessionKey: string }> = [];
  for (const [key, session] of sessions.entries()) {
    if (key === cleanUser || key.startsWith(prefix)) {
      list.push({ ...session, sessionKey: key });
    }
  }
  list.sort((a, b) => b.createdAt - a.createdAt);
  return list;
}

export interface BrowserTabInfo {
  id: string;
  url: string;
  title: string;
}

/** List tabs of the session's browser (agent-browser tab list; native-attached sessions included). */
export async function listBrowserTabs(
  sessionKey = "default",
): Promise<{ ok: boolean; tabs?: BrowserTabInfo[]; error?: string }> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) {
    return { ok: false, error: "No active browser session. Open a page first." };
  }
  touchSession(key);
  const r = await runCli(["tab", "list", "--json"], key);
  if (!r.ok) return { ok: false, error: r.error || "Failed to list browser tabs." };
  try {
    const parsed = JSON.parse(r.stdout) as {
      data?: { tabs?: Array<{ targetId?: unknown; tabId?: unknown; url?: unknown; title?: unknown }> };
      tabs?: Array<{ targetId?: unknown; tabId?: unknown; url?: unknown; title?: unknown }>;
    };
    const tabs = parsed?.data?.tabs ?? parsed?.tabs ?? [];
    return {
      ok: true,
      tabs: tabs.map((t) => ({
        id: typeof t?.targetId === "string" ? t.targetId : typeof t?.tabId === "string" ? t.tabId : "",
        url: typeof t?.url === "string" ? t.url : "",
        title: typeof t?.title === "string" ? t.title : "",
      })),
    };
  } catch {
    return { ok: false, error: "Failed to parse browser tab list." };
  }
}

export interface ResolveOsDownloadsDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  exists?: (p: string) => boolean;
  readFileSync?: (p: string, enc: BufferEncoding) => string;
}

function platformPath(platform: NodeJS.Platform): typeof path.win32 {
  return platform === "win32" ? path.win32 : path.posix;
}

/**
 * Resolve the user's real OS Downloads folder (respecting `HERMOS_DOWNLOADS_DIR`,
 * hermetic test tmp isolation, Linux `XDG_DOWNLOAD_DIR` / `user-dirs.dirs`,
 * Windows `USERPROFILE/Downloads` + OneDrive fallback, and macOS `~/Downloads`).
 */
export function getOsDownloadsDir(deps?: ResolveOsDownloadsDeps): string {
  const env = deps?.env ?? process.env;
  const plat = deps?.platform ?? process.platform;
  const p = platformPath(plat);
  const home = deps?.homeDir ?? os.homedir();
  const exists =
    deps?.exists ??
    ((p: string) => {
      try {
        return existsSync(/*turbopackIgnore: true*/ p);
      } catch {
        return false;
      }
    });
  const readSync =
    deps?.readFileSync ??
    ((p: string, enc: BufferEncoding) => readFileSync(/*turbopackIgnore: true*/ p, enc));

  const explicit = env.HERMOS_DOWNLOADS_DIR?.trim();
  if (explicit) return p.resolve(explicit);

  if (!deps && env.NODE_ENV === "test" && env.HERMOS_TEST_TMP_DIR?.trim()) {
    return p.join(path.resolve(env.HERMOS_TEST_TMP_DIR.trim()), "Downloads");
  }

  if (plat === "win32") {
    const userProfile = env.USERPROFILE?.trim() || home;
    const primary = p.join(userProfile, "Downloads");
    if (exists(primary)) return primary;
    const oneDrive = env.OneDrive?.trim() || env.OneDriveConsumer?.trim();
    if (oneDrive) {
      const odDownloads = p.join(oneDrive, "Downloads");
      if (exists(odDownloads)) return odDownloads;
    }
    return primary;
  }

  if (plat === "linux") {
    const xdgEnv = env.XDG_DOWNLOAD_DIR?.trim();
    if (xdgEnv && p.isAbsolute(xdgEnv)) return xdgEnv;
    const configHome = env.XDG_CONFIG_HOME?.trim() || p.join(home, ".config");
    const userDirsFile = p.join(configHome, "user-dirs.dirs");
    if (exists(userDirsFile)) {
      try {
        const raw = readSync(userDirsFile, "utf8");
        const m = /^\s*XDG_DOWNLOAD_DIR\s*=\s*"?([^"\r\n]+)"?/m.exec(raw);
        if (m?.[1]) {
          const expanded = m[1].replace(/^\$HOME(?=\/|$)/, home).trim();
          if (expanded && p.isAbsolute(expanded)) return expanded;
        }
      } catch {
        /* ignore malformed user-dirs.dirs */
      }
    }
    return p.join(home, "Downloads");
  }

  return p.join(home, "Downloads");
}

export function getBrowserDownloadDir(_sessionKey = "default"): string {
  return getOsDownloadsDir();
}

export function getManagedBrowserDir(): string {
  return path.join(APP_DATA_DIR, "browser-runtime");
}

export type BrowserRuntimeSource =
  | "env"
  | "managed"
  | "system-edge"
  | "system-chromium"
  | "system-chrome"
  | "none";

export interface BrowserRuntimeStatus {
  ready: boolean;
  source: BrowserRuntimeSource;
  executablePath: string | null;
  managedDir: string;
  installing: boolean;
  lastError?: string;
}

export interface ResolveBrowserRuntimeDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  exists?: (p: string) => boolean;
  readdir?: (p: string) => string[];
}

function findExecutableInTree(
  rootDir: string,
  targetNames: ReadonlySet<string>,
  maxDepth: number,
  exists: (p: string) => boolean,
  readDir: (p: string) => string[],
  joinPath: (dir: string, name: string) => string = path.join,
): string | null {
  if (!rootDir || !exists(rootDir)) return null;
  const walk = (dir: string, depth: number): string | null => {
    if (depth > maxDepth) return null;
    let entries: string[];
    try {
      entries = readDir(dir);
    } catch {
      return null;
    }
    for (const name of entries) {
      const full = joinPath(dir, name);
      if (targetNames.has(name) && exists(full)) {
        return full;
      }
    }
    if (depth === maxDepth) return null;
    for (const name of entries) {
      const full = joinPath(dir, name);
      const found = walk(full, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return walk(rootDir, 0);
}

/**
 * Resolve a Chromium-based browser binary without requiring Google Chrome.
 * Priority:
 * 1. Explicit `AGENT_BROWSER_EXECUTABLE_PATH`
 * 2. HermOS-managed runtimes (`APP_DATA_DIR/browser-runtime`, `~/.agent-browser/browsers`)
 * 3. Preinstalled Microsoft Edge (`msedge.exe` on Windows 10/11, Edge on macOS/Linux)
 * 4. System Chromium / Brave
 * 5. System Google Chrome
 * 6. Last-resort fallback: external Playwright/Puppeteer caches (`chrome-headless-shell` first)
 */
const RUNTIME_EXEC_CACHE_TTL_MS = 30_000;

export function resolveBrowserExecutablePath(
  deps?: ResolveBrowserRuntimeDeps,
): { executablePath: string | null; source: BrowserRuntimeSource } {
  const useCache = !deps;
  const envExec = process.env.AGENT_BROWSER_EXECUTABLE_PATH?.trim() ?? "";
  if (useCache) {
    const cached = browserGlobal.__hermosBrowserRuntimeExecCache;
    if (
      cached &&
      cached.envExec === envExec &&
      Date.now() - cached.at < RUNTIME_EXEC_CACHE_TTL_MS
    ) {
      return cached.value;
    }
  }
  const candidates = collectBrowserExecutableCandidates(deps);
  const resolved = candidates[0] ?? { executablePath: null, source: "none" as const };
  if (useCache) {
    browserGlobal.__hermosBrowserRuntimeExecCache = {
      envExec,
      value: resolved,
      at: Date.now(),
    };
  }
  return resolved;
}

function collectBrowserExecutableCandidates(
  deps?: ResolveBrowserRuntimeDeps,
): Array<{ executablePath: string; source: BrowserRuntimeSource }> {
  const results: Array<{ executablePath: string; source: BrowserRuntimeSource }> = [];
  const seen = new Set<string>();
  const add = (executablePath: string, source: BrowserRuntimeSource) => {
    const norm = executablePath.toLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    results.push({ executablePath, source });
  };
  const env = deps?.env ?? process.env;
  const plat = deps?.platform ?? process.platform;
  const p = platformPath(plat);
  const home = deps?.homeDir ?? os.homedir();
  const exists = deps?.exists ?? ((p: string) => {
    try {
      return existsSync(/*turbopackIgnore: true*/ p);
    } catch {
      return false;
    }
  });
  const readDir = deps?.readdir ?? ((p: string) => {
    try {
      return readdirSync(/*turbopackIgnore: true*/ p);
    } catch {
      return [];
    }
  });

  const envExec = env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
  if (envExec && exists(envExec)) {
    add(envExec, "env");
  }

  const headlessShellNames =
    plat === "win32"
      ? new Set(["chrome-headless-shell.exe"])
      : new Set(["chrome-headless-shell"]);
  const managedBinaryNames =
    plat === "win32"
      ? new Set(["chrome.exe", "chrome-headless-shell.exe", "chromium.exe"])
      : plat === "darwin"
        ? new Set(["Google Chrome for Testing", "Chromium", "chrome-headless-shell"])
        : new Set(["chrome", "chrome-headless-shell", "chromium"]);

  const localAppData = env.LOCALAPPDATA || p.join(home, "AppData", "Local");
  const managedRoots: Array<{ root: string; joinPath: (dir: string, name: string) => string }> = [
    { root: getManagedBrowserDir(), joinPath: path.join },
    { root: p.join(home, ".agent-browser", "browsers"), joinPath: p.join },
  ];
  for (const { root, joinPath } of managedRoots) {
    const found =
      findExecutableInTree(root, headlessShellNames, 5, exists, readDir, joinPath) ??
      findExecutableInTree(root, managedBinaryNames, 5, exists, readDir, joinPath);
    if (found) {
      add(found, "managed");
    }
  }

  const pf86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const pf = env["PROGRAMFILES"] || env["ProgramFiles"] || "C:\\Program Files";

  const edgeCandidates =
    plat === "win32"
      ? [
          p.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
          p.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
          p.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
        ]
      : plat === "darwin"
        ? ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
        : ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"];
  for (const candidate of edgeCandidates) {
    if (exists(candidate)) add(candidate, "system-edge");
  }

  const chromiumCandidates =
    plat === "win32"
      ? [
          p.join(pf, "Chromium", "Application", "chrome.exe"),
          p.join(localAppData, "Chromium", "Application", "chrome.exe"),
          p.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
          p.join(pf86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
          p.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
        ]
      : plat === "darwin"
        ? [
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          ]
        : [
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
            "/usr/bin/brave-browser",
          ];
  for (const candidate of chromiumCandidates) {
    if (exists(candidate)) add(candidate, "system-chromium");
  }

  const chromeCandidates =
    plat === "win32"
      ? [
          p.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
          p.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
          p.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
        ]
      : plat === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"];
  for (const candidate of chromeCandidates) {
    if (exists(candidate)) add(candidate, "system-chrome");
  }

  const externalCacheRoots = [
    p.join(home, ".cache", "ms-playwright"),
    p.join(localAppData, "ms-playwright"),
    p.join(home, ".cache", "puppeteer"),
  ];
  for (const root of externalCacheRoots) {
    const found =
      findExecutableInTree(root, headlessShellNames, 5, exists, readDir, p.join) ??
      findExecutableInTree(root, managedBinaryNames, 5, exists, readDir, p.join);
    if (found) {
      add(found, "managed");
    }
  }

  return results;
}

const runtimeGlobal = globalThis as typeof globalThis & {
  __hermosBrowserInstallPromise?: Promise<{ ok: boolean; error?: string }>;
  __hermosBrowserInstallLastError?: string;
};

export function getBrowserRuntimeStatus(): BrowserRuntimeStatus {
  const resolved = resolveBrowserExecutablePath();
  return {
    ready: resolved.executablePath !== null,
    source: resolved.source,
    executablePath: resolved.executablePath,
    managedDir: getManagedBrowserDir(),
    installing: Boolean(runtimeGlobal.__hermosBrowserInstallPromise),
    ...(runtimeGlobal.__hermosBrowserInstallLastError
      ? { lastError: runtimeGlobal.__hermosBrowserInstallLastError }
      : {}),
  };
}

/**
 * Provision the managed integrated Chromium runtime (`agent-browser install`)
 * if no Chromium/Edge binary is currently available. Single-flight guarded.
 */
export async function ensureBrowserRuntime(): Promise<{
  ok: boolean;
  status: BrowserRuntimeStatus;
  error?: string;
}> {
  const current = getBrowserRuntimeStatus();
  if (current.ready) {
    runtimeGlobal.__hermosBrowserInstallLastError = undefined;
    return { ok: true, status: current };
  }

  if (!runtimeGlobal.__hermosBrowserInstallPromise) {
    const managedDir = getManagedBrowserDir();
    runtimeGlobal.__hermosBrowserInstallLastError = undefined;
    runtimeGlobal.__hermosBrowserInstallPromise = (async () => {
      try {
        await mkdir(managedDir, { recursive: true });
      } catch {
        /* ignore */
      }
      const { cmd, prefixArgs } = findAgentBrowserCommand();
      return new Promise<{ ok: boolean; error?: string }>((resolve) => {
        const child = execFile(
          cmd,
          [...prefixArgs, "install"],
          {
            maxBuffer: MAX_BUFFER,
            timeout: 5 * 60_000,
            shell: false,
            windowsHide: true,
            env: {
              ...getSafeBrowserEnv("runtime"),
              PLAYWRIGHT_BROWSERS_PATH: managedDir,
            },
          },
          (err, _stdout, stderr) => {
            browserSupervisor.unregister(child);
            if (err) {
              const msg = stderr?.trim() || err.message || "Failed to install integrated Chromium.";
              runtimeGlobal.__hermosBrowserInstallLastError = msg;
              resolve({ ok: false, error: msg });
              return;
            }
            runtimeGlobal.__hermosBrowserInstallLastError = undefined;
            resolve({ ok: true });
          },
        );
        if (child) {
          browserSupervisor.register(child);
          if (typeof child.on === "function") {
            child.on("error", (e) => {
              browserSupervisor.unregister(child);
              runtimeGlobal.__hermosBrowserInstallLastError = e.message;
              resolve({ ok: false, error: e.message });
            });
          }
        }
      });
    })().finally(() => {
      browserGlobal.__hermosBrowserRuntimeExecCache = null;
      runtimeGlobal.__hermosBrowserInstallPromise = undefined;
    });
  }

  const res = await runtimeGlobal.__hermosBrowserInstallPromise;
  const status = getBrowserRuntimeStatus();
  return {
    ok: res.ok && status.ready,
    status,
    ...(res.error ? { error: res.error } : {}),
  };
}

function getBrowserProfileDir(sessionKey: string): string {
  return path.join(APP_DATA_DIR, "browser-profiles", safeUserId(sessionKey));
}

export function buildBrowserLaunchArgs(opts: {
  sessionKey: string;
  launchDpr?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): string[] {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const rawLaunchArgs = (env.AGENT_BROWSER_ARGS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!rawLaunchArgs.some((a) => a.includes("AutomationControlled"))) {
    rawLaunchArgs.push("--disable-blink-features=AutomationControlled");
  }
  if (platform === "win32" && !rawLaunchArgs.some((a) => a === "--do-not-de-elevate")) {
    // An elevated Chromium otherwise relaunches unelevated and the initial
    // process exits before agent-browser can read DevToolsActivePort.
    rawLaunchArgs.push("--do-not-de-elevate");
  }
  if (
    opts.sessionKey !== "runtime" &&
    !rawLaunchArgs.some((a) => a.startsWith("--force-device-scale-factor"))
  ) {
    const dpr =
      typeof opts.launchDpr === "number" && Number.isFinite(opts.launchDpr)
        ? Math.max(1, Math.min(3, Number(opts.launchDpr.toFixed(2))))
        : 2;
    rawLaunchArgs.push(`--force-device-scale-factor=${dpr}`);
  }
  if (opts.sessionKey !== "runtime" && !rawLaunchArgs.some((a) => a.includes("msDownloadsHub"))) {
    // Suppress Edge's automatic edge://downloads-hub/ tab hijack on download.
    rawLaunchArgs.push("--disable-features=msDownloadsHub");
  }
  if (opts.sessionKey !== "runtime") {
    if (!rawLaunchArgs.includes("--no-first-run")) {
      rawLaunchArgs.push("--no-first-run");
    }
    if (!rawLaunchArgs.includes("--no-default-browser-check")) {
      rawLaunchArgs.push("--no-default-browser-check");
    }
  }
  return rawLaunchArgs;
}

function getSafeBrowserEnv(
  sessionKey: string,
  launchDpr?: number,
  executableOverride?: string,
): NodeJS.ProcessEnv {
  const noProxyParts = (process.env.NO_PROXY || process.env.no_proxy || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const h of ["127.0.0.1", "127.0.0.0/8", "localhost", "::1", "[::1]"]) {
    if (!noProxyParts.includes(h)) noProxyParts.push(h);
  }
  const noProxy = noProxyParts.join(",");
  const resolvedExecutable = executableOverride ?? resolveBrowserExecutablePath().executablePath;
  const rawLaunchArgs = buildBrowserLaunchArgs({ sessionKey, launchDpr });
  return {
    ...process.env,
    NODE_ENV: process.env.NODE_ENV ?? "development",
    PATH: process.env.PATH || "",
    HOME: process.env.HOME || process.env.USERPROFILE || "",
    USERPROFILE: process.env.USERPROFILE || "",
    LOCALAPPDATA: process.env.LOCALAPPDATA || "",
    APPDATA: process.env.APPDATA || "",
    PROGRAMFILES: process.env["PROGRAMFILES"] || process.env["ProgramFiles"] || "C:\\Program Files",
    "PROGRAMFILES(X86)": process.env["PROGRAMFILES(X86)"] || process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    ProgramData: process.env["ProgramData"] || "C:\\ProgramData",
    SYSTEMROOT: process.env.SYSTEMROOT || process.env.SystemRoot || "C:\\Windows",
    COMSPEC: process.env.COMSPEC || process.env.ComSpec || "cmd.exe",
    PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WSF;.WSH",
    TEMP: process.env.TEMP || os.tmpdir(),
    TMP: process.env.TMP || os.tmpdir(),
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    LANG: process.env.LANG || "en_US.UTF-8",
    ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
    AGENT_BROWSER_HEADED: "false",
    AGENT_BROWSER_SESSION: sessionKey,
    AGENT_BROWSER_DOWNLOAD_PATH: getBrowserDownloadDir(sessionKey),
    AGENT_BROWSER_ARGS: rawLaunchArgs.join(","),
    ...(resolvedExecutable
      ? { AGENT_BROWSER_EXECUTABLE_PATH: resolvedExecutable }
      : {}),
  };
}

export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

function hostPatterns(host: string): string[] {
  return [`*://${host}/**`, `*://${host}:*/**`];
}

const METADATA_GUARD_PATTERNS = [
  ...hostPatterns("169.254.169.254"),
  ...hostPatterns("169.254.169.253"),
  "*://169.254.*/**",
  ...hostPatterns("100.100.100.200"),
  ...hostPatterns("metadata.google.internal"),
  ...hostPatterns("metadata.google"),
];

const PRIVATE_172_GUARDS = Array.from(
  { length: 16 },
  (_, i) => `*://172.${16 + i}.*/**`,
);

const PRIVATE_GUARD_PATTERNS = [
  "*://10.*/**",
  "*://192.168.*/**",
  ...PRIVATE_172_GUARDS,
  "*://127.*/**",
  "*://2130706433*/**",
  "*://0x7f.*/**",
  "*://0177.*/**",
  ...hostPatterns("localhost"),
  ...hostPatterns("localhost.localdomain"),
  ...hostPatterns("*.localhost"),
  ...hostPatterns("*.local"),
  ...hostPatterns("*.internal"),
  ...hostPatterns("*.lan"),
  ...hostPatterns("*.home"),
  ...hostPatterns("0.0.0.0"),
  "*://*::1*/**",
  "*://*fe80:*/**",
];

async function installNetworkGuards(
  key: string,
  publicTarget: boolean,
): Promise<boolean> {
  try {
    const patterns = publicTarget
      ? [...METADATA_GUARD_PATTERNS, ...PRIVATE_GUARD_PATTERNS]
      : METADATA_GUARD_PATTERNS;
    const batchArgs = [
      "batch",
      ...patterns.map((p) => `network route ${p} --abort`),
    ];
    const r = await runCli(batchArgs, key);
    if (!r.ok) {
      console.warn("[browser] network guards not installed:", r.error);
      return false;
    }
    guardTierBySession.set(key, publicTarget ? "public" : "local");
    return true;
  } catch (e) {
    console.warn("[browser] network guard install threw:", e);
    return false;
  }
}

async function resetNetworkGuards(
  key: string,
  publicTarget: boolean,
): Promise<void> {
  try {
    const r = await runCli(["network", "unroute"], key);
    if (!r.ok) {
      console.warn("[browser] network unroute failed:", r.error);
    }
  } catch (e) {
    console.warn("[browser] network unroute threw:", e);
  }
  guardTierBySession.delete(key);
  await installNetworkGuards(key, publicTarget);
}

/**
 * Ensure network guards match `publicTarget` before navigating:
 * - public -> local: unroute first so old private/localhost aborts never block the new URL.
 * - same tier already installed: skip redundant batch network route calls.
 */
async function syncNetworkGuards(
  key: string,
  publicTarget: boolean,
): Promise<void> {
  const desired: "public" | "local" = publicTarget ? "public" : "local";
  const current = guardTierBySession.get(key);
  if (current === desired) return;
  if (current === "public" && desired === "local") {
    await resetNetworkGuards(key, false);
    return;
  }
  await installNetworkGuards(key, publicTarget);
}

export async function runBrowserCli(args: string[], sessionKey = "default"): Promise<RunResult> {
  return runCli(args, sessionKey);
}

/**
 * Every CLI command for a session must reach the daemon in order: `open`,
 * `snapshot`, and `get url` interleaving across callers makes the session
 * report another page's URL/title (or navigate away mid-action).
 */
const cliChains: Map<string, Promise<unknown>> =
  browserGlobal.__hermosBrowserCliChains ??
  (() => {
    const map = new Map<string, Promise<unknown>>();
    browserGlobal.__hermosBrowserCliChains = map;
    return map;
  })();

function enqueueCli<T>(sessionKey: string, fn: () => Promise<T>): Promise<T> {
  const key = getCleanSessionKey(sessionKey);
  const prev = cliChains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  cliChains.set(key, tail);
  void tail.then(() => {
    if (cliChains.get(key) === tail) cliChains.delete(key);
  });
  return run;
}

async function runCli(
  args: string[],
  sessionKey = "default",
  opts?: { timeoutMs?: number },
): Promise<RunResult> {
  // Single attempt, errors surface as-is: silent retries re-executed
  // commands whose response was lost after the action already happened.
  return enqueueCli(sessionKey, async () => {
    // Lazy native attach: the daemon pins to the visible page only when the
    // agent actually acts. Attaching at bind time enables CDP domains
    // (Runtime/Network) on a page the user is merely looking at, which
    // bot-protected sites detect and serve blank shells to.
    const cleanKey = getCleanSessionKey(sessionKey);
    const binding = nativeBindings.get(cleanKey);
    if (binding) {
      if (!nativePinnedKeys.has(cleanKey)) {
        const pinned = await ensureNativePinned(cleanKey);
        if (!pinned.ok) {
          // Never fall through to an unpinned command. On a shared WebView2
          // endpoint an unpinned session adopts the active tab (often the
          // app shell) and later navigates it away from the IDE.
          clearNativeBindingIf(cleanKey, binding);
          return { ok: false, stdout: "", stderr: "", error: pinned.error };
        }
      } else if (Date.now() - binding.verifiedAt > 30_000) {
        if (!(await verifyNativeTargetAlive(cleanKey))) {
          clearNativeBindingIf(cleanKey, binding);
          return { ok: false, stdout: "", stderr: "", error: "Native browser tab is gone." };
        }
      }
    }
    return runCliOnce(args, sessionKey, opts);
  });
}

async function runCliRead(
  args: string[],
  sessionKey = "default",
  opts?: { timeoutMs?: number },
): Promise<RunResult> {
  const first = await runCli(args, sessionKey, opts);
  if (first.ok || !isDaemonStartError(first.error)) return first;
  await new Promise((r) => setTimeout(r, 150));
  return runCli(args, sessionKey, opts);
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const MAX_CLI_ERROR_LEN = 1200;

function cleanCliError(raw: string): string {
  const cleaned = raw.replace(ANSI_ESCAPE_RE, "").trim();
  if (cleaned.length <= MAX_CLI_ERROR_LEN) return cleaned;
  return `${cleaned.slice(0, MAX_CLI_ERROR_LEN)}…`;
}

async function runCliOnce(
  args: string[],
  sessionKey = "default",
  opts?: { timeoutMs?: number; cliSession?: string; pinTab?: boolean },
): Promise<RunResult> {
  const effectiveTimeoutMs = opts?.timeoutMs ?? TIMEOUT_MS;
  const cleanKey = getCleanSessionKey(sessionKey);
  const binding = nativeBindings.get(cleanKey);
  const safeKey =
    opts?.cliSession ?? (binding ? nativeCliSessionName(cleanKey, binding) : toCliSessionName(cleanKey));
  const launchDpr = dprBySession.get(cleanKey) ?? 2;
  const { cmd, prefixArgs } = findAgentBrowserCommand();
  const useEphemeralProfile = ephemeralProfileSessions.has(cleanKey);
  const profileDir = getBrowserProfileDir(sessionKey);
  const profileArgs: string[] =
    !useEphemeralProfile && (await ensureDirCached(profileDir)) ? ["--profile", profileDir] : [];
  void ensureDirCached(getBrowserDownloadDir(sessionKey));
  // Native-attached sessions drive the WebView2 page the user sees: attach
  // to the shared CDP port instead of launching an owned Chromium (no
  // --profile; `--pin-tab` once the daemon is bound to the session target).
  const nativePort = binding?.port ?? getNativeCdpPort();
  const attached = Boolean(binding && nativePort);
  const pinTab = opts?.pinTab ?? nativePinnedKeys.has(cleanKey);
  const attachArgs =
    attached && binding && nativePort
      ? ["--cdp", String(nativePort), ...(pinTab ? ["--pin-tab"] : [])]
      : [];
  const cliArgs = [
    ...prefixArgs,
    "--session",
    safeKey,
    ...attachArgs,
    ...(attached ? [] : profileArgs),
    ...args,
  ];
  const execOverride = attached ? undefined : executableOverrideBySession.get(cleanKey);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let totalBytes = 0;
    let settled = false;
    let timedOut = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;

    let child: ChildProcess;
    try {
      child = spawn(cmd, cliArgs, {
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        env: getSafeBrowserEnv(safeKey, launchDpr, execOverride),
      });
    } catch (e) {
      const msg =
        (e as Error & { code?: string })?.code === "ENOENT"
          ? "agent-browser CLI not found on PATH."
          : e instanceof Error
            ? e.message
            : String(e);
      resolve({ ok: false, stdout: "", stderr: "", error: msg });
      return;
    }

    if (!child) {
      resolve({ ok: false, stdout: "", stderr: "", error: "Failed to spawn browser CLI." });
      return;
    }

    browserSupervisor.register(child);
    trackCliChild(cleanKey, child);

    const cleanupStreams = () => {
      try {
        child.stdout?.destroy?.();
      } catch {
        /* ignore */
      }
      try {
        child.stderr?.destroy?.();
      } catch {
        /* ignore */
      }
    };

    const finish = (res: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
      browserSupervisor.unregister(child);
      untrackCliChild(cleanKey, child);
      cleanupStreams();
      resolve(res);
    };

    const killTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      finish({
        ok: false,
        stdout,
        stderr,
        error: `Browser command timed out after ${effectiveTimeoutMs}ms.`,
      });
    }, effectiveTimeoutMs);
    if (typeof killTimer.unref === "function") killTimer.unref();

    const appendChunk = (target: "stdout" | "stderr", chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const remaining = MAX_BUFFER - totalBytes;
      if (remaining <= 0) return;
      const slice = text.length > remaining ? text.slice(0, remaining) : text;
      totalBytes += slice.length;
      if (target === "stdout") stdout += slice;
      else stderr += slice;
    };

    child.stdout?.on("data", (chunk: Buffer | string) => appendChunk("stdout", chunk));
    child.stderr?.on("data", (chunk: Buffer | string) => appendChunk("stderr", chunk));

    const finalizeFromExit = () => {
      if (timedOut) {
        finish({
          ok: false,
          stdout,
          stderr,
          error: `Browser command timed out after ${effectiveTimeoutMs}ms.`,
        });
        return;
      }
      if (exitCode !== null && exitCode !== 0) {
        const detail = cleanCliError(stderr.trim() || stdout.trim());
        finish({
          ok: false,
          stdout,
          stderr,
          error: detail || `Browser CLI exited with code ${exitCode}.`,
        });
        return;
      }
      if (exitSignal) {
        finish({
          ok: false,
          stdout,
          stderr,
          error: `Browser CLI killed by signal ${exitSignal}.`,
        });
        return;
      }
      finish({ ok: true, stdout, stderr });
    };

    if (typeof child.on === "function") {
      child.on("error", (e: Error & { code?: string }) => {
        if (e.code === "ENOENT") {
          browserGlobal.__hermosBrowserCliCmdCache = null;
        }
        const msg =
          e.code === "ENOENT"
            ? "agent-browser CLI not found on PATH."
            : e.message;
        finish({ ok: false, stdout, stderr, error: msg });
      });

      child.on("exit", (code, signal) => {
        exitCode = code;
        exitSignal = signal;
        // On Windows, a spawned background daemon inherits stdout/stderr pipe handles,
        // so pipe EOF ('close') may never fire after the CLI exits. Drain trailing chunks
        // briefly, then settle and destroy the parent pipe ends to prevent 30s timeouts.
        if (!drainTimer) {
          drainTimer = setTimeout(finalizeFromExit, 15);
          if (typeof drainTimer.unref === "function") drainTimer.unref();
        }
      });

      child.on("close", (code, signal) => {
        if (exitCode === null) exitCode = code;
        if (exitSignal === null) exitSignal = signal;
        finalizeFromExit();
      });
    }
  });
}

function err(message: string): { ok: false; error: string } {
  return { ok: false, error: message };
}

/**
 * Validate and normalize an interaction target: accepts either `@eN` snapshot
 * refs (`@e3` -> `e3`) or CSS / Playwright-style selectors (`#submit`,
 * `button[type="submit"]`, `text=Save`). Rejects empty strings, overly long
 * inputs, control characters, and malformed `@...` refs.
 */
function parseTargetSelector(raw: unknown): { ok: true; selector: string; isRef: boolean } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "Invalid target selector." };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SELECTOR_LEN) {
    return { ok: false, error: `Invalid target selector (1–${MAX_SELECTOR_LEN} chars).` };
  }
  if (/[\0\r\n]/.test(trimmed)) {
    return { ok: false, error: "Invalid control characters in target selector." };
  }
  if (trimmed.startsWith("@")) {
    if (!REF_RE.test(trimmed)) {
      return { ok: false, error: "Invalid ref. Must be of the form @eN (e.g. @e3) or a valid CSS selector." };
    }
    return { ok: true, selector: trimmed.slice(1), isRef: true };
  }
  return { ok: true, selector: trimmed, isRef: false };
}

const AUX_URL_TIMEOUT_MS = 5_000;
const AUX_TITLE_TIMEOUT_MS = 4_000;
const DOM_READY_WAIT_TIMEOUT_MS = 5_000;
const RESTORE_PREV_TIMEOUT_MS = 4_000;

async function snapshotCompact(sessionKey = "default"): Promise<RunResult> {
  return runCliRead(["snapshot", "-i", "-c"], sessionKey);
}

async function snapshotFull(sessionKey = "default"): Promise<RunResult> {
  return runCliRead(["snapshot"], sessionKey);
}

async function getTitle(sessionKey = "default"): Promise<string> {
  const r = await runCliRead(["get", "title"], sessionKey, { timeoutMs: AUX_TITLE_TIMEOUT_MS });
  if (!r.ok) return "";
  return r.stdout.trim();
}

async function getUrl(sessionKey = "default"): Promise<string> {
  const r = await runCliRead(["get", "url"], sessionKey, { timeoutMs: AUX_URL_TIMEOUT_MS });
  if (!r.ok) return "";
  return r.stdout.trim();
}

/**
 * Re-navigate a session back to the page it was working on.
 *
 * When the browser process dies the automation daemon relaunches it and binds
 * the session to whichever tab is active. Edge opens its new-tab page (MSN
 * feed) on that relaunch, so the session silently moves off the user's page
 * and every later command acts on the browser's start page instead.
 */
async function restoreSessionTarget(
  key: string,
  owner: BrowserSession | undefined,
  intended?: string,
): Promise<string | null> {
  const target = (intended ?? owner?.url ?? "").trim();
  if (!target || isBrowserInternalPageUrl(target)) return null;
  if (await checkUrlHost(target)) return null;
  const res = await runCli(["open", target], key);
  if (!res.ok) return null;
  if (owner && sessions.get(key) !== owner) return null;
  await runCli(["wait", "--load", "domcontentloaded"], key, {
    timeoutMs: DOM_READY_WAIT_TIMEOUT_MS,
  }).catch(() => {});
  return target;
}

/** Re-bind the session to its page when the browser dropped the tab binding. */
async function ensureSessionTarget(key: string): Promise<void> {
  const owner = sessions.get(key);
  if (!owner) return;
  if (!owner.url || isBrowserInternalPageUrl(owner.url)) return;
  const live = await getUrl(key);
  if (!live || !isBrowserInternalPageUrl(live)) return;
  await restoreSessionTarget(key, owner);
}

async function inspectCurrentUrlSsrf(
  key: string,
  intendedUrl?: string,
): Promise<{ blocked: string | null; url: string }> {
  const owner = sessions.get(key);
  const entryOwner = owner?.id;
  let currentUrl = await getUrl(key);
  if (isBrowserInternalPageUrl(currentUrl)) {
    const restored = await restoreSessionTarget(key, owner, intendedUrl ?? owner?.url);
    if (restored) currentUrl = restored;
  }
  if (!currentUrl || currentUrl === "about:blank") return { blocked: null, url: currentUrl };
  const blocked = await checkUrlHost(currentUrl);
  if (blocked) {
    const live = sessions.get(key);
    if (entryOwner !== undefined && (!live || live.id !== entryOwner)) {
      return { blocked: null, url: "about:blank" };
    }
    await runCli(["open", "about:blank"], key);
    const s = sessions.get(key);
    if (entryOwner !== undefined && (!s || s.id !== entryOwner)) {
      return { blocked: null, url: "about:blank" };
    }
    if (s) {
      s.url = "about:blank";
      s.title = "Blocked by SSRF Policy";
      s.trust = "public";
      s.seq = nextSeq();
      emitSessionChange(key, s);
    }
    return {
      blocked: `SSRF policy blocked navigation to target host (${currentUrl}): ${blocked}`,
      url: "about:blank",
    };
  }
  return { blocked: null, url: currentUrl };
}

async function enforceCurrentUrlSsrf(key: string): Promise<string | null> {
  return (await inspectCurrentUrlSsrf(key)).blocked;
}

export async function syncSessionState(
  key: string,
  forceSeqBump = false,
  hint?: { url?: string; title?: string },
): Promise<{ blocked: string | null; url: string; title: string }> {
  const s = sessions.get(key);
  if (!s) return { blocked: null, url: "", title: "" };
  const [liveUrl, liveTitle] =
    hint && typeof hint.url === "string"
      ? [hint.url, typeof hint.title === "string" ? hint.title : await getTitle(key)]
      : await Promise.all([getUrl(key), getTitle(key)]);
  // A relaunched browser hands the session its new-tab page; the session has
  // to stay bound to the page it was working on.
  let url = liveUrl;
  let title = liveTitle;
  if (isBrowserInternalPageUrl(liveUrl)) {
    const restored = hint ? null : await restoreSessionTarget(key, s);
    if (restored) {
      url = restored;
      title = await getTitle(key);
    } else {
      url = s.url;
      title = s.title;
    }
  }
  if (url && url !== "about:blank") {
    const blocked = await checkUrlHost(url);
    if (blocked) {
      if (sessions.get(key) !== s) return { blocked: null, url: "about:blank", title: "" };
      await runCli(["open", "about:blank"], key);
      if (sessions.get(key) !== s) return { blocked: null, url: "about:blank", title: "" };
      s.url = "about:blank";
      s.title = "Blocked by SSRF Policy";
      s.trust = "public";
      s.seq = nextSeq();
      emitSessionChange(key, s);
      return {
        blocked: `SSRF policy blocked navigation to target host (${url}): ${blocked}`,
        url: "about:blank",
        title: s.title,
      };
    }
  }
  if (sessions.get(key) !== s) return { blocked: null, url: s.url, title: s.title };
  let changed = forceSeqBump;
  if (url && url !== s.url) { s.url = url; changed = true; }
  if (title && title !== s.title) { s.title = title; changed = true; }
  const trust = classifyBrowserTrust(s.url).tier;
  if (trust !== s.trust) {
    s.trust = trust;
    changed = true;
    await resetNetworkGuards(key, trust === "public");
  }
  touchSession(key);
  if (changed) {
    s.seq = nextSeq();
    emitSessionChange(key, s);
  }
  return { blocked: null, url: s.url, title: s.title };
}

export interface BrowserViewport {
  width: number;
  height: number;
  deviceScaleFactor?: number;
}

function normalizeViewport(vp?: BrowserViewport): { width: number; height: number; dpr: number } {
  const width = Math.max(240, Math.min(3840, Math.round(vp?.width ?? 1280)));
  const height = Math.max(200, Math.min(2160, Math.round(vp?.height ?? 800)));
  const rawDpr = typeof vp?.deviceScaleFactor === "number" && Number.isFinite(vp.deviceScaleFactor)
    ? vp.deviceScaleFactor
    : 2;
  const dpr = Math.max(1, Math.min(3, Number(rawDpr.toFixed(2))));
  return { width, height, dpr };
}

/** Resize the live Chromium viewport dynamically to match the IDE panel size. */
export async function browserSetViewport(
  viewport: BrowserViewport,
  sessionKey = "default",
): Promise<{ ok: true } | { ok: false; error: string }> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  await waitForNativeBind(key);
  const nativeBound = nativeBindings.has(key);
  if (!sessions.has(key) && !nativeBound) return err("No active browser session.");
  touchSession(key);
  const { width, height, dpr } = normalizeViewport(viewport);
  const seq = (viewportSeqBySession.get(key) ?? 0) + 1;
  viewportSeqBySession.set(key, seq);
  viewportBySession.set(key, { width, height, deviceScaleFactor: dpr });
  dprBySession.set(key, dpr);
  browserEvents.emit("viewport", {
    sessionKey: key,
    viewport: { width, height, deviceScaleFactor: dpr },
  });
  // The native pane is already laid out at its real size by the shell.
  // Emulation over it is rejected by the daemon on the shared WebView2 and
  // can restart it mid-run, so only the local metrics are updated.
  if (nativeBound) return { ok: true };
  const r = await runCli(["set", "viewport", String(width), String(height), String(dpr)], key);
  if (viewportSeqBySession.get(key) !== seq) {
    return { ok: true };
  }
  if (!r.ok) return err(r.error || "Failed to update viewport size.");
  return { ok: true };
}

/** Swap `localhost` and `127.0.0.1` so a retry can reach a dev server bound
 * to only one address family. Returns null for other hosts. */
function alternateLoopbackHost(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname === "localhost") u.hostname = "127.0.0.1";
    else if (u.hostname === "127.0.0.1") u.hostname = "localhost";
    else return null;
    return u.toString();
  } catch {
    return null;
  }
}

export interface NativeCdpTarget {
  id: string;
  type: string;
  url: string;
}

/**
 * List page targets on the WebView2 CDP endpoint. Returns null when the
 * endpoint is unreachable (distinct from an empty-but-healthy list) so
 * callers never mistake a transient hiccup for a dead target.
 */
export async function listNativeCdpTargets(
  portOverride?: number | null,
): Promise<NativeCdpTarget[] | null> {
  const port = portOverride ?? getNativeCdpPort();
  if (!port) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(1500),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Array<{ id?: unknown; type?: unknown; url?: unknown }>;
    if (!Array.isArray(data)) return null;
    return data
      .filter(
        (t): t is { id: string; type: string; url: string } =>
          typeof t?.id === "string" && t.type === "page" && typeof t.url === "string",
      )
      .map((t) => ({ id: t.id, type: t.type, url: t.url }));
  } catch {
    return null;
  }
}

async function verifyNativeTargetAlive(key: string): Promise<boolean> {
  const binding = nativeBindings.get(key);
  if (!binding) return false;
  const targets = await listNativeCdpTargets(binding.port);
  // Endpoint unreachable: unknown, keep the binding (avoid false clears).
  if (!targets) return true;
  const found = targets.find((t) => t.id === binding.targetId);
  if (!found) return false;
  if (nativeBindings.get(key) === binding) {
    binding.url = found.url;
    binding.verifiedAt = Date.now();
  }
  return true;
}

/**
 * The CLI reports this when it spawned a daemon that closed the socket before
 * answering (slow startup, usually the first attach to a fresh pane). The
 * command may not have run, so it is only retried where that is harmless.
 */
function isDaemonStartError(error: string | undefined): boolean {
  return (
    !!error &&
    /Invalid response: EOF|daemon may be busy or unresponsive|ECONNRESET|socket hang up|broken pipe|timed out waiting for daemon/i.test(
      error,
    )
  );
}

function isNonInputFillError(error: string | undefined): boolean {
  if (!error) return false;
  if (/not found|no element|no node|does not exist|detached|timed out|timeout|strict mode/i.test(error)) {
    return false;
  }
  return true;
}

function formatBrowserOpenError(
  baseError: string,
  normalizedUrl: string,
  isLoopbackUrl: boolean,
): string {
  const refused = /ERR_CONNECTION_REFUSED|ECONNREFUSED|connection refused/i.test(baseError);
  if (isLoopbackUrl && refused) {
    return (
      `${baseError} The dev server is not accepting connections at ${normalizedUrl}: ` +
      `it may still be starting or listening on another port. Check the running command output ` +
      `for the URL it printed (Vite prints "Local: http://localhost:<port>/") and open that exact URL.`
    );
  }
  if (/ERR_NAME_NOT_RESOLVED|ENOTFOUND|getaddrinfo/i.test(baseError)) {
    return `${baseError} DNS resolution failed for ${normalizedUrl}. Check the hostname or network connection.`;
  }
  if (/ERR_CERT_|SSL_PROTOCOL|certificate/i.test(baseError)) {
    return `${baseError} TLS certificate verification failed for ${normalizedUrl}.`;
  }
  if (isBrowserLaunchCrashError(baseError)) {
    return formatBrowserLaunchError(baseError);
  }
  if (/ERR_TIMED_OUT|timed out/i.test(baseError)) {
    return `${baseError} Timed out loading ${normalizedUrl}. The target server may be slow or unreachable; you can open a different URL immediately.`;
  }
  return baseError;
}

/**
 * Pin the session's agent-browser daemon to its bound WebView2 target:
 * `tab <targetId>` switch first (unpinned), then any command with
 * `--pin-tab` so the binding sticks across daemon restarts. Uses
 * runCliOnce directly because callers already hold the per-session CLI
 * chain (runCli would deadlock re-entering it).
 */
async function ensureNativePinned(
  key: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const binding = nativeBindings.get(key);
  if (!binding) return err("No native browser binding for session.");
  if (nativePinnedKeys.has(key)) return { ok: true };
  let switched = await runCliOnce(["tab", binding.targetId], key);
  // A tab switch is idempotent and never navigates: safe to re-send when the
  // daemon startup was too slow to answer. Without this, the first URL opened
  // in a fresh pane fails even though the browser itself is healthy.
  for (let attempt = 1; attempt <= 2 && !switched.ok; attempt++) {
    if (!isDaemonStartError(switched.error)) break;
    if (nativeBindings.get(key) !== binding) break;
    await new Promise((r) => setTimeout(r, 200 * attempt));
    switched = await runCliOnce(["tab", binding.targetId], key);
  }
  if (!switched.ok) {
    return err(switched.error || "Failed to attach to native browser tab.");
  }
  // A concurrent rebind/unbind superseded us while the switch was in flight.
  if (nativeBindings.get(key) !== binding) {
    return err("Native browser binding changed during attach.");
  }
  nativePinnedKeys.add(key);
  // Establish strict pinning against the tab selected above. `--pin-tab` is
  // only safe once a tab is bound: on a fresh attach it would open a new tab.
  const verify = await runCliOnce(["tab", "list", "--json"], key, { pinTab: true });
  if (!verify.ok) {
    nativePinnedKeys.delete(key);
    return err(verify.error || "Failed to verify native browser attach.");
  }
  if (nativeBindings.get(key) !== binding) {
    nativePinnedKeys.delete(key);
    return err("Native browser binding changed during attach.");
  }
  try {
    const parsed = JSON.parse(verify.stdout) as {
      data?: { tabs?: Array<{ active?: unknown; targetId?: unknown }> };
    };
    const active = parsed?.data?.tabs?.find((t) => t?.active === true);
    if (!active || active.targetId !== binding.targetId) {
      nativePinnedKeys.delete(key);
      return err("Native browser attach pinned the wrong tab.");
    }
  } catch {
    nativePinnedKeys.delete(key);
    return err("Failed to verify native browser attach.");
  }
  binding.verifiedAt = Date.now();
  return { ok: true };
}

/**
 * Bind a session to a WebView2 page target (the native pane the user sees).
 * Closes any owned-Chromium daemon for the session first so the agent
 * switches to driving the visible page. Recording only: the agent daemon
 * pins lazily on first use (see runCli) so merely viewing the page never
 * enables CDP domains on it.
 */
export async function bindNativeSession(
  sessionKey: string,
  targetId: string,
  portOverride?: number | null,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const key = getCleanSessionKey(sessionKey);
  // The shell-injected env port is authoritative; a caller-supplied port is
  // honored only when env is absent (dev servers outside the sidecar).
  const effectivePort =
    getNativeCdpPort() ??
    parseNativeCdpPort(portOverride != null ? String(portOverride) : undefined);
  if (!effectivePort) {
    return err("Native browser CDP endpoint is unavailable.");
  }
  if (!/^[A-Fa-f0-9-]{8,64}$/.test(targetId)) {
    return err("Invalid native browser target id.");
  }
  if (hasDuplicateNativeTarget(key, targetId)) {
    return err("Native browser target is already bound to another session.");
  }
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  nativeBindGates.set(key, gate);
  try {
    return await reserveNativeBinding(key, targetId, effectivePort);
  } finally {
    release();
    if (nativeBindGates.get(key) === gate) nativeBindGates.delete(key);
  }
}

function hasDuplicateNativeTarget(key: string, targetId: string): boolean {
  return [...nativeBindings.entries()].some(
    ([otherKey, other]) => otherKey !== key && other.targetId === targetId,
  );
}

async function reserveNativeBinding(
  key: string,
  targetId: string,
  effectivePort: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  // Verify the CDP target exists BEFORE tearing down an existing working
  // owned session, so a stale bind request never destroys an active session.
  const targets = await listNativeCdpTargets(effectivePort);
  if (!targets) {
    return err("Native browser CDP endpoint is unreachable.");
  }
  const found = targets.find((t) => t.id === targetId);
  if (!found) {
    return err("Native browser target not found (stale binding).");
  }
  if (hasDuplicateNativeTarget(key, targetId)) {
    return err("Native browser target is already bound to another session.");
  }
  const previous = nativeBindings.get(key);
  if (previous) {
    // Release the previous pane's daemon under its own session name; the new
    // binding will use a target-scoped name and cannot inherit its state.
    await runCliOnce(["close"], key, {
      cliSession: nativeCliSessionName(key, previous),
      pinTab: false,
    }).catch(() => {});
  } else {
    await runCli(["close"], key).catch(() => {});
  }
  // If another bind/unbind superseded us during close, do not clobber it.
  if (nativeBindings.get(key) !== previous) {
    return err("Native browser binding was superseded.");
  }
  // Reserve synchronously (duplicate re-check + set with no await between)
  // so concurrent binds cannot both claim the same target or clobber
  // whichever binding is current.
  if (hasDuplicateNativeTarget(key, targetId)) {
    return err("Native browser target is already bound to another session.");
  }
  const reservation: NativeBinding = {
    targetId,
    port: effectivePort,
    url: found.url,
    verifiedAt: Date.now(),
  };
  nativeBindings.set(key, reservation);
  nativePinnedKeys.delete(key);
  guardTierBySession.delete(key);
  return { ok: true };
}

/** Detach a session from its native pane (daemon close is best-effort). */
export async function unbindNativeSession(
  sessionKey: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const key = getCleanSessionKey(sessionKey);
  const binding = nativeBindings.get(key);
  if (!binding) return { ok: true };
  clearNativeBinding(key);
  guardTierBySession.delete(key);
  await runCliOnce(["close"], key, { cliSession: nativeCliSessionName(key, binding) }).catch(
    () => {},
  );
  return { ok: true };
}

/** Record a URL the user navigated to inside the native pane. */
export async function syncNativeSessionUrl(
  sessionKey: string,
  url: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const key = getCleanSessionKey(sessionKey);
  const binding = nativeBindings.get(key);
  if (!binding) return err("No native browser binding for session.");
  // Drop stale URL reports from an old page while an open() navigation is
  // actively in flight, so trailing events cannot clobber the new URL.
  if (inFlightNavBySession.has(key)) {
    return { ok: true };
  }
  const trimmed = url.trim();
  const session = sessions.get(key);
  if (!session) {
    // The panel reports the typed URL before the first open creates a
    // session; recording it on the binding keeps the sync a success.
    if (trimmed && trimmed.length <= MAX_URL_LEN) binding.url = trimmed;
    return { ok: true };
  }
  if (!trimmed || trimmed.length > MAX_URL_LEN) return err("Invalid URL.");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return err("Invalid URL.");
  }
  if (!["http:", "https:", "about:"].includes(parsed.protocol)) {
    return { ok: true };
  }
  touchSession(key);
  if (trimmed !== session.url) {
    const prevTrust = session.trust;
    binding.url = trimmed;
    session.url = trimmed;
    session.trust = classifyBrowserTrust(trimmed).tier;
    session.seq = nextSeq();
    emitSessionChange(key, session);
    if (session.trust !== prevTrust) {
      void resetNetworkGuards(key, session.trust === "public").catch(() => {});
    }
  }
  return { ok: true };
}

function formatBrowserLaunchError(baseError: string): string {
  if (isBrowserLaunchCrashError(baseError)) {
    return (
      `${baseError} Browser launch failed even after clearing stale profile locks, ` +
      `switching to an ephemeral profile, and checking alternate Chromium binaries. ` +
      `Close any stuck headless Edge/Chrome processes or run 'agent-browser doctor --fix'.`
    );
  }
  return baseError;
}

/**
 * Recover from Chrome/Edge exiting early before writing DevToolsActivePort:
 * 1) Tear down any stale daemon state and remove stale lockfiles inside our profile dir.
 * 2) Retry once with an ephemeral profile (bypasses locked orphan profile dirs).
 * 3) If it still exits early, fall back to the next detected Chromium binary (e.g.
 *    chrome-headless-shell in ms-playwright or Chrome/Brave).
 */
async function recoverOwnedBrowserLaunch(
  key: string,
  launchArgs: string[],
  navGen: number,
): Promise<RunResult> {
  await cleanupStaleProfileLocks(getBrowserProfileDir(key));
  await runCli(["close"], key, { timeoutMs: 3_000 }).catch(() => {});
  if (navGenerationBySession.get(key) !== navGen) {
    return { ok: false, stdout: "", stderr: "", error: "Navigation superseded by a newer open request." };
  }
  ephemeralProfileSessions.add(key);

  let retry = await runCli(launchArgs, key);
  if (retry.ok || !isBrowserLaunchCrashError(retry.error)) return retry;

  const tried = new Set<string>();
  const current = executableOverrideBySession.get(key) ?? resolveBrowserExecutablePath().executablePath;
  if (current) tried.add(current.toLowerCase());

  for (const candidate of collectBrowserExecutableCandidates()) {
    if (navGenerationBySession.get(key) !== navGen) {
      return { ok: false, stdout: "", stderr: "", error: "Navigation superseded by a newer open request." };
    }
    if (tried.has(candidate.executablePath.toLowerCase())) continue;
    tried.add(candidate.executablePath.toLowerCase());
    await runCli(["close"], key, { timeoutMs: 3_000 }).catch(() => {});
    executableOverrideBySession.set(key, candidate.executablePath);
    retry = await runCli(launchArgs, key);
    if (retry.ok || !isBrowserLaunchCrashError(retry.error)) return retry;
  }
  // Do not leave the session pinned to a failed fallback binary.
  executableOverrideBySession.delete(key);
  return retry;
}

/** Opens a URL in the session, returning an interactive snapshot and page title. */
export async function browserOpen(
  url: string,
  sessionKey = "default",
  opts?: { ignoreHttpsErrors?: boolean; viewport?: BrowserViewport },
): Promise<
  | { ok: true; session: BrowserSession; title: string; snapshot: string; trust: BrowserTrustTier }
  | { ok: false; error: string }
> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (typeof url !== "string" || url.length > MAX_URL_LEN) {
    return err(`Invalid URL. Must be ≤${MAX_URL_LEN} chars.`);
  }
  const trimmedUrl = url.trim();
  const normalizedUrl =
    /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::\d+)?(?:\/.*)?$/i.test(trimmedUrl)
      ? `http://${trimmedUrl}`
      : trimmedUrl;
  const blocked = await checkUrlHost(normalizedUrl);
  if (blocked) return err(blocked);
  const requestedTrust = classifyBrowserTrust(normalizedUrl).tier;
  const vp = normalizeViewport(opts?.viewport);
  const hadSession = sessions.has(key);
  if (!hadSession) {
    dprBySession.set(key, vp.dpr);
  } else if (opts?.viewport?.deviceScaleFactor !== undefined) {
    dprBySession.set(key, vp.dpr);
  }

  const navGen = bumpNavGeneration(key);
  beginInFlightNav(key);
  try {
    // The panel creates the pane and binds it in parallel with the first open;
    // deciding before that bind lands launches an owned Chromium that the user
    // cannot see (and the pane stays blank).
    await waitForNativeBind(key);
    // Native-attached sessions navigate the visible WebView2 pane instead of
    // launching Chromium; a dead target (pane closed) falls back to owned.
    let nativeAttached = false;
    const bindingAtOpen = nativeBindings.get(key);
    if (bindingAtOpen) {
      if (await verifyNativeTargetAlive(key)) {
        nativeAttached = true;
        const pinned = await ensureNativePinned(key);
        if (!pinned.ok) {
          clearNativeBindingIf(key, bindingAtOpen);
          guardTierBySession.delete(key);
          nativeAttached = false;
        }
      } else {
        clearNativeBindingIf(key, bindingAtOpen);
        guardTierBySession.delete(key);
      }
    }

    if (!sessions.has(key) && !nativeAttached) {
      // Launch on a blank page: without an explicit URL the daemon opens its
      // default homepage, which then competes with the requested tab for the
      // screencast/CDP target.
      const launchArgs = ["open", ...(opts?.ignoreHttpsErrors ? ["--ignore-https-errors"] : []), "about:blank"];
      let launchRes = await runCli(launchArgs, key);
      if (!launchRes.ok && isBrowserLaunchCrashError(launchRes.error)) {
        launchRes = await recoverOwnedBrowserLaunch(key, launchArgs, navGen);
      }
      if (!launchRes.ok) {
        dprBySession.delete(key);
        viewportBySession.delete(key);
        const rt = getBrowserRuntimeStatus();
        if (!rt.ready) {
          return err(
            "No integrated Chromium runtime found. Click 'Provision Integrated Browser' in the Browser panel to install it.",
          );
        }
        return err(formatBrowserLaunchError(launchRes.error || `Failed to launch browser for ${normalizedUrl}.`));
      }
      guardTierBySession.delete(key);
    }

    await syncNetworkGuards(key, requestedTrust === "public");
    if (
      !nativeAttached &&
      (!hadSession || opts?.viewport?.deviceScaleFactor !== undefined)
    ) {
      viewportBySession.set(key, { width: vp.width, height: vp.height, deviceScaleFactor: vp.dpr });
      try {
        await runCli(["set", "viewport", String(vp.width), String(vp.height), String(vp.dpr)], key);
      } catch {
        /* best-effort HiDPI viewport */
      }
    }

    const isLoopbackUrl = /^https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::\d+)?(?:\/|$)/i.test(
      normalizedUrl,
    );
    const openFlags = opts?.ignoreHttpsErrors ? ["--ignore-https-errors"] : [];
    let openRes = await runCli(["open", ...openFlags, normalizedUrl], key);
    if (!openRes.ok && !nativeAttached && isBrowserLaunchCrashError(openRes.error)) {
      const recovered = await recoverOwnedBrowserLaunch(
        key,
        ["open", ...openFlags, "about:blank"],
        navGen,
      );
      if (recovered.ok) {
        guardTierBySession.delete(key);
        await syncNetworkGuards(key, requestedTrust === "public");
        const savedVp = viewportBySession.get(key) ?? {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: vp.dpr,
        };
        await runCli(
          ["set", "viewport", String(savedVp.width), String(savedVp.height), String(savedVp.deviceScaleFactor ?? vp.dpr)],
          key,
        ).catch(() => {});
        openRes = await runCli(["open", ...openFlags, normalizedUrl], key);
      } else {
        openRes = recovered;
      }
    }
    if (isLoopbackUrl) {
      // Dev servers take a moment to accept connections, and `localhost` may
      // resolve to an address family the server is not bound to. Alternate the
      // host quickly on retry so a 127.0.0.1-only (or IPv6-only) server opens
      // without stalling through long sleeps.
      const alternateUrl = alternateLoopbackHost(normalizedUrl);
      const candidates = alternateUrl ? [normalizedUrl, alternateUrl] : [normalizedUrl];
      for (let attempt = 1; attempt < 5 && !openRes.ok; attempt++) {
        if (navGenerationBySession.get(key) !== navGen) {
          return err("Navigation superseded by a newer open request.");
        }
        const msg = openRes.error || "";
        if (!/ERR_CONNECTION_REFUSED|ECONNREFUSED|connection refused/i.test(msg)) break;
        await new Promise((r) => setTimeout(r, Math.min(800, 200 * attempt)));
        if (navGenerationBySession.get(key) !== navGen) {
          return err("Navigation superseded by a newer open request.");
        }
        const target = attempt === 1 ? normalizedUrl : candidates[attempt % candidates.length];
        openRes = await runCli(["open", ...openFlags, target], key);
      }
    }
    if (!openRes.ok) {
      if (!hadSession && !nativeAttached) {
        dprBySession.delete(key);
        viewportBySession.delete(key);
        guardTierBySession.delete(key);
        void runCli(["close"], key).catch(() => {});
      } else {
        // Leave the browser on the last good page instead of Chromium's error
        // document, using a short bounded timeout so a dead/slow old URL never
        // holds back the error return or the agent's next browser_open.
        const previousUrl = sessions.get(key)?.url;
        const canRestore =
          previousUrl &&
          !isBrowserInternalPageUrl(previousUrl) &&
          previousUrl !== normalizedUrl;
        const restoreUrl = canRestore ? previousUrl : "about:blank";
        await runCli(["open", restoreUrl], key, { timeoutMs: RESTORE_PREV_TIMEOUT_MS }).catch(() => {});
      }
      const baseError = openRes.error || `Failed to open ${normalizedUrl}.`;
      return err(formatBrowserOpenError(baseError, normalizedUrl, isLoopbackUrl));
    }
    await runCli(["wait", "--load", "domcontentloaded"], key, {
      timeoutMs: DOM_READY_WAIT_TIMEOUT_MS,
    }).catch(() => {});

    const postNav = await inspectCurrentUrlSsrf(key, normalizedUrl);
    if (postNav.blocked) {
      return err(postNav.blocked);
    }

    const finalUrl = postNav.url && postNav.url !== "about:blank" ? postNav.url : normalizedUrl;
    const finalTrust = classifyBrowserTrust(finalUrl).tier;
    if (finalTrust !== requestedTrust) {
      await syncNetworkGuards(key, finalTrust === "public");
    }

    const [snapResult, title] = await Promise.all([
      snapshotCompact(key),
      getTitle(key),
    ]);
    // Keep the session id stable for the lifetime of the conversation; a fresh
    // id on every open made callers believe each navigation was a new browser.
    const session: BrowserSession = sessions.get(key) ?? {
      id: randomUUID(),
      url: finalUrl,
      title: "",
      createdAt: Date.now(),
      trust: finalTrust,
      seq: nextSeq(),
    };
    session.url = finalUrl;
    session.title = title;
    session.trust = finalTrust;
    session.createdAt = Date.now();
    session.seq = nextSeq();
    sessions.set(key, session);

    void startDownloadsWatcher();
    emitSessionChange(key, session);

    return {
      ok: true,
      session,
      title,
      snapshot: snapResult.ok ? snapResult.stdout : "",
      trust: session.trust,
    };
  } finally {
    endInFlightNav(key);
  }
}

/** Re-run the compact interactive snapshot. */
export async function browserSnapshot(
  sessionKey = "default",
): Promise<
  | { ok: true; snapshot: string }
  | { ok: false; error: string }
> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) return err("No active browser session. Open a URL first.");
  touchSession(key);
  const postNavBlocked = await enforceCurrentUrlSsrf(key);
  if (postNavBlocked) return err(postNavBlocked);
  const r = await snapshotCompact(key);
  if (!r.ok) return err(r.error || "Failed to capture snapshot.");
  return { ok: true, snapshot: r.stdout };
}

function isUnknownRefError(msg: string): boolean {
  return /unknown ref/i.test(msg ?? "");
}

async function freshSnapshotAfterStaleRef(key: string): Promise<string | undefined> {
  try {
    const snap = await snapshotCompact(key);
    if (snap.ok) {
      await syncSessionState(key).catch(() => null);
      return snap.stdout;
    }
  } catch {
    /* best-effort only */
  }
  return undefined;
}

function unknownRefError(ref: string): string {
  return (
    `Unknown ref ${ref} — it is not in the current page snapshot ` +
    `(the page changed since that ref was issued). ` +
    `@eN and eN denote the same element — do NOT flap formats. ` +
    `Pick a ref from the fresh snapshot below and retry.`
  );
}

function parseBoundingBoxOutput(
  raw: string,
): { x: number; y: number; width: number; height: number } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const pickBox = (v: unknown): { x: number; y: number; width: number; height: number } | null => {
    if (!v || typeof v !== "object") return null;
    const rec = v as Record<string, unknown>;
    if (
      typeof rec.x === "number" &&
      Number.isFinite(rec.x) &&
      typeof rec.y === "number" &&
      Number.isFinite(rec.y) &&
      typeof rec.width === "number" &&
      Number.isFinite(rec.width) &&
      typeof rec.height === "number" &&
      Number.isFinite(rec.height)
    ) {
      return { x: rec.x, y: rec.y, width: rec.width, height: rec.height };
    }
    return null;
  };
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const data =
      parsed.data && typeof parsed.data === "object"
        ? (parsed.data as Record<string, unknown>)
        : undefined;
    return (
      pickBox(data?.box) ??
      pickBox(parsed.box) ??
      pickBox(data) ??
      pickBox(parsed)
    );
  } catch {
    const m =
      /x["']?\s*[:=]\s*(-?\d+(?:\.\d+)?)[\s,]+y["']?\s*[:=]\s*(-?\d+(?:\.\d+)?)[\s,]+(?:width|w)["']?\s*[:=]\s*(\d+(?:\.\d+)?)[\s,]+(?:height|h)["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(
        trimmed,
      );
    if (!m) return null;
    return {
      x: Number(m[1]),
      y: Number(m[2]),
      width: Number(m[3]),
      height: Number(m[4]),
    };
  }
}

async function resolveElementCenter(
  key: string,
  selector: string,
): Promise<{ x: number; y: number; width?: number; height?: number }> {
  try {
    const r = await runCli(["get", "box", selector, "--json"], key, {
      timeoutMs: BOX_LOOKUP_TIMEOUT_MS,
    });
    if (r.ok && r.stdout.trim()) {
      const box = parseBoundingBoxOutput(r.stdout);
      if (box) {
        return {
          x: Math.round(box.x + box.width / 2),
          y: Math.round(box.y + box.height / 2),
          width: Math.max(0, Math.round(box.width)),
          height: Math.max(0, Math.round(box.height)),
        };
      }
    }
  } catch {
    /* best-effort bounding box lookup */
  }
  return getFallbackCursorCoords(key);
}

async function handleCliTargetError(
  key: string,
  refOrSelector: string,
  isRef: boolean,
  cliError: string | undefined,
  fallbackMessage: string,
): Promise<{ ok: false; error: string; snapshot?: string }> {
  if (isRef && isUnknownRefError(cliError || "")) {
    const snapshot = await freshSnapshotAfterStaleRef(key);
    return { ok: false, error: unknownRefError(refOrSelector), ...(snapshot ? { snapshot } : {}) };
  }
  return err(cliError || fallbackMessage);
}

async function finalizeActionSnapshot(
  key: string,
  actionLabel: string,
  waitDomLoad = true,
): Promise<{ ok: true; snapshot: string } | { ok: false; error: string }> {
  if (waitDomLoad) {
    await runCli(["wait", "--load", "domcontentloaded"], key, {
      timeoutMs: DOM_READY_WAIT_TIMEOUT_MS,
    }).catch(() => {});
  }
  const [snap, synced] = await Promise.all([snapshotCompact(key), syncSessionState(key, true)]);
  if (synced.blocked) return err(synced.blocked);
  if (!snap.ok) return err(snap.error || `${actionLabel} succeeded but snapshot failed.`);
  return { ok: true, snapshot: snap.stdout };
}

/** Validate and click an element by `@eN` ref or CSS/semantic selector. */
export async function browserClick(
  refOrSelector: string,
  sessionKey = "default",
): Promise<
  | { ok: true; snapshot: string }
  | { ok: false; error: string; snapshot?: string }
> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  const target = parseTargetSelector(refOrSelector);
  if (!target.ok) return err(target.error);
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  await ensureSessionTarget(key);

  const point = await resolveElementCenter(key, target.selector);
  emitBrowserCursor(key, { action: "move", ...point, label: refOrSelector });

  const r = await runCli(["click", target.selector], key);
  if (!r.ok) {
    scheduleCursorIdle(key);
    return handleCliTargetError(
      key,
      refOrSelector,
      target.isRef,
      r.error,
      `Failed to click ${refOrSelector}.`,
    );
  }
  emitBrowserCursor(key, { action: "click", ...point, label: refOrSelector });
  scheduleCursorIdle(key);
  return finalizeActionSnapshot(key, "Click");
}

/**
 * Fill or append text into an element by `@eN` ref or CSS selector.
 * Automatically falls back to focusing + `keyboard inserttext` when `fill`
 * encounters contenteditable or custom input widgets.
 */
export async function browserType(
  refOrSelector: string,
  text: string,
  sessionKey = "default",
  opts?: { append?: boolean; submit?: boolean },
): Promise<
  | { ok: true; snapshot: string }
  | { ok: false; error: string; snapshot?: string }
> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  const target = parseTargetSelector(refOrSelector);
  if (!target.ok) return err(target.error);
  if (typeof text !== "string" || text.length > MAX_TEXT_LEN) {
    return err(`Text too long (max ${MAX_TEXT_LEN} chars).`);
  }
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  await ensureSessionTarget(key);

  const point = await resolveElementCenter(key, target.selector);
  emitBrowserCursor(key, { action: "move", ...point, label: refOrSelector });

  const primaryCmd = opts?.append ? "type" : "fill";
  let r = await runCli([primaryCmd, target.selector, text], key);
  if (!r.ok) {
    if (target.isRef && isUnknownRefError(r.error || "")) {
      scheduleCursorIdle(key);
      const snapshot = await freshSnapshotAfterStaleRef(key);
      return { ok: false, error: unknownRefError(refOrSelector), ...(snapshot ? { snapshot } : {}) };
    }
    if (!isNonInputFillError(r.error)) {
      scheduleCursorIdle(key);
      return err(r.error || `Failed to type into ${refOrSelector}.`);
    }
    // Fallback for contenteditable / custom editors that reject standard fill().
    const focusRes = await runCli(["click", target.selector], key);
    if (focusRes.ok) {
      if (!opts?.append) {
        await runCli(["press", "Control+a"], key);
        await runCli(["press", "Backspace"], key);
      }
      r = text.length > 0 ? await runCli(["keyboard", "inserttext", text], key) : { ok: true, stdout: "", stderr: "" };
    }
    if (!r.ok) {
      scheduleCursorIdle(key);
      return err(r.error || `Failed to type into ${refOrSelector}.`);
    }
  }
  emitBrowserCursor(key, { action: "type", ...point, label: "Typing" });
  if (opts?.submit) {
    await runCli(["press", "Enter"], key);
    emitBrowserCursor(key, { action: "press", ...point, label: "Enter" });
  }
  scheduleCursorIdle(key);
  return finalizeActionSnapshot(key, "Type", Boolean(opts?.submit));
}

/** Press a key or chorded combination (e.g. `Enter`, `Control+a`, `Shift+Enter`). */
export async function browserPress(
  key: string,
  sessionKey = "default",
): Promise<
  | { ok: true; snapshot: string }
  | { ok: false; error: string }
> {
  const sKey = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (typeof key !== "string") return err("Invalid key.");
  const k = key === " " ? "Space" : key.trim();
  const isPrintable = /^[a-zA-Z0-9]$/.test(k);
  if (!isPrintable && !KEY_ALLOWLIST.has(k) && !CHORD_KEY_RE.test(k)) {
    return err(
      "Key not allowed. Use a single alnum char, standard key (" +
        Array.from(KEY_ALLOWLIST).join(", ") +
        "), or modifier chord (e.g. Control+a, Shift+Enter).",
    );
  }
  if (!sessions.has(sKey)) return err("No active browser session.");
  touchSession(sKey);
  await ensureSessionTarget(sKey);
  const cliKey = k.replace(/\bCtrl\+/g, "Control+");
  const r = await runCli(["press", cliKey], sKey);
  if (!r.ok) return err(r.error || `Failed to press ${k}.`);
  const point = getFallbackCursorCoords(sKey);
  emitBrowserCursor(sKey, { action: "press", x: point.x, y: point.y, label: k });
  scheduleCursorIdle(sKey);
  return finalizeActionSnapshot(sKey, "Press");
}

const SCREENSHOT_MAX_AGE_MS = 300_000;

async function cleanupOldScreenshots(): Promise<void> {
  try {
    const now = Date.now();
    const files = await readdir(SCREENSHOT_DIR).catch(() => [] as string[]);
    for (const f of files) {
      const fp = path.join(SCREENSHOT_DIR, f);
      try {
        const st = await stat(fp);
        if (now - st.mtimeMs > SCREENSHOT_MAX_AGE_MS) {
          await unlink(fp).catch(() => {});
        }
      } catch { /* skip unreadable */ }
    }
  } catch { /* ignore */ }
}

export async function browserScreenshot(
  sessionKey = "default",
): Promise<
  | { ok: true; path: string; base64: string; dataUrl: string }
  | { ok: false; error: string }
> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  const postNavBlocked = await enforceCurrentUrlSsrf(key);
  if (postNavBlocked) return err(postNavBlocked);
  try {
    await mkdir(SCREENSHOT_DIR, { recursive: true });
  } catch { /* ignore */ }
  const filename = `screenshot-${Date.now()}-${randomUUID().slice(0, 8)}.png`;
  const filePath = path.join(SCREENSHOT_DIR, filename);
  const r = await runCli(["screenshot", filePath], key);
  if (!r.ok) return err(r.error || "Failed to capture screenshot.");
  let buf: Buffer;
  try {
    buf = await readFile(filePath);
  } catch (e) {
    return err(e instanceof Error ? e.message : "Failed to read screenshot file.");
  }
  const base64 = buf.toString("base64");
  const dataUrl = `data:image/png;base64,${base64}`;
  void cleanupOldScreenshots();
  return { ok: true, path: filePath, base64, dataUrl };
}

async function readScrollMetrics(key: string): Promise<BrowserScrollMetrics | undefined> {
  const r = await runCli(
    [
      "eval",
      "JSON.stringify({x:Math.round(window.scrollX),y:Math.round(window.scrollY),maxX:Math.max(0,document.documentElement.scrollWidth-window.innerWidth),maxY:Math.max(0,document.documentElement.scrollHeight-window.innerHeight),viewportWidth:window.innerWidth,viewportHeight:window.innerHeight})",
    ],
    key,
  );
  if (!r.ok || !r.stdout.trim()) return undefined;
  try {
    const raw = r.stdout.trim();
    const parsed = JSON.parse(raw.startsWith('"') ? JSON.parse(raw) : raw) as Partial<BrowserScrollMetrics>;
    if (typeof parsed.y === "number" && typeof parsed.maxY === "number") {
      return {
        x: Number(parsed.x ?? 0),
        y: Number(parsed.y ?? 0),
        maxX: Number(parsed.maxX ?? 0),
        maxY: Number(parsed.maxY ?? 0),
        viewportWidth: Number(parsed.viewportWidth ?? 0),
        viewportHeight: Number(parsed.viewportHeight ?? 0),
      };
    }
  } catch {
    /* best-effort metrics */
  }
  return undefined;
}

/**
 * Scroll the viewport, scroll inside a matching container (`--selector`), or
 * scroll an element into view (`toElement`). Returns snapshot + scroll bounds.
 */
export async function browserScroll(
  direction: "up" | "down" | "left" | "right",
  px?: number,
  sessionKey = "default",
  opts?: { selector?: string; toElement?: string },
): Promise<
  | { ok: true; snapshot: string; scroll?: BrowserScrollMetrics }
  | { ok: false; error: string }
> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  await ensureSessionTarget(key);

  if (opts?.toElement) {
    const target = parseTargetSelector(opts.toElement);
    if (!target.ok) return err(target.error);
    const r = await runCli(["scrollintoview", target.selector], key);
    if (!r.ok) return err(r.error || `Failed to scroll ${opts.toElement} into view.`);
    const point = await resolveElementCenter(key, target.selector);
    emitBrowserCursor(key, {
      action: "scroll",
      ...point,
      direction,
      label: `Scroll to ${opts.toElement}`,
    });
  } else {
    if (!SCROLL_DIRS.has(direction)) {
      return err("Invalid scroll direction. Use up/down/left/right.");
    }
    let amount = 300;
    if (px !== undefined) {
      if (typeof px !== "number" || !Number.isFinite(px) || px < 1 || px > 10000) {
        return err("Invalid scroll amount (1–10000 px).");
      }
      amount = Math.floor(px);
    }
    const scrollArgs = ["scroll", direction, String(amount)];
    let selectorTarget: string | undefined;
    if (opts?.selector) {
      const target = parseTargetSelector(opts.selector);
      if (!target.ok) return err(target.error);
      selectorTarget = target.selector;
      scrollArgs.push("--selector", target.selector);
    }
    const r = await runCli(scrollArgs, key);
    if (!r.ok) return err(r.error || "Failed to scroll.");
    const point = selectorTarget
      ? await resolveElementCenter(key, selectorTarget)
      : getFallbackCursorCoords(key);
    const deltaX = direction === "left" ? -amount : direction === "right" ? amount : 0;
    const deltaY = direction === "up" ? -amount : direction === "down" ? amount : 0;
    emitBrowserCursor(key, {
      action: "scroll",
      ...point,
      deltaX,
      deltaY,
      direction,
      label: `Scroll ${direction}`,
    });
  }
  scheduleCursorIdle(key);

  const [snap, metrics, synced] = await Promise.all([
    snapshotCompact(key),
    readScrollMetrics(key),
    syncSessionState(key, true),
  ]);
  if (synced.blocked) return err(synced.blocked);
  if (!snap.ok) return err(snap.error || "Scroll succeeded but snapshot failed.");
  return { ok: true, snapshot: snap.stdout, ...(metrics ? { scroll: metrics } : {}) };
}

/** Hover over an element by `@eN` ref or CSS selector. */
export async function browserHover(
  refOrSelector: string,
  sessionKey = "default",
): Promise<{ ok: true; snapshot: string } | { ok: false; error: string; snapshot?: string }> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  const target = parseTargetSelector(refOrSelector);
  if (!target.ok) return err(target.error);
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  await ensureSessionTarget(key);

  const point = await resolveElementCenter(key, target.selector);
  emitBrowserCursor(key, { action: "move", ...point, label: refOrSelector });

  const r = await runCli(["hover", target.selector], key);
  if (!r.ok) {
    scheduleCursorIdle(key);
    return handleCliTargetError(
      key,
      refOrSelector,
      target.isRef,
      r.error,
      `Failed to hover ${refOrSelector}.`,
    );
  }
  emitBrowserCursor(key, { action: "hover", ...point, label: refOrSelector });
  scheduleCursorIdle(key);
  return finalizeActionSnapshot(key, "Hover", false);
}

/** Select option(s) on a `<select>` element by value or visible label. */
export async function browserSelect(
  refOrSelector: string,
  values: string | string[],
  sessionKey = "default",
): Promise<{ ok: true; snapshot: string } | { ok: false; error: string; snapshot?: string }> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  const target = parseTargetSelector(refOrSelector);
  if (!target.ok) return err(target.error);
  const vals = (Array.isArray(values) ? values : [values]).map((v) => String(v));
  if (vals.length === 0 || vals.some((v) => v.length > MAX_TEXT_LEN)) {
    return err("Invalid select values.");
  }
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  await ensureSessionTarget(key);

  const point = await resolveElementCenter(key, target.selector);
  emitBrowserCursor(key, { action: "move", ...point, label: refOrSelector });

  const r = await runCli(["select", target.selector, ...vals], key);
  if (!r.ok) {
    scheduleCursorIdle(key);
    return handleCliTargetError(
      key,
      refOrSelector,
      target.isRef,
      r.error,
      `Failed to select on ${refOrSelector}.`,
    );
  }
  emitBrowserCursor(key, { action: "select", ...point, label: vals[0] });
  scheduleCursorIdle(key);
  return finalizeActionSnapshot(key, "Select");
}

/** Wait for a selector, text, URL pattern, load state, JS predicate, or ms delay. */
export async function browserWait(
  opts: {
    selector?: string;
    text?: string;
    url?: string;
    load?: "load" | "domcontentloaded" | "networkidle";
    ms?: number;
  },
  sessionKey = "default",
): Promise<{ ok: true; snapshot: string } | { ok: false; error: string }> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  await ensureSessionTarget(key);

  let waitArgs: string[];
  if (opts.selector) {
    const target = parseTargetSelector(opts.selector);
    if (!target.ok) return err(target.error);
    waitArgs = ["wait", target.selector];
  } else if (opts.text) {
    if (opts.text.length > MAX_TEXT_LEN) return err("Wait text too long.");
    waitArgs = ["wait", "--text", opts.text];
  } else if (opts.url) {
    if (opts.url.length > MAX_URL_LEN) return err("Wait URL pattern too long.");
    waitArgs = ["wait", "--url", opts.url];
  } else if (opts.load) {
    waitArgs = ["wait", "--load", opts.load];
  } else if (typeof opts.ms === "number") {
    const ms = Math.max(50, Math.min(25_000, Math.floor(opts.ms)));
    waitArgs = ["wait", String(ms)];
  } else {
    return err("Specify selector, text, url, load, or ms for browserWait.");
  }

  const r = await runCli(waitArgs, key);
  if (!r.ok) return err(r.error || "Wait condition timed out or failed.");
  const synced = await syncSessionState(key, true);
  if (synced.blocked) return err(synced.blocked);
  const snap = await snapshotCompact(key);
  if (!snap.ok) return err(snap.error || "Wait succeeded but snapshot failed.");
  return { ok: true, snapshot: snap.stdout };
}

/** Reload the active page. */
export async function browserReload(
  sessionKey = "default",
): Promise<{ ok: true; snapshot: string; session: BrowserSession | null } | { ok: false; error: string }> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  await ensureSessionTarget(key);
  const r = await runCli(["reload"], key);
  if (!r.ok) return err(r.error || "Failed to reload page.");
  await runCli(["wait", "--load", "domcontentloaded"], key, {
    timeoutMs: DOM_READY_WAIT_TIMEOUT_MS,
  }).catch(() => {});
  const synced = await syncSessionState(key, true);
  if (synced.blocked) return err(synced.blocked);
  const snap = await snapshotCompact(key);
  if (!snap.ok) return err(snap.error || "Reload succeeded but snapshot failed.");
  return { ok: true, snapshot: snap.stdout, session: sessions.get(key) ?? null };
}

/** Read (or clear) browser console logs from the active session. */
export async function browserConsole(
  opts?: { clear?: boolean },
  sessionKey = "default",
): Promise<{ ok: true; output: string } | { ok: false; error: string }> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  await ensureSessionTarget(key);
  const r = await runCli(["console", ...(opts?.clear ? ["--clear"] : [])], key);
  if (!r.ok) return err(r.error || "Failed to fetch console output.");
  return { ok: true, output: r.stdout.trim() };
}

/** Read (or clear) uncaught page errors from the active session. */
export async function browserErrors(
  opts?: { clear?: boolean },
  sessionKey = "default",
): Promise<{ ok: true; output: string } | { ok: false; error: string }> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  await ensureSessionTarget(key);
  const r = await runCli(["errors", ...(opts?.clear ? ["--clear"] : [])], key);
  if (!r.ok) return err(r.error || "Failed to fetch page errors.");
  return { ok: true, output: r.stdout.trim() };
}

const DOWNLOAD_TEMP_SUFFIX_RE = /\.(?:crdownload|part|tmp|opdownload|download)$/i;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const MAX_TRACKED_DOWNLOADS_PER_USER = 100;

const trackedDownloadsByUser: Map<string, BrowserDownloadItem[]> =
  browserGlobal.__hermosBrowserDownloads ??
  (() => {
    const map = new Map<string, BrowserDownloadItem[]>();
    browserGlobal.__hermosBrowserDownloads = map;
    return map;
  })();

const downloadWatchTimers: Map<string, ReturnType<typeof setTimeout>> =
  browserGlobal.__hermosBrowserDownloadTimers ??
  (() => {
    const map = new Map<string, ReturnType<typeof setTimeout>>();
    browserGlobal.__hermosBrowserDownloadTimers = map;
    return map;
  })();

const emittedDownloadMtimes: Map<string, number> =
  browserGlobal.__hermosBrowserDownloadEmitted ??
  (() => {
    const map = new Map<string, number>();
    browserGlobal.__hermosBrowserDownloadEmitted = map;
    return map;
  })();

function getDownloadMetaPath(): string {
  return path.join(APP_DATA_DIR, "browser-downloads-meta.json");
}

function getDownloadUserBucket(sessionKey = "default"): string {
  const clean = getCleanSessionKey(sessionKey);
  const root = clean.split(":")[0] || "default";
  return safeUserId(root);
}

async function ensureDownloadsMetadataLoaded(): Promise<void> {
  if (browserGlobal.__hermosBrowserDownloadsLoaded) return;
  browserGlobal.__hermosBrowserDownloadsLoaded = true;
  try {
    const raw = await readFile(getDownloadMetaPath(), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return;
    for (const [bucket, list] of Object.entries(parsed)) {
      if (!Array.isArray(list)) continue;
      const cleanItems: BrowserDownloadItem[] = [];
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        if (
          typeof rec.fileName === "string" &&
          typeof rec.filePath === "string" &&
          typeof rec.downloadsDir === "string" &&
          typeof rec.sizeBytes === "number" &&
          typeof rec.modifiedAt === "number"
        ) {
          cleanItems.push({
            fileName: rec.fileName,
            filePath: rec.filePath,
            downloadsDir: rec.downloadsDir,
            sizeBytes: rec.sizeBytes,
            modifiedAt: rec.modifiedAt,
            ...(typeof rec.url === "string" ? { url: rec.url } : {}),
            ...(rec.state === "completed" || rec.state === "in_progress" || rec.state === "failed"
              ? { state: rec.state }
              : {}),
          });
        }
      }
      if (cleanItems.length > 0) {
        trackedDownloadsByUser.set(bucket, cleanItems.slice(0, MAX_TRACKED_DOWNLOADS_PER_USER));
      }
    }
  } catch {
    /* metadata file may not exist yet */
  }
}

async function persistDownloadsMetadata(): Promise<void> {
  try {
    const metaPath = getDownloadMetaPath();
    await mkdir(path.dirname(metaPath), { recursive: true });
    const obj: Record<string, BrowserDownloadItem[]> = {};
    for (const [bucket, items] of trackedDownloadsByUser.entries()) {
      if (items.length > 0) obj[bucket] = items.slice(0, MAX_TRACKED_DOWNLOADS_PER_USER);
    }
    await writeFile(metaPath, JSON.stringify(obj, null, 2), "utf8");
  } catch {
    /* best-effort metadata persistence */
  }
}

function recordTrackedDownload(sessionKey: string, item: BrowserDownloadItem): void {
  const bucket = getDownloadUserBucket(sessionKey);
  const existing = trackedDownloadsByUser.get(bucket) ?? [];
  const filtered = existing.filter(
    (x) => !(x.fileName === item.fileName && path.resolve(x.downloadsDir) === path.resolve(item.downloadsDir)),
  );
  const next = [item, ...filtered].slice(0, MAX_TRACKED_DOWNLOADS_PER_USER);
  trackedDownloadsByUser.set(bucket, next);
  emittedDownloadMtimes.set(path.resolve(item.filePath), item.modifiedAt);
  void persistDownloadsMetadata();
}

export function sanitizeDownloadFilename(raw: string): string {
  const cleaned = path
    .basename(raw.trim())
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return `download-${Date.now()}.bin`;
  }
  const ext = path.extname(cleaned);
  let stem = ext ? cleaned.slice(0, cleaned.length - ext.length) : cleaned;
  if (!stem) stem = "download";
  if (WINDOWS_RESERVED_NAME_RE.test(stem)) {
    stem = `_${stem}`;
  }
  const maxStemLen = Math.max(1, 180 - ext.length);
  return `${stem.slice(0, maxStemLen)}${ext}`.slice(0, 180);
}

/**
 * Resolve a collision-free file destination inside `downloadDir` by appending
 * ` (1)`, ` (2)`, ... when a file of the same name already exists.
 */
async function resolveUniqueDownloadDestination(
  downloadDir: string,
  desiredFileName: string,
): Promise<{ fileName: string; filePath: string } | null> {
  const resolvedDir = path.resolve(downloadDir);
  const cleanName = sanitizeDownloadFilename(desiredFileName);
  const ext = path.extname(cleanName);
  const stem = ext ? cleanName.slice(0, cleanName.length - ext.length) : cleanName;

  for (let attempt = 0; attempt <= 999; attempt++) {
    const candidateName =
      attempt === 0 ? cleanName : `${stem.slice(0, Math.max(1, 170 - ext.length))} (${attempt})${ext}`;
    const candidatePath = path.resolve(resolvedDir, candidateName);
    const rel = path.relative(resolvedDir, candidatePath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      return null;
    }
    try {
      await lstat(candidatePath);
      continue;
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { fileName: candidateName, filePath: candidatePath };
      }
      return null;
    }
  }

  const fallbackName = `${stem.slice(0, Math.max(1, 160 - ext.length))}-${randomUUID().slice(0, 8)}${ext}`;
  const fallbackPath = path.resolve(resolvedDir, fallbackName);
  const rel = path.relative(resolvedDir, fallbackPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return { fileName: fallbackName, filePath: fallbackPath };
}

function findMostRecentActiveSessionForTimestamp(mtimeMs: number): { key: string; url: string } | null {
  let best: { key: string; url: string; createdAt: number } | null = null;
  for (const [key, sess] of sessions.entries()) {
    if (sess.createdAt <= mtimeMs + 2000 && (!best || sess.createdAt > best.createdAt)) {
      best = { key, url: sess.url, createdAt: sess.createdAt };
    }
  }
  if (!best) {
    const first = sessions.entries().next();
    if (!first.done) {
      return { key: first.value[0], url: first.value[1].url };
    }
    return null;
  }
  return { key: best.key, url: best.url };
}

async function handleObservedDownloadFile(fileName: string): Promise<void> {
  if (
    !fileName ||
    fileName.startsWith(".") ||
    DOWNLOAD_TEMP_SUFFIX_RE.test(fileName) ||
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes("\0")
  ) {
    return;
  }
  const dir = getOsDownloadsDir();
  const fullPath = path.resolve(dir, fileName);
  const rel = path.relative(path.resolve(dir), fullPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
  try {
    const st = await lstat(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return;
    const prevEmitted = emittedDownloadMtimes.get(fullPath);
    if (prevEmitted !== undefined && Math.abs(prevEmitted - st.mtimeMs) < 50) return;

    const baseline = browserGlobal.__hermosBrowserDownloadBaseline;
    const active = findMostRecentActiveSessionForTimestamp(st.mtimeMs);
    if (!active) return;
    if (baseline?.has(fileName) && st.mtimeMs < (sessions.get(active.key)?.createdAt ?? 0)) {
      return;
    }

    const item: BrowserDownloadItem = {
      fileName,
      filePath: fullPath,
      downloadsDir: dir,
      sizeBytes: st.size,
      modifiedAt: st.mtimeMs,
      ...(active.url ? { url: active.url } : {}),
      state: "completed",
    };
    recordTrackedDownload(active.key, item);
    emitBrowserDownload(active.key, item);
  } catch {
    /* file removed or still locked */
  }
}

async function startDownloadsWatcher(): Promise<void> {
  if (browserGlobal.__hermosBrowserDownloadWatcher || sessions.size === 0) return;
  const dir = getOsDownloadsDir();
  try {
    await mkdir(dir, { recursive: true });
    const existing = await readdir(dir).catch(() => [] as string[]);
    browserGlobal.__hermosBrowserDownloadBaseline = new Set(existing);
    const watcher = watch(dir, { persistent: false }, (_eventType, rawName) => {
      const name = typeof rawName === "string" ? rawName : rawName ? String(rawName) : "";
      if (!name || name.startsWith(".") || DOWNLOAD_TEMP_SUFFIX_RE.test(name)) return;
      const prevTimer = downloadWatchTimers.get(name);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        downloadWatchTimers.delete(name);
        void handleObservedDownloadFile(name);
      }, 250);
      if (typeof timer.unref === "function") timer.unref();
      downloadWatchTimers.set(name, timer);
    });
    watcher.on("error", () => {
      stopDownloadsWatcher();
    });
    if (typeof (watcher as { unref?: () => void }).unref === "function") {
      (watcher as { unref: () => void }).unref();
    }
    browserGlobal.__hermosBrowserDownloadWatcher = watcher;
  } catch {
    /* best-effort downloads watch */
  }
}

function stopDownloadsWatcher(): void {
  const watcher = browserGlobal.__hermosBrowserDownloadWatcher;
  if (watcher) {
    try {
      watcher.close();
    } catch {
      /* ignore */
    }
    browserGlobal.__hermosBrowserDownloadWatcher = null;
  }
  for (const timer of downloadWatchTimers.values()) {
    clearTimeout(timer);
  }
  downloadWatchTimers.clear();
}

function stopDownloadsWatcherIfIdle(): void {
  if (sessions.size === 0) {
    stopDownloadsWatcher();
  }
}

/**
 * Resolve a download filename strictly inside the user's OS Downloads directory.
 * Rejects traversal, path separators, control characters, and symlinks.
 */
export async function resolveBrowserDownloadPath(
  sessionKey: string,
  fileName: string,
): Promise<{ ok: true; filePath: string; fileName: string; downloadsDir: string } | { ok: false; error: string }> {
  if (typeof fileName !== "string" || !fileName.trim()) {
    return err("Missing download filename.");
  }
  if (
    fileName === "." ||
    fileName === ".." ||
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes("..") ||
    /[\0\r\n"]/.test(fileName)
  ) {
    return err("Invalid download filename.");
  }
  const downloadsDir = getBrowserDownloadDir(sessionKey);
  const dir = path.resolve(downloadsDir);
  const resolved = path.resolve(dir, fileName);
  const rel = path.relative(dir, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return err("Download path escapes sandbox directory.");
  }
  try {
    const st = await lstat(resolved);
    if (st.isSymbolicLink() || !st.isFile()) {
      return err("Download entry is not a regular file.");
    }
    const [realDir, realFile] = await Promise.all([
      realpath(dir).catch(() => null),
      realpath(resolved).catch(() => null),
    ]);
    if (realDir && realFile && !isPathInside(realFile, realDir)) {
      return err("Download path escapes downloads directory via symlink.");
    }
  } catch {
    return err("Downloaded file not found.");
  }
  return { ok: true, filePath: resolved, fileName, downloadsDir };
}

/**
 * List HermOS-downloaded files inside the user's real OS Downloads directory,
 * reconciling metadata against disk and picking up newly completed session downloads.
 */
export async function listBrowserDownloads(sessionKey = "default"): Promise<BrowserDownloadItem[]> {
  await ensureDownloadsMetadataLoaded();
  const cleanKey = getCleanSessionKey(sessionKey);
  const bucket = getDownloadUserBucket(cleanKey);
  const dir = getBrowserDownloadDir(cleanKey);
  const tracked = trackedDownloadsByUser.get(bucket) ?? [];

  // Pick up any newly completed downloads created during an active session
  const userPrefix = `${cleanKey.split(":")[0] || "default"}:`;
  let earliestSessionStart: number | null = null;
  let activeSessionUrl: string | undefined;
  for (const [k, s] of sessions.entries()) {
    if (k === cleanKey || k === (cleanKey.split(":")[0] || "default") || k.startsWith(userPrefix)) {
      if (earliestSessionStart === null || s.createdAt < earliestSessionStart) {
        earliestSessionStart = s.createdAt;
        activeSessionUrl = s.url;
      }
    }
  }

  const trackedByName = new Map<string, BrowserDownloadItem>();
  for (const item of tracked) {
    trackedByName.set(item.fileName, item);
  }

  if (earliestSessionStart !== null) {
    const baseline = browserGlobal.__hermosBrowserDownloadBaseline;
    try {
      const entries = await readdir(dir);
      for (const name of entries) {
        if (
          name.startsWith(".") ||
          DOWNLOAD_TEMP_SUFFIX_RE.test(name) ||
          trackedByName.has(name) ||
          baseline?.has(name)
        ) {
          continue;
        }
        const resolved = await resolveBrowserDownloadPath(cleanKey, name);
        if (!resolved.ok) continue;
        try {
          const st = await lstat(resolved.filePath);
          if (st.mtimeMs >= earliestSessionStart - 1000) {
            const observed: BrowserDownloadItem = {
              fileName: name,
              filePath: resolved.filePath,
              downloadsDir: dir,
              sizeBytes: st.size,
              modifiedAt: st.mtimeMs,
              ...(activeSessionUrl ? { url: activeSessionUrl } : {}),
              state: "completed",
            };
            trackedByName.set(name, observed);
            recordTrackedDownload(cleanKey, observed);
          }
        } catch {
          /* skip unreadable entry */
        }
      }
    } catch {
      /* Downloads dir may not exist yet */
    }
  }

  const verified: BrowserDownloadItem[] = [];
  for (const item of trackedByName.values()) {
    const resolved = await resolveBrowserDownloadPath(cleanKey, item.fileName);
    if (!resolved.ok) {
      if (item.state === "in_progress" && Date.now() - item.modifiedAt < 60_000) {
        verified.push(item);
      }
      continue;
    }
    try {
      const st = await lstat(resolved.filePath);
      verified.push({
        ...item,
        filePath: resolved.filePath,
        downloadsDir: dir,
        sizeBytes: st.size,
        modifiedAt: st.mtimeMs,
        state: item.state ?? "completed",
      });
    } catch {
      /* skip */
    }
  }

  verified.sort((a, b) => b.modifiedAt - a.modifiedAt);
  if (verified.length !== tracked.length) {
    trackedDownloadsByUser.set(bucket, verified.slice(0, MAX_TRACKED_DOWNLOADS_PER_USER));
    void persistDownloadsMetadata();
  }
  return verified;
}

async function snapshotDownloadDirMtimes(downloadDir: string): Promise<Map<string, number>> {
  const mtimes = new Map<string, number>();
  const entries = await readdir(downloadDir).catch(() => [] as string[]);
  for (const name of entries) {
    if (!name || name.startsWith(".") || DOWNLOAD_TEMP_SUFFIX_RE.test(name)) continue;
    try {
      const st = await lstat(path.join(downloadDir, name));
      if (!st.isSymbolicLink() && st.isFile()) {
        mtimes.set(name, st.mtimeMs);
      }
    } catch {
      /* ignore unreadable entries */
    }
  }
  return mtimes;
}

async function waitForDownloadedFileInDir(
  downloadDir: string,
  beforeMtimes: Map<string, number>,
): Promise<{ fileName: string; filePath: string; sizeBytes: number; modifiedAt: number } | null> {
  const idleDeadline = Date.now() + (process.env.NODE_ENV === "test" ? 25 : 1500);
  const activeDeadline = Date.now() + (process.env.NODE_ENV === "test" ? 150 : 12_000);

  while (Date.now() < activeDeadline) {
    const entries = await readdir(downloadDir).catch(() => [] as string[]);
    const hasTemp = entries.some((n) => n && !n.startsWith(".") && DOWNLOAD_TEMP_SUFFIX_RE.test(n));
    for (const name of entries) {
      if (!name || name.startsWith(".") || DOWNLOAD_TEMP_SUFFIX_RE.test(name)) continue;
      const full = path.join(downloadDir, name);
      try {
        const st = await lstat(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const prev = beforeMtimes.get(name);
        if (prev === undefined || st.mtimeMs > prev + 1) {
          if (!hasTemp) {
            return { fileName: name, filePath: full, sizeBytes: st.size, modifiedAt: st.mtimeMs };
          }
        }
      } catch {
        /* ignore locked/in-progress file */
      }
    }
    if (!hasTemp && Date.now() >= idleDeadline) break;
    await new Promise((r) => setTimeout(r, process.env.NODE_ENV === "test" ? 5 : 50));
  }
  return null;
}

async function moveFileSafely(srcPath: string, destPath: string): Promise<void> {
  try {
    await rename(srcPath, destPath);
  } catch {
    await copyFile(srcPath, destPath);
    await unlink(srcPath).catch(() => {});
  }
}

/** Trigger a file download by clicking an element (`@eN` ref or CSS selector) into OS Downloads. */
export async function browserDownload(
  refOrSelector: string,
  fileName?: string,
  sessionKey = "default",
): Promise<
  | { ok: true; fileName: string; path: string; filePath: string; downloadsDir: string; sizeBytes: number }
  | { ok: false; error: string; snapshot?: string }
> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  const target = parseTargetSelector(refOrSelector);
  if (!target.ok) return err(target.error);
  const sess = sessions.get(key);
  if (!sess) return err("No active browser session.");
  touchSession(key);

  const downloadDir = getBrowserDownloadDir(key);
  await mkdir(downloadDir, { recursive: true });

  let derivedName = fileName ? sanitizeDownloadFilename(fileName) : "";
  if (!derivedName) {
    const dlAttr = await runCli(["get", "attr", target.selector, "download"], key);
    if (dlAttr.ok && dlAttr.stdout.trim()) {
      derivedName = sanitizeDownloadFilename(dlAttr.stdout.trim());
    } else {
      const hrefRes = await runCli(["get", "attr", target.selector, "href"], key);
      if (hrefRes.ok && hrefRes.stdout.trim()) {
        try {
          const parsed = new URL(hrefRes.stdout.trim(), sess.url);
          const seg = parsed.pathname.split("/").filter(Boolean).pop();
          if (seg) derivedName = sanitizeDownloadFilename(decodeURIComponent(seg));
        } catch {
          /* ignore */
        }
      }
    }
  }
  if (!derivedName) {
    derivedName = `download-${Date.now()}.bin`;
  }

  const dest = await resolveUniqueDownloadDestination(downloadDir, derivedName);
  if (!dest) {
    return err("Invalid download destination.");
  }

  // Click first and watch AGENT_BROWSER_DOWNLOAD_PATH: `agent-browser download` cancels on
  // Windows/Edge and leaves subsequent clicks broken; fall back to `download` only if needed.
  const beforeMtimes = await snapshotDownloadDirMtimes(downloadDir);
  let finalFileName = dest.fileName;
  let finalFilePath = dest.filePath;
  let sizeBytes = 0;
  let modifiedAt = Date.now();
  let capturedViaClick = false;

  const clickRes = await runCli(["click", target.selector], key);
  if (!clickRes.ok) {
    if (target.isRef && isUnknownRefError(clickRes.error || "")) {
      const snapshot = await freshSnapshotAfterStaleRef(key);
      return { ok: false, error: unknownRefError(refOrSelector), ...(snapshot ? { snapshot } : {}) };
    }
  } else {
    const observed = await waitForDownloadedFileInDir(downloadDir, beforeMtimes);
    if (observed) {
      capturedViaClick = true;
      if (fileName && sanitizeDownloadFilename(fileName) !== observed.fileName) {
        const renamedDest = await resolveUniqueDownloadDestination(downloadDir, fileName);
        if (renamedDest) {
          await moveFileSafely(observed.filePath, renamedDest.filePath);
          finalFileName = renamedDest.fileName;
          finalFilePath = renamedDest.filePath;
        } else {
          finalFileName = observed.fileName;
          finalFilePath = observed.filePath;
        }
      } else {
        finalFileName = observed.fileName;
        finalFilePath = observed.filePath;
      }
      try {
        const st = await stat(finalFilePath);
        sizeBytes = st.size;
        modifiedAt = st.mtimeMs;
      } catch {
        sizeBytes = observed.sizeBytes;
        modifiedAt = observed.modifiedAt;
      }
    }
  }

  if (!capturedViaClick) {
    const r = await runCli(["download", target.selector, dest.filePath], key);
    if (!r.ok) {
      if (target.isRef && isUnknownRefError(r.error || "")) {
        const snapshot = await freshSnapshotAfterStaleRef(key);
        return { ok: false, error: unknownRefError(refOrSelector), ...(snapshot ? { snapshot } : {}) };
      }
      return err(r.error || clickRes.error || `Failed to download from ${refOrSelector}.`);
    }
    try {
      const st = await stat(dest.filePath);
      sizeBytes = st.size;
      modifiedAt = st.mtimeMs;
    } catch {
      return err("Download command finished, but the file was not written to disk.");
    }
  }

  const item: BrowserDownloadItem = {
    fileName: finalFileName,
    filePath: finalFilePath,
    downloadsDir: downloadDir,
    sizeBytes,
    modifiedAt,
    url: sess.url,
    state: "completed",
  };
  recordTrackedDownload(key, item);
  emitBrowserDownload(key, item);
  return {
    ok: true,
    fileName: finalFileName,
    path: finalFilePath,
    filePath: finalFilePath,
    downloadsDir: downloadDir,
    sizeBytes,
  };
}

export interface DownloadOsActionDeps {
  platform?: NodeJS.Platform;
  spawnFn?: typeof spawn;
}

function buildOsOpenOrRevealCommand(
  targetPath: string,
  mode: "open" | "reveal",
  isDir: boolean,
  platform: NodeJS.Platform,
): { cmd: string; args: string[]; windowsVerbatimArguments?: boolean } | null {
  if (!targetPath || /[\0\r\n"]/.test(targetPath)) return null;
  if (platform === "win32") {
    const winPath = targetPath.replace(/\//g, "\\");
    if (mode === "reveal" && !isDir) {
      return {
        cmd: "explorer.exe",
        args: [`/select,"${winPath}"`],
        windowsVerbatimArguments: true,
      };
    }
    return { cmd: "explorer.exe", args: [winPath] };
  }
  if (platform === "darwin") {
    return {
      cmd: "open",
      args: mode === "reveal" && !isDir ? ["-R", targetPath] : [targetPath],
    };
  }
  if (platform === "linux") {
    const linuxTarget = mode === "reveal" && !isDir ? path.dirname(targetPath) : targetPath;
    return { cmd: "xdg-open", args: [linuxTarget] };
  }
  return null;
}

function spawnDetachedOsHelper(
  spec: { cmd: string; args: string[]; windowsVerbatimArguments?: boolean },
  spawnFn: typeof spawn,
): { ok: true } | { ok: false; error: string } {
  try {
    const child = spawnFn(spec.cmd, spec.args, {
      detached: true,
      stdio: "ignore",
      shell: false,
      windowsHide: true,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    if (child && typeof child.on === "function") {
      child.on("error", () => {});
    }
    if (child && typeof child.unref === "function") {
      child.unref();
    }
    return { ok: true };
  } catch (e) {
    return err(e instanceof Error ? e.message : "Failed to launch OS handler.");
  }
}

/** Open a downloaded file in the user's OS default application (strictly confined to OS Downloads). */
export async function openBrowserDownload(
  sessionKey: string,
  fileName: string,
  deps?: DownloadOsActionDeps,
): Promise<{ ok: true; fileName: string; filePath: string } | { ok: false; error: string }> {
  const resolved = await resolveBrowserDownloadPath(sessionKey, fileName);
  if (!resolved.ok) return resolved;
  const plat = deps?.platform ?? process.platform;
  const spec = buildOsOpenOrRevealCommand(resolved.filePath, "open", false, plat);
  if (!spec) return err(`Opening downloaded files is unsupported on platform ${plat}.`);
  const launched = spawnDetachedOsHelper(spec, deps?.spawnFn ?? spawn);
  if (!launched.ok) return launched;
  return { ok: true, fileName: resolved.fileName, filePath: resolved.filePath };
}

/** Reveal a downloaded file (or the OS Downloads folder when `fileName` is omitted) in the native file manager. */
export async function revealBrowserDownload(
  sessionKey: string,
  fileName?: string,
  deps?: DownloadOsActionDeps,
): Promise<{ ok: true; filePath: string; downloadsDir: string } | { ok: false; error: string }> {
  const plat = deps?.platform ?? process.platform;
  if (fileName && fileName.trim()) {
    const resolved = await resolveBrowserDownloadPath(sessionKey, fileName.trim());
    if (!resolved.ok) return resolved;
    const spec = buildOsOpenOrRevealCommand(resolved.filePath, "reveal", false, plat);
    if (!spec) return err(`Revealing files is unsupported on platform ${plat}.`);
    const launched = spawnDetachedOsHelper(spec, deps?.spawnFn ?? spawn);
    if (!launched.ok) return launched;
    return { ok: true, filePath: resolved.filePath, downloadsDir: resolved.downloadsDir };
  }

  const downloadsDir = getBrowserDownloadDir(sessionKey);
  try {
    await mkdir(downloadsDir, { recursive: true });
    const st = await lstat(downloadsDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return err("Downloads directory is not a valid directory.");
    }
  } catch (e) {
    return err(e instanceof Error ? e.message : "Downloads directory unavailable.");
  }
  const spec = buildOsOpenOrRevealCommand(downloadsDir, "reveal", true, plat);
  if (!spec) return err(`Opening Downloads folder is unsupported on platform ${plat}.`);
  const launched = spawnDetachedOsHelper(spec, deps?.spawnFn ?? spawn);
  if (!launched.ok) return launched;
  return { ok: true, filePath: downloadsDir, downloadsDir };
}

function isPathInside(target: string, base: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const t = norm(target);
  const b = norm(base);
  if (t === b) return true;
  const bSep = b.endsWith(path.sep) ? b : b + path.sep;
  return t.startsWith(bSep);
}

/** Copy a downloaded browser file safely into the active workspace root. */
export async function copyDownloadToWorkspace(
  sessionKey: string,
  fileName: string,
  workspaceRootDir: string,
  destRelPath?: string,
  deps?: { realpath?: typeof realpath; lstat?: typeof lstat },
): Promise<{ ok: true; destPath: string } | { ok: false; error: string }> {
  const realpathFn = deps?.realpath ?? realpath;
  const lstatFn = deps?.lstat ?? lstat;
  const src = await resolveBrowserDownloadPath(sessionKey, fileName);
  if (!src.ok) return src;
  const wsRoot = path.resolve(workspaceRootDir);
  const cleanDest = destRelPath
    ? destRelPath.replace(/^[/\\]+/, "")
    : path.join("downloads", src.fileName);
  const target = path.resolve(wsRoot, cleanDest);
  const rel = path.relative(wsRoot, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return err("Destination path escapes workspace root.");
  }
  const realWsRoot = await realpathFn(wsRoot).catch(() => null);
  if (!realWsRoot) {
    return err("Workspace root does not exist.");
  }
  let anc = path.dirname(target);
  while (anc !== wsRoot && path.dirname(anc) !== anc) {
    try {
      await lstatFn(anc);
      break;
    } catch {
      anc = path.dirname(anc);
    }
  }
  const realAnc = await realpathFn(anc).catch(() => null);
  if (!realAnc || !isPathInside(realAnc, realWsRoot)) {
    return err("Destination path escapes workspace root via symlink.");
  }
  const existingTarget = await lstatFn(target).catch(() => null);
  if (existingTarget?.isSymbolicLink()) {
    return err("Destination path cannot be a symlink.");
  }
  await mkdir(path.dirname(target), { recursive: true });
  const realParent = await realpathFn(path.dirname(target)).catch(() => null);
  if (!realParent || !isPathInside(realParent, realWsRoot)) {
    return err("Destination path escapes workspace root via symlink.");
  }
  const postTarget = await lstatFn(target).catch(() => null);
  if (postTarget?.isSymbolicLink()) {
    return err("Destination path cannot be a symlink.");
  }
  await copyFile(src.filePath, target);
  return { ok: true, destPath: rel.replace(/\\/g, "/") };
}

/** Extracts visible page text by converting accessibility tree snapshot to plain text. */
export async function browserExtractText(
  sessionKey = "default",
): Promise<
  | { ok: true; text: string }
  | { ok: false; error: string }
> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) return err("No active browser session. Open a URL first.");
  touchSession(key);
  const postNavBlocked = await enforceCurrentUrlSsrf(key);
  if (postNavBlocked) return err(postNavBlocked);
  const r = await snapshotFull(key);
  if (!r.ok) return err(r.error || "Failed to capture snapshot.");
  return { ok: true, text: snapshotToPlainText(r.stdout) };
}

/** Navigate back in browser history. */
export async function browserGoBack(
  sessionKey = "default",
): Promise<
  | { ok: true; snapshot: string }
  | { ok: false; error: string }
> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  const r = await runCli(["back"], key);
  if (!r.ok) return err(r.error || "Failed to go back.");
  return finalizeActionSnapshot(key, "Back");
}

/** Navigate forward in browser history. */
export async function browserGoForward(
  sessionKey = "default",
): Promise<
  | { ok: true; snapshot: string }
  | { ok: false; error: string }
> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  const r = await runCli(["forward"], key);
  if (!r.ok) return err(r.error || "Failed to go forward.");
  return finalizeActionSnapshot(key, "Forward");
}

/** Close the browser session. */
export async function browserClose(
  sessionKey = "default",
): Promise<
  | { ok: true }
  | { ok: false; error: string }
> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  bumpNavGeneration(key);
  const owner = sessions.get(key) ?? null;
  const binding = nativeBindings.get(key);
  if (!owner) {
    // Orphaned native binding (pane bound before any session existed):
    // detach it instead of leaking the pinned daemon forever.
    if (binding) {
      clearNativeBinding(key);
      clearSessionRuntimeCaches(key);
      await runCliOnce(["close"], key, {
        cliSession: nativeCliSessionName(key, binding),
      }).catch(() => {});
    }
    return err("No active browser session.");
  }
  clearNativeBinding(key);
  guardTierBySession.delete(key);
  if (binding) {
    await runCliOnce(["close"], key, {
      cliSession: nativeCliSessionName(key, binding),
    });
  } else {
    await runCli(["close"], key);
  }
  // A browserOpen that completed during the close owns the key now; only
  // tear down the session this call set out to close.
  if (sessions.get(key) === owner) {
    sessions.delete(key);
    clearSessionRuntimeCaches(key);
    stopDownloadsWatcherIfIdle();
    clearSessionCursorState(key);
    emitSessionChange(key, null);
  }
  return { ok: true };
}

/** Return the current session for the specified key (read-only). */
export function getBrowserSession(sessionKey = "default"): BrowserSession | null {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  const session = sessions.get(key) ?? null;
  if (session) touchSession(key);
  return session;
}

function snapshotToPlainText(snapshot: string): string {
  if (!snapshot) return "";
  const lines = snapshot.split("\n");
  const out: string[] = [];
  for (const raw of lines) {
    let line = raw;
    line = line.replace(/^\s*-\s*/, "");
    line = line.replace(/\s*\[[^\]]*\]\s*$/, "");
    line = line.replace(/^[a-zA-Z]+\s+/, "");
    const q = line.match(/^"([^"]*)"$/);
    if (q) {
      if (q[1]) out.push(q[1]);
      continue;
    }
    const trimmed = line.trim();
    if (trimmed) out.push(trimmed);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function parseEvalJson(stdout: string): unknown {
  const raw = stdout.trim();
  if (!raw) return null;
  const first = JSON.parse(raw);
  if (typeof first === "string") {
    try {
      return JSON.parse(first);
    } catch {
      return first;
    }
  }
  return first;
}

/** Inject the interactive in-page element selector & comment overlay. */
export async function browserStartPicker(
  sessionKey = "default",
): Promise<{ ok: true; active: true } | { ok: false; error: string }> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  const blocked = await enforceCurrentUrlSsrf(key);
  if (blocked) return err(blocked);
  const r = await runCli(["eval", buildStartPickerScript()], key, { timeoutMs: 8000 });
  if (!r.ok) return err(r.error || "Failed to start element selector.");
  return { ok: true, active: true };
}

/** Poll the in-page element selector for selection, cancellation, or submitted comments. */
export async function browserPollPicker(
  sessionKey = "default",
): Promise<({ ok: true } & BrowserPickerPollResult) | { ok: false; error: string }> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) {
    return { ok: true, active: false, hasSelection: false, cancelled: false, submitted: null };
  }
  touchSession(key);
  const r = await runCli(["eval", buildPollPickerScript()], key, { timeoutMs: 4000 });
  if (!r.ok) return err(r.error || "Failed to poll element selector.");
  let parsed: unknown = null;
  try {
    parsed = parseEvalJson(r.stdout);
  } catch {
    return { ok: true, active: false, hasSelection: false, cancelled: false, submitted: null };
  }
  const state = sanitizePickerPollPayload(parsed);
  if (state.submitted) {
    await runCli(["eval", buildAckPickerScript(state.submitted.id)], key, { timeoutMs: 3000 }).catch(() => {});
  }
  return { ok: true, ...state };
}

/** Remove the in-page element selector overlay cleanly. */
export async function browserStopPicker(
  sessionKey = "default",
): Promise<{ ok: true } | { ok: false; error: string }> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  if (!sessions.has(key)) return { ok: true };
  touchSession(key);
  const r = await runCli(["eval", buildStopPickerScript()], key, { timeoutMs: 4000 });
  if (!r.ok) return err(r.error || "Failed to stop element selector.");
  return { ok: true };
}
