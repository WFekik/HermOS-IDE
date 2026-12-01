import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, ok, parseJson, withErrorHandler } from "@/app/api/_lib/helpers";
import { gitDiscard } from "@/lib/git";
import { noNulBytes } from "@/lib/validation";
import { auditGitOp, confineGitPaths, resolveGitMutationRequest } from "../_shared";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const discardSchema = z.object({
  paths: z
    .array(z.string().trim().min(1).max(500).refine(noNulBytes, { message: "Invalid path." }))
    .min(1)
    .max(500),
});

/**
 * POST /api/git/discard  body { paths: string[] }
 */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const auth = await resolveGitMutationRequest(req, "git-discard", 20);
  if ("error" in auth) return auth.error;

  const body = await parseJson<unknown>(req);
  const parsed = discardSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }

  const confined = confineGitPaths(auth.ctx, parsed.data.paths);
  if (!confined) return apiError("Invalid path — must stay inside workspace.", 400);

  const res = await gitDiscard(auth.ctx.rootDir, confined);
  await auditGitOp(auth.ctx, "git_discard", { paths: confined, ok: res.ok });
  if (!res.ok) return apiError(res.error || "Failed to discard changes.", 400);
  return ok({ ok: true, discarded: confined });
});
