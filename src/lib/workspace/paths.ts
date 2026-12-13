/**
 * Workspace path confinement — the lowest workspace layer.
 * Name validation, traversal/symlink-safe path resolution, root-dir
 * caches, and the shared ensureDir helper used by sibling modules.
 */
import path from "path";
import fs from "fs/promises";
import { existsSync, realpathSync } from "fs";
import { db } from "@/lib/db";
import { WORKSPACES_ROOT, safeUserId } from "@/lib/paths";

export function userRoot(userId: string): string {
  // Fallback path under the persistent workspaces root (used when a
  // workspace has no rootDir set). Normal workspaces (from-folder) store
  // their real path directly.
  return path.join(WORKSPACES_ROOT, safeUserId(userId));
}

const WS_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export function assertValidWsName(wsName: string): string {
  if (typeof wsName !== "string" || !WS_NAME_RE.test(wsName)) {
    throw new Error("Invalid workspace name.");
  }
  return wsName;
}

/**
 * Traversal check for resolution paths (safePath, readTree, resolveRootDir).
 * Strict `assertValidWsName` governs creation (open/rename/from-folder), but
 * workspaces created before sanitization may legitimately contain spaces or
 * parens (e.g. "my project", "proj-2"). Those must keep resolving — only
 * path separators and ".." segments can escape the user root, so only those
 * are rejected here.
 */
export function isSafeWsName(wsName: string): boolean {
  if (typeof wsName !== "string" || wsName.length === 0 || wsName.length > 64) return false;
  if (wsName.includes("/") || wsName.includes("\\")) return false;
  if (wsName.split("/").some((s) => s === "..")) return false;
  if (wsName === "." || wsName === "..") return false;
  return true;
}

export function sanitizeWsName(name: string): string {
  const clean = (name || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .slice(0, 64);
  if (!clean || !WS_NAME_RE.test(clean)) throw new Error("Invalid workspace name.");
  return clean;
}

export const rootDirCache = new Map<string, string>();

/** Resolve a workspace's actual rootDir from the DB (cached). */
export async function resolveRootDir(userId: string, wsName: string): Promise<string> {
  if (!isSafeWsName(wsName)) throw new Error("Invalid workspace name.");
  const key = `${userId}:${wsName}`;
  const cached = rootDirCache.get(key);
  if (cached && existsSync(cached)) return cached;
  // Stale entry — evict and re-query
  rootDirCache.delete(key);
  try {
    const ws = await db.workspace.findFirst({
      where: { userId, name: wsName },
    });
    if (ws?.rootDir && existsSync(ws.rootDir)) {
      rootDirCache.set(key, ws.rootDir);
      return ws.rootDir;
    }
  } catch { /* fall through */ }
  // Don't cache the fallback — it would pin a stale path if the real
  // rootDir is later restored.
  return path.join(WORKSPACES_ROOT, safeUserId(userId), wsName);
}

/** Invalidate the rootDir cache for a workspace (e.g. after switching). */
export function invalidateRootDirCache(userId: string, wsName: string): void {
  rootDirCache.delete(`${userId}:${wsName}`);
}

// resolveWs result cache (`userId:conversationId` -> WorkspaceInfo).
// Lives here (next to the data source) so workspace mutations can invalidate it;
// tools.ts consumes it via getCachedResolvedWs/setCachedResolvedWs.
// No TTL: entries are valid until an explicit invalidation below fires, so there
// is no time-based staleness window. Every mutation of the active pointer,

export function safePath(userId: string, wsName: string, rel: string, rootDir?: string): string | null {
  if (!isSafeWsName(wsName)) return null;
  const base = rootDir ?? rootDirCache.get(`${userId}:${wsName}`) ?? path.join(userRoot(userId), wsName);
  return safePathFromRoot(base, rel);
}

export function isSubpathOrEqual(target: string, base: string): boolean {
  if (!target || !base) return false;
  if (process.platform === "win32") {
    const t = target.toLowerCase();
    const b = base.toLowerCase();
    if (t === b) return true;
    const bSep = b.endsWith(path.sep) ? b : b + path.sep;
    return t.startsWith(bSep);
  }
  if (target === base) return true;
  const bSep = base.endsWith(path.sep) ? base : base + path.sep;
  return target.startsWith(bSep);
}

/**
 * Cache for `realpath(base)` to avoid a syscall on every file operation.
 * Company-grade tradeoff note:
 * - TTL 10s + 200-entry LRU-ish cap bounds memory and keeps the hot path fast.
 * - Residual TOCTOU: a symlink swap of the workspace root within the TTL
 *   window could bypass the realpath check. Accepted because (a) the attacker
 *   would already need local FS write access to the workspace parent, (b) every
 *   resolved path is still verified with `isSubpathOrEqual` on the logical
 *   path, and (c) the per-file `realpath(abs)` below is NOT cached, so only
 *   the base (which rarely changes) is cached. Call `clearRealBaseCache()`
 *   in tests or after workspace switches.
 */
const realBaseCache = new Map<string, { realBase: string | null; expires: number }>();
const REAL_BASE_TTL_MS = 10_000;
const MAX_REAL_BASE_CACHE_SIZE = 200;

function getCachedRealBase(base: string): string | null {
  const now = Date.now();
  const entry = realBaseCache.get(base);
  if (entry && entry.expires > now) {
    // Refresh LRU order: re-insert so oldest entries are evicted first.
    realBaseCache.delete(base);
    realBaseCache.set(base, entry);
    return entry.realBase;
  }
  if (entry) realBaseCache.delete(base);

  // Evict expired entries first, then oldest until under cap.
  if (realBaseCache.size >= MAX_REAL_BASE_CACHE_SIZE) {
    for (const [key, val] of realBaseCache.entries()) {
      if (val.expires <= now) realBaseCache.delete(key);
      if (realBaseCache.size < MAX_REAL_BASE_CACHE_SIZE) break;
    }
    while (realBaseCache.size >= MAX_REAL_BASE_CACHE_SIZE) {
      const oldest = realBaseCache.keys().next().value as string | undefined;
      if (!oldest) break;
      realBaseCache.delete(oldest);
    }
  }

  let real: string | null = null;
  try {
    if (existsSync(base)) {
      real = realpathSync(base);
    }
  } catch {
    real = null;
  }
  realBaseCache.set(base, { realBase: real, expires: now + REAL_BASE_TTL_MS });
  return real;
}

/** Test hook / workspace-switch hook: clear the realpath cache. */
export function clearRealBaseCache(): void {
  realBaseCache.clear();
}

/**
 * Shared symlink-aware containment check — single source of truth for
 * `safePathFromRoot` and `resolveAgentPath` (tools.ts). Logical
 * `isSubpathOrEqual` plus realpath validation of the target (or nearest
 * existing ancestor for not-yet-created files). Prevents
 * `ws.rootDir/link → /etc` escapes where a logical prefix check alone is
 * symlink-blind. Fail-open only when the base itself is missing (mirrors
 * prior behavior; callers still re-validate via `safePath`).
 */
export function isAbsoluteInsideBase(abs: string, base: string): boolean {
  if (!isSubpathOrEqual(abs, base)) return false;
  try {
    const realBase = getCachedRealBase(base);
    if (!realBase) return true;
    if (existsSync(/* turbopackIgnore: true */ abs)) {
      const realAbs = realpathSync(/* turbopackIgnore: true */ abs);
      if (!isSubpathOrEqual(realAbs, realBase)) return false;
    } else {
      let checkDir = path.dirname(abs);
      while (!existsSync(checkDir) && checkDir !== base && path.dirname(checkDir) !== checkDir) {
        checkDir = path.dirname(checkDir);
      }
      if (existsSync(checkDir)) {
        const realCheck = realpathSync(checkDir);
        if (!isSubpathOrEqual(realCheck, realBase)) return false;
      }
    }
  } catch {
    /* ignore stat/permission failures — keep logical result */
  }
  return true;
}

const WIN32_ABSOLUTE_OR_UNC_RE = /^[a-zA-Z]:[\\/]|^\\\\[^\\]/;
const POSIX_SYSTEM_ROOTS_RE = /^\/(?:etc|var|usr|bin|sbin|home|root|opt|dev|proc|sys|tmp|private|Library|System|Users|Applications|Volumes|mnt|media|srv)(?:\/|$)/;
const LEADING_DOT_SLASH_RE = /^(\.\/)+/;
const LEADING_SLASH_RE = /^\/+/;
const TRAILING_SLASH_RE = /\/+$/;
const ALL_BACKSLASH_RE = /\\/g;
const WIN32_DOT_SPACE_RE = /^[. ]+$/;
const ALL_SPACE_RE = / /g;
const POSIX_DOT_ONLY_RE = /^\.+$/;

function isTraversalSegment(s: string): boolean {
  if (!s) return false;
  if (process.platform === "win32") {
    if (!WIN32_DOT_SPACE_RE.test(s)) return false;
    return s.replace(ALL_SPACE_RE, "").length >= 2;
  }
  return POSIX_DOT_ONLY_RE.test(s) && s.length >= 2;
}

/** Resolve a relative path against a known rootDir (for native folders / desktop mode). */
export function safePathFromRoot(rootDir: string, rel: string): string | null {
  if (!rootDir) return null;
  const base = path.resolve(rootDir);
  // Absolute inputs from resolveAgentPath (e.g. /home/.../truncation/... on Linux)
  // must be checked directly against base. Stripping the leading / and re-resolving
  // as relative would break POSIX (/home/... → home/... → /base/home/...).
  // If the absolute path is inside base, return it; otherwise treat leading slashes
  // as relative (so "/foo.ts" → "foo.ts" inside the workspace, as expected by tests).
  if (path.isAbsolute(rel)) {
    const abs = path.resolve(rel);
    if (isSubpathOrEqual(abs, base)) {
      // Logically inside: enforce symlink check fail-closed (do NOT fall
      // through to relative handling on realpath escape).
      if (!isAbsoluteInsideBase(abs, base)) return null;
      return abs;
    }
    // Windows drive-letter paths (C:\...) or UNC paths (\\server\...) outside base must be rejected.
    if (WIN32_ABSOLUTE_OR_UNC_RE.test(rel)) {
      return null;
    }
    // Reject real system root paths outside workspace base (POSIX and Windows POSIX-style).
    const posixNorm = (rel || "").replace(ALL_BACKSLASH_RE, "/");
    if (POSIX_SYSTEM_ROOTS_RE.test(posixNorm)) {
      return null;
    }
    if (existsSync(abs)) {
      return null;
    }
    // Not a drive letter or system root — e.g. "/foo.ts" should be treated as "foo.ts" inside the workspace
    rel = rel.replace(/^\/+/, "").replace(/^\\+/, "");
  }
  const normalizedRel = (rel || "").replace(ALL_BACKSLASH_RE, "/");
  // Strip leading ./ and / only — NOT leading .. (which must still be caught
  // by the includes("..") check below). The old regex /^[\.\/]+/ stripped
  // leading .. which defeated the traversal guard on Windows.
  const clean = normalizedRel.replace(LEADING_DOT_SLASH_RE, "").replace(LEADING_SLASH_RE, "").replace(TRAILING_SLASH_RE, "");
  // Reject dot-only or dot-space traversal segments (>= 2 dots) while preserving
  // legitimate filenames like `foo..bar.ts` across Windows and POSIX.
  const segments = clean.split("/");
  if (segments.some(isTraversalSegment)) return null;
  const abs = path.resolve(base, clean || ".");
  if (!isSubpathOrEqual(abs, base)) return null;

  // Symlink defense-in-depth: ensure realpath does not escape workspace base
  const realBase = getCachedRealBase(base);
  if (realBase) {
    try {
      if (existsSync(/* turbopackIgnore: true */ abs)) {
        const realAbs = realpathSync(/* turbopackIgnore: true */ abs);
        if (!isSubpathOrEqual(realAbs, realBase)) {
          return null;
        }
      } else {
        let checkDir = path.dirname(abs);
        while (!existsSync(checkDir) && checkDir !== base && path.dirname(checkDir) !== checkDir) {
          checkDir = path.dirname(checkDir);
        }
        if (existsSync(checkDir)) {
          const realCheck = realpathSync(checkDir);
          if (!isSubpathOrEqual(realCheck, realBase)) {
            return null;
          }
        }
      }
    } catch {
      /* ignore stat/permission failures */
    }
  }
  return abs;
}

export async function ensureDir(p: string): Promise<void> {
  await fs.mkdir(p, { recursive: true });
}

/** Locate an executable on PATH by candidate names (first existing wins). */
export function findExeOnPath(names: string[]): string | null {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}
