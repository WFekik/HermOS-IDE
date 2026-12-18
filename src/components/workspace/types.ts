"use client";

/**
 * Workspace panel — shared types, query keys, and typed API helpers.
 *
 * These helpers wrap the workspace REST endpoints (all relative paths, all
 * cookie-authenticated). The standard envelope is unwrapped here so callers
 * receive the inner payload directly. `ApiRequestError` is re-thrown for the
 * caller to handle.
 */

import { apiGet, apiPost, apiDelete, ApiRequestError } from "@/lib/api-client";
import { fetchWithInstanceToken } from "@/lib/instance-token";
import { getDefaultShell, type PlatformShell } from "@/lib/platform";
import type { TerminalResponse } from "@/lib/types";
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
} from "@/lib/lsp/types";

export type {
  LspCompletionItem,
  LspCompletionsResult,
  LspDiagnostic,
  LspHoverResult,
  LspLocation,
  LspRange,
  LspServerStatus,
  LspSeverity,
  LspSymbolNode,
};

// Types — mirror the server-side contract from src/lib/workspace.ts

export interface FileNode {
  name: string;
  path: string; // path relative to workspace root
  type: "file" | "dir";
  size?: number;
  children?: FileNode[];
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  rootDir?: string;
  isActive: boolean;
}

export interface WorkspaceFile {
  path: string;
  content: string;
  size: number;
  /**
   * Set to true when the backend truncated a large file's content (the
   * default GET returns only the first 500 lines for files >500 lines).
   * When true, `totalLines` indicates the full file's line count.
   */
  truncated?: boolean;
  /** Total line count of the underlying file (set when truncated or range-read). */
  totalLines?: number;
  /** First line of the returned range (1-based, inclusive). Set on range reads. */
  startLine?: number;
  /** Last line of the returned range (1-based, inclusive). Set on range reads. */
  endLine?: number;
  /** True when the backend detected binary content. Never editable. */
  isBinary?: boolean;
  /** True when the backend classified the binary file as an image/media asset. */
  isImage?: boolean;
  /** MIME type reported for image/media files. */
  mimeType?: string;
  /** Content SHA-256 hash & mtime returned by backend for optimistic concurrency. */
  hash?: string;
  mtimeMs?: number;
}

export interface CommandResult extends TerminalResponse {
  cwd: string;
}

// Query keys

export const workspaceKeys = {
  all: ["workspace"] as const,
  info: ["workspace", "info"] as const,
  tree: ["workspace", "tree"] as const,
  list: ["workspace", "list"] as const,
  /** Default file-content query (no range). */
  file: (path: string) => ["workspace", "file", path] as const,
  /** Full-file paged load (bypasses the 500KB auto-page slice). */
  fileFull: (path: string) => ["workspace", "file-full", path] as const,
  /** Range-read query for a file (startLine/endLine inclusive, 1-based). */
  fileRange: (path: string, start: number, end: number) =>
    ["workspace", "file-range", path, start, end] as const,
  lspDiagnostics: (path?: string) =>
    ["workspace", "lsp-diagnostics", path ?? "__all__"] as const,
  lspStatus: ["workspace", "lsp-status"] as const,
};

/* ------------------------------------------------------------------ *
 * Format-file helpers (POST /api/workspace/format)
 * ------------------------------------------------------------------ */

/** File extensions supported by the lightweight formatter. */
const FORMATTABLE_EXTS = new Set([
  ".json",
  ".jsonc",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".css",
  ".scss",
  ".less",
  ".html",
  ".md",
  ".mdx",
  ".yaml",
  ".yml",
  ".rs",
  ".py",
  ".pyi",
  ".go",
]);

/** Return true if the path's extension is supported by the formatter. */
export function isFormattablePath(path: string): boolean {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return false;
  return FORMATTABLE_EXTS.has(lower.slice(dot));
}

/** Shape returned by POST /api/workspace/format when changes are proposed. */
export interface FormatResult {
  ok: boolean;
  path: string;
  unchanged?: boolean;
  oldContent?: string;
  newContent?: string;
  diff?: Array<{ type: string; oldNo: number | null; newNo: number | null; text: string }>;
  error?: string;
  detail?: string;
}

/** Run the formatter for the given path. Does NOT write to disk. */
export async function formatFile(path: string): Promise<FormatResult> {
  return apiPost<FormatResult>("/api/workspace/format", { path }, { timeoutMs: 5 * 60_000 });
}

// API helpers

interface InfoResponse {
  workspace: WorkspaceInfo | null;
}
interface OpenResponse {
  workspace: WorkspaceInfo;
}
interface ListResponse {
  workspaces: WorkspaceInfo[];
}
interface TreeResponse {
  workspace: Pick<WorkspaceInfo, "id" | "name">;
  tree: FileNode[];
}
interface FileResponse {
  file: WorkspaceFile;
}
export interface WriteResponse {
  path: string;
  bytes?: number;
  hash?: string;
  mtimeMs?: number;
}
interface CreateResponse {
  path: string;
  bytes?: number;
}
interface DeleteResponse {
  path: string;
}
interface RenameResponse {
  from: string;
  to: string;
}
type CommandResponse = CommandResult;

export async function fetchWorkspaceInfo(): Promise<WorkspaceInfo | null> {
  const res = await apiGet<InfoResponse>("/api/workspace");
  return res.workspace ?? null;
}

export async function openWorkspace(name: string): Promise<WorkspaceInfo> {
  const res = await apiPost<OpenResponse>("/api/workspace", {
    action: "open",
    name,
  });
  return res.workspace;
}

export async function listWorkspaces(): Promise<WorkspaceInfo[]> {
  const res = await apiPost<ListResponse>("/api/workspace", {
    action: "list",
  });
  return res.workspaces ?? [];
}

export async function closeWorkspace(): Promise<void> {
  await apiPost<{ ok: true }>("/api/workspace", { action: "close" });
}

export async function fetchTree(): Promise<{
  workspace: Pick<WorkspaceInfo, "id" | "name">;
  tree: FileNode[];
}> {
  return apiGet<TreeResponse>("/api/workspace/tree", { timeoutMs: 5 * 60_000 });
}

export async function fetchFile(path: string): Promise<WorkspaceFile> {
  const res = await apiGet<FileResponse>("/api/workspace/file", {
    query: { path },
    timeoutMs: 5 * 60_000,
  });
  return res.file;
}

/**
 * Read an inclusive 1-based line range from a file. Returns the slice
 * plus `totalLines` and the actual `startLine`/`endLine` returned (which
 * may differ from the request after server-side clamping to the file
 * bounds and the 1000-line cap).
 */
export async function fetchFileRange(
  path: string,
  start: number,
  end: number,
): Promise<WorkspaceFile> {
  const res = await apiGet<FileResponse>("/api/workspace/file", {
    query: { path, start, end },
    timeoutMs: 5 * 60_000,
  });
  return res.file;
}

const FULL_FILE_CHUNK_LINES = 1000;
const FULL_FILE_MAX_CHUNKS = 100;

/**
 * Load a complete multi-page text file by stitching 1000-line `/api/workspace/file`
 * range chunks sequentially so large (>500KB) files are loaded cleanly in full.
 */
export async function fetchFullFile(
  path: string,
  totalLinesHint?: number,
): Promise<WorkspaceFile> {
  const first = await fetchFileRange(path, 1, FULL_FILE_CHUNK_LINES);
  const total = first.totalLines ?? totalLinesHint ?? first.endLine ?? 0;
  let lastEnd = first.endLine ?? (first.content ? first.content.split("\n").length : 0);
  if (!total || lastEnd >= total || first.isBinary) {
    return {
      ...first,
      startLine: 1,
      endLine: lastEnd || total,
      totalLines: total || lastEnd,
      truncated: false,
    };
  }

  const chunks: string[] = [first.content];
  let hash = first.hash;
  let mtimeMs = first.mtimeMs;
  let count = 1;

  while (lastEnd < total && count < FULL_FILE_MAX_CHUNKS) {
    const nextStart = lastEnd + 1;
    const nextEnd = Math.min(total, nextStart + FULL_FILE_CHUNK_LINES - 1);
    const page = await fetchFileRange(path, nextStart, nextEnd);
    const pageEnd = page.endLine ?? nextEnd;
    if (pageEnd <= lastEnd) break;
    chunks.push(page.content);
    lastEnd = pageEnd;
    if (page.hash) hash = page.hash;
    if (page.mtimeMs !== undefined) mtimeMs = page.mtimeMs;
    count++;
  }

  return {
    ...first,
    content: chunks.join("\n"),
    startLine: 1,
    endLine: lastEnd,
    totalLines: total,
    truncated: lastEnd < total,
    hash,
    mtimeMs,
  };
}

export interface SaveFileOptions {
  expectedHash?: string;
  expectedMtimeMs?: number;
}

export async function putFile(
  path: string,
  content: string,
  opts?: SaveFileOptions,
): Promise<WriteResponse> {
  const body: Record<string, unknown> = { path, content };
  if (opts?.expectedHash !== undefined) body.expectedHash = opts.expectedHash;
  if (opts?.expectedMtimeMs !== undefined) body.expectedMtimeMs = opts.expectedMtimeMs;

  const res = await fetchWithInstanceToken("/api/workspace/file", {
    method: "PUT",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    credentials: "include",
  });
  const text = await res.text();
  let json: unknown = undefined;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      throw new ApiRequestError(
        `Invalid JSON response: ${text.slice(0, 200)}`,
        undefined,
        res.status,
      );
    }
  }
  if (
    json &&
    typeof json === "object" &&
    "error" in json &&
    typeof (json as { error: unknown }).error === "string"
  ) {
    const e = json as { error: string; code?: string; details?: unknown };
    throw new ApiRequestError(e.error, e.code, res.status, e.details);
  }
  if (!res.ok) {
    throw new ApiRequestError(
      `HTTP ${res.status} ${res.statusText}`.trim(),
      undefined,
      res.status,
      json,
    );
  }
  const envelope = json as { file?: WriteResponse } & WriteResponse;
  return envelope?.file ?? envelope;
}

export async function autosaveFile(
  path: string,
  content: string,
  opts?: SaveFileOptions,
): Promise<WriteResponse> {
  const body: Record<string, unknown> = { path, content };
  if (opts?.expectedHash !== undefined) body.expectedHash = opts.expectedHash;
  if (opts?.expectedMtimeMs !== undefined) body.expectedMtimeMs = opts.expectedMtimeMs;
  return apiPost<WriteResponse>("/api/workspace/autosave", body);
}

export async function createFile(
  path: string,
  type: "file" | "dir",
  content?: string,
): Promise<CreateResponse> {
  return apiPost<CreateResponse>("/api/workspace/file", { path, type, content });
}

export async function deleteFile(path: string): Promise<DeleteResponse> {
  // api-client's apiDelete doesn't accept a query string, so build the URL
  // manually. The endpoint reads `path` from the search params.
  const url = `/api/workspace/file?path=${encodeURIComponent(path)}`;
  return apiDelete<DeleteResponse>(url);
}

export async function renamePath(
  from: string,
  to: string,
  opts?: { overwrite?: boolean },
): Promise<RenameResponse> {
  return apiPost<RenameResponse>("/api/workspace/rename", { from, to, overwrite: opts?.overwrite ?? false });
}

export async function runCommand(
  command: string,
  opts?: { signal?: AbortSignal; shell?: PlatformShell; cwd?: string },
): Promise<CommandResponse> {
  const res = await apiPost<TerminalResponse>(
    "/api/terminal/run",
    { command, shell: opts?.shell ?? getDefaultShell() },
    { timeoutMs: 10 * 60_000, signal: opts?.signal },
  );
  return {
    ...res,
    cwd: opts?.cwd ?? "",
  };
}

// LSP client helpers

export interface LspDiagnosticsResponse {
  diagnostics: LspDiagnostic[];
  truncated: boolean;
  source: string;
  serverAvailable: boolean;
  path: string | null;
}

export async function fetchLspDiagnostics(path?: string): Promise<LspDiagnosticsResponse> {
  return apiGet<LspDiagnosticsResponse>("/api/lsp/diagnostics", {
    query: path ? { path } : undefined,
  });
}

export async function syncLspDiagnostics(
  path: string,
  content?: string,
  opts?: { signal?: AbortSignal },
): Promise<LspDiagnosticsResponse> {
  return apiPost<LspDiagnosticsResponse>(
    "/api/lsp/diagnostics",
    content !== undefined ? { path, content } : { path },
    { signal: opts?.signal },
  );
}

export async function clearLspBuffer(path: string): Promise<void> {
  await apiDelete(`/api/lsp/diagnostics?path=${encodeURIComponent(path)}`);
}

export async function fetchLspHover(
  path: string,
  line: number,
  col: number,
  content?: string,
  opts?: { signal?: AbortSignal },
): Promise<{ hover: LspHoverResult | null; source: string; serverAvailable: boolean }> {
  return apiPost("/api/lsp/hover", { path, line, col, content }, { signal: opts?.signal });
}

export async function fetchLspDefinition(
  path: string,
  line: number,
  col: number,
  content?: string,
): Promise<{ locations: LspLocation[]; source: string; serverAvailable: boolean }> {
  return apiPost("/api/lsp/definition", { path, line, col, content });
}

export async function fetchLspReferences(
  path: string,
  line: number,
  col: number,
  content?: string,
): Promise<{ locations: LspLocation[]; source: string; serverAvailable: boolean }> {
  return apiPost("/api/lsp/references", { path, line, col, content });
}

export async function fetchLspCompletions(
  path: string,
  line: number,
  col: number,
  triggerCharacter?: string,
  content?: string,
  opts?: { signal?: AbortSignal },
): Promise<LspCompletionsResult & { source: string; serverAvailable: boolean }> {
  return apiPost(
    "/api/lsp/completions",
    { path, line, col, triggerCharacter, content },
    { signal: opts?.signal },
  );
}

export async function fetchLspStatus(): Promise<{ servers: LspServerStatus[] }> {
  return apiGet<{ servers: LspServerStatus[] }>("/api/lsp/status");
}

// UI helpers

/** Map a file path to a Prism language identifier for syntax highlighting. */
export function langFromPath(path: string): string {
  const name = path.split("/").pop() ?? path;
  const lower = name.toLowerCase();
  if (lower === "package.json" || lower.endsWith(".json")) return "json";
  if (lower.endsWith(".ts")) return "typescript";
  if (lower.endsWith(".tsx")) return "tsx";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs"))
    return "javascript";
  if (lower.endsWith(".jsx")) return "jsx";
  if (lower.endsWith(".css")) return "css";
  if (lower.endsWith(".scss")) return "scss";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "markup";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".sh") || lower.endsWith(".bash")) return "bash";
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "yaml";
  if (lower.endsWith(".xml")) return "markup";
  if (lower.endsWith(".sql")) return "sql";
  if (lower === "dockerfile") return "docker";
  if (lower === ".gitignore" || lower === ".env") return "bash";
  return "text";
}

/** Format a byte count as a human-readable string. */
export function formatBytes(bytes: number | undefined | null): string {
  if (bytes === undefined || bytes === null || Number.isNaN(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Return the final path segment. */
export function baseName(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Return the parent directory path (workspace-relative). */
export function dirName(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 1) return "";
  return parts.slice(0, -1).join("/");
}

/** Join a directory and a name into a workspace-relative path. */
export function joinPath(dir: string, name: string): string {
  const clean = (s: string) => s.replace(/^\/+|\/+$/g, "");
  const d = clean(dir);
  const n = clean(name);
  if (!d) return n;
  return `${d}/${n}`;
}

const WIN_RESERVED = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

/**
 * Validate a single file/dir name (no separators). Returns an error message
 * or null when valid. Explicit rejection — never silently rewrite the name.
 */
export function validateFileName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return "Name cannot be empty.";
  if (trimmed.length > 255) return "Name is too long (max 255 characters).";
  if (trimmed.includes("/") || trimmed.includes("\\")) return "Name cannot contain path separators.";
  if (trimmed.includes("\u0000")) return "Name cannot contain NUL bytes.";
  if (/[<>:\"|?*]/.test(trimmed)) return "Name cannot contain < > : \" | ? *.";
  if (/[\x00-\x1f]/.test(trimmed)) return "Name cannot contain control characters.";
  if (trimmed === "." || trimmed === "..") return "Name cannot be . or ..";
  // Leading dots are legitimate (dotfiles: .gitignore, .env). Only a leading
  // space or a trailing dot/space is rejected (trailing is illegal on Windows).
  if (/^[ ]|[. ]$/.test(trimmed)) return "Name cannot start with a space or end with a dot or space.";
  if (WIN_RESERVED.has(trimmed.toLowerCase().replace(/\.[^.]*$/, ""))) {
    return "Name is reserved on Windows.";
  }
  return null;
}

/**
 * True when content is the backend binary placeholder
 * (`(binary file: N bytes — cannot be displayed as text)`). Full-format
 * match so a legitimate text file starting with those words still edits.
 */
export function isBinaryPlaceholder(content: string): boolean {
  return /^\(binary file: \d+ bytes — cannot be displayed as text\)$/.test(content);
}
