/**
 * Workspace CRUD + resolution: open/switch/rename/delete, list/recent,
 * the resolved-workspace cache consumed by tools, and the per-user
 * agent scratch dir.
 */
import path from "path";
import fs from "fs/promises";
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "fs";
import { db } from "@/lib/db";
import { WORKSPACES_ROOT, AGENT_TEMP_ROOT, safeUserId } from "@/lib/paths";
import {
  assertValidWsName,
  isSafeWsName,
  sanitizeWsName,
  ensureDir,
  clearRealBaseCache,
  invalidateRootDirCache,
  rootDirCache,
  userRoot,
} from "./paths";

export interface WorkspaceInfo {
  id: string;
  name: string;
  rootDir: string;
  isActive: boolean;
}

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
