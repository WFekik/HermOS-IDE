/** Directory tree enumeration and glob matching for workspaces. */
import path from "path";
import fs from "fs/promises";
import { existsSync } from "fs";
import { createHash } from "crypto";
import { isSafeWsName, safePath, userRoot } from "./paths";

export interface FileNode {
  name: string;
  path: string; // path relative to workspace root
  type: "file" | "dir";
  size?: number;
  children?: FileNode[];
}

export async function readTree(
  userId: string,
  wsName: string,
  maxDepth = 6,
  rootDir?: string,
): Promise<FileNode[]> {
  if (!isSafeWsName(wsName)) return [];
  const clampedDepth = Math.max(0, Math.min(8, Number.isFinite(maxDepth) ? Math.floor(maxDepth) : 6));
  const base = rootDir ?? path.join(userRoot(userId), wsName);
  if (!existsSync(base)) return [];
  const state = { count: 0 };
  return readTreeRec(base, base, "", 0, clampedDepth, state, false);
}

const MAX_TREE_NODES = 50_000;
const MAX_HEAVY_DIR_CHILDREN = 500;

export const HEAVY_TREE_DIRS = new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  ".checkpoints",
  ".worktrees",
  ".next",
  ".next-build",
  "dist",
  "build",
  "out",
  ".output",
  ".turbo",
  ".cache",
  ".parcel-cache",
  "coverage",
  ".coverage",
  ".nyc_output",
  ".eslintcache",
  "vendor",
  "target",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".venv",
  "venv",
  "env",
  ".tox",
  ".nox",
  ".gradle",
  ".m2",
  "CMakeFiles",
  "cmake-build-debug",
  "cmake-build-release",
  "tmp",
  "temp",
]);

// Generic names like `build/`, `out/`, `env/`, `tmp/`, `temp/` are often legitimate source
// folders inside `src/build` or `packages/app/env`, so treat them as heavy only at depth 0.
export const ROOT_ONLY_HEAVY_DIRS = new Set(["build", "out", "env", "tmp", "temp"]);

export function isHeavyTreeDir(name: string, parentRel: string): boolean {
  if (!HEAVY_TREE_DIRS.has(name)) return false;
  if (ROOT_ONLY_HEAVY_DIRS.has(name) && parentRel !== "") return false;
  return true;
}

async function readTreeRec(
  base: string,
  abs: string,
  rel: string,
  depth: number,
  maxDepth: number,
  state: { count: number },
  insideHeavy = false,
): Promise<FileNode[]> {
  if (depth > maxDepth || state.count >= MAX_TREE_NODES) return [];
  const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => []);
  const nodes: FileNode[] = [];
  const pendingDirs: Array<{ name: string; abs: string; rel: string }> = [];
  const pendingFiles: Array<{ name: string; abs: string; rel: string }> = [];

  const maxEntries = insideHeavy ? MAX_HEAVY_DIR_CHILDREN : MAX_TREE_NODES;

  for (const e of entries) {
    if (state.count >= MAX_TREE_NODES) break;
    if (nodes.length + pendingDirs.length + pendingFiles.length >= maxEntries) break;

    state.count++;
    const childAbs = path.join(abs, e.name);
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      pendingDirs.push({ name: e.name, abs: childAbs, rel: childRel });
    } else if (e.isFile()) {
      pendingFiles.push({ name: e.name, abs: childAbs, rel: childRel });
    }
  }

  for (const d of pendingDirs) {
    const isHeavy = isHeavyTreeDir(d.name, rel);
    // Recurse into directory only if within depth limit and not already inside a heavy directory.
    // Heavy directories list immediate children but do not deep-recurse grandchildren.
    const shouldRecurse = depth < maxDepth && !insideHeavy && state.count < MAX_TREE_NODES;
    const children = shouldRecurse
      ? await readTreeRec(base, d.abs, d.rel, depth + 1, maxDepth, state, isHeavy)
      : undefined;

    nodes.push({
      name: d.name,
      path: d.rel,
      type: "dir",
      children,
    });
  }

  // True concurrency limiter: stat promises are created per chunk, so at most
  // 32 file stats are ever in flight (no EMFILE burst on huge directories).
  if (pendingFiles.length > 0) {
    const fileNodes: FileNode[] = [];
    for (let i = 0; i < pendingFiles.length; i += 32) {
      const batch = await Promise.all(
        pendingFiles.slice(i, i + 32).map((f) =>
          fs.stat(f.abs).then((stat): FileNode => ({
            name: f.name,
            path: f.rel,
            type: "file" as const,
            size: stat.size,
          })).catch((): FileNode => ({
            name: f.name,
            path: f.rel,
            type: "file" as const,
          }))
        ),
      );
      fileNodes.push(...batch);
    }
    nodes.push(...fileNodes);
  }
  // dirs first, then files, alpha within.
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return nodes;
}

export async function readFileWs(
  userId: string,
  wsName: string,
  rel: string,
  maxBytes = 10_000_000,
  rootDir?: string,
): Promise<{
  path: string;
  content: string;
  size: number;
  isBinary?: boolean;
  isImage?: boolean;
  mimeType?: string;
  hash?: string;
  mtimeMs?: number;
}> {
  const abs = safePath(userId, wsName, rel, rootDir);
  if (!abs) throw new Error("Invalid path.");
  // Preserve ENOENT semantics for callers that distinguish "absent" (create)
  // from "unreadable" (must surface). The friendly message stays identical.
  const stat = await fs.stat(/* turbopackIgnore: true */ abs).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === "ENOENT") {
      const missing = new Error("File not found.") as NodeJS.ErrnoException;
      missing.code = "ENOENT";
      throw missing;
    }
    return null;
  });
  if (!stat || !stat.isFile()) throw new Error("File not found.");
  if (stat.size > maxBytes) {
    throw new Error(
      `File ${rel} is ${stat.size} bytes (limit ${maxBytes}). Use readFileRangeWs to read in chunks.`,
    );
  }
  const buf = await fs.readFile(/* turbopackIgnore: true */ abs);
  const ext = path.extname(rel).toLowerCase();
  const imageMimes: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".avif": "image/avif",
  };
  if (ext in imageMimes) {
    // Never inline the bytes here: results flow into persisted tool-call JSON
    // and API responses, and the UI re-fetches via /api/workspace/file?raw=true.
    return {
      path: rel,
      content: `[Image: ${path.basename(rel)} (${imageMimes[ext]}, ${stat.size} bytes)]`,
      size: stat.size,
      isBinary: true,
      isImage: true,
      mimeType: imageMimes[ext],
    };
  }
  const sample = buf.subarray(0, 8192);
  if (sample.includes(0)) {
    return {
      path: rel,
      content: `(binary file: ${stat.size} bytes — cannot be displayed as text)`,
      size: stat.size,
      isBinary: true,
    };
  }
  const content = buf.toString("utf8");
  const hash = createHash("sha256").update(buf).digest("hex");
  return { path: rel, content, size: stat.size, isBinary: false, hash, mtimeMs: stat.mtimeMs };
}

/**
 * Reads a 1-based inclusive line range (`startLine..endLine`) from a workspace file.
 * Automatically clamps range boundaries to total line bounds.
 */
export async function readFileRangeWs(
  userId: string,
  wsName: string,
  rel: string,
  startLine: number,
  endLine?: number,
  rootDir?: string,
): Promise<{
  path: string;
  content: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  size: number;
  truncated: boolean;
  hash?: string;
  mtimeMs?: number;
}> {
  const abs = safePath(userId, wsName, rel, rootDir);
  if (!abs) throw new Error("Invalid path.");
  const stat = await fs.stat(/* turbopackIgnore: true */ abs).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error("File not found.");

  // Guard: reject excessively large files to prevent memory exhaustion
  const MAX_RANGE_FILE = 10_000_000; // 10 MB
  if (stat.size > MAX_RANGE_FILE) {
    throw new Error(
      `File ${rel} is ${stat.size} bytes (limit ${MAX_RANGE_FILE} for range reads). Use a smaller file or read with an offset.`,
    );
  }

  let s = Math.max(1, Math.floor(startLine));
  let e = endLine !== undefined && Number.isFinite(endLine) ? Math.floor(endLine) : undefined;

  const buf = await fs.readFile(/* turbopackIgnore: true */ abs);
  const sample = buf.subarray(0, 8192);
  if (sample.includes(0)) {
    return {
      path: rel,
      content: `(binary file: ${stat.size} bytes — cannot be displayed as text)`,
      totalLines: 0,
      startLine: s,
      endLine: e ?? s,
      size: stat.size,
      truncated: false,
      mtimeMs: stat.mtimeMs,
    };
  }
  const hash = createHash("sha256").update(buf).digest("hex");
  const content = buf.toString("utf8");

  // Split into lines, dropping the trailing empty string produced by a
  // final newline (so "a\nb\nc\n" → 3 lines, not 4).
  let lines: string[];
  if (content === "") {
    lines = [];
  } else {
    lines = content.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
    if (content.endsWith("\n")) lines.pop();
  }
  const totalLines = lines.length;

  if (e === undefined) {
    e = totalLines;
  }
  if (e < s) e = s;

  if (s > totalLines) s = totalLines;
  if (e > totalLines) e = totalLines;

  const slice = s <= e ? lines.slice(s - 1, e).join("\n") : "";
  const truncated = s > 1 || e < totalLines;

  return {
    path: rel,
    content: slice,
    totalLines,
    startLine: s,
    endLine: e,
    size: stat.size,
    truncated,
    hash,
    mtimeMs: stat.mtimeMs,
  };
}

/**
 * Converts a glob pattern (`**`, `*`, `?`, `{a,b}`) into a case-insensitive RegExp.
 */
export function globToRegex(glob: string): RegExp {
  let regex = "^";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === "{") {
      const closeIdx = glob.indexOf("}", i);
      if (closeIdx > i + 1) {
        const body = glob.slice(i + 1, closeIdx);
        if (body.includes(",")) {
          const parts = body.split(",").map((p) =>
            p.trim().replace(/[.+^${}()|[\]\\]/g, "\\$&")
          );
          regex += "(?:" + parts.join("|") + ")";
          i = closeIdx + 1;
          continue;
        }
      }
    }
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**` — matches across segments.
        i += 2;
        if (glob[i] === "/") {
          // `**/` — zero or more path segments.
          regex += "(?:.*/)?";
          i++;
        } else {
          // `**` not followed by `/` — match anything (incl. separators).
          regex += ".*";
        }
      } else {
        // `*` — match within a single segment.
        regex += "[^/]*";
        i++;
      }
    } else if (c === "?") {
      regex += "[^/]";
      i++;
    } else if (/[.+^${}()|[\]\\]/.test(c)) {
      regex += "\\" + c;
      i++;
    } else if (c === "/") {
      regex += "/";
      i++;
    } else {
      regex += c;
      i++;
    }
  }
  regex += "$";
  return new RegExp(regex, "i");
}

/** Flatten a `FileNode[]` tree into a list of workspace-relative file paths. */
function flattenFileTree(nodes: FileNode[], prefix = ""): string[] {
  const out: string[] = [];
  const stack: Array<{ nodes: FileNode[]; prefix: string }> = [{ nodes, prefix }];

  while (stack.length > 0) {
    const top = stack.pop()!;
    for (let i = top.nodes.length - 1; i >= 0; i--) {
      const n = top.nodes[i];
      const p = top.prefix ? `${top.prefix}/${n.name}` : n.name;
      if (n.type === "file") {
        out.push(p);
      }
      if (n.children && n.children.length > 0) {
        stack.push({ nodes: n.children, prefix: p });
      }
    }
  }

  return out;
}

/**
 * Finds workspace files matching a glob pattern within an optional subdirectory scope.
 * Returns up to 1000 sorted workspace-relative matches.
 */
export async function globWs(
  userId: string,
  wsName: string,
  pattern: string,
  subPath?: string,
  rootDir?: string,
): Promise<{ matches: string[]; pattern: string; path: string; count: number }> {
  if (!pattern || typeof pattern !== "string") {
    throw new Error("glob pattern must be a non-empty string.");
  }
  // Resolve an optional sub-path to scope the search to (still confined to the
  // workspace root via safePath). Empty / "." means search the whole ws.
  let rootRel = "";
  if (subPath && subPath.trim() && subPath.trim() !== ".") {
    const clean = subPath.trim().replace(/^\.?\//, "").replace(/\/+$/, "");
    if (clean.includes("..")) throw new Error("Invalid path.");
    // Verify the resolved subpath is within the workspace.
    const resolved = safePath(userId, wsName, clean, rootDir);
    if (!resolved) throw new Error("Invalid path.");
    rootRel = clean;
  }

  const re = globToRegex(pattern);

  // Single-file target: `path` may point at a file (not just a directory).
  // Match the glob against the file's workspace-relative path.
  const targetAbs = safePath(userId, wsName, rootRel || ".", rootDir);
  const targetStat = targetAbs ? await fs.stat(/* turbopackIgnore: true */ targetAbs).catch(() => null) : null;
  if (targetStat?.isFile() && targetAbs) {
    const matchPath = path.basename(targetAbs);
    const matches = re.test(matchPath) ? [matchPath] : [];
    return { matches, pattern, path: matchPath, count: matches.length };
  }

  const tree = await readTree(userId, wsName, 8, rootDir);
  const allPaths = flattenFileTree(tree);

  // If subPath is set, narrow the candidate list to paths under rootRel/.
  const prefix = rootRel ? rootRel + "/" : "";
  const matches: string[] = [];
  for (const p of allPaths) {
    if (prefix) {
      if (p === rootRel) continue; // subPath itself is a dir, not a file
      if (!p.startsWith(prefix)) continue;
    }
    // Match against path relative to the subPath prefix (or the whole path).
    const testPath = prefix ? p.slice(prefix.length) : p;
    if (re.test(testPath)) {
      matches.push(p);
      if (matches.length >= 1000) break;
    }
  }
  matches.sort((a, b) => a.localeCompare(b));
  return {
    matches,
    pattern,
    path: rootRel || ".",
    count: matches.length,
  };
}
