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
  at: number;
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
  return Boolean(key) && key !== "." && key !== ".." && !/[\\/]/.test(key);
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
  const socketDir = getBrowserSocketDir();
  const sockPath = path.join(socketDir, `${sessionKey}.sock`);
  const portPath = path.join(socketDir, `${sessionKey}.port`);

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

function getDesiredStreamConfig(): {
  format: "png" | "jpeg";
  maxWidth: number;
  maxHeight: number;
  quality?: number;
} {
  const format =
    (process.env.AGENT_BROWSER_STREAM_FORMAT || "png").trim().toLowerCase() === "jpeg"
      ? "jpeg"
      : "png";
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
  const existing = screencastConfigState.get(sessionKey);
  if (existing?.inFlight) return existing.inFlight;
  if (!options?.force && existing && Date.now() - existing.at < SCREENCAST_CONFIG_COOLDOWN_MS) {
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

    screencastConfigState.set(sessionKey, { at: Date.now() });
    return Boolean(res?.success);
  })();

  screencastConfigState.set(sessionKey, { at: existing?.at ?? 0, inFlight: run });
  return run;
}

export async function ensureStreamPort(sessionKey: string): Promise<number> {
  const key = getCleanSessionKey(sessionKey);
  const statusRes = await runBrowserCli(["stream", "status", "--json"], key);
  if (statusRes.ok) {
    const info = parseStreamPort(statusRes.stdout);
    if (info.enabled !== false && info.port) {
      await configureHighQualityScreencast(key).catch(() => false);
      return info.port;
    }
  }

  const enableRes = await runBrowserCli(["stream", "enable"], key);
  if (enableRes.ok) {
    const info = parseStreamPort(enableRes.stdout);
    if (info.port) {
      await configureHighQualityScreencast(key).catch(() => false);
      return info.port;
    }
  }

  const recheck = await runBrowserCli(["stream", "status", "--json"], key);
  if (recheck.ok) {
    const info = parseStreamPort(recheck.stdout);
    if (info.port) {
      await configureHighQualityScreencast(key).catch(() => false);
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
          void configureHighQualityScreencast(entry.key);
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
            void configureHighQualityScreencast(entry.key);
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
    entry.ws.send(JSON.stringify(payload));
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
