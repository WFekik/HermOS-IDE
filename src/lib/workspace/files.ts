/**
 * File content operations inside a workspace: read, atomic write with
 * conflict detection, find/replace edits, create/delete/mkdir/rename.
 */
import path from "path";
import fs from "fs/promises";
import { existsSync } from "fs";
import { createHash } from "crypto";
import { db } from "@/lib/db";
import { safePath, ensureDir, userRoot, isSubpathOrEqual, rootDirCache } from "./paths";

/** Atomically write `content` to `abs` via a temp file in the same directory. */
async function atomicWriteFile(abs: string, content: string): Promise<void> {
  const tmp = `${abs}.hermos-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.writeFile(tmp, content, "utf8");
  try {
    // Preserve target's existing permissions mode across atomic rename.
    try {
      const existing = await fs.stat(abs);
      await fs.chmod(tmp, existing.mode).catch(() => {});
    } catch {
      // Target does not exist yet — nothing to preserve.
    }
    await fs.rename(tmp, abs);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

export class FileConflictError extends Error {
  path: string;
  diskHash: string;
  diskMtimeMs: number;
  diskContent: string;
  constructor(filePath: string, diskHash: string, diskMtimeMs: number, diskContent: string) {
    super(`File "${filePath}" has been modified on disk since it was loaded.`);
    this.name = "FileConflictError";
    this.path = filePath;
    this.diskHash = diskHash;
    this.diskMtimeMs = diskMtimeMs;
    this.diskContent = diskContent;
  }
}

/** Single source of truth for file write size. Zod schemas + autosave must stay in sync. */
export const MAX_FILE_BYTES = 1_000_000;

export async function writeFileWs(
  userId: string,
  wsName: string,
  rel: string,
  content: string,
  rootDir?: string,
  opts?: { expectedHash?: string; expectedMtimeMs?: number },
): Promise<{ path: string; bytes: number; hash: string; mtimeMs: number }> {
  const abs = safePath(userId, wsName, rel, rootDir);
  if (!abs) throw new Error("Invalid path.");
  // Defense-in-depth: never persist the binary placeholder text over a real
  // binary. Matches the full placeholder format (not just the prefix) so a
  // legitimate text file starting with those words still saves.
  if (/^\(binary file: \d+ bytes — cannot be displayed as text\)$/.test(content)) {
    throw new Error("Refusing to save binary placeholder.");
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_FILE_BYTES) throw new Error("Content too large.");

  if (opts?.expectedHash !== undefined || opts?.expectedMtimeMs !== undefined) {
    const existingStat = await fs.stat(abs).catch(() => null);
    if (existingStat && existingStat.isFile()) {
      const existingBuf = await fs.readFile(abs);
      const diskHash = createHash("sha256").update(existingBuf).digest("hex");
      const hashMismatch = opts.expectedHash !== undefined && diskHash !== opts.expectedHash;
      const mtimeMismatch =
        opts.expectedMtimeMs !== undefined &&
        Math.abs(existingStat.mtimeMs - opts.expectedMtimeMs) > 5 &&
        (opts.expectedHash === undefined || diskHash !== opts.expectedHash);
      if (hashMismatch || mtimeMismatch) {
        throw new FileConflictError(
          rel,
          diskHash,
          existingStat.mtimeMs,
          existingBuf.toString("utf8"),
        );
      }
    }
  }

  await ensureDir(path.dirname(abs));
  await atomicWriteFile(abs, content);
  const newStat = await fs.stat(abs).catch(() => null);
  const hash = createHash("sha256").update(content, "utf8").digest("hex");
  return { path: rel, bytes, hash, mtimeMs: newStat?.mtimeMs ?? Date.now() };
}

function normalizeHorizontalWs(line: string): string {
  return line.trim().replace(/[ \t]+/g, " ");
}

/**
 * Applies a find/replace operation with exact substring and line-trimmed horizontal-whitespace
 * fallback matching (never stripping word-separating spaces across identifiers).
 * Returns updated content, applied occurrence count, and total candidate matches found.
 */
export function applyEditToContent(
  content: string,
  find: string,
  replace: string,
  replaceAll = false,
): { content: string; occurrences: number; totalMatches?: number } {
  let occurrences = 0;

  if (content.includes(find)) {
    const totalMatches = find === "" ? 1 : content.split(find).length - 1;
    const updated = replaceAll
      ? content.split(find).reduce((acc: string, part: string, i: number) => {
          if (i === 0) return part;
          occurrences++;
          return acc + replace + part;
        }, "")
      : content.replace(find, () => {
          occurrences = 1;
          return replace;
        });
    return { content: updated, occurrences, totalMatches };
  }

  // Fallback: line-trimmed, horizontal-whitespace-normalized block matching.
  // Never strips spaces completely (`return a` will never match `return alpha`),
  // and preserves line boundaries cleanly.
  if (!find.trim()) {
    return { content, occurrences: 0, totalMatches: 0 };
  }

  const normFind = find.replace(/\r\n/g, "\n");
  const findLinesRaw = normFind.split("\n");
  const findLinesNorm = findLinesRaw.map(normalizeHorizontalWs);

  // Build line offsets in `content` preserving exact spans.
  const lineRanges: Array<{ start: number; end: number; norm: string }> = [];
  let lineStart = 0;
  for (let i = 0; i <= content.length; i++) {
    if (i === content.length || content[i] === "\n") {
      const rawEnd = i > lineStart && content[i - 1] === "\r" ? i - 1 : i;
      lineRanges.push({
        start: lineStart,
        end: rawEnd,
        norm: normalizeHorizontalWs(content.slice(lineStart, rawEnd)),
      });
      lineStart = i + 1;
    }
  }

  const n = findLinesNorm.length;
  const spanMatches: Array<{ start: number; end: number }> = [];
  for (let i = 0; i <= lineRanges.length - n; i++) {
    let matched = true;
    for (let k = 0; k < n; k++) {
      if (lineRanges[i + k].norm !== findLinesNorm[k]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      spanMatches.push({
        start: lineRanges[i].start,
        end: lineRanges[i + n - 1].end,
      });
      i += n - 1;
    }
  }

  if (spanMatches.length === 0) {
    return { content, occurrences: 0, totalMatches: 0 };
  }

  const toApply = replaceAll ? spanMatches : [spanMatches[0]];
  let out = "";
  let cursor = 0;
  for (const span of toApply) {
    out += content.slice(cursor, span.start) + replace;
    cursor = span.end;
    occurrences++;
  }
  out += content.slice(cursor);

  return { content: out, occurrences, totalMatches: spanMatches.length };
}

/** In-place edit: replace occurrence(s) of `find` with `replace` in a file. */
export async function editFileWs(
  userId: string,
  wsName: string,
  rel: string,
  find: string,
  replace: string,
  replaceAll = false,
  rootDir?: string,
): Promise<{ path: string; occurrences: number }> {
  const abs = safePath(userId, wsName, rel, rootDir);
  if (!abs) throw new Error("Invalid path.");
  const original = await fs.readFile(/* turbopackIgnore: true */ abs, "utf8");
  const { content: updated, occurrences, totalMatches } = applyEditToContent(
    original,
    find,
    replace,
    replaceAll,
  );
  if (occurrences === 0) {
    throw new Error("Text to find not present in file.");
  }
  if (!replaceAll && (totalMatches ?? occurrences) > 1) {
    throw new Error(
      `Found ${totalMatches ?? occurrences} occurrences of the target text in ${rel}. Provide more surrounding context to uniquely identify the edit, or pass replaceAll=true.`,
    );
  }
  await atomicWriteFile(abs, updated);
  return { path: rel, occurrences };
}

/** Error thrown by `multiEditWs` containing the 0-based index of the failed edit. */
export class MultiEditError extends Error {
  index: number;
  constructor(message: string, index: number) {
    super(message);
    this.name = "MultiEditError";
    this.index = index;
  }
}

export interface MultiEditOp {
  find: string;
  replace: string;
  replaceAll?: boolean;
}

/**
 * Applies multiple find/replace edits to a file atomically in-memory before writing.
 * Throws `MultiEditError` if any edit fails without modifying the on-disk file.
 */
export async function multiEditWs(
  userId: string,
  wsName: string,
  rel: string,
  edits: MultiEditOp[],
  rootDir?: string,
): Promise<{
  path: string;
  occurrences: number[];
  totalOccurrences: number;
  oldContent: string;
  newContent: string;
}> {
  const abs = safePath(userId, wsName, rel, rootDir);
  if (!abs) throw new Error("Invalid path.");
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error("multi_edit requires a non-empty `edits` array.");
  }
  const oldContent = await fs.readFile(/* turbopackIgnore: true */ abs, "utf8");
  let content = oldContent;
  const occurrences: number[] = [];
  let totalOccurrences = 0;
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    if (!e || typeof e.find !== "string" || typeof e.replace !== "string") {
      throw new MultiEditError(
        `Edit #${i + 1} of ${edits.length}: invalid edit shape (must have string \`find\` and \`replace\`).`,
        i,
      );
    }
    const r = applyEditToContent(content, e.find, e.replace, Boolean(e.replaceAll));
    if (r.occurrences === 0) {
      throw new MultiEditError(
        `Edit #${i + 1} of ${edits.length}: text to find not present in file (after previous edits were applied).`,
        i,
      );
    }
    if (!e.replaceAll && (r.totalMatches ?? r.occurrences) > 1) {
      throw new MultiEditError(
        `Edit #${i + 1} of ${edits.length}: found ${r.totalMatches ?? r.occurrences} occurrences; provide more context or set replaceAll=true.`,
        i,
      );
    }
    content = r.content;
    occurrences.push(r.occurrences);
    totalOccurrences += r.occurrences;
  }
  // All edits succeeded — write the final content in one shot.
  await atomicWriteFile(abs, content);
  return {
    path: rel,
    occurrences,
    totalOccurrences,
    oldContent,
    newContent: content,
  };
}

export async function createFileWs(
  userId: string,
  wsName: string,
  rel: string,
  content = "",
  rootDir?: string,
): Promise<{ path: string; bytes: number }> {
  return writeFileWs(userId, wsName, rel, content, rootDir);
}

export async function deletePathWs(
  userId: string,
  wsName: string,
  rel: string,
  rootDir?: string,
): Promise<{ path: string; existed: boolean; deleted: boolean }> {
  const abs = safePath(userId, wsName, rel, rootDir);
  if (!abs) throw new Error("Invalid path.");
  const base = rootDir ?? path.join(userRoot(userId), wsName);
  if (abs === base) throw new Error("Cannot delete workspace root.");
  // Cross-workspace delete guard: when operating inside the default workspace,
  // a first segment matching a sibling workspace name must never resolve to
  // a sibling workspace directory. `safePath` already scopes to `base`, but
  // this is defense-in-depth against stale rootDir caches pointing at the
  // legacy `<user>/` layout (where default root WAS the user dir).
  // Fail-closed: if the sibling lookup itself errors, refuse the delete
  // (retryable toast) rather than risk removing the wrong directory.
  if (wsName === "default") {
    // Normalize first ("a/../b" targets b, not a) so dotted paths can't
    // false-positive against a sibling name. Escape attempts ("../x")
    // never match a workspace name and are rejected downstream by safePath.
    const normalized = path.posix.normalize(rel.replace(/\\/g, "/").replace(/^\/+/, ""));
    const firstSeg = normalized.split("/")[0] ?? "";
    if (firstSeg) {
      let siblings: Array<{ name: string }>;
      try {
        siblings = await db.workspace.findMany({ where: { userId }, select: { name: true } });
      } catch {
        throw new Error("Cannot verify workspace boundary — refusing delete. Retry in a moment.");
      }
      // In the current layout the default root is `<user>/default`, so a
      // child literally named like the current workspace (any casing) is an
      // ordinary folder — exclude it from the sibling comparison. In the
      // legacy layout (root === user dir) every name comparison applies.
      const baseIsIsolatedDefault =
        path.basename(path.resolve(base)).toLowerCase() === "default";
      const lower = firstSeg.toLowerCase();
      const hit = siblings.some((s) => {
        if (s.name.toLowerCase() !== lower) return false;
        if (baseIsIsolatedDefault && s.name.toLowerCase() === wsName.toLowerCase()) return false;
        return true;
      });
      if (hit) {
        throw new Error("Refusing to delete a sibling workspace directory. Delete the workspace itself instead.");
      }
    }
  }
  const existed = await fs.stat(/* turbopackIgnore: true */ abs).then(() => true).catch(() => false);
  if (!existed) {
    return { path: rel, existed: false, deleted: false };
  }
  await fs.rm(abs, { recursive: true, force: true });
  return { path: rel, existed: true, deleted: true };
}

export async function mkdirWs(
  userId: string,
  wsName: string,
  rel: string,
  rootDir?: string,
): Promise<{ path: string }> {
  const abs = safePath(userId, wsName, rel, rootDir);
  if (!abs) throw new Error("Invalid path.");
  await ensureDir(abs);
  return { path: rel };
}

export async function renamePathWs(
  userId: string,
  wsName: string,
  from: string,
  to: string,
  rootDir?: string,
  opts?: { overwrite?: boolean },
): Promise<{ from: string; to: string }> {
  const fromAbs = safePath(userId, wsName, from, rootDir);
  const toAbs = safePath(userId, wsName, to, rootDir);
  if (!fromAbs || !toAbs) throw new Error("Invalid path.");
  if (fromAbs === toAbs) throw new Error("Source and destination are the same path.");
  // "Move into itself" only applies to directories — and isSubpathOrEqual is
  // case-insensitive on win32, so a file case-only rename (foo.txt → Foo.txt)
  // must not be misclassified. Stat the source first.
  const fromStat = await fs.stat(/* turbopackIgnore: true */ fromAbs).catch(() => null);
  if (!fromStat) throw new Error("Source not found.");
  if (fromStat.isDirectory() && isSubpathOrEqual(toAbs, fromAbs)) {
    // On win32 the containment check is case-insensitive, so exclude a
    // pure case-only rename (foo → Foo) — same directory, not "into itself".
    const sameDir =
      process.platform === "win32"
        ? fromAbs.toLowerCase() === toAbs.toLowerCase()
        : fromAbs === toAbs;
    if (!sameDir) throw new Error("Cannot move a directory into itself.");
  }
  if (!opts?.overwrite && existsSync(/* turbopackIgnore: true */ toAbs)) {
    // Same-file case-only rename on win32 (foo.txt → Foo.txt) resolves to
    // the existing file by design — not an overwrite, single attempt.
    const sameFile =
      process.platform === "win32"
        ? fromAbs.toLowerCase() === toAbs.toLowerCase()
        : fromAbs === toAbs;
    if (!sameFile) {
      throw new Error("Destination already exists. Pass overwrite to replace it.");
    }
  }
  await ensureDir(path.dirname(toAbs));
  await fs.rename(fromAbs, toAbs);
  return { from, to };
}
