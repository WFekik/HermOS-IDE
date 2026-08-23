import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import {
  getActiveWorkspace,
  ensureDefaultWorkspace,
  readFileWs,
} from "@/lib/workspace";
import {
  extractSymbols,
  languageFromExt,
  type SymbolInfo,
  type SymbolLanguage,
} from "@/lib/symbols";
import {
  withErrorHandler,
  apiError, unauthorized, ok } from "@/app/api/_lib/helpers";

/**
 * GET /api/workspace/outline?path=<rel>
 *
 * Cached symbol-extraction endpoint for the IDE's Outline panel.
 *
 * This is a thin, cached wrapper around `extractSymbols` (the same
 * extractor used by `/api/workspace/symbols`). The IDE calls this on
 * every file open + every editor change to refresh the outline; without
 * caching that means re-parsing the file on every keystroke. We cache
 * per-path for 5 seconds, which is long enough to dedupe burst calls
 * (open file + render outline + immediate re-render) but short enough
 * that real edits show up promptly.
 *
 * The cache is keyed by `userId:wsName:relPath` (so different users /
 * workspaces don't collide). Entries expire after 5s regardless of
 * freshness — we don't stat the file because the IDE already invalidates
 * on its own file-watch events. The `cached: true` flag in the response
 * tells the client whether it got a fresh parse or a cached one.
 *
 * Rate limited at 60/min/user (outline refreshes are frequent but cheap).
 */
export const dynamic = "force-dynamic";

const MAX_PATH_LEN = 300;
const CACHE_TTL_MS = 5_000;

interface CacheEntry {
  symbols: SymbolInfo[];
  language: SymbolLanguage;
  fetchedAt: number;
}
const outlineCache = new Map<string, CacheEntry>();

function cacheKey(userId: string, wsName: string, rel: string): string {
  return `${userId}:${wsName}:${rel}`;
}

export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  // 60/min/user — outline refreshes are frequent but cheap; this is enough
  // headroom for typing + tab-switching without being a DoS vector.
  const limited = await withRateLimit(req, `ws-outline:${user.id}`, {
    capacity: 60,
    refillPerSec: 60 / 60,
  });
  if (limited) return limited;

  const url = new URL(req.url);
  const rel = (url.searchParams.get("path") || "").trim();
  if (!rel) return apiError("Missing path query.", 400);
  if (rel.length > MAX_PATH_LEN) {
    return apiError(`Path too long (max ${MAX_PATH_LEN} chars).`, 400);
  }
  if (rel.includes("..")) {
    return apiError("Path traversal is not allowed.", 400);
  }

  // Resolve language from extension BEFORE reading the file (so we can
  // short-circuit unsupported file types without a disk read).
  const language: SymbolLanguage | null = languageFromExt(rel);
  if (!language) {
    // Unsupported extension — empty outline. Don't pollute the cache.
    return ok({ symbols: [], path: rel, language: null, cached: false });
  }

  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);

  const key = cacheKey(user.id, ws.name, rel);
  const cached = outlineCache.get(key);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return ok({
      symbols: cached.symbols,
      path: rel,
      language: cached.language,
      cached: true,
    });
  }

  let file: { path: string; content: string; size: number };
  try {
    file = await readFileWs(user.id, ws.name, rel, undefined, ws.rootDir);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "read failed";
    if (msg === "File not found.") return apiError(msg, 404);
    if (msg === "Invalid path.") return apiError(msg, 400);
    return apiError(msg, 400);
  }

  const symbols: SymbolInfo[] = extractSymbols(file.content, language);

  outlineCache.set(key, {
    symbols,
    language,
    fetchedAt: now,
  });

  // Opportunistic GC: drop any expired entries so the cache can't grow
  // unbounded across many files / long sessions. Cheap because we only
  // walk on cache misses, not on every hit.
  if (outlineCache.size > 200) {
    for (const [k, v] of outlineCache) {
      if (now - v.fetchedAt >= CACHE_TTL_MS) {
        outlineCache.delete(k);
      }
    }
  }

  return ok({ symbols, path: rel, language, cached: false });
});
