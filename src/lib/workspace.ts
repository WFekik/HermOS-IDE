import path from "path";
import fs from "fs/promises";
import { existsSync, realpathSync, statSync, mkdirSync, readdirSync, unlinkSync } from "fs";
import { createHash, randomUUID } from "crypto";
import { spawn, execFile } from "child_process";
import { db } from "@/lib/db";
import type { TerminalResponse } from "@/lib/types";
import { WORKSPACES_ROOT, AGENT_TEMP_ROOT, safeUserId, ensureHermosTempDir } from "@/lib/paths";
import { TRUNCATION_DIR, truncationUserDir } from "@/lib/truncate";
import { getSandboxRunner } from "@/lib/sandbox";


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
  rootDir: string;
  isActive: boolean;
}

function userRoot(userId: string): string {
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

/** Per-user agent scratch dir (`<APP_DATA_DIR>/agent-temp/<userId>`), exposed via HERMOS_TEMP_DIR. */
export function agentTempDir(userId: string): string {
  return path.join(AGENT_TEMP_ROOT, safeUserId(userId));
}

const TEMP_FILE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
let lastTempSweep = 0;

function sweepAgentTemp(): void {
  const now = Date.now();
  if (now - lastTempSweep < 24 * 60 * 60 * 1000) return;
  lastTempSweep = now;
  try {
    const cutoff = now - TEMP_FILE_RETENTION_MS;
    for (const user of readdirSync(AGENT_TEMP_ROOT, { withFileTypes: true })) {
      if (!user.isDirectory()) continue;
      const dir = path.join(AGENT_TEMP_ROOT, user.name);
      for (const { name, isFile } of readdirSync(dir, { withFileTypes: true })) {
        if (!isFile) continue;
        try {
          if (statSync(path.join(dir, name)).mtimeMs < cutoff) unlinkSync(path.join(dir, name));
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

/** Ensure the per-user scratch dir exists; best-effort, never throws. */
export function ensureAgentTempDir(userId: string): string {
  const dir = agentTempDir(userId);
  try {
    if (!existsSync(/* turbopackIgnore: true */ dir)) {
      mkdirSync(/* turbopackIgnore: true */ dir, { recursive: true });
    }
  } catch {
    /* ignore */
  }
  sweepAgentTemp();
  return dir;
}

// Cache for workspace rootDir lookups (userId:wsName -> rootDir)
const rootDirCache = new Map<string, string>();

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
// workspace rows, or conversation->workspace links invalidates accordingly.
const resolvedWsCache = new Map<string, WorkspaceInfo>();
const RESOLVED_WS_CACHE_MAX = 200;

/** Cached resolveWs result, or null on miss. */
export function getCachedResolvedWs(userId: string, conversationId?: string): WorkspaceInfo | null {
  return resolvedWsCache.get(`${userId}:${conversationId ?? ""}`) ?? null;
}

/** Store a resolveWs result with single-oldest eviction at cap. */
export function setCachedResolvedWs(userId: string, conversationId: string | undefined, ws: WorkspaceInfo): void {
  if (!resolvedWsCache.has(`${userId}:${conversationId ?? ""}`) && resolvedWsCache.size >= RESOLVED_WS_CACHE_MAX) {
    const oldest = resolvedWsCache.keys().next();
    if (!oldest.done) resolvedWsCache.delete(oldest.value);
  }
  resolvedWsCache.set(`${userId}:${conversationId ?? ""}`, ws);
}

/**
 * Invalidate cached resolveWs results. Pass both ids for a targeted entry
 * (e.g. conversation workspace reassignment); userId alone drops all of that
 * user's entries (e.g. active-workspace switch); no args clears all (tests).
 */
export function invalidateResolvedWsCache(userId?: string, conversationId?: string): void {
  if (userId === undefined) {
    resolvedWsCache.clear();
    return;
  }
  if (conversationId !== undefined) {
    resolvedWsCache.delete(`${userId}:${conversationId}`);
    return;
  }
  const prefix = `${userId}:`;
  for (const key of Array.from(resolvedWsCache.keys())) {
    if (key.startsWith(prefix)) resolvedWsCache.delete(key);
  }
}

/** Resolve a relative path inside the workspace, rejecting traversal escapes. */
export function safePath(userId: string, wsName: string, rel: string, rootDir?: string): string | null {
  if (!isSafeWsName(wsName)) return null;
  const base = rootDir ?? rootDirCache.get(`${userId}:${wsName}`) ?? path.join(userRoot(userId), wsName);
  return safePathFromRoot(base, rel);
}

/** Check if target path is equal to or a child of base path (handles Windows drive casing & case-insensitivity). */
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

async function ensureDir(p: string): Promise<void> {
  await fs.mkdir(p, { recursive: true });
}

export async function openWorkspace(
  userId: string,
  name: string,
  rootDir?: string,
): Promise<WorkspaceInfo> {
  const cleanName = sanitizeWsName(name);
  if (rootDir !== undefined && (typeof rootDir !== "string" || !path.isAbsolute(rootDir))) {
    throw new Error("Invalid workspace rootDir.");
  }
  // Persistent default workspace under WORKSPACES_ROOT (NOT a temp dir) so
  // files survive restarts. The desktop app should use from-folder instead.
  const dir = rootDir ?? path.join(WORKSPACES_ROOT, safeUserId(userId), cleanName);
  // Ensure the workspace directory exists before anything tries to run
  // commands in it (parity with ensureDefaultWorkspace; a missing cwd makes
  // assertCwdInsideWorkspace throw at spawn time).
  await ensureDir(dir);
  const ws = await db.workspace.upsert({
    where: { userId_name: { userId, name: cleanName } },
    update: { isActive: true, rootDir: dir },
    create: { userId, name: cleanName, rootDir: dir, isActive: true },
  });
  await db.workspace.updateMany({
    where: { userId, NOT: { id: ws.id } },
    data: { isActive: false },
  });
  await db.user.update({
    where: { id: userId },
    data: { workspaceName: cleanName },
  });
  // Active pointer (and possibly rootDir) changed — drop cached resolutions.
  invalidateRootDirCache(userId, cleanName);
  invalidateResolvedWsCache(userId);
  return {
    id: ws.id,
    name: cleanName,
    rootDir: dir,
    isActive: true,
  };
}

export async function getActiveWorkspace(
  userId: string,
): Promise<WorkspaceInfo | null> {
  const ws = await db.workspace.findFirst({
    where: { userId, isActive: true },
    orderBy: { updatedAt: "desc" },
  });
  if (!ws) return null;
  if (!existsSync(ws.rootDir)) {
    await ensureDir(ws.rootDir);
  }
  // Populate rootDir cache so sync callers (safePath) resolve correctly.
  rootDirCache.set(`${userId}:${ws.name}`, ws.rootDir);
  return { id: ws.id, name: ws.name, rootDir: ws.rootDir, isActive: true };
}

/** Resolve a workspace by id (ownership-checked) or fall back to the active workspace. */
export async function resolveWorkspace(
  userId: string,
  workspaceId?: string,
): Promise<WorkspaceInfo | null> {
  if (workspaceId) {
    const ws = await db.workspace.findFirst({
      where: { id: workspaceId, userId },
    });
    if (ws) {
      rootDirCache.set(`${userId}:${ws.name}`, ws.rootDir);
      return { id: ws.id, name: ws.name, rootDir: ws.rootDir, isActive: ws.isActive };
    }
  }
  return getActiveWorkspace(userId);
}

export async function ensureDefaultWorkspace(
  userId: string,
): Promise<WorkspaceInfo> {
  // Default workspace lives in its OWN subdirectory so it can never overlap
  // sibling workspaces (`<root>/<user>/default` vs `<root>/<user>/<name>`).
  // Previously the default root was the user dir itself, which allowed
  // `DELETE ?path=<siblingName>` from default to recursively delete a sibling.
  const userDir = path.join(WORKSPACES_ROOT, safeUserId(userId));
  const rootDir = path.join(userDir, "default");
  await ensureDir(rootDir);
  // One-time migration from the legacy layout where default root === user dir:
  // move loose files (not sibling workspace dirs) into the new default dir.
  // Best-effort, never throws — worst case the old files stay where they are.
  // Outcome is logged so a half-migrated split (e.g. cross-device rename
  // failures) is visible instead of silent.
  try {
    const existing = await db.workspace.findFirst({
      where: { userId, name: "default" },
    });
    if (existing && path.resolve(existing.rootDir) === path.resolve(userDir)) {
      // Case-insensitive set: on Windows the FS is case-insensitive, so an
      // on-disk casing that merely differs from the DB row is still the
      // same directory and must be skipped, never migrated.
      const siblingNames = new Set(
        (await db.workspace.findMany({ where: { userId }, select: { name: true } })).map((r) => r.name.toLowerCase()),
      );
      const entries = await fs.readdir(userDir, { withFileTypes: true }).catch(() => []);
      let moved = 0;
      let skipped = 0;
      for (const entry of entries) {
        const entryName: string = entry.name;
        if (entryName === "default") continue;
        if (siblingNames.has(entryName.toLowerCase())) continue;
        const src = path.join(userDir, entryName);
        const dst = path.join(rootDir, entryName);
        if (existsSync(dst)) {
          skipped += 1;
          continue;
        }
        try {
          await fs.rename(src, dst);
          moved += 1;
        } catch {
          skipped += 1;
          /* leave in place on cross-device or permission errors */
        }
      }
      console.info(`[workspace] default-workspace migration for user ${userId}: moved=${moved} skipped=${skipped}`);
    }
  } catch (e) {
    console.warn(`[workspace] default-workspace migration check failed: ${e instanceof Error ? e.message : e}`);
  }
  const ws = await db.workspace.upsert({
    where: { userId_name: { userId, name: "default" } },
    update: { isActive: true, rootDir },
    create: { userId, name: "default", rootDir, isActive: true },
  });
  await db.workspace.updateMany({
    where: { userId, NOT: { id: ws.id } },
    data: { isActive: false },
  });
  await db.user.update({
    where: { id: userId },
    data: { workspaceName: "default" },
  });
  invalidateRootDirCache(userId, "default");
  invalidateResolvedWsCache(userId);
  return { id: ws.id, name: "default", rootDir, isActive: true };
}

export async function listWorkspaces(userId: string): Promise<WorkspaceInfo[]> {
  const rows = await db.workspace.findMany({
    where: { userId },
    orderBy: { updatedAt: "desc" },
  });
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    rootDir: r.rootDir,
    isActive: r.isActive,
  }));
}

/** Workspace list entry extending `WorkspaceInfo` with DB timestamps for switcher UI. */
export interface WorkspaceListItem extends WorkspaceInfo {
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
}

function toWorkspaceListItem(r: {
  id: string;
  name: string;
  rootDir: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}): WorkspaceListItem {
  return {
    id: r.id,
    name: r.name,
    rootDir: r.rootDir,
    isActive: r.isActive,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

/** Return all user workspaces sorted newest-first by `createdAt` (stable, recent-first). */
export async function listUserWorkspaces(
  userId: string,
): Promise<WorkspaceListItem[]> {
  const rows = await db.workspace.findMany({
    where: { userId },
    // Most-recently-touched first, matching listWorkspaces and the
    // switcher's newest-first contract.
    orderBy: { updatedAt: "desc" },
  });
  return rows.map(toWorkspaceListItem);
}

/** Return user's N most-recently-updated workspaces (default 5, clamped 1–50). */
export async function getRecentWorkspaces(
  userId: string,
  limit = 5,
): Promise<WorkspaceListItem[]> {
  const clamped = Math.max(1, Math.min(50, Math.floor(limit) || 5));
  const rows = await db.workspace.findMany({
    where: { userId },
    orderBy: { updatedAt: "desc" },
    take: clamped,
  });
  return rows.map(toWorkspaceListItem);
}

/** Switch active workspace to `workspaceId`, updating active pointer and timestamps. */
export async function switchWorkspace(
  userId: string,
  workspaceId: string,
): Promise<WorkspaceInfo | null> {
  // Validate the id shape minimally (cuid — 24 lowercase alnum). This is a
  // defence-in-depth check; the DB lookup below is the real authority.
  if (!workspaceId || typeof workspaceId !== "string" || workspaceId.length > 64) {
    return null;
  }
  const target = await db.workspace.findFirst({
    where: { id: workspaceId, userId },
  });
  if (!target) return null;
  // Ensure the on-disk root exists (defensive — a backup/restore could have
  // removed the folder; we never want switchWorkspace to silently succeed
  // then have file ops fail later).
  if (!existsSync(target.rootDir)) {
    await ensureDir(target.rootDir);
  }
  await db.$transaction([
    db.workspace.updateMany({
      where: { userId, isActive: true },
      data: { isActive: false },
    }),
    db.workspace.update({
      where: { id: target.id },
      data: { isActive: true, updatedAt: new Date() },
    }),
    db.user.update({
      where: { id: userId },
      data: { workspaceName: target.name },
    }),
  ]);
  // Active pointer changed — cached resolveWs & realpath results may point at the old root.
  invalidateResolvedWsCache(userId);
  clearRealBaseCache();
  return {
    id: target.id,
    name: target.name,
    rootDir: target.rootDir,
    isActive: true,
  };
}

export async function closeWorkspace(userId: string): Promise<void> {
  await db.workspace.updateMany({
    where: { userId, isActive: true },
    data: { isActive: false },
  });
  await db.user.update({
    where: { id: userId },
    data: { workspaceName: null },
  });
  invalidateResolvedWsCache(userId);
}

export async function renameWorkspace(
  userId: string,
  workspaceId: string,
  newName: string,
): Promise<WorkspaceInfo> {
  const cleanName = sanitizeWsName(newName);
  const ws = await db.workspace.findFirst({
    where: { id: workspaceId, userId },
  });
  if (!ws) throw new Error("Workspace not found");
  const existing = await db.workspace.findFirst({
    where: { userId, name: cleanName, NOT: { id: workspaceId } },
  });
  if (existing) throw new Error(`A workspace named "${cleanName}" already exists`);
  const updated = await db.workspace.update({
    where: { id: workspaceId },
    data: { name: cleanName },
  });
  // Drop the old-name rootDir entry — otherwise a later workspace reusing the
  // old name could resolve via the stale cached dir.
  rootDirCache.delete(`${userId}:${ws.name}`);
  rootDirCache.set(`${userId}:${updated.name}`, updated.rootDir);
  invalidateResolvedWsCache(userId);
  return { id: updated.id, name: updated.name, rootDir: updated.rootDir, isActive: updated.isActive };
}

export async function deleteWorkspace(
  userId: string,
  workspaceId: string,
): Promise<void> {
  const ws = await db.workspace.findFirst({
    where: { id: workspaceId, userId },
  });
  if (!ws) throw new Error("Workspace not found");
  // Unlink conversations before deleting.
  await db.conversation.updateMany({
    where: { workspaceId },
    data: { workspaceId: null },
  });
  await db.workspace.delete({ where: { id: workspaceId } });
  // Drop both caches for the deleted name: files remain on disk, so a
  // recreated workspace reusing the name must not resolve via stale entries.
  invalidateRootDirCache(userId, ws.name);
  invalidateResolvedWsCache(userId);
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
const ROOT_ONLY_HEAVY_DIRS = new Set(["build", "out", "env", "tmp", "temp"]);

function isHeavyTreeDir(name: string, parentRel: string): boolean {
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

/** Atomically write `content` to `abs` via a temp file in the same directory. */
async function atomicWriteFile(abs: string, content: string): Promise<void> {
  const tmp = `${abs}.hermos-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.writeFile(tmp, content, "utf8");
  try {
    // Preserve target's existing permissions mode across atomic rename.
    try {
      const existing = await fs.stat(abs);
      await fs.chmod(tmp, existing.mode).catch(() => {});
    } catch {
      // Target does not exist yet — nothing to preserve.
    }
    await fs.rename(tmp, abs);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

export class FileConflictError extends Error {
  path: string;
  diskHash: string;
  diskMtimeMs: number;
  diskContent: string;
  constructor(filePath: string, diskHash: string, diskMtimeMs: number, diskContent: string) {
    super(`File "${filePath}" has been modified on disk since it was loaded.`);
    this.name = "FileConflictError";
    this.path = filePath;
    this.diskHash = diskHash;
    this.diskMtimeMs = diskMtimeMs;
    this.diskContent = diskContent;
  }
}

/** Single source of truth for file write size. Zod schemas + autosave must stay in sync. */
export const MAX_FILE_BYTES = 1_000_000;

export async function writeFileWs(
  userId: string,
  wsName: string,
  rel: string,
  content: string,
  rootDir?: string,
  opts?: { expectedHash?: string; expectedMtimeMs?: number },
): Promise<{ path: string; bytes: number; hash: string; mtimeMs: number }> {
  const abs = safePath(userId, wsName, rel, rootDir);
  if (!abs) throw new Error("Invalid path.");
  // Defense-in-depth: never persist the binary placeholder text over a real
  // binary. Matches the full placeholder format (not just the prefix) so a
  // legitimate text file starting with those words still saves.
  if (/^\(binary file: \d+ bytes — cannot be displayed as text\)$/.test(content)) {
    throw new Error("Refusing to save binary placeholder.");
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_FILE_BYTES) throw new Error("Content too large.");

  if (opts?.expectedHash !== undefined || opts?.expectedMtimeMs !== undefined) {
    const existingStat = await fs.stat(abs).catch(() => null);
    if (existingStat && existingStat.isFile()) {
      const existingBuf = await fs.readFile(abs);
      const diskHash = createHash("sha256").update(existingBuf).digest("hex");
      const hashMismatch = opts.expectedHash !== undefined && diskHash !== opts.expectedHash;
      const mtimeMismatch =
        opts.expectedMtimeMs !== undefined &&
        Math.abs(existingStat.mtimeMs - opts.expectedMtimeMs) > 5 &&
        (opts.expectedHash === undefined || diskHash !== opts.expectedHash);
      if (hashMismatch || mtimeMismatch) {
        throw new FileConflictError(
          rel,
          diskHash,
          existingStat.mtimeMs,
          existingBuf.toString("utf8"),
        );
      }
    }
  }

  await ensureDir(path.dirname(abs));
  await atomicWriteFile(abs, content);
  const newStat = await fs.stat(abs).catch(() => null);
  const hash = createHash("sha256").update(content, "utf8").digest("hex");
  return { path: rel, bytes, hash, mtimeMs: newStat?.mtimeMs ?? Date.now() };
}

function normalizeHorizontalWs(line: string): string {
  return line.trim().replace(/[ \t]+/g, " ");
}

/**
 * Applies a find/replace operation with exact substring and line-trimmed horizontal-whitespace
 * fallback matching (never stripping word-separating spaces across identifiers).
 * Returns updated content, applied occurrence count, and total candidate matches found.
 */
export function applyEditToContent(
  content: string,
  find: string,
  replace: string,
  replaceAll = false,
): { content: string; occurrences: number; totalMatches?: number } {
  let occurrences = 0;

  if (content.includes(find)) {
    const totalMatches = find === "" ? 1 : content.split(find).length - 1;
    const updated = replaceAll
      ? content.split(find).reduce((acc: string, part: string, i: number) => {
          if (i === 0) return part;
          occurrences++;
          return acc + replace + part;
        }, "")
      : content.replace(find, () => {
          occurrences = 1;
          return replace;
        });
    return { content: updated, occurrences, totalMatches };
  }

  // Fallback: line-trimmed, horizontal-whitespace-normalized block matching.
  // Never strips spaces completely (`return a` will never match `return alpha`),
  // and preserves line boundaries cleanly.
  if (!find.trim()) {
    return { content, occurrences: 0, totalMatches: 0 };
  }

  const normFind = find.replace(/\r\n/g, "\n");
  const findLinesRaw = normFind.split("\n");
  const findLinesNorm = findLinesRaw.map(normalizeHorizontalWs);

  // Build line offsets in `content` preserving exact spans.
  const lineRanges: Array<{ start: number; end: number; norm: string }> = [];
  let lineStart = 0;
  for (let i = 0; i <= content.length; i++) {
    if (i === content.length || content[i] === "\n") {
      const rawEnd = i > lineStart && content[i - 1] === "\r" ? i - 1 : i;
      lineRanges.push({
        start: lineStart,
        end: rawEnd,
        norm: normalizeHorizontalWs(content.slice(lineStart, rawEnd)),
      });
      lineStart = i + 1;
    }
  }

  const n = findLinesNorm.length;
  const spanMatches: Array<{ start: number; end: number }> = [];
  for (let i = 0; i <= lineRanges.length - n; i++) {
    let matched = true;
    for (let k = 0; k < n; k++) {
      if (lineRanges[i + k].norm !== findLinesNorm[k]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      spanMatches.push({
        start: lineRanges[i].start,
        end: lineRanges[i + n - 1].end,
      });
      i += n - 1;
    }
  }

  if (spanMatches.length === 0) {
    return { content, occurrences: 0, totalMatches: 0 };
  }

  const toApply = replaceAll ? spanMatches : [spanMatches[0]];
  let out = "";
  let cursor = 0;
  for (const span of toApply) {
    out += content.slice(cursor, span.start) + replace;
    cursor = span.end;
    occurrences++;
  }
  out += content.slice(cursor);

  return { content: out, occurrences, totalMatches: spanMatches.length };
}

/** In-place edit: replace occurrence(s) of `find` with `replace` in a file. */
export async function editFileWs(
  userId: string,
  wsName: string,
  rel: string,
  find: string,
  replace: string,
  replaceAll = false,
  rootDir?: string,
): Promise<{ path: string; occurrences: number }> {
  const abs = safePath(userId, wsName, rel, rootDir);
  if (!abs) throw new Error("Invalid path.");
  const original = await fs.readFile(/* turbopackIgnore: true */ abs, "utf8");
  const { content: updated, occurrences, totalMatches } = applyEditToContent(
    original,
    find,
    replace,
    replaceAll,
  );
  if (occurrences === 0) {
    throw new Error("Text to find not present in file.");
  }
  if (!replaceAll && (totalMatches ?? occurrences) > 1) {
    throw new Error(
      `Found ${totalMatches ?? occurrences} occurrences of the target text in ${rel}. Provide more surrounding context to uniquely identify the edit, or pass replaceAll=true.`,
    );
  }
  await atomicWriteFile(abs, updated);
  return { path: rel, occurrences };
}

/** Error thrown by `multiEditWs` containing the 0-based index of the failed edit. */
export class MultiEditError extends Error {
  index: number;
  constructor(message: string, index: number) {
    super(message);
    this.name = "MultiEditError";
    this.index = index;
  }
}

export interface MultiEditOp {
  find: string;
  replace: string;
  replaceAll?: boolean;
}

/**
 * Applies multiple find/replace edits to a file atomically in-memory before writing.
 * Throws `MultiEditError` if any edit fails without modifying the on-disk file.
 */
export async function multiEditWs(
  userId: string,
  wsName: string,
  rel: string,
  edits: MultiEditOp[],
  rootDir?: string,
): Promise<{
  path: string;
  occurrences: number[];
  totalOccurrences: number;
  oldContent: string;
  newContent: string;
}> {
  const abs = safePath(userId, wsName, rel, rootDir);
  if (!abs) throw new Error("Invalid path.");
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error("multi_edit requires a non-empty `edits` array.");
  }
  const oldContent = await fs.readFile(/* turbopackIgnore: true */ abs, "utf8");
  let content = oldContent;
  const occurrences: number[] = [];
  let totalOccurrences = 0;
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    if (!e || typeof e.find !== "string" || typeof e.replace !== "string") {
      throw new MultiEditError(
        `Edit #${i + 1} of ${edits.length}: invalid edit shape (must have string \`find\` and \`replace\`).`,
        i,
      );
    }
    const r = applyEditToContent(content, e.find, e.replace, Boolean(e.replaceAll));
    if (r.occurrences === 0) {
      throw new MultiEditError(
        `Edit #${i + 1} of ${edits.length}: text to find not present in file (after previous edits were applied).`,
        i,
      );
    }
    if (!e.replaceAll && (r.totalMatches ?? r.occurrences) > 1) {
      throw new MultiEditError(
        `Edit #${i + 1} of ${edits.length}: found ${r.totalMatches ?? r.occurrences} occurrences; provide more context or set replaceAll=true.`,
        i,
      );
    }
    content = r.content;
    occurrences.push(r.occurrences);
    totalOccurrences += r.occurrences;
  }
  // All edits succeeded — write the final content in one shot.
  await atomicWriteFile(abs, content);
  return {
    path: rel,
    occurrences,
    totalOccurrences,
    oldContent,
    newContent: content,
  };
}

export async function createFileWs(
  userId: string,
  wsName: string,
  rel: string,
  content = "",
  rootDir?: string,
): Promise<{ path: string; bytes: number }> {
  return writeFileWs(userId, wsName, rel, content, rootDir);
}

export async function deletePathWs(
  userId: string,
  wsName: string,
  rel: string,
  rootDir?: string,
): Promise<{ path: string; existed: boolean; deleted: boolean }> {
  const abs = safePath(userId, wsName, rel, rootDir);
  if (!abs) throw new Error("Invalid path.");
  const base = rootDir ?? path.join(userRoot(userId), wsName);
  if (abs === base) throw new Error("Cannot delete workspace root.");
  // Cross-workspace delete guard: when operating inside the default workspace,
  // a first segment matching a sibling workspace name must never resolve to
  // a sibling workspace directory. `safePath` already scopes to `base`, but
  // this is defense-in-depth against stale rootDir caches pointing at the
  // legacy `<user>/` layout (where default root WAS the user dir).
  // Fail-closed: if the sibling lookup itself errors, refuse the delete
  // (retryable toast) rather than risk removing the wrong directory.
  if (wsName === "default") {
    // Normalize first ("a/../b" targets b, not a) so dotted paths can't
    // false-positive against a sibling name. Escape attempts ("../x")
    // never match a workspace name and are rejected downstream by safePath.
    const normalized = path.posix.normalize(rel.replace(/\\/g, "/").replace(/^\/+/, ""));
    const firstSeg = normalized.split("/")[0] ?? "";
    if (firstSeg) {
      let siblings: Array<{ name: string }>;
      try {
        siblings = await db.workspace.findMany({ where: { userId }, select: { name: true } });
      } catch {
        throw new Error("Cannot verify workspace boundary — refusing delete. Retry in a moment.");
      }
      // In the current layout the default root is `<user>/default`, so a
      // child literally named like the current workspace (any casing) is an
      // ordinary folder — exclude it from the sibling comparison. In the
      // legacy layout (root === user dir) every name comparison applies.
      const baseIsIsolatedDefault =
        path.basename(path.resolve(base)).toLowerCase() === "default";
      const lower = firstSeg.toLowerCase();
      const hit = siblings.some((s) => {
        if (s.name.toLowerCase() !== lower) return false;
        if (baseIsIsolatedDefault && s.name.toLowerCase() === wsName.toLowerCase()) return false;
        return true;
      });
      if (hit) {
        throw new Error("Refusing to delete a sibling workspace directory. Delete the workspace itself instead.");
      }
    }
  }
  const existed = await fs.stat(/* turbopackIgnore: true */ abs).then(() => true).catch(() => false);
  if (!existed) {
    return { path: rel, existed: false, deleted: false };
  }
  await fs.rm(abs, { recursive: true, force: true });
  return { path: rel, existed: true, deleted: true };
}

export async function mkdirWs(
  userId: string,
  wsName: string,
  rel: string,
  rootDir?: string,
): Promise<{ path: string }> {
  const abs = safePath(userId, wsName, rel, rootDir);
  if (!abs) throw new Error("Invalid path.");
  await ensureDir(abs);
  return { path: rel };
}

export async function renamePathWs(
  userId: string,
  wsName: string,
  from: string,
  to: string,
  rootDir?: string,
  opts?: { overwrite?: boolean },
): Promise<{ from: string; to: string }> {
  const fromAbs = safePath(userId, wsName, from, rootDir);
  const toAbs = safePath(userId, wsName, to, rootDir);
  if (!fromAbs || !toAbs) throw new Error("Invalid path.");
  if (fromAbs === toAbs) throw new Error("Source and destination are the same path.");
  // "Move into itself" only applies to directories — and isSubpathOrEqual is
  // case-insensitive on win32, so a file case-only rename (foo.txt → Foo.txt)
  // must not be misclassified. Stat the source first.
  const fromStat = await fs.stat(/* turbopackIgnore: true */ fromAbs).catch(() => null);
  if (!fromStat) throw new Error("Source not found.");
  if (fromStat.isDirectory() && isSubpathOrEqual(toAbs, fromAbs)) {
    // On win32 the containment check is case-insensitive, so exclude a
    // pure case-only rename (foo → Foo) — same directory, not "into itself".
    const sameDir =
      process.platform === "win32"
        ? fromAbs.toLowerCase() === toAbs.toLowerCase()
        : fromAbs === toAbs;
    if (!sameDir) throw new Error("Cannot move a directory into itself.");
  }
  if (!opts?.overwrite && existsSync(/* turbopackIgnore: true */ toAbs)) {
    // Same-file case-only rename on win32 (foo.txt → Foo.txt) resolves to
    // the existing file by design — not an overwrite, single attempt.
    const sameFile =
      process.platform === "win32"
        ? fromAbs.toLowerCase() === toAbs.toLowerCase()
        : fromAbs === toAbs;
    if (!sameFile) {
      throw new Error("Destination already exists. Pass overwrite to replace it.");
    }
  }
  await ensureDir(path.dirname(toAbs));
  await fs.rename(fromAbs, toAbs);
  return { from, to };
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

function findExeOnPath(names: string[]): string | null {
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
      const pwshExe = findExeOnPath(["pwsh.exe"]) ?? "powershell.exe";
      return spawn(
        pwshExe,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psWrappedCommand(command)],
        { cwd, env, windowsHide: true },
      );
    }
    return spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psWrappedCommand(command)],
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

export interface GrepMatch {
  path: string; // relative to workspace root
  line: number; // 1-based
  column: number; // 1-based
  preview: string; // the matching line, trimmed to ≤200 chars
  matchStart: number; // char index in preview where match starts
  matchEnd: number; // char index in preview where match ends
}

// Binary file extensions to skip when scanning content. We can't read these as
// UTF-8 and they'd produce noise / huge false-positive matches.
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

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot === -1) return "";
  return name.slice(dot + 1).toLowerCase();
}

// Note: globToRegex is defined and exported above.

function buildPreview(
  line: string,
  matchIdx: number, // 0-based match index in the ORIGINAL line
  matchLen: number,
): { preview: string; matchStart: number; matchEnd: number } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  // Rebase the match index onto the trimmed line (leading whitespace removed).
  const leading = line.length - trimmed.length;
  const idx = Math.max(0, matchIdx - leading);
  if (matchLen <= 0 || idx >= trimmed.length) return null;
  const clampedLen = Math.min(matchLen, trimmed.length - idx);

  // Most lines fit comfortably in 200 chars — use them as-is.
  const MAX = 200;
  if (trimmed.length <= MAX) {
    return { preview: trimmed, matchStart: idx, matchEnd: idx + clampedLen };
  }

  // Long line: carve a window around the match so the highlighted span is
  // always visible. Reserve up to 60 chars before the match for context.
  const MAX_SLICE = MAX - 2; // leave room for leading/trailing ellipsis
  const before = Math.min(60, idx);
  let start = idx - before;
  let end = start + MAX_SLICE;
  if (end > trimmed.length) {
    end = trimmed.length;
    start = Math.max(0, end - MAX_SLICE);
  }
  const slice = trimmed.slice(start, end);
  let matchStart = idx - start;
  let matchEnd = matchStart + clampedLen;
  let preview = slice;
  if (start > 0) {
    preview = "…" + preview;
    matchStart += 1;
    matchEnd += 1;
  }
  if (end < trimmed.length) {
    preview = preview + "…";
  }
  return { preview, matchStart, matchEnd };
}

/** Match one line of source text and produce a preview + highlight span (regex or literal). */
function matchLine(
  line: string,
  patternRe: RegExp | null,
  queryLower: string | null,
): { preview: string; matchStart: number; matchEnd: number; rawIdx: number } | null {
  if (patternRe) {
    patternRe.lastIndex = 0; // defensive — caller regexes are non-global
    const m = patternRe.exec(line);
    if (!m || m[0].length === 0) return null;
    const built = buildPreview(line, m.index, m[0].length);
    return built ? { ...built, rawIdx: m.index } : null;
  }
  if (!queryLower) return null;
  const origIdx = line.toLowerCase().indexOf(queryLower);
  if (origIdx === -1) return null;
  const built = buildPreview(line, origIdx, queryLower.length);
  return built ? { ...built, rawIdx: origIdx } : null;
}

export type GrepTruncationReason = "max_results" | "timeout" | "max_bytes" | "max_dirs";

export interface GrepSearchResult {
  matches: GrepMatch[];
  truncated: boolean;
  reason?: GrepTruncationReason;
}

async function tryRipgrepSearch(
  searchRootAbs: string,
  query: string,
  maxResults: number,
  opts: {
    filePattern?: string;
    patternRe: RegExp | null;
    toWsRel: (rel: string) => string;
  },
): Promise<GrepSearchResult | null> {
  const rgExe = findExeOnPath([process.platform === "win32" ? "rg.exe" : "rg"]);
  if (!rgExe) return null;

  const args = [
    "--json",
    "--no-ignore",
    "--hidden",
    "--ignore-case",
    "--max-filesize",
    String(MAX_FILE_BYTES),
    "--max-count",
    String(maxResults),
  ];
  for (const dir of HEAVY_TREE_DIRS) {
    if (ROOT_ONLY_HEAVY_DIRS.has(dir)) {
      args.push("-g", `!/${dir}/**`);
    } else {
      args.push("-g", `!**/${dir}/**`);
    }
  }
  if (opts.filePattern) {
    args.push("-g", opts.filePattern);
  }
  if (!opts.patternRe) {
    args.push("-F");
  }
  args.push("-e", opts.patternRe ? opts.patternRe.source : query, ".");

  return new Promise((resolve) => {
    execFile(
      rgExe,
      args,
      { cwd: searchRootAbs, timeout: 6000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err && (err as NodeJS.ErrnoException & { code?: number }).code !== 1) {
          resolve(null);
          return;
        }
        const matches: GrepMatch[] = [];
        let truncated = false;
        let reason: GrepTruncationReason | undefined;
        const queryLower = query.toLowerCase();

        for (const rawLine of stdout.split("\n")) {
          if (!rawLine) continue;
          let parsed: { type?: string; data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } } };
          try {
            parsed = JSON.parse(rawLine);
          } catch {
            continue;
          }
          if (parsed.type !== "match" || !parsed.data?.path?.text || !parsed.data?.lines?.text) continue;
          const relPosix = parsed.data.path.text.replace(/^\.[\\/]/, "").replace(/\\/g, "/");
          if (BINARY_EXTS.has(fileExtension(relPosix))) continue;
          const lineText = parsed.data.lines.text.replace(/\r?\n$/, "");
          const built = matchLine(lineText, opts.patternRe, opts.patternRe ? null : queryLower);
          if (!built) continue;
          if (matches.length >= maxResults) {
            truncated = true;
            reason = "max_results";
            break;
          }
          matches.push({
            path: opts.toWsRel(relPosix),
            line: parsed.data.line_number ?? 1,
            column: built.rawIdx + 1,
            preview: built.preview,
            matchStart: built.matchStart,
            matchEnd: built.matchEnd,
          });
        }
        resolve({ matches, truncated, reason });
      },
    );
  });
}

/**
 * Searches file contents across workspace for text or regex patterns via ripgrep (when installed)
 * or bounded BFS fallback, tracking truncation and skipping binary files (extension + NUL bytes).
 */
export async function grepWorkspaceDetailed(
  userId: string,
  wsName: string,
  query: string,
  opts?: { maxResults?: number; filePattern?: string; subPath?: string; rootDir?: string; regex?: RegExp },
): Promise<GrepSearchResult> {
  const q = (query || "").trim();
  if (q.length < 1 || q.length > 200) {
    throw new Error("Query must be 1–200 characters.");
  }
  const maxResults = Math.max(1, Math.min(200, opts?.maxResults ?? 100));
  const patternRe = opts?.regex ?? null;

  let searchRootAbs: string;
  let subPathRel: string;
  if (opts?.subPath && opts.subPath.trim() && opts.subPath.trim() !== ".") {
    const resolved = safePath(userId, wsName, opts.subPath, opts.rootDir);
    if (!resolved) throw new Error("Invalid search path.");
    searchRootAbs = resolved;
    subPathRel = opts.subPath
      .trim()
      .replace(/^\.?\//, "")
      .replace(/\/+$/, "");
    if (subPathRel.split("/").some((s) => s === "..")) throw new Error("Invalid search path.");
  } else {
    const resolvedRoot = safePath(userId, wsName, ".", opts?.rootDir);
    if (!resolvedRoot) throw new Error("Invalid search path.");
    searchRootAbs = resolvedRoot;
    subPathRel = "";
  }
  if (!existsSync(/* turbopackIgnore: true */ searchRootAbs)) {
    return { matches: [], truncated: false };
  }

  let globRe: RegExp | null = null;
  if (opts?.filePattern && opts.filePattern.trim()) {
    globRe = globToRegex(opts.filePattern.trim());
  }

  const queryLower = q.toLowerCase();
  const toWsRel = (rel: string): string =>
    subPathRel ? (rel ? `${subPathRel}/${rel}` : subPathRel) : rel;

  const rootStat = await fs.stat(/* turbopackIgnore: true */ searchRootAbs).catch(() => null);
  if (rootStat?.isFile()) {
    if (rootStat.size > MAX_FILE_BYTES) return { matches: [], truncated: false };
    if (globRe && !globRe.test(path.basename(searchRootAbs))) return { matches: [], truncated: false };
    if (BINARY_EXTS.has(fileExtension(path.basename(searchRootAbs)))) return { matches: [], truncated: false };
    let buf: Buffer;
    try {
      buf = await fs.readFile(/* turbopackIgnore: true */ searchRootAbs);
    } catch {
      return { matches: [], truncated: false };
    }
    if (buf.subarray(0, 8192).includes(0)) return { matches: [], truncated: false };
    const content = buf.toString("utf8");
    const lines = content.split("\n");
    const singleMatches: GrepMatch[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (singleMatches.length >= maxResults) {
        return { matches: singleMatches, truncated: true, reason: "max_results" };
      }
      const built = matchLine(lines[i], patternRe, patternRe ? null : queryLower);
      if (!built) continue;
      singleMatches.push({
        path: subPathRel || path.basename(searchRootAbs),
        line: i + 1,
        column: built.rawIdx + 1,
        preview: built.preview,
        matchStart: built.matchStart,
        matchEnd: built.matchEnd,
      });
    }
    return { matches: singleMatches, truncated: false };
  }

  const rgResult = await tryRipgrepSearch(searchRootAbs, q, maxResults, {
    filePattern: opts?.filePattern?.trim(),
    patternRe,
    toWsRel,
  });
  if (rgResult) return rgResult;

  const matches: GrepMatch[] = [];
  let truncated = false;
  let reason: GrepTruncationReason | undefined;
  const deadline = Date.now() + 8000;
  let totalBytes = 0;
  const MAX_TOTAL_BYTES = 20_000_000;
  let visitedDirs = 0;
  const MAX_VISITED_DIRS = 5000;

  const stack: Array<{ abs: string; rel: string }> = [{ abs: searchRootAbs, rel: "" }];
  let stackIdx = 0;
  while (stackIdx < stack.length) {
    if (matches.length >= maxResults) {
      truncated = true;
      reason = "max_results";
      break;
    }
    if (Date.now() > deadline) {
      truncated = true;
      reason = "timeout";
      break;
    }
    if (totalBytes > MAX_TOTAL_BYTES) {
      truncated = true;
      reason = "max_bytes";
      break;
    }
    if (visitedDirs > MAX_VISITED_DIRS) {
      truncated = true;
      reason = "max_dirs";
      break;
    }
    const { abs, rel } = stack[stackIdx++]!;
    visitedDirs++;
    let entries: import("fs").Dirent[];
    try {
      entries = await fs.readdir(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (matches.length >= maxResults) {
        truncated = true;
        reason = "max_results";
        break;
      }
      if (entry.isDirectory()) {
        if (isHeavyTreeDir(entry.name, rel)) continue;
        stack.push({
          abs: path.join(abs, entry.name),
          rel: rel ? `${rel}/${entry.name}` : entry.name,
        });
        continue;
      }
      if (!entry.isFile()) continue;
      if (globRe && !globRe.test(entry.name)) continue;
      const ext = fileExtension(entry.name);
      if (BINARY_EXTS.has(ext)) continue;

      let stat;
      try {
        stat = await fs.stat(path.join(abs, entry.name));
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      if (totalBytes + stat.size > MAX_TOTAL_BYTES) {
        truncated = true;
        reason = "max_bytes";
        break;
      }
      totalBytes += stat.size;

      let buf: Buffer;
      try {
        buf = await fs.readFile(path.join(abs, entry.name));
      } catch {
        continue;
      }
      if (buf.subarray(0, 8192).includes(0)) continue;
      const content = buf.toString("utf8");
      const fileRel = toWsRel(rel ? `${rel}/${entry.name}` : entry.name);

      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (matches.length >= maxResults) {
          truncated = true;
          reason = "max_results";
          break;
        }
        const built = matchLine(lines[i], patternRe, patternRe ? null : queryLower);
        if (!built) continue;
        matches.push({
          path: fileRel,
          line: i + 1,
          column: built.rawIdx + 1,
          preview: built.preview,
          matchStart: built.matchStart,
          matchEnd: built.matchEnd,
        });
      }
    }
  }

  return { matches, truncated, reason };
}

export async function grepWorkspace(
  userId: string,
  wsName: string,
  query: string,
  opts?: { maxResults?: number; filePattern?: string; subPath?: string; rootDir?: string; regex?: RegExp },
): Promise<GrepMatch[]> {
  const result = await grepWorkspaceDetailed(userId, wsName, query, opts);
  return result.matches;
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
  "  - Statements chain with ';' (&& and || are NOT supported in PS 5.1;",
  "    the parser errors on them — use ';' instead).",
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
