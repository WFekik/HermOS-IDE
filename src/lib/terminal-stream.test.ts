import { describe, it, expect, vi, afterEach } from "vitest";
import {
  TerminalLineBuffer,
  formatDurationMs,
  streamTerminalCommand,
} from "./terminal-stream";

describe("TerminalLineBuffer", () => {
  it("appends stdout/stderr lines and handles partial chunks cleanly", () => {
    const buf = new TerminalLineBuffer({ maxLines: 50 });
    buf.append("stdout", "hel");
    buf.append("stdout", "lo ");
    buf.append("stdout", "world\nline2");
    buf.append("stderr", "warn: oops\n");
    buf.append("stdout", "\n");

    expect(buf.getLines().map((l) => [l.kind, l.text])).toEqual([
      ["out", "hello world"],
      ["out", "line2"],
      ["err", "warn: oops"],
    ]);
  });

  it("overwrites active line on carriage return (\\r) progress updates", () => {
    const buf = new TerminalLineBuffer();
    buf.append("stdout", "Downloading 10%");
    buf.append("stdout", "\rDownloading 55%");
    buf.append("stdout", "\rDownloading 100%\nDone\n");

    expect(buf.getLines().map((l) => l.text)).toEqual([
      "Downloading 100%",
      "Done",
    ]);
  });

  it("preserves line when \\r\\n is split across two chunks", () => {
    const buf = new TerminalLineBuffer();
    buf.append("stdout", "first line\r");
    buf.append("stdout", "\nsecond line\n");

    expect(buf.getLines().map((l) => l.text)).toEqual([
      "first line",
      "second line",
    ]);
  });

  it("handles ANSI line erase (\\x1b[2K) and clear screen (\\x1b[2J) while keeping SGR colors", () => {
    const buf = new TerminalLineBuffer();
    buf.append("stdout", "old line\n");
    buf.append("stdout", "\x1b[2J");
    expect(buf.getLines()).toEqual([]);

    buf.append("stdout", "\x1b[32mStep 1\x1b[0m");
    buf.append("stdout", "\x1b[2K\r\x1b[32mStep 2\x1b[0m\n");
    expect(buf.getLines().map((l) => l.text)).toEqual(["\x1b[32mStep 2\x1b[0m"]);
  });

  it("enforces ring buffer maxLines and maxLineChars bounds", () => {
    const buf = new TerminalLineBuffer({ maxLines: 10, maxLineChars: 128 });
    for (let i = 0; i < 25; i++) {
      buf.append("stdout", `line-${i}\n`);
    }
    const lines = buf.getLines();
    expect(lines).toHaveLength(10);
    expect(lines[0].text).toBe("line-15");
    expect(lines[9].text).toBe("line-24");
    expect(buf.totalDroppedLines).toBe(15);

    buf.append("stdout", "x".repeat(300) + "\n");
    const last = buf.getLines()[9];
    expect(last.text.length).toBeLessThanOrEqual(128);
    expect(last.text).toContain("…[truncated]");
  });
});

describe("formatDurationMs", () => {
  it("formats sub-second, seconds, and minutes cleanly", () => {
    expect(formatDurationMs(42)).toBe("42ms");
    expect(formatDurationMs(1520)).toBe("1.52s");
    expect(formatDurationMs(12500)).toBe("12.5s");
    expect(formatDurationMs(75000)).toBe("1m 15s");
    expect(formatDurationMs(undefined)).toBe("");
  });
});

describe("streamTerminalCommand", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("streams SSE chunks incrementally before the stream closes", async () => {
    const encoder = new TextEncoder();
    const events: string[] = [];

    globalThis.fetch = vi.fn().mockImplementation(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"type":"start","command":"echo hi","startedAt":1}\n\n'),
          );
          setTimeout(() => {
            controller.enqueue(
              encoder.encode('data: {"type":"chunk","stream":"stdout","text":"part1\\n"}\r\n\r\n'),
            );
          }, 10);
          setTimeout(() => {
            controller.enqueue(
              encoder.encode('data: {"type":"chunk","stream":"stderr","text":"warn1\\n"}\n\n'),
            );
            controller.enqueue(
              encoder.encode('data: {"type":"done","ok":true,"exitCode":0,"durationMs":25,"command":"echo hi"}\n\n'),
            );
            controller.close();
          }, 20);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });

    const done = await streamTerminalCommand(
      { command: "echo hi", shell: "bash" },
      {
        onStart: (e) => events.push(`start:${e.command}`),
        onChunk: (s, t) => events.push(`${s}:${t.trim()}`),
        onDone: (d) => events.push(`done:${d.exitCode}:${d.durationMs}`),
      },
    );

    expect(events).toEqual([
      "start:echo hi",
      "stdout:part1",
      "stderr:warn1",
      "done:0:25",
    ]);
    expect(done?.ok).toBe(true);
  });

  it("falls back cleanly to JSON responses and HTTP errors", async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          stdout: "legacy\n",
          stderr: "",
          exitCode: 0,
          command: "ls",
          durationMs: 9,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const chunks: string[] = [];
    const done = await streamTerminalCommand(
      { command: "ls", shell: "bash" },
      { onChunk: (_s, t) => chunks.push(t) },
    );
    expect(chunks).toEqual(["legacy\n"]);
    expect(done?.durationMs).toBe(9);

    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Invalid payload." }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const errors: string[] = [];
    const errDone = await streamTerminalCommand(
      { command: "bad", shell: "bash" },
      { onError: (m) => errors.push(m) },
    );
    expect(errors).toEqual(["Invalid payload."]);
    expect(errDone?.ok).toBe(false);
  });
});
