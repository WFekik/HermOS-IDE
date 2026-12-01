import { NextRequest } from "next/server";
import { ok, withErrorHandler } from "@/app/api/_lib/helpers";
import { getLspStatus } from "@/lib/lsp/client-manager";
import { resolveLspRequest } from "../_shared";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/lsp/status
 * Reports embedded and available stdio language servers for the active workspace.
 */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const auth = await resolveLspRequest(req, "lsp-status");
  if ("error" in auth) return auth.error;

  const servers = getLspStatus(auth.ctx.rootDir);
  return ok({ servers });
});
