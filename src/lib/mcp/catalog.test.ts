import { describe, expect, it } from "vitest";
import {
  CURATED_MCP_FALLBACK,
  filterMcpFallback,
  isOfflineFriendlyMcpServer,
} from "./catalog";

describe("mcp/catalog offline helpers", () => {
  it("identifies offline-friendly local MCP servers vs cloud-keyed servers", () => {
    const fsServer = CURATED_MCP_FALLBACK.find((s) => s.name === "filesystem");
    const memoryServer = CURATED_MCP_FALLBACK.find((s) => s.name === "memory");
    const githubServer = CURATED_MCP_FALLBACK.find((s) => s.name === "github");
    const braveServer = CURATED_MCP_FALLBACK.find((s) => s.name === "brave-search");

    expect(fsServer && isOfflineFriendlyMcpServer(fsServer)).toBe(true);
    expect(memoryServer && isOfflineFriendlyMcpServer(memoryServer)).toBe(true);
    expect(githubServer && isOfflineFriendlyMcpServer(githubServer)).toBe(false);
    expect(braveServer && isOfflineFriendlyMcpServer(braveServer)).toBe(false);
  });

  it("filters curated MCP fallback entries by query and offlineOnly flag", () => {
    const offline = filterMcpFallback("", "", { offlineOnly: true });
    expect(offline.some((s) => s.name === "filesystem")).toBe(true);
    expect(offline.some((s) => s.name === "github")).toBe(false);

    const mem = filterMcpFallback("memory", "stdio", { offlineOnly: true });
    expect(mem.map((s) => s.name)).toEqual(["memory"]);
  });
});
