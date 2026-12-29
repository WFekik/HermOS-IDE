import { describe, it, expect } from "vitest";
import { resolveIntegrationBrand } from "./integration-brands";

describe("resolveIntegrationBrand", () => {
  it("resolves exact MCP server and plugin names", () => {
    expect(resolveIntegrationBrand("github")).toBe("github");
    expect(resolveIntegrationBrand("slack-webhook")).toBe("slack");
    expect(resolveIntegrationBrand("linear-graphql")).toBe("linear");
    expect(resolveIntegrationBrand("discord-webhook")).toBe("discord");
    expect(resolveIntegrationBrand("postgres")).toBe("postgres");
    expect(resolveIntegrationBrand("playwright")).toBe("playwright");
    expect(resolveIntegrationBrand("context7")).toBe("context7");
    expect(resolveIntegrationBrand("git-diagnostics")).toBe("git");
  });

  it("does not mislabel official modelcontextprotocol repo URLs as GitHub", () => {
    expect(
      resolveIntegrationBrand({
        id: "io.github.modelcontextprotocol/server-filesystem",
        name: "filesystem",
        repositoryUrl: "https://github.com/modelcontextprotocol/servers",
        kind: "mcp",
      }),
    ).toBe("filesystem");

    expect(
      resolveIntegrationBrand({
        id: "io.github.modelcontextprotocol/server-memory",
        name: "memory",
        repositoryUrl: "https://github.com/modelcontextprotocol/servers",
        kind: "mcp",
      }),
    ).toBe("memory");

    expect(
      resolveIntegrationBrand({
        id: "io.example/acme-notes",
        name: "acme-notes",
        repositoryUrl: "https://github.com/acme/acme-notes-mcp",
        kind: "mcp",
      }),
    ).toBe("mcp");
  });

  it("resolves brands from packageName, homepage, tags, and falls back by kind", () => {
    expect(
      resolveIntegrationBrand({
        name: "custom-db",
        packageName: "@supabase/mcp-server",
        kind: "mcp",
      }),
    ).toBe("supabase");

    expect(
      resolveIntegrationBrand({
        name: "alerts",
        homepage: "https://hooks.slack.com/services/T00/B00",
        kind: "plugin",
      }),
    ).toBe("slack");

    expect(
      resolveIntegrationBrand({
        name: "my-custom-mcp",
        kind: "mcp",
      }),
    ).toBe("mcp");

    expect(
      resolveIntegrationBrand({
        name: "my-custom-plugin",
        kind: "plugin",
      }),
    ).toBe("neutral");
  });
});
