"use client";

import { apiGet, apiPost, ApiRequestError } from "@/lib/api-client";
import type { BrowserPickerPollResult } from "@/lib/browser-picker";

/* ------------------------------------------------------------------ *
 * Browser panel — shared types, query keys, and typed API helpers.
 *
 * The backend exposes a Playwright-backed session at
 * /api/browser/*. The panel keeps server state in React Query (snapshot,
 * session) and local state for the URL input + selected ref.
 * ------------------------------------------------------------------ */

export interface BrowserSession {
  id: string;
  url: string;
  title: string;
  createdAt: number;
  /** Trust tier of the session URL (server-classified). Absent on pre-1.1 payloads. */
  trust?: "trusted-loopback" | "local-network" | "public";
  /** Monotonic state version (server). Absent on pre-1.1 payloads. */
  seq?: number;
  sessionKey?: string;
}

export interface BrowserViewportConfig {
  width: number;
  height: number;
  deviceScaleFactor?: number;
}

export interface BrowserOpenResponse {
  ok?: boolean;
  error?: string;
  session: BrowserSession;
  title?: string;
  snapshot: string;
  trust?: "trusted-loopback" | "local-network" | "public";
}

export interface BrowserSnapshotResponse {
  ok?: boolean;
  error?: string;
  snapshot: string;
}

export interface BrowserActionResponse {
  ok: boolean;
  error?: string;
  snapshot: string;
}

export interface BrowserScreenshotResponse {
  ok?: boolean;
  error?: string;
  dataUrl: string;
}

export interface BrowserExtractResponse {
  ok?: boolean;
  error?: string;
  text: string;
}

export interface BrowserSessionResponse {
  session: BrowserSession | null;
  sessions?: Array<BrowserSession & { sessionKey?: string }>;
}

export interface BrowserCloseResponse {
  ok: boolean;
  error?: string;
}

export interface BrowserDownloadItem {
  fileName: string;
  filePath?: string;
  sizeBytes: number;
  modifiedAt: number;
  url?: string;
  state?: "completed" | "in_progress" | "failed";
}

export interface BrowserDownloadsResponse {
  downloadsDir?: string;
  downloads: BrowserDownloadItem[];
}

export interface BrowserConsoleResponse {
  ok: boolean;
  console: string;
  errors: string;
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

export interface BrowserRuntimeResponse {
  status: BrowserRuntimeStatus;
  ok?: boolean;
  error?: string;
}

export type BrowserInputPayload =
  | {
      type: "input_mouse";
      eventType: "mouseMoved" | "mousePressed" | "mouseReleased" | "mouseWheel";
      x: number;
      y: number;
      button?: "left" | "right" | "middle" | "none";
      buttons?: number;
      clickCount?: number;
      deltaX?: number;
      deltaY?: number;
      modifiers?: number;
    }
  | {
      type: "input_keyboard";
      eventType: "keyDown" | "keyUp" | "rawKeyDown" | "char";
      key?: string;
      code?: string;
      text?: string;
      unmodifiedText?: string;
      windowsVirtualKeyCode?: number;
      nativeVirtualKeyCode?: number;
      modifiers?: number;
      autoRepeat?: boolean;
      isKeypad?: boolean;
      location?: number;
    }
  | {
      type: "insert_text";
      text: string;
    };

export type ScrollDirection = "up" | "down" | "left" | "right";

export const browserKeys = {
  all: ["browser"] as const,
  session: ["browser", "session"] as const,
  snapshot: ["browser", "snapshot"] as const,
  downloads: ["browser", "downloads"] as const,
  console: ["browser", "console"] as const,
  runtime: ["browser", "runtime"] as const,
  sessionScoped: (sessionKey?: string | null) =>
    ["browser", "session", sessionKey || "default"] as const,
  snapshotScoped: (sessionKey?: string | null) =>
    ["browser", "snapshot", sessionKey || "default"] as const,
  downloadsScoped: (sessionKey?: string | null) =>
    ["browser", "downloads", sessionKey || "default"] as const,
  consoleScoped: (sessionKey?: string | null) =>
    ["browser", "console", sessionKey || "default"] as const,
} as const;

/* ----------------------------- API helpers ----------------------------- */

function withSessionQuery(url: string, sessionKey?: string | null): string {
  const key = sessionKey?.trim();
  if (!key || key === "default") return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}sessionKey=${encodeURIComponent(key)}`;
}

function withSessionBody(
  payload: Record<string, unknown>,
  sessionKey?: string | null,
): Record<string, unknown> {
  const key = sessionKey?.trim();
  if (!key || key === "default") return payload;
  return { ...payload, sessionKey: key };
}

function assertBrowserOk<T extends { ok?: boolean; error?: string }>(
  res: T,
  fallbackError: string,
): T {
  if (res && res.ok === false) {
    throw new ApiRequestError(res.error || fallbackError);
  }
  return res;
}

export async function openBrowser(
  url: string,
  ignoreHttpsErrors?: boolean,
  opts?: { sessionKey?: string | null; viewport?: BrowserViewportConfig },
): Promise<BrowserOpenResponse> {
  // Cold browser spawn can exceed the 30s default.
  const body = withSessionBody(
    {
      url,
      ...(ignoreHttpsErrors ? { ignoreHttpsErrors } : {}),
      ...(opts?.viewport ? { viewport: opts.viewport } : {}),
    },
    opts?.sessionKey,
  );
  const res = assertBrowserOk(
    await apiPost<BrowserOpenResponse>(
      "/api/browser/open",
      body,
      { timeoutMs: 2 * 60_000 },
    ),
    "Failed to open URL in browser.",
  );
  if (!res.session?.id) {
    throw new ApiRequestError(res.error || "Browser failed to start a session.");
  }
  return res;
}

export async function setBrowserViewport(
  viewport: BrowserViewportConfig,
  sessionKey?: string | null,
): Promise<BrowserCloseResponse> {
  return assertBrowserOk(
    await apiPost<BrowserCloseResponse>(
      "/api/browser/viewport",
      withSessionBody({ ...viewport }, sessionKey),
    ),
    "Failed to update browser viewport.",
  );
}

export async function fetchSnapshot(
  signal?: AbortSignal,
  sessionKey?: string | null,
): Promise<BrowserSnapshotResponse> {
  return assertBrowserOk(
    await apiGet<BrowserSnapshotResponse>(withSessionQuery("/api/browser/snapshot", sessionKey), {
      signal,
      timeoutMs: 2 * 60_000,
    }),
    "Failed to read page snapshot.",
  );
}

export async function clickElement(
  refOrSelector: string,
  sessionKey?: string | null,
): Promise<BrowserActionResponse> {
  return assertBrowserOk(
    await apiPost<BrowserActionResponse>(
      "/api/browser/click",
      withSessionBody({ ref: refOrSelector }, sessionKey),
    ),
    "Browser click failed.",
  );
}

export async function typeIntoElement(
  refOrSelector: string,
  text: string,
  opts?: { append?: boolean; submit?: boolean; sessionKey?: string | null },
): Promise<BrowserActionResponse> {
  const { sessionKey, ...rest } = opts ?? {};
  return assertBrowserOk(
    await apiPost<BrowserActionResponse>(
      "/api/browser/type",
      withSessionBody({ ref: refOrSelector, text, ...rest }, sessionKey),
    ),
    "Browser input failed.",
  );
}

export async function pressKey(
  key: string,
  sessionKey?: string | null,
): Promise<BrowserActionResponse> {
  return assertBrowserOk(
    await apiPost<BrowserActionResponse>(
      "/api/browser/press",
      withSessionBody({ key }, sessionKey),
    ),
    "Key press failed.",
  );
}

export async function scrollBrowser(
  direction: ScrollDirection,
  px?: number,
  sessionKey?: string | null,
): Promise<BrowserActionResponse> {
  return assertBrowserOk(
    await apiPost<BrowserActionResponse>(
      "/api/browser/scroll",
      withSessionBody({ direction, px }, sessionKey),
    ),
    "Browser scroll failed.",
  );
}

export async function goBackBrowser(sessionKey?: string | null): Promise<BrowserActionResponse> {
  return assertBrowserOk(
    await apiPost<BrowserActionResponse>("/api/browser/back", withSessionBody({}, sessionKey)),
    "Failed to navigate back.",
  );
}

export async function goForwardBrowser(sessionKey?: string | null): Promise<BrowserActionResponse> {
  return assertBrowserOk(
    await apiPost<BrowserActionResponse>("/api/browser/forward", withSessionBody({}, sessionKey)),
    "Failed to navigate forward.",
  );
}

export async function reloadBrowser(sessionKey?: string | null): Promise<BrowserActionResponse> {
  return assertBrowserOk(
    await apiPost<BrowserActionResponse>("/api/browser/reload", withSessionBody({}, sessionKey)),
    "Failed to reload page.",
  );
}

export async function fetchDownloads(
  signal?: AbortSignal,
  sessionKey?: string | null,
): Promise<BrowserDownloadsResponse> {
  return apiGet<BrowserDownloadsResponse>(withSessionQuery("/api/browser/downloads", sessionKey), {
    signal,
  });
}

export async function copyDownloadToWorkspace(
  fileName: string,
  destPath?: string,
  sessionKey?: string | null,
): Promise<{ ok: boolean; error?: string; destPath?: string }> {
  return assertBrowserOk(
    await apiPost<{ ok: boolean; error?: string; destPath?: string }>(
      "/api/browser/downloads",
      withSessionBody(
        { action: "copy_to_workspace", fileName, ...(destPath ? { destPath } : {}) },
        sessionKey,
      ),
    ),
    "Failed to copy downloaded file to workspace.",
  );
}

export async function openDownload(
  fileName: string,
  sessionKey?: string | null,
): Promise<{ ok: boolean; error?: string; fileName?: string; filePath?: string }> {
  return assertBrowserOk(
    await apiPost<{ ok: boolean; error?: string; fileName?: string; filePath?: string }>(
      "/api/browser/downloads",
      withSessionBody({ action: "open", fileName }, sessionKey),
    ),
    "Failed to open downloaded file.",
  );
}

export async function revealDownload(
  fileName?: string,
  sessionKey?: string | null,
): Promise<{ ok: boolean; error?: string; filePath?: string; downloadsDir?: string }> {
  return assertBrowserOk(
    await apiPost<{ ok: boolean; error?: string; filePath?: string; downloadsDir?: string }>(
      "/api/browser/downloads",
      withSessionBody(
        { action: "reveal", ...(fileName ? { fileName } : {}) },
        sessionKey,
      ),
    ),
    "Failed to open downloads folder.",
  );
}

export async function fetchBrowserConsole(
  clear = false,
  sessionKey?: string | null,
): Promise<BrowserConsoleResponse> {
  const base = clear ? "/api/browser/console?clear=true" : "/api/browser/console";
  return assertBrowserOk(
    await apiGet<BrowserConsoleResponse & { error?: string }>(withSessionQuery(base, sessionKey)),
    "Failed to fetch browser console.",
  );
}

export async function fetchBrowserRuntime(
  signal?: AbortSignal,
): Promise<BrowserRuntimeResponse> {
  return apiGet<BrowserRuntimeResponse>("/api/browser/runtime", { signal });
}

export async function provisionBrowserRuntime(): Promise<BrowserRuntimeResponse> {
  return apiPost<BrowserRuntimeResponse>(
    "/api/browser/runtime",
    {},
    { timeoutMs: 5 * 60_000 },
  );
}

export async function fetchScreenshot(sessionKey?: string | null): Promise<BrowserScreenshotResponse> {
  // Screenshots of large pages can take a while.
  return assertBrowserOk(
    await apiGet<BrowserScreenshotResponse>(withSessionQuery("/api/browser/screenshot", sessionKey), {
      timeoutMs: 2 * 60_000,
    }),
    "Failed to capture screenshot.",
  );
}

export async function extractText(sessionKey?: string | null): Promise<BrowserExtractResponse> {
  return assertBrowserOk(
    await apiGet<BrowserExtractResponse>(withSessionQuery("/api/browser/extract", sessionKey)),
    "Failed to extract page text.",
  );
}

export async function fetchSession(
  signal?: AbortSignal,
  sessionKey?: string | null,
): Promise<BrowserSessionResponse> {
  return apiGet<BrowserSessionResponse>(withSessionQuery("/api/browser/session", sessionKey), {
    signal,
  });
}

export async function closeBrowser(sessionKey?: string | null): Promise<BrowserCloseResponse> {
  return assertBrowserOk(
    await apiPost<BrowserCloseResponse>("/api/browser/close", withSessionBody({}, sessionKey)),
    "Failed to close browser session.",
  );
}

export async function startBrowserPicker(
  sessionKey?: string | null,
): Promise<{ ok: boolean; active: boolean; error?: string }> {
  return assertBrowserOk(
    await apiPost<{ ok: boolean; active: boolean; error?: string }>(
      "/api/browser/picker",
      withSessionBody({ action: "start" }, sessionKey),
    ),
    "Failed to start element selector.",
  );
}

export async function pollBrowserPicker(
  sessionKey?: string | null,
): Promise<{ ok: boolean; error?: string } & BrowserPickerPollResult> {
  return assertBrowserOk(
    await apiPost<{ ok: boolean; error?: string } & BrowserPickerPollResult>(
      "/api/browser/picker",
      withSessionBody({ action: "poll" }, sessionKey),
    ),
    "Failed to poll element selector.",
  );
}

export async function stopBrowserPicker(
  sessionKey?: string | null,
): Promise<BrowserCloseResponse> {
  return assertBrowserOk(
    await apiPost<BrowserCloseResponse>(
      "/api/browser/picker",
      withSessionBody({ action: "stop" }, sessionKey),
    ),
    "Failed to stop element selector.",
  );
}

/** Stops the agent controlling this browser scope and releases the UI lock. */
export async function stopAgentBrowser(sessionKey: string): Promise<void> {
  assertBrowserOk(
    await apiPost<BrowserCloseResponse>(
      "/api/browser/stop",
      withSessionBody({}, sessionKey),
    ),
    "Failed to stop agent browser control.",
  );
}

/* ----------------------------- URL helpers ----------------------------- */

/**
 * Normalize a user-entered or agent string into a URL the backend/preview can open.
 * - If already has http:// or https:// scheme, returns as is.
 * - If it's a loopback/local address or has a port (e.g. localhost:3000, 127.0.0.1:5173, myapp:8080), prepends http://
 * - If it's a standard web domain (e.g. github.com, example.com/test), prepends https://
 * - Otherwise treats it as a search query.
 */
export function normalizeBrowserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // Already has an explicit scheme.
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  // Bare port shorthand (e.g. :3000, :5173/app) -> http://localhost:<port>
  if (/^:\d+(?:\/.*)?$/.test(trimmed)) {
    return `http://localhost${trimmed}`;
  }
  // Loopback, local host, or IP with or without port (e.g. localhost:3000, 127.0.0.1:5173, [::1]:8080)
  if (/^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|::1)(?::\d+)?(?:\/.*)?$/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  // Private LAN IP addresses with or without port (10.x, 192.168.x, 172.16-31.x)
  if (/^(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d+)?(?:\/.*)?$/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  // Any hostname explicitly with a port (e.g. my-app:3000, dev.local:8080, vite-app:5173)
  if (/^[a-zA-Z0-9_.-]+:\d+(?:\/.*)?$/.test(trimmed)) {
    return `http://${trimmed}`;
  }
  // Looks like a domain (something.tld with no spaces).
  if (/^[^\s]+\.[^\s]{2,}(\/[^\s]*)?$/.test(trimmed)) {
    return `https://${trimmed}`;
  }
  // Treat as a search query.
  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
}

/* --------------------------- Snapshot parsing --------------------------- */

/**
 * A single line in the accessibility-tree snapshot. Lines starting with
 * `@eN` are interactive refs; everything else is plain context.
 */
export interface SnapshotLine {
  ref?: string; // @eN
  indent: number; // leading spaces / 2
  raw: string; // original line (trimmed of indent)
  body: string; // raw without the @eN token
  role?: string; // [role] in brackets
  label?: string; // quoted text or name=...
}

const REF_RE = /^(@e\d+)\s*(.*)$/;
const ROLE_RE = /\[([^\]]+)\]/;
const QUOTED_RE = /"([^"]*)"/;
const NAME_EQ_RE = /\bname="([^"]*)"/;
const PLACEHOLDER_RE = /\bplaceholder="([^"]*)"/;

export function parseSnapshot(text: string | undefined | null): SnapshotLine[] {
  if (!text) return [];
  return text.split(/\r?\n/).flatMap((line) => {
    if (!line.trim()) return [];
    // Indent count: 2 spaces = 1 level (matches Playwright's default format).
    const indentMatch = line.match(/^( *)/);
    const spaces = indentMatch ? indentMatch[1].length : 0;
    const indent = Math.floor(spaces / 2);
    const content = line.slice(spaces);
    const refMatch = content.match(REF_RE);
    if (!refMatch) {
      return [{ indent, raw: content, body: content } as SnapshotLine];
    }
    const ref = refMatch[1];
    const body = refMatch[2] ?? "";
    const roleMatch = body.match(ROLE_RE);
    const quoted = body.match(QUOTED_RE);
    const nameEq = body.match(NAME_EQ_RE);
    const placeholder = body.match(PLACEHOLDER_RE);
    return [
      {
        ref,
        indent,
        raw: content,
        body,
        role: roleMatch?.[1],
        label:
          quoted?.[1] ?? nameEq?.[1] ?? placeholder?.[1] ?? undefined,
      } as SnapshotLine,
    ];
  });
}

/* ------------------------------- Keys ---------------------------------- */

export const PRESSABLE_KEYS: { value: string; label: string }[] = [
  { value: "Enter", label: "Enter" },
  { value: "Tab", label: "Tab" },
  { value: "Escape", label: "Escape" },
  { value: "Backspace", label: "Backspace" },
  { value: "ArrowUp", label: "Arrow Up" },
  { value: "ArrowDown", label: "Arrow Down" },
  { value: "ArrowLeft", label: "Arrow Left" },
  { value: "ArrowRight", label: "Arrow Right" },
];

/* ------------------------------ Helpers -------------------------------- */

export function isApiError(e: unknown): e is ApiRequestError {
  return e instanceof ApiRequestError;
}

export function toErrorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
