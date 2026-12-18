import { beforeEach, describe, expect, it } from "vitest";
import path from "path";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import os from "os";

const testRoot = mkdtempSync(path.join(os.tmpdir(), "hermos-read-continuation-"));

process.env.HERMOS_APP_DATA_DIR = testRoot;

const { runTool, clearConversationReadCursors } = await import("@/lib/ai/tools");

const USER = "user-read-continuation";
const WS = { name: "proj", rootDir: path.join(testRoot, "ws") };
const SAMPLE = path.join(WS.rootDir, "sample.ts");

mkdirSync(WS.rootDir, { recursive: true });

function linesText(count: number): string {
  return Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
}

function ctxFor(conversationId: string) {
  return {
    userId: USER,
    conversationId,
    workspace: { ...WS, id: "ws1", isActive: true },
  };
}

interface ReadResult {
  content?: string;
  lines?: number;
  totalLines?: number;
  startLine?: number;
  endLine?: number;
  nextOffset?: number;
  note?: string;
}

async function read(args: Record<string, unknown>, conversationId = "conv-continuation"): Promise<ReadResult> {
  const res = await runTool("read_file", { path: "sample.ts", ...args }, ctxFor(conversationId));
  expect(res.ok).toBe(true);
  return res.result as ReadResult;
}

beforeEach(() => {
  writeFileSync(SAMPLE, linesText(20));
});

describe("read_file — automatic continuation cursor", () => {
  it("continues a line-count-only read from the previous range instead of restarting at the head", async () => {
    const first = await read({ limit: 5 }, "conv-auto");
    expect(first.content).toBe("line 1\nline 2\nline 3\nline 4\nline 5");
    expect(first.startLine).toBe(1);
    expect(first.endLine).toBe(5);

    const second = await read({ limit: 7 }, "conv-auto");
    expect(second.content).toBe("line 6\nline 7\nline 8\nline 9\nline 10\nline 11\nline 12");
    expect(second.startLine).toBe(6);
    expect(second.endLine).toBe(12);
    expect(second.nextOffset).toBe(12);
    expect(second.note).toContain("offset=12");
  });

  it("supports limit aliases as continuation reads", async () => {
    await read({ limit: 5 }, "conv-alias-limit");
    const next = await read({ max_lines: 3 }, "conv-alias-limit");
    expect(next.content).toBe("line 6\nline 7\nline 8");
    expect(next.startLine).toBe(6);
    expect(next.endLine).toBe(8);
  });

  it("restarts at line 1 when offset=0 is passed explicitly", async () => {
    await read({ limit: 5 }, "conv-restart");
    const restarted = await read({ offset: 0, limit: 3 }, "conv-restart");
    expect(restarted.content).toBe("line 1\nline 2\nline 3");
    expect(restarted.startLine).toBe(1);

    const continued = await read({ limit: 2 }, "conv-restart");
    expect(continued.content).toBe("line 4\nline 5");
    expect(continued.startLine).toBe(4);
  });

  it("keeps explicit range boundaries authoritative", async () => {
    await read({ limit: 5 }, "conv-explicit");

    const withEnd = await read({ end_line: 4 }, "conv-explicit");
    expect(withEnd.content).toBe("line 1\nline 2\nline 3\nline 4");
    expect(withEnd.startLine).toBe(1);

    const withStart = await read({ start_line: 10, limit: 2 }, "conv-explicit");
    expect(withStart.content).toBe("line 10\nline 11");
    expect(withStart.startLine).toBe(10);

    const withFrom = await read({ from: 15, limit: 2 }, "conv-explicit");
    expect(withFrom.content).toBe("line 16\nline 17");
    expect(withFrom.startLine).toBe(16);
  });

  it("does not auto-continue after a full read or after a range that reaches EOF", async () => {
    await read({ limit: 5 }, "conv-reset");
    const full = await read({}, "conv-reset");
    expect(full.content).toContain("line 20");
    expect(full.startLine).toBe(1);
    expect(full.endLine).toBe(20);

    const fresh = await read({ limit: 3 }, "conv-reset");
    expect(fresh.content).toBe("line 1\nline 2\nline 3");
    expect(fresh.startLine).toBe(1);

    const tail = await read({ offset: 15, limit: 10 }, "conv-reset");
    expect(tail.content).toContain("line 20");
    const afterEof = await read({ limit: 2 }, "conv-reset");
    expect(afterEof.content).toBe("line 1\nline 2");
    expect(afterEof.startLine).toBe(1);
  });

  it("isolates continuation cursors per conversation", async () => {
    const a = await read({ limit: 5 }, "conv-a");
    expect(a.startLine).toBe(1);

    const b = await read({ limit: 5 }, "conv-b");
    expect(b.startLine).toBe(1);

    const aNext = await read({ limit: 2 }, "conv-a");
    expect(aNext.startLine).toBe(6);

    const bNext = await read({ limit: 2 }, "conv-b");
    expect(bNext.startLine).toBe(6);
  });

  it("clears the cursor after a write tool modifies the file", async () => {
    await read({ limit: 5 }, "conv-write");
    const written = await runTool(
      "write_file",
      { path: "sample.ts", content: linesText(20) },
      ctxFor("conv-write"),
    );
    expect(written.ok).toBe(true);

    const afterWrite = await read({ limit: 3 }, "conv-write");
    expect(afterWrite.content).toBe("line 1\nline 2\nline 3");
    expect(afterWrite.startLine).toBe(1);
  });

  it("self-heals a stale cursor when the file shrank externally", async () => {
    await read({ limit: 15 }, "conv-shrink");
    writeFileSync(SAMPLE, linesText(10));

    const afterShrink = await read({ limit: 5 }, "conv-shrink");
    expect(afterShrink.content).toBe("line 1\nline 2\nline 3\nline 4\nline 5");
    expect(afterShrink.startLine).toBe(1);
    expect(afterShrink.totalLines).toBe(10);
  });

  it("treats an empty file as a normal empty read and clears the cursor", async () => {
    await read({ limit: 5 }, "conv-empty");
    writeFileSync(SAMPLE, "");

    const empty = await read({ limit: 5 }, "conv-empty");
    expect(empty.lines).toBe(0);
    expect(empty.content).toBe("");
    expect(empty.note).toBeUndefined();
  });

  it("clears cursors for a conversation explicitly", async () => {
    await read({ limit: 5 }, "conv-clear");
    clearConversationReadCursors("conv-clear");
    const fresh = await read({ limit: 2 }, "conv-clear");
    expect(fresh.startLine).toBe(1);
    expect(fresh.content).toBe("line 1\nline 2");
  });
});
