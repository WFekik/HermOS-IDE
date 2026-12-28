import { describe, it, expect, vi, afterEach } from "vitest";
import type { UpdateCheckResult } from "@/lib/updater";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

const WINDOWS_TAURI = () => {
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });
};

describe("Windows Store-distributed updater behavior", () => {
  afterEach(async () => {
    mockInvoke.mockReset();
    const { __resetInstallChannelCacheForTests } = await import("@/lib/updater");
    __resetInstallChannelCacheForTests();
    vi.unstubAllGlobals();
  });

  it("isStoreDistributed detects Windows desktop builds only", async () => {
    const { isStoreDistributed } = await import("@/lib/updater");

    expect(isStoreDistributed()).toBe(false);

    WINDOWS_TAURI();
    expect(isStoreDistributed()).toBe(true);

    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" });
    expect(isStoreDistributed()).toBe(false);
  });

  it("checkForUpdates on MSIX points newer Store releases at the Store listing", async () => {
    WINDOWS_TAURI();
    mockInvoke
      .mockResolvedValueOnce("msix")
      .mockResolvedValueOnce({ status: "available", version: "1.2.0", mandatory: false });

    const { checkForUpdates, MSSTORE_URL } = await import("@/lib/updater");
    const result = await checkForUpdates(false);

    expect(result.status).toBe("available");
    const available = result as Extract<UpdateCheckResult, { status: "available" }>;
    expect(available.releaseUrl).toBe(MSSTORE_URL);
    expect(available.latestVersion).toBe("1.2.0");
    expect(available.source).toBe("msstore");
  });

  it("checkForUpdates on MSIX reports a failed check when both StoreContext and catalog are unreachable", async () => {
    WINDOWS_TAURI();
    mockInvoke
      .mockResolvedValueOnce("msix")
      .mockResolvedValueOnce({ status: "unavailable", message: "offline" });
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
