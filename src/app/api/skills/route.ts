import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { seedIfNeeded } from "@/lib/seed";
import { getActiveWorkspace } from "@/lib/workspace";
import { scanWorkspaceSkills, scanUserDiskSkills } from "@/lib/skills/loader";
import type { PluginDTO } from "@/lib/types";
import {
  withErrorHandler,
  toPluginDTO,
  ok,
  getSystemUserId,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

export const GET = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `skills:${user.id}`, { capacity: 30, refillPerSec: 30 / 60 });
  if (limited) return limited;
  await seedIfNeeded();
  const systemId = await getSystemUserId();
  const rows = await db.plugin.findMany({
    where: {
      type: "skill",
      NOT: { name: { startsWith: "__" } },
      OR: [{ userId: user.id }, { userId: systemId }],
    },
    orderBy: { createdAt: "asc" },
  });

  // Deduplicate by name so a user-owned override supersedes a system row.
  const byName = new Map<string, PluginDTO>();
  for (const r of rows) {
    const existing = byName.get(r.name);
    if (!existing || r.userId === user.id) {
      byName.set(r.name, toPluginDTO(r));
    }
  }

  const workspaceDir = (await getActiveWorkspace(user.id).catch(() => null))?.rootDir ?? null;
  const diskEntries = [
    ...scanWorkspaceSkills(workspaceDir),
    ...scanUserDiskSkills(user.id),
  ];

  for (const d of diskEntries) {
    if (byName.has(d.name)) continue;
    byName.set(d.name, {
      id: d.id,
      name: d.name,
      description: d.description,
      type: "skill",
      version: d.version,
      source: d.source,
      enabled: d.enabled,
      instructions: d.instructions,
      allowedTools: d.allowedTools,
      manifest: {
        format: "agentskills-md",
        scope: d.scope,
        skillPath: d.filePath,
        instructions: d.instructions,
        allowedTools: d.allowedTools,
      },
      createdAt: new Date(0).toISOString(),
    });
  }

  return ok({ skills: Array.from(byName.values()) });
});
