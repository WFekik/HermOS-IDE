import { NextRequest } from "next/server";
import { z } from "zod";
import { gitCheckout } from "@/lib/git";
import { parseJson, apiError, ok } from "@/app/api/_lib/helpers";
import { auditGitOp, resolveGitMutationRequest } from "../_shared";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const checkoutSchema = z.object({
  branch: z.string().trim().min(1).max(200),
});

/**
 * POST /api/git/checkout — check out a branch in the user's active workspace.
 *
 * body: { branch: string }
 * Returns `{ ok: true, branch }` on success.
 *
 * Error surfaces:
 *   400 — workspace is not a git repo, or invalid payload.
 *   404 — branch does not exist in the repo.
 *   409 — local changes would be overwritten (dirty tree / conflict).
 *   500 — other git failures (stderr surfaced via `details`).
 *
 * Rate-limited at 10/min/user (state-changing operation).
 * Audit-logged as `git_checkout`.
 */
export async function POST(req: NextRequest): Promise<Response> {
  const resolved = await resolveGitMutationRequest(req, "git-checkout", 10);
  if ("error" in resolved) return resolved.error;
  const ctx = resolved.ctx;

  const body = await parseJson<unknown>(req);
  const parsed = checkoutSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }

  const { branch } = parsed.data;
  const result = await gitCheckout(ctx.rootDir, branch);
  await auditGitOp(ctx, "git_checkout", { branch, ok: result.ok, reason: result.reason ?? null });

  if (!result.ok) {
    switch (result.reason) {
      case "unknown_branch":
        return apiError(`Branch "${branch}" does not exist.`, 404, {
          reason: result.reason,
        });
      case "conflict":
        return apiError(
          "Cannot check out — uncommitted changes would be overwritten. Commit or stash them first.",
          409,
          { reason: result.reason },
        );
      case "invalid_ref":
        return apiError(result.stderr || "Invalid branch name.", 400, {
          reason: result.reason,
        });
      default:
        return apiError(
          `Failed to check out branch "${branch}".`,
          500,
          { reason: result.reason ?? "error", stderr: result.stderr?.slice(0, 500) },
        );
    }
  }
  return ok({ ok: true, branch });
}
