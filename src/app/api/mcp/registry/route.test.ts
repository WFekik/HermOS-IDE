import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const fetchWithSsrfMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn(async () => ({ id: "user-1", email: "local@hermos.dev" })),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn(async () => null),
}));

vi.mock("@/lib/ai/ssrf-fetch", () => ({
  fetchWithSsrf: fetchWithSsrfMock,
}));

import { GET } from "./route";
import { CURATED_MCP_FALLBACK } from "@/lib/mcp/catalog";

describe("GET /api/mcp/registry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const g = globalThis as unknown as { __hermosMcpRegistryCache?: Map<string, unknown> };
    g.__hermosMcpRegistryCache?.clear();
  });

  it("parses official MCP registry v0.1 entries and caches subsequent queries", async () => {
    fetchWithSsrfMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          servers: [
            {
              server: {
                name: "io.github.modelcontextprotocol/server-fetch",
                description: "Web content fetching and conversion",
                version: "0.6.2",
                packages: [
                  {
                    registryType: "npm",
                    identifier: "@modelcontextprotocol/server-fetch",
                    environmentVariables: [
                      {
                        name: "CUSTOM_UA",
                        description: "User-Agent header",
                        isRequired: false,
                        isSecret: false,
                      },
                    ],
                  },
                ],
              },
            },
            {
              server: {
                name: "com.example/remote-docs",
                description: "Remote docs server",
                version: "1.0.0",
                remotes: [
                  {
                    type: "streamable-http",
                    url: "https://mcp.example.com/mcp",
                    headers: [
                      { name: "Authorization", isRequired: true, isSecret: true },
                    ],
                  },
                ],
              },
            },
          ],
          metadata: { nextCursor: "cursor-2" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const req1 = new NextRequest("http://localhost:3000/api/mcp/registry?q=fetch&limit=10");
    const res1 = await GET(req1);
    expect(res1.status).toBe(200);
    const body1 = await res1.json();
    expect(body1.source).toBe("registry");
    expect(body1.nextCursor).toBe("cursor-2");
    expect(body1.servers).toHaveLength(2);
    expect(body1.servers[0]).toMatchObject({
      name: "fetch",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-fetch"],
      packageName: "@modelcontextprotocol/server-fetch",
    });
    expect(body1.servers[1]).toMatchObject({
      name: "remote-docs",
      transport: "streamable-http",
      url: "https://mcp.example.com/mcp",
    });

    const req2 = new NextRequest("http://localhost:3000/api/mcp/registry?q=fetch&limit=10");
    const res2 = await GET(req2);
    const body2 = await res2.json();
    expect(body2.source).toBe("cache");
    expect(fetchWithSsrfMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to filtered curated real MCP packages when offline", async () => {
    fetchWithSsrfMock.mockRejectedValueOnce(new Error("ENOTFOUND registry.modelcontextprotocol.io"));

    const req = new NextRequest("http://localhost:3000/api/mcp/registry?q=github");
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe("fallback");
    expect(body.warning).toContain("ENOTFOUND");
    expect(body.servers.length).toBeGreaterThan(0);
    expect(body.servers[0].id).toContain("github");
    expect(CURATED_MCP_FALLBACK.length).toBeGreaterThanOrEqual(5);
  });

  it("evicts oldest entries when registryCache reaches max capacity", async () => {
    for (let i = 0; i < 105; i++) {
      fetchWithSsrfMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ servers: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const res = await GET(new NextRequest(`http://localhost:3000/api/mcp/registry?q=item-${i}`));
      expect(res.status).toBe(200);
    }
    const g = globalThis as unknown as { __hermosMcpRegistryCache?: Map<string, unknown> };
    expect(g.__hermosMcpRegistryCache?.size).toBe(100);
  });
});
