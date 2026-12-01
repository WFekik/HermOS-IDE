import { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, ok, parseJson, withErrorHandler } from "@/app/api/_lib/helpers";
import { getWorkspaceDiagnostics } from "@/lib/lsp/client-manager";
import { clearBuffer } from "@/lib/lsp/ts-service";
import { byteCappedContent, noNulBytes } from "@/lib/validation";
import { MAX_FILE_BYTES } from "@/lib/workspace";
import { lspPathSchema, resolveLspRequest, resolveSafeLspPath } from "../_shared";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const postBodySchema = z
  .object({
    path: lspPathSchema.optional(),
    content: byteCappedContent(MAX_FILE_BYTES).optional(),
  })
  .refine((d) => d.content === undefined || noNulBytes(d.content), {
    message: "Content cannot contain NUL bytes.",
    path: ["content"],
  });

/**
 * GET /api/lsp/diagnostics?path=<optional relPath>
 * Returns LSP diagnostics for a single workspace file or the whole workspace.
 */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const auth = await resolveLspRequest(req, "lsp-diag");
  if ("error" in auth) return auth.error;

  const url = new URL(req.url);
  const rawPath = url.searchParams.get("path");
  let relPosix: string | undefined;
  if (rawPath !== null && rawPath.trim() !== "") {
    const resolved = resolveSafeLspPath(auth.ctx, rawPath.trim());
    if (!resolved) return apiError("Invalid path.", 400);
    relPosix = resolved.relPosix;
  }

  const result = await getWorkspaceDiagnostics(auth.ctx.rootDir, relPosix);
  return ok({ ...result, path: relPosix ?? null });
});

/**
 * POST /api/lsp/diagnostics  body { path?, content? }
 * Syncs an unsaved dirty editor buffer (if provided) and returns live diagnostics.
 */
export const POST = withErrorHandler(async (req: NextRequest) => {
  const auth = await resolveLspRequest(req, "lsp-diag");
  if ("error" in auth) return auth.error;

  const body = await parseJson<unknown>(req);
  if (body === null) return apiError("Invalid JSON body.", 400);
  const parsed = postBodySchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }

  let relPosix: string | undefined;
  if (parsed.data.path) {
    const resolved = resolveSafeLspPath(auth.ctx, parsed.data.path);
    if (!resolved) return apiError("Invalid path.", 400);
    relPosix = resolved.relPosix;
  }

  const result = await getWorkspaceDiagnostics(
    auth.ctx.rootDir,
    relPosix,
    parsed.data.content,
  );
  return ok({ ...result, path: relPosix ?? null });
});

/**
 * DELETE /api/lsp/diagnostics?path=<relPath>
 * Clears an in-memory dirty buffer when the editor closes or discards changes.
 */
export const DELETE = withErrorHandler(async (req: NextRequest) => {
  const auth = await resolveLspRequest(req, "lsp-diag");
  if ("error" in auth) return auth.error;

  const rawPath = new URL(req.url).searchParams.get("path") || "";
  const resolved = resolveSafeLspPath(auth.ctx, rawPath.trim());
  if (!resolved) return apiError("Invalid path.", 400);

  clearBuffer(auth.ctx.rootDir, resolved.relPosix);
  return ok({ ok: true, path: resolved.relPosix });
});
