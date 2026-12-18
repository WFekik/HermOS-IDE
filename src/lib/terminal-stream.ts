import type { TerminalRequest, TerminalResponse } from "@/lib/types";
import { fetchWithInstanceToken } from "@/lib/instance-token";

export type TerminalOutputStream = "stdout" | "stderr";

export type TerminalStreamEvent =
  | {
      type: "start";
      command: string;
      shell?: string;
      cwd?: string;
      startedAt: number;
    }
  | {
      type: "chunk";
      stream: TerminalOutputStream;
      text: string;
    }
  | {
      type: "done";
      ok: boolean;
      exitCode: number;
      durationMs: number;
      command: string;
      cwd?: string;
      blocked?: boolean;
      reason?: string;
      aborted?: boolean;
      stdout?: string;
      stderr?: string;
    }
  | {
      type: "error";
      message: string;
    };

export interface BufferedTerminalLine {
  id: string;
  kind: "out" | "err";
  text: string;
}

export interface TerminalLineBufferOptions {
  maxLines?: number;
  maxLineChars?: number;
  createId?: () => string;
}

const DEFAULT_MAX_LINES = 1000;
const DEFAULT_MAX_LINE_CHARS = 8192;
const LINE_TRUNCATED_SUFFIX = " …[truncated]";

let fallbackSeq = 0;
function defaultLineId(): string {
  fallbackSeq = (fallbackSeq + 1) % 1_000_000_000;
  return `tl-${Date.now().toString(36)}-${fallbackSeq.toString(36)}`;
}

/**
 * Bounded ring buffer for terminal stdout/stderr streaming.
 * Handles `\r` progress bar overwrites, split `\r\n` across chunks,
 * `\x1b[2K`/`\x1b[K` line erases, `\x1b[2J` screen clears, and `\b` backspaces
 * while keeping line object references stable for memoized React rendering.
 */
export class TerminalLineBuffer {
  private readonly maxLines: number;
  private readonly maxLineChars: number;
  private readonly createId: () => string;

  private lines: BufferedTerminalLine[] = [];
  private activeIdx: Record<"out" | "err", number | null> = { out: null, err: null };
  private pendingCr: Record<"out" | "err", boolean> = { out: false, err: false };
  private droppedLines = 0;

  constructor(opts: TerminalLineBufferOptions = {}) {
    this.maxLines = Math.max(10, opts.maxLines ?? DEFAULT_MAX_LINES);
    this.maxLineChars = Math.max(128, opts.maxLineChars ?? DEFAULT_MAX_LINE_CHARS);
    this.createId = opts.createId ?? defaultLineId;
  }

  get totalDroppedLines(): number {
    return this.droppedLines;
  }

  clear(): void {
    this.lines = [];
    this.activeIdx = { out: null, err: null };
    this.pendingCr = { out: false, err: false };
  }

  getLines(): BufferedTerminalLine[] {
    return this.lines.slice();
  }

  getJoinedText(kind: "out" | "err"): string {
    const out: string[] = [];
    for (const line of this.lines) {
      if (line.kind === kind) out.push(line.text);
    }
    return out.join("\n");
  }

  private ensureActiveLine(kind: "out" | "err"): number {
    const cur = this.activeIdx[kind];
    if (cur !== null && cur >= 0 && cur < this.lines.length && this.lines[cur].kind === kind) {
      return cur;
    }
    this.lines.push({ id: this.createId(), kind, text: "" });
    this.enforceRingCap();
    const idx = this.lines.length - 1;
    this.activeIdx[kind] = idx;
    return idx;
  }

  private replaceActiveLineText(kind: "out" | "err", nextText: string): void {
    const idx = this.ensureActiveLine(kind);
    const bounded =
      nextText.length > this.maxLineChars
        ? nextText.slice(0, this.maxLineChars - LINE_TRUNCATED_SUFFIX.length) +
          LINE_TRUNCATED_SUFFIX
        : nextText;
    const prev = this.lines[idx];
    if (prev.text === bounded) return;
    this.lines[idx] = { ...prev, text: bounded };
  }

  private appendToActiveLine(kind: "out" | "err", segment: string): void {
    if (!segment) return;
    const idx = this.ensureActiveLine(kind);
    const prev = this.lines[idx];
    if (prev.text.length >= this.maxLineChars) return;
    const combined = prev.text + segment;
    const bounded =
      combined.length > this.maxLineChars
        ? combined.slice(0, this.maxLineChars - LINE_TRUNCATED_SUFFIX.length) +
          LINE_TRUNCATED_SUFFIX
        : combined;
    this.lines[idx] = { ...prev, text: bounded };
  }

  private enforceRingCap(): void {
    if (this.lines.length <= this.maxLines) return;
    const excess = this.lines.length - this.maxLines;
    this.lines.splice(0, excess);
    this.droppedLines += excess;
    for (const k of ["out", "err"] as const) {
      const idx = this.activeIdx[k];
      if (idx === null) continue;
      this.activeIdx[k] = idx >= excess ? idx - excess : null;
    }
  }

  append(stream: TerminalOutputStream, chunk: string): void {
    if (!chunk) return;
    const kind: "out" | "err" = stream === "stderr" ? "err" : "out";

    // Tokenize control sequences we handle (\x1b[2J, \x1b[3J, \x1b[H, \x1b[K, \x1b[0K, \x1b[2K)
    // while keeping SGR color sequences (\x1b[...m) inside line text for AnsiText.
    const CTRL_RE = /\x1b\[(?:[0-9;]*[JKH])/g;
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = CTRL_RE.exec(chunk)) !== null) {
      if (match.index > cursor) {
        this.processPlain(kind, chunk.slice(cursor, match.index));
      }
      const seq = match[0];
      if (seq === "\x1b[2J" || seq === "\x1b[3J") {
        this.clear();
      } else if (seq === "\x1b[2K" || seq === "\x1b[K" || seq === "\x1b[0K") {
        this.pendingCr[kind] = false;
        this.replaceActiveLineText(kind, "");
      }
      // \x1b[H (cursor home) after \x1b[2J is already a no-op on cleared buffer
      cursor = CTRL_RE.lastIndex;
    }
    if (cursor < chunk.length) {
      this.processPlain(kind, chunk.slice(cursor));
    }
  }

  private processPlain(kind: "out" | "err", text: string): void {
    let i = 0;
    while (i < text.length) {
      const ch = text[i];

      if (ch === "\n") {
        if (this.pendingCr[kind]) {
          // `\r\n` split across chunks or adjacent — commit line cleanly without erasing.
          this.pendingCr[kind] = false;
        }
        // Ensure empty lines (`\n\n`) preserve a blank line, otherwise commit active line.
        if (this.activeIdx[kind] === null) {
          this.ensureActiveLine(kind);
        }
        this.activeIdx[kind] = null;
        i += 1;
        continue;
      }

      if (ch === "\r") {
        if (text[i + 1] === "\n") {
          this.pendingCr[kind] = false;
          if (this.activeIdx[kind] === null) {
            this.ensureActiveLine(kind);
          }
          this.activeIdx[kind] = null;
          i += 2;
        } else {
          this.pendingCr[kind] = true;
          i += 1;
        }
        continue;
      }

      if (ch === "\b") {
        if (this.pendingCr[kind]) {
          this.pendingCr[kind] = false;
          this.replaceActiveLineText(kind, "");
        } else if (this.activeIdx[kind] !== null) {
          const idx = this.activeIdx[kind]!;
          const cur = this.lines[idx]?.text ?? "";
          if (cur.length > 0) {
            this.replaceActiveLineText(kind, cur.slice(0, -1));
          }
        }
        i += 1;
        continue;
      }

      // Scan contiguous run of regular characters up to next \r, \n, or \b
      let nextSpecial = i + 1;
      while (
        nextSpecial < text.length &&
        text[nextSpecial] !== "\n" &&
        text[nextSpecial] !== "\r" &&
        text[nextSpecial] !== "\b"
      ) {
        nextSpecial += 1;
      }
      const segment = text.slice(i, nextSpecial);
      if (this.pendingCr[kind]) {
        this.pendingCr[kind] = false;
        this.replaceActiveLineText(kind, segment);
      } else {
        this.appendToActiveLine(kind, segment);
      }
      i = nextSpecial;
    }
  }
}

export function formatDurationMs(durationMs: number | undefined | null): string {
  if (durationMs === undefined || durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) {
    return "";
  }
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(durationMs < 10_000 ? 2 : 1)}s`;
  const mins = Math.floor(durationMs / 60_000);
  const secs = Math.round((durationMs % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export interface StreamTerminalCallbacks {
  onStart?: (evt: Extract<TerminalStreamEvent, { type: "start" }>) => void;
  onChunk?: (stream: TerminalOutputStream, text: string) => void;
  onDone?: (evt: Extract<TerminalStreamEvent, { type: "done" }>) => void;
  onError?: (message: string) => void;
}

export interface StreamTerminalOptions {
  endpoint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Executes a terminal/workspace command over SSE (`Accept: text/event-stream`),
 * flushing stdout/stderr chunks in real time as they arrive and gracefully
 * falling back to JSON responses (e.g. validation errors or legacy mocks).
 */
export async function streamTerminalCommand(
  payload: TerminalRequest | { command: string; shell?: TerminalRequest["shell"] },
  callbacks: StreamTerminalCallbacks,
  opts: StreamTerminalOptions = {},
): Promise<Extract<TerminalStreamEvent, { type: "done" }> | null> {
  const endpoint = opts.endpoint ?? "/api/terminal/run";
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  const timeoutSignal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  const combinedSignal =
    opts.signal && timeoutSignal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([opts.signal, timeoutSignal])
      : opts.signal ?? timeoutSignal;

  const res = await fetchWithInstanceToken(endpoint, {
    method: "POST",
    headers: {
      Accept: "text/event-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: combinedSignal,
    credentials: "include",
  });

  const contentType = res.headers?.get?.("content-type")?.toLowerCase() ?? "";

  if (!res.ok) {
    let message = `HTTP ${res.status} ${res.statusText}`.trim();
    if (contentType.includes("application/json") || !res.body) {
      try {
        const json = (await res.json()) as { error?: string };
        if (typeof json?.error === "string" && json.error) {
          message = json.error;
        }
      } catch {
        /* ignore */
      }
    } else {
      const txt = await res.text().catch(() => "");
      if (txt) message = txt.slice(0, 300);
    }
    callbacks.onError?.(message);
    const errDone: Extract<TerminalStreamEvent, { type: "done" }> = {
      type: "done",
      ok: false,
      exitCode: 1,
      durationMs: 0,
      command: payload.command,
      reason: message,
    };
    callbacks.onDone?.(errDone);
    return errDone;
  }

  // Legacy / mock JSON fallback
  if (!res.body || contentType.includes("application/json")) {
    const data = (await res.json()) as TerminalResponse & { cwd?: string; durationMs?: number };
    if (data.stdout) callbacks.onChunk?.("stdout", data.stdout);
    if (data.stderr && !data.blocked) callbacks.onChunk?.("stderr", data.stderr);
    const doneEvt: Extract<TerminalStreamEvent, { type: "done" }> = {
      type: "done",
      ok: Boolean(data.ok),
      exitCode: typeof data.exitCode === "number" ? data.exitCode : 0,
      durationMs: typeof data.durationMs === "number" ? data.durationMs : 0,
      command: data.command ?? payload.command,
      cwd: data.cwd,
      blocked: data.blocked,
      reason: data.reason,
      stdout: data.stdout,
      stderr: data.stderr,
    };
    callbacks.onDone?.(doneEvt);
    return doneEvt;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let sseBuffer = "";
  let doneEvent: Extract<TerminalStreamEvent, { type: "done" }> | null = null;

  const processFrame = (frame: string) => {
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const raw = dataLines.join("\n").trim();
    if (!raw) return;

    let evt: TerminalStreamEvent;
    try {
      evt = JSON.parse(raw) as TerminalStreamEvent;
    } catch {
      return;
    }

    if (evt.type === "start") {
      callbacks.onStart?.(evt);
    } else if (evt.type === "chunk") {
      callbacks.onChunk?.(evt.stream, evt.text);
    } else if (evt.type === "done") {
      doneEvent = evt;
      callbacks.onDone?.(evt);
    } else if (evt.type === "error") {
      callbacks.onError?.(evt.message);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const frames = sseBuffer.split(/\r?\n\r?\n/);
      sseBuffer = frames.pop() ?? "";
      for (const frame of frames) {
        processFrame(frame);
      }
    }
    sseBuffer += decoder.decode();
    if (sseBuffer.trim()) {
      processFrame(sseBuffer);
    }
  } finally {
    reader.releaseLock();
  }

  return doneEvent;
}
