import { describe, it, expect } from "vitest";
import path from "path";
import { mkdtempSync, existsSync, mkdirSync, writeFileSync } from "fs";
import os from "os";

const testRoot = mkdtempSync(path.join(os.tmpdir(), "hermos-agent-path-"));

// Isolate APP_DATA_DIR before any lib import (paths.ts computes it at
// module load), so tests never touch the real ~/.hermos or %APPDATA%.
process.env.HERMOS_APP_DATA_DIR = testRoot;

const { resolveCommandSafety, agentTempDir, ensureAgentTempDir, startBackgroundCommand, getCompletedCommand } = await import("@/lib/workspace");
const { resolveAgentPath, truncationWriteGuard, runTool } = await import("@/lib/ai/tools");
const { writeTruncation, TRUNCATION_DIR, truncationUserDir } = await import("@/lib/truncate");

const USER = "user-test-1";
const WS = { name: "proj", rootDir: path.join(testRoot, "ws") };

mkdirSync(WS.rootDir, { recursive: true });
writeFileSync(path.join(WS.rootDir, "main.ts"), "const x = 1;\n");

describe("agentTempDir", () => {
  it("is per-user, under the app data dir, and created on demand", () => {
    const dir = ensureAgentTempDir(USER);
    expect(dir).toBe(agentTempDir(USER));
    expect(dir.startsWith(testRoot)).toBe(true);
    expect(existsSync(dir)).toBe(true);
  });

  it("sanitizes unsafe characters in user ids", () => {
    expect(agentTempDir("a/b:c d")).toContain("a_b_c_d");
  });
});

describe("resolveAgentPath trusted roots", () => {
  it("resolves workspace-relative paths as before", async () => {
    const t = await resolveAgentPath(USER, WS, "c1", "main.ts");
    expect(t?.rootDir).toBe(WS.rootDir);
    expect(t?.rel).toBe("main.ts");
    expect(t?.isArtifact).toBe(false);
    expect(t?.isTemp).toBe(false);
    expect(t?.isTruncation).toBe(false);
  });

  it("resolves leading-slash and absolute workspace paths without hijacking to artifacts", async () => {
    const slashPath = await resolveAgentPath(USER, WS, "c1", "/src/index.ts");
    expect(slashPath?.rootDir).toBe(WS.rootDir);
    expect(slashPath?.rel).toBe(path.join("src", "index.ts"));
    expect(slashPath?.isArtifact).toBe(false);

    const absWsPath = path.join(WS.rootDir, "src", "index.ts");
    const resolvedAbs = await resolveAgentPath(USER, WS, "c1", absWsPath);
    expect(resolvedAbs?.rootDir).toBe(WS.rootDir);
    expect(resolvedAbs?.rel).toBe(path.join("src", "index.ts"));
    expect(resolvedAbs?.isArtifact).toBe(false);
  });

  it("rejects traversal escapes", async () => {
    expect(await resolveAgentPath(USER, WS, "c1", "../secret.txt")).toBeNull();
    expect(await resolveAgentPath(USER, WS, "c1", "a/../../../secret.txt")).toBeNull();
  });

  it("resolves truncation-cache paths (read-only root), including nonexistent ones", async () => {
    const truncAbs = await writeTruncation(USER, "full tool output that got capped");
    const t = await resolveAgentPath(USER, WS, "c1", truncAbs);
    expect(t?.isTruncation).toBe(true);
    expect(t?.rootDir).toBe(truncationUserDir(USER));
    expect(path.resolve(t!.rootDir, t!.rel)).toBe(truncAbs);

    const missing = path.join(truncationUserDir(USER), "tool_never_created_xyz");
    const t2 = await resolveAgentPath(USER, WS, "c1", missing);
    expect(t2?.isTruncation).toBe(true);
  });

  it("resolves agent-temp paths (writable root), including new files", async () => {
    const tempDir = ensureAgentTempDir(USER);
    const scriptAbs = path.join(tempDir, "scratch.js");
    writeFileSync(scriptAbs, "console.log(1)");
    const t = await resolveAgentPath(USER, WS, "c1", scriptAbs);
    expect(t?.isTemp).toBe(true);
    expect(t?.rootDir).toBe(tempDir);

    const newAbs = path.join(tempDir, "sub", "new.sh");
    const t2 = await resolveAgentPath(USER, WS, "c1", newAbs);
    expect(t2?.isTemp).toBe(true);
    expect(t2?.rel).toBe(path.join("sub", "new.sh"));
  });

  it("rejects paths outside every trusted root", async () => {
    expect(await resolveAgentPath(USER, WS, "c1", path.join(testRoot, "outside.txt"))).toBeNull();
    const escapeViaTemp = path.join(ensureAgentTempDir(USER), "..", "..", "secret.txt");
    expect(await resolveAgentPath(USER, WS, "c1", escapeViaTemp)).toBeNull();
  });

  it("never exposes another user's truncation cache", async () => {
    const otherAbs = await writeTruncation("user-other", "other user's capped output");
    expect(otherAbs.startsWith(truncationUserDir("user-other"))).toBe(true);
    expect(await resolveAgentPath(USER, WS, "c1", otherAbs)).toBeNull();
    expect(await resolveAgentPath(USER, WS, "c1", truncationUserDir("user-other"))).toBeNull();
  });

  it("never exposes another user's agent temp dir", async () => {
    const other = ensureAgentTempDir("user-other");
    const t = await resolveAgentPath(USER, WS, "c1", path.join(other, "file.txt"));
    expect(t).toBeNull();
  });

  it("truncationWriteGuard refuses writes to truncation targets", async () => {
    const truncAbs = await writeTruncation(USER, "payload");
    const target = await resolveAgentPath(USER, WS, "c1", truncAbs);
    expect(target?.isTruncation).toBe(true);
    expect(truncationWriteGuard(target)).not.toBeNull();
    const temp = await resolveAgentPath(USER, WS, "c1", path.join(ensureAgentTempDir(USER), "ok.sh"));
    expect(truncationWriteGuard(temp)).toBeNull();
  });
});

describe("resolveCommandSafety with agent temp root", () => {
  it("allows cd into the temp dir and running scripts there", () => {
    const tempDir = ensureAgentTempDir(USER);
    const safe = resolveCommandSafety(`cd "${tempDir}"; node script.js`, WS.rootDir, [tempDir]);
    expect(safe.ok).toBe(true);
    expect(safe.cwd).toBe(tempDir);
    // The resolved cd clause is consumed by design — the spawn uses the
    // tracked cwd and runs the remainder of the command.
    expect(safe.command).toBe("node script.js");
  });

  it("refuses cd that escapes the temp dir", () => {
    const tempDir = ensureAgentTempDir(USER);
    const p = path.resolve(tempDir, "..", "..");
    const safe = resolveCommandSafety(`cd "${p}"; ls`, WS.rootDir, [tempDir]);
    expect(safe.ok).toBe(false);
    expect(safe.reason).toMatch(/escapes/);
  });

  it("does NOT allow cd into the temp dir when it is not a trusted root", () => {
    const tempDir = ensureAgentTempDir(USER);
    const safe = resolveCommandSafety(`cd "${tempDir}"; node script.js`, WS.rootDir);
    expect(safe.ok).toBe(false);
    expect(safe.reason).toMatch(/escapes/);
  });

  it("keeps workspace cd semantics unchanged", () => {
    const safe = resolveCommandSafety("cd src; npm test", WS.rootDir);
    expect(safe.ok).toBe(true);
    const escape = resolveCommandSafety('cd ".."; ls', WS.rootDir);
    expect(escape.ok).toBe(false);
  });
});

describe("HERMOS_TEMP_DIR / HERMOS_TRUNCATION_DIR in spawned children", () => {
  it("reaches the child process of a background command", async () => {
    const tempDir = ensureAgentTempDir("u-env");
    const started = startBackgroundCommand(
      "u-env",
      "c-env",
      "proj",
      'node -e "console.log(process.env.HERMOS_TEMP_DIR + \'|\' + process.env.HERMOS_TRUNCATION_DIR)"',
      { rootDir: WS.rootDir },
    );
    expect(started.ok).toBe(true);
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !getCompletedCommand("u-env", "c-env")) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const completed = getCompletedCommand("u-env", "c-env");
    expect(completed?.exitCode).toBe(0);
    const stdout = completed?.stdout ?? "";
    expect(stdout.trim()).toBe(`${tempDir}|${truncationUserDir("u-env")}`);
  }, 30_000);
});

describe("com.hermos-ide and artifacts virtual path resolution", () => {
  it("resolves com.hermos-ide virtual prefix and sessions to HERMOS_TEMP_DIR", async () => {
    const { ensureHermosTempDir, HERMOS_TEMP_DIR } = await import("@/lib/paths");
    ensureHermosTempDir();

    const t1 = await resolveAgentPath(USER, WS, "c1", "com.hermos-ide/sessions/active.json");
    expect(t1).not.toBeNull();
    expect(t1?.rootDir).toBe(HERMOS_TEMP_DIR);
    expect(t1?.isTemp).toBe(true);

    const t2 = await resolveAgentPath(USER, WS, "c1", "sessions/session-42.json");
    expect(t2).not.toBeNull();
    expect(t2?.rootDir).toBe(HERMOS_TEMP_DIR);
    expect(t2?.isTemp).toBe(true);
  });

  it("resolves virtual artifacts prefix", async () => {
    const { ARTIFACTS_DIR } = await import("@/lib/paths");
    const userArtifacts = path.join(ARTIFACTS_DIR, USER, "c1");
    mkdirSync(userArtifacts, { recursive: true });
    writeFileSync(path.join(userArtifacts, "architecture.md"), "# Architecture");

    const t = await resolveAgentPath(USER, WS, "c1", "artifacts/architecture.md");
    expect(t).not.toBeNull();
    expect(t?.isArtifact).toBe(true);
  });
});

describe("write_file — creating a file that does not exist", () => {
  it("creates nested new files instead of failing the overwrite pre-read", async () => {
    const ctx = {
      userId: USER,
      conversationId: "c1",
      workspace: { ...WS, id: "ws1", isActive: true },
    };
    const rel = path.join("features", "todos", "TodoApp.tsx");
    const res = await runTool("write_file", { path: rel, content: "export const x = 1;\n" }, ctx);
    expect(res.ok).toBe(true);
    expect((res.result as { created?: boolean }).created).toBe(true);
    expect(existsSync(path.join(WS.rootDir, rel))).toBe(true);
  });
});

describe("ConvergenceDetector with subagent status polls", () => {
  it("does not treat consecutive get_subagent polls as a tool cycle", async () => {
    const { ConvergenceDetector } = await import("@/lib/ai/executor");
    const detector = new ConvergenceDetector();

    for (let i = 0; i < 4; i++) {
      const status = detector.record("Checking on the subagent…", [
        { name: "get_subagent", args: { id: "sa1" } },
      ]);
      expect(status).toBe("ok");
    }
    expect(detector.record("Still running…", [{ name: "get_subagent", args: { id: "sa2" } }])).toBe("break");
    expect(detector.lastCycleKind).toBe("poll");
  });

  it("does not flag an edit/poll alternation as a rotation", async () => {
    const { ConvergenceDetector } = await import("@/lib/ai/executor");
    const detector = new ConvergenceDetector();

    for (let i = 0; i < 5; i++) {
      expect(
        detector.record("", [{ name: "read_file", args: { path: `src/file-${i}.ts` } }]),
      ).toBe("ok");
      expect(
        detector.record("", [{ name: "get_subagent", args: { id: "sa1" } }]),
      ).toBe("ok");
    }
  });
});

describe("ConvergenceDetector with different tool edits", () => {
  it("does NOT trigger loop detection when prose repeats but edits differ on the same file", async () => {
    const { ConvergenceDetector } = await import("@/lib/ai/executor");
    const detector = new ConvergenceDetector();

    // 12 iterations with identical prose, but different edits on the same file
    for (let i = 0; i < 12; i++) {
      const status = detector.record("Now I will apply the next code modification to src/index.ts", [
        {
          toolName: "edit_file",
          args: {
            path: "src/index.ts",
            edits: [{ find: `old_function_${i}()`, replace: `new_function_${i}()` }],
          },
        },
      ]);
      expect(status).toBe("ok");
    }

    // Reset detector to test pure identical loop
    detector.reset();
    let finalStatus: string = "ok";
    for (let i = 0; i < 11; i++) {
      finalStatus = detector.record("Stuck in loop doing the exact same thing", [
        {
          toolName: "edit_file",
          args: {
            path: "src/index.ts",
            edits: [{ find: "identical", replace: "identical" }],
          },
        },
      ]);
    }
    expect(finalStatus).toBe("break");
  });

  it("caps toolSignatures memory growth to at most 20 entries", async () => {
    const { ConvergenceDetector } = await import("@/lib/ai/executor");
    const detector = new ConvergenceDetector();

    for (let i = 0; i < 50; i++) {
      detector.record(`Iteration prose ${i}`, [
        {
          toolName: "run_command",
          args: { command: `echo ${i}` },
        },
      ]);
    }
    expect((detector as unknown as { toolSignatures: string[] }).toolSignatures.length).toBeLessThanOrEqual(20);
  });

  it("create_artifact records newly created and modified artifacts in checkpoints for undo", async () => {
    const { db } = await import("@/lib/db");
    const { createCheckpoint } = await import("@/lib/checkpoints");
    const fsPromises = await import("fs/promises");
    const convId = "conv-artifact-chk-test";

    await db.user.upsert({
      where: { id: USER },
      update: {},
      create: { id: USER, email: "user@test.com" },
    });
    await db.conversation.upsert({
      where: { id: convId },
      update: {},
      create: { id: convId, userId: USER, title: "Artifact test" },
    });

    const cp1 = await createCheckpoint(USER, convId, "Turn 1");

    // 1. Create a new artifact in Turn 1
    const res1 = await runTool(
      "create_artifact",
      { path: "architecture.md", content: "# Architecture v1\n" },
      { userId: USER, conversationId: convId, checkpointId: cp1.id },
    );
    expect(res1.ok).toBe(true);
    expect(res1.result).toMatchObject({ isArtifact: true, created: true });

    // 2. Modify that artifact in Turn 2
    const cp2 = await createCheckpoint(USER, convId, "Turn 2");
    const res2 = await runTool(
      "create_artifact",
      { path: "architecture.md", content: "# Architecture v2\nUpdated\n" },
      { userId: USER, conversationId: convId, checkpointId: cp2.id },
    );
    expect(res2.ok).toBe(true);
    expect(res2.result).toMatchObject({ isArtifact: true, created: false });

    // Verify manifest contents for checkpoint 1 (recorded as newFile) and 2 (recorded in files)
    const { CHECKPOINTS_DIR } = await import("@/lib/paths");
    const m1Path = path.join(CHECKPOINTS_DIR, USER, convId, cp1.id, "manifest.json");
    const m2Path = path.join(CHECKPOINTS_DIR, USER, convId, cp2.id, "manifest.json");

    const m1 = JSON.parse(await fsPromises.readFile(m1Path, "utf-8"));
    const m2 = JSON.parse(await fsPromises.readFile(m2Path, "utf-8"));

    const artifactAbs = (res1.result as { path: string }).path;
    expect(m1.newFiles).toContain(artifactAbs);
    expect(m2.files[artifactAbs]).toBeGreaterThan(0);
  });
});
