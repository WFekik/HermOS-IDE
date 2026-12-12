import { describe, it, expect, vi, afterEach } from "vitest";
import { StreamCoalescer } from "./stream-coalescer";
import type { ChatStreamEvent } from "@/lib/types";

afterEach(() => {
  vi.useRealTimers();
});

describe("StreamCoalescer", () => {
  it("merges adjacent same-type chunks and preserves their order", () => {
    vi.useFakeTimers();
    const out: ChatStreamEvent[] = [];
    const c = new StreamCoalescer((e) => out.push(e));
    c.push({ type: "delta", content: "Hel" });
    c.push({ type: "delta", content: "lo" });
    c.push({ type: "thinking", content: "plan" });
    c.push({ type: "thinking", content: "ning" });
    expect(out).toHaveLength(0);

    vi.advanceTimersByTime(40);
    expect(out).toEqual([
      { type: "delta", content: "Hello" },
      { type: "thinking", content: "planning" },
    ]);
  });

  it("merges adjacent command output for the same tool call", () => {
    vi.useFakeTimers();
    const out: ChatStreamEvent[] = [];
    const c = new StreamCoalescer((e) => out.push(e));
    c.push({ type: "command_output", toolCallId: "tc1", text: "build ", running: true });
    c.push({ type: "command_output", toolCallId: "tc1", text: "ok", running: false });
    c.push({ type: "command_output", toolCallId: "tc2", text: "other", running: true });

    vi.advanceTimersByTime(40);
    expect(out).toEqual([
      { type: "command_output", toolCallId: "tc1", text: "build ok", running: false },
      { type: "command_output", toolCallId: "tc2", text: "other", running: true },
    ]);
  });

  it("returns false for non-token events so the caller flushes first", () => {
    const out: ChatStreamEvent[] = [];
    const c = new StreamCoalescer((e) => out.push(e));
    c.push({ type: "delta", content: "x" });
    expect(c.push({ type: "done", messageId: "m1" })).toBe(false);
    c.flush();
    expect(out).toEqual([{ type: "delta", content: "x" }]);
  });

  it("flushes buffered text exactly once", () => {
    const out: ChatStreamEvent[] = [];
    const c = new StreamCoalescer((e) => out.push(e));
    c.push({ type: "delta", content: "a" });
    c.flush();
    c.flush();
    expect(out).toEqual([{ type: "delta", content: "a" }]);
  });
});
