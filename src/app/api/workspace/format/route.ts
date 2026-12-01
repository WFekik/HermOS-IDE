import { spawn } from "child_process";
import { existsSync } from "fs";
import fs from "fs/promises";
import path from "path";
import { NextRequest } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import {
  getActiveWorkspace,
  ensureDefaultWorkspace,
  safePath,
  readFileWs,
  MAX_FILE_BYTES,
} from "@/lib/workspace";
import { computeDiff, type DiffLine } from "@/lib/diff";
import { formatTsContent, isTsSupportedFile } from "@/lib/lsp/ts-service";
import { resolveExecutableOnPath } from "@/lib/lsp/client-manager";
import { byteCappedContent, noNulBytes } from "@/lib/validation";
import {
  withErrorHandler,
  parseJson,
  apiError,
  unauthorized,
  ok,
} from "@/app/api/_lib/helpers";

/**
 * Code formatter (proposed changes only — does NOT write to disk).
 *
 *   POST /api/workspace/format  body { path: string, content?: string }
 *
 * Attempts local workspace/system formatters via `execFile`/stdin (biome, prettier,
 * rustfmt, ruff, gofmt), then falls back to embedded TypeScript LanguageService formatting,
 * JSON pretty-printing, or whitespace tidying.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const FORMAT_TIMEOUT_MS = 10_000;
const UNSAFE_PATH_METACHAR_RE = /[&|<>^%!"`\r\n\0;]/;
const UNSAFE_CMD_ARG_RE = /[&|<>^%!"`\r\n\0;()]/;

const formatSchema = z
  .object({
    path: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .refine(noNulBytes, { message: "Invalid path." })
      .refine((p) => !UNSAFE_PATH_METACHAR_RE.test(p), {
        message: "Path contains unsafe characters.",
      }),
    content: byteCappedContent(MAX_FILE_BYTES).optional(),
  })
  .refine((d) => d.content === undefined || noNulBytes(d.content), {
    message: "Content cannot contain NUL bytes",
    path: ["content"],
  });

const BIOME_EXTS = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts", ".json", ".jsonc", ".css"]);
const PRETTIER_EXTS = new Set([
  ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts",
  ".json", ".css", ".scss", ".less", ".md", ".mdx", ".html", ".yaml", ".yml",
]);

function tidyText(input: string): string {
  const normalised = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const parts = normalised.split("\n");
  if (parts.length > 0 && normalised.endsWith("\n")) parts.pop();

  const trimmed = parts.map((line) => line.replace(/[ \t]+$/g, ""));
  const collapsed: string[] = [];
  let blankRun = 0;
  for (const line of trimmed) {
    if (line === "") {
      blankRun++;
      if (blankRun <= 2) collapsed.push(line);
    } else {
      blankRun = 0;
      collapsed.push(line);
    }
  }

  let start = 0;
  while (start < collapsed.length && collapsed[start] === "") start++;
  let end = collapsed.length;
  while (end > start && collapsed[end - 1] === "") end--;
  const body = collapsed.slice(start, end);
  return body.length === 0 ? "" : body.join("\n") + "\n";
}

function formatJson(input: string): { ok: true; out: string } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(input);
    return { ok: true, out: JSON.stringify(parsed, null, 2) + "\n" };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Invalid JSON",
    };
  }
}

function resolveLocalNodeBin(workspaceRoot: string, binName: string): string | null {
  const candidates =
    process.platform === "win32"
      ? [
          path.join(workspaceRoot, "node_modules", ".bin", `${binName}.cmd`),
          path.join(workspaceRoot, "node_modules", ".bin", `${binName}.exe`),
          path.join(workspaceRoot, "node_modules", ".bin", binName),
        ]
      : [path.join(workspaceRoot, "node_modules", ".bin", binName)];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return resolveExecutableOnPath(binName);
}

function runStdinFormatter(
  exe: string,
  args: string[],
  cwd: string,
  input: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    const useCmdShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(exe);
    if (
      useCmdShell &&
      (UNSAFE_PATH_METACHAR_RE.test(exe) || args.some((a) => UNSAFE_CMD_ARG_RE.test(a)))
    ) {
      resolve(null);
      return;
    }
    let child;
    try {
      child = useCmdShell
        ? spawn("cmd.exe", ["/d", "/c", exe, ...args], {
            cwd,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          })
        : spawn(exe, args, {
            cwd,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          });
    } catch {
      resolve(null);
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const finish = (result: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish(null);
    }, FORMAT_TIMEOUT_MS);

    child.stdout?.on("data", (d: Buffer) => {
      totalBytes += d.length;
      if (totalBytes <= MAX_FILE_BYTES * 2) chunks.push(d);
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code === 0 && totalBytes <= MAX_FILE_BYTES * 2) {
        finish(Buffer.concat(chunks).toString("utf8"));
      } else {
        finish(null);
      }
    });

    child.stdin?.end(input, "utf8");
  });
}

async function tryExternalFormatter(
  workspaceRoot: string,
  relPosix: string,
  ext: string,
  content: string,
): Promise<{ content: string; formatter: string } | null> {
  if (BIOME_EXTS.has(ext)) {
    const biome = resolveLocalNodeBin(workspaceRoot, "biome");
    if (biome) {
      const formatted = await runStdinFormatter(
        biome,
        ["format", "--stdin-file-path", relPosix],
        workspaceRoot,
        content,
      );
      if (formatted !== null) return { content: formatted, formatter: "biome" };
    }
  }
  if (PRETTIER_EXTS.has(ext)) {
    const prettier = resolveLocalNodeBin(workspaceRoot, "prettier");
    if (prettier) {
      const formatted = await runStdinFormatter(
        prettier,
        ["--stdin-filepath", relPosix],
        workspaceRoot,
        content,
      );
      if (formatted !== null) return { content: formatted, formatter: "prettier" };
    }
  }
  if (ext === ".rs") {
    const rustfmt = resolveExecutableOnPath("rustfmt");
    if (rustfmt) {
      const formatted = await runStdinFormatter(
        rustfmt,
        ["--emit", "stdout"],
        workspaceRoot,
        content,
      );
      if (formatted !== null) return { content: formatted, formatter: "rustfmt" };
    }
  }
  if (ext === ".py" || ext === ".pyi") {
    const ruff = resolveExecutableOnPath("ruff");
    if (ruff) {
      const formatted = await runStdinFormatter(
        ruff,
        ["format", "--stdin-filename", relPosix, "-"],
        workspaceRoot,
        content,
      );
      if (formatted !== null) return { content: formatted, formatter: "ruff" };
    }
  }
  if (ext === ".go") {
    const gofmt = resolveExecutableOnPath("gofmt");
    if (gofmt) {
      const formatted = await runStdinFormatter(gofmt, [], workspaceRoot, content);
      if (formatted !== null) return { content: formatted, formatter: "gofmt" };
    }
  }
  return null;
}

export const POST = withErrorHandler(async (req: NextRequest) => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }
  const limited = await withRateLimit(req, `ws-format:${user.id}`, {
    capacity: 20,
    refillPerSec: 20 / 60,
  });
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  const parsed = formatSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid payload.", 400, { details: parsed.error.flatten() });
  }
  const rel = parsed.data.path;

  let ws = await getActiveWorkspace(user.id);
  if (!ws) ws = await ensureDefaultWorkspace(user.id);

  const abs = safePath(user.id, ws.name, rel, ws.rootDir);
  if (!abs) return apiError("Invalid path.", 400);

  let oldContent = parsed.data.content;
  if (oldContent === undefined) {
    const stat = await fs.stat(abs).catch(() => null);
    if (!stat || !stat.isFile()) return apiError("File not found.", 404);
    if (stat.size > MAX_FILE_BYTES) {
      return apiError(`File too large to format (max ${MAX_FILE_BYTES} bytes).`, 400);
    }
    try {
      const file = await readFileWs(user.id, ws.name, rel, undefined, ws.rootDir);
      oldContent = file.content;
    } catch (e) {
      return apiError(e instanceof Error ? e.message : "read failed", 400);
    }
  }

  const ext = path.extname(rel).toLowerCase();
  const relPosix = path.relative(path.resolve(ws.rootDir), abs).split(path.sep).join("/");

  let newContent: string | null = null;
  let formatter = "tidy";

  const extRes = await tryExternalFormatter(ws.rootDir, relPosix, ext, oldContent);
  if (extRes) {
    newContent = extRes.content;
    formatter = extRes.formatter;
  } else if (ext === ".json") {
    const r = formatJson(oldContent);
    if (!r.ok) {
      return apiError("Invalid JSON", 422, { detail: r.error });
    }
    newContent = r.out;
    formatter = "json";
  } else if (isTsSupportedFile(rel)) {
    newContent = tidyText(formatTsContent(relPosix, oldContent));
    formatter = "typescript";
  } else if (ext === ".css" || ext === ".scss" || ext === ".md" || ext === ".mdx") {
    newContent = tidyText(oldContent);
    formatter = "tidy";
  } else {
    return apiError(
      `No formatter available for "${ext || "unknown"}" files.`,
      400,
    );
  }

  if (newContent === oldContent) {
    return ok({ ok: true, path: rel, unchanged: true, formatter });
  }

  const diff: DiffLine[] = computeDiff(oldContent, newContent);
  return ok({
    ok: true,
    path: rel,
    oldContent,
    newContent,
    diff,
    formatter,
  });
});
