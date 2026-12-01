import { NextRequest } from "next/server";
import { apiError, ok, parseJson, withErrorHandler } from "@/app/api/_lib/helpers";
import { lspReferences } from "@/lib/lsp/client-manager";
import { lspPositionSchema, resolveLspRequest, resolveSafeLspPath } from "../_shared";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/lsp/references  body { path, line, col, content? }
 */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const auth = await resolveLspRequest(req, "lsp-refs");
  if ("error" in auth) return auth.error;

  const body = await parseJson<unknown>(req);
  if (body === null) return apiError("Invalid JSON body.", 400);
  const parsed = lspPositionSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }

  const resolved = resolveSafeLspPath(auth.ctx, parsed.data.path);
  if (!resolved) return apiError("Invalid path.", 400);

  const res = await lspReferences(
    auth.ctx.rootDir,
    resolved.relPosix,
    parsed.data.line,
    parsed.data.col,
    parsed.data.content,
  );
  return ok(res);
});
