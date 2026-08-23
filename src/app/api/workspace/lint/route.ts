import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import {
  getActiveWorkspace,
  ensureDefaultWorkspace,
  readFileWs,
} from "@/lib/workspace";
import { lintContent, type Diagnostic } from "@/lib/linter";
import { languageFromExt, type SymbolLanguage } from "@/lib/symbols";
import {
  withErrorHandler,
  parseJson, apiError, unauthorized, ok } from "@/app/api/_lib/helpers";
import { z } from "zod";

/**
 * POST /api/workspace/lint  body { path: string }
 *
 * Runs a lightweight regex-based linter over a workspace file. Returns
 * diagnostics for common JS/TS pitfalls: `console.X(`, `debugger`, `var`,
 * loose equality (`==`/`!=`), empty blocks, and (very conservatively) missing
 * semicolons.
 *
 * - path: required, relative to the workspace root (≤ 300 chars).
 * - Supported extensions: .ts → "typescript", .tsx → "tsx", .js/.mjs/.cjs →
 *   "javascript", .jsx → "jsx". Other extensions return an empty diagnostic
 *   list.
 *
 * Requires auth. Rate limited at 30/min/user.
 *
 * Response: { diagnostics: Diagnostic[], path, language }
 */
export const dynamic = "force-dynamic";

const lintSchema = z.object({
  path: z.string().trim().min(1).max(300),
});

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `ws-lint:${user.id}`, RATE_LIMITS.chat);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (body === null) {
    return apiError("Invalid JSON body.", 400);
  }
  const parsed = lintSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }
  const rel = parsed.data.path;
  if (rel.includes("..")) {
    return apiError("Path traversal is not allowed.", 400);
  }

  // Determine language from extension BEFORE reading the file (so we can
  // short-circuit unsupported file types without a disk read).
  const language: SymbolLanguage | null = languageFromExt(rel);
  if (!language) {
    return ok({ diagnostics: [], path: rel, language: null });
  }

  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);

  let file: { path: string; content: string; size: number };
  try {
    file = await readFileWs(user.id, ws.name, rel, undefined, ws.rootDir);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "read failed";
    if (msg === "File not found.") return apiError(msg, 404);
    if (msg === "Invalid path.") return apiError(msg, 400);
    return apiError(msg, 400);
  }

  const diagnostics: Diagnostic[] = lintContent(file.content, language);
  return ok({ diagnostics, path: rel, language });
});
