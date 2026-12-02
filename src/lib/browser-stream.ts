import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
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
  deviceScaleFactor?: number;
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

interface RelayWsClient {
  socket: net.Socket;
  pacing: "ack" | "push";
  awaitingAckSeq: number | null;
  pendingLatestFrame: Extract<BrowserStreamEvent, { type: "frame" }> | null;
  recvBuf: Buffer;
  closed: boolean;
}

interface CdpPendingCall {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface StreamEntry {
  key: string;
  port: number | null;
  ws: WebSocket | null;
  cdpMode: boolean;
  cdpWs: WebSocket | null;
  cdpTargetUrl: string | null;
  cdpNextId: number;
  cdpPending: Map<number, CdpPendingCall>;
  frameSeq: number;
  relayServer: http.Server | null;
  relayPort: number | null;
  relayClients: Set<RelayWsClient>;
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
const CDP_CALL_TIMEOUT_MS = 4_000;
const RELAY_MAX_INBOUND_BYTES = 256 * 1024;
const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const g = globalThis as typeof globalThis & {
  __hermosBrowserStreams?: Map<string, StreamEntry>;
  __hermosBrowserStreamChangeHook?: boolean;
};

const streams: Map<string, StreamEntry> =
  g.__hermosBrowserStreams ?? (g.__hermosBrowserStreams = new Map());

if (!g.__hermosBrowserStreamChangeHook) {
  g.__hermosBrowserStreamChangeHook = true;
  browserEvents.on("change", (payload?: { sessionKey?: string; session?: unknown }) => {
    if (!payload?.sessionKey) return;
    if (!payload.session) {
      closeBrowserStream(payload.sessionKey);
      return;
    }
    const key = getCleanSessionKey(payload.sessionKey);
    const entry = streams.get(key);
    if (entry?.cdpMode && entry.cdpWs && entry.cdpWs.readyState === WebSocket.OPEN) {
      void refreshCdpTargetOrScreencast(entry);
    }
  });
  browserEvents.on(
    "viewport",
    (payload?: { sessionKey?: string; viewport?: { width: number; height: number; deviceScaleFactor?: number } }) => {
      if (!payload?.sessionKey) return;
      const key = getCleanSessionKey(payload.sessionKey);
      const entry = streams.get(key);
      if (!entry) return;
      if (payload.viewport) {
        broadcast(entry, {
          type: "status",
          streaming: Boolean(
            (entry.cdpWs && entry.cdpWs.readyState === WebSocket.OPEN) ||
              (entry.ws && entry.ws.readyState === WebSocket.OPEN),
          ),
          viewport: { width: payload.viewport.width, height: payload.viewport.height },
        });
      }
      if (entry.cdpWs && entry.cdpWs.readyState === WebSocket.OPEN) {
        void applyCdpViewportAndRestartScreencast(entry, payload.viewport);
      } else if (isPngStreamPreferred()) {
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
      cdpMode: false,
      cdpWs: null,
      cdpTargetUrl: null,
      cdpNextId: 1,
      cdpPending: new Map(),
      frameSeq: 0,
      relayServer: null,
      relayPort: null,
      relayClients: new Set(),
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

function isLoopbackHostString(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === "127.0.0.1" ||
    lower === "localhost" ||
    lower === "::1" ||
    lower === "[::1]"
  );
}

function isAllowedLoopbackOrigin(originHeader?: string): boolean {
  if (!originHeader) return true;
  if (originHeader === "null") return false;
  try {
    const u = new URL(originHeader);
    const h = u.hostname.toLowerCase();
    return (
      h === "127.0.0.1" ||
      h === "localhost" ||
      h === "::1" ||
      h === "[::1]" ||
      h === "tauri.localhost"
    );
  } catch {
    return false;
  }
}

export function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeWsControlFrame(opcode: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const len = Math.min(125, payload.length);
  const header = Buffer.allocUnsafe(2 + len);
  header[0] = 0x80 | (opcode & 0x0f);
  header[1] = len;
  if (len > 0) payload.copy(header, 2, 0, len);
  return header;
}

function sendToRelayClient(client: RelayWsClient, evt: BrowserStreamEvent): void {
  if (client.closed || client.socket.destroyed) return;
  if (evt.type === "frame" && client.pacing === "ack") {
    if (client.awaitingAckSeq !== null) {
      client.pendingLatestFrame = evt;
      return;
    }
    client.awaitingAckSeq = evt.seq;
  }
  try {
    client.socket.write(encodeWsTextFrame(JSON.stringify(evt)));
  } catch {
    client.closed = true;
    try {
      client.socket.destroy();
    } catch {
      /* ignore */
    }
  }
}

function scheduleIdleCloseIfUnused(entry: StreamEntry): void {
  if (entry.subscribers.size === 0 && entry.relayClients.size === 0 && !entry.idleTimer) {
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.subscribers.size === 0 && entry.relayClients.size === 0) {
        closeBrowserStream(entry.key);
      }
    }, STREAM_IDLE_CLOSE_MS);
    if (typeof entry.idleTimer.unref === "function") entry.idleTimer.unref();
  }
}

function clearIdleCloseTimer(entry: StreamEntry): void {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

function processRelaySocketFrames(entry: StreamEntry, client: RelayWsClient): void {
  while (!client.closed && client.recvBuf.length >= 2) {
    const b0 = client.recvBuf[0];
    const b1 = client.recvBuf[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (client.recvBuf.length < offset + 2) return;
      payloadLen = client.recvBuf.readUInt16BE(offset);
      offset += 2;
    } else if (payloadLen === 127) {
      if (client.recvBuf.length < offset + 8) return;
      const bigLen = client.recvBuf.readBigUInt64BE(offset);
      if (bigLen > BigInt(RELAY_MAX_INBOUND_BYTES)) {
        client.closed = true;
        client.socket.destroy();
        return;
      }
      payloadLen = Number(bigLen);
      offset += 8;
    }

    if (payloadLen > RELAY_MAX_INBOUND_BYTES) {
      client.closed = true;
      client.socket.destroy();
      return;
    }

    const maskBytes = masked ? 4 : 0;
    if (client.recvBuf.length < offset + maskBytes + payloadLen) return;

    let payload = client.recvBuf.subarray(offset + maskBytes, offset + maskBytes + payloadLen);
    if (masked) {
      const mask = client.recvBuf.subarray(offset, offset + 4);
      const unmasked = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        unmasked[i] = payload[i] ^ mask[i & 3];
      }
      payload = unmasked;
    }
    client.recvBuf = client.recvBuf.subarray(offset + maskBytes + payloadLen);

    if (opcode === 0x08) {
      client.closed = true;
      try {
        client.socket.end(encodeWsControlFrame(0x08));
      } catch {
        client.socket.destroy();
      }
      return;
    }
    if (opcode === 0x09) {
      try {
        client.socket.write(encodeWsControlFrame(0x0a, payload));
      } catch {
        /* ignore */
      }
      continue;
    }
    if (opcode === 0x01 || opcode === 0x00) {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(payload.toString("utf8")) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (msg.type === "ack") {
        client.awaitingAckSeq = null;
        const nextFrame = client.pendingLatestFrame;
        client.pendingLatestFrame = null;
        if (nextFrame) {
          sendToRelayClient(client, nextFrame);
        }
      } else if (msg.type === "config") {
        if (msg.pacing === "push" || msg.pacing === "ack") {
          client.pacing = msg.pacing;
          if (client.pacing === "push") {
            client.awaitingAckSeq = null;
            const nextFrame = client.pendingLatestFrame;
            client.pendingLatestFrame = null;
            if (nextFrame) sendToRelayClient(client, nextFrame);
          }
        }
      } else if (
        msg.type === "input_mouse" ||
        msg.type === "input_keyboard" ||
        msg.type === "input_touch"
      ) {
        void dispatchRelayClientInput(entry, msg as BrowserInputPayload);
      }
    }
  }
}

async function dispatchRelayClientInput(entry: StreamEntry, payload: BrowserInputPayload): Promise<void> {
  if (entry.cdpWs && entry.cdpWs.readyState === WebSocket.OPEN) {
    try {
      await dispatchCdpInput(entry, payload);
      return;
    } catch {
      /* fall through to legacy WS if CDP closed */
    }
  }
  if (entry.ws && entry.ws.readyState === WebSocket.OPEN) {
    const out = payload.type === "input_keyboard" ? normalizeKeyboardInput(payload) : payload;
    try {
      entry.ws.send(JSON.stringify(out));
    } catch {
      /* ignore */
    }
  }
}

async function ensureRelayServer(entry: StreamEntry): Promise<number> {
  if (entry.relayServer && entry.relayPort) {
    return entry.relayPort;
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(426, { "Content-Type": "text/plain" });
    res.end("WebSocket upgrade required");
  });

  server.on("upgrade", (req, socket, head) => {
    const netSock = socket as net.Socket;
    const wsKey = req.headers["sec-websocket-key"];
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!wsKey || typeof wsKey !== "string" || !isAllowedLoopbackOrigin(origin)) {
      netSock.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      netSock.destroy();
      return;
    }

    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pacing = reqUrl.searchParams.get("pacing") === "push" ? "push" : "ack";
    const accept = crypto
      .createHash("sha1")
      .update(wsKey.trim() + WS_MAGIC_GUID)
      .digest("base64");

    netSock.setNoDelay(true);
    netSock.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const client: RelayWsClient = {
      socket: netSock,
      pacing,
      awaitingAckSeq: null,
      pendingLatestFrame: null,
      recvBuf: head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0),
      closed: false,
    };

    clearIdleCloseTimer(entry);
    entry.relayClients.add(client);

    netSock.on("data", (chunk: Buffer) => {
      if (client.closed) return;
      client.recvBuf = Buffer.concat([client.recvBuf, chunk]);
      processRelaySocketFrames(entry, client);
    });
    const cleanupClient = () => {
      client.closed = true;
      entry.relayClients.delete(client);
      scheduleIdleCloseIfUnused(entry);
    };
    netSock.once("close", cleanupClient);
    netSock.once("error", cleanupClient);

    sendToRelayClient(client, {
      type: "status",
      streaming: Boolean(entry.cdpWs && entry.cdpWs.readyState === WebSocket.OPEN),
      engine: "cdp-png",
    });
    if (entry.latestFrame) {
      sendToRelayClient(client, entry.latestFrame);
    }
    if (client.recvBuf.length > 0) {
      processRelaySocketFrames(entry, client);
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error) => {
      server.off("error", onErr);
      reject(err);
    };
    server.once("error", onErr);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onErr);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    try {
      server.close();
    } catch {
      /* ignore */
    }
    throw new Error("Failed to bind loopback browser relay WebSocket.");
  }

  entry.relayServer = server;
  entry.relayPort = addr.port;
  return addr.port;
}

interface CdpTargetEntry {
  id?: string;
  type?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

async function resolveLoopbackCdpPageTarget(sessionKey: string): Promise<string | null> {
  let res: { ok: boolean; stdout: string };
  try {
    res = await runBrowserCli(["get", "cdp-url"], sessionKey);
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const raw = res.stdout.trim();
  if (!raw || !/^wss?:\/\//i.test(raw)) return null;

  let browserUrl: URL;
  try {
    browserUrl = new URL(raw);
  } catch {
    return null;
  }
  if (!isLoopbackHostString(browserUrl.hostname)) return null;

  try {
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    const t = ac ? setTimeout(() => ac.abort(), 2000) : null;
    const listRes = await fetch(`http://${browserUrl.host}/json/list`, {
      ...(ac ? { signal: ac.signal } : {}),
    });
    if (t) clearTimeout(t);
    if (!listRes.ok) return null;
    const targets = (await listRes.json()) as CdpTargetEntry[];
    if (!Array.isArray(targets)) return null;

    const pages = targets.filter(
      (item) =>
        item?.type === "page" &&
        typeof item.webSocketDebuggerUrl === "string" &&
        item.webSocketDebuggerUrl.startsWith("ws"),
    );
    const preferred =
      pages.find((p) => p.url && p.url !== "about:blank") ?? pages[0];
    if (!preferred?.webSocketDebuggerUrl) return null;

    const targetUrl = new URL(preferred.webSocketDebuggerUrl);
    if (!isLoopbackHostString(targetUrl.hostname)) return null;
    return targetUrl.toString();
  } catch {
    return null;
  }
}

function sendCdpFireAndForget(
  entry: StreamEntry,
  method: string,
  params?: Record<string, unknown>,
): void {
  const ws = entry.cdpWs;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const id = entry.cdpNextId++;
  try {
    ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
  } catch {
    /* ignore */
  }
}

function sendCdpCommand(
  entry: StreamEntry,
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  const ws = entry.cdpWs;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error("CDP WebSocket is not open."));
  }
  const id = entry.cdpNextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      entry.cdpPending.delete(id);
      reject(new Error(`CDP call ${method} timed out.`));
    }, CDP_CALL_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();
    entry.cdpPending.set(id, { resolve, reject, timer });
    try {
      ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
    } catch (e) {
      clearTimeout(timer);
      entry.cdpPending.delete(id);
      reject(e instanceof Error ? e : new Error("CDP send failed."));
    }
  });
}

async function startCdpScreencast(entry: StreamEntry): Promise<void> {
  const cfg = getDesiredStreamConfig();
  await sendCdpCommand(entry, "Page.stopScreencast").catch(() => {});
  await sendCdpCommand(entry, "Page.startScreencast", {
    format: cfg.format,
    maxWidth: cfg.maxWidth,
    maxHeight: cfg.maxHeight,
    everyNthFrame: 1,
    ...(cfg.quality !== undefined ? { quality: cfg.quality } : {}),
  });
}

async function applyCdpViewportAndRestartScreencast(
  entry: StreamEntry,
  vp?: { width: number; height: number; deviceScaleFactor?: number },
): Promise<void> {
  if (!entry.cdpWs || entry.cdpWs.readyState !== WebSocket.OPEN) return;
  if (vp) {
    await sendCdpCommand(entry, "Emulation.setDeviceMetricsOverride", {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: vp.deviceScaleFactor ?? 2,
      mobile: false,
      scale: 1,
    }).catch(() => {});
  }
  await startCdpScreencast(entry).catch(() => {});
}

async function refreshCdpTargetOrScreencast(entry: StreamEntry): Promise<void> {
  if (!entry.cdpMode) return;
  const pageWsUrl = await resolveLoopbackCdpPageTarget(entry.key);
  if (pageWsUrl && pageWsUrl !== entry.cdpTargetUrl) {
    closeCdpSocket(entry);
    await connectCdp(entry, pageWsUrl).catch(() => {});
    return;
  }
  if (entry.cdpWs && entry.cdpWs.readyState === WebSocket.OPEN) {
    await startCdpScreencast(entry).catch(() => {});
  }
}

async function dispatchCdpInput(entry: StreamEntry, payload: BrowserInputPayload): Promise<void> {
  if (payload.type === "input_mouse") {
    await sendCdpCommand(entry, "Input.dispatchMouseEvent", {
      type: payload.eventType,
      x: payload.x,
      y: payload.y,
      ...(payload.button !== undefined ? { button: payload.button } : {}),
      ...(payload.buttons !== undefined ? { buttons: payload.buttons } : {}),
      ...(payload.clickCount !== undefined ? { clickCount: payload.clickCount } : {}),
      ...(payload.deltaX !== undefined ? { deltaX: payload.deltaX } : {}),
      ...(payload.deltaY !== undefined ? { deltaY: payload.deltaY } : {}),
      ...(payload.modifiers !== undefined ? { modifiers: payload.modifiers } : {}),
    });
    return;
  }
  if (payload.type === "input_keyboard") {
    const k = normalizeKeyboardInput(payload);
    await sendCdpCommand(entry, "Input.dispatchKeyEvent", {
      type: k.eventType,
      ...(k.key !== undefined ? { key: k.key } : {}),
      ...(k.code !== undefined ? { code: k.code } : {}),
      ...(k.text !== undefined ? { text: k.text } : {}),
      ...(k.unmodifiedText !== undefined ? { unmodifiedText: k.unmodifiedText } : {}),
      ...(k.windowsVirtualKeyCode !== undefined
        ? { windowsVirtualKeyCode: k.windowsVirtualKeyCode }
        : {}),
      ...(k.nativeVirtualKeyCode !== undefined
        ? { nativeVirtualKeyCode: k.nativeVirtualKeyCode }
        : {}),
      ...(k.modifiers !== undefined ? { modifiers: k.modifiers } : {}),
      ...(k.autoRepeat !== undefined ? { autoRepeat: k.autoRepeat } : {}),
      ...(k.isKeypad !== undefined ? { isKeypad: k.isKeypad } : {}),
      ...(k.location !== undefined ? { location: k.location } : {}),
    });
    return;
  }
  if (payload.type === "input_touch") {
    await sendCdpCommand(entry, "Input.dispatchTouchEvent", {
      type: payload.eventType,
      touchPoints: payload.touchPoints,
      ...(payload.modifiers !== undefined ? { modifiers: payload.modifiers } : {}),
    });
  }
}

function closeCdpSocket(entry: StreamEntry): void {
  for (const [, p] of entry.cdpPending) {
    clearTimeout(p.timer);
    p.reject(new Error("CDP connection closed."));
  }
  entry.cdpPending.clear();
  if (entry.cdpWs) {
    try {
      entry.cdpWs.close();
    } catch {
      /* ignore */
    }
    entry.cdpWs = null;
  }
  entry.cdpTargetUrl = null;
}

async function connectCdp(entry: StreamEntry, preResolvedUrl?: string): Promise<boolean> {
  if (entry.cdpWs && entry.cdpWs.readyState === WebSocket.OPEN) return true;
  if (typeof WebSocket === "undefined") return false;
  const pageWsUrl = preResolvedUrl ?? (await resolveLoopbackCdpPageTarget(entry.key));
  if (!pageWsUrl) return false;
  if (streams.get(entry.key) !== entry || !getBrowserSession(entry.key)) return false;

  closeCdpSocket(entry);

  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(pageWsUrl);
    let settled = false;

    const openTimeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error("Timed out connecting to browser CDP page target."));
      }
    }, 6_000);

    ws.addEventListener("open", () => {
      clearTimeout(openTimeout);
      entry.cdpMode = true;
      entry.cdpWs = ws;
      entry.cdpTargetUrl = pageWsUrl;
      entry.backoffMs = RECONNECT_BASE_MS;
      settled = true;
      void (async () => {
        await sendCdpCommand(entry, "Page.enable").catch(() => {});
        await sendCdpCommand(entry, "Runtime.enable").catch(() => {});
        await startCdpScreencast(entry).catch(() => {});
      })();
      broadcast(entry, { type: "status", streaming: true, engine: "cdp-png" });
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

      if (typeof msg.id === "number") {
        const p = entry.cdpPending.get(msg.id);
        if (p) {
          entry.cdpPending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error && typeof msg.error === "object") {
            const errMsg = (msg.error as { message?: string }).message || "CDP error";
            p.reject(new Error(errMsg));
          } else {
            p.resolve(msg.result);
          }
        }
        return;
      }

      const method = msg.method;
      const params =
        msg.params && typeof msg.params === "object"
          ? (msg.params as Record<string, unknown>)
          : undefined;
      if (!method || !params) return;

      if (method === "Page.screencastFrame" && typeof params.data === "string") {
        if (typeof params.sessionId === "number") {
          sendCdpFireAndForget(entry, "Page.screencastFrameAck", {
            sessionId: params.sessionId,
          });
        }
        const rawMeta =
          params.metadata && typeof params.metadata === "object"
            ? (params.metadata as Partial<BrowserFrameMetadata>)
            : {};
        const seq = ++entry.frameSeq;
        const frameEvt: Extract<BrowserStreamEvent, { type: "frame" }> = {
          type: "frame",
          seq,
          data: params.data,
          metadata: {
            deviceWidth:
              typeof rawMeta.deviceWidth === "number" ? rawMeta.deviceWidth : 1280,
            deviceHeight:
              typeof rawMeta.deviceHeight === "number" ? rawMeta.deviceHeight : 800,
            ...(typeof rawMeta.pageScaleFactor === "number"
              ? { pageScaleFactor: rawMeta.pageScaleFactor }
              : {}),
            ...(typeof rawMeta.offsetTop === "number" ? { offsetTop: rawMeta.offsetTop } : {}),
            ...(typeof rawMeta.scrollOffsetX === "number"
              ? { scrollOffsetX: rawMeta.scrollOffsetX }
              : {}),
            ...(typeof rawMeta.scrollOffsetY === "number"
              ? { scrollOffsetY: rawMeta.scrollOffsetY }
              : {}),
            ...(typeof rawMeta.timestamp === "number" ? { timestamp: rawMeta.timestamp } : {}),
          },
        };
        entry.latestFrame = frameEvt;
        broadcast(entry, frameEvt);
      } else if (method === "Page.frameNavigated") {
        const frame =
          params.frame && typeof params.frame === "object"
            ? (params.frame as { parentId?: unknown; url?: unknown })
            : null;
        if (frame && !frame.parentId && typeof frame.url === "string") {
          broadcast(entry, { type: "url", url: frame.url });
          scheduleUrlSync(entry);
        }
      } else if (method === "Page.navigatedWithinDocument" && typeof params.url === "string") {
        broadcast(entry, { type: "url", url: params.url });
        scheduleUrlSync(entry);
      } else if (method === "Runtime.consoleAPICalled" || method === "Runtime.exceptionThrown") {
        emitBrowserConsole(entry.key, params);
        broadcast(entry, { type: "console", entry: params });
      }
    });

    ws.addEventListener("close", () => {
      clearTimeout(openTimeout);
      if (entry.cdpWs === ws) {
        entry.cdpWs = null;
        entry.cdpTargetUrl = null;
      }
      for (const [, p] of entry.cdpPending) {
        clearTimeout(p.timer);
        p.reject(new Error("CDP WebSocket closed."));
      }
      entry.cdpPending.clear();
      if (!settled) {
        settled = true;
        reject(new Error("CDP WebSocket closed before opening."));
        return;
      }
      broadcast(entry, { type: "status", streaming: false });
      const hasListeners = entry.subscribers.size > 0 || entry.relayClients.size > 0;
      if (hasListeners && getBrowserSession(entry.key) && !entry.reconnectTimer) {
        const delay = entry.backoffMs;
        entry.backoffMs = Math.min(entry.backoffMs * 2, RECONNECT_MAX_MS);
        entry.reconnectTimer = setTimeout(() => {
          entry.reconnectTimer = null;
          if ((entry.subscribers.size > 0 || entry.relayClients.size > 0) && getBrowserSession(entry.key)) {
            void connectEntry(entry).catch((e) => {
              broadcast(entry, {
                type: "error",
                message: e instanceof Error ? e.message : "CDP reconnect failed.",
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
        reject(new Error("CDP WebSocket error."));
      }
    });
  });

  return true;
}

export async function ensureStreamPort(
  sessionKey: string,
  options?: { forceConfig?: boolean },
): Promise<number> {
  const key = getCleanSessionKey(sessionKey);
  const entry = getOrCreateEntry(key);
  const cdpReady = await connectCdp(entry).catch(() => false);
  if (cdpReady) {
    if (options?.forceConfig) {
      await startCdpScreencast(entry).catch(() => {});
    }
    return ensureRelayServer(entry);
  }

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
  for (const client of [...entry.relayClients]) {
    sendToRelayClient(client, evt);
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
  if (entry.cdpWs && entry.cdpWs.readyState === WebSocket.OPEN) return;
  if (entry.ws && entry.ws.readyState === WebSocket.OPEN) return;
  if (entry.connecting) return entry.connecting;

  entry.connecting = (async () => {
    if (typeof WebSocket === "undefined") {
      throw new Error("WebSocket client unavailable in this Node runtime.");
    }
    if (!getBrowserSession(entry.key)) {
      throw new Error("No active browser session.");
    }

    const cdpOk = await connectCdp(entry).catch(() => false);
    if (cdpOk) {
      return;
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
        if ((entry.subscribers.size > 0 || entry.relayClients.size > 0) && getBrowserSession(entry.key) && !entry.reconnectTimer) {
          const delay = entry.backoffMs;
          entry.backoffMs = Math.min(entry.backoffMs * 2, RECONNECT_MAX_MS);
          entry.reconnectTimer = setTimeout(() => {
            entry.reconnectTimer = null;
            if ((entry.subscribers.size > 0 || entry.relayClients.size > 0) && getBrowserSession(entry.key)) {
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
  clearIdleCloseTimer(entry);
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
    scheduleIdleCloseIfUnused(entry);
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

  if (entry.cdpWs && entry.cdpWs.readyState === WebSocket.OPEN) {
    try {
      await dispatchCdpInput(entry, outboundPayload);
      return { ok: true };
    } catch (e) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : "Failed to dispatch browser CDP input.",
      };
    }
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
  closeCdpSocket(entry);
  closeSocket(entry);
  for (const client of [...entry.relayClients]) {
    client.closed = true;
    try {
      client.socket.destroy();
    } catch {
      /* ignore */
    }
  }
  entry.relayClients.clear();
  if (entry.relayServer) {
    try {
      entry.relayServer.close();
    } catch {
      /* ignore */
    }
    entry.relayServer = null;
    entry.relayPort = null;
  }
  entry.cdpMode = false;
  entry.subscribers.clear();
  entry.latestFrame = null;
  streams.delete(key);
}
