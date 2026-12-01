import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CURATED_PLUGINS_CATALOG,
  filterPluginsCatalog,
  getPluginCatalog,
  isLocalOfflinePlugin,
  resetPluginCatalogCache,
} from "./catalog";

describe("plugins/catalog offline & caching", () => {
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    resetPluginCatalogCache();
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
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
    global.fetch = vi.fn().mockRejectedValue(new Error("ENOTFOUND")) as unknown as typeof global.fetch;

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
    const fetchMock = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ plugins: [remoteEntry] }),
    });
    global.fetch = fetchMock as unknown as typeof global.fetch;

    const live = await getPluginCatalog({ remoteUrl: "https://plugins.example.com/catalog.json" });
    expect(live.source).toBe("remote");
    expect(live.plugins.map((p) => p.id)).toEqual(["remote-plugin-1"]);

    const cached = await getPluginCatalog({ remoteUrl: "https://plugins.example.com/catalog.json" });
    expect(cached.source).toBe("cache");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockRejectedValueOnce(new Error("network offline"));
    const stale = await getPluginCatalog({
      remoteUrl: "https://plugins.example.com/catalog.json",
      forceRefresh: true,
    });
    expect(stale.source).toBe("stale-cache");
    expect(stale.plugins.map((p) => p.id)).toEqual(["remote-plugin-1"]);
  });
});
