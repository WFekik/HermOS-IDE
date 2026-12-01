import fs from "fs";
import path from "path";

/**
 * Recursive per-user filesystem watcher (`fs.watch`) forwarding debounced (150ms)
 * change events to SSE listeners and registered workspace hooks (e.g. LSP cache invalidation).
 */

export type FileWatchEventKind = "change" | "delete" | "rename";

export interface FileWatchEvent {
  /** Path relative to the workspace root (posix separators). */
  path: string;
  event: FileWatchEventKind;
  timestamp: number;
}

type Listener = (event: FileWatchEvent) => void;
type GlobalWatchHook = (workspaceRoot: string, event: FileWatchEvent) => void;

interface WatcherEntry {
  /** Absolute workspace root this watcher is bound to. */
  rootDir: string;
  /** Underlying recursive or fallback per-directory FSWatchers. */
  watchers: fs.FSWatcher[];
  /** Active SSE listeners for this user. */
  listeners: Set<Listener>;
  /** Batch-debounced: accumulate changed paths, flush on single timer. */
  pendingPaths: Map<string, FileWatchEventKind>;
  /** The single flush timer (null when idle). */
  flushTimer: NodeJS.Timeout | null;
}

const g = globalThis as unknown as {
  __hermosWatchers?: Map<string, WatcherEntry>;
  __hermosGlobalWatchHooks?: Set<GlobalWatchHook>;
};

const watchers = (g.__hermosWatchers ??= new Map<string, WatcherEntry>());
const globalHooks = (g.__hermosGlobalWatchHooks ??= new Set<GlobalWatchHook>());

const DEBOUNCE_MS = 150;
const MAX_FALLBACK_DIR_WATCHERS = 400;

export const SKIP_DIRS = new Set([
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

/** Registers a process-wide callback invoked whenever any workspace file changes. */
export function addGlobalWatchHook(hook: GlobalWatchHook): () => void {
  globalHooks.add(hook);
  return () => {
    globalHooks.delete(hook);
  };
}

/** Converts absolute workspace path to posix relative path. Returns null if outside root. */
export function toRel(rootDir: string, abs: string): string | null {
  let rel = path.relative(rootDir, abs);
  if (rel === "" || rel === ".") return ".";
  rel = rel.split(path.sep).join("/");
  if (rel.startsWith("../") || rel === "..") return null;
  return rel;
}

/** Checks if a relative path falls within a skipped directory. */
export function isSkipped(rel: string): boolean {
  if (rel === ".") return false;
  const segs = rel.split("/");
  for (const seg of segs) {
    if (SKIP_DIRS.has(seg)) return true;
  }
  return false;
}

function resolveKind(abs: string, rawType: string): FileWatchEventKind {
  if (rawType === "change") return "change";
  try {
    fs.statSync(abs);
    return "rename";
  } catch {
    return "delete";
  }
}

function queueChangedPath(
  entry: WatcherEntry,
  rel: string,
  eventType: string,
): void {
  const rawKind: FileWatchEventKind = eventType === "change" ? "change" : "rename";
  entry.pendingPaths.set(rel, rawKind);

  if (entry.flushTimer) clearTimeout(entry.flushTimer);
  entry.flushTimer = setTimeout(() => {
    entry.flushTimer = null;
    const batch = new Map(entry.pendingPaths);
    entry.pendingPaths.clear();
    const now = Date.now();
    for (const [p, rawK] of batch) {
      const absPath = path.join(entry.rootDir, p);
      const kind = resolveKind(absPath, rawK);
      const ev: FileWatchEvent = { path: p, event: kind, timestamp: now };
      notifyListeners(entry, ev);
      for (const hook of globalHooks) {
        try {
          hook(entry.rootDir, ev);
        } catch {
          /* hook errors must not break file watcher */
        }
      }
    }
  }, DEBOUNCE_MS);
}

function attachSingleDirWatcher(
  entry: WatcherEntry,
  dir: string,
  recursive: boolean,
): fs.FSWatcher | null {
  let w: fs.FSWatcher;
  try {
    w = fs.watch(dir, { recursive });
  } catch {
    return null;
  }

  w.on("change", (eventType, filename) => {
    if (!filename) return;
    const name = typeof filename === "string" ? filename : filename.toString("utf8");
    if (!name) return;
    if (/\.hermos-tmp-\d+-\d+-[a-z0-9]+$/.test(name)) return;

    const abs = path.join(dir, name);
    const rel = toRel(entry.rootDir, abs);
    if (!rel || isSkipped(rel)) return;

    queueChangedPath(entry, rel, eventType);
  });

  w.on("error", (err) => {
    const msg = err instanceof Error ? err.message : "watcher error";
    const code = (err as NodeJS.ErrnoException)?.code;
    console.warn(`[file-watcher] watcher warning for ${dir} (${code ?? "ERR"}):`, msg);
    try {
      w.close();
    } catch {
      /* already closed */
    }
    entry.watchers = entry.watchers.filter((item) => item !== w);

    // Only emit workspace root deletion if the root directory genuinely no longer exists.
    // Never emit `{ path: ".", event: "delete" }` on ENOSPC / EMFILE / transient handle resets.
    if (!fs.existsSync(entry.rootDir)) {
      notifyListeners(entry, {
        path: ".",
        event: "delete",
        timestamp: Date.now(),
      });
    }
  });

  return w;
}

/**
 * Fallback non-recursive directory tree watcher for platforms/filesystems where
 * `{ recursive: true }` fails or hits inotify limits (skips SKIP_DIRS before watching).
 */
function createFilteredDirWatchers(entry: WatcherEntry): fs.FSWatcher[] {
  const created: fs.FSWatcher[] = [];
  const queue: string[] = [entry.rootDir];

  while (queue.length > 0 && created.length < MAX_FALLBACK_DIR_WATCHERS) {
    const dir = queue.shift()!;
    const rel = toRel(entry.rootDir, dir);
    if (rel && rel !== "." && isSkipped(rel)) continue;

    const w = attachSingleDirWatcher(entry, dir, false);
    if (w) created.push(w);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of entries) {
      if (d.isDirectory() && !SKIP_DIRS.has(d.name)) {
        queue.push(path.join(dir, d.name));
      }
    }
  }
  return created;
}

function createWatchers(entry: WatcherEntry): fs.FSWatcher[] {
  if (!fs.existsSync(entry.rootDir)) {
    notifyListeners(entry, {
      path: ".",
      event: "delete",
      timestamp: Date.now(),
    });
    return [];
  }

  try {
    const recursiveWatcher = fs.watch(entry.rootDir, { recursive: true });
    recursiveWatcher.on("change", (eventType, filename) => {
      if (!filename) return;
      const name = typeof filename === "string" ? filename : filename.toString("utf8");
      if (!name) return;
      if (/\.hermos-tmp-\d+-\d+-[a-z0-9]+$/.test(name)) return;

      const abs = path.join(entry.rootDir, name);
      const rel = toRel(entry.rootDir, abs);
      if (!rel || isSkipped(rel)) return;
      queueChangedPath(entry, rel, eventType);
    });
    recursiveWatcher.on("error", (err) => {
      const msg = err instanceof Error ? err.message : "watcher error";
      const code = (err as NodeJS.ErrnoException)?.code;
      console.warn(`[file-watcher] watcher warning for ${entry.rootDir} (${code ?? "ERR"}):`, msg);
      try {
        recursiveWatcher.close();
      } catch {
        /* ignore */
      }
      entry.watchers = entry.watchers.filter((w) => w !== recursiveWatcher);
      if (!fs.existsSync(entry.rootDir)) {
        notifyListeners(entry, {
          path: ".",
          event: "delete",
          timestamp: Date.now(),
        });
      }
    });
    return [recursiveWatcher];
  } catch (err) {
    // Fall back to filtered per-directory watchers when recursive watching is unsupported (e.g. older Linux kernels).
    const msg = err instanceof Error ? err.message : "watch failed";
    console.warn(`[file-watcher] recursive watch unavailable for ${entry.rootDir}, using filtered fallback:`, msg);
    const fallback = createFilteredDirWatchers(entry);
    if (fallback.length === 0 && !fs.existsSync(entry.rootDir)) {
      notifyListeners(entry, {
        path: ".",
        event: "delete",
        timestamp: Date.now(),
      });
    }
    return fallback;
  }
}

function notifyListeners(entry: WatcherEntry, event: FileWatchEvent): void {
  for (const listener of entry.listeners) {
    try {
      listener(event);
    } catch (e) {
      console.error("[file-watcher] listener threw:", e);
    }
  }
}

/**
 * Subscribes to debounced file change events for a user workspace, lazily creating the watcher.
 * @returns Unsubscribe cleanup callback.
 */
export function subscribeToFileWatch(
  userId: string,
  workspaceRoot: string,
  callback: Listener,
): () => void {
  let entry = watchers.get(userId);

  if (entry && entry.rootDir !== workspaceRoot) {
    closeWatcher(entry);
    watchers.delete(userId);
    entry = undefined;
  }

  if (!entry) {
    entry = {
      rootDir: workspaceRoot,
      watchers: [],
      listeners: new Set(),
      pendingPaths: new Map(),
      flushTimer: null,
    };
    watchers.set(userId, entry);
    entry.watchers = createWatchers(entry);
  } else if (entry.watchers.length === 0) {
    entry.watchers = createWatchers(entry);
  }

  entry.listeners.add(callback);

  return () => {
    const e = watchers.get(userId);
    if (!e) return;
    e.listeners.delete(callback);
    if (e.listeners.size === 0) {
      stopFileWatch(userId);
    }
  };
}

/** Closes user's file watcher, clears debounce timers, and cleans up registry entry. */
export function stopFileWatch(userId: string): void {
  const entry = watchers.get(userId);
  if (!entry) return;
  closeWatcher(entry);
  watchers.delete(userId);
}

function closeWatcher(entry: WatcherEntry): void {
  if (entry.flushTimer) {
    clearTimeout(entry.flushTimer);
    entry.flushTimer = null;
  }
  entry.pendingPaths.clear();
  for (const w of entry.watchers) {
    try {
      w.close();
    } catch {
      /* already closed */
    }
  }
  entry.watchers = [];
  entry.listeners.clear();
}
