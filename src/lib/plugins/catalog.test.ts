import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CURATED_PLUGINS_CATALOG,
  filterPluginsCatalog,
  getPluginCatalog,
  isLocalOfflinePlugin,
  resetPluginCatalogCache,
} from "./catalog";

// The catalog fetch is SSRF-gated (fetchWithSsrf validates DNS before the
// request), so tests stub that module instead of global.fetch — the example
// host below intentionally does not resolve.
const { fetchWithSsrfMock } = vi.hoisted(() => ({ fetchWithSsrfMock: vi.fn() }));
vi.mock("@/lib/ai/ssrf-fetch", () => ({ fetchWithSsrf: fetchWithSsrfMock }));

describe("plugins/catalog offline & caching", () => {
  beforeEach(() => {
    resetPluginCatalogCache();
    fetchWithSsrfMock.mockReset();
  });

  afterEach(() => {
    resetPluginCatalogCache();
  });

  it("identifies local offline-capable plugins accurately", () => {
    const gitDiag = CURATED_PLUGINS_CATALOG.find((p) => p.id === "hermos-workspace-git-summary");
    const slack = CURATED_PLUGINS_CATALOG.find((p) => p.id === "hermos-slack-webhook");
    expect(gitDiag).toBeDefined();
    expect(slack).toBeDefined();
    expect(isLocalOfflinePlugin(gitDiag!)).toBe(true);
    expect(isLocalOfflinePlugin(slack!)).toBe(false);

    const offlineOnly = filterPluginsCatalog(CURATED_PLUGINS_CATALOG, { offlineOnly: true });
    expect(offlineOnly.map((p) => p.id)).toEqual(["hermos-workspace-git-summary"]);
  });

  it("falls back to curated catalog immediately when offline without throwing", async () => {
    fetchWithSsrfMock.mockRejectedValue(new Error("ENOTFOUND"));

    const res = await getPluginCatalog({ remoteUrl: "https://plugins.example.com/catalog.json" });
    expect(res.source).toBe("curated");
    expect(res.plugins.length).toBe(CURATED_PLUGINS_CATALOG.length);
  });

  it("uses cache when fresh and falls back to stale cache when remote fails later", async () => {
    const remoteEntry = {
      ...CURATED_PLUGINS_CATALOG[0],
      id: "remote-plugin-1",
      title: "Remote Plugin One",
    };
    fetchWithSsrfMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ plugins: [remoteEntry] }),
    });

    const live = await getPluginCatalog({ remoteUrl: "https://plugins.example.com/catalog.json" });
    expect(live.source).toBe("remote");
    expect(live.plugins.map((p) => p.id)).toEqual(["remote-plugin-1"]);

    const cached = await getPluginCatalog({ remoteUrl: "https://plugins.example.com/catalog.json" });
    expect(cached.source).toBe("cache");
    expect(fetchWithSsrfMock).toHaveBeenCalledTimes(1);

    fetchWithSsrfMock.mockRejectedValueOnce(new Error("network offline"));
    const stale = await getPluginCatalog({
      remoteUrl: "https://plugins.example.com/catalog.json",
      forceRefresh: true,
    });
    expect(stale.source).toBe("stale-cache");
    expect(stale.plugins.map((p) => p.id)).toEqual(["remote-plugin-1"]);
  });
});
