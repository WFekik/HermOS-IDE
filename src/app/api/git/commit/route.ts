import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, ok, parseJson, withErrorHandler } from "@/app/api/_lib/helpers";
import { gitCommit } from "@/lib/git";
import { noNulBytes } from "@/lib/validation";
import { auditGitOp, resolveGitMutationRequest } from "../_shared";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const commitSchema = z.object({
  message: z.string().trim().min(1).max(5000).refine(noNulBytes, { message: "Invalid commit message." }),
  amend: z.boolean().optional(),
});

/**
 * POST /api/git/commit  body { message: string, amend?: boolean }
 */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const auth = await resolveGitMutationRequest(req, "git-commit", 20);
  if ("error" in auth) return auth.error;

  const body = await parseJson<unknown>(req);
  const parsed = commitSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }

  const res = await gitCommit(auth.ctx.rootDir, parsed.data.message, {
    amend: parsed.data.amend,
  });
  await auditGitOp(auth.ctx, "git_commit", {
    ok: res.ok,
    hash: res.hash ?? null,
    amend: Boolean(parsed.data.amend),
  });
  if (!res.ok) {
    return apiError(res.error || "Failed to commit changes.", 400, {
      stderr: res.stderr?.slice(0, 500),
    });
  }
  return ok({ ok: true, hash: res.hash ?? null, stdout: res.stdout });
});
