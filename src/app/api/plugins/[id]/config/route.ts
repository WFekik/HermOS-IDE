import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { encrypt, tryDecryptJson } from "@/lib/encryption";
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

const updateConfigSchema = z.object({
  config: z.record(z.string(), z.string()),
});

export const GET = withErrorHandler(
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await requireUser();
    const limited = await withRateLimit(req, `plugins-config:${user.id}`, {
      capacity: 30,
      refillPerSec: 0.5,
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
      return notFound("Plugin not found");
    }
    const userOverride =
      row.userId === user.id
        ? row
        : await db.plugin.findUnique({
            where: { userId_name: { userId: user.id, name: row.name } },
          });
    const dto = toPluginDTO(userOverride ?? row);
    return ok({
      plugin: dto,
      config: dto.config ?? {},
      configSchema: dto.configSchema ?? null,
    });
  },
);

async function handleSaveConfig(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await requireUser();
  const limited = await withRateLimit(req, `plugins-config:${user.id}`, {
    capacity: 30,
    refillPerSec: 0.5,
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
    return notFound("Plugin not found");
  }

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);
  const parsed = updateConfigSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid plugin config payload.", 400, {
      details: parsed.error.flatten(),
    });
  }

  const systemDecrypted =
    row.userId !== user.id
      ? (tryDecryptJson<Record<string, string>>(row.config) ?? {})
      : {};
  const userOverride =
    row.userId === user.id
      ? row
      : await db.plugin.findUnique({
          where: { userId_name: { userId: user.id, name: row.name } },
        });
  const overrideDecrypted = userOverride?.config
    ? (tryDecryptJson<Record<string, string>>(userOverride.config) ?? {})
    : {};
  const existingDecrypted: Record<string, string> = {
    ...systemDecrypted,
    ...overrideDecrypted,
  };
  const merged: Record<string, string> = { ...existingDecrypted };
  for (const [k, v] of Object.entries(parsed.data.config)) {
    const key = k.trim();
    if (!key) continue;
    // Preserve prior secret when UI submits the masked placeholder back unchanged.
    if (v.startsWith("••••") && existingDecrypted[key] !== undefined) {
      merged[key] = existingDecrypted[key];
    } else if (v === "") {
      delete merged[key];
    } else {
      merged[key] = v;
    }
  }

  const encrypted = Object.keys(merged).length > 0 ? encrypt(JSON.stringify(merged)) : null;

  const updated =
    row.userId === user.id
      ? await db.plugin.update({
          where: { id },
          data: { config: encrypted },
        })
      : await db.plugin.upsert({
          where: { userId_name: { userId: user.id, name: row.name } },
          update: { config: encrypted },
          create: {
            userId: user.id,
            name: row.name,
            description: row.description,
            type: row.type,
            version: row.version,
            source: row.source,
            enabled: row.enabled,
            manifest: row.manifest,
            config: encrypted,
          },
        });

  bumpIntegrationsVersion(user.id);
  return ok({ plugin: toPluginDTO(updated) });
}

export const POST = withErrorHandler(handleSaveConfig);
export const PATCH = withErrorHandler(handleSaveConfig);
export const PUT = withErrorHandler(handleSaveConfig);
