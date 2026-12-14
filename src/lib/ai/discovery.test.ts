import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildDiscoveryBlock, buildRepoMapSection, rankRepoMapEntries } from "./discovery";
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

describe("repo map ranking", () => {
  it("ranks heavily-imported files first and extracts symbols", () => {
    const ranked = rankRepoMapEntries([
      {
        path: "src/lib/util.ts",
        content: "export function helper() {}\nexport const VERSION = 1;\n",
      },
      {
        path: "src/app/main.ts",
        content: "import { helper } from '../lib/util';\nimport { helper as h2 } from '../lib/util';\nexport function main() {}\n",
      },
      {
        path: "src/app/other.ts",
        content: "import { helper } from '../lib/util';\nexport class Other {}\n",
      },
    ]);
    expect(ranked[0].path).toBe("src/lib/util.ts");
    expect(ranked[0].symbols).toContain("helper");
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
  });

  describe("buildRepoMapSection", () => {
    let dir: string;
    beforeEach(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-repomap-"));
      await fs.mkdir(path.join(dir, "src"), { recursive: true });
      await fs.mkdir(path.join(dir, "node_modules", "pkg"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "src", "core.ts"),
        "export function coreFn() {}\n",
        "utf-8",
      );
      await fs.writeFile(
        path.join(dir, "src", "entry.ts"),
        "import { coreFn } from './core';\ncoreFn();\n",
        "utf-8",
      );
      await fs.writeFile(
        path.join(dir, "node_modules", "pkg", "index.js"),
        "module.exports = 1;\n",
        "utf-8",
      );
      await fs.mkdir(path.join(dir, ".next-build", "dev"), { recursive: true });
      await fs.writeFile(
        path.join(dir, ".next-build", "dev", "generated.js"),
        "export function generatedChunk() {}\n".repeat(50),
        "utf-8",
      );
    });
    afterEach(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    it("builds a ranked section skipping dependency dirs", async () => {
      const section = await buildRepoMapSection(dir);
      expect(section).toContain("## Repository Map (ranked by relevance)");
      expect(section).toContain("src/core.ts — coreFn");
      expect(section.indexOf("src/core.ts")).toBeLessThan(section.indexOf("src/entry.ts"));
      expect(section).not.toContain("node_modules");
      expect(section).not.toContain(".next-build");
    });

    it("respects the char budget", async () => {
      const section = await buildRepoMapSection(dir, 120);
      expect(section.length).toBeLessThanOrEqual(120 + 200);
    });
  });
});
