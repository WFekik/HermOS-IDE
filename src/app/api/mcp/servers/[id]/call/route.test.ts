import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/session", () => ({
  requireUser: vi.fn(async () => ({ id: "user-1", role: "user" })),
}));
vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: vi.fn(async () => null),
}));
vi.mock("@/app/api/_lib/helpers", async () => {
  const actual = await vi.importActual<typeof import("@/app/api/_lib/helpers")>(
    "@/app/api/_lib/helpers",
  );
  return {
    ...actual,
    getSystemUserId: vi.fn(async () => "system-user"),
  };
});
vi.mock("@/lib/workspace", () => ({
  commandsDisabledMessage: vi.fn(() => null),
  getActiveWorkspace: vi.fn(async () => ({ rootDir: "/tmp/ws" })),
}));
vi.mock("@/lib/db", () => ({
  db: {
    mcpServer: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
  },
}));
vi.mock("@/lib/mcp/manager", () => ({
  isMcpServerConnected: vi.fn(() => true),
  connectMcpClient: vi.fn(async () => []),
  callMcpClientTool: vi.fn(async () => ({ content: [{ type: "text", text: "ok!" }] })),
  resolveMcpArgs: vi.fn((a) => (Array.isArray(a) ? a : [])),
}));

import { db } from "@/lib/db";
import { callMcpClientTool } from "@/lib/mcp/manager";
import { POST } from "./route";

describe("POST /api/mcp/servers/[id]/call", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 404 when server does not belong to user", async () => {
    vi.mocked(db.mcpServer.findUnique).mockResolvedValue({
      id: "mcp-other",
      userId: "other-user",
      name: "secret",
      transport: "stdio",
    } as never);

    const req = new NextRequest("http://localhost/api/mcp/servers/mcp-other/call", {
      method: "POST",
      body: JSON.stringify({ toolName: "ping" }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: "mcp-other" }) });
    expect(res.status).toBe(404);
  });

  it("validates payload and invokes callMcpClientTool on owned server", async () => {
    vi.mocked(db.mcpServer.findUnique).mockResolvedValue({
      id: "mcp-1",
      userId: "user-1",
      name: "github",
      transport: "stdio",
      status: "connected",
    } as never);

    const badReq = new NextRequest("http://localhost/api/mcp/servers/mcp-1/call", {
      method: "POST",
      body: JSON.stringify({ toolName: "" }),
    });
    const badRes = await POST(badReq, { params: Promise.resolve({ id: "mcp-1" }) });
    expect(badRes.status).toBe(400);

    const okReq = new NextRequest("http://localhost/api/mcp/servers/mcp-1/call", {
      method: "POST",
      body: JSON.stringify({ toolName: "list_issues", args: { state: "open" } }),
    });
    const okRes = await POST(okReq, { params: Promise.resolve({ id: "mcp-1" }) });
    expect(okRes.status).toBe(200);
    const json = await okRes.json();
    expect(json.ok).toBe(true);
    expect(json.server).toBe("github");
    expect(json.tool).toBe("list_issues");
    expect(callMcpClientTool).toHaveBeenCalledWith("mcp-1", "list_issues", { state: "open" });
  });

  it("surfaces MCP tool-level isError as ok: false with extracted error message", async () => {
    vi.mocked(db.mcpServer.findUnique).mockResolvedValue({
      id: "mcp-1",
      userId: "user-1",
      name: "github",
      transport: "stdio",
      status: "connected",
    } as never);
    vi.mocked(callMcpClientTool).mockResolvedValueOnce({
      isError: true,
      content: [{ type: "text", text: "Bad credentials" }],
    });

    const req = new NextRequest("http://localhost/api/mcp/servers/mcp-1/call", {
      method: "POST",
      body: JSON.stringify({ toolName: "list_issues", args: {} }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: "mcp-1" }) });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(false);
    expect(json.isError).toBe(true);
    expect(json.error).toBe("Bad credentials");
  });
});
