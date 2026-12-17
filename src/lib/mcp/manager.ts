import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { checkUrlHost } from "@/lib/ssrf";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import { commandsDisabledMessage } from "@/lib/workspace";
import { tryDecryptJson } from "@/lib/encryption";
import { db } from "@/lib/db";
import { bumpIntegrationsVersion } from "@/lib/integrations-cache";
import { BLOCKED_INJECT_ENV_KEYS } from "@/lib/plugins/plugin-runtime";
import type { McpTool } from "@/lib/types";

export const MCP_CONNECT_TIMEOUT_MS = 30_000;
export const MCP_HTTP_CONNECT_TIMEOUT_MS = 8_000;

interface ActiveConnection {
  client: Client;
  transport: {
    close?: () => Promise<void>;
    onclose?: () => void;
    onerror?: (err: Error) => void;
  };
}

const globalForMcp = globalThis as unknown as {
  __hermosMcpPool?: Map<string, ActiveConnection>;
  __hermosMcpHooksRegistered?: boolean;
};

const connectionPool: Map<string, ActiveConnection> =
  globalForMcp.__hermosMcpPool ?? (globalForMcp.__hermosMcpPool = new Map<string, ActiveConnection>());

export async function disconnectAllMcpClients(): Promise<void> {
  const ids = Array.from(connectionPool.keys());
  await Promise.allSettled(ids.map((id) => disconnectMcpClient(id)));
}

if (typeof process !== "undefined" && !globalForMcp.__hermosMcpHooksRegistered) {
  globalForMcp.__hermosMcpHooksRegistered = true;
  const shutdownPool = () => {
    void disconnectAllMcpClients();
  };
  process.once("SIGINT", shutdownPool);
  process.once("SIGTERM", shutdownPool);
  process.once("beforeExit", shutdownPool);
}

/**
 * Resolve `${WORKSPACE_DIR}` and `${VAR}` placeholders in MCP server arguments
 * using only the server's configured `env` map (never host `process.env`).
 */
export function resolveMcpArgs(
  rawArgsJson: string | string[] | null | undefined,
  env?: Record<string, string> | null,
  workspaceCwd?: string,
): string[] | undefined {
  let rawArgs: string[] | undefined;
  if (Array.isArray(rawArgsJson)) {
    rawArgs = rawArgsJson;
  } else if (typeof rawArgsJson === "string") {
    try {
      const parsed = JSON.parse(rawArgsJson) as unknown;
      rawArgs = Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === "string")
        : undefined;
    } catch {
      rawArgs = undefined;
    }
  }
  if (!rawArgs) return undefined;
  return rawArgs.map((arg) =>
    arg.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (full, varName: string) => {
      if (varName === "WORKSPACE_DIR") {
        return workspaceCwd ?? full;
      }
      if (env && Object.prototype.hasOwnProperty.call(env, varName)) {
        return env[varName];
      }
      return full;
    }),
  );
}

function buildSafeStdioEnv(
  rawEnv?: Record<string, string> | string | null,
): Record<string, string> {
  const isWin = process.platform === "win32";
  const ALLOWED_ENV_KEYS = isWin
    ? [
        "PATH",
        "SystemRoot",
        "PATHEXT",
        "COMSPEC",
        "SystemDrive",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "TEMP",
        "TMP",
        "LANG",
        "LC_ALL",
        "PYTHONIOENCODING",
        "NODE_ENV",
        "HOME",
        "USER",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "USERNAME",
      ]
    : [
        "PATH",
        "HOME",
        "USER",
        "LANG",
        "LC_ALL",
        "TERM",
        "TMP",
        "TEMP",
        "TMPDIR",
        "PYTHONIOENCODING",
        "NODE_ENV",
      ];

  const envObj: Record<string, string> = {};
  for (const k of ALLOWED_ENV_KEYS) {
    const v = process.env[k];
    if (v !== undefined) envObj[k] = v;
  }
  if (!envObj.PATH) {
    envObj.PATH = isWin ? "C:\\Windows\\System32;C:\\Windows" : "/usr/local/bin:/usr/bin:/bin";
  }
  if (isWin) {
    if (!envObj.SystemRoot) envObj.SystemRoot = "C:\\Windows";
    if (!envObj.PATHEXT) envObj.PATHEXT = ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WSF;.MSC";
    if (!envObj.COMSPEC) envObj.COMSPEC = "C:\\Windows\\System32\\cmd.exe";
    if (!envObj.SystemDrive) envObj.SystemDrive = "C:";
    if (!envObj.TEMP) envObj.TEMP = "C:\\Windows\\Temp";
    if (!envObj.TMP) envObj.TMP = envObj.TEMP;
  } else {
    if (!envObj.HOME) envObj.HOME = process.env.HOME ?? "";
    if (!envObj.LANG) envObj.LANG = "en_US.UTF-8";
    if (!envObj.LC_ALL) envObj.LC_ALL = "en_US.UTF-8";
    if (!envObj.TERM) envObj.TERM = "xterm-256color";
  }
  if (!envObj.NODE_ENV) envObj.NODE_ENV = process.env.NODE_ENV ?? "production";
  if (!envObj.PYTHONIOENCODING) envObj.PYTHONIOENCODING = "utf-8";

  if (rawEnv) {
    const parsedEnv =
      typeof rawEnv === "string" ? tryDecryptJson<Record<string, string>>(rawEnv) : rawEnv;
    if (parsedEnv && typeof parsedEnv === "object") {
      for (const [k, v] of Object.entries(parsedEnv)) {
        // User/config-supplied env must not smuggle child-process injection
        // keys (NODE_OPTIONS, LD_PRELOAD, …) past the host-env allowlist above.
        if (
          typeof k === "string" &&
          typeof v === "string" &&
          !BLOCKED_INJECT_ENV_KEYS.has(k.toUpperCase())
        ) {
          envObj[k] = v;
        }
      }
    }
  }
  return envObj;
}

function createSsrfFetch() {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const headers = input instanceof Request && !init?.headers ? input.headers : init?.headers;
    return fetchWithSsrf(urlStr, { ...init, headers });
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function isMcpServerConnected(serverId: string): boolean {
  return connectionPool.has(serverId);
}

/**
 * Connects to a real MCP Server via stdio, SSE, or Streamable HTTP and returns discovered tools.
 */
export async function connectMcpClient(server: {
  id: string;
  name: string;
  transport: "stdio" | "sse" | "streamable-http";
  command?: string;
  args?: string[] | string;
  env?: Record<string, string> | string;
  url?: string;
  headers?: Record<string, string> | string;
  cwd?: string;
  userId?: string;
  timeoutMs?: number;
}): Promise<McpTool[]> {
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
    },
  );

  let transport: StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport;

  if (server.transport === "stdio") {
    if (!server.command) {
      throw new Error("Command is required for stdio transport.");
    }
    const commandsDisabled = commandsDisabledMessage();
    if (commandsDisabled) {
      throw new Error(`MCP stdio servers are disabled on this deployment: ${commandsDisabled}`);
    }

    const configuredEnv =
      typeof server.env === "string"
        ? tryDecryptJson<Record<string, string>>(server.env)
        : server.env;
    const argsArray = resolveMcpArgs(server.args, configuredEnv ?? undefined, server.cwd) ?? [];

    const envObj = buildSafeStdioEnv(server.env);
    transport = new StdioClientTransport({
      command: server.command,
      args: argsArray,
      env: envObj,
      ...(server.cwd ? { cwd: server.cwd } : {}),
    });
  } else if (server.transport === "sse" || server.transport === "streamable-http") {
    if (!server.url) {
      throw new Error(`URL is required for ${server.transport} transport.`);
    }
    const ssrfReason = await checkUrlHost(server.url);
    if (ssrfReason) {
      throw new Error(`SSRF policy blocked MCP connection: ${ssrfReason}`);
    }

    const headers =
      typeof server.headers === "string"
        ? tryDecryptJson<Record<string, string>>(server.headers)
        : server.headers;
    const requestInit: RequestInit | undefined =
      headers && Object.keys(headers).length > 0 ? { headers } : undefined;
    const ssrfFetch = createSsrfFetch();

    if (server.transport === "streamable-http") {
      transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit,
        fetch: ssrfFetch,
        redirectPolicy: "same-origin",
      });
    } else {
      transport = new SSEClientTransport(new URL(server.url), {
        requestInit,
        fetch: ssrfFetch,
        redirectPolicy: "same-origin",
      });
    }
  } else {
    throw new Error(`Unsupported transport format: ${String(server.transport)}`);
  }

  const timeoutMs =
    server.timeoutMs ??
    (server.transport === "stdio" ? MCP_CONNECT_TIMEOUT_MS : MCP_HTTP_CONNECT_TIMEOUT_MS);
  try {
    await withTimeout(client.connect(transport), timeoutMs, `MCP connect (${server.name})`);
    const response = await withTimeout(client.listTools(), timeoutMs, `MCP listTools (${server.name})`);
    const tools: McpTool[] = (response.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: (t.inputSchema as Record<string, unknown>) || {},
    }));

    const handleClosed = () => {
      const current = connectionPool.get(server.id);
      if (current?.client !== client) return;
      connectionPool.delete(server.id);
      if (server.userId) {
        bumpIntegrationsVersion(server.userId);
      }
      try {
        if (db?.mcpServer?.updateMany) {
          void Promise.resolve(
            db.mcpServer.updateMany({
              where: { id: server.id, status: "connected" },
              data: { status: "disconnected" },
            }),
          ).catch(() => {});
        }
      } catch {
        /* ignore cleanup DB errors */
      }
    };

    transport.onclose = handleClosed;
    client.onclose = handleClosed;

    connectionPool.set(server.id, { client, transport });
    return tools;
  } catch (err) {
    try {
      await client.close();
    } catch {
      /* best-effort cleanup */
    }
    connectionPool.delete(server.id);
    throw err;
  }
}

export async function disconnectMcpClient(serverId: string): Promise<void> {
  const active = connectionPool.get(serverId);
  if (!active) return;

  connectionPool.delete(serverId);
  try {
    await active.client.close();
  } catch (e) {
    console.error(`Error closing MCP client connection for ${serverId}:`, e);
  }
}

export async function callMcpClientTool(
  serverId: string,
  toolName: string,
  args: any = {},
): Promise<any> {
  const active = connectionPool.get(serverId);
  if (!active) {
    throw new Error("MCP server is not connected. Connect first.");
  }

  try {
    return await active.client.callTool({
      name: toolName,
      arguments: args,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/closed|not connected|eof|broken pipe|connection/i.test(msg)) {
      connectionPool.delete(serverId);
      throw new Error(`MCP server is not connected (${msg}).`);
    }
    throw err;
  }
}
