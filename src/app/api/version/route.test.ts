import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "./route";

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/version", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/version")>();
  return {
    ...actual,
    getAppInfo: vi.fn(() => ({
      version: "1.1.5",
      name: "HermOS IDE",
      channel: "stable" as const,
      buildHash: "abc1234",
      buildDate: "2026-11-26",
      repo: "WFekik/HermOS-IDE",
      repoUrl: "https://github.com/WFekik/HermOS-IDE",
      releasesUrl: "https://github.com/WFekik/HermOS-IDE/releases",
      releasesApiUrl: "https://api.github.com/repos/WFekik/HermOS-IDE/releases",
      isDesktop: true,
    })),
  };
});

describe("GET /api/version", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns local appInfo with update=null when checkRemote is omitted", async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);

    const req = new NextRequest("http://127.0.0.1:3000/api/version");
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.version).toBe("1.1.5");
    expect(body.update).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("queries Microsoft Store Edge API when source=msstore and returns Store update when newer", async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        Payload: {
          Title: "HermOS IDE",
          ShortDescription: "Agentic AI IDE",
          LastModifiedDate: "2026-11-26T00:00:00Z",
          Skus: [
            {
              PackageVersion: "1.2.0.0",
              Architecture: "x64",
            },
          ],
        },
      }),
    });
    vi.stubGlobal("fetch", mockFetch);

    const req = new NextRequest("http://127.0.0.1:3000/api/version?checkRemote=true&source=msstore");
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(String(mockFetch.mock.calls[0][0])).toContain("storeedgefd.dsx.mp.microsoft.com");
    expect(String(mockFetch.mock.calls[0][0])).not.toContain("github.com");

    expect(body.update).toMatchObject({
      hasUpdate: true,
      latestVersion: "1.2.0",
      releaseUrl: "https://apps.microsoft.com/detail/9NJXKNSS00WQ",
      source: "msstore",
    });
  });

  it("prefers WhatsNew release notes over ShortDescription when present in Store payload", async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        Payload: {
          Title: "HermOS IDE",
          ShortDescription: "Marketing blurb",
          WhatsNew: "- Fixed Windows Store update popup",
          Skus: [{ PackageVersion: "1.2.0.0", Architecture: "neutral" }],
        },
      }),
    });
    vi.stubGlobal("fetch", mockFetch);

    const req = new NextRequest("http://127.0.0.1:3000/api/version?checkRemote=true&source=msstore");
    const res = await GET(req);
    const body = await res.json();

    expect(body.update).toMatchObject({
      hasUpdate: true,
      latestVersion: "1.2.0",
      releaseNotes: "- Fixed Windows Store update popup",
      source: "msstore",
    });
  });

  it("falls back from StoreEdgeFD to DisplayCatalog when StoreEdgeFD lacks version metadata", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ Payload: { ProductId: "9NJXKNSS00WQ", Skus: [] } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          Products: [
            {
              LocalizedProperties: [
                { ProductTitle: "HermOS IDE", ShortDescription: "Store build" },
              ],
              DisplaySkuAvailabilities: [
                {
                  Sku: {
                    Properties: {
                      Packages: [
                        {
                          PackageFullName: "walidfekik.HermOSIDE_1.1.6.0_x64__abc123",
                          Architectures: ["x64"],
                        },
                      ],
                    },
                  },
                },
              ],
            },
          ],
        }),
      });
    vi.stubGlobal("fetch", mockFetch);

    const req = new NextRequest("http://127.0.0.1:3000/api/version?checkRemote=true&source=msstore");
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(String(mockFetch.mock.calls[0][0])).toContain("storeedgefd.dsx.mp.microsoft.com");
    expect(String(mockFetch.mock.calls[1][0])).toContain("displaycatalog.mp.microsoft.com");
    expect(body.update).toMatchObject({
      hasUpdate: true,
      latestVersion: "1.1.6",
      releaseUrl: "https://apps.microsoft.com/detail/9NJXKNSS00WQ",
      source: "msstore",
    });
  });

  it("returns hasUpdate=false when Store version matches installed version (never falls back to GitHub)", async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        Payload: {
          Packages: [{ PackageVersion: "1.1.5.0" }],
        },
      }),
    });
    vi.stubGlobal("fetch", mockFetch);

    const req = new NextRequest("http://127.0.0.1:3000/api/version?checkRemote=true&source=msstore");
    const res = await GET(req);
    const body = await res.json();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(body.update).toMatchObject({
      hasUpdate: false,
      latestVersion: "1.1.5",
      source: "msstore",
    });
  });

  it("fails with 503 (never GitHub, never up-to-date) when Microsoft Store catalog endpoints fail", async () => {
    const mockFetch = vi.fn().mockRejectedValue(new Error("Store unreachable"));
    vi.stubGlobal("fetch", mockFetch);

    const req = new NextRequest("http://127.0.0.1:3000/api/version?checkRemote=true&source=msstore");
    const res = await GET(req);
    expect(res.status).toBe(503);
    const body = await res.json();

    expect(body.code).toBe("STORE_CATALOG_UNAVAILABLE");
    for (const [url] of mockFetch.mock.calls) {
      expect(String(url)).not.toContain("github.com");
    }
  });

  it("queries GitHub releases when source is not msstore (macOS/Linux/web)", async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        tag_name: "v1.2.0",
        name: "v1.2.0",
        body: "Release notes",
        published_at: "2026-11-26T00:00:00Z",
        html_url: "https://github.com/WFekik/HermOS-IDE/releases/tag/v1.2.0",
      }),
    });
    vi.stubGlobal("fetch", mockFetch);

    const req = new NextRequest("http://127.0.0.1:3000/api/version?checkRemote=true");
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(String(mockFetch.mock.calls[0][0])).toContain("api.github.com/repos/WFekik/HermOS-IDE/releases/latest");
    expect(body.update).toMatchObject({
      hasUpdate: true,
      latestVersion: "1.2.0",
      releaseName: "v1.2.0",
    });
  });
});
