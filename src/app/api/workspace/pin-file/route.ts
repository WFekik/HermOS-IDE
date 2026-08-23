import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import {
  getActiveWorkspace,
  ensureDefaultWorkspace,
  safePath,
} from "@/lib/workspace";
import {
  withErrorHandler,
  parseJson,
  apiError,
  unauthorized,
  ok,
  audit,
} from "@/app/api/_lib/helpers";

/**
 * Pinned-files API — per-user "pinned" workspace file list, surfaced in
 * the command palette + workspace panel as a quick-access shortcut list
 * (like VS Code's "Pinned" tabs).
 *
 *   POST   /api/workspace/pin-file            body { path }
 *          → adds `path` to the pinned list (idempotent — re-pinning an
 *            already-pinned path is a no-op). Returns the new full list.
 *
 *   DELETE /api/workspace/pin-file?path=<rel>
 *          → removes `path` from the pinned list (idempotent — unpinning
 *            a non-pinned path is a no-op). Returns the new full list.
 *
 *   GET    /api/workspace/pin-file
 *          → { files: string[] }   (the pinned paths, in pin order)
 *
 * Storage: a single `Plugin` row per user with name
 * `__pinned_files__:<userId>` and the paths stored as a JSON array in
 * the `config` column. We piggyback on the Plugin table rather than
 * adding a new schema model — the spec explicitly forbids schema changes
 * this round, and Plugin has a free-form `config` JSON column that fits.
 *
 * Security:
 *   - requireUser (401 on no session).
 *   - `path` validated with zod (1–300 chars, no `..`) AND confined
 *     via `safePath` to the user's active workspace root.
 *   - Pinned list capped at 50 entries (oldest evicted) — a runaway
 *     pinned list would bloat the JSON column and the GET response.
 *   - Rate limit: 30/min/user across all three methods.
 *   - Audit-logged on pin / unpin.
 */

export const dynamic = "force-dynamic";

const MAX_PINNED = 50;
const PATH_MAX = 300;

const pinSchema = z.object({
  path: z.string().trim().min(1).max(PATH_MAX),
});

/** Plugin-row name used to store a user's pinned files. Per-user so the
 *  (userId, name) lookup is unique in practice. */
function pinnedRowName(userId: string): string {
  return `__pinned_files__:${userId}`;
}

/** Read the user's pinned-files list. Empty array on missing/corrupt row. */
async function loadPinned(userId: string): Promise<string[]> {
  const row = await db.plugin.findFirst({
    where: { userId, name: pinnedRowName(userId) },
    select: { config: true },
  });
  if (!row?.config) return [];
  try {
    const parsed = JSON.parse(row.config) as unknown;
    if (Array.isArray(parsed) && parsed.every((p) => typeof p === "string")) {
      return parsed as string[];
    }
  } catch {
    /* corrupt JSON — treat as empty */
  }
  return [];
}

/**
 * Persist the user's pinned-files list. Plugin has @@unique([userId, name])
 * so the upsert below is race-safe — concurrent PINs/UNPINs for the same
 * user converge on a single row.
 */
async function savePinned(userId: string, files: string[]): Promise<void> {
  const config = JSON.stringify(files);
  await db.plugin.upsert({
    where: { userId_name: { userId, name: pinnedRowName(userId) } },
    update: { config },
    create: {
      userId,
      name: pinnedRowName(userId),
      type: "plugin",
      version: "1.0.0",
      source: "local",
      enabled: true,
      config,
    },
  });
}

/**
 * Validate a workspace-relative path. Returns true if `safePath` resolves
 * it to a path inside the user's active workspace root. We don't require
 * the file to exist on disk — the user may pin a path they plan to
 * create, or unpin a path that was just deleted.
 */
async function isValidWorkspacePath(
  userId: string,
  wsName: string,
  rel: string,
  rootDir?: string,
): Promise<boolean> {
  if (rel.includes("..")) return false;
  const abs = safePath(userId, wsName, rel, rootDir);
  return abs !== null;
}

export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `ws-pin:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  const files = await loadPinned(user.id);
  return ok({ files });
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `ws-pin:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (body === null) return apiError("Invalid JSON body.", 400);
  const parsed = pinSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, {
      details: parsed.error.flatten(),
    });
  }
  const rel = parsed.data.path;

  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);

  // Path confinement — reject traversal escapes.
  const valid = await isValidWorkspacePath(user.id, ws.name, rel, ws.rootDir);
  if (!valid) {
    return apiError(
      "Invalid path — must be a workspace-relative path with no `..` traversal.",
      400,
    );
  }

  // Use a transaction to prevent races between concurrent pin/unpin.
  const files = await db.$transaction(async (tx) => {
    const row = await tx.plugin.findFirst({
      where: { userId: user.id, name: pinnedRowName(user.id) },
      select: { config: true },
    });
    let list: string[] = [];
    if (row?.config) {
      try {
        const parsed = JSON.parse(row.config);
        if (Array.isArray(parsed) && parsed.every((p) => typeof p === "string")) {
          list = parsed as string[];
        }
      } catch { /* corrupt — treat as empty */ }
    }
    // Move to end or add (idempotent pin).
    const without = list.filter((p) => p !== rel);
    without.push(rel);
    const capped =
      without.length > MAX_PINNED ? without.slice(without.length - MAX_PINNED) : without;
    const config = JSON.stringify(capped);
    await tx.plugin.upsert({
      where: { userId_name: { userId: user.id, name: pinnedRowName(user.id) } },
      update: { config },
      create: {
        userId: user.id,
        name: pinnedRowName(user.id),
        type: "plugin",
        version: "1.0.0",
        source: "local",
        enabled: true,
        config,
      },
    });
    return capped;
  });

  try {
    await audit(
      user.id,
      "file_pin",
      JSON.stringify({ path: rel, count: files.length }),
    );
  } catch {
    /* ignore audit failures */
  }

  return ok({ files, pinned: rel });
});

export const DELETE = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `ws-pin:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  const url = new URL(req.url);
  const rel = (url.searchParams.get("path") || "").trim();
  if (!rel) return apiError("Missing path query.", 400);
  if (rel.length > PATH_MAX) {
    return apiError(`Path too long (max ${PATH_MAX} chars).`, 400);
  }
  if (rel.includes("..")) {
    return apiError("Path traversal is not allowed.", 400);
  }

  // Resolve active workspace + validate path confinement (defensive —
  // even on unpin we don't want to accept arbitrary paths, because the
  // pinned list is shared across workspace switches).
  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);
  const valid = await isValidWorkspacePath(user.id, ws.name, rel, ws.rootDir);
  if (!valid) {
    return apiError(
      "Invalid path — must be a workspace-relative path with no `..` traversal.",
      400,
    );
  }

  // Atomic unpin within a transaction to prevent races.
  const { current: before, next: after } = await db.$transaction(async (tx) => {
    const row = await tx.plugin.findFirst({
      where: { userId: user.id, name: pinnedRowName(user.id) },
      select: { config: true },
    });
    let current: string[] = [];
    if (row?.config) {
      try {
        const parsed = JSON.parse(row.config);
        if (Array.isArray(parsed) && parsed.every((p) => typeof p === "string")) {
          current = parsed as string[];
        }
      } catch { /* corrupt */ }
    }
    const next = current.filter((p) => p !== rel);
    if (next.length !== current.length) {
      const config = JSON.stringify(next);
      await tx.plugin.upsert({
        where: { userId_name: { userId: user.id, name: pinnedRowName(user.id) } },
        update: { config },
        create: {
          userId: user.id,
          name: pinnedRowName(user.id),
          type: "plugin",
          version: "1.0.0",
          source: "local",
          enabled: true,
          config,
        },
      });
    }
    return { current, next };
  });
  try {
    await audit(
      user.id,
      "file_unpin",
      JSON.stringify({ path: rel, count: after.length }),
    );
  } catch {
    /* ignore audit failures */
  }

  return ok({ files: after, unpinned: rel });
});
