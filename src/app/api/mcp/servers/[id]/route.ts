import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { encrypt, tryDecryptJson } from "@/lib/encryption";
import { connectMcpClient, disconnectMcpClient, resolveMcpArgs } from "@/lib/mcp/manager";
import { getActiveWorkspace, commandsDisabledMessage } from "@/lib/workspace";
import { bumpIntegrationsVersion } from "@/lib/integrations-cache";
import { mcpTransportSchema } from "@/lib/validation";
import type { McpTool } from "@/lib/types";
import {
  withErrorHandler,
  parseJson,
  toMcpServerDTO,
  ok,
  notFound,
  apiError,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

const updateMcpServerSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  transport: mcpTransportSchema.optional(),
  command: z.string().trim().max(500).nullable().optional(),
  args: z.array(z.string().max(1000)).max(50).nullable().optional(),
  env: z
    .record(z.string().trim().min(1).max(128), z.string().max(2000))
    .refine((r) => Object.keys(r).length <= 50, { message: "Too many env entries." })
    .nullable()
    .optional(),
  url: z.string().trim().url().max(2000).nullable().optional(),
  headers: z
    .record(z.string().trim().min(1).max(128), z.string().max(4000))
    .refine((r) => Object.keys(r).length <= 50, { message: "Too many header entries." })
    .nullable()
    .optional(),
  reconnect: z.boolean().optional(),
});

function mergeMaskedSecrets(
  incoming: Record<string, string> | null | undefined,
  existingRaw: string | null,
): string | null | undefined {
  if (incoming === undefined) return undefined;
  if (incoming === null) return null;
  const existing = tryDecryptJson<Record<string, string>>(existingRaw) ?? {};
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(incoming)) {
    const trimmedKey = k.trim();
    if (!trimmedKey) continue;
    // Preserve prior decrypted secret when the UI submits the masked placeholder back unchanged.
    if (v.startsWith("••••") && existing[trimmedKey] !== undefined) {
      merged[trimmedKey] = existing[trimmedKey];
    } else {
      merged[trimmedKey] = v;
    }
  }
  return Object.keys(merged).length > 0 ? encrypt(JSON.stringify(merged)) : null;
}

export const PATCH = withErrorHandler(
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await requireUser();
    const limited = await withRateLimit(req, `mcp-servers:${user.id}`, { capacity: 30, refillPerSec: 30 / 60 });
    if (limited) return limited;

    const { id } = await params;
    const row = await db.mcpServer.findUnique({ where: { id } });
    if (!row || row.userId !== user.id) {
      return notFound("MCP server not found");
    }

    const body = await parseJson<unknown>(req);
    if (!body) return apiError("Invalid JSON body.", 400);
    const parsed = updateMcpServerSchema.safeParse(body);
    if (!parsed.success) {
      return apiError("Invalid MCP server update payload.", 400, {
        details: parsed.error.flatten(),
      });
    }

    const data = parsed.data;
    const nextTransport = (data.transport ?? row.transport) as "stdio" | "sse" | "streamable-http";
    const nextCommand = data.command !== undefined ? data.command : row.command;
    const nextUrl = data.url !== undefined ? data.url : row.url;

    if (nextTransport === "stdio" && !nextCommand) {
      return apiError("stdio transport requires a command.", 400);
    }
    if ((nextTransport === "sse" || nextTransport === "streamable-http") && !nextUrl) {
      return apiError(`${nextTransport} transport requires a URL.`, 400);
    }

    const nextEnv = mergeMaskedSecrets(data.env, row.env);
    const nextHeaders = mergeMaskedSecrets(data.headers, row.headers);

    await disconnectMcpClient(id);

    const updated = await db.mcpServer.update({
      where: { id },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.transport !== undefined ? { transport: data.transport } : {}),
        ...(data.command !== undefined ? { command: data.command } : {}),
        ...(data.args !== undefined ? { args: data.args ? JSON.stringify(data.args) : null } : {}),
        ...(nextEnv !== undefined ? { env: nextEnv } : {}),
        ...(data.url !== undefined ? { url: data.url } : {}),
        ...(nextHeaders !== undefined ? { headers: nextHeaders } : {}),
        status: "disconnected",
        lastError: null,
        tools: JSON.stringify([]),
      },
    });

    if (data.reconnect) {
      if (updated.transport === "stdio") {
        const blocked = commandsDisabledMessage();
        if (blocked) {
          bumpIntegrationsVersion(user.id);
          return apiError(`stdio MCP servers are disabled: ${blocked}`, 403);
        }
      }
      let tools: McpTool[] = [];
      let status: "connected" | "error" = "connected";
      let lastError: string | null = null;
      try {
        const workspaceCwd = (await getActiveWorkspace(user.id).catch(() => undefined))?.rootDir;
        const decryptedEnv = tryDecryptJson<Record<string, string>>(updated.env);
        const resolvedArgs = resolveMcpArgs(updated.args, decryptedEnv, workspaceCwd);
        tools = await connectMcpClient({
          id: updated.id,
          name: updated.name,
          userId: user.id,
          transport: updated.transport as "stdio" | "sse" | "streamable-http",
          command: updated.command || undefined,
          args: resolvedArgs,
          env: decryptedEnv,
          url: updated.url || undefined,
          headers: tryDecryptJson(updated.headers),
          cwd: workspaceCwd || undefined,
        });
      } catch (e) {
        status = "error";
        lastError = e instanceof Error ? e.message : String(e);
      }

      const reconnected = await db.mcpServer.update({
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
        server: toMcpServerDTO(reconnected),
        tools,
        error: lastError,
      });
    }

    bumpIntegrationsVersion(user.id);
    return ok({ server: toMcpServerDTO(updated) });
  },
);

export const DELETE = withErrorHandler(
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await requireUser();
    const limited = await withRateLimit(req, `mcp-servers:${user.id}`, { capacity: 30, refillPerSec: 30 / 60 });
    if (limited) return limited;
    const { id } = await params;
    const row = await db.mcpServer.findUnique({ where: { id } });
    if (!row || row.userId !== user.id) {
      return notFound("MCP server not found");
    }
    await disconnectMcpClient(id);
    await db.mcpServer.delete({ where: { id } });
    bumpIntegrationsVersion(user.id);
    return ok({ ok: true });
  },
);
