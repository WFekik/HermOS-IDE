/** Workspace text search: ripgrep fast path with a bounded JS walker fallback. */
import path from "path";
import fs from "fs/promises";
import { existsSync } from "fs";
import { spawn, execFile } from "child_process";
import { safePath, findExeOnPath } from "./paths";
import { MAX_FILE_BYTES } from "./files";
import { HEAVY_TREE_DIRS, ROOT_ONLY_HEAVY_DIRS, isHeavyTreeDir, globToRegex } from "./tree";

export interface GrepMatch {
  path: string; // relative to workspace root
  line: number; // 1-based
  column: number; // 1-based
  preview: string; // the matching line, trimmed to ≤200 chars
  matchStart: number; // char index in preview where match starts
  matchEnd: number; // char index in preview where match ends
}

// Binary file extensions to skip when scanning content. We can't read these as
// UTF-8 and they'd produce noise / huge false-positive matches.
const BINARY_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "bmp", "ico", "webp", "tiff", "tif", "svgz",
  "mp3", "mp4", "wav", "avi", "mov", "mkv", "flv", "webm", "ogg", "aac",
  "pdf", "zip", "tar", "gz", "tgz", "rar", "7z", "bz2", "xz", "zst",
  "exe", "dll", "so", "bin", "dylib", "o", "a",
  "class", "jar", "war", "ear",
  "db", "sqlite", "sqlite3",
  "woff", "woff2", "ttf", "otf", "eot",
  "node", "wasm", "pyc", "pyo",
  "lockb",
]);

function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot === -1) return "";
  return name.slice(dot + 1).toLowerCase();
}

// Note: globToRegex is defined and exported above.

function buildPreview(
  line: string,
  matchIdx: number, // 0-based match index in the ORIGINAL line
  matchLen: number,
): { preview: string; matchStart: number; matchEnd: number } | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  // Rebase the match index onto the trimmed line (leading whitespace removed).
  const leading = line.length - trimmed.length;
  const idx = Math.max(0, matchIdx - leading);
  if (matchLen <= 0 || idx >= trimmed.length) return null;
  const clampedLen = Math.min(matchLen, trimmed.length - idx);

  // Most lines fit comfortably in 200 chars — use them as-is.
  const MAX = 200;
  if (trimmed.length <= MAX) {
    return { preview: trimmed, matchStart: idx, matchEnd: idx + clampedLen };
  }

  // Long line: carve a window around the match so the highlighted span is
  // always visible. Reserve up to 60 chars before the match for context.
  const MAX_SLICE = MAX - 2; // leave room for leading/trailing ellipsis
  const before = Math.min(60, idx);
  let start = idx - before;
  let end = start + MAX_SLICE;
  if (end > trimmed.length) {
    end = trimmed.length;
    start = Math.max(0, end - MAX_SLICE);
  }
  const slice = trimmed.slice(start, end);
  let matchStart = idx - start;
  let matchEnd = matchStart + clampedLen;
  let preview = slice;
  if (start > 0) {
    preview = "…" + preview;
    matchStart += 1;
    matchEnd += 1;
  }
  if (end < trimmed.length) {
    preview = preview + "…";
  }
  return { preview, matchStart, matchEnd };
}

/** Match one line of source text and produce a preview + highlight span (regex or literal). */
function matchLine(
  line: string,
  patternRe: RegExp | null,
  queryLower: string | null,
): { preview: string; matchStart: number; matchEnd: number; rawIdx: number } | null {
  if (patternRe) {
    patternRe.lastIndex = 0; // defensive — caller regexes are non-global
    const m = patternRe.exec(line);
    if (!m || m[0].length === 0) return null;
    const built = buildPreview(line, m.index, m[0].length);
    return built ? { ...built, rawIdx: m.index } : null;
  }
  if (!queryLower) return null;
  const origIdx = line.toLowerCase().indexOf(queryLower);
  if (origIdx === -1) return null;
  const built = buildPreview(line, origIdx, queryLower.length);
  return built ? { ...built, rawIdx: origIdx } : null;
}

export type GrepTruncationReason = "max_results" | "timeout" | "max_bytes" | "max_dirs";

export interface GrepSearchResult {
  matches: GrepMatch[];
  truncated: boolean;
  reason?: GrepTruncationReason;
}

async function tryRipgrepSearch(
  searchRootAbs: string,
  query: string,
  maxResults: number,
  opts: {
    filePattern?: string;
    patternRe: RegExp | null;
    toWsRel: (rel: string) => string;
  },
): Promise<GrepSearchResult | null> {
  const rgExe = findExeOnPath([process.platform === "win32" ? "rg.exe" : "rg"]);
  if (!rgExe) return null;

  const args = [
    "--json",
    "--no-ignore",
    "--hidden",
    "--ignore-case",
    "--max-filesize",
    String(MAX_FILE_BYTES),
    "--max-count",
    String(maxResults),
  ];
  for (const dir of HEAVY_TREE_DIRS) {
    if (ROOT_ONLY_HEAVY_DIRS.has(dir)) {
      args.push("-g", `!/${dir}/**`);
    } else {
      args.push("-g", `!**/${dir}/**`);
    }
  }
  if (opts.filePattern) {
    args.push("-g", opts.filePattern);
  }
  if (!opts.patternRe) {
    args.push("-F");
  }
  args.push("-e", opts.patternRe ? opts.patternRe.source : query, ".");

  return new Promise((resolve) => {
    execFile(
      rgExe,
      args,
      { cwd: searchRootAbs, timeout: 6000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err && (err as NodeJS.ErrnoException & { code?: number }).code !== 1) {
          resolve(null);
          return;
        }
        const matches: GrepMatch[] = [];
        let truncated = false;
        let reason: GrepTruncationReason | undefined;
        const queryLower = query.toLowerCase();

        for (const rawLine of stdout.split("\n")) {
          if (!rawLine) continue;
          let parsed: { type?: string; data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } } };
          try {
            parsed = JSON.parse(rawLine);
          } catch {
            continue;
          }
          if (parsed.type !== "match" || !parsed.data?.path?.text || !parsed.data?.lines?.text) continue;
          const relPosix = parsed.data.path.text.replace(/^\.[\\/]/, "").replace(/\\/g, "/");
          if (BINARY_EXTS.has(fileExtension(relPosix))) continue;
          const lineText = parsed.data.lines.text.replace(/\r?\n$/, "");
          const built = matchLine(lineText, opts.patternRe, opts.patternRe ? null : queryLower);
          if (!built) continue;
          if (matches.length >= maxResults) {
            truncated = true;
            reason = "max_results";
            break;
          }
          matches.push({
            path: opts.toWsRel(relPosix),
            line: parsed.data.line_number ?? 1,
            column: built.rawIdx + 1,
            preview: built.preview,
            matchStart: built.matchStart,
            matchEnd: built.matchEnd,
          });
        }
        resolve({ matches, truncated, reason });
      },
    );
  });
}

/**
 * Searches file contents across workspace for text or regex patterns via ripgrep (when installed)
 * or bounded BFS fallback, tracking truncation and skipping binary files (extension + NUL bytes).
 */
export async function grepWorkspaceDetailed(
  userId: string,
  wsName: string,
  query: string,
  opts?: { maxResults?: number; filePattern?: string; subPath?: string; rootDir?: string; regex?: RegExp },
): Promise<GrepSearchResult> {
  const q = (query || "").trim();
  if (q.length < 1 || q.length > 200) {
    throw new Error("Query must be 1–200 characters.");
  }
  const maxResults = Math.max(1, Math.min(200, opts?.maxResults ?? 100));
  const patternRe = opts?.regex ?? null;

  let searchRootAbs: string;
  let subPathRel: string;
  if (opts?.subPath && opts.subPath.trim() && opts.subPath.trim() !== ".") {
    const resolved = safePath(userId, wsName, opts.subPath, opts.rootDir);
    if (!resolved) throw new Error("Invalid search path.");
    searchRootAbs = resolved;
    subPathRel = opts.subPath
      .trim()
      .replace(/^\.?\//, "")
      .replace(/\/+$/, "");
    if (subPathRel.split("/").some((s) => s === "..")) throw new Error("Invalid search path.");
  } else {
    const resolvedRoot = safePath(userId, wsName, ".", opts?.rootDir);
    if (!resolvedRoot) throw new Error("Invalid search path.");
    searchRootAbs = resolvedRoot;
    subPathRel = "";
  }
  if (!existsSync(/* turbopackIgnore: true */ searchRootAbs)) {
    return { matches: [], truncated: false };
  }

  let globRe: RegExp | null = null;
  if (opts?.filePattern && opts.filePattern.trim()) {
    globRe = globToRegex(opts.filePattern.trim());
  }

  const queryLower = q.toLowerCase();
  const toWsRel = (rel: string): string =>
    subPathRel ? (rel ? `${subPathRel}/${rel}` : subPathRel) : rel;

  const rootStat = await fs.stat(/* turbopackIgnore: true */ searchRootAbs).catch(() => null);
  if (rootStat?.isFile()) {
    if (rootStat.size > MAX_FILE_BYTES) return { matches: [], truncated: false };
    if (globRe && !globRe.test(path.basename(searchRootAbs))) return { matches: [], truncated: false };
    if (BINARY_EXTS.has(fileExtension(path.basename(searchRootAbs)))) return { matches: [], truncated: false };
    let buf: Buffer;
    try {
      buf = await fs.readFile(/* turbopackIgnore: true */ searchRootAbs);
    } catch {
      return { matches: [], truncated: false };
    }
    if (buf.subarray(0, 8192).includes(0)) return { matches: [], truncated: false };
    const content = buf.toString("utf8");
    const lines = content.split("\n");
    const singleMatches: GrepMatch[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (singleMatches.length >= maxResults) {
        return { matches: singleMatches, truncated: true, reason: "max_results" };
      }
      const built = matchLine(lines[i], patternRe, patternRe ? null : queryLower);
      if (!built) continue;
      singleMatches.push({
        path: subPathRel || path.basename(searchRootAbs),
        line: i + 1,
        column: built.rawIdx + 1,
        preview: built.preview,
        matchStart: built.matchStart,
        matchEnd: built.matchEnd,
      });
    }
    return { matches: singleMatches, truncated: false };
  }

  const rgResult = await tryRipgrepSearch(searchRootAbs, q, maxResults, {
    filePattern: opts?.filePattern?.trim(),
    patternRe,
    toWsRel,
  });
  if (rgResult) return rgResult;

  const matches: GrepMatch[] = [];
  let truncated = false;
  let reason: GrepTruncationReason | undefined;
  const deadline = Date.now() + 8000;
  let totalBytes = 0;
  const MAX_TOTAL_BYTES = 20_000_000;
  let visitedDirs = 0;
  const MAX_VISITED_DIRS = 5000;

  const stack: Array<{ abs: string; rel: string }> = [{ abs: searchRootAbs, rel: "" }];
  let stackIdx = 0;
  while (stackIdx < stack.length) {
    if (matches.length >= maxResults) {
      truncated = true;
      reason = "max_results";
      break;
    }
    if (Date.now() > deadline) {
      truncated = true;
      reason = "timeout";
      break;
    }
    if (totalBytes > MAX_TOTAL_BYTES) {
      truncated = true;
      reason = "max_bytes";
      break;
    }
    if (visitedDirs > MAX_VISITED_DIRS) {
      truncated = true;
      reason = "max_dirs";
      break;
    }
    const { abs, rel } = stack[stackIdx++]!;
    visitedDirs++;
    let entries: import("fs").Dirent[];
    try {
      entries = await fs.readdir(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (matches.length >= maxResults) {
        truncated = true;
        reason = "max_results";
        break;
      }
      if (entry.isDirectory()) {
        if (isHeavyTreeDir(entry.name, rel)) continue;
        stack.push({
          abs: path.join(abs, entry.name),
          rel: rel ? `${rel}/${entry.name}` : entry.name,
        });
        continue;
      }
      if (!entry.isFile()) continue;
      if (globRe && !globRe.test(entry.name)) continue;
      const ext = fileExtension(entry.name);
      if (BINARY_EXTS.has(ext)) continue;

      let stat;
      try {
        stat = await fs.stat(path.join(abs, entry.name));
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      if (totalBytes + stat.size > MAX_TOTAL_BYTES) {
        truncated = true;
        reason = "max_bytes";
        break;
      }
      totalBytes += stat.size;

      let buf: Buffer;
      try {
        buf = await fs.readFile(path.join(abs, entry.name));
      } catch {
        continue;
      }
      if (buf.subarray(0, 8192).includes(0)) continue;
      const content = buf.toString("utf8");
      const fileRel = toWsRel(rel ? `${rel}/${entry.name}` : entry.name);

      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (matches.length >= maxResults) {
          truncated = true;
          reason = "max_results";
          break;
        }
        const built = matchLine(lines[i], patternRe, patternRe ? null : queryLower);
        if (!built) continue;
        matches.push({
          path: fileRel,
          line: i + 1,
          column: built.rawIdx + 1,
          preview: built.preview,
          matchStart: built.matchStart,
          matchEnd: built.matchEnd,
        });
      }
    }
  }

  return { matches, truncated, reason };
}

export async function grepWorkspace(
  userId: string,
  wsName: string,
  query: string,
  opts?: { maxResults?: number; filePattern?: string; subPath?: string; rootDir?: string; regex?: RegExp },
): Promise<GrepMatch[]> {
  const result = await grepWorkspaceDetailed(userId, wsName, query, opts);
  return result.matches;
}
