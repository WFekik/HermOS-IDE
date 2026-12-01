import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, ok, parseJson, withErrorHandler } from "@/app/api/_lib/helpers";
import { gitPull } from "@/lib/git";
import { auditGitOp, resolveGitMutationRequest } from "../_shared";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const pullSchema = z.object({
  remote: z.string().trim().min(1).max(64).optional(),
  branch: z.string().trim().min(1).max(200).optional(),
  rebase: z.boolean().optional(),
});

/**
 * POST /api/git/pull  body { remote?, branch?, rebase? }
 */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const auth = await resolveGitMutationRequest(req, "git-pull", 10);
  if ("error" in auth) return auth.error;

  const body = await parseJson<unknown>(req);
  const parsed = pullSchema.safeParse(body ?? {});
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }

  const res = await gitPull(auth.ctx.rootDir, parsed.data);
  await auditGitOp(auth.ctx, "git_pull", { ok: res.ok, ...parsed.data });
  if (!res.ok) {
    return apiError(res.error || "Git pull failed.", 400, {
      stderr: res.stderr?.slice(0, 500),
    });
  }
  return ok({ ok: true, stdout: res.stdout });
});
