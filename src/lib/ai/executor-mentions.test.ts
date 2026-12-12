import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "fs/promises";
import path from "path";
import os from "os";

const mockGetActiveWorkspace = vi.hoisted(() => vi.fn());
const mockSafePath = vi.hoisted(() => vi.fn());
const mockGetRunningCommand = vi.hoisted(() => vi.fn());

vi.mock("@/lib/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace")>();
  return {
    ...actual,
    getActiveWorkspace: mockGetActiveWorkspace,
    safePath: mockSafePath,
    getRunningCommand: mockGetRunningCommand,
  };
});

const mockGitStatus = vi.hoisted(() => vi.fn());
vi.mock("@/lib/git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git")>();
  return { ...actual, gitStatus: mockGitStatus };
});

import { buildMentionContext } from "@/lib/ai/executor";

let wsDir: string;

beforeAll(async () => {
  wsDir = await mkdtemp(path.join(os.tmpdir(), "hermos-mention-"));
  await writeFile(path.join(wsDir, "AGENTS.md"), "Always run the tests.", "utf-8");
  await mkdir(path.join(wsDir, "src"), { recursive: true });
  await writeFile(path.join(wsDir, "src", "a.ts"), "export const a = 1;", "utf-8");
});

afterAll(async () => {
  await rm(wsDir, { recursive: true, force: true });
});

function mention(type: "git" | "terminal" | "rule" | "folder", id = "") {
  return { type, id, raw: `@${type}:${id}`, startIndex: 0, endIndex: 0 } as const;
}

describe("buildMentionContext", () => {
  it("expands git and terminal mentions instead of silently dropping them", async () => {
    mockGetActiveWorkspace.mockResolvedValue({
      id: "ws-1",
      name: "proj",
      rootDir: wsDir,
      isActive: true,
    } as never);
    mockGitStatus.mockResolvedValue({
      branch: "main",
      ahead: 1,
      behind: 0,
      staged: [{ path: "src/a.ts", status: "M" }],
      modified: [],
      untracked: [],
      clean: false,
    });
    mockGetRunningCommand.mockReturnValue({
      command: "npm run dev",
      elapsed: 1200,
      stdout: "Local: http://localhost:8000/",
      stderr: "",
    });

    const res = await buildMentionContext(
      "u1",
      [mention("git"), mention("terminal")],
      "conv-1",
    );

    expect(res.contextBlock).toContain("[Git context] branch: main ahead 1");
    expect(res.contextBlock).toContain("Staged: src/a.ts");
    expect(res.contextBlock).toContain("[Running command: npm run dev (1s)]");
    expect(res.contextBlock).toContain("http://localhost:8000/");
  });

  it("expands rule and folder mentions from the workspace", async () => {
    mockGetActiveWorkspace.mockResolvedValue({
      id: "ws-1",
      name: "proj",
      rootDir: wsDir,
      isActive: true,
    } as never);
    mockSafePath.mockReturnValue(path.join(wsDir, "src"));

    const res = await buildMentionContext("u1", [mention("rule"), mention("folder", "src")]);

    expect(res.contextBlock).toContain("Always run the tests.");
    expect(res.contextBlock).toContain("[Referenced folder: src]");
    expect(res.contextBlock).toContain("file a.ts");
  });
});
