import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { getActiveWorkspace } from "@/lib/workspace";
import {
  deleteSkillStorage,
  importSkillFromMarkdown,
  loadSkillInstructions,
} from "@/lib/skills/loader";
import { bumpIntegrationsVersion } from "@/lib/integrations-cache";
import {
  withErrorHandler,
  parseJson,
  toPluginDTO,
  ok,
  notFound,
  apiError,
  getSystemUserId,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

const updateSkillSchema = z.object({
  enabled: z.boolean().optional(),
  content: z.string().min(1).max(1_000_000).optional(),
  description: z.string().trim().max(500).optional(),
});

export const GET = withErrorHandler(
  async (_req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await requireUser();
    const { id } = await params;
    const workspaceDir = (await getActiveWorkspace(user.id).catch(() => null))?.rootDir ?? null;
    const loaded = await loadSkillInstructions(user.id, decodeURIComponent(id), workspaceDir);
    if (!loaded) {
      // Fall back to disabled DB row check so UI can still inspect disabled skills.
      const systemId = await getSystemUserId();
      const row = await db.plugin.findFirst({
        where: {
          id,
          type: "skill",
          NOT: { name: { startsWith: "__" } },
          OR: [{ userId: user.id }, { userId: systemId }],
        },
      });
      if (!row) return notFound("Skill not found");
      return ok({ skill: toPluginDTO(row) });
    }
    return ok({ skill: loaded });
  },
);

export const PATCH = withErrorHandler(
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await requireUser();
    const limited = await withRateLimit(req, `skills-edit:${user.id}`, {
      capacity: 30,
      refillPerSec: 0.5,
    });
    if (limited) return limited;

    const { id } = await params;
    const row = await db.plugin.findUnique({ where: { id } });
    if (!row || row.type !== "skill" || row.userId !== user.id || row.name.startsWith("__")) {
      return notFound("Skill not found or not editable.");
    }

    const body = await parseJson<unknown>(req);
    if (!body) return apiError("Invalid JSON body.", 400);
    const parsed = updateSkillSchema.safeParse(body);
    if (!parsed.success) {
      return apiError("Invalid skill update payload.", 400, {
        details: parsed.error.flatten(),
      });
    }

    if (parsed.data.content) {
      const res = await importSkillFromMarkdown(user.id, parsed.data.content, {
        nameOverride: row.name,
        source: row.source,
      });
      if (parsed.data.enabled !== undefined && parsed.data.enabled !== res.row.enabled) {
        const updated = await db.plugin.update({
          where: { id: res.row.id },
          data: { enabled: parsed.data.enabled },
        });
        bumpIntegrationsVersion(user.id);
        return ok({ skill: toPluginDTO(updated) });
      }
      return ok({ skill: toPluginDTO(res.row) });
    }

    const updated = await db.plugin.update({
      where: { id },
      data: {
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
        ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
      },
    });
    bumpIntegrationsVersion(user.id);
    return ok({ skill: toPluginDTO(updated) });
  },
);

export const DELETE = withErrorHandler(
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await requireUser();
    const limited = await withRateLimit(req, `skills-delete:${user.id}`, {
      capacity: 30,
      refillPerSec: 0.5,
    });
    if (limited) return limited;

    const { id } = await params;
    const row = await db.plugin.findUnique({ where: { id } });
    if (!row || row.type !== "skill" || row.userId !== user.id || row.name.startsWith("__")) {
      return notFound("Skill not found");
    }

    await db.plugin.delete({ where: { id } });
    deleteSkillStorage(user.id, row.name);
    bumpIntegrationsVersion(user.id);
    return ok({ ok: true });
  },
);
