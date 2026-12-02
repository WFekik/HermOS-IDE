import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  browserEvents,
  emitBrowserConsole,
  getBrowserSession,
  getCleanSessionKey,
  runBrowserCli,
  syncSessionState,
} from "@/lib/browser";

export interface BrowserFrameMetadata {
  deviceWidth: number;
  deviceHeight: number;
  pageScaleFactor?: number;
  offsetTop?: number;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
  timestamp?: number;
}

export type BrowserStreamEvent =
  | {
      type: "frame";
      seq: number;
      data: string;
      metadata: BrowserFrameMetadata;
    }
  | { type: "url"; url: string }
  | { type: "status"; streaming: boolean; engine?: string; viewport?: { width: number; height: number } }
  | { type: "tabs"; tabs: unknown[] }
  | { type: "console"; entry: unknown }
  | { type: "error"; message: string };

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
      type: "input_touch";
      eventType: "touchStart" | "touchEnd" | "touchMove" | "touchCancel";
      touchPoints: Array<{ x: number; y: number; id?: number }>;
      modifiers?: number;
    }
  | {
      type: "insert_text";
      text: string;
    };

interface StreamEntry {
  key: string;
  port: number | null;
  ws: WebSocket | null;
  connecting: Promise<void> | null;
  subscribers: Set<(evt: BrowserStreamEvent) => void>;
  latestFrame: Extract<BrowserStreamEvent, { type: "frame" }> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  syncTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  backoffMs: number;
}

const STREAM_IDLE_CLOSE_MS = 15_000;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 8_000;

const g = globalThis as typeof globalThis & {
  __hermosBrowserStreams?: Map<string, StreamEntry>;
  __hermosBrowserStreamChangeHook?: boolean;
};

const streams: Map<string, StreamEntry> =
  g.__hermosBrowserStreams ?? (g.__hermosBrowserStreams = new Map());

if (!g.__hermosBrowserStreamChangeHook) {
  g.__hermosBrowserStreamChangeHook = true;
  browserEvents.on("change", (payload?: { sessionKey?: string; session?: unknown }) => {
    if (payload?.sessionKey && !payload.session) {
      closeBrowserStream(payload.sessionKey);
    }
  });
  browserEvents.on(
    "viewport",
    (payload?: { sessionKey?: string; viewport?: { width: number; height: number; deviceScaleFactor?: number } }) => {
      if (!payload?.sessionKey) return;
      const key = getCleanSessionKey(payload.sessionKey);
      const entry = streams.get(key);
      if (entry && payload.viewport) {
        broadcast(entry, {
          type: "status",
          streaming: Boolean(entry.ws && entry.ws.readyState === WebSocket.OPEN),
          viewport: { width: payload.viewport.width, height: payload.viewport.height },
        });
      }
      if (entry && isPngStreamPreferred()) {
        void configureHighQualityScreencast(key, { force: true });
      }
    },
  );
}

function getOrCreateEntry(key: string): StreamEntry {
  let entry = streams.get(key);
  if (!entry) {
    entry = {
      key,
      port: null,
      ws: null,
      connecting: null,
      subscribers: new Set(),
      latestFrame: null,
      idleTimer: null,
      syncTimer: null,
      reconnectTimer: null,
      backoffMs: RECONNECT_BASE_MS,
    };
    streams.set(key, entry);
  }
  return entry;
}

function parseStreamPort(raw: string): { enabled?: boolean; port?: number } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as {
      enabled?: boolean;
      port?: number;
      data?: { enabled?: boolean; port?: number };
    };
    const obj = parsed.data ?? parsed;
    const port =
      typeof obj.port === "number" && Number.isInteger(obj.port) && obj.port > 0 && obj.port <= 65535
        ? obj.port
        : undefined;
    return { enabled: obj.enabled, port };
  } catch {
    const m = /port["']?\s*[:=]\s*(\d{2,5})/i.exec(trimmed);
    const port = m ? Number(m[1]) : undefined;
    return {
      port: port && port > 0 && port <= 65535 ? port : undefined,
    };
  }
}

const SCREENCAST_CONFIG_COOLDOWN_MS = 2000;
const DAEMON_IPC_TIMEOUT_MS = 1500;
const DAEMON_IPC_MAX_BYTES = 64 * 1024;

interface ScreencastConfigEntry {
  lastAttemptAt: number;
  lastSuccessAt: number;
  inFlight?: Promise<boolean>;
}

const screencastConfigState = new Map<string, ScreencastConfigEntry>();

/** Resolves the daemon IPC socket directory matching agent-browser's lookup order. */
export function getBrowserSocketDir(): string {
  const explicit = process.env.AGENT_BROWSER_SOCKET_DIR?.trim();
  if (explicit) return explicit;
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  if (xdg) return path.join(xdg, "agent-browser");
  return path.join(os.homedir(), ".agent-browser");
}

function isSafeSocketKey(key: string): boolean {
  return Boolean(key) && key !== "." && key !== ".." && !key.includes("..") && !/[\\/\0]/.test(key);
}

function resolveCliSocketKey(sessionKey: string): string {
  return getCleanSessionKey(sessionKey).replace(/[^a-zA-Z0-9_-]/g, "_");
}

interface DaemonCommandResponse {
  id?: string;
  success?: boolean;
  error?: string;
  data?: unknown;
}

/**
 * Sends a single newline-delimited IPC JSON command to an active agent-browser daemon.
 * Returns null if no daemon socket/port file exists or the daemon does not respond.
 */
async function sendDaemonCommand(
  sessionKey: string,
  command: Record<string, unknown>,
): Promise<DaemonCommandResponse | null> {
  if (!isSafeSocketKey(sessionKey)) return null;
  const cliKey = resolveCliSocketKey(sessionKey);
  const socketDir = getBrowserSocketDir();
  const sockPath = path.join(socketDir, `${cliKey}.sock`);
  const portPath = path.join(socketDir, `${cliKey}.port`);

  let target: { path: string } | { host: string; port: number } | null = null;
  if (process.platform !== "win32" && fs.existsSync(sockPath)) {
    target = { path: sockPath };
  } else {
    try {
      const rawPort = (await fs.promises.readFile(portPath, "utf8")).trim();
      const port = Number(rawPort);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        target = { host: "127.0.0.1", port };
      }
    } catch {
      return null;
    }
  }
  if (!target) return null;

  return new Promise<DaemonCommandResponse | null>((resolve) => {
    let settled = false;
    let buffer = "";
    const finish = (val: DaemonCommandResponse | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(val);
    };

    const socket = net.createConnection(target);
    socket.setTimeout(DAEMON_IPC_TIMEOUT_MS);
    socket.once("connect", () => {
      const id = `sc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
      socket.write(`${JSON.stringify({ id, ...command })}\n`);
    });
    socket.on("data", (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (buffer.length > DAEMON_IPC_MAX_BYTES) {
        finish(null);
        return;
      }
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx === -1) return;
      const line = buffer.slice(0, newlineIdx).trim();
      if (!line) return;
      try {
        finish(JSON.parse(line) as DaemonCommandResponse);
      } catch {
        finish(null);
      }
    });
    socket.once("timeout", () => finish(null));
    socket.once("error", () => finish(null));
    socket.once("end", () => {
      const trimmed = buffer.trim();
      if (!trimmed) {
        finish(null);
        return;
      }
      try {
        finish(JSON.parse(trimmed) as DaemonCommandResponse);
      } catch {
        finish(null);
      }
    });
  });
}

function isPngStreamPreferred(): boolean {
  return (process.env.AGENT_BROWSER_STREAM_FORMAT || "png").trim().toLowerCase() !== "jpeg";
}

export function getDesiredStreamFormat(): "png" | "jpeg" {
  return (process.env.AGENT_BROWSER_STREAM_FORMAT || "png").trim().toLowerCase() === "jpeg"
    ? "jpeg"
    : "png";
}

function getDesiredStreamConfig(): {
  format: "png" | "jpeg";
  maxWidth: number;
  maxHeight: number;
  quality?: number;
} {
  const format = getDesiredStreamFormat();
  const maxWidth = Math.max(
    320,
    Math.min(3840, Math.round(Number(process.env.AGENT_BROWSER_STREAM_MAX_WIDTH) || 3840)),
  );
  const maxHeight = Math.max(
    240,
    Math.min(2160, Math.round(Number(process.env.AGENT_BROWSER_STREAM_MAX_HEIGHT) || 2160)),
  );
  if (format === "jpeg") {
    const quality = Math.max(
      1,
      Math.min(100, Math.round(Number(process.env.AGENT_BROWSER_STREAM_QUALITY) || 100)),
    );
    return { format, maxWidth, maxHeight, quality };
  }
  return { format, maxWidth, maxHeight };
}

/**
 * Reconfigures the live CDP screencast on the running daemon (defaults to lossless PNG
 * at full viewport/HiDPI bounds) so text and UI edges avoid JPEG 4:2:0 chroma noise.
 */
export async function configureHighQualityScreencast(
  sessionKey: string,
  options?: { force?: boolean },
): Promise<boolean> {
  if (!isSafeSocketKey(sessionKey)) return false;
  const cliKey = resolveCliSocketKey(sessionKey);
  const existing = screencastConfigState.get(cliKey);
  if (existing?.inFlight) return existing.inFlight;
  if (
    !options?.force &&
    existing &&
    existing.lastSuccessAt > 0 &&
    Date.now() - existing.lastSuccessAt < SCREENCAST_CONFIG_COOLDOWN_MS
  ) {
    return false;
  }

  const run = (async (): Promise<boolean> => {
    const cfg = getDesiredStreamConfig();
    const startCmd: Record<string, unknown> = {
      action: "screencast_start",
      format: cfg.format,
      maxWidth: cfg.maxWidth,
      maxHeight: cfg.maxHeight,
      everyNthFrame: 1,
    };
    if (cfg.quality !== undefined) {
      startCmd.quality = cfg.quality;
    }

    let res = await sendDaemonCommand(sessionKey, startCmd);
    if (res && res.success === false && typeof res.error === "string" && /already active/i.test(res.error)) {
      await sendDaemonCommand(sessionKey, { action: "screencast_stop" });
      res = await sendDaemonCommand(sessionKey, startCmd);
    }

    const ok = Boolean(res?.success);
    const now = Date.now();
    screencastConfigState.set(cliKey, {
      lastAttemptAt: now,
      lastSuccessAt: ok ? now : existing?.lastSuccessAt ?? 0,
    });
    return ok;
  })();

  screencastConfigState.set(cliKey, {
    lastAttemptAt: Date.now(),
    lastSuccessAt: existing?.lastSuccessAt ?? 0,
    inFlight: run,
  });
  return run;
}

export async function ensureStreamPort(
  sessionKey: string,
  options?: { forceConfig?: boolean },
): Promise<number> {
  const key = getCleanSessionKey(sessionKey);
  const force = Boolean(options?.forceConfig);
  const statusRes = await runBrowserCli(["stream", "status", "--json"], key);
  if (statusRes.ok) {
    const info = parseStreamPort(statusRes.stdout);
    if (info.enabled !== false && info.port) {
      await configureHighQualityScreencast(key, { force }).catch(() => false);
      return info.port;
    }
  }

  const enableRes = await runBrowserCli(["stream", "enable"], key);
  if (enableRes.ok) {
    const info = parseStreamPort(enableRes.stdout);
    if (info.port) {
      await configureHighQualityScreencast(key, { force }).catch(() => false);
      return info.port;
    }
  }

  const recheck = await runBrowserCli(["stream", "status", "--json"], key);
  if (recheck.ok) {
    const info = parseStreamPort(recheck.stdout);
    if (info.port) {
      await configureHighQualityScreencast(key, { force }).catch(() => false);
      return info.port;
    }
  }

  throw new Error(enableRes.error || statusRes.error || "Failed to enable browser live stream.");
}

function broadcast(entry: StreamEntry, evt: BrowserStreamEvent): void {
  for (const sub of [...entry.subscribers]) {
    try {
      sub(evt);
    } catch {
      /* isolate subscriber failures */
    }
  }
}

function scheduleUrlSync(entry: StreamEntry): void {
  if (entry.syncTimer) clearTimeout(entry.syncTimer);
  entry.syncTimer = setTimeout(() => {
    entry.syncTimer = null;
    void syncSessionState(entry.key, true).catch(() => {});
  }, 120);
}

function closeSocket(entry: StreamEntry): void {
  if (entry.ws) {
    try {
      entry.ws.close();
    } catch {
      /* ignore */
    }
    entry.ws = null;
  }
}

async function connectEntry(entry: StreamEntry): Promise<void> {
  if (entry.ws && entry.ws.readyState === WebSocket.OPEN) return;
  if (entry.connecting) return entry.connecting;

  entry.connecting = (async () => {
    if (typeof WebSocket === "undefined") {
      throw new Error("WebSocket client unavailable in this Node runtime.");
    }
    if (!getBrowserSession(entry.key)) {
      throw new Error("No active browser session.");
    }

    const port = await ensureStreamPort(entry.key);
    if (streams.get(entry.key) !== entry || !getBrowserSession(entry.key)) {
      return;
    }
    entry.port = port;
    closeSocket(entry);

    await new Promise<void>((resolve, reject) => {
      const wsUrl = `ws://127.0.0.1:${port}/?pacing=ack&maxFps=0`;
      const ws = new WebSocket(wsUrl);
      let settled = false;

      const openTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch {}
          reject(new Error("Timed out connecting to browser stream server."));
        }
      }, 8_000);

      ws.addEventListener("open", () => {
        if (isPngStreamPreferred()) {
          void configureHighQualityScreencast(entry.key, { force: true });
        }
        clearTimeout(openTimeout);
        entry.ws = ws;
        entry.backoffMs = RECONNECT_BASE_MS;
        settled = true;
        broadcast(entry, { type: "status", streaming: true });
        resolve();
      });

      ws.addEventListener("message", (ev) => {
        if (typeof ev.data !== "string") return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = msg.type;
        if (type === "frame" && typeof msg.data === "string" && typeof msg.seq === "number") {
          if (msg.data.startsWith("/9j/") && isPngStreamPreferred()) {
            void configureHighQualityScreencast(entry.key);
          }
          try {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "ack", seq: msg.seq }));
            }
          } catch {
            /* ignore ack send error */
          }
          const frameEvt: Extract<BrowserStreamEvent, { type: "frame" }> = {
            type: "frame",
            seq: msg.seq,
            data: msg.data,
            metadata: (msg.metadata as BrowserFrameMetadata) ?? {
              deviceWidth: 1280,
              deviceHeight: 720,
            },
          };
          entry.latestFrame = frameEvt;
          broadcast(entry, frameEvt);
        } else if (type === "url" && typeof msg.url === "string") {
          broadcast(entry, { type: "url", url: msg.url });
          scheduleUrlSync(entry);
        } else if (type === "console") {
          emitBrowserConsole(entry.key, msg);
          broadcast(entry, { type: "console", entry: msg });
        } else if (type === "tabs" && Array.isArray(msg.tabs)) {
          if (isPngStreamPreferred()) {
            void configureHighQualityScreencast(entry.key, { force: true });
          }
          broadcast(entry, { type: "tabs", tabs: msg.tabs });
        } else if (type === "status") {
          broadcast(entry, {
            type: "status",
            streaming: Boolean(msg.screencasting ?? true),
            engine: typeof msg.engine === "string" ? msg.engine : undefined,
          });
        }
      });

      ws.addEventListener("close", () => {
        clearTimeout(openTimeout);
        if (entry.ws === ws) entry.ws = null;
        if (!settled) {
          settled = true;
          reject(new Error("Browser stream WebSocket closed before opening."));
          return;
        }
        broadcast(entry, { type: "status", streaming: false });
        if (entry.subscribers.size > 0 && getBrowserSession(entry.key) && !entry.reconnectTimer) {
          const delay = entry.backoffMs;
          entry.backoffMs = Math.min(entry.backoffMs * 2, RECONNECT_MAX_MS);
          entry.reconnectTimer = setTimeout(() => {
            entry.reconnectTimer = null;
            if (entry.subscribers.size > 0 && getBrowserSession(entry.key)) {
              void connectEntry(entry).catch((e) => {
                broadcast(entry, {
                  type: "error",
                  message: e instanceof Error ? e.message : "Stream reconnect failed.",
                });
              });
            }
          }, delay);
        }
      });

      ws.addEventListener("error", () => {
        if (!settled) {
          clearTimeout(openTimeout);
          settled = true;
          reject(new Error("Browser stream WebSocket error."));
        }
      });
    });
  })().finally(() => {
    entry.connecting = null;
  });

  return entry.connecting;
}

/**
 * Subscribe to live screencast frames and browser telemetry for a user session.
 * Immediately replays the most recent cached frame if available.
 */
export function subscribeBrowserStream(
  sessionKey: string,
  listener: (evt: BrowserStreamEvent) => void,
): () => void {
  const key = getCleanSessionKey(sessionKey);
  const entry = getOrCreateEntry(key);
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  entry.subscribers.add(listener);

  if (entry.latestFrame) {
    try {
      listener(entry.latestFrame);
    } catch {
      /* ignore */
    }
  }

  void connectEntry(entry).catch((e) => {
    if (!entry.subscribers.has(listener)) return;
    listener({
      type: "error",
      message: e instanceof Error ? e.message : "Failed to connect live browser stream.",
    });
  });

  return () => {
    entry.subscribers.delete(listener);
    if (entry.subscribers.size === 0 && !entry.idleTimer) {
      entry.idleTimer = setTimeout(() => {
        entry.idleTimer = null;
        if (entry.subscribers.size === 0) {
          closeBrowserStream(key);
        }
      }, STREAM_IDLE_CLOSE_MS);
    }
  };
}

const SPECIAL_KEY_VK_MAP: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Clear: 12,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  Esc: 27,
  Space: 32,
  " ": 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  Left: 37,
  ArrowUp: 38,
  Up: 38,
  ArrowRight: 39,
  Right: 39,
  ArrowDown: 40,
  Down: 40,
  Insert: 45,
  Delete: 46,
  Del: 46,
  Meta: 91,
  OS: 91,
  ContextMenu: 93,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
};

const CODE_VK_MAP: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  NumpadEnter: 13,
  ShiftLeft: 16,
  ShiftRight: 16,
  ControlLeft: 17,
  ControlRight: 17,
  AltLeft: 18,
  AltRight: 18,
  CapsLock: 20,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  MetaLeft: 91,
  MetaRight: 92,
  ContextMenu: 93,
  NumpadMultiply: 106,
  NumpadAdd: 107,
  NumpadSubtract: 109,
  NumpadDecimal: 110,
  NumpadDivide: 111,
  Semicolon: 186,
  Equal: 187,
  Comma: 188,
  Minus: 189,
  Period: 190,
  Slash: 191,
  Backquote: 192,
  BracketLeft: 219,
  Backslash: 220,
  BracketRight: 221,
  Quote: 222,
};

const NON_PRINTABLE_EDIT_KEYS = new Set(["Backspace", "Delete", "Del"]);

function resolveVirtualKeyCode(key?: string, code?: string): number | undefined {
  if (key && key in SPECIAL_KEY_VK_MAP) return SPECIAL_KEY_VK_MAP[key];
  if (code && code in CODE_VK_MAP) return CODE_VK_MAP[code];
  if (code) {
    if (/^Key([A-Z])$/.test(code)) return code.charCodeAt(3);
    if (/^Digit([0-9])$/.test(code)) return code.charCodeAt(5);
    if (/^Numpad([0-9])$/.test(code)) return 96 + Number(code.slice(6));
    const fMatch = /^F(\d{1,2})$/.exec(code);
    if (fMatch) {
      const n = Number(fMatch[1]);
      if (n >= 1 && n <= 12) return 111 + n;
    }
  }
  if (key && key.length === 1) {
    const upper = key.toUpperCase();
    const cc = upper.charCodeAt(0);
    if ((cc >= 65 && cc <= 90) || (cc >= 48 && cc <= 57)) {
      return cc;
    }
    return key.charCodeAt(0);
  }
  return undefined;
}

/**
 * Normalizes CDP `Input.dispatchKeyEvent` payloads so editing keys (Backspace, Delete,
 * arrows, Enter, chords) always carry valid `windowsVirtualKeyCode`/`nativeVirtualKeyCode`
 * and never attach stray printable text on non-printable or keyUp events.
 */
export function normalizeKeyboardInput(
  payload: Extract<BrowserInputPayload, { type: "input_keyboard" }>,
): Extract<BrowserInputPayload, { type: "input_keyboard" }> {
  const vk =
    typeof payload.windowsVirtualKeyCode === "number" && payload.windowsVirtualKeyCode > 0
      ? payload.windowsVirtualKeyCode
      : resolveVirtualKeyCode(payload.key, payload.code);
  const nvk =
    typeof payload.nativeVirtualKeyCode === "number" && payload.nativeVirtualKeyCode > 0
      ? payload.nativeVirtualKeyCode
      : vk;
  const modifiers = payload.modifiers ?? 0;
  const hasNonShiftModifier = (modifiers & 7) !== 0; // Alt(1) | Ctrl(2) | Meta(4)
  const isEditingKey = Boolean(payload.key && NON_PRINTABLE_EDIT_KEYS.has(payload.key));

  const out: Extract<BrowserInputPayload, { type: "input_keyboard" }> = {
    ...payload,
    ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
    ...(nvk !== undefined ? { nativeVirtualKeyCode: nvk } : {}),
  };

  if (payload.eventType === "keyUp" || isEditingKey || hasNonShiftModifier) {
    delete out.text;
    delete out.unmodifiedText;
    return out;
  }

  if (payload.eventType === "keyDown" || payload.eventType === "rawKeyDown") {
    if (out.text === undefined) {
      if (payload.key === "Enter" || payload.code === "NumpadEnter") {
        out.text = "\r";
        out.unmodifiedText = out.unmodifiedText ?? "\r";
      } else if (payload.key === "Space") {
        out.text = " ";
        out.unmodifiedText = out.unmodifiedText ?? " ";
      } else if (payload.key && payload.key.length === 1) {
        out.text = payload.key;
        out.unmodifiedText = out.unmodifiedText ?? payload.key;
      }
    } else if (out.unmodifiedText === undefined) {
      out.unmodifiedText = out.text;
    }
  }

  return out;
}

/** Forward mouse, wheel, keyboard, touch, or text-insert input directly to the live session. */
export async function sendBrowserInput(
  sessionKey: string,
  payload: BrowserInputPayload,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const key = getCleanSessionKey(sessionKey);
  if (!getBrowserSession(key)) {
    return { ok: false, error: "No active browser session." };
  }

  if (payload.type === "insert_text") {
    const r = await runBrowserCli(["keyboard", "inserttext", payload.text], key);
    if (!r.ok) return { ok: false, error: r.error || "Failed to insert text." };
    return { ok: true };
  }

  const outboundPayload =
    payload.type === "input_keyboard" ? normalizeKeyboardInput(payload) : payload;

  const entry = getOrCreateEntry(key);
  try {
    await connectEntry(entry);
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Live stream unavailable.",
    };
  }

  if (!entry.ws || entry.ws.readyState !== WebSocket.OPEN) {
    return { ok: false, error: "Browser stream socket is not open." };
  }

  try {
    entry.ws.send(JSON.stringify(outboundPayload));
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Failed to dispatch browser input.",
    };
  }
}

export function closeBrowserStream(sessionKey: string): void {
  const key = getCleanSessionKey(sessionKey);
  const entry = streams.get(key);
  if (!entry) return;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  if (entry.syncTimer) clearTimeout(entry.syncTimer);
  if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
  closeSocket(entry);
  entry.subscribers.clear();
  entry.latestFrame = null;
  streams.delete(key);
}
