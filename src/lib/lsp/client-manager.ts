import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import * as tsService from "./ts-service";
import type {
  LspCompletionItem,
  LspCompletionsResult,
  LspDiagnostic,
  LspHoverResult,
  LspLocation,
  LspRange,
  LspServerStatus,
  LspSeverity,
  LspSymbolNode,
} from "./types";

interface ServerBinaryCandidate {
  command: string;
  args: string[];
}

interface LspServerDefinition {
  id: string;
  languages: string[];
  extensions: string[];
  candidates: ServerBinaryCandidate[];
}

const LSP_SERVER_DEFINITIONS: LspServerDefinition[] = [
  {
    id: "rust-analyzer",
    languages: ["rust"],
    extensions: [".rs"],
    candidates: [{ command: "rust-analyzer", args: [] }],
  },
  {
    id: "python",
    languages: ["python"],
    extensions: [".py", ".pyi"],
    candidates: [
      { command: "pyright-langserver", args: ["--stdio"] },
      { command: "basedpyright-langserver", args: ["--stdio"] },
      { command: "ruff", args: ["server"] },
      { command: "pylsp", args: [] },
    ],
  },
  {
    id: "gopls",
    languages: ["go"],
    extensions: [".go"],
    candidates: [{ command: "gopls", args: [] }],
  },
  {
    id: "clangd",
    languages: ["c", "cpp"],
    extensions: [".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp"],
    candidates: [{ command: "clangd", args: [] }],
  },
];

const SAFE_LSP_ENV_KEYS = new Set([
  "PATH",
  "Path",
  "PATHEXT",
  "COMSPEC",
  "ComSpec",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOROOT",
  "GOMODCACHE",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "PYTHONPATH",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
]);

const REQUEST_TIMEOUT_MS = 10_000;
const INITIALIZE_TIMEOUT_MS = 15_000;
const MAX_MESSAGE_BYTES = 16 * 1024 * 1024; // 16 MB guard against malformed streams
const MAX_READ_BUFFER_BYTES = MAX_MESSAGE_BYTES + 64 * 1024;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface OpenedDocState {
  version: number;
  languageId: string;
  content: string;
}

export interface StdioLspClient {
  serverId: string;
  workspaceRoot: string;
  command: string;
  args: string[];
  proc: ChildProcessWithoutNullStreams | null;
  initialized: boolean;
  initPromise: Promise<void> | null;
  nextId: number;
  pending: Map<number, PendingRequest>;
  readBuffer: Buffer;
  openedDocs: Map<string, OpenedDocState>;
  diagnosticsByRel: Map<string, LspDiagnostic[]>;
  lastError: string | null;
  disposed: boolean;
}

const g = globalThis as unknown as {
  __hermosLspPool?: Map<string, StdioLspClient>;
  __hermosLspCmdCache?: Map<string, string | null>;
  __hermosLspHooksRegistered?: boolean;
};

function getClientPool(): Map<string, StdioLspClient> {
  if (!g.__hermosLspPool) {
    g.__hermosLspPool = new Map();
  }
  return g.__hermosLspPool;
}

function getCommandCache(): Map<string, string | null> {
  if (!g.__hermosLspCmdCache) {
    g.__hermosLspCmdCache = new Map();
  }
  return g.__hermosLspCmdCache;
}

function poolKey(workspaceRoot: string, serverId: string): string {
  const norm = path.resolve(workspaceRoot);
  return `${process.platform === "win32" ? norm.toLowerCase() : norm}::${serverId}`;
}

function buildSafeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV ?? "development",
  };
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && SAFE_LSP_ENV_KEYS.has(k)) {
      env[k] = v;
    }
  }
  return env;
}

export function resolveExecutableOnPath(cmd: string): string | null {
  const cache = getCommandCache();
  if (cache.has(cmd)) return cache.get(cmd) ?? null;

  if (path.isAbsolute(cmd)) {
    const exists = fs.existsSync(cmd);
    cache.set(cmd, exists ? cmd : null);
    return exists ? cmd : null;
  }

  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
      : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate =
        process.platform === "win32" && ext && !cmd.toLowerCase().endsWith(ext.toLowerCase())
          ? path.join(dir, `${cmd}${ext}`)
          : path.join(dir, cmd);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          cache.set(cmd, candidate);
          return candidate;
        }
      } catch {
        /* continue */
      }
    }
  }

  cache.set(cmd, null);
  return null;
}

/** Visible for testing so mocked PATH changes take effect cleanly. */
export function clearExecutableCache(): void {
  getCommandCache().clear();
}

function findServerDefForFile(relPath: string): LspServerDefinition | null {
  const ext = path.extname(relPath).toLowerCase();
  if (!ext) return null;
  for (const def of LSP_SERVER_DEFINITIONS) {
    if (def.extensions.includes(ext)) return def;
  }
  return null;
}

function languageIdForFile(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase();
  switch (ext) {
    case ".rs":
      return "rust";
    case ".py":
    case ".pyi":
      return "python";
    case ".go":
      return "go";
    case ".c":
    case ".h":
      return "c";
    case ".cc":
    case ".cpp":
    case ".cxx":
    case ".hh":
    case ".hpp":
      return "cpp";
    case ".ts":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".tsx":
      return "typescriptreact";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "javascriptreact";
    default:
      return "plaintext";
  }
}

function isSubpathOrEqual(target: string, base: string): boolean {
  const t = process.platform === "win32" ? target.toLowerCase() : target;
  const b = process.platform === "win32" ? base.toLowerCase() : base;
  if (t === b) return true;
  const bSep = b.endsWith(path.sep) ? b : b + path.sep;
  return t.startsWith(bSep);
}

function resolveInsideWorkspace(workspaceRoot: string, relOrAbs: string): string | null {
  const base = path.resolve(workspaceRoot);
  const abs = path.isAbsolute(relOrAbs)
    ? path.resolve(relOrAbs)
    : path.resolve(base, relOrAbs.replace(/^[/\\]+/, ""));
  if (!isSubpathOrEqual(abs, base)) return null;
  try {
    if (!fs.existsSync(base)) return abs;
    const realBase = fs.realpathSync(base);
    if (fs.existsSync(abs)) {
      const realAbs = fs.realpathSync(abs);
      if (!isSubpathOrEqual(realAbs, realBase)) return null;
    } else {
      try {
        if (fs.lstatSync(abs).isSymbolicLink()) return null;
      } catch {
        /* entry does not exist */
      }
      let checkDir = path.dirname(abs);
      while (!fs.existsSync(checkDir) && checkDir !== base && path.dirname(checkDir) !== checkDir) {
        checkDir = path.dirname(checkDir);
      }
      if (fs.existsSync(checkDir)) {
        const realCheck = fs.realpathSync(checkDir);
        if (!isSubpathOrEqual(realCheck, realBase)) return null;
      }
    }
  } catch {
    return null;
  }
  return abs;
}

function uriToRelPath(workspaceRoot: string, uri: string): { path: string; external: boolean } {
  try {
    const abs = fileURLToPath(uri);
    const base = path.resolve(workspaceRoot);
    const rel = path.relative(base, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return { path: abs.replace(/\\/g, "/"), external: true };
    }
    return { path: rel.split(path.sep).join("/") || ".", external: false };
  } catch {
    return { path: uri, external: true };
  }
}

/** Encodes a JSON-RPC 2.0 frame using exact byte Content-Length. */
export function encodeLspFrame(payload: unknown): Buffer {
  const json = JSON.stringify(payload);
  const body = Buffer.from(json, "utf8");
  const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

/**
 * Parses as many complete Content-Length JSON-RPC frames from `buf` as possible,
 * returning parsed messages and any unconsumed trailing bytes.
 */
export function parseLspFrames(buf: Buffer): { messages: unknown[]; remainder: Buffer } {
  const messages: unknown[] = [];
  let offset = 0;

  while (offset < buf.length) {
    const headerEnd = buf.indexOf("\r\n\r\n", offset, "ascii");
    if (headerEnd === -1) break;

    const headerStr = buf.slice(offset, headerEnd).toString("ascii");
    const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
    if (!match) {
      // Malformed header — skip past separator to avoid getting stuck.
      offset = headerEnd + 4;
      continue;
    }

    const contentLength = Number.parseInt(match[1], 10);
    if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_MESSAGE_BYTES) {
      offset = headerEnd + 4;
      continue;
    }

    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + contentLength;
    if (buf.length < bodyEnd) break;

    const jsonText = buf.slice(bodyStart, bodyEnd).toString("utf8");
    offset = bodyEnd;
    try {
      messages.push(JSON.parse(jsonText));
    } catch {
      /* ignore corrupted JSON message */
    }
  }

  return {
    messages,
    remainder: offset === 0 ? buf : buf.subarray(offset),
  };
}

function mapLspSeverity(sev?: number): LspSeverity {
  switch (sev) {
    case 1:
      return "error";
    case 2:
      return "warning";
    case 3:
      return "info";
    case 4:
      return "hint";
    default:
      return "warning";
  }
}

function lspRangeTo1Based(range?: {
  start?: { line?: number; character?: number };
  end?: { line?: number; character?: number };
}): LspRange {
  return {
    startLine: (range?.start?.line ?? 0) + 1,
    startCol: (range?.start?.character ?? 0) + 1,
    endLine: (range?.end?.line ?? range?.start?.line ?? 0) + 1,
    endCol: (range?.end?.character ?? range?.start?.character ?? 0) + 1,
  };
}

function rejectAllPending(client: StdioLspClient, reason: string): void {
  for (const [id, entry] of client.pending.entries()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    client.pending.delete(id);
  }
}

function sendRaw(client: StdioLspClient, payload: unknown): boolean {
  if (!client.proc || !client.proc.stdin.writable || client.disposed) {
    return false;
  }
  try {
    client.proc.stdin.write(encodeLspFrame(payload));
    return true;
  } catch (err) {
    client.lastError = err instanceof Error ? err.message : "write failed";
    return false;
  }
}

function sendNotification(client: StdioLspClient, method: string, params: unknown): boolean {
  return sendRaw(client, { jsonrpc: "2.0", method, params });
}

function sendRequest<T = unknown>(
  client: StdioLspClient,
  method: string,
  params: unknown,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (!client.proc || !client.proc.stdin.writable || client.disposed) {
      reject(new Error(`LSP client "${client.serverId}" is not running.`));
      return;
    }
    const id = client.nextId++;
    const timer = setTimeout(() => {
      client.pending.delete(id);
      reject(new Error(`LSP request "${method}" timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    client.pending.set(id, {
      resolve: resolve as (v: unknown) => void,
      reject,
      timer,
    });

    if (!sendRaw(client, { jsonrpc: "2.0", id, method, params })) {
      clearTimeout(timer);
      client.pending.delete(id);
      reject(new Error(`Failed to write LSP request "${method}".`));
    }
  });
}

function handleIncomingMessage(client: StdioLspClient, msg: unknown): void {
  if (!msg || typeof msg !== "object") return;
  const record = msg as Record<string, unknown>;

  // Response to a pending request.
  if (typeof record.id === "number" && !("method" in record)) {
    const pending = client.pending.get(record.id);
    if (!pending) return;
    client.pending.delete(record.id);
    clearTimeout(pending.timer);
    if (record.error && typeof record.error === "object") {
      const errObj = record.error as { message?: string };
      pending.reject(new Error(errObj.message || "LSP request failed."));
    } else {
      pending.resolve(record.result);
    }
    return;
  }

  // Server-initiated request: reply with null/empty capability ack so servers don't stall.
  if ("id" in record && typeof record.method === "string") {
    sendRaw(client, { jsonrpc: "2.0", id: record.id, result: null });
    return;
  }

  // Server notification.
  if (record.method === "textDocument/publishDiagnostics" && record.params && typeof record.params === "object") {
    const p = record.params as {
      uri?: string;
      diagnostics?: Array<{
        range?: { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } };
        severity?: number;
        code?: string | number;
        source?: string;
        message?: string;
      }>;
    };
    if (!p.uri || !Array.isArray(p.diagnostics)) return;
    const mapped = uriToRelPath(client.workspaceRoot, p.uri);
    if (mapped.external) return;
    const diags: LspDiagnostic[] = p.diagnostics.slice(0, 200).map((d) => {
      const r = lspRangeTo1Based(d.range);
      return {
        path: mapped.path,
        line: r.startLine,
        col: r.startCol,
        endLine: r.endLine,
        endCol: r.endCol,
        severity: mapLspSeverity(d.severity),
        code: d.code,
        source: d.source || client.serverId,
        message: typeof d.message === "string" ? d.message : String(d.message ?? ""),
      };
    });
    client.diagnosticsByRel.set(mapped.path, diags);
  }
}

export function handleClientStdoutChunk(
  client: StdioLspClient,
  chunk: Buffer,
  onOverflow?: () => void,
): void {
  if (client.readBuffer.length + chunk.length > MAX_READ_BUFFER_BYTES) {
    client.readBuffer = Buffer.alloc(0);
    client.lastError = "LSP read buffer exceeded maximum frame size.";
    onOverflow?.();
    return;
  }
  client.readBuffer =
    client.readBuffer.length === 0 ? chunk : Buffer.concat([client.readBuffer, chunk]);
  const { messages, remainder } = parseLspFrames(client.readBuffer);
  client.readBuffer = remainder;
  for (const msg of messages) {
    handleIncomingMessage(client, msg);
  }
}

async function getOrStartStdioClient(
  workspaceRoot: string,
  def: LspServerDefinition,
): Promise<StdioLspClient | null> {
  const key = poolKey(workspaceRoot, def.id);
  const pool = getClientPool();
  const existing = pool.get(key);
  if (existing && !existing.disposed && existing.proc) {
    if (existing.initPromise) {
      await existing.initPromise;
    }
    return existing.initialized ? existing : null;
  }

  let chosen: { executable: string; args: string[] } | null = null;
  for (const cand of def.candidates) {
    const resolved = resolveExecutableOnPath(cand.command);
    if (resolved) {
      chosen = { executable: resolved, args: cand.args };
      break;
    }
  }
  if (!chosen) return null;

  const client: StdioLspClient = {
    serverId: def.id,
    workspaceRoot: path.resolve(workspaceRoot),
    command: chosen.executable,
    args: chosen.args,
    proc: null,
    initialized: false,
    initPromise: null,
    nextId: 1,
    pending: new Map(),
    readBuffer: Buffer.alloc(0),
    openedDocs: new Map(),
    diagnosticsByRel: new Map(),
    lastError: null,
    disposed: false,
  };
  pool.set(key, client);

  client.initPromise = (async () => {
    const proc = spawn(chosen.executable, chosen.args, {
      cwd: client.workspaceRoot,
      env: buildSafeEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    client.proc = proc;

    const cleanup = (reason: string) => {
      client.disposed = true;
      client.initialized = false;
      client.proc = null;
      client.readBuffer = Buffer.alloc(0);
      rejectAllPending(client, reason);
      if (pool.get(key) === client) {
        pool.delete(key);
      }
    };

    proc.stdout.on("data", (chunk: Buffer) => {
      handleClientStdoutChunk(client, chunk, () => {
        cleanup(client.lastError ?? "LSP read buffer exceeded maximum frame size.");
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
      });
    });

    proc.stderr.on("data", (chunk: Buffer) => {
      const msg = chunk.toString("utf8").trim();
      if (msg) client.lastError = msg.slice(0, 400);
    });

    proc.on("error", (err) => {
      client.lastError = err.message;
      cleanup(`LSP process error: ${err.message}`);
    });
    proc.on("exit", (code, sig) => {
      cleanup(`LSP process exited (code=${code}, signal=${sig})`);
    });

    const rootUri = pathToFileURL(client.workspaceRoot).toString();
    await sendRequest(
      client,
      "initialize",
      {
        processId: process.pid,
        rootPath: client.workspaceRoot,
        rootUri,
        workspaceFolders: [
          { uri: rootUri, name: path.basename(client.workspaceRoot) || "workspace" },
        ],
        capabilities: {
          textDocument: {
            synchronization: { didSave: true },
            publishDiagnostics: { relatedInformation: true },
            hover: { contentFormat: ["markdown", "plaintext"] },
            definition: { linkSupport: false },
            references: {},
            completion: { completionItem: { snippetSupport: false } },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          },
        },
      },
      INITIALIZE_TIMEOUT_MS,
    );
    sendNotification(client, "initialized", {});
    client.initialized = true;
  })().catch((err) => {
    client.lastError = err instanceof Error ? err.message : "initialize failed";
    client.disposed = true;
    try {
      client.proc?.kill();
    } catch {
      /* ignore */
    }
    if (pool.get(key) === client) {
      pool.delete(key);
    }
  });

  await client.initPromise;
  client.initPromise = null;
  return client.initialized ? client : null;
}

async function syncStdioDocument(
  client: StdioLspClient,
  relPath: string,
  contentOverride?: string,
): Promise<{ uri: string; relPosix: string } | null> {
  const abs = resolveInsideWorkspace(client.workspaceRoot, relPath);
  if (!abs) return null;
  const relPosix = path.relative(client.workspaceRoot, abs).split(path.sep).join("/");
  const uri = pathToFileURL(abs).toString();

  let content = contentOverride;
  if (content === undefined) {
    try {
      content = await fs.promises.readFile(abs, "utf8");
    } catch {
      return null;
    }
  }

  const prev = client.openedDocs.get(uri);
  if (!prev) {
    const languageId = languageIdForFile(relPath);
    client.openedDocs.set(uri, { version: 1, languageId, content });
    sendNotification(client, "textDocument/didOpen", {
      textDocument: { uri, languageId, version: 1, text: content },
    });
  } else if (prev.content !== content) {
    prev.version += 1;
    prev.content = content;
    sendNotification(client, "textDocument/didChange", {
      textDocument: { uri, version: prev.version },
      contentChanges: [{ text: content }],
    });
  }

  return { uri, relPosix };
}

function extractHoverText(contents: unknown): string {
  if (!contents) return "";
  if (typeof contents === "string") return contents;
  if (Array.isArray(contents)) {
    return contents.map(extractHoverText).filter(Boolean).join("\n\n");
  }
  if (typeof contents === "object") {
    const obj = contents as { value?: unknown; language?: string };
    if (typeof obj.value === "string") {
      return obj.language ? `\`\`\`${obj.language}\n${obj.value}\n\`\`\`` : obj.value;
    }
  }
  return "";
}

function normalizeLspLocations(workspaceRoot: string, raw: unknown): LspLocation[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out: LspLocation[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as {
      uri?: string;
      targetUri?: string;
      range?: { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } };
      targetSelectionRange?: { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } };
      targetRange?: { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } };
    };
    const uri = rec.targetUri || rec.uri;
    const rangeObj = rec.targetSelectionRange || rec.targetRange || rec.range;
    if (!uri) continue;
    const mapped = uriToRelPath(workspaceRoot, uri);
    const range = lspRangeTo1Based(rangeObj);
    out.push({
      path: mapped.path,
      line: range.startLine,
      col: range.startCol,
      endLine: range.endLine,
      endCol: range.endCol,
      external: mapped.external,
    });
  }
  return out;
}

function mapLspCompletionKind(kind?: number): string {
  switch (kind) {
    case 2:
      return "method";
    case 3:
      return "function";
    case 4:
      return "function";
    case 5:
      return "property";
    case 6:
      return "variable";
    case 7:
      return "class";
    case 8:
      return "interface";
    case 9:
      return "module";
    case 10:
      return "property";
    case 13:
      return "enum";
    case 14:
      return "keyword";
    case 15:
      return "snippet";
    case 21:
      return "const";
    case 22:
      return "interface";
    case 25:
      return "type";
    default:
      return "text";
  }
}

function normalizeLspSymbols(raw: unknown): LspSymbolNode[] {
  if (!Array.isArray(raw)) return [];
  const out: LspSymbolNode[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as {
      name?: string;
      detail?: string;
      kind?: number;
      selectionRange?: { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } };
      range?: { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } };
      location?: { range?: { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } } };
      children?: unknown[];
    };
    if (!rec.name) continue;
    const range = lspRangeTo1Based(rec.selectionRange || rec.range || rec.location?.range);
    const children = Array.isArray(rec.children) ? normalizeLspSymbols(rec.children) : [];
    out.push({
      name: rec.name,
      kind: mapLspSymbolKind(rec.kind),
      ...(rec.detail ? { detail: rec.detail } : {}),
      line: range.startLine,
      col: range.startCol,
      endLine: range.endLine,
      endCol: range.endCol,
      ...(children.length > 0 ? { children } : {}),
    });
  }
  return out;
}

function mapLspSymbolKind(kind?: number): string {
  switch (kind) {
    case 5:
      return "class";
    case 6:
      return "method";
    case 7:
    case 8:
      return "property";
    case 10:
      return "enum";
    case 11:
      return "interface";
    case 12:
      return "function";
    case 13:
      return "variable";
    case 14:
      return "const";
    case 22:
      return "enumMember";
    case 23:
      return "interface";
    case 26:
      return "type";
    case 2:
    case 3:
    case 4:
      return "module";
    default:
      return "variable";
  }
}

/* -------------------------------------------------------------------------- *
 *  Unified Workspace LSP Facade (TS Embedded + Stdio Language Servers)       *
 * -------------------------------------------------------------------------- */

export async function syncLspBuffer(
  workspaceRoot: string,
  relPath: string,
  content: string,
): Promise<{ synced: boolean; source: string }> {
  if (tsService.isTsSupportedFile(relPath)) {
    const synced = tsService.updateBuffer(workspaceRoot, relPath, content);
    return { synced, source: "ts" };
  }
  const def = findServerDefForFile(relPath);
  if (!def) return { synced: false, source: "none" };
  const client = await getOrStartStdioClient(workspaceRoot, def);
  if (!client) return { synced: false, source: def.id };
  const doc = await syncStdioDocument(client, relPath, content);
  return { synced: Boolean(doc), source: def.id };
}

export function notifyLspFileChanged(
  workspaceRoot: string,
  relPath: string,
  event: "add" | "change" | "delete" | "rename",
): void {
  tsService.notifyFileChanged(workspaceRoot, relPath, event);

  const abs = resolveInsideWorkspace(workspaceRoot, relPath);
  if (!abs) return;
  const uri = pathToFileURL(abs).toString();
  const pool = getClientPool();
  const rootPrefix = `${process.platform === "win32" ? path.resolve(workspaceRoot).toLowerCase() : path.resolve(workspaceRoot)}::`;

  for (const [key, client] of pool.entries()) {
    if (!key.startsWith(rootPrefix) || client.disposed || !client.initialized) continue;
    if (event === "delete") {
      client.diagnosticsByRel.delete(relPath);
      if (client.openedDocs.has(uri)) {
        client.openedDocs.delete(uri);
        sendNotification(client, "textDocument/didClose", { textDocument: { uri } });
      }
    } else if (client.openedDocs.has(uri)) {
      void syncStdioDocument(client, relPath);
    }
  }
}

export async function getWorkspaceDiagnostics(
  workspaceRoot: string,
  relPath?: string,
  dirtyContent?: string,
): Promise<{
  diagnostics: LspDiagnostic[];
  truncated: boolean;
  source: string;
  serverAvailable: boolean;
}> {
  if (relPath && tsService.isTsSupportedFile(relPath)) {
    if (dirtyContent !== undefined) {
      tsService.updateBuffer(workspaceRoot, relPath, dirtyContent);
    }
    const res = tsService.getDiagnostics(workspaceRoot, relPath);
    return { ...res, source: "ts", serverAvailable: true };
  }

  if (relPath) {
    const def = findServerDefForFile(relPath);
    if (!def) {
      return { diagnostics: [], truncated: false, source: "none", serverAvailable: false };
    }
    const client = await getOrStartStdioClient(workspaceRoot, def);
    if (!client) {
      return { diagnostics: [], truncated: false, source: def.id, serverAvailable: false };
    }
    const doc = await syncStdioDocument(client, relPath, dirtyContent);
    if (!doc) {
      return { diagnostics: [], truncated: false, source: def.id, serverAvailable: true };
    }
    // Give newly opened/changed servers a tiny grace window for push diagnostics if empty.
    if (!client.diagnosticsByRel.has(doc.relPosix)) {
      await new Promise((r) => setTimeout(r, 150));
    }
    return {
      diagnostics: client.diagnosticsByRel.get(doc.relPosix) ?? [],
      truncated: false,
      source: def.id,
      serverAvailable: true,
    };
  }

  // Workspace-wide diagnostics: embedded TS + any already-running stdio servers' diagnostics.
  const tsRes = tsService.getDiagnostics(workspaceRoot);
  const all = [...tsRes.diagnostics];
  const rootPrefix = `${process.platform === "win32" ? path.resolve(workspaceRoot).toLowerCase() : path.resolve(workspaceRoot)}::`;
  for (const [key, client] of getClientPool().entries()) {
    if (!key.startsWith(rootPrefix) || client.disposed) continue;
    for (const diags of client.diagnosticsByRel.values()) {
      all.push(...diags);
    }
  }
  return {
    diagnostics: all,
    truncated: tsRes.truncated,
    source: "workspace",
    serverAvailable: true,
  };
}

export async function lspHover(
  workspaceRoot: string,
  relPath: string,
  line: number,
  col: number,
  dirtyContent?: string,
): Promise<{ hover: LspHoverResult | null; source: string; serverAvailable: boolean }> {
  if (tsService.isTsSupportedFile(relPath)) {
    if (dirtyContent !== undefined) tsService.updateBuffer(workspaceRoot, relPath, dirtyContent);
    return {
      hover: tsService.getHover(workspaceRoot, relPath, line, col),
      source: "ts",
      serverAvailable: true,
    };
  }
  const def = findServerDefForFile(relPath);
  if (!def) return { hover: null, source: "none", serverAvailable: false };
  const client = await getOrStartStdioClient(workspaceRoot, def);
  if (!client) return { hover: null, source: def.id, serverAvailable: false };
  const doc = await syncStdioDocument(client, relPath, dirtyContent);
  if (!doc) return { hover: null, source: def.id, serverAvailable: true };

  try {
    const res = (await sendRequest(client, "textDocument/hover", {
      textDocument: { uri: doc.uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, col - 1) },
    })) as { contents?: unknown; range?: { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } } } | null;
    if (!res) return { hover: null, source: def.id, serverAvailable: true };
    const text = extractHoverText(res.contents);
    if (!text) return { hover: null, source: def.id, serverAvailable: true };
    return {
      hover: {
        contents: text,
        ...(res.range ? { range: lspRangeTo1Based(res.range) } : {}),
      },
      source: def.id,
      serverAvailable: true,
    };
  } catch {
    return { hover: null, source: def.id, serverAvailable: true };
  }
}

export async function lspDefinition(
  workspaceRoot: string,
  relPath: string,
  line: number,
  col: number,
  dirtyContent?: string,
): Promise<{ locations: LspLocation[]; source: string; serverAvailable: boolean }> {
  if (tsService.isTsSupportedFile(relPath)) {
    if (dirtyContent !== undefined) tsService.updateBuffer(workspaceRoot, relPath, dirtyContent);
    return {
      locations: tsService.getDefinition(workspaceRoot, relPath, line, col),
      source: "ts",
      serverAvailable: true,
    };
  }
  const def = findServerDefForFile(relPath);
  if (!def) return { locations: [], source: "none", serverAvailable: false };
  const client = await getOrStartStdioClient(workspaceRoot, def);
  if (!client) return { locations: [], source: def.id, serverAvailable: false };
  const doc = await syncStdioDocument(client, relPath, dirtyContent);
  if (!doc) return { locations: [], source: def.id, serverAvailable: true };

  try {
    const res = await sendRequest(client, "textDocument/definition", {
      textDocument: { uri: doc.uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, col - 1) },
    });
    return {
      locations: normalizeLspLocations(workspaceRoot, res),
      source: def.id,
      serverAvailable: true,
    };
  } catch {
    return { locations: [], source: def.id, serverAvailable: true };
  }
}

export async function lspReferences(
  workspaceRoot: string,
  relPath: string,
  line: number,
  col: number,
  dirtyContent?: string,
): Promise<{ locations: LspLocation[]; source: string; serverAvailable: boolean }> {
  if (tsService.isTsSupportedFile(relPath)) {
    if (dirtyContent !== undefined) tsService.updateBuffer(workspaceRoot, relPath, dirtyContent);
    return {
      locations: tsService.getReferences(workspaceRoot, relPath, line, col),
      source: "ts",
      serverAvailable: true,
    };
  }
  const def = findServerDefForFile(relPath);
  if (!def) return { locations: [], source: "none", serverAvailable: false };
  const client = await getOrStartStdioClient(workspaceRoot, def);
  if (!client) return { locations: [], source: def.id, serverAvailable: false };
  const doc = await syncStdioDocument(client, relPath, dirtyContent);
  if (!doc) return { locations: [], source: def.id, serverAvailable: true };

  try {
    const res = await sendRequest(client, "textDocument/references", {
      textDocument: { uri: doc.uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, col - 1) },
      context: { includeDeclaration: true },
    });
    return {
      locations: normalizeLspLocations(workspaceRoot, res),
      source: def.id,
      serverAvailable: true,
    };
  } catch {
    return { locations: [], source: def.id, serverAvailable: true };
  }
}

export async function lspCompletions(
  workspaceRoot: string,
  relPath: string,
  line: number,
  col: number,
  triggerCharacter?: string,
  dirtyContent?: string,
): Promise<{ items: LspCompletionItem[]; isIncomplete: boolean; source: string; serverAvailable: boolean }> {
  if (tsService.isTsSupportedFile(relPath)) {
    if (dirtyContent !== undefined) tsService.updateBuffer(workspaceRoot, relPath, dirtyContent);
    const res: LspCompletionsResult = tsService.getCompletions(
      workspaceRoot,
      relPath,
      line,
      col,
      triggerCharacter,
    );
    return { ...res, source: "ts", serverAvailable: true };
  }
  const def = findServerDefForFile(relPath);
  if (!def) return { items: [], isIncomplete: false, source: "none", serverAvailable: false };
  const client = await getOrStartStdioClient(workspaceRoot, def);
  if (!client) return { items: [], isIncomplete: false, source: def.id, serverAvailable: false };
  const doc = await syncStdioDocument(client, relPath, dirtyContent);
  if (!doc) return { items: [], isIncomplete: false, source: def.id, serverAvailable: true };

  try {
    const res = (await sendRequest(client, "textDocument/completion", {
      textDocument: { uri: doc.uri },
      position: { line: Math.max(0, line - 1), character: Math.max(0, col - 1) },
      context: triggerCharacter
        ? { triggerKind: 2, triggerCharacter }
        : { triggerKind: 1 },
    })) as
      | { isIncomplete?: boolean; items?: Array<{ label: string; kind?: number; detail?: string; documentation?: unknown; insertText?: string; sortText?: string }> }
      | Array<{ label: string; kind?: number; detail?: string; documentation?: unknown; insertText?: string; sortText?: string }>
      | null;

    const rawItems = Array.isArray(res) ? res : (res?.items ?? []);
    const isIncomplete = Array.isArray(res) ? false : Boolean(res?.isIncomplete);
    const items: LspCompletionItem[] = rawItems.slice(0, 80).map((it) => ({
      label: it.label,
      kind: mapLspCompletionKind(it.kind),
      ...(it.detail ? { detail: it.detail } : {}),
      ...(typeof it.documentation === "string" ? { documentation: it.documentation } : {}),
      ...(it.insertText ? { insertText: it.insertText } : {}),
      ...(it.sortText ? { sortText: it.sortText } : {}),
    }));
    return { items, isIncomplete, source: def.id, serverAvailable: true };
  } catch {
    return { items: [], isIncomplete: false, source: def.id, serverAvailable: true };
  }
}

export async function lspSymbols(
  workspaceRoot: string,
  relPath: string,
  dirtyContent?: string,
): Promise<{ symbols: LspSymbolNode[]; source: string; serverAvailable: boolean }> {
  if (tsService.isTsSupportedFile(relPath)) {
    if (dirtyContent !== undefined) {
      tsService.updateBuffer(workspaceRoot, relPath, dirtyContent);
    }
    return {
      symbols: tsService.getWorkspaceFileSymbols(workspaceRoot, relPath),
      source: "ts",
      serverAvailable: true,
    };
  }
  const def = findServerDefForFile(relPath);
  if (!def) return { symbols: [], source: "none", serverAvailable: false };
  const client = await getOrStartStdioClient(workspaceRoot, def);
  if (!client) return { symbols: [], source: def.id, serverAvailable: false };
  const doc = await syncStdioDocument(client, relPath, dirtyContent);
  if (!doc) return { symbols: [], source: def.id, serverAvailable: true };

  try {
    const res = await sendRequest(client, "textDocument/documentSymbol", {
      textDocument: { uri: doc.uri },
    });
    return {
      symbols: normalizeLspSymbols(res),
      source: def.id,
      serverAvailable: true,
    };
  } catch {
    return { symbols: [], source: def.id, serverAvailable: true };
  }
}

export function getLspStatus(workspaceRoot: string): LspServerStatus[] {
  const pool = getClientPool();
  const statuses: LspServerStatus[] = [
    {
      id: "typescript",
      languages: ["typescript", "javascript", "tsx", "jsx"],
      extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
      available: true,
      running: true,
      source: "embedded",
    },
  ];

  for (const def of LSP_SERVER_DEFINITIONS) {
    let resolvedCmd: string | null = null;
    for (const c of def.candidates) {
      const hit = resolveExecutableOnPath(c.command);
      if (hit) {
        resolvedCmd = hit;
        break;
      }
    }
    const client = pool.get(poolKey(workspaceRoot, def.id));
    statuses.push({
      id: def.id,
      languages: def.languages,
      extensions: def.extensions,
      available: Boolean(resolvedCmd),
      running: Boolean(client && client.initialized && !client.disposed),
      source: "stdio",
      ...(resolvedCmd ? { command: resolvedCmd } : {}),
      ...(client?.lastError ? { lastError: client.lastError } : {}),
    });
  }

  return statuses;
}

async function terminateLspClient(client: StdioLspClient, reason: string): Promise<void> {
  const wasInitialized = client.initialized;
  client.disposed = true;
  client.initialized = false;
  client.readBuffer = Buffer.alloc(0);
  rejectAllPending(client, reason);
  const proc = client.proc;
  client.proc = null;
  if (!proc) return;
  if (proc.exitCode !== null || proc.killed) return;

  if (wasInitialized && proc.stdin.writable) {
    try {
      proc.stdin.write(
        encodeLspFrame({ jsonrpc: "2.0", id: client.nextId++, method: "shutdown", params: null }),
      );
      proc.stdin.write(encodeLspFrame({ jsonrpc: "2.0", method: "exit", params: null }));
      proc.stdin.end();
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      proc.once("exit", done);
      const timer = setTimeout(done, 150);
      if (typeof timer.unref === "function") timer.unref();
    });
  }

  try {
    if (proc.exitCode === null && !proc.killed) {
      proc.kill();
    }
  } catch {
    /* ignore */
  }
}

export async function disposeAllLspClients(): Promise<void> {
  const pool = getClientPool();
  const clients = Array.from(pool.values());
  pool.clear();
  await Promise.allSettled(clients.map((c) => terminateLspClient(c, "LSP pool shutting down")));
}

if (typeof process !== "undefined" && !g.__hermosLspHooksRegistered) {
  g.__hermosLspHooksRegistered = true;
  const shutdownLsp = () => {
    void disposeAllLspClients();
  };
  process.once("SIGINT", shutdownLsp);
  process.once("SIGTERM", shutdownLsp);
  process.once("beforeExit", shutdownLsp);
}

export async function disposeWorkspaceLsp(workspaceRoot: string): Promise<void> {
  tsService.disposeTsService(workspaceRoot);
  const pool = getClientPool();
  const rootPrefix = `${process.platform === "win32" ? path.resolve(workspaceRoot).toLowerCase() : path.resolve(workspaceRoot)}::`;

  const targets: StdioLspClient[] = [];
  for (const [key, client] of Array.from(pool.entries())) {
    if (!key.startsWith(rootPrefix)) continue;
    pool.delete(key);
    targets.push(client);
  }
  await Promise.allSettled(targets.map((c) => terminateLspClient(c, "LSP workspace disposed")));
}
