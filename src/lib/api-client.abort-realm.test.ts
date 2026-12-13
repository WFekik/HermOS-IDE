// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { apiGet, ApiRequestError } from "./api-client";

/**
 * Regression guard for `api-client` under jsdom: composed timeout signals must
 * reach the platform fetch without realm-validation errors, and aborts must
 * surface promptly rather than hanging the request.
 */
describe("api-client cross-realm abort signals (jsdom)", () => {
  it("performs real fetches with a composed timeout signal without realm errors", async () => {
    // Port 9 (discard) is never listening; fetch must fail with a
    // connection error, NOT a TypeError about the signal instance.
    await expect(
      apiGet("http://127.0.0.1:9/api/never", { timeoutMs: 2_000 }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof Error &&
        // undici surfaces ECONNREFUSED as TypeError "fetch failed" — any
        // outcome is fine as long as it is not the realm-validation error.
        !/instance of AbortSignal/.test(e.message),
    );
  });

  it("retries signal-free when undici rejects the cross-realm signal", async () => {
    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      calls++;
      if (calls === 1) {
        // Simulate undici's realm validation rejecting the jsdom signal.
        expect(init?.signal).toBeDefined();
        throw new TypeError('Expected signal ("AbortSignal {}") to be an instance of AbortSignal');
      }
      // Fallback retry must go out WITHOUT a signal (race enforces timeout).
      expect(init?.signal).toBeUndefined();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    try {
      await expect(apiGet("/api/anything")).resolves.toEqual({ ok: true });
      expect(calls).toBe(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("caller abort wins the race against a hanging fallback fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      if (init?.signal) {
        throw new TypeError('Expected signal ("AbortSignal {}") to be an instance of AbortSignal');
      }
      return new Promise<Response>(() => {
        // never resolves — the abort race must reject instead
      });
    });
    try {
      const controller = new AbortController();
      const promise = apiGet("/api/hangs", { signal: controller.signal, timeoutMs: 60_000 });
      setTimeout(() => controller.abort(), 20);
      await expect(promise).rejects.toSatisfy(
        (e: unknown) =>
          typeof e === "object" &&
          e !== null &&
          /aborted/i.test(String((e as { message?: unknown }).message ?? e)),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("ApiRequestError type remains available for error surfaces", () => {
    expect(typeof ApiRequestError).toBe("function");
  });
});
