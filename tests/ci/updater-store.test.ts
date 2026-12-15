import { describe, it, expect, vi, afterEach } from "vitest";
import type { UpdateCheckResult } from "@/lib/updater";

const WINDOWS_TAURI = () => {
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
};

describe("Windows Store-distributed updater behavior", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("isStoreDistributed detects Windows desktop builds only", async () => {
    const { isStoreDistributed } = await import("@/lib/updater");

    // Node/test env: not a Tauri desktop app.
    expect(isStoreDistributed()).toBe(false);

    WINDOWS_TAURI();
    expect(isStoreDistributed()).toBe(true);

    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" });
    expect(isStoreDistributed()).toBe(false);
  });

  it("checkForUpdates on Windows points newer Store releases at the Store listing", async () => {
    WINDOWS_TAURI();
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      json: async () => ({
        version: "1.1.4",
        update: {
          hasUpdate: true,
          latestVersion: "1.2.0",
          releaseName: "v1.2.0",
          source: "msstore",
        },
      }),
    })));

    const { checkForUpdates, MSSTORE_URL } = await import("@/lib/updater");
    const result = await checkForUpdates(false);

    expect(result.status).toBe("available");
    const available = result as Extract<UpdateCheckResult, { status: "available" }>;
    expect(available.releaseUrl).toBe(MSSTORE_URL);
    expect(available.latestVersion).toBe("1.2.0");
    expect(available.source).toBe("msstore");
  });

  it("checkForUpdates on Windows reports a failed check when the Store catalog is unreachable", async () => {
    WINDOWS_TAURI();
    const mockFetch = vi.fn(async () => ({ ok: false, status: 503 }));
    vi.stubGlobal("fetch", mockFetch);

    const { checkForUpdates } = await import("@/lib/updater");
    vi.useFakeTimers();
    try {
      const pending = checkForUpdates(false);
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;

      expect(result.status).toBe("error");
      expect(mockFetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
