import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { getActiveWorkspace, ensureDefaultWorkspace } from "@/lib/workspace";
import {
  gitBranches,
  gitIsRepo,
  gitLog,
  gitStatus,
  gitWorktreeList,
} from "@/lib/git";
import {
  withErrorHandler,
  unauthorized,
  ok,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/git/status?full=1
 *
 * Returns `{ isRepo, status }` and, when `?full=1` is requested, also includes
 * `branches`, `commits`, and `worktrees` in one roundtrip for GitPanel.
 */
export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `git-status:${user.id}`, {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);

  const includeFull = new URL(req.url).searchParams.get("full") === "1";
  const isRepo = await gitIsRepo(ws.rootDir);
  if (!isRepo) {
    return ok({
      isRepo: false,
      status: {
        branch: "",
        ahead: 0,
        behind: 0,
        staged: [],
        modified: [],
        untracked: [],
        clean: true,
      },
      ...(includeFull ? { branches: [], commits: [], worktrees: [] } : {}),
    });
  }

  if (!includeFull) {
    const status = await gitStatus(ws.rootDir);
    return ok({ isRepo: true, status });
  }

  const [status, branches, commits, worktrees] = await Promise.all([
    gitStatus(ws.rootDir),
    gitBranches(ws.rootDir),
    gitLog(ws.rootDir, 20),
    gitWorktreeList(ws.rootDir),
  ]);
  return ok({ isRepo: true, status, branches, commits, worktrees });
});
