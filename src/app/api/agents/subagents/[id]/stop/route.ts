import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { cancelSubagent } from "@/lib/ai/subagent-executor";
import {
  apiError,
  audit,
  enforceLoopbackRequest,
  notFound,
  ok,
  unauthorized,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const blocked = enforceLoopbackRequest(req);
  if (blocked) return blocked;
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `subagents-stop:${user.id}`, {
    capacity: 10,
    refillPerSec: 10 / 60,
  });
  if (limited) return limited;

  const { id } = await params;
  const result = cancelSubagent(user.id, id);
  if (!result.ok) {
    if (result.reason === "not_found") return notFound(result.error);
    return apiError(result.error, 409);
  }

  await audit(user.id, "subagent_stop", id);
  return ok({ ok: true });
}
