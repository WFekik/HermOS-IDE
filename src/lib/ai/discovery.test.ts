import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildDiscoveryBlock } from "./discovery";
import { db } from "@/lib/db";
import { scanWorkspaceSkills } from "@/lib/skills/loader";

vi.mock("@/lib/db", () => ({
  db: {
    user: { findUnique: vi.fn() },
    mcpServer: { findMany: vi.fn() },
    plugin: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/skills/loader", () => ({
  scanWorkspaceSkills: vi.fn(() => []),
}));

const mockUserFind = vi.mocked(db.user.findUnique);
const mockMcpFind = vi.mocked(db.mcpServer.findMany);
const mockPluginFind = vi.mocked(db.plugin.findMany);
const mockScanWorkspaceSkills = vi.mocked(scanWorkspaceSkills);

describe("buildDiscoveryBlock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUserFind.mockResolvedValue({ id: "sys-1" } as never);
    mockMcpFind.mockResolvedValue([]);
    mockPluginFind.mockResolvedValue([]);
    mockScanWorkspaceSkills.mockReturnValue([]);
  });

  it("includes systemUser MCP servers with real tool inputSchema and filters by allowedMcpServerIds", async () => {
    mockMcpFind.mockResolvedValue([
      {
        id: "mcp-sys",
        userId: "sys-1",
        name: "github",
        status: "connected",
        tools: JSON.stringify([
          {
            name: "search_issues",
            description: "Search GitHub issues",
            inputSchema: {
              type: "object",
              properties: { q: { type: "string" }, limit: { type: "number" } },
              required: ["q"],
            },
          },
        ]),
      },
      {
        id: "mcp-user",
        userId: "u1",
        name: "local-db",
        status: "connected",
        tools: JSON.stringify([{ name: "query", description: "Run SQL" }]),
      },
    ] as never);

    const all = await buildDiscoveryBlock("u1");
    expect(all).toContain('### MCP Server: "github"');
    expect(all).toContain("`search_issues` (q*: string, limit?: number): Search GitHub issues");
    expect(all).toContain('### MCP Server: "local-db"');

    const filtered = await buildDiscoveryBlock("u1", { allowedMcpServerIds: ["mcp-user"] });
    expect(filtered).not.toContain('### MCP Server: "github"');
    expect(filtered).toContain('### MCP Server: "local-db"');

    const none = await buildDiscoveryBlock("u1", { allowedMcpServerIds: [] });
    expect(none).not.toContain("## Connected MCP Servers");
  });

  it("surfaces connected MCP servers without tool metadata and registered-but-disconnected ones", async () => {
    mockMcpFind.mockResolvedValue([
      { id: "mcp-1", userId: "u1", name: "figma", status: "connected", tools: null },
      { id: "mcp-off", userId: "u1", name: "notion", status: "disconnected", tools: null },
    ] as never);

    const block = await buildDiscoveryBlock("u1");
    expect(block).toContain('### MCP Server: "figma"');
    expect(block).toContain("still callable via mcp_call");
    expect(block).toContain("## Registered MCP Servers (not connected)");
    expect(block).toContain("`notion` (disconnected)");

    const filtered = await buildDiscoveryBlock("u1", { allowedMcpServerIds: ["mcp-1"] });
    expect(filtered).not.toContain("`notion`");
  });

  it("surfaces DB and workspace SKILL.md skills with progressive disclosure and respects user disabled overrides", async () => {
    mockPluginFind.mockResolvedValue([
      {
        id: "p-sys-1",
        userId: "sys-1",
        name: "disabled-sys-skill",
        type: "skill",
        description: "Sys desc",
        enabled: true,
        manifest: null,
      },
      {
        id: "p-usr-1",
        userId: "u1",
        name: "disabled-sys-skill",
        type: "skill",
        description: "Sys desc",
        enabled: false,
        manifest: null,
      },
      {
        id: "p-usr-2",
        userId: "u1",
        name: "security-review",
        type: "skill",
        description: "Audit code for vulnerabilities",
        enabled: true,
        manifest: JSON.stringify({ instructions: "# Sec\nCheck inputs" }),
      },
    ] as never);

    mockScanWorkspaceSkills.mockReturnValue([
      {
        id: "ws-skill-1",
        name: "repo-conventions",
        description: "Repo coding conventions",
        version: "1.0.0",
        scope: "workspace",
        source: ".agents/skills",
        filePath: "/ws/.agents/skills/repo-conventions/SKILL.md",
        instructions: "# Rules",
        allowedTools: [],
        enabled: true,
      },
    ]);

    const block = await buildDiscoveryBlock("u1", { workspaceDir: "/ws" });
    expect(block).toContain("## Active Skills");
    expect(block).toContain("load_skill({ name })");
    expect(block).toContain("`security-review`: Audit code for vulnerabilities");
    expect(block).toContain("`repo-conventions` (.agents/skills): Repo coding conventions");
    expect(block).not.toContain("disabled-sys-skill");
  });
});
