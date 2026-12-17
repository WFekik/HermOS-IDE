import { describe, it, expect } from "vitest";
import path from "path";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import os from "os";

const testRoot = mkdtempSync(path.join(os.tmpdir(), "hermos-read-range-"));

// Isolate APP_DATA_DIR before any lib import (paths.ts computes it at
// module load), so tests never touch the real ~/.hermos or %APPDATA%.
process.env.HERMOS_APP_DATA_DIR = testRoot;

const { runTool } = await import("@/lib/ai/tools");

const USER = "user-read-range";
const WS = { name: "proj", rootDir: path.join(testRoot, "ws") };

mkdirSync(WS.rootDir, { recursive: true });
const FILE_LINES = 20;
writeFileSync(
  path.join(WS.rootDir, "sample.ts"),
  Array.from({ length: FILE_LINES }, (_, i) => `line ${i + 1}`).join("\n") + "\n",
);

const ctx = {
  userId: USER,
  conversationId: "c1",
  workspace: { ...WS, id: "ws1", isActive: true },
};

interface ReadResult {
  content?: string;
  lines?: number;
  totalLines?: number;
  startLine?: number;
  endLine?: number;
  nextOffset?: number;
  note?: string;
}

async function read(args: Record<string, unknown>): Promise<ReadResult> {
  const res = await runTool("read_file", { path: "sample.ts", ...args }, ctx);
  expect(res.ok).toBe(true);
  return res.result as ReadResult;
}

describe("read_file — range reads and continuation", () => {
  it("reports the file length and the exact next offset when a read stops early", async () => {
    const r = await read({ limit: 5 });

    expect(r.content).toBe("line 1\nline 2\nline 3\nline 4\nline 5");
    expect(r.lines).toBe(5);
    expect(r.totalLines).toBe(FILE_LINES);
    expect(r.startLine).toBe(1);
    expect(r.endLine).toBe(5);
    expect(r.nextOffset).toBe(5);
    expect(r.note).toContain("offset=5");
    expect(r.note).toContain(`of ${FILE_LINES}`);
  });

  it("continues from the requested offset instead of restarting at the head", async () => {
    const r = await read({ offset: 5, limit: 5 });

    expect(r.content).toBe("line 6\nline 7\nline 8\nline 9\nline 10");
    expect(r.startLine).toBe(6);
    expect(r.endLine).toBe(10);
    expect(r.nextOffset).toBe(10);
  });

  it("omits the continuation hint when the whole file was returned", async () => {
    const r = await read({ offset: 0, limit: FILE_LINES });

    expect(r.lines).toBe(FILE_LINES);
    expect(r.endLine).toBe(FILE_LINES);
    expect(r.nextOffset).toBeUndefined();
    expect(r.note).toBeUndefined();
  });

  it("exposes the file length for a full read", async () => {
    const r = await read({});

    expect(r.lines).toBe(FILE_LINES);
    expect(r.totalLines).toBe(FILE_LINES);
    expect(r.startLine).toBe(1);
    expect(r.endLine).toBe(FILE_LINES);
  });

  it("normalizes common range aliases instead of silently dropping them", async () => {
    const oneBased = await read({ start_line: 6, limit: 3 });
    expect(oneBased.startLine).toBe(6);
    expect(oneBased.content).toBe("line 6\nline 7\nline 8");

    const endOnly = await read({ end_line: 4 });
    expect(endOnly.startLine).toBe(1);
    expect(endOnly.endLine).toBe(4);

    const fromAlias = await read({ from: 10, limit: 2 });
    expect(fromAlias.startLine).toBe(11);
    expect(fromAlias.content).toBe("line 11\nline 12");
  });

  it("reports an offset past the end of the file instead of an empty continuation", async () => {
    const r = await read({ offset: FILE_LINES + 50, limit: 5 });

    expect(r.lines).toBe(0);
    expect(r.nextOffset).toBeUndefined();
    expect(r.note).toContain("past the end");
    expect(r.note).toContain(String(FILE_LINES));
  });
});
