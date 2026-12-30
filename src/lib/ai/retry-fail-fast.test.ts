import { describe, test, expect, vi } from "vitest";
import {
  isTransientStreamError,
  isNetworkError,
  isConnectionRefusedError,
  isPermanentDnsError,
  isOverloadedError,
  isRateLimitedError,
  normalizeFinishReason,
  retryDelayWithinBudget,
  getErrorStatusCode,
  parseRetryHeader,
  stripHtml,
  withRetry,
  retryAttemptLimit,
  retryBackoffMs,
  resolveProviderStreamTimeouts,
} from "./retry-utils";

describe("Retry & Fail-Fast — Latency Optimization & Retry Unification", () => {
  describe("shared agent retry ladder", () => {
    test("gives 429s and overloaded providers 15 attempts, network errors 10, other transients 6", () => {
      expect(retryAttemptLimit(true)).toBe(15);
      expect(retryAttemptLimit(false, false, false, false, true)).toBe(15);
      expect(retryAttemptLimit(false, true)).toBe(10);
      expect(retryAttemptLimit(false, false)).toBe(6);
    });

    test("a permanently unresolvable host aborts the agent retry ladder early", () => {
      // NXDOMAIN does not heal between retries; the ladder would otherwise burn
      // ~10 attempts and a minute of backoff on a typo'd base URL.
      expect(retryAttemptLimit(false, true, true)).toBe(2);
      expect(retryAttemptLimit(false, false, true)).toBe(2);
      // Rate limits still win: a 429 from a reachable host is the real cause.
      expect(retryAttemptLimit(true, true, true)).toBe(15);
    });

    test("classifies only NXDOMAIN-style resolver codes as permanent", () => {
      expect(isPermanentDnsError(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }))).toBe(true);
      expect(isPermanentDnsError(Object.assign(new Error("EAI_NONAME"), { code: "EAI_NONAME" }))).toBe(true);
      expect(isPermanentDnsError(Object.assign(new Error("wrapped"), { cause: { code: "ENOTFOUND" } }))).toBe(true);
      // Transient resolver outage: must keep the normal network ladder.
      expect(isPermanentDnsError(Object.assign(new Error("EAI_AGAIN"), { code: "EAI_AGAIN" }))).toBe(false);
      expect(isPermanentDnsError(Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" }))).toBe(false);
      expect(isPermanentDnsError(new Error("socket hang up"))).toBe(false);
      expect(isPermanentDnsError(null)).toBe(false);
    });

    test("transient backoff is capped at 30 seconds across late attempts", () => {
      expect(retryBackoffMs(9, false, null)).toBe(30_000);
      expect(retryBackoffMs(6, false, null)).toBe(30_000);
    });

    test("429 backoff honors Retry-After capped at five minutes", () => {
      expect(retryBackoffMs(0, true, 5000)).toBe(5000);
      expect(retryBackoffMs(0, true, 999_999)).toBe(300_000);
    });

    test("429 backoff without Retry-After header is capped at three minutes across late attempts", () => {
      expect(retryBackoffMs(14, true, null)).toBe(180_000);
      expect(retryBackoffMs(8, true, null)).toBe(180_000);
    });

    test("transient backoff grows exponentially with jitter", () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const base = 1000 * Math.pow(2, attempt);
        const delay = retryBackoffMs(attempt, false, 5000);
        expect(delay).toBeGreaterThanOrEqual(base);
        expect(delay).toBeLessThan(base + 500);
      }
    });
  });

  describe("stripHtml", () => {
    test("removes HTML tags and normalizes whitespace", () => {
      expect(stripHtml("<h1>Error 404</h1><p>Not  Found</p>")).toBe("Error 404 Not Found");
      expect(stripHtml("  <div class='err'>   Unauthorized   </div> ")).toBe("Unauthorized");
    });
  });

  describe("getErrorStatusCode", () => {
    test("extracts status code from error objects with status or statusCode property", () => {
      expect(getErrorStatusCode({ status: 404 })).toBe(404);
      expect(getErrorStatusCode({ statusCode: 503 })).toBe(503);
    });

    test("extracts status code from error message strings", () => {
      expect(getErrorStatusCode(new Error("Provider returned 429: Too Many Requests"))).toBe(429);
      expect(getErrorStatusCode(new Error("HTTP 401 Unauthorized"))).toBe(401);
      expect(getErrorStatusCode("Status code 500 Internal Server Error")).toBe(500);
    });

    test("returns null for errors without numeric status codes", () => {
      expect(getErrorStatusCode(new Error("Network connection dropped"))).toBeNull();
      expect(getErrorStatusCode("Random string")).toBeNull();
    });
  });

  describe("parseRetryHeader", () => {
    test("parses second-based retry values", () => {
      expect(parseRetryHeader("5")).toBe(5000);
      expect(parseRetryHeader("2.5")).toBe(2500);
      expect(parseRetryHeader("10s")).toBe(10000);
    });

    test("parses millisecond-based retry values", () => {
      expect(parseRetryHeader("500ms")).toBe(500);
      expect(parseRetryHeader("3000ms")).toBe(3000);
    });

    test("parses Unix timestamps and HTTP Date strings", () => {
      const futureMs = Date.now() + 4000;
      const unixSec = Math.floor(futureMs / 1000);
      const headerVal = String(unixSec);
      const parsed = parseRetryHeader(headerVal);
      expect(parsed).not.toBeNull();
      expect(parsed!).toBeGreaterThan(0);
      expect(parsed!).toBeLessThanOrEqual(5000);

      const httpDate = new Date(futureMs).toUTCString();
      const dateParsed = parseRetryHeader(httpDate);
      expect(dateParsed).not.toBeNull();
      expect(dateParsed!).toBeGreaterThan(0);
      expect(dateParsed!).toBeLessThanOrEqual(5000);
    });

    test("returns null for null, undefined, or empty values", () => {
      expect(parseRetryHeader(null)).toBeNull();
      expect(parseRetryHeader(undefined)).toBeNull();
      expect(parseRetryHeader("   ")).toBeNull();
    });
  });

  describe("isTransientStreamError (Error Classification)", () => {
    test("instant fail-fast (false) for non-retryable HTTP statuses 400, 401, 403, 404, 422", () => {
      expect(isTransientStreamError({ status: 400 })).toBe(false);
      expect(isTransientStreamError({ status: 401 })).toBe(false);
      expect(isTransientStreamError({ status: 403 })).toBe(false);
      expect(isTransientStreamError({ status: 404 })).toBe(false);
      expect(isTransientStreamError({ status: 422 })).toBe(false);

      expect(isTransientStreamError(new Error("Provider returned 401: Unauthorized"))).toBe(false);
      expect(isTransientStreamError(new Error("Provider returned 404: Not Found"))).toBe(false);
    });

    test("instant fail-fast (false) for abort and missing key signals", () => {
      expect(isTransientStreamError(new Error("Aborted"))).toBe(false);
      expect(isTransientStreamError(new Error("__NO_KEY__"))).toBe(false);
      expect(isTransientStreamError(new Error("__NO_MODEL__"))).toBe(false);
    });

    test("instant fail-fast (false) for caller-marked permanent errors, even as 429", () => {
      const gate = Object.assign(new Error("Provider returned 429: Free usage limit reached."), {
        status: 429,
        permanent: true,
      });
      expect(isTransientStreamError(gate)).toBe(false);
    });

    test("instant fail-fast (false) for non-retryable keywords", () => {
      expect(isTransientStreamError(new Error("Invalid API key provided"))).toBe(false);
      expect(isTransientStreamError(new Error("model_not_found: The model does not exist"))).toBe(false);
      expect(isTransientStreamError(new Error("Quota exceeded for account"))).toBe(false);
      expect(isTransientStreamError(new Error("Context window overflow: prompt tokens exceed limit"))).toBe(false);
      expect(isTransientStreamError(new Error("maximum context length is 8192"))).toBe(false);
    });

    test("retryable (true) for HTTP statuses 429, 500, 502, 503, 504, 529", () => {
      expect(isTransientStreamError({ status: 429 })).toBe(true);
      expect(isTransientStreamError({ status: 500 })).toBe(true);
      expect(isTransientStreamError({ status: 502 })).toBe(true);
      expect(isTransientStreamError({ status: 503 })).toBe(true);
      expect(isTransientStreamError({ status: 504 })).toBe(true);
      expect(isTransientStreamError({ status: 529 })).toBe(true);

      expect(isTransientStreamError(new Error("Provider returned 500: Internal Error"))).toBe(true);
      expect(isTransientStreamError(new Error("Provider returned 429: Rate limit exceeded"))).toBe(true);
    });

    test("retryable (true) for network dropouts, socket errors, and DNS resolution failures", () => {
      expect(isTransientStreamError(new Error("read ECONNRESET"))).toBe(true);
      expect(isTransientStreamError(new Error("connect ETIMEDOUT 1.1.1.1:443"))).toBe(true);
      expect(isTransientStreamError(new Error("TypeError: fetch failed"))).toBe(true);
      expect(isTransientStreamError(new Error("socket hang up"))).toBe(true);
      expect(isTransientStreamError(new Error('DNS resolution failed for host "api.openai.com": network may be offline'))).toBe(true);
      expect(isTransientStreamError(Object.assign(new Error("getaddrinfo ENOTFOUND api.anthropic.com"), { code: "ENOTFOUND" }))).toBe(true);
      expect(isTransientStreamError(Object.assign(new Error("getaddrinfo EAI_AGAIN openrouter.ai"), { code: "EAI_AGAIN" }))).toBe(true);
      expect(isNetworkError(new Error('DNS resolution failed for host "api.openai.com"'))).toBe(true);
      expect(isNetworkError(Object.assign(new Error("network error"), { code: "ENOTFOUND" }))).toBe(true);
    });
  });

  describe("withRetry Capping & Backoff", () => {
    test("fails fast immediately on non-transient 401 error (1 attempt total)", async () => {
      let attempts = 0;
      const fn = vi.fn().mockImplementation(async () => {
        attempts++;
        const err = new Error("Provider returned 401: Unauthorized");
        (err as any).status = 401;
        throw err;
      });

      await expect(withRetry(fn)).rejects.toThrow("401");
      expect(attempts).toBe(1);
    });

    test("rides the full ladder (6 attempts) on transient 500 error", async () => {
      let attempts = 0;
      const fn = vi.fn().mockImplementation(async () => {
        attempts++;
        const err = new Error("Provider returned 500: Internal Server Error");
        (err as any).status = 500;
        throw err;
      });

      await expect(withRetry(fn, { baseDelayMs: 1 })).rejects.toThrow("500");
      expect(attempts).toBe(6);
    });

    test("rides the full ladder (15 attempts) on transient 429 rate limit error", async () => {
      let attempts = 0;
      const fn = vi.fn().mockImplementation(async () => {
        attempts++;
        const err = new Error("Provider returned 429: Rate Limit Exceeded");
        (err as any).status = 429;
        (err as any).retryAfterMs = 1;
        throw err;
      });

      await expect(withRetry(fn, { baseDelayMs: 1 })).rejects.toThrow("429");
      expect(attempts).toBe(15);
    });

    test("respects an explicit maxRetries cap below the ladder", async () => {
      let attempts = 0;
      const fn = vi.fn().mockImplementation(async () => {
        attempts++;
        const err = new Error("Provider returned 429: Rate Limit Exceeded");
        (err as any).status = 429;
        (err as any).retryAfterMs = 1;
        throw err;
      });

      await expect(withRetry(fn, { maxRetries: 3, baseDelayMs: 1 })).rejects.toThrow("429");
      expect(attempts).toBe(3);
    });

    test("aborts promptly during a long Retry-After backoff", async () => {
      const controller = new AbortController();
      const fn = vi.fn().mockImplementation(async () => {
        const err = new Error("Provider returned 429: Rate Limit Exceeded");
        (err as any).status = 429;
        (err as any).retryAfterMs = 300_000;
        throw err;
      });

      const started = Date.now();
      const promise = withRetry(fn, { signal: controller.signal });
      setTimeout(() => controller.abort(), 30);
      await expect(promise).rejects.toThrow("Aborted");
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(fn).toHaveBeenCalledTimes(1);
    });

    test("spaced quota phrasing is permanent, not hot-retryable", () => {
      expect(isTransientStreamError(new Error("Provider returned 429: quota exceeded for this account"))).toBe(false);
      expect(isTransientStreamError(new Error("insufficient quota remaining"))).toBe(false);
      expect(isRateLimitedError(new Error("Provider returned 429: rate limit exceeded"))).toBe(true);
    });

    test("cumulative retry budget caps total backoff", () => {
      expect(retryDelayWithinBudget(0, 5_000)).toBe(5_000);
      expect(retryDelayWithinBudget(599_000, 5_000)).toBeNull();
      expect(retryDelayWithinBudget(595_000, 5_000)).toBe(5_000);
    });

    test("withRetry stops when the cumulative wait budget would be exceeded", async () => {
      let attempts = 0;
      const fn = vi.fn().mockImplementation(async () => {
        attempts++;
        const err = new Error("Provider returned 429: Rate Limit Exceeded");
        (err as any).status = 429;
        (err as any).retryAfterMs = 50;
        throw err;
      });
      await expect(withRetry(fn, { maxTotalWaitMs: 120 })).rejects.toThrow("429");
      // 50ms waits fit twice (100ms), the third would exceed 120ms total.
      expect(attempts).toBe(3);
    });

    test("normalizes finish-reason spellings to length", () => {
      expect(normalizeFinishReason("length")).toBe("length");
      expect(normalizeFinishReason("MAX_TOKENS")).toBe("length");
      expect(normalizeFinishReason("max_output_tokens")).toBe("length");
      expect(normalizeFinishReason("stop")).toBe("stop");
      expect(normalizeFinishReason(undefined)).toBeUndefined();
    });

    test("classifies overloaded providers and 408s as retryable hot errors", () => {
      expect(isOverloadedError({ status: 503 })).toBe(true);
      expect(isOverloadedError({ status: 529 })).toBe(true);
      expect(isOverloadedError(new Error("Anthropic error: overloaded_error"))).toBe(true);
      expect(isOverloadedError(new Error("503 Service Unavailable - try again"))).toBe(true);
      expect(isOverloadedError(new Error("Provider returned 400: bad request"))).toBe(false);
      expect(isRateLimitedError({ status: 429 })).toBe(true);
      expect(isRateLimitedError(new Error("Rate limit exceeded for TPM"))).toBe(true);
      expect(isTransientStreamError({ status: 408 })).toBe(true);
      expect(isTransientStreamError(new Error("Request Timeout"))).toBe(true);
    });

    test("succeeds on 2nd attempt if transient error resolves", async () => {
      let attempts = 0;
      const fn = vi.fn().mockImplementation(async () => {
        attempts++;
        if (attempts === 1) {
          const err = new Error("Provider returned 503: Service Unavailable");
          (err as any).status = 503;
          throw err;
        }
        return "success";
      });

      const res = await withRetry(fn, { baseDelayMs: 1 });
      expect(res).toBe("success");
      expect(attempts).toBe(2);
    });

    test("classifies HTTP 422 Unprocessable Entity as client rejection (non-transient)", () => {
      expect(isTransientStreamError({ status: 422 })).toBe(false);
      expect(isTransientStreamError(new Error("Provider returned 422: Unprocessable Entity"))).toBe(false);
    });

    test("classifies ECONNREFUSED and fails fast for local stopped servers without retrying", () => {
      expect(
        isConnectionRefusedError(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED" })),
      ).toBe(true);
      expect(
        isConnectionRefusedError(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } })),
      ).toBe(true);
      expect(
        isConnectionRefusedError(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })),
      ).toBe(false);
      expect(
        isConnectionRefusedError(Object.assign(new Error("nxdomain"), { code: "ENOTFOUND" })),
      ).toBe(false);

      // Dead local server fails immediately on attempt 1 rather than sleeping 150s+
      expect(retryAttemptLimit(false, true, false, true)).toBe(1);
      expect(retryAttemptLimit(false, false, false, true)).toBe(1);
      // 429 rate-limit still retains rate-limit attempts
      expect(retryAttemptLimit(true, true, false, true)).toBe(15);
    });

    test("fails fast on explicit provider headers and stream idle timeouts instead of looping 10x", () => {
      expect(
        isTransientStreamError(
          new Error("Provider headers timeout: no response for NVIDIA NIM (kimi) after 480s."),
        ),
      ).toBe(false);
      expect(
        isTransientStreamError(
          new Error("Stream idle timeout: no chunk received for 180s."),
        ),
      ).toBe(false);
    });

    test("gives queued cloud providers longer queue/prefill patience than standard cloud while keeping local unlimited", () => {
      const nvidia = resolveProviderStreamTimeouts("nvidia");
      expect(nvidia.headersMs).toBe(480_000);
      expect(nvidia.prefillMs).toBe(480_000);
      expect(nvidia.generationIdleMs).toBe(180_000);
      expect(nvidia.summaryMs).toBe(300_000);

      expect(resolveProviderStreamTimeouts("openrouter").headersMs).toBe(480_000);
      expect(resolveProviderStreamTimeouts("kilo").headersMs).toBe(480_000);
      expect(resolveProviderStreamTimeouts("zen").headersMs).toBe(480_000);

      const anthropic = resolveProviderStreamTimeouts("anthropic");
      expect(anthropic.headersMs).toBe(180_000);
      expect(anthropic.prefillMs).toBe(180_000);
      expect(anthropic.generationIdleMs).toBe(120_000);

      const local = resolveProviderStreamTimeouts("ollama", true);
      expect(local.headersMs).toBeNull();
      expect(local.prefillMs).toBeNull();
      expect(local.generationIdleMs).toBe(600_000);
    });
  });
});
