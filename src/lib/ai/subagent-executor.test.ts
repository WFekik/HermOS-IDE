import { describe, it, expect, vi, afterEach } from "vitest";
import {
  buildReport,
  toOpenAIMessages,
  readChunkWithIdleTimeout,
  awaitSubagents,
  resolveSubagentAllowedTools,
  evaluateSubagentReadNote,
} from "./subagent-executor";
import {
  createSession,
  deleteSession,
  streamSubagentPartial,
  clearSubagentPartial,
  getSession,
  type SubagentSession,
} from "./subagent-session";

describe("evaluateSubagentReadNote (prune-aware duplicate-read guidance)", () => {
  const fpA = "100:aaa";
  const fpB = "200:bbb";

  it("forbids re-reads while the earlier result is still in the wire view", () => {
    const note = evaluateSubagentReadNote({
      pathKey: "src/a.ts",
      prevSameRangeFp: fpA,
      wireSigs: new Set([fpA]),
    });
    expect(note).toContain("Do not re-read identical ranges");
  });

  it("allows recovery re-reads once pruning cleared the earlier result", () => {
    const note = evaluateSubagentReadNote({
      pathKey: "src/a.ts",
      prevSameRangeFp: fpA,
      wireSigs: new Set(),
    });
    expect(note).toContain("Re-reading is allowed");
    expect(note).toContain("consolidated range");
  });

  it("nudges consolidation for fragmented reads while the earlier range is visible", () => {
    const note = evaluateSubagentReadNote({
      pathKey: "src/a.ts",
      prevOtherRangeRead: { rangeKey: "1-500", fp: fpB },
      wireSigs: new Set([fpB]),
    });
    expect(note).toContain("consolidated range");
  });

  it("stays silent for continuation reads after the earlier range was cleared", () => {
    expect(
      evaluateSubagentReadNote({
        pathKey: "src/a.ts",
        prevOtherRangeRead: { rangeKey: "1-500", fp: fpB },
        wireSigs: new Set(),
      }),
    ).toBeNull();
  });

  it("stays silent on first reads of a file", () => {
    expect(evaluateSubagentReadNote({ pathKey: "src/a.ts", wireSigs: new Set() })).toBeNull();
  });
});

describe("subagent-executor reliability & multimodal outputs", () => {
  const createdIds: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const id of createdIds) {
      deleteSession("user-sa-test", id);
    }
    createdIds.length = 0;
  });

  it("resolveSubagentAllowedTools excludes todo tools scoped to the parent conversation", () => {
    const agentTools = resolveSubagentAllowedTools({});
    expect(agentTools).not.toContain("todo_write");
    expect(agentTools).not.toContain("todo_read");
    expect(agentTools).not.toContain("todo_clear");
    // An explicit allowlist can never re-add them.
    expect(resolveSubagentAllowedTools({ allowedTools: ["todo_write", "read_file"] })).toEqual(["read_file"]);
    expect(resolveSubagentAllowedTools({ readOnly: true })).not.toContain("todo_write");
  });

  it("buildReport preserves verified findings across all turns (not clipped to last 6 turns / 12 calls)", () => {
    const messages: SubagentSession["messages"] = [
      { role: "user", content: "Audit the full codebase" },
    ];
    for (let i = 0; i < 15; i++) {
      const id = `tc-${i}`;
      messages.push({
        role: "assistant",
        content: "",
        toolCalls: [{ id, name: "read_file", arguments: JSON.stringify({ path: `src/file-${i}.ts` }) }],
      });
      messages.push({
        role: "tool",
        toolCallId: id,
        content: JSON.stringify({ content: `export const v${i} = ${i};` }),
      });
    }
    messages.push({
      role: "assistant",
      content: "Audited all 15 files cleanly.",
    });

    const session: SubagentSession = {
      id: "sa-report-all",
      parentConversationId: "conv-1",
      userId: "user-sa-test",
      name: "Auditor",
      task: "Audit",
      systemPrompt: "Sys",
      allowedTools: ["read_file"],
      status: "completing",
      messages,
      revives: 0,
      agentMode: "agent",
      createdAt: Date.now(),
      provider: "openai",
      model: "gpt-4o",
    };

    const { hasFinalAnswer, report } = buildReport(session);
    expect(hasFinalAnswer).toBe(true);
    expect(report.findings).toHaveLength(15);
    expect(report.findings[0]?.file).toBe("src/file-0.ts");
    expect(report.findings[14]?.file).toBe("src/file-14.ts");
  });

  it("toOpenAIMessages echoes assistant thinking on tool-call and final turns when reasoningEcho is enabled", () => {
    const msgs: SubagentSession["messages"] = [
      { role: "user", content: "inspect" },
      {
        role: "assistant",
        content: "",
        thinking: "plan the read",
        toolCalls: [{ id: "tc-1", name: "read_file", arguments: '{"path":"a.ts"}' }],
      },
      { role: "tool", toolCallId: "tc-1", content: "ok" },
      { role: "assistant", content: "found it", thinking: "summarize result" },
      { role: "user", content: "next" },
    ];

    const payload = toOpenAIMessages(msgs, "sys", true);
    const assistants = payload.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(2);
    expect(assistants[0].reasoning_content).toBe("plan the read");
    expect(assistants[1].reasoning_content).toBe("summarize result");
    expect(assistants[0].tool_calls?.[0]?.function.name).toBe("read_file");
  });

  it("toOpenAIMessages attaches browser_screenshot image_url parts after tool results for vision models", () => {
    const imgMap = new Map<string, string>([
      ["tc-shot", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="],
    ]);
    const msgs: SubagentSession["messages"] = [
      { role: "system", content: "sys" },
      { role: "user", content: "inspect page" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "tc-shot", name: "browser_screenshot", arguments: "{}" },
          { id: "tc-read", name: "read_file", arguments: '{"path":"a.ts"}' },
        ],
      },
      {
        role: "tool",
        toolCallId: "tc-shot",
        content: '{"ok":true,"screenshotCaptured":true}',
      },
      {
        role: "tool",
        toolCallId: "tc-read",
        content: "const x = 1;",
      },
    ];

    const visionPayload = toOpenAIMessages(msgs, undefined, false, imgMap, true);
    expect(visionPayload.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "tool", "user"]);
    const lastUser = visionPayload[visionPayload.length - 1];
    expect(Array.isArray(lastUser.content)).toBe(true);
    const parts = lastUser.content as Array<{ type: string; image_url?: { url: string } }>;
    expect(parts.some((p) => p.type === "image_url" && p.image_url?.url.startsWith("data:image/png;base64,"))).toBe(true);

    const textOnlyPayload = toOpenAIMessages(msgs, undefined, false, imgMap, false);
    expect(textOnlyPayload.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool", "tool"]);
  });

  it("readChunkWithIdleTimeout rejects on idle timeout and on AbortSignal", async () => {
    vi.useFakeTimers();
    const stalledStream = new ReadableStream<Uint8Array>({
      start() {
        /* never enqueues or closes */
      },
    });
    const reader1 = stalledStream.getReader();
    const p1 = expect(readChunkWithIdleTimeout(reader1, 5_000)).rejects.toThrow(/Stream idle timeout/i);
    await vi.advanceTimersByTimeAsync(5_001);
    await p1;

    const ac = new AbortController();
    const stalledStream2 = new ReadableStream<Uint8Array>({
      start() {},
    });
    const reader2 = stalledStream2.getReader();
    const p2 = expect(readChunkWithIdleTimeout(reader2, 300_000, ac.signal)).rejects.toThrow(/aborted/i);
    ac.abort();
    await p2;
  });

  it("streamSubagentPartial stores and clears active toolCalls summary", () => {
    const session = createSession("user-sa-test", "conv-partial", {
      name: "Worker",
      task: "work",
      systemPrompt: "sys",
      allowedTools: ["read_file"],
      provider: "openai",
      model: "gpt-4o",
    });
    createdIds.push(session.id);

    streamSubagentPartial(session.id, "Checking files", "thinking...", [
      { id: "tc-1", name: "read_file", status: "streaming" },
    ]);
    const live = getSession("user-sa-test", session.id);
    expect(live?.partial?.toolCalls).toEqual([{ id: "tc-1", name: "read_file", status: "streaming" }]);

    clearSubagentPartial(session.id);
    expect(getSession("user-sa-test", session.id)?.partial).toBeUndefined();
  });

  it("awaitSubagents resolves immediately when passed an already-aborted AbortSignal", async () => {
    const session = createSession("user-sa-test", "conv-abort", {
      name: "AbortedBeforeAwait",
      task: "work",
      systemPrompt: "sys",
      allowedTools: [],
      provider: "openai",
      model: "gpt-4o",
    });
    createdIds.push(session.id);
    const ac = new AbortController();
    ac.abort();

    const start = performance.now();
    const res = await awaitSubagents("user-sa-test", [session.id], 60_000, ac.signal);
    expect(performance.now() - start).toBeLessThan(100);
    expect(res).toHaveLength(1);
    expect(res[0].status).toBe("failed");
    expect(res[0].error).toBe("Timeout or aborted");
  });

  it("toOpenAIMessages attaches multiple image_url parts for multi-page tool outputs", () => {
    const img = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const imgMap = new Map<string, string[]>([["tc-doc", [img, img]]]);
    const msgs: SubagentSession["messages"] = [
      { role: "user", content: "inspect doc" },
      { role: "assistant", content: "", toolCalls: [{ id: "tc-doc", name: "office_inspect", arguments: "{}" }] },
      { role: "tool", toolCallId: "tc-doc", content: '{"ok":true}' },
    ];
    const payload = toOpenAIMessages(msgs, undefined, false, imgMap, true);
    const lastUser = payload[payload.length - 1];
    expect(Array.isArray(lastUser.content)).toBe(true);
    const parts = lastUser.content as Array<{ type: string }>;
    expect(parts.filter((p) => p.type === "image_url")).toHaveLength(2);
  });
});
