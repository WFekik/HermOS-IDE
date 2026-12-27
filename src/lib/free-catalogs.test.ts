import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchWithSsrf: vi.fn(),
}));

vi.mock("@/lib/ai/ssrf-fetch", () => ({
  fetchWithSsrf: (...args: unknown[]) => mocks.fetchWithSsrf(...args),
}));

import {
  loadFreePublicCatalogs,
  peekFreePublicCatalog,
  resetFreeCatalogCacheForTests,
} from "./free-catalogs";

describe("free-catalogs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFreeCatalogCacheForTests();
  });

  it("loads and caches only free text chat models for openrouter and kilo (not puter)", async () => {
    const zeroPricing = {
      prompt: "0",
      completion: "0",
      request: "0",
      image: "0",
      web_search: "0",
      internal_reasoning: "0",
      input_cache_read: "0",
      input_cache_write: "0",
    };
    const textArchitecture = {
      modality: "text->text",
      input_modalities: ["text"],
      output_modalities: ["text"],
    };
    mocks.fetchWithSsrf.mockImplementation(async (url: string) => {
      if (url.includes("openrouter.ai")) {
        return {
          ok: true,
          json: async () => ({
            data: [
              {
                id: "vendor/paid-model",
                architecture: textArchitecture,
                pricing: { ...zeroPricing, prompt: "0.5", completion: "1.0" },
              },
              {
                id: "vendor/free-model:free",
                context_length: 128000,
                architecture: textArchitecture,
                pricing: zeroPricing,
              },
              {
                id: "vendor/embed-free:free",
                architecture: textArchitecture,
                pricing: zeroPricing,
              },
              {
                id: "vendor/request-fee:free",
                architecture: textArchitecture,
                pricing: { ...zeroPricing, request: "0.0001" },
              },
              {
                id: "vendor/cache-fee:free",
                architecture: textArchitecture,
                pricing: { ...zeroPricing, input_cache_read: "0.01" },
              },
              {
                id: "vendor/explicit-paid:free",
                isFree: false,
                architecture: textArchitecture,
                pricing: zeroPricing,
              },
              {
                id: "vendor/image-out:free",
                architecture: { ...textArchitecture, output_modalities: ["image", "text"] },
                pricing: zeroPricing,
              },
              {
                id: "vendor/audio-out:free",
                modalities: { output: ["audio"] },
                pricing: zeroPricing,
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          data: [
            {
              id: "z/other:free",
              architecture: textArchitecture,
              pricing: zeroPricing,
            },
            {
              id: "kilo-auto/free",
              context_window: 200000,
              architecture: textArchitecture,
              pricing: zeroPricing,
            },
            {
              id: "anthropic/paid",
              architecture: textArchitecture,
              pricing: { ...zeroPricing, prompt: "3", completion: "15" },
            },
            {
              id: "kilo/explicit-paid",
              isFree: false,
              architecture: textArchitecture,
              pricing: zeroPricing,
            },
          ],
        }),
      };
    });

    await loadFreePublicCatalogs();

    expect(peekFreePublicCatalog("openrouter")?.map((m) => m.id)).toEqual(["vendor/free-model:free"]);
    expect(peekFreePublicCatalog("kilo")?.map((m) => m.id)).toEqual(["kilo-auto/free", "z/other:free"]);
    expect(peekFreePublicCatalog("puter")).toBeUndefined();

    // Subsequent call hits cache instead of re-fetching.
    mocks.fetchWithSsrf.mockClear();
    await loadFreePublicCatalogs();
    expect(mocks.fetchWithSsrf).not.toHaveBeenCalled();
  });

  it("fails open when upstream endpoints error", async () => {
    mocks.fetchWithSsrf.mockRejectedValue(new Error("offline"));
    await expect(loadFreePublicCatalogs()).resolves.toBeUndefined();
    expect(peekFreePublicCatalog("openrouter")).toBeUndefined();
  });

  it("evicts stale globalThis cache entries for providers removed from public catalogs", () => {
    const g = globalThis as typeof globalThis & {
      __hermosFreeCatalogCache?: Map<string, { models: Array<{ id: string; name: string }>; fetchedAt: number }>;
    };
    g.__hermosFreeCatalogCache = new Map([
      ["puter", { models: [{ id: "stale-puter-model", name: "stale-puter-model" }], fetchedAt: Date.now() }],
    ]);

    expect(peekFreePublicCatalog("puter")).toBeUndefined();
    expect(g.__hermosFreeCatalogCache.has("puter")).toBe(false);
  });
});
