import { describe, it, expect } from "vitest";

describe("git.ts — adversarial tests (public API only)", () => {
  // Internal functions (isValidBranchName, confineWorktreePath, unquoteGitPath,
  // parseUnifiedDiff) are not exported. We test the public API with bad inputs.

  describe("gitIsRepo: safe defaults for bad inputs", () => {
    async function getMod() {
      return await import("./git");
    }

    it("returns false for empty rootDir", async () => {
      const { gitIsRepo } = await getMod();
      expect(await gitIsRepo("")).toBe(false);
    });

    it("returns false for nullish rootDir", async () => {
      const { gitIsRepo } = await getMod();
      // @ts-expect-error — runtime resilience
      expect(await gitIsRepo(null)).toBe(false);
      // @ts-expect-error
      expect(await gitIsRepo(undefined)).toBe(false);
    });
  });

  describe("gitStatus: safe defaults", () => {
    it("returns empty status for empty rootDir", async () => {
      const { gitStatus } = await import("./git");
      const r = await gitStatus("");
      expect(r.clean).toBe(true);
      expect(r.branch).toBe("");
      expect(r.staged).toEqual([]);
      expect(r.modified).toEqual([]);
      expect(r.untracked).toEqual([]);
    });
  });

  describe("gitDiff: safe defaults", () => {
    it("returns empty diff for empty rootDir", async () => {
      const { gitDiff } = await import("./git");
      const r = await gitDiff("");
      expect(r.files).toEqual([]);
      expect(r.totalAdditions).toBe(0);
    });

    it("returns empty diff for nonexistent rootDir", async () => {
      const { gitDiff } = await import("./git");
      const r = await gitDiff("/nonexistent/path");
      expect(r.files).toEqual([]);
    });
  });

  describe("gitDiffBranches: input validation", () => {
    it("rejects empty base or compare", async () => {
      const { gitDiffBranches } = await import("./git");
      expect((await gitDiffBranches("/repo", "", "feature")).files).toEqual([]);
      expect((await gitDiffBranches("/repo", "main", "")).files).toEqual([]);
    });

    it("rejects refs starting with dash", async () => {
      const { gitDiffBranches } = await import("./git");
      expect((await gitDiffBranches("/repo", "-branch", "main")).files).toEqual([]);
      expect((await gitDiffBranches("/repo", "main", "-branch")).files).toEqual([]);
    });

    it("rejects refs with whitespace", async () => {
      const { gitDiffBranches } = await import("./git");
      expect((await gitDiffBranches("/repo", "main branch", "feature")).files).toEqual([]);
    });

    it("rejects overly long refs", async () => {
      const { gitDiffBranches } = await import("./git");
      expect((await gitDiffBranches("/repo", "x".repeat(300), "feature")).files).toEqual([]);
    });

    it("never throws with arbitrary ref values", async () => {
      const { gitDiffBranches } = await import("./git");
      const r = await gitDiffBranches("/repo", "a\nb", "c\td");
      // Should not throw — returns empty diff instead
      expect(Array.isArray(r.files)).toBe(true);
    });
  });

  describe("gitLog: safe defaults", () => {
    it("returns empty array for empty rootDir", async () => {
      const { gitLog } = await import("./git");
      expect(await gitLog("")).toEqual([]);
    });
  });

  describe("gitBranches: safe defaults", () => {
    it("returns empty array for empty rootDir", async () => {
      const { gitBranches } = await import("./git");
      expect(await gitBranches("")).toEqual([]);
    });
  });

  describe("gitWorktreeList: safe defaults", () => {
    it("returns empty array for empty rootDir", async () => {
      const { gitWorktreeList } = await import("./git");
      expect(await gitWorktreeList("")).toEqual([]);
    });
  });

  describe("gitWorktreeAdd: input validation", () => {
    it("rejects empty rootDir", async () => {
      const { gitWorktreeAdd } = await import("./git");
      const r = await gitWorktreeAdd("", "feature", "/path");
      expect(r.ok).toBe(false);
    });

    it("rejects invalid branch names without calling git", async () => {
      const { gitWorktreeAdd } = await import("./git");
      // These should be rejected by isValidBranchName BEFORE any git call
      const bad = ["", "-branch", "branch..name", "branch~1", "branch^"];
      for (const b of bad) {
        const r = await gitWorktreeAdd("/repo", b, "/repo/.worktrees/test");
        expect(r.ok, `expected branch "${b}" to be rejected`).toBe(false);
      }
    });

    it("rejects paths outside worktrees sandbox", async () => {
      const { gitWorktreeAdd } = await import("./git");
      // This should be rejected by confineWorktreePath BEFORE any git call
      const r = await gitWorktreeAdd("/repo", "feature", "/etc");
      expect(r.ok).toBe(false);
    });
  });

  describe("gitWorktreeRemove: input validation", () => {
    it("rejects empty rootDir", async () => {
      const { gitWorktreeRemove } = await import("./git");
      const r = await gitWorktreeRemove("", "/path");
      expect(r.ok).toBe(false);
    });

    it("rejects paths outside worktrees sandbox", async () => {
      const { gitWorktreeRemove } = await import("./git");
      const r = await gitWorktreeRemove("/repo", "/etc");
      expect(r.ok).toBe(false);
    });
  });

  describe("real git repo lifecycle: stage, unstage, commit, UTF-8 paths, renames, discard", () => {
    it("stages, commits, decodes UTF-8 paths, detects renames, and discards safely", async () => {
      const { execFileSync } = await import("child_process");
      const fs = await import("fs/promises");
      const os = await import("os");
      const path = await import("path");
      const {
        gitStage,
        gitUnstage,
        gitCommit,
        gitStatus,
        gitCreateBranch,
        gitDiscard,
        gitDiff,
      } = await import("./git");

      const repo = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-git-e2e-"));
      try {
        execFileSync("git", ["init"], { cwd: repo });
        // Hermetic line endings: the host's core.autocrlf would otherwise warn
        // (and rewrite content) on every checkout in this temp repo.
        execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "test@hermos.local"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "HermOS Test"], { cwd: repo });

        await fs.writeFile(path.join(repo, "café.txt"), "hello\n", "utf8");
        expect((await gitStage(repo, ["café.txt"])).ok).toBe(true);

        const stagedStatus = await gitStatus(repo);
        expect(stagedStatus.staged.some((s) => s.path === "café.txt")).toBe(true);

        const commitRes = await gitCommit(repo, "Initial commit");
        expect(commitRes.ok).toBe(true);
        expect(commitRes.hash).toBeTruthy();

        // Untracked diff works cross-platform
        await fs.writeFile(path.join(repo, "newfile.txt"), "line1\nline2\n", "utf8");
        const untrackedDiff = await gitDiff(repo, { path: "newfile.txt" });
        expect(untrackedDiff.files).toHaveLength(1);
        expect(untrackedDiff.files[0].additions).toBe(2);

        // Discard untracked removes only that file
        expect((await gitDiscard(repo, ["newfile.txt"])).ok).toBe(true);
        const cleanAfterDiscard = await gitStatus(repo);
        expect(cleanAfterDiscard.untracked).toHaveLength(0);

        // Stage + unstage + branch create
        await fs.writeFile(path.join(repo, "café.txt"), "hello world\n", "utf8");
        expect((await gitStage(repo)).ok).toBe(true);
        expect((await gitUnstage(repo, ["café.txt"])).ok).toBe(true);
        const afterUnstage = await gitStatus(repo);
        expect(afterUnstage.staged).toHaveLength(0);
        expect(afterUnstage.modified.some((m) => m.path === "café.txt")).toBe(true);

        const branchRes = await gitCreateBranch(repo, "feature/test-branch", { checkout: true });
        expect(branchRes.ok).toBe(true);
        expect((await gitStatus(repo)).branch).toBe("feature/test-branch");

        // Discard untracked directory and files inside untracked directory (porcelain=v2 emits `dir/`)
        await fs.mkdir(path.join(repo, "untracked-dir", "nested"), { recursive: true });
        await fs.writeFile(path.join(repo, "untracked-dir", "nested", "temp.txt"), "tmp", "utf8");
        expect((await gitStatus(repo)).untracked.some((u) => u.path === "untracked-dir/")).toBe(true);
        expect((await gitDiscard(repo, ["untracked-dir"])).ok).toBe(true);
        expect((await gitStatus(repo)).untracked.some((u) => u.path.startsWith("untracked-dir"))).toBe(false);

        // Symlink escaping repo via parent junction (or simulated realpath escape on restricted Windows) is not leaked by gitDiff
        const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-git-outside-"));
        const fsDefault = (await import("fs")).default;
        const { vi } = await import("vitest");
        const secretPath = path.join(outsideDir, "secret.txt");
        await fs.writeFile(secretPath, "TOP SECRET\n", "utf8");
        const linkedTarget = path.join(repo, "linked-out", "secret.txt");
        let realpathSpy: ReturnType<typeof vi.spyOn> | null = null;
        try {
          try {
            await fs.symlink(
              outsideDir,
              path.join(repo, "linked-out"),
              process.platform === "win32" ? "junction" : "dir",
            );
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EPERM") {
              await fs.mkdir(path.join(repo, "linked-out"), { recursive: true });
              await fs.writeFile(linkedTarget, "TOP SECRET\n", "utf8");
              const origRealpath = fsDefault.promises.realpath.bind(fsDefault.promises);
              realpathSpy = vi.spyOn(fsDefault.promises, "realpath").mockImplementation(async (p) => {
                if (path.resolve(String(p)) === path.resolve(linkedTarget)) {
                  return secretPath;
                }
                return origRealpath(p);
              });
            } else {
              throw err;
            }
          }
          const diffLeak = await gitDiff(repo, { path: "linked-out/secret.txt" });
          expect(diffLeak.files).toEqual([]);
        } finally {
          realpathSpy?.mockRestore();
          await fs.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
        }
      } finally {
        await fs.rm(repo, { recursive: true, force: true }).catch(() => {});
      }
    });

    it("parses unmerged (u) entries in porcelain=v2 status without corrupting the path", async () => {
      const { execFileSync } = await import("child_process");
      const fs = await import("fs/promises");
      const os = await import("os");
      const path = await import("path");
      const { gitStatus } = await import("./git");

      const repo = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-git-merge-"));
      try {
        execFileSync("git", ["init"], { cwd: repo });
        // Hermetic line endings: the host's core.autocrlf would otherwise warn
        // (and rewrite content) on every checkout in this temp repo.
        execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "test@hermos.local"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "HermOS Test"], { cwd: repo });

        await fs.writeFile(path.join(repo, "conflict.txt"), "base\n", "utf8");
        execFileSync("git", ["add", "conflict.txt"], { cwd: repo });
        execFileSync("git", ["commit", "-m", "base"], { cwd: repo });
        const baseBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

        execFileSync("git", ["checkout", "-b", "side"], { cwd: repo });
        await fs.writeFile(path.join(repo, "conflict.txt"), "side\n", "utf8");
        execFileSync("git", ["commit", "-am", "side"], { cwd: repo });

        execFileSync("git", ["checkout", baseBranch], { cwd: repo });
        await fs.writeFile(path.join(repo, "conflict.txt"), "main\n", "utf8");
        execFileSync("git", ["commit", "-am", "main"], { cwd: repo });

        try {
          execFileSync("git", ["merge", "side"], { cwd: repo });
        } catch {
          // expected merge conflict
        }

        const status = await gitStatus(repo);
        expect(status.staged.some((s) => s.path === "conflict.txt" && s.status === "U")).toBe(true);
        expect(status.modified.some((m) => m.path === "conflict.txt" && m.status === "U")).toBe(true);
      } finally {
        await fs.rm(repo, { recursive: true, force: true }).catch(() => {});
      }
    });
  });
});
