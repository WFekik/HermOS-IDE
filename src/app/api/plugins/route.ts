import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { seedIfNeeded } from "@/lib/seed";
import { encrypt } from "@/lib/encryption";
import { bumpIntegrationsVersion } from "@/lib/integrations-cache";
import {
  hermosPluginManifestSchema,
  type HermosPluginManifest,
} from "@/lib/plugins/installer";
import {
  withErrorHandler,
  parseJson,
  toPluginDTO,
  ok,
  apiError,
  getSystemUserId,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

const installOrCreatePluginSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((v) => !v.startsWith("__"), "Plugin name cannot start with __"),
  description: z.string().trim().max(2000).optional(),
  type: z.enum(["plugin", "skill"]).optional(),
  version: z.string().trim().min(1).max(40).optional(),
  source: z.string().trim().max(500).optional(),
  manifest: z.record(z.string(), z.unknown()).optional(),
  config: z.record(z.string(), z.string()).optional(),
});

export const GET = withErrorHandler(async () => {
  const user = await requireUser();
  await seedIfNeeded();
  const systemId = await getSystemUserId();
  // Exclude internal system-managed rows (__checkpoints__:*, __todos__:*, __permissions__, __security__).
  const rows = await db.plugin.findMany({
    where: {
      OR: [{ userId: user.id }, { userId: systemId }],
      NOT: { name: { startsWith: "__" } },
    },
    orderBy: { createdAt: "asc" },
  });

  const resolved = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    const existing = resolved.get(r.name);
    if (!existing || r.userId === user.id) {
      resolved.set(r.name, r);
    }
  }

  return ok({ plugins: Array.from(resolved.values()).map(toPluginDTO) });
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  const user = await requireUser();
  const limited = await withRateLimit(req, `plugins:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  const rawBody = await parseJson<unknown>(req);
  if (!rawBody) return apiError("Invalid JSON body.", 400);

  const parsed = installOrCreatePluginSchema.safeParse(rawBody);
  if (!parsed.success) {
    return apiError("Invalid plugin payload.", 400, {
      details: parsed.error.flatten(),
    });
  }

  const { name, description, type, version, source, manifest, config } = parsed.data;
  let validatedManifest: HermosPluginManifest | undefined;
  if (manifest !== undefined) {
    const manifestCandidate = {
      name,
      ...(description !== undefined ? { description } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(version !== undefined ? { version } : {}),
      ...manifest,
    };
    const manifestParsed = hermosPluginManifestSchema.safeParse(manifestCandidate);
    if (!manifestParsed.success) {
      return apiError("Invalid plugin manifest.", 400, {
        details: manifestParsed.error.flatten(),
      });
    }
    validatedManifest = manifestParsed.data;
  }

  const effectiveVersion = version || validatedManifest?.version || "1.0.0";
  const serializedManifest = validatedManifest ? JSON.stringify(validatedManifest) : undefined;
  const encryptedConfig =
    config && Object.keys(config).length > 0
      ? encrypt(JSON.stringify(config))
      : undefined;

  const upserted = await db.plugin.upsert({
    where: { userId_name: { userId: user.id, name } },
    update: {
      description: description ?? null,
      type: type ?? "plugin",
      version: effectiveVersion,
      source: source ?? "local",
      manifest: serializedManifest,
      ...(encryptedConfig !== undefined ? { config: encryptedConfig } : {}),
    },
    create: {
      userId: user.id,
      name,
      description: description ?? null,
      type: type ?? "plugin",
      version: effectiveVersion,
      source: source ?? "local",
      manifest: serializedManifest ?? null,
      config: encryptedConfig ?? null,
      enabled: true,
    },
  });

  bumpIntegrationsVersion(user.id);
  return ok({ plugin: toPluginDTO(upserted) });
});
