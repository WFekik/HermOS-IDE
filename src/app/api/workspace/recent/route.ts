import { NextRequest } from "next/server";
import path from "path";
import fs from "fs/promises";
import type { Dirent } from "fs";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import {
  getActiveWorkspace,
  ensureDefaultWorkspace,
  safePath,
} from "@/lib/workspace";
import {
  withErrorHandler,
  unauthorized, ok, apiError } from "@/app/api/_lib/helpers";

/**
 * GET /api/workspace/recent?limit=10
 *
 * Returns the most-recently-modified files in the user's active workspace,
 * sorted by mtime descending. The IDE uses this to populate a "Recent files"
 * section in the command palette and the workspace side panel — like VS
 * Code's "Recently Opened" list.
 *
 * Behaviour:
 *   1. requireUser (401 on no session).
 *   2. Resolve the active workspace (auto-provision a default if none).
 *   3. Walk the workspace tree (recursive, depth-bounded by directory
 *      structure), skipping the usual noise dirs (node_modules, .git,
 *      .next, dist, build, .turbo, .cache) and binary file extensions.
 *      For each file we stat it to read its mtime + size.
 *   4. Sort by mtime desc, take top `limit` (default 10, clamped to
 *      [1, 50]).
 *   5. Return `{ files: Array<{ path, name, size, mtime, extension }> }`.
 *      - `path` is workspace-relative (posix forward-slashes).
 *      - `mtime` is an ISO 8601 string.
 *      - `extension` is the lowercased extension WITHOUT the dot (e.g.
 *        "ts", "md", "" for files with no extension).
 *   6. Rate limit: 30/min/user.
 *
 * Security:
 *   - Auth required.
 *   - The walk is rooted at the user's active workspace root (resolved via
 *     `getActiveWorkspace`); we never accept an arbitrary path argument.
 *   - Directory traversal cannot escape the workspace: we walk only the
 *     real filesystem tree rooted at the workspace, so there's no
 *     user-supplied relative path to validate. The `safePath` import is
 *     used to re-resolve each discovered absolute path back to a
 *     workspace-relative posix path (defensive — it would reject any
 *     path that somehow escaped, which shouldn't be possible from the
 *     recursive walk).
 *   - 50-file / 5MB-per-file caps bound the response size.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs"; // required for fs.readdir with Dirent

// Directories we never descend into — they're either noise (deps, build
// artifacts) or expensive to scan. Matches the SKIP_DIRS set used by
// `grepWorkspace` in src/lib/workspace.ts.
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  ".turbo",
  ".cache",
  ".checkpoints",
]);

// Binary file extensions to skip — same list as
// `BINARY_EXTS` in src/lib/workspace.ts (kept in sync manually since this
// route lives in its own module). We don't want to surface 100 MB of
// compiled artifacts in the recent list.
const BINARY_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "bmp", "ico", "webp", "tiff", "tif", "svgz",
  "mp3", "mp4", "wav", "avi", "mov", "mkv", "flv", "webm", "ogg", "aac",
  "pdf", "zip", "tar", "gz", "tgz", "rar", "7z", "bz2", "xz", "zst",
  "exe", "dll", "so", "bin", "dylib", "o", "a",
  "class", "jar", "war", "ear",
  "db", "sqlite", "sqlite3",
  "woff", "woff2", "ttf", "otf", "eot",
  "node", "wasm", "pyc", "pyo",
  "lockb",
]);

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MIN_LIMIT = 1;
// Hard ceiling on how many files we stat during the walk. Prevents a
// workspace with 100k files from blowing up the request — once we've
// gathered this many candidates we sort + slice from the in-memory set.
// 5000 is plenty for any realistic workspace.
const MAX_FILES_WALKED = 5000;
// Single-file size cap: skip files larger than this in the recent list
// (they're almost always build artifacts / data files the user doesn't
// want to "open" anyway).
const MAX_FILE_SIZE = 5_000_000;

interface RecentFile {
  path: string;
  name: string;
  size: number;
  mtime: string;
  extension: string;
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot === -1) return "";
  return name.slice(dot + 1).toLowerCase();
}

function toRel(rootDir: string, abs: string): string | null {
  // Convert an absolute path inside the workspace to a posix-style
  // workspace-relative path. Returns null if the path escapes the root.
  const rel = path.relative(rootDir, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

/**
 * Walk the workspace tree (DFS) collecting file entries with their mtimes.
 * Stops early once we've gathered MAX_FILES_WALKED candidates.
 */
async function walkForRecent(rootDir: string): Promise<RecentFile[]> {
  const out: RecentFile[] = [];
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    if (out.length >= MAX_FILES_WALKED) break;
    const dir = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // permission error or vanished — skip silently
    }
    for (const entry of entries) {
      if (out.length >= MAX_FILES_WALKED) break;
      const childAbs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(childAbs);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = fileExtension(entry.name);
      if (BINARY_EXTS.has(ext)) continue;
      let stat;
      try {
        stat = await fs.stat(childAbs);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_FILE_SIZE) continue;
      const rel = toRel(rootDir, childAbs);
      if (rel === null) continue; // defensive — shouldn't happen
      out.push({
        path: rel,
        name: entry.name,
        size: stat.size,
        mtime: stat.mtime.toISOString(),
        extension: ext,
      });
    }
  }
  return out;
}

export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  // 30/min/user — the recent list is read on IDE startup + workspace switch
  // + manual refresh; this is plenty of headroom without being a DoS vector.
  const limited = await withRateLimit(req, `ws-recent:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  const url = new URL(req.url);
  const limitRaw = url.searchParams.get("limit");
  let limit = DEFAULT_LIMIT;
  if (limitRaw !== null) {
    const n = Number.parseInt(limitRaw, 10);
    if (Number.isFinite(n)) {
      limit = Math.max(MIN_LIMIT, Math.min(MAX_LIMIT, n));
    }
  }

  // Resolve the active workspace (auto-provision a default if the user
  // doesn't have one yet — same pattern as the other /api/workspace/*
  // endpoints).
  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);

  // Defensive: confirm the workspace root resolves to a path inside the
  // user's workspaces directory. `safePath` returns null if the path
  // escapes the workspace root.
  const rootAbs = safePath(user.id, ws.name, ".", ws.rootDir);
  if (!rootAbs) {
    return apiError("Workspace root could not be resolved.", 500);
  }

  const all = await walkForRecent(rootAbs);

  // Sort by mtime descending (newest first), break ties by path ascending.
  all.sort((a, b) => {
    if (a.mtime < b.mtime) return 1;
    if (a.mtime > b.mtime) return -1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  const files = all.slice(0, limit);
  return ok({ files });
});
