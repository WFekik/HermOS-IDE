// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { McpPanel } from "./mcp-panel";
import { useAppStore } from "@/stores/app-store";
import { apiGet } from "@/lib/api-client";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
  ApiRequestError: class ApiRequestError extends Error {
    status = 500;
  },
}));

describe("McpPanel", () => {
  const createMcpServer = vi.fn();
  const updateMcpServer = vi.fn();
  const connectMcpServer = vi.fn();
  const disconnectMcpServer = vi.fn();
  const deleteMcpServer = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    connectMcpServer.mockResolvedValue(true);
    updateMcpServer.mockResolvedValue({
      id: "mcp-1",
      name: "postgres",
      transport: "stdio",
      status: "disconnected",
    });
    createMcpServer.mockResolvedValue({
      id: "mcp-2",
      name: "other",
      transport: "stdio",
      status: "disconnected",
    });
    useAppStore.setState({
      mcpServers: [
        {
          id: "mcp-1",
          name: "postgres",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-postgres"],
          status: "disconnected",
          tools: [],
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      createMcpServer,
      updateMcpServer,
      connectMcpServer,
      disconnectMcpServer,
      deleteMcpServer,
    });
  });

  afterEach(cleanup);

  it("calls update instead of create on Reconfigure and omits unsafe repositoryUrl links", async () => {
    vi.mocked(apiGet).mockResolvedValue({
      servers: [
        {
          id: "reg-pg",
          name: "postgres",
          title: "PostgreSQL",
          description: "Read-only SQL",
          version: "1.0.0",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-postgres"],
          envVars: [],
          repositoryUrl: "javascript:alert(1)",
        },
        {
          id: "reg-gh",
          name: "github",
          title: "GitHub",
          description: "GitHub API",
          version: "1.0.0",
          transport: "stdio",
          command: "npx",
          args: [],
          envVars: [],
          repositoryUrl: "https://github.com/modelcontextprotocol/servers",
        },
      ],
      nextCursor: null,
      source: "registry",
    });

    render(<McpPanel />);

    fireEvent.mouseDown(screen.getByRole("tab", { name: /Discover Store/i }));
    fireEvent.click(screen.getByRole("tab", { name: /Discover Store/i }));

    await screen.findByText("PostgreSQL");

    // Unsafe javascript: URL is not rendered as a link; valid https:// link is rendered
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe("https://github.com/modelcontextprotocol/servers");

    // Clicking Reconfigure on existing server updates instead of creating duplicate
    fireEvent.click(screen.getByRole("button", { name: "Reconfigure" }));
    fireEvent.click(await screen.findByRole("button", { name: "Install & Connect" }));

    await waitFor(() => {
      expect(updateMcpServer).toHaveBeenCalledWith(
        "mcp-1",
        expect.objectContaining({ name: "postgres", transport: "stdio" }),
      );
    });
    expect(createMcpServer).not.toHaveBeenCalled();
    expect(connectMcpServer).toHaveBeenCalledWith("mcp-1");
  });
});
