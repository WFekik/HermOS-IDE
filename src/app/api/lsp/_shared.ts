import path from "path";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, unauthorized } from "@/app/api/_lib/helpers";
import { withRateLimit } from "@/lib/rate-limit";
import { requireUser } from "@/lib/session";
import { byteCappedContent, noNulBytes } from "@/lib/validation";
import {
  ensureDefaultWorkspace,
  getActiveWorkspace,
  MAX_FILE_BYTES,
  safePath,
} from "@/lib/workspace";

export const lspPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine(noNulBytes, { message: "Invalid path." });

export const lspPositionSchema = z
  .object({
    path: lspPathSchema,
    line: z.coerce.number().int().min(1).max(1_000_000),
    col: z.coerce.number().int().min(1).max(1_000_000),
    content: byteCappedContent(MAX_FILE_BYTES).optional(),
  })
  .refine((d) => d.content === undefined || noNulBytes(d.content), {
    message: "Content cannot contain NUL bytes.",
    path: ["content"],
  });

export const lspCompletionsSchema = lspPositionSchema.safeExtend({
  triggerCharacter: z.string().max(4).optional(),
});

export interface LspRequestContext {
  userId: string;
  wsName: string;
  rootDir: string;
}

export async function resolveLspRequest(
  req: NextRequest,
  rateBucket: string,
): Promise<{ ctx: LspRequestContext } | { error: Response }> {
  let user;
  try {
    user = await requireUser();
  } catch {
    return { error: unauthorized() };
  }

  const limited = await withRateLimit(req, `${rateBucket}:${user.id}`, {
    capacity: 120,
    refillPerSec: 120 / 60,
  });
  if (limited) return { error: limited };

  const ws = (await getActiveWorkspace(user.id)) ?? (await ensureDefaultWorkspace(user.id));
  if (!ws.rootDir) {
    return { error: apiError("No workspace root available.", 500) };
  }
  return {
    ctx: {
      userId: user.id,
      wsName: ws.name,
      rootDir: ws.rootDir,
    },
  };
}

export function resolveSafeLspPath(
  ctx: LspRequestContext,
  rel: string,
): { relPosix: string; absPath: string } | null {
  if (!rel || rel.includes("\u0000") || rel.length > 300) return null;
  const abs = safePath(ctx.userId, ctx.wsName, rel, ctx.rootDir);
  if (!abs) return null;
  const rootAbs = path.resolve(ctx.rootDir);
  const relPosix = path.relative(rootAbs, abs).split(path.sep).join("/");
  if (!relPosix || relPosix === "." || relPosix.startsWith("..")) return null;
  return { relPosix, absPath: abs };
}
