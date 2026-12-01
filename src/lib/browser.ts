import { ChildProcess, execFile, spawn } from "child_process";
import { accessSync, chmodSync, constants, existsSync, readdirSync } from "fs";
import { mkdir, readFile, unlink, readdir, stat, lstat, realpath, copyFile } from "fs/promises";
import path from "path";
import os from "os";
import { randomUUID } from "crypto";
import { SCREENSHOT_DIR, APP_DATA_DIR, safeUserId } from "@/lib/paths";
import { checkUrlHost } from "@/lib/ssrf";
import { classifyBrowserTrust, type BrowserTrustTier } from "@/lib/browser-trust";
import { EventEmitter } from "events";

const browserGlobal = globalThis as typeof globalThis & {
  __hermosBrowserEvents?: EventEmitter;
  __hermosBrowserSessions?: Map<string, BrowserSession>;
  __hermosBrowserStateSeq?: number;
  __hermosBrowserViewports?: Map<string, { width: number; height: number }>;
  __hermosBrowserLastCursor?: Map<string, { x: number; y: number }>;
  __hermosBrowserCursorIdleTimers?: Map<string, ReturnType<typeof setTimeout>>;
};

// Shared across Next.js route chunks via globalThis so SSE/stream/input routes see one live state.
export const browserEvents: EventEmitter =
  browserGlobal.__hermosBrowserEvents ??
  (() => {
    const emitter = new EventEmitter();
    emitter.setMaxListeners(50);
    browserGlobal.__hermosBrowserEvents = emitter;
    return emitter;
  })();

export type BrowserActorSource = "user" | "agent" | "subagent";

export interface BrowserActivityEvent {
  sessionKey: string;
  active: boolean;
  source: BrowserActorSource;
  tool?: string;
  url?: string;
  conversationId?: string;
  parentConversationId?: string;
}

export interface BrowserDownloadItem {
  fileName: string;
  sizeBytes: number;
  modifiedAt: number;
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

const viewportBySession: Map<string, { width: number; height: number }> =
  browserGlobal.__hermosBrowserViewports ??
  (() => {
    const map = new Map<string, { width: number; height: number }>();
    browserGlobal.__hermosBrowserViewports = map;
    return map;
  })();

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
    file,
  });
}

export function emitBrowserConsole(sessionKey: string, entry: unknown): void {
  browserEvents.emit("console", {
    sessionKey: getCleanSessionKey(sessionKey),
    entry,
  });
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
              return { cmd: process.execPath, prefixArgs: [cliPath] };
            }
          }
        }
        return { cmd: nativePath, prefixArgs: [] };
      }
    } catch {
      /* fall through to JS wrapper */
    }
  }
  return { cmd: process.execPath, prefixArgs: [cliPath] };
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
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);
const CHORD_KEY_RE =
  /^(?:(?:Control|Ctrl|Shift|Alt|Meta)\+){1,3}(?:[a-zA-Z0-9]|Enter|Tab|Escape|Backspace|Delete|Space|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)$/;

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
  lastCursorBySession.delete(key);
  if (hadCursor) {
    emitBrowserCursor(key, { action: "idle", x: coords.x, y: coords.y });
  }
}

function pruneStaleSessions(): void {
  const now = Date.now();
  if (sessions.size === 0) return;
  let closes = 0;
  const evict = (key: string) => {
    sessions.delete(key);
    clearSessionCursorState(key);
    emitSessionChange(key, null);
    if (closes < MAX_CLOSES_PER_PRUNE) {
      closes++;
      void runCli(["close"], key);
    }
  };
  if (sessions.size > MAX_SESSIONS) {
    const sorted = Array.from(sessions.entries()).sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (let i = 0; i < sorted.length - MAX_SESSIONS; i++) {
      evict(sorted[i][0]);
    }
  }
  for (const [key, s] of sessions) {
    if (now - s.createdAt > SESSION_TTL_MS) evict(key);
  }
}

export function getCleanSessionKey(sessionKey = "default"): string {
  return sessionKey.trim() || "default";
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

export function getBrowserDownloadDir(sessionKey = "default"): string {
  return path.join(APP_DATA_DIR, "browser-downloads", safeUserId(getCleanSessionKey(sessionKey)));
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
      const full = path.join(dir, name);
      if (targetNames.has(name) && exists(full)) {
        return full;
      }
    }
    if (depth === maxDepth) return null;
    for (const name of entries) {
      const full = path.join(dir, name);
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
export function resolveBrowserExecutablePath(
  deps?: ResolveBrowserRuntimeDeps,
): { executablePath: string | null; source: BrowserRuntimeSource } {
  const env = deps?.env ?? process.env;
  const plat = deps?.platform ?? process.platform;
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
    return { executablePath: envExec, source: "env" };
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

  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const managedRoots = [
    getManagedBrowserDir(),
    path.join(home, ".agent-browser", "browsers"),
  ];
  for (const root of managedRoots) {
    const found =
      findExecutableInTree(root, headlessShellNames, 5, exists, readDir) ??
      findExecutableInTree(root, managedBinaryNames, 5, exists, readDir);
    if (found) {
      return { executablePath: found, source: "managed" };
    }
  }

  const pf86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const pf = env["PROGRAMFILES"] || env["ProgramFiles"] || "C:\\Program Files";

  const edgeCandidates =
    plat === "win32"
      ? [
          path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
          path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
          path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
        ]
      : plat === "darwin"
        ? ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
        : ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"];
  for (const p of edgeCandidates) {
    if (exists(p)) return { executablePath: p, source: "system-edge" };
  }

  const chromiumCandidates =
    plat === "win32"
      ? [
          path.join(pf, "Chromium", "Application", "chrome.exe"),
          path.join(localAppData, "Chromium", "Application", "chrome.exe"),
          path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
          path.join(pf86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
          path.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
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
  for (const p of chromiumCandidates) {
    if (exists(p)) return { executablePath: p, source: "system-chromium" };
  }

  const chromeCandidates =
    plat === "win32"
      ? [
          path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
        ]
      : plat === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"];
  for (const p of chromeCandidates) {
    if (exists(p)) return { executablePath: p, source: "system-chrome" };
  }

  const externalCacheRoots = [
    path.join(home, ".cache", "ms-playwright"),
    path.join(localAppData, "ms-playwright"),
    path.join(home, ".cache", "puppeteer"),
  ];
  for (const root of externalCacheRoots) {
    const found =
      findExecutableInTree(root, headlessShellNames, 5, exists, readDir) ??
      findExecutableInTree(root, managedBinaryNames, 5, exists, readDir);
    if (found) {
      return { executablePath: found, source: "managed" };
    }
  }

  return { executablePath: null, source: "none" };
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

function getSafeBrowserEnv(sessionKey: string): NodeJS.ProcessEnv {
  const noProxyParts = (process.env.NO_PROXY || process.env.no_proxy || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const h of ["127.0.0.1", "127.0.0.0/8", "localhost", "::1", "[::1]"]) {
    if (!noProxyParts.includes(h)) noProxyParts.push(h);
  }
  const noProxy = noProxyParts.join(",");
  const resolvedRuntime = resolveBrowserExecutablePath();
  const rawLaunchArgs = (process.env.AGENT_BROWSER_ARGS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!rawLaunchArgs.some((a) => a.includes("AutomationControlled"))) {
    rawLaunchArgs.push("--disable-blink-features=AutomationControlled");
  }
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
    AGENT_BROWSER_STREAM_FORMAT: process.env.AGENT_BROWSER_STREAM_FORMAT || "png",
    AGENT_BROWSER_STREAM_QUALITY: process.env.AGENT_BROWSER_STREAM_QUALITY || "100",
    AGENT_BROWSER_STREAM_MAX_WIDTH: process.env.AGENT_BROWSER_STREAM_MAX_WIDTH || "3840",
    AGENT_BROWSER_STREAM_MAX_HEIGHT: process.env.AGENT_BROWSER_STREAM_MAX_HEIGHT || "2160",
    AGENT_BROWSER_ARGS: rawLaunchArgs.join(","),
    ...(resolvedRuntime.executablePath
      ? { AGENT_BROWSER_EXECUTABLE_PATH: resolvedRuntime.executablePath }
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
): Promise<void> {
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
    }
  } catch (e) {
    console.warn("[browser] network guard install threw:", e);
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
  await installNetworkGuards(key, publicTarget);
}

export async function runBrowserCli(args: string[], sessionKey = "default"): Promise<RunResult> {
  return runCli(args, sessionKey);
}

async function runCli(
  args: string[],
  sessionKey = "default",
  opts?: { timeoutMs?: number },
): Promise<RunResult> {
  const effectiveTimeoutMs = opts?.timeoutMs ?? TIMEOUT_MS;
  const safeKey = getCleanSessionKey(sessionKey).replace(/[^a-zA-Z0-9_-]/g, "_");
  const { cmd, prefixArgs } = findAgentBrowserCommand();
  let profileArgs: string[] = [];
  try {
    const profileDir = getBrowserProfileDir(sessionKey);
    await mkdir(profileDir, { recursive: true });
    profileArgs = ["--profile", profileDir];
  } catch {
    profileArgs = [];
  }
  try {
    await mkdir(getBrowserDownloadDir(sessionKey), { recursive: true });
  } catch {
    /* best-effort download directory prep */
  }
  const cliArgs = [...prefixArgs, "--session", safeKey, ...profileArgs, ...args];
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
        env: getSafeBrowserEnv(safeKey),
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
        const detail = stderr.trim() || stdout.trim();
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

async function snapshotCompact(sessionKey = "default"): Promise<RunResult> {
  return runCli(["snapshot", "-i", "-c"], sessionKey);
}

async function snapshotFull(sessionKey = "default"): Promise<RunResult> {
  return runCli(["snapshot"], sessionKey);
}

async function getTitle(sessionKey = "default"): Promise<string> {
  const r = await runCli(["get", "title"], sessionKey);
  if (!r.ok) return "";
  return r.stdout.trim();
}

async function getUrl(sessionKey = "default"): Promise<string> {
  const r = await runCli(["get", "url"], sessionKey);
  if (!r.ok) return "";
  return r.stdout.trim();
}

async function inspectCurrentUrlSsrf(key: string): Promise<{ blocked: string | null; url: string }> {
  const entryOwner = sessions.get(key)?.id;
  const currentUrl = await getUrl(key);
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
): Promise<{ blocked: string | null; url: string; title: string }> {
  const s = sessions.get(key);
  if (!s) return { blocked: null, url: "", title: "" };
  const [url, title] = await Promise.all([getUrl(key), getTitle(key)]);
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
  const width = Math.max(320, Math.min(1920, Math.round(vp?.width ?? 1280)));
  const height = Math.max(240, Math.min(1440, Math.round(vp?.height ?? 800)));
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
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);
  const { width, height, dpr } = normalizeViewport(viewport);
  const r = await runCli(["set", "viewport", String(width), String(height), String(dpr)], key);
  if (!r.ok) return err(r.error || "Failed to update viewport size.");
  viewportBySession.set(key, { width, height });
  return { ok: true };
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
  const blocked = await checkUrlHost(url);
  if (blocked) return err(blocked);
  const requestedTrust = classifyBrowserTrust(url).tier;

  const launchArgs = ["open", ...(opts?.ignoreHttpsErrors ? ["--ignore-https-errors"] : [])];
  const launchRes = await runCli(launchArgs, key);
  if (!launchRes.ok) {
    const rt = getBrowserRuntimeStatus();
    if (!rt.ready) {
      return err(
        "No integrated Chromium runtime found. Click 'Provision Integrated Browser' in the Browser panel to install it.",
      );
    }
    return err(launchRes.error || `Failed to launch browser for ${url}.`);
  }
  await installNetworkGuards(key, requestedTrust === "public");
  const vp = normalizeViewport(opts?.viewport);
  viewportBySession.set(key, { width: vp.width, height: vp.height });
  try {
    await runCli(["set", "viewport", String(vp.width), String(vp.height), String(vp.dpr)], key);
  } catch {
    /* best-effort HiDPI viewport */
  }

  const openRes = await runCli(
    ["open", ...(opts?.ignoreHttpsErrors ? ["--ignore-https-errors"] : []), url],
    key,
  );
  if (!openRes.ok) {
    return err(openRes.error || `Failed to open ${url}.`);
  }
  await runCli(["wait", "--load", "domcontentloaded"], key);

  const postNav = await inspectCurrentUrlSsrf(key);
  if (postNav.blocked) {
    return err(postNav.blocked);
  }

  const finalUrl = postNav.url && postNav.url !== "about:blank" ? postNav.url : url;
  const finalTrust = classifyBrowserTrust(finalUrl).tier;
  if (finalTrust !== requestedTrust) {
    await resetNetworkGuards(key, finalTrust === "public");
  }

  const session: BrowserSession = {
    id: randomUUID(),
    url: finalUrl,
    title: "",
    createdAt: Date.now(),
    trust: finalTrust,
    seq: nextSeq(),
  };
  sessions.set(key, session);

  const [snapResult, title] = await Promise.all([
    snapshotCompact(key),
    getTitle(key),
  ]);
  session.title = title;

  emitSessionChange(key, session);

  return {
    ok: true,
    session,
    title,
    snapshot: snapResult.ok ? snapResult.stdout : "",
    trust: session.trust,
  };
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
    await runCli(["wait", "--load", "domcontentloaded"], key);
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
  const target = parseTargetSelector(refOrSelector);
  if (!target.ok) return err(target.error);
  if (typeof text !== "string" || text.length > MAX_TEXT_LEN) {
    return err(`Text too long (max ${MAX_TEXT_LEN} chars).`);
  }
  if (!sessions.has(key)) return err("No active browser session.");
  touchSession(key);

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
    // Fallback for contenteditable / custom editors that reject standard fill().
    const focusRes = await runCli(["click", target.selector], key);
    if (focusRes.ok) {
      r = await runCli(["keyboard", "inserttext", text], key);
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
  if (typeof key !== "string") return err("Invalid key.");
  const k = key.trim();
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
  const r = await runCli(["press", k], sKey);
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
  const r = await runCli(["reload"], key);
  if (!r.ok) return err(r.error || "Failed to reload page.");
  await runCli(["wait", "--load", "domcontentloaded"], key);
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
  const r = await runCli(["errors", ...(opts?.clear ? ["--clear"] : [])], key);
  if (!r.ok) return err(r.error || "Failed to fetch page errors.");
  return { ok: true, output: r.stdout.trim() };
}

function sanitizeDownloadFilename(raw: string): string {
  const base = path.basename(raw.trim()).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  if (!base || base === "." || base === "..") {
    return `download-${Date.now()}.bin`;
  }
  return base.slice(0, 180);
}

/**
 * Resolve a download filename strictly inside the user's download directory.
 * Rejects traversal, path separators, and symlinks.
 */
export async function resolveBrowserDownloadPath(
  sessionKey: string,
  fileName: string,
): Promise<{ ok: true; filePath: string; fileName: string } | { ok: false; error: string }> {
  if (typeof fileName !== "string" || !fileName.trim()) {
    return err("Missing download filename.");
  }
  if (fileName.includes("/") || fileName.includes("\\") || fileName.includes("..") || fileName.includes("\0")) {
    return err("Invalid download filename.");
  }
  const dir = path.resolve(getBrowserDownloadDir(sessionKey));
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
  } catch {
    return err("Downloaded file not found.");
  }
  return { ok: true, filePath: resolved, fileName };
}

/** List downloaded files in the user's isolated browser-downloads directory. */
export async function listBrowserDownloads(sessionKey = "default"): Promise<BrowserDownloadItem[]> {
  const dir = getBrowserDownloadDir(sessionKey);
  try {
    const names = await readdir(dir);
    const items: BrowserDownloadItem[] = [];
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        const st = await lstat(full);
        if (st.isFile() && !st.isSymbolicLink()) {
          items.push({ fileName: name, sizeBytes: st.size, modifiedAt: st.mtimeMs });
        }
      } catch {
        /* skip unreadable entry */
      }
    }
    items.sort((a, b) => b.modifiedAt - a.modifiedAt);
    return items;
  } catch {
    return [];
  }
}

/** Trigger a file download by clicking an element (`@eN` ref or CSS selector). */
export async function browserDownload(
  refOrSelector: string,
  fileName?: string,
  sessionKey = "default",
): Promise<
  | { ok: true; fileName: string; path: string; sizeBytes: number }
  | { ok: false; error: string; snapshot?: string }
> {
  const key = getCleanSessionKey(sessionKey);
  pruneStaleSessions();
  const target = parseTargetSelector(refOrSelector);
  if (!target.ok) return err(target.error);
  if (!sessions.has(key)) return err("No active browser session.");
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
          const parsed = new URL(hrefRes.stdout.trim(), sessions.get(key)?.url);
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

  const outPath = path.resolve(downloadDir, derivedName);
  const rel = path.relative(path.resolve(downloadDir), outPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return err("Invalid download destination.");
  }

  const r = await runCli(["download", target.selector, outPath], key);
  if (!r.ok) {
    if (target.isRef && isUnknownRefError(r.error || "")) {
      const snapshot = await freshSnapshotAfterStaleRef(key);
      return { ok: false, error: unknownRefError(refOrSelector), ...(snapshot ? { snapshot } : {}) };
    }
    return err(r.error || `Failed to download from ${refOrSelector}.`);
  }

  let sizeBytes = 0;
  let modifiedAt = Date.now();
  try {
    const st = await stat(outPath);
    sizeBytes = st.size;
    modifiedAt = st.mtimeMs;
  } catch {
    return err("Download command finished, but the file was not written to disk.");
  }

  emitBrowserDownload(key, { fileName: derivedName, sizeBytes, modifiedAt });
  return { ok: true, fileName: derivedName, path: outPath, sizeBytes };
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
  if (!sessions.has(key)) return err("No active browser session.");
  await runCli(["close"], key);
  sessions.delete(key);
  clearSessionCursorState(key);
  emitSessionChange(key, null);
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
