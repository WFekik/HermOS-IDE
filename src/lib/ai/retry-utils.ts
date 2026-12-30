/**
 * Utility functions for AI provider error classification, retry header parsing,
 * exponential backoff retry execution, and fail-fast latency optimizations.
 */

/**
 * Strip HTML tags and normalize whitespace in error body strings.
 */
export function stripHtml(s: string): string {
  return s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Extract HTTP status code from an Error instance, error message string, or error object.
 */
export function getErrorStatusCode(err: unknown): number | null {
  if (err && typeof err === "object") {
    if ("status" in err && typeof (err as { status?: unknown }).status === "number") {
      return (err as { status: number }).status;
    }
    if ("statusCode" in err && typeof (err as { statusCode?: unknown }).statusCode === "number") {
      return (err as { statusCode: number }).statusCode;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/(?:status|code|returned|HTTP)\s*:?\s*(\d{3})/i);
  if (match) {
    const code = parseInt(match[1], 10);
    if (!isNaN(code) && code >= 400 && code < 600) return code;
  }
  return null;
}

/** Parses HTTP Retry-After or rate-limit reset headers into milliseconds (or null if unparseable). */
export function parseRetryHeader(val: string | null | undefined): number | null {
  if (!val) return null;
  const s = String(val).trim();
  if (!s) return null;

  if (/^[\d.]+\s*ms$/i.test(s)) {
    const ms = parseFloat(s);
    return !isNaN(ms) && ms > 0 ? ms : null;
  }
  if (/^[\d.]+\s*s$/i.test(s)) {
    const sec = parseFloat(s);
    return !isNaN(sec) && sec > 0 ? sec * 1000 : null;
  }

  const num = parseFloat(s);
  if (!isNaN(num) && num > 0) {
    if (num > 1e12) {
      const diff = num - Date.now();
      return diff > 0 ? diff : 1000;
    }
    if (num > 1e9) {
      const diff = num * 1000 - Date.now();
      return diff > 0 ? diff : 1000;
    }
    return num < 1000 ? num * 1000 : num;
  }

  const parsedDate = Date.parse(s);
  if (!isNaN(parsedDate)) {
    const diff = parsedDate - Date.now();
    return diff > 0 ? diff : 1000;
  }

  return null;
}

/**
 * Check if status or message indicates a non-retryable error.
 * Non-retryable: HTTP 401, 403, 404, 422, Auth/Key errors, Context window overflow.
 */
export function isNonRetryableError(status: number | null, msg?: string): boolean {
  if (status !== null && [401, 403, 404, 422].includes(status)) return true;
  if (msg && /unauthorized|invalid api key|invalid_api_key|model_not_found|model not found|permission_denied|quota_exceeded|quota exceeded|insufficient_quota|insufficient quota|account_deactivated|credit_balance_too_low|context_length_exceeded|context window|prompt tokens limit exceeded|maximum context length/i.test(msg)) {
    return true;
  }
  return false;
}

/**
 * Checks whether an error represents an explicit TCP connection refusal (e.g. local server stopped).
 */
export function isConnectionRefusedError(err: unknown): boolean {
  if (!err) return false;
  const code = String((err as any)?.code || (err as any)?.cause?.code || "");
  if (/ECONNREFUSED/i.test(code)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /ECONNREFUSED/i.test(msg);
}

/**
 * Checks whether an error represents a transient network or DNS failure.
 */
export function isNetworkError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  const code = String((err as any)?.code || (err as any)?.cause?.code || "");
  return (
    /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|fetch failed|network|socket hang up|DNS resolution failed|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET_TIMEOUT/i.test(
      msg,
    ) ||
    /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH/i.test(
      code,
    )
  );
}

/**
 * Classifies an error as transient (retryable HTTP 429/5xx, network drops)
 * vs permanent (400-404/422, auth/quota failures).
 */
export function isTransientStreamError(err: unknown): boolean {
  if (!err) return false;
  // Caller-marked permanent errors (e.g. a Groq TPM no-fit after we already
  // trimmed as far as possible) must fail fast — retrying cannot help because
  // the request is deterministically over quota.
  if ((err as { permanent?: unknown })?.permanent === true) return false;
  if (
    err instanceof Error &&
    (err.message === "Aborted" ||
      err.message === "__NO_KEY__" ||
      err.message === "__NO_MODEL__" ||
      err.message.startsWith("Provider headers timeout:") ||
      err.message.startsWith("Stream idle timeout:"))
  ) {
    return false;
  }

  const status = getErrorStatusCode(err);
  const msg = err instanceof Error ? err.message : String(err);

  if (isNonRetryableError(status, msg)) {
    return false;
  }

  // Non-retryable HTTP client errors (fail fast immediately)
  if (status !== null) {
    if ([400, 401, 403, 404, 422].includes(status)) return false;
    if ([408, 409, 429, 500, 502, 503, 504, 529].includes(status)) return true;
  }

  // Network level transient errors
  if (isNetworkError(err)) {
    return true;
  }

  // 429 / 5xx error text
  if (
    /429|rate limit|too many requests|408|request timeout|500|502|503|504|529|overloaded|engine_overloaded|service unavailable|temporarily unavailable|bad gateway|gateway timeout/i.test(
      msg,
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Provider is hot: overloaded/capacity responses (502/503/504/529) behave
 * like rate limits under load — they clear on their own within seconds to
 * minutes, so they share the wide 429 retry ladder instead of failing fast.
 */
export function isOverloadedError(err: unknown): boolean {
  if (!err) return false;
  const status = getErrorStatusCode(err);
  if (status !== null && [502, 503, 504, 529].includes(status)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /overloaded_error|engine_overloaded|overloaded|service unavailable|temporarily unavailable|bad gateway|gateway timeout|capacity exceeded|server is overloaded/i.test(
    msg,
  );
}

export function isRateLimitedError(err: unknown): boolean {
  if (!err) return false;
  const status = getErrorStatusCode(err);
  if (status === 429) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /429|rate limit|too many requests|quota|tpm|tokens per minute/i.test(msg);
}

/**
 * Permanent DNS failure: the hostname does not resolve and retrying will not
 * change that (NXDOMAIN). Transient resolver outages surface as EAI_AGAIN and
 * keep the normal network ladder.
 */
export function isPermanentDnsError(err: unknown): boolean {
  const code = String((err as { code?: unknown })?.code || (err as { cause?: { code?: unknown } })?.cause?.code || "");
  return /ENOTFOUND|EAI_NONAME/.test(code);
}

/**
 * Shared retry ladder for agent stream loops: rate limits and overloaded
 * providers are expected under shared keys / hot capacity (15 attempts),
 * network connectivity drops get 10 attempts to ride out connection
 * recovery, and other transient errors get 6.
 */
export function retryAttemptLimit(
  is429: boolean,
  isNetwork = false,
  isPermanentDns = false,
  isLocalConnectionRefused = false,
  isOverloaded = false,
): number {
  if (is429 || isOverloaded) return 15;
  if (isLocalConnectionRefused) return 1;
  if (isPermanentDns) return 2;
  if (isNetwork) return 10;
  return 6;
}

/**
 * Exponential backoff with jitter. `isHot` (429 or overloaded) honors the
 * provider Retry-After header up to five minutes and grows to a three-minute
 * cap; other transients cap at 30s.
 */
export function retryBackoffMs(attempt: number, isHot: boolean, headerMs: number | null): number {
  if (isHot && headerMs !== null && headerMs > 0) return Math.min(headerMs, 300_000);
  const delay = (isHot ? 2000 : 1000) * Math.pow(2, attempt) + Math.random() * 500;
  return isHot ? Math.min(delay, 180_000) : Math.min(delay, 30_000);
}

/**
 * Cumulative backoff budget per model call: hot providers may legitimately
 * need many retries, but total sleep is bounded so a persistently hot
 * provider cannot stall a run for an hour. Returns the delay to actually
 * wait, or null when the cumulative budget is exhausted.
 */
export const RETRY_TOTAL_BUDGET_MS = 600_000;

export interface ProviderStreamTimeouts {
  /** Deadline waiting for HTTP response headers (null = unlimited). */
  headersMs: number | null;
  /** Deadline waiting for first SSE chunk / prefill (null = unlimited). */
  prefillMs: number | null;
  /** Idle deadline between SSE chunks once generation has started. */
  generationIdleMs: number;
  /** Overall deadline for non-tool compaction/summary calls. */
  summaryMs: number;
}

const SLOW_QUEUE_PROVIDERS: ReadonlySet<string> = new Set([
  "nvidia",
  "openrouter",
  "kilo",
  "zen",
]);

/**
 * Per-provider stream deadlines so queued partner endpoints (e.g. NVIDIA NIM
 * GLM/Kimi models) are not cut off at 2 minutes while still failing dead
 * connections promptly.
 */
export function resolveProviderStreamTimeouts(
  providerId: string | undefined | null,
  isLocal = false,
): ProviderStreamTimeouts {
  if (isLocal) {
    return {
      headersMs: null,
      prefillMs: null,
      generationIdleMs: 600_000,
      summaryMs: 240_000,
    };
  }
  const normalized = (providerId ?? "").trim().toLowerCase();
  if (SLOW_QUEUE_PROVIDERS.has(normalized)) {
    return {
      headersMs: 480_000,
      prefillMs: 480_000,
      generationIdleMs: 180_000,
      summaryMs: 300_000,
    };
  }
  return {
    headersMs: 180_000,
    prefillMs: 180_000,
    generationIdleMs: 120_000,
    summaryMs: 180_000,
  };
}

export function retryDelayWithinBudget(
  waitedMs: number,
  delayMs: number,
  budgetMs: number = RETRY_TOTAL_BUDGET_MS,
): number | null {
  return waitedMs + delayMs <= budgetMs ? delayMs : null;
}

/** Normalize provider finish-reason spellings to the internal vocabulary. */
export function normalizeFinishReason(reason: string | undefined | null): string | undefined {
  if (!reason) return undefined;
  const r = reason.trim().toLowerCase();
  if (r === "max_tokens" || r === "max_output_tokens" || r === "length_limit") return "length";
  return reason;
}

/** Abort-aware sleep: resolves false immediately when the signal fires. */
async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (signal?.aborted) return false;
    await new Promise((r) => setTimeout(r, Math.min(250, ms - (Date.now() - start))));
  }
  return !signal?.aborted;
}

/**
 * Retry a function through the shared agent ladder: transient errors
 * (429/overloaded/network/5xx) retry with exponential backoff + jitter,
 * honoring provider Retry-After for hot providers; non-transient errors
 * (400/401/403/404/422, auth, quota, context overflow) fail fast. Backoff
 * sleeps abort promptly when `signal` fires. `opts.maxRetries`, when given,
 * caps total attempts; otherwise the ladder decides per error class.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts?: { maxRetries?: number; baseDelayMs?: number; signal?: AbortSignal; maxTotalWaitMs?: number },
): Promise<T> {
  let lastErr: unknown;
  let waitedMs = 0;
  const totalBudget = opts?.maxTotalWaitMs ?? RETRY_TOTAL_BUDGET_MS;
  for (let attempt = 0; ; attempt++) {
    if (opts?.signal?.aborted) throw new Error("Aborted");
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientStreamError(err)) break;

      const isHot = isRateLimitedError(err) || isOverloadedError(err);
      const ladder = retryAttemptLimit(
        isRateLimitedError(err),
        isNetworkError(err),
        isPermanentDnsError(err),
        isConnectionRefusedError(err),
        isOverloadedError(err),
      );
      const limit = opts?.maxRetries !== undefined ? Math.min(opts.maxRetries, ladder) : ladder;
      if (attempt >= limit - 1) break;

      const headerMs = (err as any)?.retryAfterMs || parseRetryHeader((err as any)?.retryAfter);
      let delay = retryBackoffMs(attempt, isHot, headerMs);
      if (opts?.baseDelayMs !== undefined && !(isHot && headerMs)) {
        delay = Math.min(opts.baseDelayMs * Math.pow(2, attempt) + Math.random() * 500, isHot ? 180_000 : 30_000);
      }

      if (retryDelayWithinBudget(waitedMs, delay, totalBudget) === null) break;
      waitedMs += delay;

      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[retry] attempt ${attempt + 1}/${limit} after ${Math.round(delay)}ms: ${msg.slice(0, 120)}`,
      );
      const completed = await sleepAbortable(delay, opts?.signal);
      if (!completed) throw new Error("Aborted");
    }
  }
  throw lastErr;
}
