import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { checkUrlHost } from "@/lib/ssrf";
import { commandsDisabledMessage } from "@/lib/workspace";
import type { McpTool } from "@/lib/types";

// Active client pool matching server ID to live client connection details
interface ActiveConnection {
  client: Client;
  transport: any;
}

const connectionPool = new Map<string, ActiveConnection>();

export const MCP_TOOL_PRESETS: Record<string, McpTool[]> = {
  filesystem: [
    {
      name: "read_file",
      description: "Read the contents of a file at the given path.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
    {
      name: "write_file",
      description: "Write content to a file at the given path.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  ],
};

export function inferToolsForServer(name: string): McpTool[] {
  const lower = name.toLowerCase();
  for (const key of Object.keys(MCP_TOOL_PRESETS)) {
    if (lower.includes(key)) {
      return MCP_TOOL_PRESETS[key];
    }
  }
  return [];
}

/**
 * Connects to a real MCP Server by spawning its process or initiating an HTTP/SSE stream connection.
 */
export async function connectMcpClient(server: {
  id: string;
  name: string;
  transport: "stdio" | "sse" | "streamable-http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}): Promise<McpTool[]> {
  // If already connected, disconnect it first to start fresh.
  if (connectionPool.has(server.id)) {
    await disconnectMcpClient(server.id);
  }

  const client = new Client(
    {
      name: "HermOS-IDE-Client",
      version: "1.0.0",
    },
    {
      capabilities: {},
    }
  );

  let transport: any;

  if (server.transport === "stdio") {
    if (!server.command) {
      throw new Error("Command is required for stdio transport.");
    }
    // stdio MCP servers spawn a subprocess on the host — honor the command
    // killswitch like plugin scripts and terminal execution do.
    const commandsDisabled = commandsDisabledMessage();
    if (commandsDisabled) {
      throw new Error(`MCP stdio servers are disabled on this deployment: ${commandsDisabled}`);
    }
    // Parse args if they are stored as JSON string or array
    let argsArray: string[] = [];
    if (Array.isArray(server.args)) {
      argsArray = server.args;
    } else if (typeof server.args === "string") {
      try {
        argsArray = JSON.parse(server.args);
      } catch {
        argsArray = [];
      }
    }

    // Clean environment variables: scrub secret keys, provider keys, and sensitive tokens
    const envObj: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) {
        envObj[k] = v;
      }
    }
    if (server.env) {
      const parsedEnv = typeof server.env === "string" ? JSON.parse(server.env) : server.env;
      Object.assign(envObj, parsedEnv);
    }
    const SENSITIVE_KEYS = [
      "ENCRYPTION_KEY",
      "DATABASE_URL",
      "HERMOS_SECRET_KEY",
      "HERMOS_ENC_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GROQ_API_KEY",
      "MISTRAL_API_KEY",
      "OPENROUTER_API_KEY",
      "TOGETHER_API_KEY",
      "NVIDIA_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "GITHUB_TOKEN",
      "GH_TOKEN",
    ];
    for (const key of SENSITIVE_KEYS) {
      delete envObj[key];
    }

    transport = new StdioClientTransport({
      command: server.command,
      args: argsArray,
      env: envObj,
    });
  } else if (server.transport === "sse") {
    if (!server.url) {
      throw new Error("URL is required for SSE transport.");
    }
    // Gate the user-supplied server URL against the shared SSRF policy
    // before the SDK's internal EventSource/fetch ever touches the network.
    const ssrfReason = await checkUrlHost(server.url);
    if (ssrfReason) {
      throw new Error(`SSRF policy blocked MCP connection: ${ssrfReason}`);
    }
    // Residual risk: the SDK's SSEClientTransport follows redirects internally
    // (no hook to re-validate a 3xx Location). The initial URL — the only
    // user-controlled input — is gated above; provider-side redirects are
    // only reachable via a URL the user already configured explicitly.
    const headers = typeof server.headers === "string" ? JSON.parse(server.headers) : server.headers;
    transport = new SSEClientTransport(new URL(server.url), {
      eventSourceInit: headers ? ({ headers } as any) : undefined,
    });
  } else {
    throw new Error(`Unsupported transport format: ${server.transport}`);
  }

  await client.connect(transport);
  
  const response = await client.listTools();
  const tools: McpTool[] = response.tools.map((t: any) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema || {},
  }));

  connectionPool.set(server.id, { client, transport });
  return tools;
}

export async function disconnectMcpClient(serverId: string): Promise<void> {
  const active = connectionPool.get(serverId);
  if (!active) return;

  try {
    await active.client.close();
  } catch (e) {
    console.error(`Error closing MCP client connection for ${serverId}:`, e);
  }
  connectionPool.delete(serverId);
}

export async function callMcpClientTool(
  serverId: string,
  toolName: string,
  args: any
): Promise<any> {
  const active = connectionPool.get(serverId);
  if (!active) {
    throw new Error("MCP server is not connected. Connect first.");
  }
  
  return active.client.callTool({
    name: toolName,
    arguments: args,
  });
}
