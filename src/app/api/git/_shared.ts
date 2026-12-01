import path from "path";
import type { NextRequest } from "next/server";
import { z } from "zod";
import {
  apiError,
  audit,
  enforceLoopbackRequest,
  unauthorized,
} from "@/app/api/_lib/helpers";
import { gitIsRepo } from "@/lib/git";
import { requireUser } from "@/lib/session";
import { getClientIp, withRateLimit } from "@/lib/rate-limit";
import { noNulBytes } from "@/lib/validation";
import { ensureDefaultWorkspace, getActiveWorkspace, safePath } from "@/lib/workspace";

export interface GitRequestContext {
  userId: string;
  wsName: string;
  rootDir: string;
  ip: string;
}

export const gitPathsSchema = z.object({
  paths: z
    .array(
      z
        .string()
        .trim()
        .min(1)
        .max(500)
        .refine(noNulBytes, { message: "Invalid path." }),
    )
    .max(500)
    .optional(),
});

export async function resolveGitMutationRequest(
  req: NextRequest,
  rateBucket: string,
  capacity = 30,
): Promise<{ ctx: GitRequestContext } | { error: Response }> {
  const blocked = enforceLoopbackRequest(req);
  if (blocked) return { error: blocked };

  let user;
  try {
    user = await requireUser();
  } catch {
    return { error: unauthorized() };
  }

  const limited = await withRateLimit(req, `${rateBucket}:${user.id}`, {
    capacity,
    refillPerSec: capacity / 60,
  });
  if (limited) return { error: limited };

  const ws = (await getActiveWorkspace(user.id)) ?? (await ensureDefaultWorkspace(user.id));
  if (!ws.rootDir) {
    return { error: apiError("Workspace root could not be resolved.", 500) };
  }

  const isRepo = await gitIsRepo(ws.rootDir);
  if (!isRepo) {
    return {
      error: apiError("Active workspace is not a git repository.", 400, { isRepo: false }),
    };
  }

  return {
    ctx: {
      userId: user.id,
      wsName: ws.name,
      rootDir: ws.rootDir,
      ip: getClientIp(req),
    },
  };
}

export function confineGitPaths(
  ctx: GitRequestContext,
  paths: string[],
): string[] | null {
  const rootAbs = path.resolve(ctx.rootDir);
  const out: string[] = [];
  for (const p of paths) {
    const abs = safePath(ctx.userId, ctx.wsName, p, ctx.rootDir);
    if (!abs) return null;
    const rel = path.relative(rootAbs, abs).split(path.sep).join("/");
    if (!rel || rel === "." || rel.startsWith("..")) return null;
    out.push(rel);
  }
  return out;
}

export async function auditGitOp(
  ctx: GitRequestContext,
  action: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await audit(ctx.userId, action, JSON.stringify({ ...payload, workspace: ctx.wsName }), ctx.ip);
}
