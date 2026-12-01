import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { deletePluginStorage } from "@/lib/plugins/installer";
import { deleteSkillStorage } from "@/lib/skills/loader";
import { bumpIntegrationsVersion } from "@/lib/integrations-cache";
import { withErrorHandler, ok, notFound } from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

export const DELETE = withErrorHandler(
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await requireUser();
    const limited = await withRateLimit(req, `plugins:${user.id}`, { capacity: 30, refillPerSec: 30 / 60 });
    if (limited) return limited;
    const { id } = await params;
    const row = await db.plugin.findUnique({ where: { id } });
    if (!row || row.userId !== user.id || row.name.startsWith("__")) {
      return notFound("Plugin not found");
    }
    await db.plugin.delete({ where: { id } });
    if (row.type === "skill") {
      deleteSkillStorage(user.id, row.name);
    } else {
      deletePluginStorage(user.id, row.name);
    }
    bumpIntegrationsVersion(user.id);
    return ok({ ok: true });
  },
);
