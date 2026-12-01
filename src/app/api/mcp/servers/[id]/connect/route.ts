import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { connectMcpClient, resolveMcpArgs } from "@/lib/mcp/manager";
import { commandsDisabledMessage, getActiveWorkspace } from "@/lib/workspace";
import { tryDecryptJson } from "@/lib/encryption";
import { bumpIntegrationsVersion } from "@/lib/integrations-cache";
import {
  withErrorHandler,
  toMcpServerDTO,
  ok,
  notFound,
  apiError,
  getSystemUserId,
} from "@/app/api/_lib/helpers";
import type { McpTool } from "@/lib/types";

export const dynamic = "force-dynamic";

export const POST = withErrorHandler(
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await requireUser();
    const limited = await withRateLimit(req, `mcp-connect:${user.id}`, { capacity: 20, refillPerSec: 20 / 60 });
    if (limited) return limited;
    const { id } = await params;
    const systemId = await getSystemUserId();
    const row = await db.mcpServer.findUnique({ where: { id } });
    if (!row || (row.userId !== user.id && row.userId !== systemId)) {
      return notFound("MCP server not found");
    }

    // stdio MCP servers spawn an arbitrary command on the host — gate them
    // with the same deployment-level kill switch as the terminal (deny by
    // default on cloud builds unless HERMOS_ENABLE_COMMANDS=true).
    if (row.transport === "stdio") {
      const commandsBlocked = commandsDisabledMessage();
      if (commandsBlocked) {
        return apiError(`stdio MCP servers are disabled: ${commandsBlocked}`, 403);
      }
    }

    let tools: McpTool[] = [];
    let status: "connected" | "error" = "connected";
    let lastError: string | null = null;

    try {
      const workspaceCwd = (await getActiveWorkspace(user.id).catch(() => undefined))?.rootDir;
      const decryptedEnv = tryDecryptJson<Record<string, string>>(row.env);
      const resolvedArgs = resolveMcpArgs(row.args as string | null, decryptedEnv, workspaceCwd);
      tools = await connectMcpClient({
        id: row.id,
        name: row.name,
        userId: user.id,
        transport: row.transport as "stdio" | "sse" | "streamable-http",
        command: row.command || undefined,
        args: resolvedArgs,
        env: decryptedEnv,
        url: row.url || undefined,
        headers: tryDecryptJson(row.headers),
        cwd: workspaceCwd || undefined,
      });
    } catch (e: unknown) {
      status = "error";
      lastError = e instanceof Error ? e.message : String(e);
      tools = [];
    }

    const updated = await db.mcpServer.update({
      where: { id },
      data: {
        status,
        lastError,
        tools: JSON.stringify(tools),
      },
    });
    bumpIntegrationsVersion(user.id);
    return ok({
      ok: status === "connected",
      server: toMcpServerDTO(updated),
      tools,
      error: lastError,
    });
  },
);
