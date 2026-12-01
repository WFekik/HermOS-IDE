import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import fs from "fs/promises";
import os from "os";
import path from "path";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  getActiveWorkspace: vi.fn(),
  gitIsRepo: vi.fn(),
  gitStatus: vi.fn(),
  gitDiff: vi.fn(),
  gitDiffBranches: vi.fn(),
  gitStage: vi.fn(),
  gitUnstage: vi.fn(),
  gitDiscard: vi.fn(),
  gitCommit: vi.fn(),
  gitCheckout: vi.fn(),
  gitBranches: vi.fn(),
  gitCreateBranch: vi.fn(),
  gitLog: vi.fn(),
  gitPull: vi.fn(),
  gitPush: vi.fn(),
  gitWorktreeList: vi.fn(),
  gitWorktreeAdd: vi.fn(),
  gitWorktreeRemove: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: (...args: unknown[]) => mocks.withRateLimit(...args),
  getClientIp: () => "127.0.0.1",
}));

vi.mock("@/lib/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace")>();
  return {
    ...actual,
    getActiveWorkspace: (...args: unknown[]) => mocks.getActiveWorkspace(...args),
    ensureDefaultWorkspace: (...args: unknown[]) => mocks.getActiveWorkspace(...args),
  };
});

vi.mock("@/app/api/_lib/helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/app/api/_lib/helpers")>();
  return {
    ...actual,
    audit: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("@/lib/git", () => ({
  gitIsRepo: (...args: unknown[]) => mocks.gitIsRepo(...args),
  gitStatus: (...args: unknown[]) => mocks.gitStatus(...args),
  gitDiff: (...args: unknown[]) => mocks.gitDiff(...args),
  gitDiffBranches: (...args: unknown[]) => mocks.gitDiffBranches(...args),
  gitStage: (...args: unknown[]) => mocks.gitStage(...args),
  gitUnstage: (...args: unknown[]) => mocks.gitUnstage(...args),
  gitDiscard: (...args: unknown[]) => mocks.gitDiscard(...args),
  gitCommit: (...args: unknown[]) => mocks.gitCommit(...args),
  gitCheckout: (...args: unknown[]) => mocks.gitCheckout(...args),
  gitBranches: (...args: unknown[]) => mocks.gitBranches(...args),
  gitCreateBranch: (...args: unknown[]) => mocks.gitCreateBranch(...args),
  gitLog: (...args: unknown[]) => mocks.gitLog(...args),
  gitPull: (...args: unknown[]) => mocks.gitPull(...args),
  gitPush: (...args: unknown[]) => mocks.gitPush(...args),
  gitWorktreeList: (...args: unknown[]) => mocks.gitWorktreeList(...args),
  gitWorktreeAdd: (...args: unknown[]) => mocks.gitWorktreeAdd(...args),
  gitWorktreeRemove: (...args: unknown[]) => mocks.gitWorktreeRemove(...args),
}));

import { GET as statusGet } from "./status/route";
import { GET as diffGet } from "./diff/route";
import { POST as stagePost } from "./stage/route";
import { POST as unstagePost } from "./unstage/route";
import { POST as discardPost } from "./discard/route";
import { POST as commitPost } from "./commit/route";
import { POST as checkoutPost } from "./checkout/route";
import { GET as branchesGet, POST as branchesPost } from "./branches/route";
import { GET as logGet } from "./log/route";
import { POST as pullPost } from "./pull/route";
import { POST as pushPost } from "./push/route";
import { GET as worktreeGet, POST as worktreePost, DELETE as worktreeDelete } from "./worktree/route";

describe("/api/git/* routes", () => {
  let wsRoot = "";

  beforeEach(async () => {
    vi.clearAllMocks();
    wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-git-routes-"));
    mocks.requireUser.mockResolvedValue({ id: "git-u1", email: "git@hermos.local" });
    mocks.withRateLimit.mockResolvedValue(null);
    mocks.getActiveWorkspace.mockResolvedValue({ id: "ws-1", name: "ws", rootDir: wsRoot });
    mocks.gitIsRepo.mockResolvedValue(true);
  });

  afterEach(async () => {
    if (wsRoot) {
      await fs.rm(wsRoot, { recursive: true, force: true }).catch(() => {});
      wsRoot = "";
    }
  });

  it("GET /api/git/status returns non-repo fallback and ?full=1 bundle", async () => {
    mocks.gitIsRepo.mockResolvedValueOnce(false);
    const nonRepo = await statusGet(new NextRequest("http://127.0.0.1:3000/api/git/status?full=1"));
    expect(nonRepo.status).toBe(200);
    expect(await nonRepo.json()).toMatchObject({ isRepo: false, branches: [], commits: [], worktrees: [] });

    mocks.gitStatus.mockResolvedValueOnce({ branch: "main", ahead: 0, behind: 0, staged: [], modified: [], untracked: [], clean: true });
    mocks.gitBranches.mockResolvedValueOnce([{ name: "main", current: true, remote: false }]);
    mocks.gitLog.mockResolvedValueOnce([{ hash: "abc1234", author: "A", date: "2026-01-01T00:00:00Z", message: "init" }]);
    mocks.gitWorktreeList.mockResolvedValueOnce([]);
    const full = await statusGet(new NextRequest("http://127.0.0.1:3000/api/git/status?full=1"));
    expect(full.status).toBe(200);
    const json = await full.json();
    expect(json.isRepo).toBe(true);
    expect(json.branches).toHaveLength(1);
    expect(json.commits).toHaveLength(1);
  });

  it("GET /api/git/diff rejects traversal paths and handles branch/file diffs", async () => {
    const bad = await diffGet(new NextRequest("http://127.0.0.1:3000/api/git/diff?path=../../etc/passwd"));
    expect(bad.status).toBe(400);

    mocks.gitDiffBranches.mockResolvedValueOnce({ files: [], totalAdditions: 0, totalDeletions: 0 });
    const branchRes = await diffGet(new NextRequest("http://127.0.0.1:3000/api/git/diff?base=main&compare=feat"));
    expect(branchRes.status).toBe(200);
    expect(mocks.gitDiffBranches).toHaveBeenCalledWith(wsRoot, "main", "feat");

    mocks.gitDiff.mockResolvedValueOnce({ files: [], totalAdditions: 0, totalDeletions: 0 });
    const fileRes = await diffGet(new NextRequest("http://127.0.0.1:3000/api/git/diff?staged=1&path=src/app.ts"));
    expect(fileRes.status).toBe(200);
    expect(mocks.gitDiff).toHaveBeenCalledWith(wsRoot, { staged: true, path: "src/app.ts" });
  });

  it("POST /api/git/stage, unstage, and discard enforce path confinement", async () => {
    const badStage = await stagePost(
      new NextRequest("http://127.0.0.1:3000/api/git/stage", {
        method: "POST",
        body: JSON.stringify({ paths: ["../outside.txt"] }),
      }),
    );
    expect(badStage.status).toBe(400);

    mocks.gitStage.mockResolvedValueOnce({ ok: true });
    const okStage = await stagePost(
      new NextRequest("http://127.0.0.1:3000/api/git/stage", {
        method: "POST",
        body: JSON.stringify({ paths: ["src/a.ts"] }),
      }),
    );
    expect(okStage.status).toBe(200);
    expect(mocks.gitStage).toHaveBeenCalledWith(wsRoot, ["src/a.ts"]);

    mocks.gitUnstage.mockResolvedValueOnce({ ok: true });
    const okUnstage = await unstagePost(
      new NextRequest("http://127.0.0.1:3000/api/git/unstage", {
        method: "POST",
        body: JSON.stringify({ paths: ["src/a.ts"] }),
      }),
    );
    expect(okUnstage.status).toBe(200);
    expect(mocks.gitUnstage).toHaveBeenCalledWith(wsRoot, ["src/a.ts"]);

    mocks.gitDiscard.mockResolvedValueOnce({ ok: true });
    const okDiscard = await discardPost(
      new NextRequest("http://127.0.0.1:3000/api/git/discard", {
        method: "POST",
        body: JSON.stringify({ paths: ["untracked-dir"] }),
      }),
    );
    expect(okDiscard.status).toBe(200);
    expect(mocks.gitDiscard).toHaveBeenCalledWith(wsRoot, ["untracked-dir"]);
  });

  it("POST /api/git/commit and checkout map validation and conflict statuses", async () => {
    const emptyCommit = await commitPost(
      new NextRequest("http://127.0.0.1:3000/api/git/commit", {
        method: "POST",
        body: JSON.stringify({ message: "   " }),
      }),
    );
    expect(emptyCommit.status).toBe(400);

    mocks.gitCommit.mockResolvedValueOnce({ ok: true, hash: "123abcd", stdout: "committed" });
    const okCommit = await commitPost(
      new NextRequest("http://127.0.0.1:3000/api/git/commit", {
        method: "POST",
        body: JSON.stringify({ message: "feat: fix", amend: true }),
      }),
    );
    expect(okCommit.status).toBe(200);
    expect(await okCommit.json()).toMatchObject({ ok: true, hash: "123abcd" });

    mocks.gitCheckout.mockResolvedValueOnce({ ok: false, reason: "unknown_branch" });
    expect(
      (
        await checkoutPost(
          new NextRequest("http://127.0.0.1:3000/api/git/checkout", {
            method: "POST",
            body: JSON.stringify({ branch: "missing" }),
          }),
        )
      ).status,
    ).toBe(404);

    mocks.gitCheckout.mockResolvedValueOnce({ ok: false, reason: "conflict" });
    expect(
      (
        await checkoutPost(
          new NextRequest("http://127.0.0.1:3000/api/git/checkout", {
            method: "POST",
            body: JSON.stringify({ branch: "main" }),
          }),
        )
      ).status,
    ).toBe(409);

    mocks.gitCheckout.mockResolvedValueOnce({ ok: true });
    expect(
      (
        await checkoutPost(
          new NextRequest("http://127.0.0.1:3000/api/git/checkout", {
            method: "POST",
            body: JSON.stringify({ branch: "main" }),
          }),
        )
      ).status,
    ).toBe(200);
  });

  it("GET/POST /api/git/branches, GET /api/git/log, POST pull/push, and /api/git/worktree", async () => {
    mocks.gitBranches.mockResolvedValueOnce([{ name: "main", current: true, remote: false }]);
    expect((await branchesGet(new NextRequest("http://127.0.0.1:3000/api/git/branches"))).status).toBe(200);

    mocks.gitCreateBranch.mockResolvedValueOnce({ ok: true, branch: "feat/x" });
    const brCreate = await branchesPost(
      new NextRequest("http://127.0.0.1:3000/api/git/branches", {
        method: "POST",
        body: JSON.stringify({ branch: "feat/x", checkout: true }),
      }),
    );
    expect(brCreate.status).toBe(200);

    mocks.gitLog.mockResolvedValueOnce([]);
    await logGet(new NextRequest("http://127.0.0.1:3000/api/git/log?limit=200"));
    expect(mocks.gitLog).toHaveBeenCalledWith(wsRoot, 50);

    mocks.gitPull.mockResolvedValueOnce({ ok: true, stdout: "Already up to date." });
    expect(
      (
        await pullPost(
          new NextRequest("http://127.0.0.1:3000/api/git/pull", {
            method: "POST",
            body: JSON.stringify({ remote: "origin", branch: "main", rebase: true }),
          }),
        )
      ).status,
    ).toBe(200);

    mocks.gitPush.mockResolvedValueOnce({ ok: true, stdout: "ok" });
    expect(
      (
        await pushPost(
          new NextRequest("http://127.0.0.1:3000/api/git/push", {
            method: "POST",
            body: JSON.stringify({ remote: "origin", branch: "main", setUpstream: true }),
          }),
        )
      ).status,
    ).toBe(200);

    mocks.gitWorktreeList.mockResolvedValueOnce([]);
    expect((await worktreeGet(new NextRequest("http://127.0.0.1:3000/api/git/worktree"))).status).toBe(200);

    mocks.gitWorktreeAdd.mockResolvedValueOnce({ ok: true, path: path.join(wsRoot, ".worktrees", "feat") });
    expect(
      (
        await worktreePost(
          new NextRequest("http://127.0.0.1:3000/api/git/worktree", {
            method: "POST",
            body: JSON.stringify({ branch: "feat", path: "feat", createBranch: true }),
          }),
        )
      ).status,
    ).toBe(200);

    mocks.gitWorktreeRemove.mockResolvedValueOnce({ ok: true });
    expect(
      (
        await worktreeDelete(
          new NextRequest("http://127.0.0.1:3000/api/git/worktree?path=feat&force=1", {
            method: "DELETE",
          }),
        )
      ).status,
    ).toBe(200);
  });
});
