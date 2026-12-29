import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import {
  callMcpClientTool,
  connectMcpClient,
  isMcpServerConnected,
  resolveMcpArgs,
} from "@/lib/mcp/manager";
import { commandsDisabledMessage, getActiveWorkspace } from "@/lib/workspace";
import { tryDecryptJson } from "@/lib/encryption";
import { bumpIntegrationsVersion } from "@/lib/integrations-cache";
import {
  withErrorHandler,
  parseJson,
  ok,
  notFound,
  apiError,
  getSystemUserId,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

const callMcpToolSchema = z.object({
  toolName: z.string().trim().min(1).max(200),
  args: z.record(z.string(), z.unknown()).optional(),
});

export const POST = withErrorHandler(
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await requireUser();
    const limited = await withRateLimit(req, `mcp-call:${user.id}`, {
      capacity: 30,
      refillPerSec: 30 / 60,
    });
    if (limited) return limited;

    const { id } = await params;
    const systemId = await getSystemUserId();
    const row = await db.mcpServer.findUnique({ where: { id } });
    if (!row || (row.userId !== user.id && row.userId !== systemId)) {
      return notFound("MCP server not found");
    }

    const body = (await parseJson<unknown>(req)) ?? {};
    const parsed = callMcpToolSchema.safeParse(body);
    if (!parsed.success) {
      return apiError("Invalid MCP tool call payload.", 400, {
        details: parsed.error.flatten(),
      });
    }

    if (row.transport === "stdio") {
      const commandsBlocked = commandsDisabledMessage();
      if (commandsBlocked) {
        return apiError(`stdio MCP servers are disabled: ${commandsBlocked}`, 403);
      }
    }

    const startedAt = Date.now();
    try {
      if (!isMcpServerConnected(row.id)) {
        const workspaceCwd = (await getActiveWorkspace(user.id).catch(() => undefined))?.rootDir;
        const decryptedEnv = tryDecryptJson<Record<string, string>>(row.env);
        const resolvedArgs = resolveMcpArgs(row.args as string | null, decryptedEnv, workspaceCwd);
        await connectMcpClient({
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
        if (row.status !== "connected") {
          await db.mcpServer.update({
            where: { id: row.id },
            data: { status: "connected", lastError: null },
          });
          bumpIntegrationsVersion(user.id);
        }
      }

      const rawResult = await callMcpClientTool(row.id, parsed.data.toolName, parsed.data.args ?? {});
      const durationMs = Date.now() - startedAt;
      const isError = Boolean(rawResult?.isError);
      const content = rawResult?.content ?? rawResult;
      const errorText = isError
        ? (Array.isArray(content)
            ? content
                .map((b: unknown) =>
                  b && typeof b === "object" && "text" in b && typeof (b as { text?: unknown }).text === "string"
                    ? (b as { text: string }).text
                    : null,
                )
                .filter((s): s is string => Boolean(s))
                .join("\n")
                .trim()
            : typeof content === "string"
              ? content.trim()
              : "") || "MCP tool returned an error."
        : undefined;
      return ok({
        ok: !isError,
        isError,
        server: row.name,
        tool: parsed.data.toolName,
        result: content,
        ...(errorText ? { error: errorText } : {}),
        durationMs,
      });
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const message = err instanceof Error ? err.message : String(err);
      return apiError(message || "MCP tool execution failed.", 400, {
        durationMs,
      });
    }
  },
);
