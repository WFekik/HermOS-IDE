import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { getActiveWorkspace, ensureDefaultWorkspace } from "@/lib/workspace";
import { gitBranches, gitCreateBranch, gitIsRepo } from "@/lib/git";
import {
  withErrorHandler,
  parseJson,
  apiError,
  unauthorized,
  ok,
} from "@/app/api/_lib/helpers";
import { auditGitOp, resolveGitMutationRequest } from "../_shared";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const createBranchSchema = z.object({
  branch: z.string().trim().min(1).max(200),
  checkout: z.boolean().optional(),
  from: z.string().trim().min(1).max(200).optional(),
});

/**
 * GET /api/git/branches
 */
export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `git-branches:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);

  const isRepo = await gitIsRepo(ws.rootDir);
  if (!isRepo) {
    return ok({ isRepo: false, branches: [] });
  }

  const branches = await gitBranches(ws.rootDir);
  return ok({ isRepo: true, branches });
});

/**
 * POST /api/git/branches  body { branch, checkout?, from? }
 */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const auth = await resolveGitMutationRequest(req, "git-branch-create", 15);
  if ("error" in auth) return auth.error;

  const body = await parseJson<unknown>(req);
  const parsed = createBranchSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }

  const res = await gitCreateBranch(auth.ctx.rootDir, parsed.data.branch, {
    checkout: parsed.data.checkout,
    from: parsed.data.from,
  });
  await auditGitOp(auth.ctx, "git_branch_create", {
    branch: parsed.data.branch,
    checkout: Boolean(parsed.data.checkout),
    ok: res.ok,
  });

  if (!res.ok) {
    return apiError(res.error || "Failed to create branch.", 400);
  }
  return ok({ ok: true, branch: res.branch });
});
