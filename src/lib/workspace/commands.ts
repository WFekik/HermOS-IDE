/**
 * Real shell command execution rooted at the active workspace: the
 * background-command registry, command safety analysis, env scrubbing,
 * spawn/stop/list lifecycle, output decoding, and the terminal help text.
 */
import path from "path";
import fs from "fs/promises";
import { existsSync, realpathSync, statSync, mkdirSync, readdirSync } from "fs";
import { spawn, execFile } from "child_process";
import { createHash, randomUUID } from "crypto";
import { db } from "@/lib/db";
import type { TerminalResponse } from "@/lib/types";
import { AGENT_TEMP_ROOT, safeUserId, ensureHermosTempDir } from "@/lib/paths";
import { TRUNCATION_DIR, truncationUserDir } from "@/lib/truncate";
import { getSandboxRunner } from "@/lib/sandbox";
import {
  isSubpathOrEqual,
  safePath,
  rootDirCache,
  userRoot,
  resolveRootDir,
  findExeOnPath,
} from "./paths";
import { ensureAgentTempDir } from "./workspaces";

const BOX_DRAWING_MAP: Record<string, string> = {
  "\u00b3": "│", // CP1252 ³ → │
  "\u00c3": "├", // CP1252 Ã → ├
  "\u00c4": "─", // CP1252 Ä → ─
  "\u00c0": "└", // CP1252 À → └
  "\u00c2": "┬", // CP1252 Â → ┬
  "\u00c1": "┴", // CP1252 Á → ┴
  "\u00c5": "┼", // CP1252 Å → ┼
  "\u00b4": "┤", // CP1252 ´ → ┤
};

export function decodeBuffer(chunk: Buffer): string {
  try {
    const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
    return utf8Decoder.decode(chunk);
  } catch {
    if (process.platform === "win32") {
      try {
        const text = new TextDecoder("windows-1252").decode(chunk);
        return text.replace(/[\u00b3\u00c3\u00c4\u00c0\u00c2\u00c1\u00c5\u00b4]/g, (c) => BOX_DRAWING_MAP[c] || c);
      } catch {
        // fallback
      }
    }
    return new TextDecoder("utf-8").decode(chunk);
  }
}

/**
 * Stateful per-stream chunk decoder that preserves multi-byte UTF-8 characters
 * split across pipe read boundaries while keeping Windows CP1252 fallback.
 */
function createChunkDecoder(): { decode: (chunk: Buffer) => string; flush: () => string } {
  let utf8Fatal = new TextDecoder("utf-8", { fatal: true });
  return {
    decode(chunk: Buffer): string {
      try {
        return utf8Fatal.decode(chunk, { stream: true });
      } catch {
        // Reset fatal decoder state after invalid byte sequence
        utf8Fatal = new TextDecoder("utf-8", { fatal: true });
        return decodeBuffer(chunk);
      }
    },
    flush(): string {
      try {
        return utf8Fatal.decode();
      } catch {
        return "";
      }
    },
  };
}

// Real shell terminal execution (`powershell.exe` on Win, `/bin/sh` on POSIX)
// rooted at the active workspace with configurable timeouts and a 10MB output buffer cap.

const MAX_COMMAND_OUTPUT = 10 * 1024 * 1024; // 10MB per stream

function truncateOut(s: string): string {
  if (s.length <= MAX_COMMAND_OUTPUT) return s;
  return s.slice(0, MAX_COMMAND_OUTPUT) + "\n...[output truncated]\n";
}

function appendCapped(current: string, chunk: string): string {
  if (current.length >= MAX_COMMAND_OUTPUT) return current;
  const next = current + chunk;
  if (next.length <= MAX_COMMAND_OUTPUT) return next;
  return next.slice(0, MAX_COMMAND_OUTPUT) + "\n...[output truncated - cap reached]\n";
}

export interface ExecResult extends TerminalResponse {
  cwd: string;
  durationMs?: number;
}

// Keyed by "userId:conversationId" so the agent can check/stop its own
// commands and the frontend can offer a stop button.

export interface BackgroundCommandStatusItem {
  commandId: string;
  execId: string;
  conversationId: string;
  command: string;
  startedAt: number;
  elapsedMs: number;
  status: "running" | "completed" | "failed" | "stopped";
  exitCode?: number | null;
  completedAt?: number;
  stdoutTail?: string;
  stderrTail?: string;
}

interface RunningCommand {
  process: ReturnType<typeof spawn>;
  userId: string;
  conversationId: string;
  commandId: string;
  startTime: number;
  command: string;
  stdout: string;
  stderr: string;
  execId?: string;
  outputListeners?: Set<() => void>;
}

interface GlobalCmdRegistry {
  serverBootId: string;
  runningCommands: Map<string, RunningCommand>;
  activeConversationCommands: Map<string, string>;
  stoppedCommandExecs: Set<string>;
  completedCommands: Map<string, CompletedCommand>;
  commandWaiters: Map<string, Array<(c: CompletedCommand) => void>>;
  backgroundCommandListeners: Set<BackgroundCommandListener>;
  recentCompletedCommands: Map<string, BackgroundCommandStatusItem[]>;
}

const MAX_RECENT_COMPLETED_PER_USER = 20;

const gCmd = globalThis as unknown as { __hermosCmdRegistry?: GlobalCmdRegistry };
const cmdRegistry: GlobalCmdRegistry = (gCmd.__hermosCmdRegistry ??= {
  serverBootId: randomUUID(),
  runningCommands: new Map<string, RunningCommand>(),
  activeConversationCommands: new Map<string, string>(),
  stoppedCommandExecs: new Set<string>(),
  completedCommands: new Map<string, CompletedCommand>(),
  commandWaiters: new Map<string, Array<(c: CompletedCommand) => void>>(),
  backgroundCommandListeners: new Set<BackgroundCommandListener>(),
  recentCompletedCommands: new Map<string, BackgroundCommandStatusItem[]>(),
});

export const SERVER_BOOT_ID = cmdRegistry.serverBootId;

const runningCommands = cmdRegistry.runningCommands;
const activeConversationCommands = cmdRegistry.activeConversationCommands;
/** execIds killed via stopRunningCommand — their close must not re-inject a completion. */
const stoppedCommandExecs = cmdRegistry.stoppedCommandExecs;
const completedCommands = cmdRegistry.completedCommands;
const commandWaiters = cmdRegistry.commandWaiters;
const backgroundCommandListeners = cmdRegistry.backgroundCommandListeners;
const recentCompletedCommands = cmdRegistry.recentCompletedCommands;

function tailOutput(text: string, maxChars = 1200): string | undefined {
  if (!text) return undefined;
  return text.length > maxChars ? text.slice(-maxChars) : text;
}

function isProcessHandleAlive(proc: ReturnType<typeof spawn> | undefined | null): boolean {
  if (!proc) return false;
  const p = proc as { exitCode?: number | null; signalCode?: string | null; killed?: boolean };
  return (p.exitCode ?? null) === null && (p.signalCode ?? null) === null && !p.killed;
}

function recordRecentCommand(userId: string, item: BackgroundCommandStatusItem): void {
  const list = recentCompletedCommands.get(userId) ?? [];
  const filtered = list.filter((x) => x.commandId !== item.commandId);
  filtered.unshift(item);
  if (filtered.length > MAX_RECENT_COMPLETED_PER_USER) {
    filtered.length = MAX_RECENT_COMPLETED_PER_USER;
  }
  recentCompletedCommands.set(userId, filtered);
}

function findRunningEntry(
  userId: string,
  conversationId: string,
  commandIdOrExecId?: string,
): { key: string; entry: RunningCommand } | null {
  const convKey = `${userId}:${conversationId}`;
  if (commandIdOrExecId) {
    const trimmed = commandIdOrExecId.trim();
    const direct = runningCommands.get(trimmed);
    if (direct && direct.userId === userId && (!conversationId || direct.conversationId === conversationId)) {
      return { key: trimmed, entry: direct };
    }
    const execKey = `${convKey}:${trimmed}`;
    const byExec = runningCommands.get(execKey);
    if (byExec) {
      return { key: execKey, entry: byExec };
    }
    for (const [k, v] of runningCommands) {
      if (v.userId !== userId) continue;
      if (conversationId && v.conversationId !== conversationId) continue;
      if (v.commandId === trimmed || v.execId === trimmed) {
        return { key: k, entry: v };
      }
    }
    return null;
  }
  const key = commandKey(userId, conversationId);
  const entry = runningCommands.get(key);
  return entry ? { key, entry } : null;
}

function reapDeadEntry(entry: RunningCommand): void {
  unregisterCommand(entry.userId, entry.conversationId, entry.execId);
  const p = entry.process as { exitCode?: number | null; killed?: boolean };
  const exitCode = p.exitCode ?? null;
  const status: BackgroundCommandStatusItem["status"] =
    stoppedCommandExecs.has(entry.execId ?? "") || p.killed
      ? "stopped"
      : exitCode === 0
        ? "completed"
        : "failed";
  const completedAt = Date.now();
  const existing = recentCompletedCommands.get(entry.userId)?.find((x) => x.commandId === entry.commandId);
  if (!existing) {
    recordRecentCommand(entry.userId, {
      commandId: entry.commandId,
      execId: entry.execId ?? entry.commandId,
      conversationId: entry.conversationId,
      command: entry.command,
      startedAt: entry.startTime,
      elapsedMs: Math.max(0, completedAt - entry.startTime),
      status,
      exitCode,
      completedAt,
      stdoutTail: tailOutput(entry.stdout),
      stderrTail: tailOutput(entry.stderr),
    });
  }
}

/**
 * Checks whether a registered background command process is still alive.
 * Automatically reaps exited/killed entries into `recentCompletedCommands`.
 */
export function isBackgroundCommandAlive(
  userId: string,
  conversationId: string,
  commandIdOrExecId?: string,
): boolean {
  const found = findRunningEntry(userId, conversationId, commandIdOrExecId);
  if (!found) return false;
  if (isProcessHandleAlive(found.entry.process)) {
    return true;
  }
  reapDeadEntry(found.entry);
  return false;
}

function commandKey(userId: string, conversationId: string): string {
  const convKey = `${userId}:${conversationId}`;
  const activeId = activeConversationCommands.get(convKey);
  if (activeId && runningCommands.has(`${convKey}:${activeId}`)) {
    return `${convKey}:${activeId}`;
  }
  // Fall back to newest live command if active alias finished while older processes live.
  let newestKey: string | null = null;
  let newestStart = 0;
  for (const [key, entry] of runningCommands) {
    if (!key.startsWith(convKey + ":")) continue;
    if (entry.startTime > newestStart) {
      newestStart = entry.startTime;
      newestKey = key;
    }
  }
  return newestKey ?? convKey;
}

/** Register a running command so it can be checked or killed later. */
function registerCommand(
  userId: string,
  conversationId: string,
  proc: ReturnType<typeof spawn>,
  command: string,
  execId?: string,
): void {
  const convKey = `${userId}:${conversationId}`;
  const key = execId ? `${convKey}:${execId}` : convKey;
  if (execId) {
    activeConversationCommands.set(convKey, execId);
  }
  const entry: RunningCommand = {
    process: proc,
    userId,
    conversationId,
    commandId: key,
    startTime: Date.now(),
    command,
    stdout: "",
    stderr: "",
    execId,
  };
  runningCommands.set(key, entry);
  runningCommands.set(convKey, entry);
}

/** Unregister a completed command, clearing aliases only if still pointing to this exec. */
function unregisterCommand(userId: string, conversationId: string, execId?: string): void {
  const convKey = `${userId}:${conversationId}`;
  if (execId) {
    runningCommands.delete(`${userId}:${conversationId}:${execId}`);
    if (activeConversationCommands.get(convKey) === execId) {
      activeConversationCommands.delete(convKey);
    }
    if (runningCommands.get(convKey)?.execId === execId) {
      runningCommands.delete(convKey);
    }
  } else {
    runningCommands.delete(convKey);
  }
}

/** Get the running command state (or null if none, finished, or exited). */
export function getRunningCommand(
  userId: string,
  conversationId: string,
): { command: string; elapsed: number; stdout: string; stderr: string } | null {
  const key = commandKey(userId, conversationId);
  const entry = runningCommands.get(key);
  if (!entry) return null;
  if (!isBackgroundCommandAlive(userId, conversationId, entry.execId)) {
    return null;
  }
  return {
    command: entry.command,
    elapsed: Date.now() - entry.startTime,
    stdout: truncateOut(entry.stdout),
    stderr: truncateOut(entry.stderr),
  };
}

export interface CompletedCommand {
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  completedAt: number;
  execId?: string;
}

export type BackgroundCommandListener = (
  userId: string,
  conversationId: string,
  completed: CompletedCommand,
) => void;

export function onBackgroundCommandCompleted(listener: BackgroundCommandListener): () => void {
  backgroundCommandListeners.add(listener);
  return () => {
    backgroundCommandListeners.delete(listener);
  };
}

function resolveCommandWaiters(
  userId: string,
  conversationId: string,
  completed: CompletedCommand,
  execId?: string,
): void {
  // Resolve waiters registered specifically for this command's own execution key.
  const ownKey = `${userId}:${conversationId}:${execId}`;
  const ownWaiters = commandWaiters.get(ownKey);
  if (ownWaiters) {
    commandWaiters.delete(ownKey);
    for (const resolve of ownWaiters) resolve(completed);
  }
  // Resolve legacy waiters keyed by bare conversation key if this command owns the alias.
  const convKey = `${userId}:${conversationId}`;
  if (activeConversationCommands.get(convKey) === execId) {
    const legacy = commandWaiters.get(convKey);
    if (legacy) {
      commandWaiters.delete(convKey);
      for (const resolve of legacy) resolve(completed);
    }
  }
}

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const LOCAL_DEV_URL_RE =
  /\b(https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{1,5})(?:\/[^\s"'`<>)}\]]*)?)/gi;

/**
 * Extracts local server URLs printed by dev servers/watchers (stripping ANSI
 * escape codes, normalizing wildcard bind hosts `0.0.0.0`/`[::]` to `localhost`,
 * and excluding HermOS IDE's own listening port).
 */
export function extractDetectedDevUrls(text: string, excludePort?: number): string[] {
  if (!text) return [];
  const clean = text.replace(ANSI_CSI_RE, "");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of clean.matchAll(LOCAL_DEV_URL_RE)) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (excludePort !== undefined && port === excludePort) continue;
    const raw = match[1]
      .replace(/[.,;:!?)]+$/, "")
      .replace(/^(https?:\/\/)(?:0\.0\.0\.0|\[::\])/i, "$1localhost");
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

/**
 * Waits for a running background command to finish up to `timeoutMs` (or resolves
 * null on timeout, abort, or when `opts.readyPattern` matches live output).
 */
export function waitForCommandCompletion(
  userId: string,
  conversationId: string,
  timeoutMs: number,
  signal?: AbortSignal,
  execId?: string,
  opts?: { readyPattern?: RegExp },
): Promise<CompletedCommand | null> {
  // Target specific execId when provided, or fall back to current conversation alias owner.
  const key = execId ? `${userId}:${conversationId}:${execId}` : commandKey(userId, conversationId);
  const existing = completedCommands.get(key);
  if (existing) return Promise.resolve(existing);
  const regEntry = runningCommands.get(key);
  if (!regEntry) return Promise.resolve(null);

  const readyPattern = opts?.readyPattern;
  const matchesReady = () => {
    if (!readyPattern) return false;
    const combined = `${regEntry.stdout}\n${regEntry.stderr}`.replace(ANSI_CSI_RE, "");
    readyPattern.lastIndex = 0;
    return readyPattern.test(combined);
  };
  if (matchesReady()) return Promise.resolve(null);

  return new Promise((resolve) => {
    const waiters = commandWaiters.get(key) ?? [];
    waiters.push(resolve);
    commandWaiters.set(key, waiters);

    let timer: ReturnType<typeof setTimeout> | null = null;
    let done = false;
    let onOutput: (() => void) | null = null;
    const settle = (value: CompletedCommand | null) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (onOutput && regEntry.outputListeners) {
        regEntry.outputListeners.delete(onOutput);
      }
      const list = commandWaiters.get(key) ?? [];
      const idx = list.indexOf(resolve);
      if (idx !== -1) {
        list.splice(idx, 1);
        if (list.length === 0) commandWaiters.delete(key);
      }
      resolve(value);
    };
    const onAbort = () => settle(null);

    if (readyPattern) {
      onOutput = () => {
        if (matchesReady()) settle(null);
      };
      if (!regEntry.outputListeners) regEntry.outputListeners = new Set();
      regEntry.outputListeners.add(onOutput);
    }

    timer = setTimeout(() => settle(null), timeoutMs);
    timer.unref?.();
    if (signal) {
      if (signal.aborted) {
        settle(null);
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/** Build a minimal sanitized environment for spawned child processes with temp/truncation dirs. */
export function buildEnv(isWin: boolean, cwd: string, tempDir?: string, truncationDir?: string): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = isWin
    ? {
        PATH: process.env.PATH ?? "C:\\Windows\\System32;C:\\Windows",
        SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
        PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WSF;.MSC",
        // USERPROFILE/APPDATA: keep real host values for tool compatibility
        // (many Windows tools require them). The SSRF fix handles the actual
        // PII concern at the network boundary; here we preserve functionality.
        USERPROFILE: process.env.USERPROFILE ?? "",
        HOMEDRIVE: process.env.HOMEDRIVE ?? "C:",
        HOMEPATH: process.env.HOMEPATH ?? "\\",
        USERNAME: process.env.USERNAME ?? "hermos",
        TEMP: process.env.TEMP ?? "C:\\Windows\\Temp",
        TMP: process.env.TMP ?? "C:\\Windows\\Temp",
        APPDATA: process.env.APPDATA ?? "",
        LOCALAPPDATA: process.env.LOCALAPPDATA ?? "",
        ProgramFiles: process.env.ProgramFiles ?? "C:\\Program Files",
        "ProgramFiles(x86)": process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
        COMSPEC: process.env.COMSPEC ?? "C:\\Windows\\System32\\cmd.exe",
        SystemDrive: process.env.SystemDrive ?? "C:",
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        PYTHONIOENCODING: "utf-8",
        PYTHONUNBUFFERED: "1",
        NODE_ENV: process.env.NODE_ENV === "production" ? "development" : (process.env.NODE_ENV ?? "development"),
        HERMOS_TEMP_DIR: tempDir ?? "",
        HERMOS_TRUNCATION_DIR: truncationDir ?? "",
      }
    : {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: process.env.HOME ?? cwd,
        USER: process.env.USER ?? "hermos",
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        PYTHONIOENCODING: "utf-8",
        PYTHONUNBUFFERED: "1",
        TERM: "xterm-256color",
        NODE_ENV: process.env.NODE_ENV === "production" ? "development" : (process.env.NODE_ENV ?? "development"),
        HERMOS_TEMP_DIR: tempDir ?? "",
        HERMOS_TRUNCATION_DIR: truncationDir ?? "",
      };
  return base;
}

export interface CommandSafetyResult {
  ok: boolean;
  reason?: string;
  command?: string;
  cwd?: string;
  isOutsideWorkspace?: boolean;
  /**
   * Why the command was refused. "escape"/"bare" mean the command targets a
   * directory outside the workspace root — the user's `command.outside_workspace`
   * rule governs those. "nested-shell" means the inner command cannot be
   * validated at all: it always needs an explicit per-call confirmation, a
   * config rule must never unlock it.
   */
  refusalKind?: "escape" | "expansion" | "flag" | "bare" | "nested-shell";
}

/** Check if a cd target contains unverifiable shell expansions or wildcards. */
function hasShellExpansion(target: string, isWin: boolean): boolean {
  if (isWin) return /[%$*?`]/.test(target) || /^~([\\/]|$)/.test(target);
  return /[~$`]/.test(target); // ~ / $VAR / `command substitution`
}

/** Split a command on shell separators (&, |, ;) without breaking inside quotes. */
function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inDouble = false;
  let inSingle = false;
  for (const ch of command) {
    if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "'" && !inDouble) inSingle = !inSingle;
    if ((ch === ";" || ch === "|" || ch === "&") && !inDouble && !inSingle) {
      const seg = current.trim();
      if (seg) segments.push(seg);
      current = "";
      continue;
    }
    current += ch;
  }
  const last = current.trim();
  if (last) segments.push(last);
  return segments;
}

/** True when the path exists and is a directory. Stat failures (EACCES,
 *  race-deleted dirs) count as nonexistent so the sandbox never crashes. */
function isExistingDir(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Shell binary names that can launch nested subshells with inline command flags. */
const NESTED_SHELL_SPAWNERS = new Set([
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "bash",
  "bash.exe",
  "sh",
  "sh.exe",
  "zsh",
  "zsh.exe",
  "fish",
  "fish.exe",
  "ksh",
  "ksh.exe",
  "dash",
  "dash.exe",
  "ash",
  "ash.exe",
  "tcsh",
  "tcsh.exe",
  "csh",
  "csh.exe",
  "busybox",
  "busybox.exe",
  "wsl",
  "wsl.exe",
  "start",
]);

/** PowerShell spawners whose inline verbs cannot be safely validated in subshells. */
const PS_SPAWNERS = new Set(["powershell", "powershell.exe", "pwsh", "pwsh.exe"]);

/** WSL spawners whose nested execution semantics cannot be safely verified. */
const WSL_SPAWNERS = new Set(["wsl", "wsl.exe"]);

/** Inline command execution flags in nested shells, including attached flag values. */
interface NestedShellFlag {
  /** cmd.exe family: the whole remainder after the flag is the command. */
  cmd: boolean;
  /** Inline value attached to the same token ("" when none). */
  value: string;
}

function nestedShellInline(token: string): NestedShellFlag | null {
  const low = token.toLowerCase();
  if (/^\/[ck]$/i.test(low)) return { cmd: true, value: "" };
  if (/^\/[ck].+$/i.test(low)) return { cmd: true, value: low.slice(2) };
  if (/^-(?:command|encodedcommand)$/i.test(low)) return { cmd: true, value: "" };
  // Attached form: PowerShell accepts `-Command"..."` with value attached to parameter name.
  const psFlagMatch = low.match(/^-(command|encodedcommand)(.+)$/i);
  if (psFlagMatch) {
    const name = psFlagMatch[1];
    return { cmd: true, value: low.slice(1 + name.length) };
  }
  if (/^\/command$/i.test(low)) return { cmd: true, value: "" };
  if (/^--(?:exec|command)(?:=.*)?$/i.test(low)) return { cmd: true, value: "" };
  if (/^-[a-z]*c$/.test(low)) return { cmd: false, value: "" };
  const ci = low.indexOf("c");
  if (ci > 0 && /^-[a-z]+$/.test(low.slice(0, ci + 1))) {
    return { cmd: false, value: low.slice(ci + 1) };
  }
  return null;
}

interface RawToken {
  /** Quote-stripped content. */
  text: string;
  /** Raw offset of the token start (may point at a leading quote). */
  start: number;
  /** Raw offset just past the token (including trailing quote chars). */
  end: number;
}

/** Quote-aware tokenizer returning quote-stripped tokens alongside raw character offsets. */
function splitRawTokens(segment: string): RawToken[] {
  const tokens: RawToken[] = [];
  let current = "";
  let start = -1;
  let inSingle = false;
  let inDouble = false;
  let i = 0;
  for (; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === "'" && !inDouble) {
      if (start < 0) start = i;
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      if (start < 0) start = i;
      inDouble = !inDouble;
      continue;
    }
    if (/\s/.test(ch) && !inSingle && !inDouble) {
      if (current) {
        tokens.push({ text: current, start, end: i });
        current = "";
        start = -1;
      }
      continue;
    }
    if (start < 0) start = i;
    current += ch;
  }
  if (current) tokens.push({ text: current, start, end: i });
  return tokens;
}

/** Strip unquoted word-boundary `#` comments from shell command segments. */
function stripShellComment(segment: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(segment[i - 1]))) {
      return segment.slice(0, i);
    }
  }
  return segment;
}

/** Check if argument contains backslash-escaped quotes that alter path parsing. */
function hasEscapedQuotes(s: string): boolean {
  return /\\(["'`])/.test(s);
}

/** Resolve a path's real location; falls back to the lexical path when stat fails. */
function realPathOrFallback(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Extract the command a `run_command` call will actually execute.
 *
 * The tool schema accepts four aliases for the command string; every caller
 * that reasons about the command (permission classification, prompt labels)
 * must read all of them — a classifier that only looks at `command` would miss
 * a `cmd`/`Command` payload and mis-classify a workspace escape.
 */
export function extractRunCommand(args: unknown): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const record = args as Record<string, unknown>;
  for (const key of ["command", "CommandLine", "cmd", "Command"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

/**
 * Command safety validator checking leading cd directory changes, subshell executions,
 * and path confinement before running commands in the active workspace.
 */
export function resolveCommandSafety(
  rawCommand: string,
  baseCwd: string,
  extraRoots: string[] = [],
): CommandSafetyResult {
  const command = (rawCommand || "").trim();
  if (!command) return { ok: true, command: "", cwd: baseCwd };
  // PS treats newline (CR, LF, or CRLF) as a statement separator — scan
  // each line independently so `cd C:\Windows\nnpm start` can't smuggle
  // its target into a nonexistent multi-line string.
  const lines = command.split(/\r\n|\r|\n/);
  if (lines.length > 1) {
    let cur = baseCwd;
    const parts: string[] = [];
    for (const ln of lines) {
      if (!ln.trim()) {
        parts.push(ln);
        continue;
      }
      const r = resolveCommandSafety(ln.trim(), cur, extraRoots);
      if (!r.ok) return r;
      cur = r.cwd ?? cur;
      parts.push(r.command ?? "");
    }
    return { ok: true, command: parts.join("\n"), cwd: cur };
  }
  const isWin = process.platform === "win32";
  let cwd = baseCwd;

  const refuse = (
    target: string,
    segment: string,
    kind: "escape" | "expansion" | "flag" | "bare",
  ): CommandSafetyResult => ({
    ok: false,
    reason:
      kind === "escape"
        ? `cd target escapes the workspace root or the agent temp dir: "${target}" (segment: "${segment}")`
        : kind === "flag"
          ? `cd target starts with a PowerShell parameter flag and cannot be verified: "${target}" (segment: "${segment}")`
          : kind === "expansion"
            ? `cd target contains unverifiable shell expansion characters: "${target}" (segment: "${segment}")`
            : `bare cd without a target would leave the workspace root (segment: "${segment}")`,
    refusalKind: kind,
    isOutsideWorkspace: true,
  });

  const refuseNestedShell = (segment: string): CommandSafetyResult => ({
    ok: false,
    reason: `nested shell with an execution flag (-c, -lc, -ic, -xc, -Command, -EncodedCommand, /c, /k) can escape the workspace root (segment: "${segment}")`,
    isOutsideWorkspace: true,
    refusalKind: "nested-shell",
  });

  let remaining = command;

  // cmd.exe alias: `chdir` IS `cd`. Normalize a LEADING chdir clause so the
  // leading-cd rules (1-3) apply to it too; mid-chain chdir is handled by
  // the segment scan below.
  if (isWin) remaining = remaining.replace(/^chdir(?=\s|["'])/i, "cd");

  // Resolve cd target against base: reject expansions and escapes beyond trusted roots.
  const resolveCdTarget = (
    target: string,
    segment: string,
    from: string,
  ): string | null | CommandSafetyResult => {
    if (hasShellExpansion(target, isWin)) {
      return refuse(target, segment, "expansion");
    }
    const resolved = path.resolve(from, target);
    if (!isExistingDir(resolved)) return null;
    const realResolved = realPathOrFallback(resolved);
    const trustedRoots = [realPathOrFallback(baseCwd), ...extraRoots.map((r) => realPathOrFallback(r))];
    if (!trustedRoots.some((r) => isSubpathOrEqual(realResolved, r))) {
      return refuse(target, segment, "escape");
    }
    return resolved;
  };

  // Leading cd clause (`cd <dir> ;|&& <rest>`, including Windows `cd /d` and attached quotes).
  const cdHead = isWin
    ? `cd(?=\\s|["'])(?:\\s+(?:\\/d\\s*"?\\s*)?)?`
    : `cd(?=\\s|["'])\\s*`;
  const cdTarget = `(?:"([^"]+)"|'([^']+)'|([^\\s;&]+))`;
  const leadingRe = new RegExp(`^${cdHead}${cdTarget}\\s*(?:;|&&)\\s*(.+)$`, "i");
  const leadingMatch = remaining.match(leadingRe);
  if (leadingMatch) {
    const targetRaw = leadingMatch[1] || leadingMatch[2] || leadingMatch[3] || "";
    if (hasEscapedQuotes(targetRaw)) {
      return refuse(targetRaw, remaining, "expansion");
    }
    // Reject unquoted leading dash on Windows (PowerShell parameter flag).
    if (isWin && targetRaw.startsWith("-") && !leadingMatch[1] && !leadingMatch[2]) {
      return refuse(targetRaw, remaining, "flag");
    }
    const target = targetRaw.replace(/["']/g, "");
    const rest = leadingMatch[4];
    if (target) {
      const resolved = resolveCdTarget(target, remaining, cwd);
      if (resolved && typeof resolved !== "string") return resolved;
      if (typeof resolved === "string") {
        cwd = resolved;
        remaining = rest.trim();
      }
      // Nonexistent target: keep the command as-is; the shell fails it
      // harmlessly (e.g. `cd missing && npm run dev` aborts at the cd).
    }
  }

  // Standalone `cd <dir>` (no continuation): resolve when it exists inside
  // the base (no-op token), refuse when it escapes.
  const standaloneRe = new RegExp(`^${cdHead}${cdTarget}\\s*$`, "i");
  const standaloneMatch = remaining.match(standaloneRe);
  if (standaloneMatch) {
    const targetRaw = standaloneMatch[1] || standaloneMatch[2] || standaloneMatch[3] || "";
    if (hasEscapedQuotes(targetRaw)) {
      return refuse(targetRaw, remaining, "expansion");
    }
    if (isWin && targetRaw.startsWith("-") && !standaloneMatch[1] && !standaloneMatch[2]) {
      return refuse(targetRaw, remaining, "flag");
    }
    const target = targetRaw.replace(/["']/g, "");
    if (target) {
      const resolved = resolveCdTarget(target, remaining, cwd);
      if (resolved && typeof resolved !== "string") return resolved;
      if (typeof resolved === "string") {
        cwd = resolved;
        remaining = isWin ? "cd" : ":";
      }
    }
  }

  // Rule 4/6 — mid-chain scan: validate every cd-family segment (`cd`,
  // Windows `pushd`/`chdir`, PowerShell `sl`/`set-location`/
  // `push-location`), and check nested shell spawners with an exec flag.
  let chainCwd = cwd;
  for (const rawSeg of splitCommandSegments(remaining)) {
    // Strip comments so hidden commands or bypasses aren't masked.
    const segment = stripShellComment(rawSeg);
    if (!segment) continue;
    const rawTokens = splitRawTokens(segment);
    // Strip POSIX env assignments and command prefixes to identify first-token verbs.
    let ti = 0;
    if (!isWin) {
      while (ti < rawTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[ti].text)) ti++;
      if (ti < rawTokens.length && /^(?:command|builtin|exec|time)$/i.test(rawTokens[ti].text)) ti++;
    }
    if (ti >= rawTokens.length) continue;
    const token = rawTokens[ti].text.toLowerCase();
    const gluedCd = isWin ? /^cd[.\\~]/.test(token) : false;
    // Check cd family verbs across POSIX, cmd, and PowerShell aliases.
    if (token !== "cd" && !gluedCd && !(isWin && (token === "pushd" || token === "chdir" || token === "sl" || token === "set-location" || token === "push-location"))) {
      // Check nested shell spawners followed by execution flags.
      const flagIdx = rawTokens.findIndex((t) => nestedShellInline(t.text) !== null);
      if (flagIdx >= 0) {
        const spawnerIdx = rawTokens.findIndex((t) => NESTED_SHELL_SPAWNERS.has(t.text.toLowerCase()));
        if (spawnerIdx >= 0 && spawnerIdx < flagIdx) {
          const spawner = rawTokens[spawnerIdx].text.toLowerCase();
          // Extract and validate inner command for inline shell execution flags.
          const flag = nestedShellInline(rawTokens[flagIdx].text)!;
          if (WSL_SPAWNERS.has(spawner)) {
            return refuseNestedShell(segment);
          }
          if (PS_SPAWNERS.has(spawner)) {
            const restRaw = segment.slice(rawTokens[flagIdx].end).trim();
            const innerRaw = (flag.value + (flag.value && restRaw ? " " : "") + restRaw).trim();
            const inner = innerRaw.replace(/["']/g, "").trim();
            if (
              !inner ||
              hasEscapedQuotes(innerRaw) ||
              /\b(?:set-location|sl|push-location|pop-location|cd|chdir|pushd|iex|invoke-expression)\b/i.test(inner) ||
              !resolveCommandSafety(inner, chainCwd, extraRoots).ok
            ) {
              return refuseNestedShell(segment);
            }
          } else {
            // Recursively validate inner commands executed via POSIX/cmd inline execution flags.
            if (flag.value.includes("\\")) return refuseNestedShell(segment);
            const restRaw = segment.slice(rawTokens[flagIdx].end).trim();
            // Backslash-escaped quotes would survive the quote strip as
            // stray backslashes and change the path — refuse (conservative).
            const innerRaw = (flag.value + (flag.value && restRaw ? " " : "") + restRaw).trim();
            if (hasEscapedQuotes(innerRaw)) return refuseNestedShell(segment);
            const inner = innerRaw.replace(/["']/g, "").trim();
            if (!inner) return refuseNestedShell(segment);
            // The inner shell shares this invocation's trusted roots (the
            // agent temp dir stays reachable from `bash -c "cd <temp>; ..."`).
            if (!resolveCommandSafety(inner, chainCwd, extraRoots).ok) {
              return refuseNestedShell(segment);
            }
          }
        }
      }
      // WSL-only exec flag: `wsl -e` (single dash) is not in the generic
      // flag list (that would false-positive on `bash -e`).
      const wslIdx = rawTokens.findIndex((t) => WSL_SPAWNERS.has(t.text.toLowerCase()));
      if (wslIdx >= 0 && rawTokens.some((t, i) => i > wslIdx && /^-[e]$/i.test(t.text))) {
        return refuseNestedShell(segment);
      }
      // `start [/title] /D <dir> <app>` changes the child cwd without an
      // exec flag — verify its target like a cd target (the title precedes
      // `/D` in cmd.exe's canonical form, so scan any `start` before it).
      if (isWin) {
        const dIdx = rawTokens.findIndex((t) => /^\/d/i.test(t.text));
        if (dIdx >= 0 && rawTokens.slice(0, dIdx).some((t) => /^start$/i.test(t.text.toLowerCase()))) {
          const dGlued = rawTokens[dIdx].text.replace(/^\/d/i, "").replace(/["']/g, "").trim();
          const dNext = rawTokens[dIdx + 1]?.text.replace(/["']/g, "").trim() ?? "";
          const dTarget = dGlued || (dNext && !dNext.startsWith("/") ? dNext : "");
          if (dTarget) {
            const dResolved = resolveCdTarget(dTarget, segment, chainCwd);
            if (dResolved && typeof dResolved !== "string") return dResolved;
          }
        }
      }
      // PowerShell block wrappers (`(cd ..)`, `& { cd .. }`, `$(cd ..)`,
      // `{cd ..}`, `if (...) { cd .. }`) hide a cd where the scan can't
      // track its target — refuse them; `echo cd ..` stays an argument.
      // `{cd ...}` is refused too: it is byte-identical to the invoked
      // `& {cd ...}` after the `&` is consumed by splitting. `iex`/
      // `invoke-expression` (a full PS evaluator) and assignment positions
      // (`$x = cd ...`) are refused as well.
      if (isWin) {
        const plainFamily = (t: string): boolean => {
          const l = t.toLowerCase();
          return l === "cd" || l === "chdir" || l === "sl" || l === "set-location" || l === "pushd" || l === "push-location" || /^cd[.\\~]/.test(l);
        };
        const wrapPrev = /^(?:\{|\}|&|\.|=|if|else|while|foreach|for|do|try|catch|switch|trap|finally|filter|workflow)$/;
        for (let i = 0; i < rawTokens.length; i++) {
          const tok = rawTokens[i].text;
          const stripped = tok.replace(/^[.&${}@()]+/, "").toLowerCase();
          const prev = rawTokens[i - 1]?.text.toLowerCase() ?? "";
          if ((stripped === "iex" || stripped === "invoke-expression") && (i === 0 || wrapPrev.test(prev))) {
            return refuseNestedShell(segment);
          }
          if (/\{iex\b|\{invoke-expression\b/i.test(tok)) {
            return refuseNestedShell(segment);
          }
          if (/\{(?:cd|chdir|sl|set-location|pushd|push-location)/i.test(tok)) {
            return refuse(segment, segment, "escape");
          }
          if (!plainFamily(stripped)) continue;
          if (i === 0 && plainFamily(tok)) continue;
          const open = /^[@$(.&{}]/.test(tok) || /^\(+$/.test(prev);
          if (open || wrapPrev.test(prev)) {
            return refuse(segment, segment, "escape");
          }
        }
      }
      continue;
    }
    // Rest of the segment after the (prefix-stripped) token, raw-sliced so
    // quoted tokens (`"cd" C:\Windows`) keep their position, then stripped.
    let restRaw = segment.slice(rawTokens[ti].end).trim();
    // Win32 glued cd forms (`cd..`, `cd\`, `cd.\x`, `cd..\..\out`): PS
    // accepts the token remainder as the target.
    if (gluedCd) restRaw = token.slice(2);
    if (hasEscapedQuotes(restRaw)) {
      return refuse(restRaw, segment, "expansion");
    }
    if (isWin && /^-/.test(restRaw) && !/^["']/.test(restRaw)) {
      // Unquoted leading dash = PowerShell parameter (`sl -Path C:\Windows`,
      // `cd -LiteralPath ...`, abbreviations, unknown flags) — unverifiable.
      return refuse(restRaw, segment, "flag");
    }
    const rest = restRaw.replace(/["']/g, "").trim();
    let targetRaw = rest;
    if (isWin && (token === "cd" || token === "chdir")) {
      // The `/d` flag accepts zero whitespace + an attached quote
      // (`cd /d"C:\Windows"`).
      const flagMatch = rest.match(/^\/d\s*(.+)$/i);
      if (flagMatch) targetRaw = flagMatch[1];
    }
    // Strip quotes and trim target before path resolution.
    const target = targetRaw.replace(/["']/g, "").trim();
    if (!target) {
      // Bare cd (or quotes-only): Windows prints the cwd; POSIX goes to
      // $HOME (= escape).
      if (!isWin) return refuse("", segment, "bare");
      continue;
    }
    const resolved = resolveCdTarget(target, segment, chainCwd);
    if (resolved && typeof resolved !== "string") return resolved;
    if (typeof resolved === "string") {
      // Track the cwd through the chain so later relative cd targets are
      // resolved the way the shell would (against the dir we just cd'd to).
      chainCwd = resolved;
    } else if (resolved === null && isWin) {
      // Peel trailing PowerShell switches/redirects to detect escaping directory targets.
      const peelRest = rest.replace(/>\S*$/, "").trim();
      const words = peelRest.split(/\s+/);
      let cut = peelRest.length;
      for (let n = words.length - 1; n > 0; n--) {
        const dropped = words[n];
        const idx = peelRest.lastIndexOf(dropped, cut - 1);
        // `cut` points at the dropped word's START, so the next word may
        // end before it (whitespace gap) — only an overlap breaks the chain.
        if (idx < 0 || idx + dropped.length > cut) break;
        // Switch-VALUE words (`-PassThru`) aren't glue, but dropping them
        // re-adjacents the flag to their left so it gets peeled too.
        if (/(?:^-[a-z]|^\d{1,2}$)/i.test(dropped)) {
          const candidate = peelRest.slice(0, idx).trim();
          if (candidate) {
            const peeled = resolveCdTarget(candidate, segment, chainCwd);
            if (peeled && typeof peeled !== "string") return peeled;
          }
        }
        cut = idx;
      }
    }
  }

  return { ok: true, command: remaining, cwd };
}

/** Check deployment kill switch for terminal commands; returns reason if disabled, null if allowed. */
export function commandsDisabledMessage(): string | null {
  // Enabled by default on the local app; opt-out via HERMOS_ENABLE_COMMANDS=false.
  const v = process.env.HERMOS_ENABLE_COMMANDS;
  if (v === "true") return null;
  if (v === "false") {
    return "Terminal commands are disabled on this deployment (set HERMOS_ENABLE_COMMANDS=true to enable)";
  }
  return null;
}

/** Verify command cwd exists and stays inside trusted workspace/temp roots, preventing symlink escapes. */
function assertCwdInsideWorkspace(wsRoot: string, cwd: string, extraRoots: string[] = []): string | null {
  const roots = [wsRoot, ...extraRoots];
  if (!isExistingDir(cwd) || !roots.some((r) => isSubpathOrEqual(cwd, r))) {
    return `Command cwd is outside the workspace root or missing: ${cwd}`;
  }
  const realCwd = realPathOrFallback(cwd);
  const realRoots = roots.map((r) => realPathOrFallback(r));
  if (!realRoots.some((r) => isSubpathOrEqual(realCwd, r))) {
    return `Command cwd escapes the workspace root via a symlink: ${cwd}`;
  }
  return null;
}

/** Windows `-Command` wrapper: PREFIX pins UTF-8 (PS 5.1 otherwise
 * redirects UTF-16) and resets `$global:LASTEXITCODE`; SUFFIX propagates
 * the last native exit code and maps pure-cmdlet failures to 1 via `$?`. */
const PS_RUN_PREFIX =
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; $PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'; $global:LASTEXITCODE = 0; ";

const PS_RUN_SUFFIX =
  "\nif (-not $?) { if ($global:LASTEXITCODE -eq 0) { exit 1 } }; exit $global:LASTEXITCODE";

/** Wrap a command for `powershell.exe -Command`: strip bare `;` (an empty
 * `;;` is a PS 5.1 parse error) and start the suffix on its own line so a
 * trailing `#` comment can't swallow it. */
function psWrappedCommand(command: string): string {
  const stripped = command.replace(/;+\s*$/, "").replace(/^[\s;]+/, "");
  if (!stripped) return PS_RUN_PREFIX + PS_RUN_SUFFIX.replace(/^[\s;]+/, "");
  return PS_RUN_PREFIX + stripped + "\n" + PS_RUN_SUFFIX;
}

/** True when the command is a single trailing background `&` (POSIX) — invalid
 * as a standalone PowerShell token. Quote-aware so `"&"`/`2>&1` pass through. */
function stripTrailingBackgroundAmp(segment: string): string {
  let inSingle = false;
  let inDouble = false;
  let trailingAmp = -1;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "&") trailingAmp = i;
      else if (!/\s/.test(ch)) trailingAmp = -1;
    }
  }
  if (trailingAmp < 0) return segment;
  const prev = trailingAmp > 0 ? segment[trailingAmp - 1] : "";
  if (prev === "&" || prev === ">" || prev === "<") return segment;
  return (segment.slice(0, trailingAmp) + segment.slice(trailingAmp + 1)).trimEnd();
}

/**
 * Rewrite POSIX `&&`/`||` chaining and a trailing background `&` into Windows
 * PowerShell 5.1 syntax. PS 5.1 rejects those operators as parse errors, while
 * cmd/bash-style agent commands use them routinely. Quote-aware; operators
 * inside strings or nested groups are left untouched.
 */
export function translateChainForPowerShell51(command: string): string {
  const segments: string[] = [];
  const ops: Array<"&&" | "||"> = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "(" || ch === "{") {
        depth++;
      } else if ((ch === ")" || ch === "}") && depth > 0) {
        depth--;
      } else if (
        depth === 0 &&
        ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|"))
      ) {
        segments.push(current);
        ops.push(ch === "&" ? "&&" : "||");
        current = "";
        i++;
        continue;
      }
    }
    current += ch;
  }
  const last = stripTrailingBackgroundAmp(current);
  segments.push(last);
  if (ops.length === 0) return segments[0];

  const state = "$__hermosChainOk";
  const out: string[] = [];
  const first = segments[0].trim();
  if (first) {
    out.push(first);
    out.push(`${state} = $?`);
  } else {
    out.push(`${state} = $true`);
  }
  for (let i = 0; i < ops.length; i++) {
    const seg = segments[i + 1].trim();
    if (!seg) continue;
    const cond = ops[i] === "&&" ? state : `-not ${state}`;
    out.push(`if (${cond}) {\n${seg}\n${state} = $?\n}`);
  }
  out.push(`if (-not ${state}) { if ($global:LASTEXITCODE -eq 0) { exit 1 } }`);
  return out.join("\n");
}

function killWinProcessTree(child: ReturnType<typeof spawn>): void {
  if (!child || child.killed || child.exitCode !== null) return;
  const fallback = () => {
    try {
      if (!child.killed && child.exitCode === null) {
        child.kill("SIGKILL");
      }
    } catch {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
  };
  if (child.pid) {
    try {
      const killer = spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", fallback);
      killer.on("close", (code) => {
        if (code !== 0) fallback();
      });
      killer.unref?.();
      return;
    } catch {
      /* fall through to direct kill */
    }
  }
  fallback();
}

function spawnWorkspaceShell(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  requestedShell?: string,
): ReturnType<typeof spawn> {
  const isWin = process.platform === "win32";
  const shellPref = (requestedShell ?? "").toLowerCase();

  if (isWin) {
    if (shellPref === "cmd") {
      return spawn("cmd.exe", ["/d", "/s", "/c", command], {
        cwd,
        env,
        windowsHide: true,
      });
    }
    if (shellPref === "bash") {
      const bashExe =
        findExeOnPath(["bash.exe"]) ??
        [
          "C:\\Program Files\\Git\\bin\\bash.exe",
          "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
        ].find((p) => existsSync(p)) ??
        "bash";
      return spawn(bashExe, ["-lc", command], {
        cwd,
        env,
        windowsHide: true,
      });
    }
    if (shellPref === "pwsh") {
      const pwshExe = findExeOnPath(["pwsh.exe"]);
      const inner = pwshExe ? command : translateChainForPowerShell51(command);
      return spawn(
        pwshExe ?? "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psWrappedCommand(inner)],
        { cwd, env, windowsHide: true },
      );
    }
    return spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        psWrappedCommand(translateChainForPowerShell51(command)),
      ],
      { cwd, env, windowsHide: true },
    );
  }

  if (shellPref === "pwsh") {
    return spawn("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], {
      cwd,
      env,
      windowsHide: true,
    });
  }
  const posixShell =
    shellPref === "zsh" && existsSync("/bin/zsh")
      ? "/bin/zsh"
      : shellPref === "bash" && existsSync("/bin/bash")
        ? "/bin/bash"
        : "/bin/sh";
  return spawn(command, [], {
    cwd,
    env,
    shell: posixShell,
    windowsHide: true,
  });
}

/** Start a background command non-blocking; poll or wait for output via `waitForCommandCompletion`. */
export function startBackgroundCommand(
  userId: string,
  conversationId: string,
  wsName: string,
  rawCommand: string,
  opts?: {
    onProgress?: (text: string) => void;
    rootDir?: string;
    userAllowedOutsideWorkspace?: boolean;
    shell?: string;
  },
): { ok: boolean; commandId: string; error?: string } {
  const disabled = commandsDisabledMessage();
  if (disabled) {
    return { ok: false, commandId: "", error: disabled };
  }
  // Container/microVM sandbox mode has no persistent process handle on the
  // host — background execution is unsupported there (use the foreground
  // terminal / runCommandWs path instead).
  if (getSandboxRunner().mode !== "local") {
    return {
      ok: false,
      commandId: "",
      error: "Background commands are unavailable in sandboxed (container) deployments. Run commands in the foreground terminal instead.",
    };
  }
  const initialCwd = opts?.rootDir ?? rootDirCache.get(`${userId}:${wsName}`) ?? path.join(userRoot(userId), wsName);
  const tempDir = ensureAgentTempDir(userId);
  const truncDir = truncationUserDir(userId);
  const hermosTemp = ensureHermosTempDir();
  const safe = resolveCommandSafety(rawCommand, initialCwd, [tempDir, hermosTemp]);
  if (!safe.ok) {
    if (opts?.userAllowedOutsideWorkspace && safe.isOutsideWorkspace) {
      console.warn(
        `[workspace] Outside-workspace background command explicitly allowed: cwd=${initialCwd} preview=${rawCommand.slice(0, 200)}`,
      );
    } else {
      return { ok: false, commandId: "", error: safe.reason ?? "Command refused by the sandbox." };
    }
  }
  const isOutsideAllowed = Boolean(opts?.userAllowedOutsideWorkspace && safe.isOutsideWorkspace);
  // NOTE: rawCommand is used verbatim only after explicit user Allow (see audit
  // "command_outside_workspace_allowed" in executor.ts). Sanitized `safe.command`
  // is used for all in-workspace paths.
  const command = isOutsideAllowed ? rawCommand : (safe.command ?? "");
  const cwd = isOutsideAllowed ? initialCwd : (safe.cwd ?? initialCwd);
  if (!command) return { ok: false, commandId: "", error: "Empty command." };
  if (!opts?.userAllowedOutsideWorkspace) {
    const cwdError = assertCwdInsideWorkspace(initialCwd, cwd, [tempDir, hermosTemp]);
    if (cwdError) {
      return { ok: false, commandId: "", error: cwdError };
    }
  }

  // Built-in pseudo-commands (intercepted BEFORE spawning the shell so they
  // don't get interpreted by the platform shell) — mirrors runCommandWs so
  // the run_command tool's 'help' promise holds on the agent path too.
  if (/^help\s*$/.test(command)) {
    const execId = `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const helpCommandId = `${userId}:${conversationId}:${execId}`;
    const now = Date.now();
    const helpOut = truncateOut(HELP_TEXT);
    const completed: CompletedCommand = {
      command: rawCommand,
      stdout: helpOut,
      stderr: "",
      exitCode: 0,
      completedAt: now,
      execId,
    };
    completedCommands.set(helpCommandId, completed);
    completedCommands.set(`${userId}:${conversationId}`, completed);
    recordRecentCommand(userId, {
      commandId: helpCommandId,
      execId,
      conversationId,
      command: rawCommand,
      startedAt: now,
      elapsedMs: 0,
      status: "completed",
      exitCode: 0,
      completedAt: now,
      stdoutTail: tailOutput(helpOut),
    });
    resolveCommandWaiters(userId, conversationId, completed, execId);
    return { ok: true, commandId: helpCommandId };
  }

  const execId = `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const commandId = `${userId}:${conversationId}:${execId}`;
  const startedAt = Date.now();

  const child = spawnWorkspaceShell(
    command,
    cwd,
    buildEnv(process.platform === "win32", cwd, tempDir, truncDir),
    opts?.shell,
  );

  let stdout = "";
  let stderr = "";
  let settled = false;
  let exitFallbackTimer: NodeJS.Timeout | null = null;

  registerCommand(userId, conversationId, child, rawCommand, execId);
  const regEntry = runningCommands.get(commandId);

  child.stdout?.on("data", (chunk: Buffer) => {
    const text = decodeBuffer(chunk);
    const wasCapped = stdout.length >= MAX_COMMAND_OUTPUT;
    stdout = appendCapped(stdout, text);
    if (regEntry) {
      regEntry.stdout = stdout;
      if (regEntry.outputListeners) {
        for (const listener of regEntry.outputListeners) listener();
      }
    }
    if (!wasCapped) opts?.onProgress?.(text);
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    const text = decodeBuffer(chunk);
    const wasCapped = stderr.length >= MAX_COMMAND_OUTPUT;
    stderr = appendCapped(stderr, text);
    if (regEntry) {
      regEntry.stderr = stderr;
      if (regEntry.outputListeners) {
        for (const listener of regEntry.outputListeners) listener();
      }
    }
    if (!wasCapped) opts?.onProgress?.(text);
  });

  const settleCompletion = (exitCode: number | null, errMessage?: string): void => {
    if (settled) return;
    settled = true;
    if (exitFallbackTimer) {
      clearTimeout(exitFallbackTimer);
      exitFallbackTimer = null;
    }

    const wasStopped = stoppedCommandExecs.delete(execId);
    const ownsAlias = activeConversationCommands.get(`${userId}:${conversationId}`) === execId;
    unregisterCommand(userId, conversationId, execId);

    const finalStderr = errMessage ?? stderr;
    const completedAt = Date.now();
    const completed: CompletedCommand = {
      command: rawCommand,
      stdout,
      stderr: finalStderr,
      exitCode,
      completedAt,
      execId,
    };

    recordRecentCommand(userId, {
      commandId,
      execId,
      conversationId,
      command: rawCommand,
      startedAt,
      elapsedMs: Math.max(0, completedAt - startedAt),
      status: wasStopped ? "stopped" : exitCode === 0 ? "completed" : "failed",
      exitCode,
      completedAt,
      stdoutTail: tailOutput(stdout),
      stderrTail: tailOutput(finalStderr),
    });

    if (!wasStopped) {
      completedCommands.set(commandId, completed);
      if (ownsAlias) {
        completedCommands.set(`${userId}:${conversationId}`, completed);
      }
      for (const listener of backgroundCommandListeners) {
        try {
          listener(userId, conversationId, completed);
        } catch (err) {
          console.error("Error in background command listener:", err);
        }
      }
    }
    resolveCommandWaiters(userId, conversationId, completed, execId);
    evictCompletedCommands();
  };

  child.on("close", (exitCode) => {
    settleCompletion(exitCode);
  });

  child.on("exit", (exitCode) => {
    if (settled || exitFallbackTimer) return;
    // Settle promptly if child exits while an inherited grandchild keeps stdio pipes open.
    exitFallbackTimer = setTimeout(() => {
      exitFallbackTimer = null;
      settleCompletion(exitCode);
    }, 300);
    exitFallbackTimer.unref?.();
  });

  child.on("error", (err) => {
    settleCompletion(null, err.message);
  });

  return { ok: true, commandId };
}

/** Evict oldest completed commands when exceeding capacity limit. */
const MAX_COMPLETED_COMMANDS = 100;

function evictCompletedCommands(): void {
  if (completedCommands.size <= MAX_COMPLETED_COMMANDS) return;
  const entries = Array.from(completedCommands.entries())
    .sort(([, a], [, b]) => (a.completedAt ?? 0) - (b.completedAt ?? 0));
  const toRemove = entries.length - MAX_COMPLETED_COMMANDS;
  for (let i = 0; i < toRemove; i++) {
    completedCommands.delete(entries[i][0]);
  }
}

/** Resolve conversation key for completed commands, prioritizing alias then newest exec entry. */
function completedCommandKey(userId: string, conversationId: string): string {
  const convKey = `${userId}:${conversationId}`;
  if (completedCommands.has(convKey)) return convKey;
  let newestKey: string | null = null;
  let newestAt = 0;
  for (const [key, entry] of completedCommands) {
    if (!key.startsWith(convKey + ":")) continue;
    if ((entry.completedAt ?? 0) > newestAt) {
      newestAt = entry.completedAt ?? 0;
      newestKey = key;
    }
  }
  return newestKey ?? convKey;
}

/** Check if a background command has completed and return its output. */
export function getCompletedCommand(
  userId: string,
  conversationId: string,
): CompletedCommand | null {
  const key = completedCommandKey(userId, conversationId);
  return completedCommands.get(key) ?? null;
}

/** Remove consumed command result from both conversation alias and exec-keyed maps. */
export function acknowledgeCompletedCommand(
  userId: string,
  conversationId: string,
  execId?: string,
): void {
  const convKey = `${userId}:${conversationId}`;
  const key = execId ? `${convKey}:${execId}` : completedCommandKey(userId, conversationId);
  const entry = completedCommands.get(key);
  if (!entry) return;
  completedCommands.delete(key);
  if (key !== convKey && entry.execId) {
    // The alias may still hold a different (newer) completion — remove it
    // only when it is the twin of the acknowledged entry.
    if (completedCommands.get(convKey)?.execId === entry.execId) {
      completedCommands.delete(convKey);
    }
  } else if (key === convKey && entry.execId) {
    completedCommands.delete(`${convKey}:${entry.execId}`);
  }
}

function stopRunningEntry(entry: RunningCommand): {
  stopped: boolean;
  item: BackgroundCommandStatusItem;
} {
  const convKey = `${entry.userId}:${entry.conversationId}`;
  if (entry.execId) {
    stoppedCommandExecs.add(entry.execId);
    if (stoppedCommandExecs.size > 256) {
      const oldest = stoppedCommandExecs.values().next().value;
      if (oldest !== undefined) stoppedCommandExecs.delete(oldest);
    }
  }
  try {
    const isWin = process.platform === "win32";
    const child = entry.process;
    if (!isProcessHandleAlive(child)) {
      // Already exited — avoid PID-reuse race on numeric PIDs.
    } else if (isWin) {
      killWinProcessTree(child);
    } else {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  } catch {
    /* process already exited or killed */
  }
  unregisterCommand(entry.userId, entry.conversationId, entry.execId);
  if (runningCommands.get(convKey) === entry) {
    runningCommands.delete(convKey);
  }
  if (entry.execId && activeConversationCommands.get(convKey) === entry.execId) {
    activeConversationCommands.delete(convKey);
  }

  const completedAt = Date.now();
  const item: BackgroundCommandStatusItem = {
    commandId: entry.commandId,
    execId: entry.execId ?? entry.commandId,
    conversationId: entry.conversationId,
    command: entry.command,
    startedAt: entry.startTime,
    elapsedMs: Math.max(0, completedAt - entry.startTime),
    status: "stopped",
    exitCode: entry.process?.exitCode ?? null,
    completedAt,
    stdoutTail: tailOutput(entry.stdout),
    stderrTail: tailOutput(entry.stderr),
  };
  recordRecentCommand(entry.userId, item);
  return { stopped: true, item };
}

/** Kill active, newest, or explicitly targeted running command and return detail. */
export function stopBackgroundCommandDetailed(
  userId: string,
  conversationId: string,
  commandIdOrExecId?: string,
): { stopped: boolean; item?: BackgroundCommandStatusItem } {
  const found = findRunningEntry(userId, conversationId, commandIdOrExecId);
  if (!found) return { stopped: false };
  return stopRunningEntry(found.entry);
}

/** Kill all active background commands for `userId` (optionally scoped to `conversationId`). */
export function stopAllUserBackgroundCommands(
  userId: string,
  conversationId?: string,
): { stoppedCount: number; items: BackgroundCommandStatusItem[] } {
  const seen = new Set<RunningCommand>();
  const targets: RunningCommand[] = [];
  for (const entry of runningCommands.values()) {
    if (entry.userId !== userId) continue;
    if (conversationId && entry.conversationId !== conversationId) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    targets.push(entry);
  }
  const items: BackgroundCommandStatusItem[] = [];
  for (const entry of targets) {
    items.push(stopRunningEntry(entry).item);
  }
  return { stoppedCount: items.length, items };
}

/** List live background commands (reaping any dead processes) and recent completed/stopped items. */
export function listUserBackgroundCommands(
  userId: string,
  conversationId?: string,
): {
  running: BackgroundCommandStatusItem[];
  recentCompleted: BackgroundCommandStatusItem[];
  serverBootId: string;
} {
  const seen = new Set<RunningCommand>();
  const candidates: RunningCommand[] = [];
  for (const entry of runningCommands.values()) {
    if (entry.userId !== userId) continue;
    if (conversationId && entry.conversationId !== conversationId) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    candidates.push(entry);
  }

  const now = Date.now();
  const running: BackgroundCommandStatusItem[] = [];
  for (const entry of candidates) {
    if (!isBackgroundCommandAlive(entry.userId, entry.conversationId, entry.execId)) {
      continue;
    }
    running.push({
      commandId: entry.commandId,
      execId: entry.execId ?? entry.commandId,
      conversationId: entry.conversationId,
      command: entry.command,
      startedAt: entry.startTime,
      elapsedMs: Math.max(0, now - entry.startTime),
      status: "running",
      stdoutTail: tailOutput(entry.stdout),
      stderrTail: tailOutput(entry.stderr),
    });
  }
  running.sort((a, b) => b.startedAt - a.startedAt);

  const recentAll = recentCompletedCommands.get(userId) ?? [];
  const recentCompleted = (
    conversationId ? recentAll.filter((r) => r.conversationId === conversationId) : recentAll
  ).map((r) => ({ ...r }));

  return {
    running,
    recentCompleted,
    serverBootId: SERVER_BOOT_ID,
  };
}

/** Clear `recentCompletedCommands` history for `userId` (optionally scoped to `conversationId`). */
export function clearUserRecentBackgroundCommands(userId: string, conversationId?: string): void {
  if (!conversationId) {
    recentCompletedCommands.delete(userId);
    return;
  }
  const prev = recentCompletedCommands.get(userId);
  if (!prev) return;
  const remaining = prev.filter((item) => item.conversationId !== conversationId);
  if (remaining.length === 0) recentCompletedCommands.delete(userId);
  else recentCompletedCommands.set(userId, remaining);
}

/** Kill active, newest, or explicitly targeted running command for a conversation. */
export function stopRunningCommand(
  userId: string,
  conversationId: string,
  commandIdOrExecId?: string,
): boolean {
  return stopBackgroundCommandDetailed(userId, conversationId, commandIdOrExecId).stopped;
}

/** Clear completed command output for a conversation. */
export function clearCompletedCommand(userId: string, conversationId: string): void {
  const convKey = `${userId}:${conversationId}`;
  const key = completedCommandKey(userId, conversationId);
  const entry = completedCommands.get(key);
  if (!entry) return;
  completedCommands.delete(key);
  if (key !== convKey && entry.execId && completedCommands.get(convKey)?.execId === entry.execId) {
    completedCommands.delete(convKey);
  } else if (key === convKey && entry.execId) {
    completedCommands.delete(`${convKey}:${entry.execId}`);
  }
}

export async function runCommandWs(
  userId: string,
  wsName: string,
  rawCommand: string,
  opts?: {
    signal?: AbortSignal;
    conversationId?: string;
    /** Called with each stdout/stderr chunk for real-time progress. */
    onProgress?: (chunk: string) => void;
    /** Stream-separated live chunk callback for real-time terminal streaming. */
    onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
    rootDir?: string;
    userAllowedOutsideWorkspace?: boolean;
    /** Requested shell (bash|pwsh|cmd|zsh). Honored on a best-effort basis; falls back to OS default. */
    shell?: string;
  },
): Promise<ExecResult> {
  const startTime = Date.now();
  const initialCwd = opts?.rootDir ?? (await resolveRootDir(userId, wsName));
  const tempDir = ensureAgentTempDir(userId);
  const truncDir = truncationUserDir(userId);
  const hermosTemp = ensureHermosTempDir();
  const disabled = commandsDisabledMessage();
  if (disabled) {
    return {
      ok: false,
      blocked: true,
      reason: disabled,
      stdout: "",
      stderr: disabled + "\n",
      exitCode: 126,
      command: rawCommand,
      cwd: initialCwd,
    };
  }
  const safe = resolveCommandSafety(rawCommand, initialCwd, [tempDir, hermosTemp]);
  if (!safe.ok) {
    if (opts?.userAllowedOutsideWorkspace && safe.isOutsideWorkspace) {
      console.warn(
        `[workspace] Outside-workspace command explicitly allowed: cwd=${initialCwd} preview=${rawCommand.slice(0, 200)}`,
      );
    } else {
      const reason = safe.reason ?? "Command refused by the sandbox.";
      return {
        ok: false,
        blocked: true,
        reason,
        stdout: "",
        stderr: reason + "\n",
        exitCode: 126,
        command: rawCommand,
        cwd: initialCwd,
      };
    }
  }
  const isOutsideAllowed = Boolean(opts?.userAllowedOutsideWorkspace && safe.isOutsideWorkspace);
  // NOTE: rawCommand is used verbatim only after explicit user Allow (see audit
  // "command_outside_workspace_allowed" in executor.ts). Sanitized `safe.command`
  // is used for all in-workspace paths.
  const command = isOutsideAllowed ? rawCommand : (safe.command ?? "");
  const cwd = isOutsideAllowed ? initialCwd : (safe.cwd ?? initialCwd);
  if (!command) {
    return {
      ok: false,
      blocked: true,
      reason: "Empty command.",
      stdout: "",
      stderr: "Empty command.\n",
      exitCode: 126,
      command: rawCommand,
      cwd,
    };
  }
  if (!opts?.userAllowedOutsideWorkspace) {
    const cwdError = assertCwdInsideWorkspace(initialCwd, cwd, [tempDir, hermosTemp]);
    if (cwdError) {
      return {
        ok: false,
        blocked: true,
        reason: cwdError,
        stdout: "",
        stderr: cwdError + "\n",
        exitCode: 126,
        command: rawCommand,
        cwd,
      };
    }
  }
  // No command length limit — let the agent run any command.

  // Built-in pseudo-commands (intercepted BEFORE spawning the shell so they
  // don't get interpreted by the platform shell).
  if (command === "help" || command === "help " || /^help\s*$/.test(command)) {
    return {
      ok: true,
      stdout: truncateOut(HELP_TEXT),
      stderr: "",
      exitCode: 0,
      command: rawCommand,
      cwd,
    };
  }
  if (command === "clear" || /^clear\s*$/.test(command)) {
    return {
      ok: true,
      stdout: "\x1b[2J\x1b[H",
      stderr: "",
      exitCode: 0,
      command: rawCommand,
      cwd,
    };
  }
  // Treat bare `cd <dir>` as no-op success since shell builtins do not persist across spawns.
  if (/^cd(\s|$)/.test(command)) {
    return {
      ok: true,
      stdout: "",
      stderr: "",
      exitCode: 0,
      command: rawCommand,
      cwd,
    };
  }

  // Cloud/sandboxed execution (Model B): dispatch to the per-tenant container
  // worker instead of spawning on the host. Fail closed when the worker is
  // unreachable so commands never silently fall back to host execution.
  const isWin = process.platform === "win32";
  const runner = getSandboxRunner();
  if (runner.mode !== "local") {
    if (!(await runner.isAvailable())) {
      const reason =
        "Command execution is unavailable: the sandbox runner is not reachable. " +
        "Configure HERMOS_SANDBOX_URL (and HERMOS_SANDBOX_API_KEY) for the container worker.";
      return {
        ok: false,
        blocked: true,
        reason,
        stdout: "",
        stderr: reason + "\n",
        exitCode: 126,
        command: rawCommand,
        cwd,
      };
    }
    const containerResult = await runner.executeCommand(
      {
        userId,
        conversationId: opts?.conversationId,
        workspaceName: wsName,
        command,
        cwd,
        env: buildEnv(isWin, cwd, tempDir, truncDir),
        timeoutMs: Number(process.env.CMD_TIMEOUT_MS) || 30 * 60 * 1000,
        signal: opts?.signal,
        onOutput: opts?.onOutput,
      },
      opts?.onProgress,
    );
    return {
      ok: containerResult.ok,
      blocked: false,
      reason: containerResult.error,
      stdout: truncateOut(containerResult.stdout),
      stderr: truncateOut(containerResult.stderr),
      exitCode: containerResult.exitCode,
      command: rawCommand,
      cwd,
      durationMs: containerResult.durationMs,
    };
  }

  // Execute via platform shell with bounded environment and hard timeout.
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const env = buildEnv(isWin, cwd, tempDir, truncDir);

    let child: ReturnType<typeof spawn>;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    let abortSettleTimer: NodeJS.Timeout | null = null;

    const finish = (result: ExecResult) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (abortSettleTimer) clearTimeout(abortSettleTimer);
      if (opts?.conversationId) unregisterCommand(userId, opts.conversationId);
      if (opts?.signal && cleanupAbort) opts.signal.removeEventListener("abort", cleanupAbort);
      resolve({ ...result, durationMs: Date.now() - startTime });
    };

    const cleanupAbort = opts?.signal
      ? () => {
          aborted = true;
          try {
            if (child && !child.killed && child.exitCode === null) {
              if (isWin) {
                killWinProcessTree(child);
              } else {
                try { child.kill("SIGKILL"); } catch {}
              }
            }
          } catch { /* already dead */ }
          // If an orphaned descendant keeps stdout/stderr open on Windows, don't hang past exit/grace window.
          abortSettleTimer = setTimeout(() => {
            try { child?.stdout?.destroy(); } catch {}
            try { child?.stderr?.destroy(); } catch {}
            finish({
              ok: false,
              blocked: false,
              reason: "Command aborted.",
              stdout: truncateOut(stdout),
              stderr: truncateOut(stderr),
              exitCode: 124,
              command: rawCommand,
              cwd,
            });
          }, 300);
          abortSettleTimer.unref?.();
        }
      : undefined;
    if (opts?.signal && cleanupAbort) {
      if (opts.signal.aborted) {
        return resolve({
          ok: false, blocked: false, reason: "Aborted before start.",
          stdout: "", stderr: "", exitCode: 124, command: rawCommand, cwd, durationMs: 0,
        });
      }
      opts.signal.addEventListener("abort", cleanupAbort, { once: true });
    }

    try {
      child = spawnWorkspaceShell(command, cwd, env, opts?.shell);
    } catch (e) {
      if (opts?.signal && cleanupAbort) opts.signal.removeEventListener("abort", cleanupAbort);
      resolve({
        ok: false,
        blocked: false,
        reason: e instanceof Error ? e.message : "Failed to spawn.",
        stdout: "",
        stderr: `spawn failed: ${command.slice(0, 80)}\n`,
        exitCode: 127,
        command: rawCommand,
        cwd,
        durationMs: Date.now() - startTime,
      });
      return;
    }

    // Hard kill timer (env-overridable CMD_TIMEOUT_MS, default 30 min): a
    // hung process (e.g. `sleep 3600`) must not pin the promise forever. The
    // resolve gets exitCode 124 below via the timedOut flag.
    const timeoutMs = Number(process.env.CMD_TIMEOUT_MS) || 30 * 60 * 1000;
    killTimer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.killed || child.exitCode !== null) {
          // Already dead — avoid PID-reuse race where taskkill could hit recycled PID.
        } else if (isWin) {
          killWinProcessTree(child);
        } else {
          try { child.kill("SIGKILL"); } catch {}
        }
      } catch {
        /* already dead */
      }
    }, timeoutMs);
    killTimer.unref?.();

    const decoders = {
      stdout: createChunkDecoder(),
      stderr: createChunkDecoder(),
    };

    const emitDecoded = (kind: "stdout" | "stderr", text: string) => {
      if (!text) return;
      const cur = kind === "stdout" ? stdout : stderr;
      const remaining = MAX_COMMAND_OUTPUT - cur.length;
      if (kind === "stdout") {
        stdout = appendCapped(stdout, text);
      } else {
        stderr = appendCapped(stderr, text);
      }
      if (opts?.conversationId) {
        const entry = runningCommands.get(commandKey(userId, opts.conversationId));
        if (entry) {
          if (kind === "stdout") entry.stdout = appendCapped(entry.stdout, text);
          else entry.stderr = appendCapped(entry.stderr, text);
        }
      }
      if (remaining > 0) {
        const chunkToEmit = text.length <= remaining ? text : text.slice(0, remaining);
        opts?.onOutput?.(kind, chunkToEmit);
        opts?.onProgress?.(chunkToEmit);
      }
    };

    if (opts?.conversationId) {
      registerCommand(userId, opts.conversationId, child, rawCommand);
      child.stdout?.removeAllListeners("data");
      child.stderr?.removeAllListeners("data");
    }

    child.stdout?.on("data", (d: Buffer) => emitDecoded("stdout", decoders.stdout.decode(d)));
    child.stderr?.on("data", (d: Buffer) => emitDecoded("stderr", decoders.stderr.decode(d)));

    const flushStreams = () => {
      emitDecoded("stdout", decoders.stdout.flush());
      emitDecoded("stderr", decoders.stderr.flush());
    };

    child.on("error", (err) => {
      flushStreams();
      finish({
        ok: false,
        blocked: false,
        reason: err.message,
        stdout: truncateOut(stdout),
        stderr: truncateOut(stderr) + `\n${err.message}\n`,
        exitCode: 127,
        command: rawCommand,
        cwd,
      });
    });
    child.on("close", (code) => {
      flushStreams();
      if (aborted) {
        finish({
          ok: false,
          blocked: false,
          reason: "Command aborted.",
          stdout: truncateOut(stdout),
          stderr: truncateOut(stderr),
          exitCode: 124,
          command: rawCommand,
          cwd,
        });
        return;
      }
      if (timedOut) {
        finish({
          ok: false,
          blocked: false,
          reason: `Command timed out after ${timeoutMs} ms.`,
          stdout: truncateOut(stdout),
          stderr: truncateOut(stderr) + `\n[Command timed out after ${timeoutMs} ms]\n`,
          exitCode: 124,
          command: rawCommand,
          cwd,
        });
        return;
      }
      finish({
        ok: code === 0,
        blocked: false,
        stdout: truncateOut(stdout),
        stderr: truncateOut(stderr),
        exitCode: code ?? 1,
        command: rawCommand,
        cwd,
      });
    });
  });
}

const HELP_TEXT = [
  "HermOS workspace terminal — a REAL shell running in the open folder.",
  "",
  "ALL commands are allowed. On POSIX the command runs through /bin/sh -c",
  "\"...\"; on Windows it runs through PowerShell (powershell.exe) with",
  "native PowerShell syntax: Test-Path, $env:VAR, Get-ChildItem.",
  "",
  "POSIX shell features: pipes |, redirects > >> <, command substitution",
  "$(...) and backticks, chaining && || ;, env vars $FOO, globbing *.ts,",
  "job control &, subshells (...).",
  "",
  "Windows (PowerShell 5.1) notes:",
  "  - Statements chain with ';'; POSIX '&&'/'||' and a trailing '&' are",
  "    auto-adapted into PS 5.1-safe guards before execution.",
  "  - Env vars use $env:NAME (e.g. $env:PATH).",
  "  - Use Test-Path/Get-ChildItem/Select-Object instead of ls/cat/grep.",
  "  - Output is UTF-8 (PYTHONIOENCODING=utf-8, LANG=en_US.UTF-8 set).",
  "",
  "Examples:",
  "  ls -la",
  "  cat src/index.ts | head -20",
  "  grep -rn \"TODO\" src/ > todos.txt",
  "  npm install; npm test",
  "  node -e 'console.log(1+1)'",
  "  python3 -c 'print(\"hi\")'",
  "  echo $HOME",
  "  find . -name '*.ts' | xargs wc -l",
  "",
  "Notes:",
  "  - cwd is the workspace root (use 'cd <dir>; <cmd>' for sub-dirs;",
  "    bare 'cd' is a no-op since each command is a fresh shell process).",
  "  - Bounded env (no host-secret leakage). HERMOS_TEMP_DIR points at the",
  "    per-user agent scratch dir, e.g. to run a temp script:",
  "      node $env:HERMOS_TEMP_DIR/script.js   (Windows)",
  "      node \"$HERMOS_TEMP_DIR/script.js\"    (POSIX)",
  "    You may read/write files there (Read/Write tools accept absolute",
  "    paths under it). To cd into it, use the literal path (shell",
  "    expansion in cd targets is refused by the sandbox).",
  "  - Truncated tool outputs are saved under HERMOS_TRUNCATION_DIR; Read/",
  "    Grep accept the absolute paths returned in truncationPath hints.",
  "",
].join("\n");
