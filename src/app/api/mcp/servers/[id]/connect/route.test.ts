import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { encrypt } from "@/lib/encryption";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  connectMcpClient: vi.fn(),
  getActiveWorkspace: vi.fn(),
  commandsDisabledMessage: vi.fn(),
  getSystemUserId: vi.fn(),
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
    },
  },
}));

vi.mock("@/lib/mcp/manager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/manager")>();
  return {
    ...actual,
    connectMcpClient: (...args: unknown[]) => mocks.connectMcpClient(...args),
  };
});

vi.mock("@/lib/workspace", () => ({
  getActiveWorkspace: (...args: unknown[]) => mocks.getActiveWorkspace(...args),
  commandsDisabledMessage: () => mocks.commandsDisabledMessage(),
}));

vi.mock("@/lib/integrations-cache", () => ({
  bumpIntegrationsVersion: (...args: unknown[]) => mocks.bumpIntegrationsVersion(...args),
}));

vi.mock("@/app/api/_lib/helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/app/api/_lib/helpers")>();
  return {
    ...actual,
    getSystemUserId: () => mocks.getSystemUserId(),
  };
});

import { POST } from "./route";

describe("POST /api/mcp/servers/[id]/connect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "u-mcp", email: "u@hermos.local" });
    mocks.withRateLimit.mockResolvedValue(null);
    mocks.getSystemUserId.mockResolvedValue("sys-user");
    mocks.commandsDisabledMessage.mockReturnValue(null);
    mocks.getActiveWorkspace.mockResolvedValue({ rootDir: "/ws/demo" });
  });

  it("interpolates ${VAR} env placeholders such as POSTGRES_CONNECTION_STRING into args", async () => {
    const encEnv = encrypt(
      JSON.stringify({ POSTGRES_CONNECTION_STRING: "postgresql://user:pass@localhost:5432/mydb" }),
    );
    const row = {
      id: "srv-pg",
      userId: "u-mcp",
      name: "postgres",
      transport: "stdio",
      command: "npx",
      args: JSON.stringify([
        "-y",
        "@modelcontextprotocol/server-postgres",
        "${POSTGRES_CONNECTION_STRING}",
      ]),
      env: encEnv,
      url: null,
      headers: null,
      status: "disconnected",
      lastError: null,
      tools: "[]",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mocks.findUnique.mockResolvedValue(row);
    mocks.connectMcpClient.mockResolvedValue([{ name: "query", description: "SQL", inputSchema: {} }]);
    mocks.update.mockResolvedValue({ ...row, status: "connected" });

    const req = new NextRequest("http://127.0.0.1:3000/api/mcp/servers/srv-pg/connect", {
      method: "POST",
    });
    const res = await POST(req, { params: Promise.resolve({ id: "srv-pg" }) });
    expect(res.status).toBe(200);
    expect(mocks.connectMcpClient).toHaveBeenCalledWith(
      expect.objectContaining({
        args: [
          "-y",
          "@modelcontextprotocol/server-postgres",
          "postgresql://user:pass@localhost:5432/mydb",
        ],
      }),
    );
  });
});
