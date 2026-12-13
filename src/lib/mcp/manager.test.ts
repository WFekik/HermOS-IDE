import { describe, it, expect, vi, beforeEach } from "vitest";

const connectMock = vi.fn().mockResolvedValue(undefined);
const listToolsMock = vi.fn().mockResolvedValue({
  tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }],
});
const callToolMock = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "pong" }] });
const closeMock = vi.fn().mockResolvedValue(undefined);

const streamableCtorMock = vi.fn();
const sseCtorMock = vi.fn();
const stdioCtorMock = vi.fn();

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  // vitest 5: constructor mocks must be functions, not arrow functions.
  Client: vi.fn().mockImplementation(function () {
    return {
      connect: connectMock,
      listTools: listToolsMock,
      callTool: callToolMock,
      close: closeMock,
      onclose: undefined,
    };
  }),
}));

vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: vi.fn().mockImplementation(function (url: URL, opts: unknown) {
    streamableCtorMock(url, opts);
    return { close: closeMock, onclose: undefined };
  }),
}));

vi.mock("@modelcontextprotocol/sdk/client/sse.js", () => ({
  SSEClientTransport: vi.fn().mockImplementation(function (url: URL, opts: unknown) {
    sseCtorMock(url, opts);
    return { close: closeMock, onclose: undefined };
  }),
}));

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: vi.fn().mockImplementation(function (opts: unknown) {
    stdioCtorMock(opts);
    return { close: closeMock, onclose: undefined };
  }),
}));

vi.mock("@/lib/ssrf", () => ({
  checkUrlHost: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/ai/ssrf-fetch", () => ({
  fetchWithSsrf: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    mcpServer: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  },
}));

describe("mcp/manager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete (globalThis as Record<string, unknown>).__hermosMcpPool;
  });

  it("connects streamable-http transport with SSRF fetch, headers in requestInit, and same-origin redirectPolicy", async () => {
    const { connectMcpClient, isMcpServerConnected, disconnectMcpClient } = await import("./manager");
    const tools = await connectMcpClient({
      id: "srv-http",
      name: "Context7",
      transport: "streamable-http",
      url: "https://mcp.context7.com/mcp",
      headers: { Authorization: "Bearer tok" },
    });

    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("ping");
    expect(isMcpServerConnected("srv-http")).toBe(true);
    expect(streamableCtorMock).toHaveBeenCalledTimes(1);
    const [url, opts] = streamableCtorMock.mock.calls[0];
    expect(url.toString()).toBe("https://mcp.context7.com/mcp");
    expect(opts.requestInit).toEqual({ headers: { Authorization: "Bearer tok" } });
    expect(opts.redirectPolicy).toBe("same-origin");
    expect(typeof opts.fetch).toBe("function");

    await disconnectMcpClient("srv-http");
    expect(isMcpServerConnected("srv-http")).toBe(false);
  });

  it("passes headers via requestInit (not eventSourceInit) and SSRF fetch to SSEClientTransport", async () => {
    const { connectMcpClient, disconnectMcpClient } = await import("./manager");
    await connectMcpClient({
      id: "srv-sse",
      name: "RemoteSSE",
      transport: "sse",
      url: "https://example.com/sse",
      headers: { "X-Api-Key": "secret" },
    });

    expect(sseCtorMock).toHaveBeenCalledTimes(1);
    const [, opts] = sseCtorMock.mock.calls[0];
    expect(opts.requestInit).toEqual({ headers: { "X-Api-Key": "secret" } });
    expect(opts.eventSourceInit).toBeUndefined();
    expect(opts.redirectPolicy).toBe("same-origin");
    expect(typeof opts.fetch).toBe("function");

    await disconnectMcpClient("srv-sse");
  });

  it("passes cwd to StdioClientTransport and cleans up on listTools failure", async () => {
    const { connectMcpClient, isMcpServerConnected } = await import("./manager");
    listToolsMock.mockRejectedValueOnce(new Error("boom"));

    await expect(
      connectMcpClient({
        id: "srv-stdio-fail",
        name: "Broken",
        transport: "stdio",
        command: "node",
        args: ["index.js"],
        cwd: "/workspace/demo",
      }),
    ).rejects.toThrow("boom");

    expect(stdioCtorMock).toHaveBeenCalledWith(
      expect.objectContaining({ command: "node", cwd: "/workspace/demo" }),
    );
    expect(closeMock).toHaveBeenCalled();
    expect(isMcpServerConnected("srv-stdio-fail")).toBe(false);
  });

  it("evicts pool entry and normalizes closed transport error for auto-reconnect", async () => {
    const { connectMcpClient, callMcpClientTool, isMcpServerConnected } = await import("./manager");
    await connectMcpClient({
      id: "srv-drop",
      name: "Dropper",
      transport: "stdio",
      command: "node",
    });

    callToolMock.mockRejectedValueOnce(new Error("Transport closed unexpectedly"));
    await expect(callMcpClientTool("srv-drop", "ping", {})).rejects.toThrow(/not connected/i);
    expect(isMcpServerConnected("srv-drop")).toBe(false);
  });

  it("interpolates WORKSPACE_DIR and configured env vars in args without leaking host process.env", async () => {
    const { resolveMcpArgs, connectMcpClient, disconnectAllMcpClients, isMcpServerConnected } =
      await import("./manager");
    process.env.SECRET_HOST_ONLY = "top-secret-value";
    try {
      const resolved = resolveMcpArgs(
        JSON.stringify([
          "-y",
          "@modelcontextprotocol/server-postgres",
          "${POSTGRES_CONNECTION_STRING}",
          "${WORKSPACE_DIR}",
          "${SECRET_HOST_ONLY}",
        ]),
        { POSTGRES_CONNECTION_STRING: "postgresql://u:p@localhost:5432/app" },
        "/ws/demo",
      );
      expect(resolved).toEqual([
        "-y",
        "@modelcontextprotocol/server-postgres",
        "postgresql://u:p@localhost:5432/app",
        "/ws/demo",
        "${SECRET_HOST_ONLY}",
      ]);

      await connectMcpClient({
        id: "srv-cleanup",
        name: "Cleanup",
        transport: "stdio",
        command: "node",
      });
      expect(isMcpServerConnected("srv-cleanup")).toBe(true);
      await disconnectAllMcpClients();
      expect(isMcpServerConnected("srv-cleanup")).toBe(false);
    } finally {
      delete process.env.SECRET_HOST_ONLY;
    }
  });
});
