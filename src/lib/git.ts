import { execFile as execFileCb } from "child_process";
import fs from "fs";
import { promisify } from "util";
import path from "path";

/**
 * Git operations via `execFile` with path confinement under workspace roots.
 * Invariants: safe defaults on failure (never throws), capped output sizes, and posix-relative paths.
 */

const execFile = promisify(execFileCb);

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 10 * 1024 * 1024; // 10 MB

const MAX_LOG_ENTRIES = 50;
const MAX_BRANCHES = 200;
const MAX_WORKTREES = 100;
const MAX_PATCH_CHARS = 50_000;

export type GitFileStatus = "A" | "M" | "D" | "R" | "?" | "U";

export interface GitFileChange {
  path: string;
  status: GitFileStatus;
  oldPath?: string;
}

export interface GitStatus {
  branch: string;
  ahead: number;
  behind: number;
  staged: GitFileChange[];
  modified: GitFileChange[];
  untracked: GitFileChange[];
  clean: boolean;
}

export interface GitDiffFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  patch: string;
  binary?: boolean;
}

export interface GitDiffResult {
  files: GitDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface GitLogEntry {
  hash: string;
  author: string;
  date: string; // ISO 8601
  message: string;
}

export interface GitBranch {
  name: string;
  current: boolean;
  remote: boolean;
}

export interface GitWorktree {
  path: string; // absolute path to the worktree on disk
  branch: string; // branch name (short ref), or empty for detached
  head: string; // commit hash
  bare: boolean;
}

interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

/**
 * Run `git <args...>` via execFile without shell expansion.
 * Never throws — returns a result envelope with timeout and error handling.
 */
async function gitExec(rootDir: string, args: string[]): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execFile("git", args, {
      cwd: rootDir,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      shell: false,
      windowsHide: true,
      // Bounded env to prevent parent process vars from altering git behavior.
      env: {
        PATH: process.env.PATH ?? (process.platform === "win32" ? "C:\\Windows\\System32;C:\\Windows" : "/usr/local/bin:/usr/bin:/bin"),
        HOME: process.env.HOME ?? (process.env.USERPROFILE ?? rootDir),
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        NODE_ENV: process.env.NODE_ENV ?? "development",
        GIT_TERMINAL_PROMPT: "0", // never prompt for credentials — fail instead
        ...(process.platform === "win32"
          ? { GIT_ASKPASS: "" }
          : { GIT_ASKPASS: "/bin/true", SSH_ASKPASS: "/bin/true" }),
      },
    });
    return { ok: true, stdout, stderr, exitCode: 0, timedOut: false };
  } catch (e) {
    const err = e as {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      signal?: string;
      message?: string;
    };
    const timedOut = err.signal === "SIGTERM";
    return {
      ok: false,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? "",
      exitCode: typeof err.code === "number" ? err.code : null,
      timedOut,
    };
  }
}

/** Convert a possibly-quoted git path to a plain posix-relative path, decoding UTF-8 octal and C escapes. */
function unquoteGitPath(p: string): string {
  if (!p) return p;
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
    const inner = p.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === "\\" && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (/^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
          bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
          continue;
        }
        const escMap: Record<string, number> = {
          a: 7,
          b: 8,
          t: 9,
          n: 10,
          v: 11,
          f: 12,
          r: 13,
          "\\": 92,
          '"': 34,
        };
        if (next in escMap) {
          bytes.push(escMap[next]);
          i += 1;
          continue;
        }
      }
      const utf8 = Buffer.from(ch, "utf8");
      for (const b of utf8) bytes.push(b);
    }
    return Buffer.from(bytes).toString("utf8");
  }
  return p;
}

/** Convert any OS-native path separators in a path to posix forward slashes. */
function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/** Returns true if `rootDir` is inside a git working tree. */
export async function gitIsRepo(rootDir: string): Promise<boolean> {
  if (!rootDir) return false;
  const res = await gitExec(rootDir, ["rev-parse", "--git-dir"]);
  return res.ok;
}

function emptyStatus(): GitStatus {
  return {
    branch: "",
    ahead: 0,
    behind: 0,
    staged: [],
    modified: [],
    untracked: [],
    clean: true,
  };
}

/**
 * Parse `git status --porcelain=v2 --branch` output into a structured `GitStatus`.
 * Classifies files into staged, modified (unstaged), and untracked.
 */
export async function gitStatus(rootDir: string): Promise<GitStatus> {
  if (!rootDir) return emptyStatus();
  const res = await gitExec(rootDir, [
    "status",
    "--porcelain=v2",
    "--branch",
  ]);
  if (!res.ok) return emptyStatus();

  const status = emptyStatus();
  const lines = res.stdout.split("\n");

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("# branch.head ")) {
      const head = line.slice("# branch.head ".length).trim();
      // "(detached)" is reported for detached HEAD — surface the SHA instead.
      if (head && head !== "(detached)") {
        status.branch = head;
      }
      continue;
    }
    if (line.startsWith("# branch.ab ")) {
      // Format: "# branch.ab +<ahead> -<behind>"
      const m = line.match(/^# branch\.ab \+(\d+) -(\d+)$/);
      if (m) {
        status.ahead = parseInt(m[1], 10) || 0;
        status.behind = parseInt(m[2], 10) || 0;
      }
      continue;
    }
    if (line.startsWith("# branch.oid ") && !status.branch) {
      // Detached HEAD — show the short SHA as the "branch".
      const sha = line.slice("# branch.oid ".length).trim();
      if (sha) status.branch = sha.slice(0, 7);
      continue;
    }
    if (line.startsWith("#")) continue;

    if (line.startsWith("? ")) {
      const p = unquoteGitPath(line.slice(2).trim());
      if (p) {
        status.untracked.push({ path: toPosix(p), status: "?" });
        status.clean = false;
      }
      continue;
    }
    if (line.startsWith("! ")) continue; // ignored

    // Ordinary (1), renamed (2), and unmerged (u) entries have <XY> at chars 2-3.
    const xy = line.slice(2, 4);
    if (xy.length < 2) continue;
    const x = xy[0];
    const y = xy[1];

    // In porcelain v2, ' ' and '.' both indicate unmodified in that column.
    const X_UNMODIFIED = x === " " || x === ".";
    const Y_UNMODIFIED = y === " " || y === ".";

    // Extract path: 9th field for ordinary (`1`), 10th (`<new>\t<orig>`) for renames/copies (`2`),
    // and 11th for unmerged (`u`) entries (which include 3 stage modes + 3 stage OIDs).
    const pathStart = line.startsWith("u ")
      ? findNthFieldStart(line, 10)
      : line.startsWith("2 ")
        ? findNthFieldStart(line, 9)
        : findPathStart(line);
    if (pathStart === -1) continue;
    const rawPathField = line.slice(pathStart);
    let newPathRaw = rawPathField;
    let oldPathRaw: string | undefined;
    if (rawPathField.includes("\t")) {
      const parts = rawPathField.split("\t");
      newPathRaw = parts[0];
      oldPathRaw = parts[1];
    }
    const p = unquoteGitPath(newPathRaw.trim());
    if (!p) continue;
    const posix = toPosix(p);
    const oldPosix = oldPathRaw ? toPosix(unquoteGitPath(oldPathRaw.trim())) : undefined;

    // Staged: X is a real status char (not unmodified, not '?').
    if (!X_UNMODIFIED && x !== "?") {
      status.staged.push({
        path: posix,
        status: x as GitFileStatus,
        ...(oldPosix ? { oldPath: oldPosix } : {}),
      });
      status.clean = false;
    }
    // Unstaged (modified): Y is a real status char (not unmodified, not '?').
    if (!Y_UNMODIFIED && y !== "?") {
      status.modified.push({
        path: posix,
        status: y as GitFileStatus,
      });
      status.clean = false;
    }
  }

  return status;
}

/** Find character offset where the Nth space-delimited field begins. */
function findNthFieldStart(line: string, fieldsToSkip: number): number {
  let spaces = 0;
  let i = 0;
  for (; i < line.length && spaces < fieldsToSkip; i++) {
    if (line[i] === " ") {
      spaces++;
      while (i + 1 < line.length && line[i + 1] === " ") i++;
    }
  }
  return spaces === fieldsToSkip ? i : -1;
}

/** Find character offset where path field begins (after 8 space-delimited fields). */
function findPathStart(line: string): number {
  return findNthFieldStart(line, 8);
}

function emptyDiff(): GitDiffResult {
  return { files: [], totalAdditions: 0, totalDeletions: 0 };
}

/**
 * Parse unified diff into per-file patches with additions and deletions counts.
 */
function parseUnifiedDiff(diff: string): GitDiffResult {
  if (!diff) return emptyDiff();
  const files: GitDiffFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  // Split on 'diff --git ' boundaries.
  const chunks = diff.split(/^diff --git /m);
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const full = "diff --git " + chunk;
    const file = parseDiffChunk(full);
    if (file) {
      files.push(file);
      totalAdditions += file.additions;
      totalDeletions += file.deletions;
    }
  }
  return { files, totalAdditions, totalDeletions };
}

function parseDiffChunk(chunk: string): GitDiffFile | null {
  const lines = chunk.split("\n");
  let headerPath = "";
  let filePath = "";
  let status: GitDiffFile["status"] = "modified";
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  let binary = false;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git (?:"a\/([^"]+)"|a\/(\S+)) (?:"b\/([^"]+)"|b\/(\S+))/);
      if (m) {
        headerPath = unquoteGitPath(m[3] || m[4] || m[1] || m[2] || "");
      }
      continue;
    }
    if (line.startsWith("new file mode")) {
      status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      status = "deleted";
      continue;
    }
    if (line.startsWith("rename from") || line.startsWith("rename to")) {
      status = "renamed";
      continue;
    }
    if (line.startsWith("copy from") || line.startsWith("copy to")) {
      status = "renamed";
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      binary = true;
      continue;
    }
    if (line.startsWith("+++ ")) {
      if (line === "+++ /dev/null") {
        continue;
      }
      const raw = line.slice(4);
      if (raw.startsWith("b/") || raw.startsWith("a/")) {
        filePath = unquoteGitPath(raw.slice(2));
      } else {
        filePath = unquoteGitPath(raw);
      }
      continue;
    }
    if (line.startsWith("--- ")) {
      if (line === "--- /dev/null") {
        continue;
      }
      if (!filePath) {
        const raw = line.slice(4);
        if (raw.startsWith("a/") || raw.startsWith("b/")) {
          filePath = unquoteGitPath(raw.slice(2));
        } else {
          filePath = unquoteGitPath(raw);
        }
      }
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (line.startsWith("diff --git")) {
      break;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      additions++;
    } else if (line.startsWith("-")) {
      deletions++;
    }
  }

  const finalPath = filePath || headerPath;
  if (!finalPath) return null;

  const patch =
    chunk.length > MAX_PATCH_CHARS
      ? chunk.slice(0, MAX_PATCH_CHARS) + "\n…[patch truncated]"
      : chunk;

  return {
    path: finalPath,
    status,
    additions,
    deletions,
    patch,
    ...(binary ? { binary: true } : {}),
  };
}

function isRealPathInside(target: string, base: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const t = norm(target);
  const b = norm(base);
  if (t === b) return true;
  const bSep = b.endsWith(path.sep) ? b : b + path.sep;
  return t.startsWith(bSep);
}

/** Run `git diff` for unstaged or staged changes, optionally filtered by relative path. */
export async function gitDiff(
  rootDir: string,
  opts?: { staged?: boolean; path?: string },
): Promise<GitDiffResult> {
  if (!rootDir) return emptyDiff();
  const args = ["diff", "--no-renames", "--no-color"];
  if (opts?.staged) args.push("--staged");
  if (opts?.path) {
    args.push("--", opts.path);
  }
  const res = await gitExec(rootDir, args);
  let parsed = res.ok ? parseUnifiedDiff(res.stdout) : emptyDiff();

  if (opts?.path && parsed.files.length === 0) {
    if (!opts.staged) {
      const stagedRes = await gitExec(rootDir, ["diff", "--no-renames", "--no-color", "--staged", "--", opts.path]);
      if (stagedRes.ok && stagedRes.stdout.trim().length > 0) {
        parsed = parseUnifiedDiff(stagedRes.stdout);
      }
    } else {
      const unstagedRes = await gitExec(rootDir, ["diff", "--no-renames", "--no-color", "--", opts.path]);
      if (unstagedRes.ok && unstagedRes.stdout.trim().length > 0) {
        parsed = parseUnifiedDiff(unstagedRes.stdout);
      }
    }

    if (parsed.files.length === 0) {
      const fsPromises = fs.promises;
      const resolvedRoot = path.resolve(rootDir);
      const absFile = path.resolve(resolvedRoot, opts.path);
      const relCheck = path.relative(resolvedRoot, absFile);
      if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        return emptyDiff();
      }
      const [realRoot, realFile, lstatRes] = await Promise.all([
        fsPromises.realpath(resolvedRoot).catch(() => null),
        fsPromises.realpath(absFile).catch(() => null),
        fsPromises.lstat(absFile).catch(() => null),
      ]);
      if (
        !realRoot ||
        !realFile ||
        !lstatRes ||
        lstatRes.isSymbolicLink() ||
        !lstatRes.isFile() ||
        !isRealPathInside(realFile, realRoot)
      ) {
        return emptyDiff();
      }

      const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
      const untrackedRes = await gitExec(rootDir, [
        "diff",
        "--no-renames",
        "--no-color",
        "--no-index",
        "--",
        nullDevice,
        opts.path,
      ]);
      if ((untrackedRes.ok || untrackedRes.exitCode === 1) && untrackedRes.stdout.trim().length > 0) {
        parsed = parseUnifiedDiff(untrackedRes.stdout);
      } else if (lstatRes.size <= 512_000) {
        // Fallback for untracked files when `git diff --no-index` with NUL yields empty on some Git builds.
        const buf = await fsPromises.readFile(realFile).catch(() => null);
        if (buf) {
          const isBin = buf.subarray(0, 8192).includes(0);
          const cleanPath = toPosix(opts.path);
          if (isBin) {
            parsed = {
              files: [
                {
                  path: cleanPath,
                  status: "added",
                  additions: 0,
                  deletions: 0,
                  binary: true,
                  patch: `diff --git a/${cleanPath} b/${cleanPath}\nnew file mode 100644\nBinary files /dev/null and b/${cleanPath} differ\n`,
                },
              ],
              totalAdditions: 0,
              totalDeletions: 0,
            };
          } else {
            const text = buf.toString("utf8");
            const lines = text === "" ? [] : text.split(/\r?\n/);
            if (text.endsWith("\n") && lines.length > 0) lines.pop();
            const plusLines = lines.map((l) => `+${l}`).join("\n");
            const patch = [
              `diff --git a/${cleanPath} b/${cleanPath}`,
              "new file mode 100644",
              "--- /dev/null",
              `+++ b/${cleanPath}`,
              `@@ -0,0 +1,${lines.length} @@`,
              plusLines,
            ]
              .filter(Boolean)
              .join("\n");
            parsed = {
              files: [
                {
                  path: cleanPath,
                  status: "added",
                  additions: lines.length,
                  deletions: 0,
                  patch:
                    patch.length > MAX_PATCH_CHARS
                      ? patch.slice(0, MAX_PATCH_CHARS) + "\n…[patch truncated]"
                      : patch,
                },
              ],
              totalAdditions: lines.length,
              totalDeletions: 0,
            };
          }
        }
      }
    }
  }

  return parsed;
}

/**
 * Diff between two branches using triple-dot (`<base>...<compare>`) notation.
 * Validates branch ref formatting before invoking git.
 */
export async function gitDiffBranches(
  rootDir: string,
  base: string,
  compare: string,
): Promise<GitDiffResult> {
  if (!rootDir) return emptyDiff();
  // Sanitize ref names against flag injection or invalid characters.
  if (!base || !compare) return emptyDiff();
  if (base.length > 200 || compare.length > 200) return emptyDiff();
  if (base.startsWith("-") || compare.startsWith("-")) return emptyDiff();
  if (/\s/.test(base) || /\s/.test(compare)) return emptyDiff();

  const res = await gitExec(rootDir, [
    "diff",
    "--no-renames",
    "--no-color",
    `${base}...${compare}`,
  ]);
  if (!res.ok) return emptyDiff();
  return parseUnifiedDiff(res.stdout);
}

/** Retrieve recent commits on the current branch with unit-separator formatting. */
export async function gitLog(
  rootDir: string,
  limit = 20,
): Promise<GitLogEntry[]> {
  if (!rootDir) return [];
  const n = Math.max(1, Math.min(MAX_LOG_ENTRIES, Math.floor(limit) || 20));
  const res = await gitExec(rootDir, [
    "log",
    `--format=%H%x1f%an%x1f%aI%x1f%s`,
    "-n",
    String(n),
  ]);
  if (!res.ok) return [];

  const out: GitLogEntry[] = [];
  const lines = res.stdout.split("\n");
  for (const line of lines) {
    if (!line) continue;
    const parts = line.split("\x1f");
    if (parts.length < 4) continue;
    const [hash, author, date, ...rest] = parts;
    const message = rest.join("\x1f"); // preserve any \x1f in the message
    out.push({
      hash: hash.trim(),
      author: author.trim(),
      date: date.trim(),
      message,
    });
  }
  return out;
}

/** List all local and remote branches via `git branch -a` with current branch indicator. */
export async function gitBranches(rootDir: string): Promise<GitBranch[]> {
  if (!rootDir) return [];
  // Format: <full-refname>\t<*|>\t<upstream>
  const res = await gitExec(rootDir, [
    "branch",
    "-a",
    "--format=%(refname)%09%(HEAD)%09%(upstream:short)",
  ]);
  if (!res.ok) return [];

  const out: GitBranch[] = [];
  const lines = res.stdout.split("\n");
  for (const line of lines) {
    if (!line) continue;
    const [refname, head, _upstream] = line.split("\t");
    if (!refname) continue;
    const current = head === "*";
    let name = "";
    let remote = false;
    if (refname.startsWith("refs/heads/")) {
      name = refname.slice("refs/heads/".length);
      remote = false;
    } else if (refname.startsWith("refs/remotes/")) {
      name = refname.slice("refs/remotes/".length);
      remote = true;
    } else {
      // refs/tags/ or anything else — skip; we only surface branches.
      continue;
    }
    // Skip the synthetic `HEAD -> origin/HEAD` symlink that `branch -a`
    // sometimes emits for remotes.
    out.push({ name, current, remote });
    if (out.length >= MAX_BRANCHES) break;
  }

  // If in detached HEAD state (e.g. CI checking out a tag or commit), ensure
  // the active HEAD is surfaced as a current branch entry.
  if (!out.some((b) => b.current)) {
    const headRes = await gitExec(rootDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    let headName = headRes.ok ? headRes.stdout.trim() : "";
    if (!headName || headName === "HEAD") {
      const shaRes = await gitExec(rootDir, ["rev-parse", "--short", "HEAD"]);
      headName = shaRes.ok ? shaRes.stdout.trim() : "";
    }
    if (headName) {
      const match = out.find((b) => b.name === headName || b.name.endsWith("/" + headName));
      if (match) {
        match.current = true;
      } else {
        out.unshift({ name: headName, current: true, remote: false });
      }
    }
  }

  return out;
}

function emptyWorktreeList(): GitWorktree[] {
  return [];
}

/** List all worktrees linked to the repository via `git worktree list --porcelain`. */
export async function gitWorktreeList(rootDir: string): Promise<GitWorktree[]> {
  if (!rootDir) return emptyWorktreeList();
  const res = await gitExec(rootDir, ["worktree", "list", "--porcelain"]);
  if (!res.ok) return emptyWorktreeList();

  const out: GitWorktree[] = [];
  let cur: Partial<GitWorktree> | null = null;
  const lines = res.stdout.split("\n");

  for (const line of lines) {
    if (line === "") {
      // Blank line — end of current entry.
      if (cur && cur.path) {
        out.push({
          path: cur.path,
          branch: cur.branch ?? "",
          head: cur.head ?? "",
          bare: cur.bare ?? false,
        });
        if (out.length >= MAX_WORKTREES) return out;
      }
      cur = null;
      continue;
    }
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice("worktree ".length), bare: false };
    } else if (line.startsWith("HEAD ") && cur) {
      cur.head = line.slice("HEAD ".length).trim();
    } else if (line.startsWith("branch ") && cur) {
      // Long refname: refs/heads/<name> — strip the prefix.
      const ref = line.slice("branch ".length).trim();
      cur.branch =
        ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    } else if (line === "detached" && cur) {
      cur.branch = "(detached)";
    } else if (line === "bare" && cur) {
      cur.bare = true;
    }
    // Unknown lines (e.g. "locked", "prunable") are ignored — we don't
    // surface them in the UI.
  }
  // Flush the last entry (porcelain output may not end with a blank line).
  if (cur && cur.path) {
    out.push({
      path: cur.path,
      branch: cur.branch ?? "",
      head: cur.head ?? "",
      bare: cur.bare ?? false,
    });
  }
  return out;
}

/**
 * Resolve `targetPath` and verify it is strictly confined within `<rootDir>/.worktrees/<subpath>`.
 * Returns the normalized absolute path on success, or `null` if escaping.
 */
function confineWorktreePath(rootDir: string, targetPath: string): string | null {
  if (!rootDir || !targetPath) return null;
  const worktreesRoot = path.resolve(rootDir, ".worktrees");
  const resolved = path.resolve(targetPath);
  // Case-insensitive comparison on Windows.
  const normalise = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
  const rootNorm = normalise(worktreesRoot);
  const resolvedNorm = normalise(resolved);
  if (resolvedNorm !== rootNorm && !resolvedNorm.startsWith(rootNorm + path.sep)) {
    return null;
  }
  // Refuse the worktrees root itself — must be a subfolder.
  if (resolvedNorm === rootNorm) return null;
  return resolved;
}

/**
 * Pure validation check for git branch ref names against illegal metacharacters, whitespace, and option flags.
 */
function isValidBranchName(name: string): boolean {
  if (!name || typeof name !== "string") return false;
  if (name.length < 1 || name.length > 200) return false;
  if (name.startsWith("-")) return false;
  if (name.includes("..")) return false;
  // Reject whitespace, control chars, and git ref metacharacters.
  if (/[\s\x00-\x1f\:~^?*\[\\]/.test(name)) return false;
  return true;
}

/**
 * Create a new git worktree at `targetPath` checking out `branch`.
 * Enforces path confinement under `.worktrees/` and validates the branch name.
 */
export async function gitWorktreeAdd(
  rootDir: string,
  branch: string,
  targetPath: string,
  opts?: { createBranch?: boolean },
): Promise<{ ok: boolean; path: string; error?: string }> {
  if (!rootDir) return { ok: false, path: targetPath, error: "Workspace root is missing." };
  if (!isValidBranchName(branch)) return { ok: false, path: targetPath, error: "Invalid branch name." };
  const confined = confineWorktreePath(rootDir, targetPath);
  if (!confined) {
    return {
      ok: false,
      path: targetPath,
      error: "Worktree path must be inside .worktrees/<name> within the workspace.",
    };
  }

  const args = opts?.createBranch
    ? ["worktree", "add", "-b", branch, confined]
    : ["worktree", "add", confined, "--", branch];
  const res = await gitExec(rootDir, args);
  if (!res.ok) {
    return {
      ok: false,
      path: confined,
      error: res.stderr || res.stdout || "Failed to create worktree.",
    };
  }
  return { ok: true, path: confined };
}

/** Remove a git worktree at `targetPath`, confined under `.worktrees/`. */
export async function gitWorktreeRemove(
  rootDir: string,
  targetPath: string,
  force = false,
): Promise<{ ok: boolean }> {
  if (!rootDir) return { ok: false };
  const confined = confineWorktreePath(rootDir, targetPath);
  if (!confined) return { ok: false };

  const args = ["worktree", "remove"];
  if (force) args.push("--force");
  args.push(confined);

  const res = await gitExec(rootDir, args);
  return { ok: res.ok };
}

export type GitCheckoutFailureReason =
  | "unknown_branch"
  | "invalid_ref"
  | "conflict"
  | "timeout"
  | "error";

export interface GitCheckoutResult {
  ok: boolean;
  /** Classified failure reason when `ok` is false. */
  reason?: GitCheckoutFailureReason;
  stderr?: string;
}

/**
 * Check out `branch` in the repo at `rootDir`, validating the ref name before
 * invoking git. Never throws — failures are classified so the API layer can
 * map them to precise status codes (404 unknown branch, 409 dirty tree).
 */
export async function gitCheckout(
  rootDir: string,
  branch: string,
): Promise<GitCheckoutResult> {
  if (!rootDir) return { ok: false, reason: "error" };
  // Same validation gate as worktree creation — rejects flag injection,
  // whitespace, control chars, and ref metacharacters.
  if (!isValidBranchName(branch)) {
    return { ok: false, reason: "invalid_ref", stderr: "Invalid branch name." };
  }

  const res = await gitExec(rootDir, ["checkout", "--", branch]);
  if (res.ok) return { ok: true };
  if (res.timedOut) {
    return { ok: false, reason: "timeout", stderr: res.stderr };
  }

  const errText = `${res.stderr}\n${res.stdout}`;
  if (/did not match any file\(s\) known to git/i.test(errText)) {
    return { ok: false, reason: "unknown_branch", stderr: res.stderr };
  }
  if (
    /would be overwritten by checkout|please commit your changes or stash them|untracked working tree file[s]? would be overwritten/i.test(
      errText,
    )
  ) {
    return { ok: false, reason: "conflict", stderr: res.stderr };
  }
  return { ok: false, reason: "error", stderr: res.stderr };
}

export interface GitOpResult {
  ok: boolean;
  stdout?: string;
  stderr?: string;
  error?: string;
  hash?: string;
}

/** Validate repo-relative paths passed to git mutations (rejects flags, traversals, NUL). */
function sanitizeGitPaths(paths: string[]): string[] | null {
  const out: string[] = [];
  for (const p of paths) {
    if (typeof p !== "string") return null;
    const trimmed = p.trim();
    if (!trimmed || trimmed.includes("\u0000") || trimmed.length > 500) return null;
    const posix = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!posix || posix === "." || posix.startsWith("/") || posix.split("/").includes("..")) {
      return null;
    }
    out.push(posix);
  }
  return out;
}

/** Stage specified paths (or all changes when `paths` is omitted/empty). */
export async function gitStage(
  rootDir: string,
  paths?: string[],
): Promise<GitOpResult> {
  if (!rootDir) return { ok: false, error: "Workspace root is missing." };
  if (!paths || paths.length === 0) {
    const res = await gitExec(rootDir, ["add", "-A"]);
    return res.ok ? { ok: true } : { ok: false, stderr: res.stderr, error: res.stderr || "Failed to stage changes." };
  }
  const clean = sanitizeGitPaths(paths);
  if (!clean || clean.length === 0) return { ok: false, error: "Invalid file paths." };
  const res = await gitExec(rootDir, ["add", "-A", "--", ...clean]);
  return res.ok ? { ok: true } : { ok: false, stderr: res.stderr, error: res.stderr || "Failed to stage files." };
}

/** Unstage specified paths (or all staged changes when `paths` is omitted/empty). */
export async function gitUnstage(
  rootDir: string,
  paths?: string[],
): Promise<GitOpResult> {
  if (!rootDir) return { ok: false, error: "Workspace root is missing." };
  const hasHead = (await gitExec(rootDir, ["rev-parse", "--verify", "HEAD"])).ok;
  if (!paths || paths.length === 0) {
    const args = hasHead ? ["reset", "-q", "HEAD"] : ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "."];
    const res = await gitExec(rootDir, args);
    return res.ok ? { ok: true } : { ok: false, stderr: res.stderr, error: res.stderr || "Failed to unstage changes." };
  }
  const clean = sanitizeGitPaths(paths);
  if (!clean || clean.length === 0) return { ok: false, error: "Invalid file paths." };
  const args = hasHead
    ? ["reset", "-q", "HEAD", "--", ...clean]
    : ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...clean];
  const res = await gitExec(rootDir, args);
  return res.ok ? { ok: true } : { ok: false, stderr: res.stderr, error: res.stderr || "Failed to unstage files." };
}

/**
 * Discard unstaged changes in tracked files, or delete explicitly listed untracked files
 * confined strictly inside `rootDir`.
 */
export async function gitDiscard(
  rootDir: string,
  paths: string[],
): Promise<GitOpResult> {
  if (!rootDir) return { ok: false, error: "Workspace root is missing." };
  const clean = sanitizeGitPaths(paths);
  if (!clean || clean.length === 0) return { ok: false, error: "Paths are required to discard." };

  const status = await gitStatus(rootDir);
  const untrackedRoots = status.untracked.map((u) => u.path.replace(/\/+$/, ""));
  const trackedToRestore: string[] = [];
  const untrackedToRemove: string[] = [];

  for (const rel of clean) {
    const normRel = rel.replace(/\/+$/, "");
    if (!normRel) continue;
    const isUntracked = untrackedRoots.some(
      (u) => normRel === u || normRel.startsWith(`${u}/`),
    );
    if (isUntracked) untrackedToRemove.push(normRel);
    else trackedToRestore.push(rel);
  }

  if (trackedToRestore.length > 0) {
    const res = await gitExec(rootDir, ["checkout", "--", ...trackedToRestore]);
    if (!res.ok) {
      return { ok: false, stderr: res.stderr, error: res.stderr || "Failed to discard tracked changes." };
    }
  }

  if (untrackedToRemove.length > 0) {
    const fsPromises = fs.promises;
    const base = path.resolve(rootDir);
    const realBase = await fsPromises.realpath(base).catch(() => null);
    if (!realBase) {
      return { ok: false, error: "Workspace root could not be resolved." };
    }
    for (const rel of untrackedToRemove) {
      const abs = path.resolve(base, rel);
      const check = path.relative(base, abs);
      if (check.startsWith("..") || path.isAbsolute(check)) {
        return { ok: false, error: `Refused to remove escaping path: ${rel}` };
      }
      const realParent = await fsPromises.realpath(path.dirname(abs)).catch(() => null);
      if (!realParent || !isRealPathInside(realParent, realBase)) {
        return { ok: false, error: `Refused to remove symlink-escaping path: ${rel}` };
      }
      await fsPromises.rm(abs, { recursive: true, force: true });
    }
  }

  return { ok: true };
}

/** Create a commit with the staged changes. */
export async function gitCommit(
  rootDir: string,
  message: string,
  opts?: { amend?: boolean },
): Promise<GitOpResult> {
  if (!rootDir) return { ok: false, error: "Workspace root is missing." };
  const msg = (message || "").trim();
  if (!msg || msg.includes("\u0000")) {
    return { ok: false, error: "Commit message is required." };
  }
  const args = ["commit", "-m", msg];
  if (opts?.amend) args.push("--amend");
  const res = await gitExec(rootDir, args);
  if (!res.ok) {
    return {
      ok: false,
      stdout: res.stdout,
      stderr: res.stderr,
      error: res.stderr || res.stdout || "Commit failed.",
    };
  }
  const shaRes = await gitExec(rootDir, ["rev-parse", "--short", "HEAD"]);
  return {
    ok: true,
    stdout: res.stdout,
    hash: shaRes.ok ? shaRes.stdout.trim() : undefined,
  };
}

/** Create a new local branch (optionally checking it out immediately). */
export async function gitCreateBranch(
  rootDir: string,
  branch: string,
  opts?: { checkout?: boolean; from?: string },
): Promise<GitOpResult & { branch?: string }> {
  if (!rootDir) return { ok: false, error: "Workspace root is missing." };
  if (!isValidBranchName(branch)) {
    return { ok: false, error: "Invalid branch name." };
  }
  if (opts?.from && !isValidBranchName(opts.from)) {
    return { ok: false, error: "Invalid start ref." };
  }
  const args = opts?.checkout ? ["checkout", "-b", branch] : ["branch", branch];
  if (opts?.from) args.push(opts.from);
  const res = await gitExec(rootDir, args);
  if (!res.ok) {
    return { ok: false, stderr: res.stderr, error: res.stderr || "Failed to create branch." };
  }
  return { ok: true, branch };
}

function isValidRemoteName(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,64}$/.test(name) && !name.startsWith("-");
}

/** Pull from remote cleanly (non-interactive). */
export async function gitPull(
  rootDir: string,
  opts?: { remote?: string; branch?: string; rebase?: boolean },
): Promise<GitOpResult> {
  if (!rootDir) return { ok: false, error: "Workspace root is missing." };
  const args = ["pull"];
  if (opts?.rebase) args.push("--rebase");
  if (opts?.remote) {
    if (!isValidRemoteName(opts.remote)) return { ok: false, error: "Invalid remote name." };
    args.push(opts.remote);
    if (opts.branch) {
      if (!isValidBranchName(opts.branch)) return { ok: false, error: "Invalid branch name." };
      args.push(opts.branch);
    }
  }
  const res = await gitExec(rootDir, args);
  return res.ok
    ? { ok: true, stdout: res.stdout, stderr: res.stderr }
    : { ok: false, stdout: res.stdout, stderr: res.stderr, error: res.stderr || res.stdout || "Pull failed." };
}

/** Push to remote cleanly (non-interactive). */
export async function gitPush(
  rootDir: string,
  opts?: { remote?: string; branch?: string; setUpstream?: boolean },
): Promise<GitOpResult> {
  if (!rootDir) return { ok: false, error: "Workspace root is missing." };
  const args = ["push"];
  if (opts?.setUpstream) args.push("-u");
  if (opts?.remote) {
    if (!isValidRemoteName(opts.remote)) return { ok: false, error: "Invalid remote name." };
    args.push(opts.remote);
    if (opts.branch) {
      if (!isValidBranchName(opts.branch)) return { ok: false, error: "Invalid branch name." };
      args.push(opts.branch);
    }
  }
  const res = await gitExec(rootDir, args);
  return res.ok
    ? { ok: true, stdout: res.stdout, stderr: res.stderr }
    : { ok: false, stdout: res.stdout, stderr: res.stderr, error: res.stderr || res.stdout || "Push failed." };
}
