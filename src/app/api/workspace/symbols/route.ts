import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import {
  getActiveWorkspace,
  ensureDefaultWorkspace,
  readFileWs,
  MAX_FILE_BYTES,
} from "@/lib/workspace";
import {
  extractSymbols,
  extractSymbolTree,
  languageFromExt,
  type SymbolInfo,
  type SymbolLanguage,
} from "@/lib/symbols";
import { lspSymbols } from "@/lib/lsp/client-manager";
import type { LspSymbolNode } from "@/lib/lsp/types";
import { byteCappedContent, noNulBytes } from "@/lib/validation";
import {
  withErrorHandler,
  apiError,
  unauthorized,
  ok,
  parseJson,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_PATH_LEN = 300;

const postSchema = z
  .object({
    path: z.string().trim().min(1).max(MAX_PATH_LEN).refine(noNulBytes, { message: "Invalid path." }),
    content: byteCappedContent(MAX_FILE_BYTES).optional(),
  })
  .refine((d) => d.content === undefined || noNulBytes(d.content), {
    message: "Content cannot contain NUL bytes.",
    path: ["content"],
  });

function flattenTreeToSymbols(nodes: LspSymbolNode[]): SymbolInfo[] {
  const out: SymbolInfo[] = [];
  const walk = (list: LspSymbolNode[], containerName?: string) => {
    for (const n of list) {
      if (out.length >= 500) break;
      const mappedKind: SymbolInfo["kind"] =
        n.kind === "class"
          ? "class"
          : n.kind === "interface"
            ? "interface"
            : n.kind === "type" || n.kind === "enum"
              ? "type"
              : n.kind === "const"
                ? "const"
                : n.kind === "export"
                  ? "export"
                  : n.kind === "import"
                    ? "import"
                    : "function";
      out.push({
        name: n.name,
        kind: mappedKind,
        line: n.line,
        col: n.col,
        endLine: n.endLine,
        ...(containerName ? { containerName } : {}),
        ...(n.detail ? { params: n.detail.replace(/^\(|\)$/g, "") } : {}),
      });
      if (n.children?.length) {
        walk(n.children, n.name);
      }
    }
  };
  walk(nodes);
  return out;
}

async function handleSymbols(
  userId: string,
  rel: string,
  dirtyContent?: string,
) {
  if (!rel) return apiError("Missing path query.", 400);
  if (rel.length > MAX_PATH_LEN) {
    return apiError(`Path too long (max ${MAX_PATH_LEN} chars).`, 400);
  }
  if (rel.includes("..")) {
    return apiError("Path traversal is not allowed.", 400);
  }

  let ws = await getActiveWorkspace(userId);
  if (!ws) ws = await ensureDefaultWorkspace(userId);

  const language: SymbolLanguage | null = languageFromExt(rel);

  if (language) {
    let content = dirtyContent;
    if (content === undefined) {
      try {
        const file = await readFileWs(userId, ws.name, rel, undefined, ws.rootDir);
        content = file.content;
      } catch (e) {
        const msg = e instanceof Error ? e.message : "read failed";
        if (msg === "File not found.") return apiError(msg, 404);
        if (msg === "Invalid path.") return apiError(msg, 400);
        return apiError(msg, 400);
      }
    }
    const symbols = extractSymbols(content, language);
    const tree = extractSymbolTree(content, language);
    return ok({ symbols, tree, path: rel, language, engine: "typescript" });
  }

  // Non-JS/TS files: query external stdio LSP if available (e.g. Rust/Python/Go/C++).
  const lspRes = await lspSymbols(ws.rootDir, rel, dirtyContent);
  const symbols = flattenTreeToSymbols(lspRes.symbols);
  return ok({
    symbols,
    tree: lspRes.symbols,
    path: rel,
    language: null,
    engine: lspRes.serverAvailable ? lspRes.source : "none",
  });
}

/**
 * GET /api/workspace/symbols?path=<rel>
 */
export const GET = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `ws-symbols:${user.id}`, RATE_LIMITS.chat);
  if (limited) return limited;

  const rel = (new URL(req.url).searchParams.get("path") || "").trim();
  return handleSymbols(user.id, rel);
});

/**
 * POST /api/workspace/symbols  body { path, content? }
 * Extracts live AST/LSP symbols for unsaved editor buffers as well as saved files.
 */
export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `ws-symbols:${user.id}`, RATE_LIMITS.chat);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  if (body === null) return apiError("Invalid JSON body.", 400);
  const parsed = postSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }

  return handleSymbols(user.id, parsed.data.path, parsed.data.content);
});
