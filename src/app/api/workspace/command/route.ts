import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit, RATE_LIMITS, getClientIp } from "@/lib/rate-limit";
import { z } from "zod";
import { getActiveWorkspace, ensureDefaultWorkspace } from "@/lib/workspace";
import { shellSchema } from "@/lib/validation";
import { runWorkspaceCommandResponse } from "@/lib/terminal-sse";
import { parseJson, apiError, unauthorized, enforceLoopbackRequest, withErrorHandler } from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const schema = z.object({
  command: z.string().trim().min(1).max(1000),
  shell: shellSchema.optional(),
});

export const POST = withErrorHandler(async (req: NextRequest): Promise<Response> => {
  const blocked = enforceLoopbackRequest(req);
  if (blocked) return blocked;
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `ws-cmd:${user.id}`, RATE_LIMITS.terminal);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  const parsed = schema.safeParse(body);
  if (!parsed.success) return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });

  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);

  return runWorkspaceCommandResponse({
    req,
    userId: user.id,
    wsName: ws.name,
    rootDir: ws.rootDir,
    command: parsed.data.command,
    shell: parsed.data.shell,
    includeCwd: true,
    auditAction: "workspace_command",
    ip: getClientIp(req),
  });
});
