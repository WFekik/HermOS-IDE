// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  getInstanceToken,
  getCachedInstanceToken,
  fetchWithInstanceToken,
  INSTANCE_TOKEN_HEADER,
  INSTANCE_TOKEN_QUERY,
  subscribeInstanceToken,
  withInstanceTokenQuery,
  withInstanceTokenUrl,
  __resetInstanceToken,
} from "./instance-token";

const mockInvoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => mockInvoke(...args) }));

function setTauriEnv(on: boolean) {
  if (on) {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  } else {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  }
}

describe("instance-token", () => {
  beforeEach(() => {
    __resetInstanceToken();
    mockInvoke.mockReset();
  });

  afterEach(() => {
    setTauriEnv(false);
    __resetInstanceToken();
    vi.unstubAllGlobals();
  });

  it("resolves null outside Tauri (dev/standalone) without invoking IPC", async () => {
    setTauriEnv(false);
    await expect(getInstanceToken()).resolves.toBeNull();
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(getCachedInstanceToken()).toBeNull();
  });

  it("fetches and caches the token via Tauri IPC in desktop mode", async () => {
    setTauriEnv(true);
    mockInvoke.mockResolvedValue("abc123token");
    await expect(getInstanceToken()).resolves.toBe("abc123token");
    expect(mockInvoke).toHaveBeenCalledWith("get_instance_token");
    // Second call is served from cache - no additional IPC round-trip.
    await expect(getInstanceToken()).resolves.toBe("abc123token");
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(getCachedInstanceToken()).toBe("abc123token");
  });

  it("notifies subscribers when the token is published", async () => {
    setTauriEnv(true);
    mockInvoke.mockResolvedValue("pub-token");
    const listener = vi.fn();
    const unsubscribe = subscribeInstanceToken(listener);
    await getInstanceToken();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    __resetInstanceToken();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("degrades to null when IPC rejects or returns a non-string", async () => {
    setTauriEnv(true);
    mockInvoke.mockRejectedValueOnce(new Error("bridge down"));
    await expect(getInstanceToken()).resolves.toBeNull();

    __resetInstanceToken();
    mockInvoke.mockResolvedValueOnce(undefined);
    await expect(getInstanceToken()).resolves.toBeNull();
  });

  it("does NOT cache a null miss — a later call re-probes once the token is published", async () => {
    setTauriEnv(true);
    // Boot race: the shell is still scanning ports, so the token is not yet
    // published. The first resolve must not stick as null forever.
    mockInvoke.mockResolvedValueOnce(null);
    await expect(getInstanceToken()).resolves.toBeNull();
    expect(getCachedInstanceToken()).toBeNull();

    // Next request re-probes and now gets the token.
    mockInvoke.mockResolvedValueOnce("late-token");
    await expect(getInstanceToken()).resolves.toBe("late-token");
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it("exposes the exact header name the server enforces", () => {
    expect(INSTANCE_TOKEN_HEADER).toBe("x-hermos-instance-token");
  });

  describe("withInstanceTokenQuery (SSE fallback)", () => {
    it("appends the token as a query param to /api/ URLs", () => {
      expect(withInstanceTokenQuery("/api/events?channels=todos", "tok")).toBe(
        "/api/events?channels=todos&hermosInstanceToken=tok",
      );
      expect(withInstanceTokenQuery("/api/workspace/watch", "tok")).toBe(
        "/api/workspace/watch?hermosInstanceToken=tok",
      );
    });

    it("URL-encodes the token and passes through when no token or non-API URL", () => {
      expect(withInstanceTokenQuery("/api/events", "a b&c")).toBe(
        "/api/events?hermosInstanceToken=a%20b%26c",
      );
      expect(withInstanceTokenQuery("/api/events", null)).toBe("/api/events");
      expect(withInstanceTokenQuery("https://x.test/api/events", "tok")).toBe(
        "https://x.test/api/events",
      );
    });

    it("is idempotent, preserves a URL hash, and ignores foreign token params", () => {
      expect(withInstanceTokenQuery("/api/events?hermosInstanceToken=existing", "tok")).toBe(
        "/api/events?hermosInstanceToken=existing",
      );
      expect(withInstanceTokenQuery("/api/events?token=foreign", "tok")).toBe(
        "/api/events?token=foreign&hermosInstanceToken=tok",
      );
      expect(withInstanceTokenQuery("/api/events#latest", "tok")).toBe(
        "/api/events?hermosInstanceToken=tok#latest",
      );
      expect(withInstanceTokenQuery("/api/events#hermosInstanceToken=in-hash", "tok")).toBe(
        "/api/events?hermosInstanceToken=tok#hermosInstanceToken=in-hash",
      );
    });

    it("exposes the app-specific query param name the server reads", () => {
      expect(INSTANCE_TOKEN_QUERY).toBe("hermosInstanceToken");
    });
  });

  describe("withInstanceTokenUrl", () => {
    it("appends the cached token and is idempotent", async () => {
      setTauriEnv(true);
      mockInvoke.mockResolvedValue("boot-token");
      await getInstanceToken();
      expect(withInstanceTokenUrl("/api/workspace/file?raw=true&path=a.png")).toBe(
        "/api/workspace/file?raw=true&path=a.png&hermosInstanceToken=boot-token",
      );
      expect(
        withInstanceTokenUrl(withInstanceTokenUrl("/api/backup")),
      ).toBe("/api/backup?hermosInstanceToken=boot-token");
      expect(withInstanceTokenUrl("https://example.com/api/x")).toBe(
        "https://example.com/api/x",
      );
    });

    it("is a no-op before the token resolves", () => {
      expect(withInstanceTokenUrl("/api/attachments/a1")).toBe("/api/attachments/a1");
    });
  });

  describe("fetchWithInstanceToken", () => {
    it("attaches the token header to same-origin /api requests and preserves caller headers", async () => {
      setTauriEnv(true);
      mockInvoke.mockResolvedValue("tok-1");
      const mockFetch = vi.fn().mockResolvedValue(new Response("{}"));
      vi.stubGlobal("fetch", mockFetch);

      await fetchWithInstanceToken("/api/workspace/file", {
        method: "PUT",
        headers: { Accept: "application/json" },
      });

      const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("/api/workspace/file");
      const headers = new Headers(init.headers);
      expect(headers.get(INSTANCE_TOKEN_HEADER)).toBe("tok-1");
      expect(headers.get("accept")).toBe("application/json");
    });

    it("omits the header outside desktop", async () => {
      setTauriEnv(false);
      const mockFetch = vi.fn().mockResolvedValue(new Response("{}"));
      vi.stubGlobal("fetch", mockFetch);

      await fetchWithInstanceToken("/api/workspace/file", { method: "POST" });

      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(new Headers(init.headers).get(INSTANCE_TOKEN_HEADER)).toBeNull();
    });

    it("never sends the token to external or non-/api URLs", async () => {
      setTauriEnv(true);
      mockInvoke.mockResolvedValue("secret");
      await getInstanceToken();
      const mockFetch = vi.fn().mockResolvedValue(new Response("{}"));
      vi.stubGlobal("fetch", mockFetch);

      await fetchWithInstanceToken("https://example.com/api/steal");
      await fetchWithInstanceToken("/assets/logo.png");

      for (const [, init] of mockFetch.mock.calls as Array<[string, RequestInit]>) {
        expect(new Headers(init.headers).get(INSTANCE_TOKEN_HEADER)).toBeNull();
      }
    });
  });
});