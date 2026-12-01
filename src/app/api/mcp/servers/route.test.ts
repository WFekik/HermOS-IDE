import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  upsert: vi.fn(),
  findMany: vi.fn(),
  disconnectMcpClient: vi.fn(),
  bumpIntegrationsVersion: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: (...args: unknown[]) => mocks.withRateLimit(...args),
}));

vi.mock("@/lib/db", () => ({
  db: {
    mcpServer: {
      findMany: (...args: unknown[]) => mocks.findMany(...args),
      upsert: (...args: unknown[]) => mocks.upsert(...args),
    },
  },
}));

vi.mock("@/lib/mcp/manager", () => ({
  disconnectMcpClient: (...args: unknown[]) => mocks.disconnectMcpClient(...args),
}));

vi.mock("@/lib/integrations-cache", () => ({
  bumpIntegrationsVersion: (...args: unknown[]) => mocks.bumpIntegrationsVersion(...args),
}));

vi.mock("@/lib/seed", () => ({
  seedIfNeeded: vi.fn().mockResolvedValue(undefined),
}));

import { POST } from "./route";

describe("POST /api/mcp/servers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "u-mcp", email: "u@hermos.local" });
    mocks.withRateLimit.mockResolvedValue(null);
    mocks.disconnectMcpClient.mockResolvedValue(undefined);
  });

  it("disconnects active pool client and resets status/tools on upsert", async () => {
    mocks.upsert.mockResolvedValue({
      id: "srv-upserted-1",
      userId: "u-mcp",
      name: "postgres",
      transport: "stdio",
      command: "npx",
      args: JSON.stringify(["-y", "@modelcontextprotocol/server-postgres"]),
      env: null,
      url: null,
      headers: null,
      status: "disconnected",
      lastError: null,
      tools: "[]",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const req = new NextRequest("http://127.0.0.1:3000/api/mcp/servers", {
      method: "POST",
      body: JSON.stringify({
        name: "postgres",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-postgres"],
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          status: "disconnected",
          lastError: null,
          tools: "[]",
        }),
      }),
    );
    expect(mocks.disconnectMcpClient).toHaveBeenCalledWith("srv-upserted-1");
    expect(mocks.bumpIntegrationsVersion).toHaveBeenCalledWith("u-mcp");
  });
});
