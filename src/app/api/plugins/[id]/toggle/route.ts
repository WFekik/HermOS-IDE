import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { togglePluginSchema } from "@/lib/validation";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { bumpIntegrationsVersion } from "@/lib/integrations-cache";
import {
  withErrorHandler,
  parseJson,
  toPluginDTO,
  ok,
  apiError,
  notFound,
  getSystemUserId,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

export const POST = withErrorHandler(
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await requireUser();
    const limited = await withRateLimit(req, `plugins:${user.id}`, { capacity: 60, refillPerSec: 60 / 60 });
    if (limited) return limited;
    const { id } = await params;
    const body = await parseJson<unknown>(req);
    if (!body) return apiError("Invalid JSON body.", 400);
    const parsed = togglePluginSchema.safeParse(body);
    if (!parsed.success) {
      return apiError("Invalid toggle payload.", 400, {
        details: parsed.error.flatten(),
      });
    }

    const systemId = await getSystemUserId();
    const row = await db.plugin.findUnique({ where: { id } });
    if (
      !row ||
      row.name.startsWith("__") ||
      (row.userId !== user.id && row.userId !== systemId)
    ) {
      return notFound("Plugin not found");
    }

    let updated;
    if (row.userId === user.id) {
      updated = await db.plugin.update({
        where: { id },
        data: { enabled: parsed.data.enabled },
      });
    } else {
      // Create/update a user-scoped override when toggling a shared system plugin/skill.
      updated = await db.plugin.upsert({
        where: { userId_name: { userId: user.id, name: row.name } },
        update: { enabled: parsed.data.enabled },
        create: {
          userId: user.id,
          name: row.name,
          description: row.description,
          type: row.type,
          version: row.version,
          source: row.source,
          enabled: parsed.data.enabled,
          manifest: row.manifest,
          config: row.config,
        },
      });
    }

    bumpIntegrationsVersion(user.id);
    return ok({ plugin: toPluginDTO(updated) });
  },
);
