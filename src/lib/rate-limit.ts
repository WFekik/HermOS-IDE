/**
 * Token-bucket rate limiter for the local-only app.
 * Buckets are keyed by IP or userId and never throw on backend failures.
 * State persists to `<APP_DATA_DIR>/rate-limits.json` (debounced atomic
 * writes) so limits survive restarts in production; persistence is disabled
 * under NODE_ENV=test unless HERMOS_RATE_LIMIT_FILE is set explicitly
 * ("off" disables it outright).
 */
import fs from "fs";
import path from "path";
import { APP_DATA_DIR } from "@/lib/paths";

export interface RateBucket {
  capacity: number;
  refillPerSec: number;
  tokens: number;
  lastRefill: number;
}

const buckets = new Map<string, RateBucket>();
const BUCKET_TTL_SEC = 3600; // 1 hour inactivity TTL

/** Evicts idle in-memory buckets after TTL expiration. */
export function evictExpiredBuckets(ttlSec = BUCKET_TTL_SEC): number {
  const t = nowSec();
  let evicted = 0;
  for (const [key, bucket] of buckets.entries()) {
    if (t - bucket.lastRefill > ttlSec) {
      buckets.delete(key);
      evicted++;
    }
  }
  return evicted;
}

if (typeof setInterval !== "undefined") {
  setInterval(() => evictExpiredBuckets(), 600_000).unref();
}

export interface RateLimitOptions {
  capacity: number;
  refillPerSec: number;
}

export interface RateLimitResult {
  ok: boolean;
  remaining: number;
  retryAfter: number; // seconds
}

function nowSec(): number {
  return Date.now() / 1000;
}

// -- Persistence (survives restart; best-effort, never throws) ---------------

function persistenceFilePath(): string | null {
  const explicit = process.env.HERMOS_RATE_LIMIT_FILE;
  if (explicit) return explicit === "off" ? null : explicit;
  if (process.env.NODE_ENV === "test") return null;
  if (process.env.HERMOS_RATE_LIMIT_PERSIST === "false") return null;
  return path.join(APP_DATA_DIR, "rate-limits.json");
}

let persistenceLoaded = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function ensurePersistenceLoaded(): void {
  if (persistenceLoaded) return;
  persistenceLoaded = true;
  const file = persistenceFilePath();
  if (!file) return;
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as { buckets?: Array<[string, RateBucket]> };
    if (!Array.isArray(parsed?.buckets)) return;
    const t = nowSec();
    // Clamp persisted values: the file is operator-writable state, so never
    // trust unbounded counts/rates from disk.
    for (const [key, bucket] of parsed.buckets.slice(0, 1200)) {
      if (
        typeof key !== "string" ||
        !bucket ||
        !Number.isFinite(bucket.capacity) ||
        !Number.isFinite(bucket.refillPerSec) ||
        !Number.isFinite(bucket.tokens) ||
        !Number.isFinite(bucket.lastRefill) ||
        t - bucket.lastRefill > BUCKET_TTL_SEC
      ) {
        continue;
      }
      const capacity = Math.min(1_000_000, Math.max(0, bucket.capacity));
      buckets.set(key, {
        capacity,
        refillPerSec: Math.min(1_000_000, Math.max(0, bucket.refillPerSec)),
        tokens: Math.min(capacity, Math.max(0, bucket.tokens)),
        lastRefill: bucket.lastRefill,
      });
    }
  } catch {
    /* missing/corrupt state file — start fresh */
  }
}

/** Flush pending bucket state to disk (also used by tests/shutdown hooks). */
export function flushRateLimitPersistence(): void {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const file = persistenceFilePath();
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: Date.now(), buckets: [...buckets.entries()] }), "utf8");
    fs.renameSync(tmp, file);
  } catch {
    /* persistence is best-effort */
  }
}

function schedulePersistenceSave(): void {
  if (saveTimer || !persistenceFilePath()) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushRateLimitPersistence();
  }, 1000);
  saveTimer.unref?.();
}

// Flush on graceful shutdown so the debounce window can't lose the last
// second of spends on redeploy/restart. Registered once, only when a
// persistence file is actually configured.
if (typeof process !== "undefined" && persistenceFilePath()) {
  const flushOnSignal = (): void => flushRateLimitPersistence();
  process.once("SIGTERM", flushOnSignal);
  process.once("SIGINT", flushOnSignal);
}

/** Token bucket (in-memory fast path, file-persisted across restarts). */
function memoryRateLimit(key: string, opts: RateLimitOptions): RateLimitResult {
  ensurePersistenceLoaded();
  if (buckets.size > 1000) {
    evictExpiredBuckets();
  }
  // Enforce capacity cap by pruning least-recently-refilled buckets.
  if (buckets.size > 1200) {
    while (buckets.size > 1000) {
      let oldestKey: string | null = null;
      let oldestRefill = Infinity;
      for (const [k, b] of buckets) {
        if (b.lastRefill < oldestRefill) {
          oldestRefill = b.lastRefill;
          oldestKey = k;
        }
      }
      if (oldestKey === null) break;
      buckets.delete(oldestKey);
    }
  }

  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = {
      capacity: opts.capacity,
      refillPerSec: opts.refillPerSec,
      tokens: opts.capacity,
      lastRefill: nowSec(),
    };
    buckets.set(key, bucket);
  } else {
    // Current policy wins over persisted state (tightened limits apply
    // immediately after deploy, not after bucket expiry).
    bucket.capacity = opts.capacity;
    bucket.refillPerSec = opts.refillPerSec;
    bucket.tokens = Math.min(bucket.tokens, opts.capacity);
  }

  const t = nowSec();
  const elapsed = t - bucket.lastRefill;
  if (elapsed > 0) {
    bucket.tokens = Math.min(
      bucket.capacity,
      bucket.tokens + elapsed * bucket.refillPerSec,
    );
    bucket.lastRefill = t;
  }

  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    schedulePersistenceSave();
    return { ok: true, remaining: Math.floor(bucket.tokens), retryAfter: 0 };
  }

  const needed = 1 - bucket.tokens;
  const retryAfter = Math.ceil(needed / Math.max(0.0001, bucket.refillPerSec));
  return { ok: false, remaining: 0, retryAfter: Math.max(1, retryAfter) };
}

/** Check and spend token from the in-memory bucket. */
export async function rateLimit(
  key: string,
  opts: RateLimitOptions,
): Promise<RateLimitResult> {
  return memoryRateLimit(key, opts);
}

/**
 * Rate limit presets enforced per HTTP request and keyed per user/IP.
 * Covers auth (10/min), chat and workspace terminal/files (60/min), and general (300/min).
 */
export const RATE_LIMITS = {
  auth: { capacity: 10, refillPerSec: 10 / 60 }, // 10/min/IP
  chat: { capacity: 60, refillPerSec: 1 }, // burst 60, sustained 60/min/user
  terminal: { capacity: 60, refillPerSec: 1 }, // burst 60, sustained 60/min/user
  general: { capacity: 300, refillPerSec: 5 }, // burst 300, sustained 300/min
} as const;

function isProxyTrusted(): boolean {
  return process.env.TRUST_PROXY === "true";
}

/**
 * Extract stable client IP from Headers or record. Validates forwarded headers
 * against TRUST_PROXY configuration and returns "untrusted" for unverifiable chains.
 */
export function clientIpFromHeaders(
  headers: Headers | Record<string, unknown> | null | undefined,
): string {
  const h = (name: string): string | null => {
    if (!headers) return null;
    const v = headers instanceof Headers ? headers.get(name) : headers[name];
    return typeof v === "string" && v.length > 0 ? v : null;
  };
  const xff = h("x-forwarded-for");
  if (xff && isProxyTrusted()) {
    return xff.split(",")[0].trim();
  }
  if (isProxyTrusted()) {
    const xri = h("x-real-ip");
    if (xri) return xri.trim();
  }
  return "untrusted";
}

export function getClientIp(req: Request): string {
  return clientIpFromHeaders(req.headers);
}

/** Apply rate limit; returns 429 NextResponse on rejection or null if allowed. */
import { NextResponse } from "next/server";

/**
 * Bucket keys are scoped to `${clientIp}:${key}` so a remote caller hitting the
 * app over the network cannot draw down (exhaust) the local user's shared
 * bucket — the rate budget is per source IP per action. `getClientIp` returns
 * "untrusted" when no trustworthy proxy headers exist (the common local-only
 * case); cross-user exhaustion is additionally prevented by the
 * requireUser-before-withRateLimit ordering in every route.
 */
export async function withRateLimit(
  req: Request,
  key: string,
  opts: RateLimitOptions,
): Promise<NextResponse | null> {
  const res = await rateLimit(`${getClientIp(req)}:${key}`, opts);
  if (res.ok) return null;
  return NextResponse.json(
    { error: "Rate limit exceeded", code: "RATE_LIMITED", retryAfter: res.retryAfter },
    {
      status: 429,
      headers: {
        "Retry-After": String(res.retryAfter),
        "X-RateLimit-Remaining": "0",
      },
    },
  );
}
