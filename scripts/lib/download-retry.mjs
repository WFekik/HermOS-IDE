// Shared retry helper for release-build artifact downloads.
//
// CI agents occasionally hit transient network faults (DNS resolution
// failures, TLS resets, connection resets, 5xx responses) while fetching
// Node.js distributions or Prisma engines. A single unretried request kills
// the whole release job even though the failure is not a code defect.
//
// This helper retries with exponential backoff and only retries errors that
// are plausibly transient. Deterministic failures (missing artifact, HTTP
// 404, checksum mismatch) are never retried, so a genuinely broken URL
// still fails fast and loudly.

import { execFileSync as nodeExecFileSync } from "node:child_process";

export const DEFAULT_ATTEMPTS = 5;
export const DEFAULT_BASE_DELAY_MS = 2_000;
export const DEFAULT_MAX_DELAY_MS = 30_000;

/**
 * Retryable curl exit codes.
 *  6  — could not resolve host (DNS)
 *  7  — failed to connect
 * 18  — partial transfer
 * 28  — operation timed out
 * 35  — SSL connect error
 * 52  — empty reply from server
 * 56  — failure receiving network data
 */
const RETRYABLE_CURL_EXIT_CODES = new Set([6, 7, 18, 28, 35, 52, 56]);

/** HTTP statuses that indicate a transient server-side condition. */
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export function isRetryableCurlExitCode(code) {
  return RETRYABLE_CURL_EXIT_CODES.has(code);
}

export function isRetryableHttpStatus(status) {
  return RETRYABLE_HTTP_STATUSES.has(status);
}

/**
 * Classify a Node `child_process` error raised by `execFileSync`.
 * Returns "retryable" or "fatal" so callers never retry deterministic faults.
 */
export function classifyExecError(error) {
  const code = error?.code;
  if (typeof code === "number") {
    return isRetryableCurlExitCode(code) ? "retryable" : "fatal";
  }
  // `execFileSync` surfaces the child's exit status on the thrown error as
  // `status`; curl's own exit code arrives as `code`, but keep `status` as a
  // secondary source for robustness.
  const status = error?.status;
  if (typeof status === "number") {
    return isRetryableCurlExitCode(status) ? "retryable" : "fatal";
  }
  // ENOENT (tool missing) and spawn failures are environmental but not
  // transient — retrying them would only delay the failure.
  return "fatal";
}

/**
 * Exponential backoff delay for a given attempt (1-based), capped so a
 * long-running retry chain never sleeps for an unreasonable amount.
 */
export function backoffDelayMs(
  attempt,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
) {
  const exponent = Math.max(0, attempt - 1);
  return Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
}

/**
 * Blocking sleep without spinning the CPU, used by the synchronous retry
 * path (the sidecar provisioning script is synchronous by design).
 */
export function syncSleep(ms) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

/**
 * Run `operation` with retries and exponential backoff.
 *
 * `operation` receives the 1-based attempt number and must either return a
 * value or throw. `shouldRetry(error, attempt)` decides whether a failure is
 * transient; returning false aborts immediately and rethrows.
 *
 * The last error is rethrown once the attempt budget is exhausted so CI
 * still fails with the original diagnostic.
 */
export async function withRetry(operation, options = {}) {
  const {
    attempts = DEFAULT_ATTEMPTS,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    shouldRetry = () => true,
    onRetry = () => {},
    sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;

  if (attempts < 1) throw new Error(`withRetry: attempts must be >= 1 (got ${attempts})`);

  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      const canRetry = attempt < attempts && shouldRetry(error, attempt);
      if (!canRetry) {
        if (attempt < attempts) {
          onRetry({ attempt, error, willRetry: false });
        }
        throw error;
      }
      const delayMs = backoffDelayMs(attempt, baseDelayMs, maxDelayMs);
      onRetry({ attempt, error, delayMs, willRetry: true });
      await sleepFn(delayMs);
    }
  }

  throw lastError;
}

/**
 * Synchronous variant of `withRetry` for scripts that cannot await.
 */
export function withRetrySync(operation, options = {}) {
  const {
    attempts = DEFAULT_ATTEMPTS,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    shouldRetry = () => true,
    onRetry = () => {},
    sleepFn = syncSleep,
  } = options;

  if (attempts < 1) throw new Error(`withRetrySync: attempts must be >= 1 (got ${attempts})`);

  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return operation(attempt);
    } catch (error) {
      lastError = error;
      const canRetry = attempt < attempts && shouldRetry(error, attempt);
      if (!canRetry) {
        if (attempt < attempts) {
          onRetry({ attempt, error, willRetry: false });
        }
        throw error;
      }
      const delayMs = backoffDelayMs(attempt, baseDelayMs, maxDelayMs);
      onRetry({ attempt, error, delayMs, willRetry: true });
      sleepFn(delayMs);
    }
  }

  throw lastError;
}

/**
 * Download a URL to a local path using curl, retrying transient network
 * faults. Verification (checksums) stays OUTSIDE this helper so a corrupted
 * download is never retried silently.
 */
export function downloadWithCurlRetry(url, destination, options = {}) {
  const {
    curlArgs = [],
    execFile = nodeExecFileSync,
    stdio = "inherit",
    attempts = DEFAULT_ATTEMPTS,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    log = console.log,
    label = url,
    sleepFn = syncSleep,
  } = options;

  return withRetrySync(
    (attempt) => {
      log(`[download] attempt ${attempt}/${attempts}: ${label}`);
      execFile("curl", ["-fsSL", ...curlArgs, "-o", destination, url], { stdio });
      return destination;
    },
    {
      attempts,
      baseDelayMs,
      maxDelayMs,
      shouldRetry: (error) => classifyExecError(error) === "retryable",
      onRetry: ({ attempt, error, delayMs, willRetry }) => {
        if (!willRetry) {
          log(`[download] fatal error for ${label}: ${error?.message ?? error}`);
          return;
        }
        log(
          `[download] transient failure for ${label} (attempt ${attempt}): ${error?.message ?? error} — retrying in ${delayMs}ms`,
        );
      },
      sleepFn,
      label,
    },
  );
}

/**
 * Fetch a URL, retrying transient network faults and retryable HTTP
 * statuses. Non-2xx responses that are not retryable are surfaced as an
 * error so callers fail fast on a missing artifact.
 */
export async function fetchWithRetry(url, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    attempts = DEFAULT_ATTEMPTS,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    log = console.log,
    label = url,
    sleepFn,
    ...fetchOptions
  } = options;

  if (typeof fetchImpl !== "function") {
    throw new Error("fetchWithRetry: no fetch implementation available");
  }

  return withRetry(
    async (attempt) => {
      log(`[download] attempt ${attempt}/${attempts}: ${label}`);
      let response;
      try {
        response = await fetchImpl(url, fetchOptions);
      } catch (error) {
        // Network-level faults (DNS, TLS, reset) are transient by nature.
        const wrapped = new Error(`[download] request failed for ${label}: ${error?.message ?? error}`);
        wrapped.cause = error;
        wrapped.transient = true;
        throw wrapped;
      }
      if (!response.ok) {
        const error = new Error(`[download] HTTP ${response.status} ${response.statusText} for ${label}`);
        error.status = response.status;
        error.transient = isRetryableHttpStatus(response.status);
        throw error;
      }
      return response;
    },
    {
      attempts,
      baseDelayMs,
      maxDelayMs,
      shouldRetry: (error) => error?.transient === true,
      onRetry: ({ attempt, error, delayMs, willRetry }) => {
        if (!willRetry) {
          log(`[download] fatal error for ${label}: ${error?.message ?? error}`);
          return;
        }
        log(
          `[download] transient failure for ${label} (attempt ${attempt}): ${error?.message ?? error} — retrying in ${delayMs}ms`,
        );
      },
      sleepFn,
      label,
    },
  );
}
