import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { terminalSchema } from "@/lib/validation";
import { withRateLimit, RATE_LIMITS, getClientIp } from "@/lib/rate-limit";
import { getActiveWorkspace, ensureDefaultWorkspace } from "@/lib/workspace";
import { runWorkspaceCommandResponse } from "@/lib/terminal-sse";
import {
  withErrorHandler,
  parseJson,
  apiError,
  unauthorized,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  const ip = getClientIp(req);
  const limited = await withRateLimit(req, `terminal:${user.id}`, RATE_LIMITS.terminal);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (!body) return apiError("Invalid JSON body.", 400);
  const parsed = terminalSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid terminal payload.", 400, {
      details: parsed.error.flatten(),
    });
  }

  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);

  // Intentional: the human terminal stays workspace-confined (no
  // userAllowedOutsideWorkspace). Outside-workspace execution is an
  // agent-only path gated by command.outside_workspace + explicit user Allow
  // in executor.ts; the interactive terminal never sets that flag.
  return runWorkspaceCommandResponse({
    req,
    userId: user.id,
    wsName: ws.name,
    rootDir: ws.rootDir,
    command: parsed.data.command,
    shell: parsed.data.shell,
    auditAction: "terminal_run",
    ip,
  });
});
