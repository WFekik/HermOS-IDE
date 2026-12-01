import { NextRequest } from "next/server";
import { apiError, ok, parseJson, withErrorHandler } from "@/app/api/_lib/helpers";
import { gitUnstage } from "@/lib/git";
import {
  auditGitOp,
  confineGitPaths,
  gitPathsSchema,
  resolveGitMutationRequest,
} from "../_shared";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/git/unstage  body { paths?: string[] }
 */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const auth = await resolveGitMutationRequest(req, "git-unstage", 60);
  if ("error" in auth) return auth.error;

  const body = await parseJson<unknown>(req);
  const parsed = gitPathsSchema.safeParse(body ?? {});
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }

  let paths: string[] | undefined;
  if (parsed.data.paths && parsed.data.paths.length > 0) {
    const confined = confineGitPaths(auth.ctx, parsed.data.paths);
    if (!confined) return apiError("Invalid path — must stay inside workspace.", 400);
    paths = confined;
  }

  const res = await gitUnstage(auth.ctx.rootDir, paths);
  await auditGitOp(auth.ctx, "git_unstage", { paths: paths ?? ["*"], ok: res.ok });
  if (!res.ok) return apiError(res.error || "Failed to unstage files.", 400);
  return ok({ ok: true });
});
