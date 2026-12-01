import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { encrypt } from "@/lib/encryption";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  deleteRow: vi.fn(),
  connectMcpClient: vi.fn(),
  disconnectMcpClient: vi.fn(),
  getActiveWorkspace: vi.fn(),
  commandsDisabledMessage: vi.fn(),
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
      findUnique: (...args: unknown[]) => mocks.findUnique(...args),
      update: (...args: unknown[]) => mocks.update(...args),
      delete: (...args: unknown[]) => mocks.deleteRow(...args),
    },
  },
}));

vi.mock("@/lib/mcp/manager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/manager")>();
  return {
    ...actual,
    connectMcpClient: (...args: unknown[]) => mocks.connectMcpClient(...args),
    disconnectMcpClient: (...args: unknown[]) => mocks.disconnectMcpClient(...args),
  };
});

vi.mock("@/lib/workspace", () => ({
  getActiveWorkspace: (...args: unknown[]) => mocks.getActiveWorkspace(...args),
  commandsDisabledMessage: () => mocks.commandsDisabledMessage(),
}));

vi.mock("@/lib/integrations-cache", () => ({
  bumpIntegrationsVersion: (...args: unknown[]) => mocks.bumpIntegrationsVersion(...args),
}));

import { PATCH, DELETE } from "./route";

describe("/api/mcp/servers/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "u-mcp", email: "u@hermos.local" });
    mocks.withRateLimit.mockResolvedValue(null);
    mocks.disconnectMcpClient.mockResolvedValue(undefined);
    mocks.commandsDisabledMessage.mockReturnValue(null);
    mocks.getActiveWorkspace.mockResolvedValue({ rootDir: "/ws/demo" });
  });

  it("rejects oversized env and header values in PATCH", async () => {
    mocks.findUnique.mockResolvedValue({
      id: "srv-1",
      userId: "u-mcp",
      transport: "stdio",
      command: "npx",
      url: null,
      env: null,
      headers: null,
    });

    const badEnvReq = new NextRequest("http://127.0.0.1:3000/api/mcp/servers/srv-1", {
      method: "PATCH",
      body: JSON.stringify({ env: { BIG_KEY: "x".repeat(2001) } }),
    });
    expect((await PATCH(badEnvReq, { params: Promise.resolve({ id: "srv-1" }) })).status).toBe(400);

    const badHeaderReq = new NextRequest("http://127.0.0.1:3000/api/mcp/servers/srv-1", {
      method: "PATCH",
      body: JSON.stringify({ headers: { Authorization: "x".repeat(4001) } }),
    });
    expect((await PATCH(badHeaderReq, { params: Promise.resolve({ id: "srv-1" }) })).status).toBe(400);
  });

  it("preserves masked secrets, interpolates env placeholders in args, and reconnects on PATCH", async () => {
    const existingEnvEnc = encrypt(
      JSON.stringify({ POSTGRES_CONNECTION_STRING: "postgresql://u:secret@localhost:5432/db" }),
    );
    mocks.findUnique.mockResolvedValue({
      id: "srv-pg",
      userId: "u-mcp",
      name: "postgres",
      transport: "stdio",
      command: "npx",
      args: JSON.stringify(["-y", "@modelcontextprotocol/server-postgres", "${POSTGRES_CONNECTION_STRING}"]),
      env: existingEnvEnc,
      url: null,
      headers: null,
    });

    const updatedRow = {
      id: "srv-pg",
      userId: "u-mcp",
      name: "postgres",
      transport: "stdio",
      command: "npx",
      args: JSON.stringify(["-y", "@modelcontextprotocol/server-postgres", "${POSTGRES_CONNECTION_STRING}"]),
      env: existingEnvEnc,
      url: null,
      headers: null,
      status: "disconnected",
      lastError: null,
      tools: "[]",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mocks.update
      .mockResolvedValueOnce(updatedRow)
      .mockResolvedValueOnce({ ...updatedRow, status: "connected" });
    mocks.connectMcpClient.mockResolvedValue([{ name: "query", description: "Run SQL", inputSchema: {} }]);

    const req = new NextRequest("http://127.0.0.1:3000/api/mcp/servers/srv-pg", {
      method: "PATCH",
      body: JSON.stringify({
        env: { POSTGRES_CONNECTION_STRING: "••••db" },
        reconnect: true,
      }),
    });

    const res = await PATCH(req, { params: Promise.resolve({ id: "srv-pg" }) });
    expect(res.status).toBe(200);
    expect(mocks.disconnectMcpClient).toHaveBeenCalledWith("srv-pg");
    expect(mocks.connectMcpClient).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ["-y", "@modelcontextprotocol/server-postgres", "postgresql://u:secret@localhost:5432/db"],
      }),
    );
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.tools).toHaveLength(1);
  });

  it("disconnects and deletes owned server on DELETE", async () => {
    mocks.findUnique.mockResolvedValue({ id: "srv-1", userId: "u-mcp" });
    mocks.deleteRow.mockResolvedValue({ id: "srv-1" });

    const req = new NextRequest("http://127.0.0.1:3000/api/mcp/servers/srv-1", {
      method: "DELETE",
    });
    const res = await DELETE(req, { params: Promise.resolve({ id: "srv-1" }) });
    expect(res.status).toBe(200);
    expect(mocks.disconnectMcpClient).toHaveBeenCalledWith("srv-1");
    expect(mocks.deleteRow).toHaveBeenCalledWith({ where: { id: "srv-1" } });
  });
});
