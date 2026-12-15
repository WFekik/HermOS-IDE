import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { loadPluginTools, executePluginTool } from "@/lib/plugins/plugin-runtime";
import { getActiveWorkspace } from "@/lib/workspace";
import {
  withErrorHandler,
  parseJson,
  ok,
  notFound,
  apiError,
  getSystemUserId,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

const testPluginSchema = z.object({
  toolName: z.string().trim().min(1).max(120).optional(),
  args: z.record(z.string(), z.unknown()).optional(),
});

export const POST = withErrorHandler(
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await requireUser();
    const limited = await withRateLimit(req, `plugins-test:${user.id}`, {
      capacity: 20,
      refillPerSec: 20 / 60,
    });
    if (limited) return limited;

    const { id } = await params;
    const systemId = await getSystemUserId();
    const row = await db.plugin.findUnique({ where: { id } });
    if (
      !row ||
      row.name.startsWith("__") ||
      (row.userId !== user.id && row.userId !== systemId)
    ) {
      return notFound("Plugin or skill not found");
    }

    const body = (await parseJson<unknown>(req)) ?? {};
    const parsed = testPluginSchema.safeParse(body);
    if (!parsed.success) {
      return apiError("Invalid tool test payload.", 400, {
        details: parsed.error.flatten(),
      });
    }

    const allTools = await loadPluginTools(user.id);
    const matching = allTools.filter(
      (t) => t.pluginId === row.id || t.pluginName === row.name,
    );
    const target = parsed.data.toolName
      ? matching.find((t) => t.name === parsed.data.toolName)
      : matching[0];

    if (!target) {
      return apiError(
        `No active tool found for "${row.name}". Enable it first or check its manifest.`,
        400,
      );
    }

    try {
      const cwd = (await getActiveWorkspace(user.id).catch(() => undefined))?.rootDir;
      const output = await executePluginTool(target, parsed.data.args ?? {}, {
        userId: user.id,
        cwd: cwd || undefined,
      });
      return ok({ ok: true, tool: target.name, result: output });
    } catch (err) {
      console.error("[plugins/test] tool execution failed:", err instanceof Error ? err.message : err);
      return apiError("Tool execution failed.", 400);
    }
  },
);
