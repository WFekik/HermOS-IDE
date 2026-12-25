import { describe, it, expect, vi } from "vitest";
import {
  buildCompletionIntegrityNudge,
  buildDoomLoopNudge,
  pickVerificationCommand,
  toOpenAIMessagesWithTools,
  toAnthropicMessages,
  BufferedToolCallStream,
  streamOpenAICompatible,
  streamOllamaNative,
  streamAnthropic,
  applyCompactionWindow,
} from "@/lib/ai/executor";
import { planCompactionCut, compactionPrefixKey } from "@/lib/ai/context";
import type { ToolCall } from "@/lib/types";

vi.mock("@/lib/ssrf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ssrf")>();
  return {
    ...actual,
    assertUrlAllowed: vi.fn(async () => {}),
  };
});

function call(partial: Partial<ToolCall>): ToolCall {
  return {
    id: "call_1",
    name: "run_command",
    args: {},
    status: "done",
    ...partial,
  };
}

function failedCall(id: string, name = "run_command", path?: string, error = "exit code 1"): ToolCall {
  return {
    id,
    name,
    args: path !== undefined ? { path } : {},
    status: "error",
    result: { error },
  };
}

describe("buildDoomLoopNudge", () => {
  const read = (id: string) =>
    call({ id, name: "read_file", args: { path: "src/a.ts", offset: 1, limit: 60 }, status: "done" });

  it("warns once when identical calls reach the threshold", () => {
    const warned = new Set<string>();
    const two = [read("1"), read("2")];
    expect(buildDoomLoopNudge(two, warned)).toBeNull();
    const three = [...two, read("3")];
    const nudge = buildDoomLoopNudge(three, warned);
    expect(nudge).not.toBeNull();
    expect(nudge!).toContain("read_file called 3 times with identical arguments");
    // Warned signatures do not repeat the nudge.
    expect(buildDoomLoopNudge([...three, read("4")], warned)).toBeNull();
  });

  it("treats differing args as advancing, not looping", () => {
    const warned = new Set<string>();
    const calls = [
      call({ id: "1", name: "read_file", args: { path: "a.ts" } }),
      call({ id: "2", name: "read_file", args: { path: "b.ts" } }),
      call({ id: "3", name: "read_file", args: { path: "c.ts" } }),
    ];
    expect(buildDoomLoopNudge(calls, warned)).toBeNull();
  });
});

describe("toOpenAIMessagesWithTools — segment-ordered emission", () => {
  it("replays accumulated steps in order: think+call chunk, result, think+call chunk, result", () => {
    const history = [
      { role: "user" as const, content: "create the skills" },
      {
        role: "assistant" as const,
        content: "",
        thinking: "first reasoning second reasoning",
        latestThinking: "second reasoning",
        segments: [
          { kind: "thinking", content: "first reasoning" },
          { kind: "tool_call", toolCallId: "c1" },
          { kind: "thinking", content: "second reasoning" },
          { kind: "tool_call", toolCallId: "c2" },
        ],
        toolCalls: [
          { id: "c1", name: "read_file", args: { path: "a.ts" } },
          { id: "c2", name: "read_file", args: { path: "b.ts" } },
        ],
      },
      { role: "tool" as const, content: "result one", toolCallId: "c1" },
      { role: "tool" as const, content: "result two", toolCallId: "c2" },
    ];
    const out = toOpenAIMessagesWithTools("sys", history as never, undefined, false, false);
    const wire = out.slice(1); // drop system
    expect(wire.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "tool"]);
    // Reasoning is never inlined into assistant content (it would leak into
    // the rendered transcript); only the chunk structure and tool calls ride
    // the OpenAI wire.
    expect(String(wire[1].content ?? "")).not.toContain("reasoning");
    expect(wire[1].tool_calls?.[0]?.function.name).toBe("read_file");
    expect(wire[2].content).toContain("result one");
    expect(String(wire[3].content ?? "")).not.toContain("reasoning");
    expect(wire[4].content).toContain("result two");
  });

  it("echoes reasoning_content on plain assistant turns when reasoning echo is enabled", () => {
    const history = [
      { role: "user" as const, content: "first question" },
      { role: "assistant" as const, content: "first answer", thinking: "first chain of thought" },
      { role: "user" as const, content: "follow-up question" },
    ];
    const out = toOpenAIMessagesWithTools("sys", history as never, undefined, false, true);
    const assistant = out.find((m) => m.role === "assistant");
    expect(assistant?.reasoning_content).toBe("first chain of thought");
  });

  it("echoes reasoning_content on every tool chunk and merges text into the next tool chunk", () => {
    const history = [
      { role: "user" as const, content: "go" },
      {
        role: "assistant" as const,
        content: "",
        segments: [
          { kind: "text", content: "Let me read it." },
          { kind: "tool_call", toolCallId: "c1" },
          { kind: "tool_call", toolCallId: "c2" },
        ],
        toolCalls: [
          { id: "c1", name: "read_file", args: { path: "a.ts" } },
          { id: "c2", name: "read_file", args: { path: "b.ts" } },
        ],
      },
      { role: "tool" as const, content: "r1", toolCallId: "c1" },
      { role: "tool" as const, content: "r2", toolCallId: "c2" },
    ];
    const out = toOpenAIMessagesWithTools("sys", history as never, undefined, false, true);
    const wire = out.slice(1);
    // One assistant chunk (text merged in), no consecutive assistants.
    expect(wire.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool"]);
    expect(String(wire[1].content)).toContain("Let me read it.");
    expect(wire[1].tool_calls).toHaveLength(2);
    expect(wire[1].reasoning_content).toBe("");
  });
});

describe("pickVerificationCommand", () => {
  it("prefers typecheck, then lint, then test", () => {
    expect(pickVerificationCommand({ typecheck: "tsc --noEmit", lint: "eslint .", test: "vitest" })).toBe("npm run typecheck");
    expect(pickVerificationCommand({ lint: "eslint .", test: "vitest" })).toBe("npm run lint");
    expect(pickVerificationCommand({ test: "vitest" })).toBe("npm run test");
    expect(pickVerificationCommand({ build: "next build" })).toBeNull();
    expect(pickVerificationCommand(null)).toBeNull();
    expect(pickVerificationCommand({ lint: "  " })).toBeNull();
  });
});

describe("toAnthropicMessages — segment-ordered emission", () => {
  it("emits per-step assistant messages with signature-paired thinking blocks", () => {
    const history = [
      { role: "user" as const, content: "go" },
      {
        role: "assistant" as const,
        content: "",
        segments: [
          { kind: "thinking", content: "first reasoning", signature: "sig-1" },
          { kind: "tool_call", toolCallId: "c1" },
          { kind: "thinking", content: "second reasoning", signature: "sig-2" },
          { kind: "tool_call", toolCallId: "c2" },
        ],
        toolCalls: [
          { id: "c1", name: "read_file", args: { path: "a.ts" } },
          { id: "c2", name: "read_file", args: { path: "b.ts" } },
        ],
      },
      { role: "tool" as const, content: "result one", toolCallId: "c1" },
      { role: "tool" as const, content: "result two", toolCallId: "c2" },
    ];
    const out = toAnthropicMessages(history as never);
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    const first = out[1].content as Array<Record<string, unknown>>;
    expect(first[0]).toMatchObject({ type: "thinking", thinking: "first reasoning", signature: "sig-1" });
    expect(first[1]).toMatchObject({ type: "tool_use", id: "c1" });
    const second = out[3].content as Array<Record<string, unknown>>;
    expect(second[0]).toMatchObject({ type: "thinking", thinking: "second reasoning", signature: "sig-2" });
    expect(second[1]).toMatchObject({ type: "tool_use", id: "c2" });
  });
});

describe("buildCompletionIntegrityNudge", () => {
  it("returns null when there are no tool calls", () => {
    expect(buildCompletionIntegrityNudge([])).toBeNull();
  });

  it("returns null when every call succeeded", () => {
    const calls = [
      call({ id: "a", name: "read_file", args: { path: "src/a.ts" }, status: "done" }),
      call({ id: "b", name: "run_command", args: { command: "npm test" }, status: "done" }),
    ];
    expect(buildCompletionIntegrityNudge(calls)).toBeNull();
  });

  it("lists unresolved failures with tool, path and error", () => {
    const calls = [failedCall("c1", "run_command", "src/a.ts", "exit code 1")];
    const nudge = buildCompletionIntegrityNudge(calls);
    expect(nudge).not.toBeNull();
    expect(nudge!).toContain("- run_command(src/a.ts): exit code 1");
    expect(nudge!).toContain("Address them or acknowledge them before completing");
  });

  it("falls back to the command when args use command instead of path", () => {
    const calls = [failedCall("c1", "run_command", undefined, "exit code 2")];
    const nudge = buildCompletionIntegrityNudge([
      { ...calls[0], args: { command: "npm run build" } },
    ]);
    expect(nudge).not.toBeNull();
    expect(nudge!).toContain("- run_command(npm run build): exit code 2");
  });

  it("returns null when the failure was retried successfully later (same tool + path)", () => {
    const calls = [
      failedCall("c1", "read_file", "src/a.ts"),
      call({ id: "c2", name: "read_file", args: { path: "src/a.ts" }, status: "done" }),
    ];
    expect(buildCompletionIntegrityNudge(calls)).toBeNull();
  });

  it("still nudges when the retry was attempted but failed again", () => {
    const calls = [failedCall("c1", "read_file", "src/a.ts"), failedCall("c2", "read_file", "src/a.ts")];
    const nudge = buildCompletionIntegrityNudge(calls);
    expect(nudge).not.toBeNull();
    expect(nudge!).toContain("src/a.ts");
  });

  it("excludes permission-denied calls", () => {
    const calls = [failedCall("c1", "write_file", "src/a.ts")];
    const denied = new Set(["c1"]);
    expect(buildCompletionIntegrityNudge(calls, denied)).toBeNull();
  });

  it("caps the failure list at 5 entries", () => {
    const calls = Array.from({ length: 8 }, (_, i) =>
      failedCall(`c${i}`, `tool_${i}`, `path_${i}`),
    );
    const nudge = buildCompletionIntegrityNudge(calls)!;
    const listed = nudge.split("\n").filter((l) => l.startsWith("- "));
    expect(listed).toHaveLength(5);
  });

  it("is deterministic for the same input", () => {
    const calls = [failedCall("c1", "run_command", "src/a.ts")];
    expect(buildCompletionIntegrityNudge(calls)).toBe(buildCompletionIntegrityNudge(calls));
  });

  it("nudges when modified workspace files lack post-edit diagnostics or test verification", () => {
    const calls = [
      call({ id: "e1", name: "edit_file", args: { path: "src/app.ts" }, status: "done", result: { path: "src/app.ts" } }),
    ];
    const nudge = buildCompletionIntegrityNudge(calls);
    expect(nudge).not.toBeNull();
    expect(nudge!).toContain("Modified files have not been verified after the last edit");
    expect(nudge!).toContain("- src/app.ts");
  });

  it("returns null after modified files are verified by clean lsp_diagnostics or passing run_command", () => {
    const callsWithDiag = [
      call({ id: "e1", name: "edit_file", args: { path: "src/app.ts" }, status: "done", result: { path: "src/app.ts" } }),
      call({ id: "d1", name: "lsp_diagnostics", args: { path: "src/app.ts" }, status: "done", result: { diagnostics: [] } }),
    ];
    expect(buildCompletionIntegrityNudge(callsWithDiag)).toBeNull();

    const callsWithCmd = [
      call({ id: "e1", name: "write_file", args: { path: "src/app.ts" }, status: "done", result: { path: "src/app.ts" } }),
      call({ id: "r1", name: "run_command", args: { command: "npm test" }, status: "done" }),
    ];
    expect(buildCompletionIntegrityNudge(callsWithCmd)).toBeNull();
  });

  it("nudges when post-edit lsp_diagnostics reports errors on modified files", () => {
    const calls = [
      call({ id: "e1", name: "edit_file", args: { path: "src/app.ts" }, status: "done", result: { path: "src/app.ts" } }),
      call({
        id: "d1",
        name: "lsp_diagnostics",
        args: { path: "src/app.ts" },
        status: "done",
        result: { diagnostics: [{ path: "src/app.ts", line: 12, severity: "error", message: "Type 'string' is not assignable" }] },
      }),
    ];
    const nudge = buildCompletionIntegrityNudge(calls);
    expect(nudge).not.toBeNull();
    expect(nudge!).toContain("Post-edit diagnostics reported errors");
    expect(nudge!).toContain("src/app.ts:12");
  });

  it("does not require post-edit verification for artifact files", () => {
    const calls = [
      call({ id: "w1", name: "write_file", args: { path: "artifacts/plan.md" }, status: "done", result: { isArtifact: true, path: "artifacts/plan.md" } }),
    ];
    expect(buildCompletionIntegrityNudge(calls)).toBeNull();
  });
});

describe("streamOpenAICompatible - Responses API deduplication", () => {
  it("does not duplicate text when both response.output_text.delta and response.output_text.done arrive", async () => {
    const sseChunks = [
      'data: {"type":"response.output_text.delta","output_index":0,"delta":"Hey — quick tour of what I can do."}\n\n',
      'data: {"type":"response.output_text.done","output_index":0,"text":"Hey — quick tour of what I can do."}\n\n',
      'data: [DONE]\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of sseChunks) {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        controller.close();
      },
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );

    try {
      const chunks: Array<{ type: string; text?: string }> = [];
      for await (const chunk of streamOpenAICompatible(
        "https://opencode.ai/zen/v1",
        "test-key",
        "muse-spark-1.3-contributor-free",
        [{ role: "user", content: "hi" }],
      )) {
        chunks.push(chunk as any);
      }

      const contentChunks = chunks.filter((c) => c.type === "content");
      const fullText = contentChunks.map((c) => c.text).join("");
      expect(fullText).toBe("Hey — quick tour of what I can do.");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("still yields full text on response.output_text.done when no deltas were emitted (collapsed gateway)", async () => {
    const sseChunks = [
      'data: {"type":"response.output_text.done","output_index":0,"text":"Collapsed full text greeting."}\n\n',
      'data: [DONE]\n\n',
    ];

    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of sseChunks) {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        controller.close();
      },
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );

    try {
      const chunks: Array<{ type: string; text?: string }> = [];
      for await (const chunk of streamOpenAICompatible(
        "https://opencode.ai/zen/v1",
        "test-key",
        "muse-spark-1.3-contributor-free",
        [{ role: "user", content: "hi" }],
      )) {
        chunks.push(chunk as any);
      }

      const contentChunks = chunks.filter((c) => c.type === "content");
      const fullText = contentChunks.map((c) => c.text).join("");
      expect(fullText).toBe("Collapsed full text greeting.");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("passes Copilot initiator and vision headers when configured", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'));
        controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    try {
      for await (const _ of streamOpenAICompatible(
        "https://api.individual.githubcopilot.com",
        "jwt-tok",
        "gpt-4o",
        [{ role: "user", content: "hi" }],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "github-copilot",
        "sess-1",
        { initiator: "agent", hasVision: true },
      )) {
        // drain
      }
      const headers = fetchSpy.mock.calls[0]?.[1]?.headers as Record<string, string>;
      expect(headers["X-Initiator"]).toBe("agent");
      expect(headers["Copilot-Vision-Request"]).toBe("true");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("streamAnthropic native compaction", () => {
  it("requests the compaction beta, parses the compaction block, and keeps tool handling intact", async () => {
    const sseChunks = [
      'data: {"type":"message_start","message":{"usage":{"input_tokens":60000,"output_tokens":0}}}\n\n',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"compaction"}}\n\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"compaction_delta","content":"## Objective\\n- compacted"}}\n\n',
      'data: {"type":"content_block_stop","index":0}\n\n',
      'data: {"type":"message_stop"}\n\n',
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of sseChunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );

    try {
      const chunks: Array<{ type: string; text?: string }> = [];
      for await (const chunk of streamAnthropic(
        "https://api.anthropic.com",
        "sk-test",
        "claude-sonnet-5-5",
        "sys",
        [{ role: "user", content: "hi" }],
        undefined,
        undefined,
        undefined,
        1024,
        undefined,
        undefined,
        undefined,
        { trigger: 55_000, pauseAfter: true },
      )) {
        chunks.push(chunk as { type: string; text?: string });
      }

      const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body ?? "{}"));
      expect(body.context_management).toEqual({
        edits: [{ type: "compact_20260112", trigger: 55_000, pause_after_compaction: true }],
      });
      const headers = fetchSpy.mock.calls[0]?.[1]?.headers as Record<string, string>;
      expect(headers["anthropic-beta"]).toContain("compact-2026-01-12");
      expect(chunks.find((c) => c.type === "native_compaction")).toEqual({
        type: "native_compaction",
        text: "## Objective\n- compacted",
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("maps stop_reason max_tokens to a length finish (and passes others through)", async () => {
    const runWithStopReason = async (stopReason: string) => {
      const sseChunks = [
        'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":0}}}\n\n',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
        'data: {"type":"content_block_stop","index":0}\n\n',
        `data: {"type":"message_delta","delta":{"stop_reason":"${stopReason}"},"usage":{"output_tokens":50}}\n\n`,
        'data: {"type":"message_stop"}\n\n',
      ];
      const stream = new ReadableStream({
        start(controller) {
          for (const chunk of sseChunks) controller.enqueue(new TextEncoder().encode(chunk));
          controller.close();
        },
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
      );
      try {
        const chunks: Array<{ type: string; reason?: string }> = [];
        for await (const chunk of streamAnthropic(
          "https://api.anthropic.com",
          "sk-test",
          "claude-sonnet-5-5",
          "sys",
          [{ role: "user", content: "hi" }],
        )) {
          chunks.push(chunk as { type: string; reason?: string });
        }
        return chunks;
      } finally {
        fetchSpy.mockRestore();
      }
    };

    const truncated = await runWithStopReason("max_tokens");
    expect(truncated.find((c) => c.type === "finish")).toEqual({ type: "finish", reason: "length" });

    const complete = await runWithStopReason("end_turn");
    expect(complete.find((c) => c.type === "finish")).toEqual({ type: "finish", reason: "end_turn" });
  });

  it("marks the final history block ephemeral so the prefix is cached", async () => {
    const sseChunks = [
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of sseChunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );

    try {
      for await (const chunk of streamAnthropic(
        "https://api.anthropic.com",
        "sk-test",
        "claude-sonnet-5-5",
        "sys",
        [
          { role: "user", content: "first question" },
          { role: "assistant", content: "first answer" },
          { role: "user", content: "follow up" },
        ],
      )) {
        void chunk;
      }
      const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body ?? "{}")) as {
        system?: Array<{ cache_control?: { type?: string } }>;
        messages?: Array<{ role: string; content?: unknown }>;
      };
      // System breakpoint intact, and the final block carries the prefix breakpoint.
      expect(body.system?.[0]?.cache_control?.type).toBe("ephemeral");
      const last = body.messages?.[body.messages.length - 1];
      expect(Array.isArray(last?.content)).toBe(true);
      const blocks = last?.content as Array<{ type?: string; cache_control?: { type?: string } }>;
      expect(blocks[blocks.length - 1]?.cache_control?.type).toBe("ephemeral");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("streamOpenAICompatible tool-call accumulation (Gemini quirks)", () => {
  const run = async (frames: string[]) => {
    const stream = new ReadableStream({
      start(controller) {
        for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
        controller.close();
      },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    try {
      const chunks: any[] = [];
      for await (const chunk of streamOpenAICompatible(
        "https://generativelanguage.googleapis.com/v1beta/openai/",
        "key",
        "gemini-3-pro",
        [{ role: "user", content: "read a.ts" }],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "gemini",
      )) {
        chunks.push(chunk);
      }
      return chunks;
    } finally {
      fetchSpy.mockRestore();
    }
  };

  it("stringifies object arguments instead of producing [object Object]", async () => {
    const chunks = await run([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"read_file","arguments":{"path":"a.ts"}}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const calls = chunks.find((c) => c.type === "tool_calls")?.calls;
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0].arguments)).toEqual({ path: "a.ts" });
  });

  it("synthesizes an id when the gateway omits one", async () => {
    const chunks = await run([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const calls = chunks.find((c) => c.type === "tool_calls")?.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0].id).toMatch(/^call_/);
  });

  it("dedupes repeated ids for parallel calls in one response", async () => {
    const chunks = await run([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_x","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}},{"index":1,"id":"call_x","function":{"name":"read_file","arguments":"{\\"path\\":\\"b.ts\\"}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const calls = chunks.find((c) => c.type === "tool_calls")?.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0].id).not.toBe(calls[1].id);
  });

  it("merges index-less continuations of one call but separates different ids", async () => {    const chunks = await run([
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_a","function":{"name":"read_file","arguments":"{\\"pa"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_a","function":{"arguments":"th\\":\\"a.ts\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_b","function":{"name":"read_file","arguments":"{\\"path\\":\\"b.ts\\"}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const calls = chunks.find((c) => c.type === "tool_calls")?.calls;
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[0].arguments)).toEqual({ path: "a.ts" });
    expect(JSON.parse(calls[1].arguments)).toEqual({ path: "b.ts" });
  });
});

describe("applyCompactionWindow - Chronological Placement and Context Retention", () => {
  it("returns rows verbatim when no compaction summary exists", () => {
    const rows = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ];
    expect(applyCompactionWindow(rows)).toEqual(rows);
  });

  it("preserves task anchor, summary, and recent user prompt when summary is at turn boundary", () => {
    const rows = [
      { role: "user", content: "Build a web dashboard" }, // anchor
      { role: "assistant", content: "Working on it" },
      { role: "user", content: "Make it dark mode" },
      { role: "assistant", content: "Dark mode added" },
      { role: "user", content: "continue" }, // active user prompt
      { role: "user", content: '<context_summary compacted="true">\nSummary of past actions\n</context_summary>' }, // summary placed after continue
      { role: "assistant", content: "" }, // streaming assistant placeholder
    ];

    const result = applyCompactionWindow(rows);
    expect(result).toHaveLength(4);
    expect(result[0].content).toBe("Build a web dashboard");
    expect(result[1].content).toContain("<context_summary");
    expect(result[2].content).toBe("continue");
    expect(result[3].role).toBe("assistant");
  });

  it("handles multi-turn conversation following an earlier compaction", () => {
    const rows = [
      { role: "user", content: "Root goal" },
      { role: "user", content: '<context_summary compacted="true">\nOld summary\n</context_summary>' },
      { role: "user", content: "New question 1" },
      { role: "assistant", content: "Answer 1" },
      { role: "user", content: "New question 2" },
      { role: "assistant", content: "Answer 2" },
    ];

    const result = applyCompactionWindow(rows);
    expect(result[0].content).toBe("Root goal");
    expect(result[1].content).toContain("<context_summary");
    expect(result[2].content).toBe("New question 1");
    expect(result[result.length - 1].content).toBe("Answer 2");
  });
});

describe("planCompactionCut — shared manual/auto planning", () => {
  const sized = (id: string, role: string, content: string, tokens: number) =>
    ({ id, role, content, tokens }) as never;

  it("keeps the marker in the window, excludes it from dropped, and anchors on its text", () => {
    const rows = [
      sized("a", "user", "Root goal", 10),
      sized("m", "user", '<context_summary compacted="true">\nPrior summary\n</context_summary>', 50),
      sized("u2", "user", "step two", 10),
      sized("a2", "assistant", "reply two", 10),
      sized("u3", "user", "step three", 10),
      sized("a3", "assistant", "reply three", 10),
    ];
    const window = applyCompactionWindow(rows as never);
    const plan = planCompactionCut(window as never[], 40, {
      tailTurns: 2,
      estimate: (m: never) => (m as { tokens: number }).tokens,
    });
    expect(plan.previousSummary).toBe("Prior summary");
    // Dropped head never re-summarizes the marker itself.
    expect(plan.droppedMsgs.some((m: never) => (m as { id: string }).id === "m")).toBe(false);
    expect(plan.droppedMsgs.map((m: never) => (m as { id: string }).id)).toContain("a");
    expect(plan.cutIndex).toBeGreaterThan(1);
    expect(plan.tokensBefore).toBeGreaterThan(0);
  });

  it("compactionPrefixKey is stable for the same prefix and changes with the head", () => {
    const w = [{ id: "a" }, { id: "m" }, { id: "u2" }, { id: "a2" }];
    expect(compactionPrefixKey(w, 2)).toMatch(/^2:a:m:u2:2:/);
    expect(compactionPrefixKey(w, 2)).toBe(compactionPrefixKey(w, 2));
    expect(compactionPrefixKey([{ id: "x" }, ...w.slice(1)], 2)).not.toBe(compactionPrefixKey(w, 2));
    expect(compactionPrefixKey(w, 3)).not.toBe(compactionPrefixKey(w, 2));
    // Interior dropped-id edits (same boundaries) must also change the key.
    const interiorEdited = [{ id: "a" }, { id: "OTHER" }, { id: "u2" }, { id: "a2" }];
    expect(compactionPrefixKey(interiorEdited, 2)).not.toBe(compactionPrefixKey(w, 2));
  });
});

describe("executeChat background command teardown drain & wake", () => {
  it("drains background command that finished after final loop check, reconciles DB card, and triggers wake", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const workspaceMod = await import("@/lib/workspace");
    const subagentQueue = await import("@/lib/ai/subagent-queue");
    const subagentDelivery = await import("@/lib/ai/subagent-delivery");
    const { executeChat } = await import("@/lib/ai/executor");

    const uid = `u-td-${Date.now()}`;
    const convId = `conv-td-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "Test", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Teardown test", mode: "agent" },
    });
    await db.message.create({
      data: {
        conversationId: convId,
        role: "assistant",
        content: "Started dev server",
        toolCalls: JSON.stringify([
          {
            id: "tc-bg-1",
            name: "run_command",
            status: "running",
            result: {
              status: "running",
              running: true,
              commandId: `${uid}:${convId}:exec_td`,
              command: "npm run build",
            },
          },
        ]),
      },
    });

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "openai",
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1",
      row: {
        id: "pk-td",
        userId: uid,
        provider: "openai",
        encryptedKey: "enc",
        baseUrl: null,
        models: null,
        isActive: true,
      } as never,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/chat/completions") || url.includes("/responses")) {
        const sse = new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"choices":[{"delta":{"content":"All set."}}]}\n\ndata: [DONE]\n\n',
              ),
            );
            controller.close();
          },
        });
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response("{}", { status: 404 });
    });

    let activeRunDropped = false;
    let commandConsumed = false;
    vi.spyOn(workspaceMod, "isBackgroundCommandAlive").mockImplementation(() => !activeRunDropped);
    vi.spyOn(subagentQueue, "unregisterActiveRun").mockImplementation(() => {
      activeRunDropped = true;
    });
    vi.spyOn(workspaceMod, "getCompletedCommand").mockImplementation(() => {
      if (activeRunDropped && !commandConsumed) {
        return {
          command: "npm run build",
          stdout: "Build succeeded",
          stderr: "",
          exitCode: 0,
          completedAt: Date.now(),
          execId: "exec_td",
        };
      }
      return null;
    });
    vi.spyOn(workspaceMod, "acknowledgeCompletedCommand").mockImplementation(() => {
      commandConsumed = true;
    });
    subagentDelivery.clearAllWakeGrants(uid, convId);

    const events: Array<{ type: string; [k: string]: unknown }> = [];
    try {
      await executeChat({
        user: { id: uid, email: `${uid}@example.com`, name: "Test", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "check status",
          provider: "openai",
          model: "gpt-4o",
        },
        emit: (e) => events.push(e as { type: string; [k: string]: unknown }),
      });

      expect(commandConsumed).toBe(true);
      expect(subagentDelivery.hasPendingWakeGrant(uid, convId)).toBe(true);
      expect(events).toContainEqual(
      expect.objectContaining({
        type: "background_command_update",
        conversationId: convId,
        commandId: `${uid}:${convId}:exec_td`,
        status: "completed",
        exitCode: 0,
      }),
    );

      const msgs = await db.message.findMany({ where: { conversationId: convId } });
      expect(msgs.some((m) => m.role === "user" && m.content.includes("[Background command completed:"))).toBe(true);
      const prevAsst = msgs.find((m) => m.role === "assistant" && m.content === "Started dev server");
      const parsedTcs = JSON.parse(prevAsst!.toolCalls!) as Array<Record<string, unknown>>;
      expect(parsedTcs[0].status).toBe("done");
      expect((parsedTcs[0].result as { status: string; running: boolean }).status).toBe("completed");
      expect((parsedTcs[0].result as { running: boolean }).running).toBe(false);
    } finally {
      subagentDelivery.clearAllWakeGrants(uid, convId);
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });
});

describe("testProvider github-copilot pre-resolved & token exchange", () => {
  it("skips Copilot token re-exchange when preResolved is true and exchanges OAuth token when false", async () => {
    const { testProvider } = await import("@/lib/ai/executor");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(
          JSON.stringify({
            token: "tid=exchanged-jwt",
            expires_at: Math.floor(Date.now() / 1000) + 1800,
            endpoints: { api: "https://api.individual.githubcopilot.com" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://api.individual.githubcopilot.com/models") {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 404 });
    });

    try {
      const preResolvedRes = await testProvider(
        "github-copilot",
        "tid=session-jwt",
        "https://api.individual.githubcopilot.com",
        "gpt-4o",
        { preResolved: true },
      );
      expect(preResolvedRes.ok).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]?.[0])).toBe("https://api.individual.githubcopilot.com/models");

      fetchSpy.mockClear();
      const rawOAuthRes = await testProvider("github-copilot", "gho_test_oauth_token", undefined, "gpt-4o");
      expect(rawOAuthRes.ok).toBe(true);
      expect(fetchSpy.mock.calls.some((c) => String(c[0]).includes("/copilot_internal/v2/token"))).toBe(true);
      expect(fetchSpy.mock.calls.some((c) => String(c[0]) === "https://api.individual.githubcopilot.com/models")).toBe(true);
    } finally {
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });
});

describe("executeChat multimodal retry fallback and cachedByok proactive refresh", () => {
  it("drops screenshot tool images and Copilot-Vision-Request header after 415 vision rejection and refreshes expiring cachedByok", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const permissionsMod = await import("@/lib/permissions");
    const toolsMod = await import("@/lib/ai/tools");
    const { executeChat } = await import("@/lib/ai/executor");

    vi.spyOn(permissionsMod, "getPermissions").mockResolvedValue({
      rules: [{ action: "browser.use", mode: "allow" }],
      autoAllowReadonly: true,
    });

    const uid = `u-vis-${Date.now()}`;
    const convId = `conv-vis-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "Vision", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Vision fallback", mode: "agent" },
    });

    const resolveSpy = vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "github-copilot",
      apiKey: "jwt-initial",
      baseUrl: "https://api.individual.githubcopilot.com",
      expiresAt: Date.now() + 30_000, // within 120s proactive refresh window
      row: {
        id: "pk-vis",
        userId: uid,
        provider: "github-copilot",
        encryptedKey: "enc",
        baseUrl: null,
        models: JSON.stringify([{ id: "gpt-4o", enabled: true }]),
        isActive: true,
      } as never,
    });

    const runToolSpy = vi.spyOn(toolsMod, "runTool").mockResolvedValue({
      ok: true,
      result: {
        dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      },
    });

    const seenVisionHeaders: Array<string | undefined> = [];
    const seenToolImagePayloads: boolean[] = [];
    let chatCall = 0;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("/chat/completions") && !url.includes("/responses")) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      chatCall++;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenVisionHeaders.push(headers["Copilot-Vision-Request"]);
      const bodyStr = typeof init?.body === "string" ? init.body : "";
      seenToolImagePayloads.push(bodyStr.includes("image_url"));

      if (chatCall === 1) {
        const sse = new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc-shot-1","type":"function","function":{"name":"browser_screenshot","arguments":"{}"}}]}}]}\n\n',
              ),
            );
            controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (chatCall === 2) {
        return new Response(JSON.stringify({ error: { message: "image payload rejected" } }), {
          status: 415,
          headers: { "content-type": "application/json" },
        });
      }
      const sse = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Recovered text-only."}}]}\n\n'));
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    });

    const events: Array<{ type: string; [k: string]: unknown }> = [];
    try {
      await executeChat({
        user: { id: uid, email: `${uid}@example.com`, name: "Vision", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "take a screenshot",
          provider: "github-copilot",
          model: "gpt-4o",
          thinkingLevel: "off",
        },
        emit: (e) => events.push(e as { type: string; [k: string]: unknown }),
      });

      expect(chatCall).toBe(3);
      // Iteration 1 (no image), Iteration 2 attempt 1 (has screenshot image -> 400), Iteration 2 attempt 2 (fallback text-only)
      expect(seenVisionHeaders).toEqual([undefined, "true", undefined]);
      expect(seenToolImagePayloads).toEqual([false, true, false]);
      expect(events.some((e) => e.type === "delta" && e.content === "Recovered text-only.")).toBe(true);
      // cachedByok had expiresAt within 120s, so iteration 2 proactively re-resolved auth
      expect(resolveSpy).toHaveBeenCalledTimes(2);
    } finally {
      runToolSpy.mockRestore();
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("omits inline image attachment notice when browser_screenshot exceeds 5 MB", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const permissionsMod = await import("@/lib/permissions");
    const toolsMod = await import("@/lib/ai/tools");
    const { executeChat } = await import("@/lib/ai/executor");

    vi.spyOn(permissionsMod, "getPermissions").mockResolvedValue({
      rules: [{ action: "browser.use", mode: "allow" }],
      autoAllowReadonly: true,
    });

    const uid = `u-bigshot-${Date.now()}`;
    const convId = `conv-bigshot-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "BigShot", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Big screenshot", mode: "agent" },
    });

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "openai",
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1",
      row: {
        id: "pk-bigshot",
        userId: uid,
        provider: "openai",
        encryptedKey: "enc",
        baseUrl: null,
        models: JSON.stringify([{ id: "gpt-4o", enabled: true }]),
        isActive: true,
      } as never,
    });

    const oversizedBase64 = "A".repeat(7_000_000); // ~5.25 MB decoded
    const runToolSpy = vi.spyOn(toolsMod, "runTool").mockResolvedValue({
      ok: true,
      result: {
        dataUrl: `data:image/png;base64,${oversizedBase64}`,
      },
    });

    let callNum = 0;
    let secondReqBody = "";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("/chat/completions") && !url.includes("/responses")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      callNum++;
      if (callNum === 1) {
        const sse = new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc-big-1","type":"function","function":{"name":"browser_screenshot","arguments":"{}"}}]}}]}\n\n',
              ),
            );
            controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      secondReqBody = typeof init?.body === "string" ? init.body : "";
      const sse = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Done."}}]}\n\n'));
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    });

    try {
      await executeChat({
        user: { id: uid, email: `${uid}@example.com`, name: "BigShot", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "take large screenshot",
          provider: "openai",
          model: "gpt-4o",
          thinkingLevel: "off",
        },
        emit: () => {},
      });

      const msgs = await db.message.findMany({ where: { conversationId: convId, role: "tool" } });
      expect(msgs).toHaveLength(1);
      expect(msgs[0]?.content).toContain("Captured browser screenshot (image/png");
      expect(msgs[0]?.content).not.toContain("Attached inline as image for visual inspection.");
      expect(secondReqBody).not.toContain("image_url");
    } finally {
      runToolSpy.mockRestore();
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });
});

describe("executeChat unified browser.use session approval & thinking-only recovery", () => {
  it("approves browser.use once via allow decision and skips re-prompting for subsequent browser calls in the session", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const toolsMod = await import("@/lib/ai/tools");
    const permissionsMod = await import("@/lib/permissions");
    const promptMod = await import("@/lib/permissions-prompt");
    const { executeChat, clearConversationCache } = await import("@/lib/ai/executor");

    const uid = `u-brw-${Date.now()}`;
    const convId = `conv-brw-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "BrowserUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Browser session perm", mode: "agent" },
    });

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "openai",
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1",
      row: {
        id: "pk-brw",
        userId: uid,
        provider: "openai",
        encryptedKey: "enc",
        baseUrl: null,
        models: JSON.stringify([{ id: "gpt-4o", enabled: true }]),
        isActive: true,
      } as never,
    });
    vi.spyOn(permissionsMod, "getPermissions").mockResolvedValue({
      rules: [{ action: "browser.use", mode: "ask" }],
      autoAllowReadonly: true,
    });

    const runToolSpy = vi.spyOn(toolsMod, "runTool").mockResolvedValue({
      ok: true,
      result: { snapshot: "@e1 button" },
    });

    let chatCall = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("/chat/completions") && !url.includes("/responses")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      chatCall++;
      const ssePayload =
        chatCall === 1
          ? 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc-b1","type":"function","function":{"name":"browser_open","arguments":"{\\"url\\":\\"https://example.com\\"}"}},{"index":1,"id":"tc-b2","type":"function","function":{"name":"browser_click","arguments":"{\\"ref\\":\\"@e1\\"}"}}]}}]}\n\ndata: [DONE]\n\n'
          : 'data: {"choices":[{"delta":{"content":"Clicked."}}]}\n\ndata: [DONE]\n\n';
      const sse = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(ssePayload));
          controller.close();
        },
      });
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    });

    const permissionEvents: Array<{ approvalId?: string; action?: string }> = [];
    try {
      await executeChat({
        user: { id: uid, email: `${uid}@example.com`, name: "BrowserUser", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "open example.com and click button",
          provider: "openai",
          model: "gpt-4o",
          thinkingLevel: "off",
        },
        emit: (e) => {
          if (e.type === "tool_call_permission") {
            permissionEvents.push({ approvalId: e.approvalId, action: e.action });
            if (e.approvalId) {
              promptMod.resolvePendingApproval(uid, e.approvalId, "allow");
            }
          }
        },
      });

      // One "allow" decision on browser.use covers both browser_open and browser_click.
      expect(permissionEvents).toHaveLength(1);
      expect(permissionEvents[0]?.action).toBe("browser.use");
      expect(runToolSpy).toHaveBeenCalledTimes(2);
    } finally {
      clearConversationCache(convId);
      runToolSpy.mockRestore();
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("enforces browser.use ask/allow/deny even on loopback localhost URLs and clears session grants on setPermissions", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const toolsMod = await import("@/lib/ai/tools");
    const permissionsMod = await import("@/lib/permissions");
    const promptMod = await import("@/lib/permissions-prompt");
    const { executeChat, clearConversationCache } = await import("@/lib/ai/executor");

    const uid = `u-brw-loop-${Date.now()}`;
    const convId = `conv-brw-loop-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "LoopbackUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Browser loopback perm", mode: "agent" },
    });

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "openai",
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1",
      row: {
        id: "pk-brw-loop",
        userId: uid,
        provider: "openai",
        encryptedKey: "enc",
        baseUrl: null,
        models: JSON.stringify([{ id: "gpt-4o", enabled: true }]),
        isActive: true,
      } as never,
    });

    const runToolSpy = vi.spyOn(toolsMod, "runTool").mockResolvedValue({
      ok: true,
      result: { snapshot: "@e1 button" },
    });

    const makeOpenAiFetch = () => {
      let chatCall = 0;
      return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes("/chat/completions") && !url.includes("/responses")) {
          return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        chatCall++;
        const ssePayload =
          chatCall === 1
            ? 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc-l1","type":"function","function":{"name":"browser_open","arguments":"{\\"url\\":\\"http://localhost:3000\\"}"}},{"index":1,"id":"tc-l2","type":"function","function":{"name":"browser_click","arguments":"{\\"ref\\":\\"@e1\\"}"}}]}}]}\n\ndata: [DONE]\n\n'
            : 'data: {"choices":[{"delta":{"content":"Done."}}]}\n\ndata: [DONE]\n\n';
        const sse = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(ssePayload));
            controller.close();
          },
        });
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      });
    };

    try {
      // 1) "ask": localhost:3000 MUST prompt and block when denied.
      await permissionsMod.setPermissions(uid, {
        rules: [{ action: "browser.use", mode: "ask" }],
        autoAllowReadonly: true,
      });
      let fetchSpy = makeOpenAiFetch();
      const deniedPrompts: string[] = [];
      await executeChat({
        user: { id: uid, email: `${uid}@example.com` as any, name: "LoopbackUser", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "open localhost",
          provider: "openai",
          model: "gpt-4o",
          thinkingLevel: "off",
        },
        emit: (e) => {
          if (e.type === "tool_call_permission" && e.approvalId) {
            deniedPrompts.push(e.action ?? "");
            promptMod.resolvePendingApproval(uid, e.approvalId, "deny");
          }
        },
      });
      fetchSpy.mockRestore();
      expect(deniedPrompts).toEqual(["browser.use", "browser.use"]);
      expect(runToolSpy).not.toHaveBeenCalled();

      // 2) "ask" approved once, then reset to "ask" via setPermissions -> prompts again.
      fetchSpy = makeOpenAiFetch();
      const approvedOncePrompts: string[] = [];
      await executeChat({
        user: { id: uid, email: `${uid}@example.com` as any, name: "LoopbackUser", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "open localhost again",
          provider: "openai",
          model: "gpt-4o",
          thinkingLevel: "off",
        },
        emit: (e) => {
          if (e.type === "tool_call_permission" && e.approvalId) {
            approvedOncePrompts.push(e.action ?? "");
            promptMod.resolvePendingApproval(uid, e.approvalId, "allow");
          }
        },
      });
      fetchSpy.mockRestore();
      expect(approvedOncePrompts).toEqual(["browser.use"]);
      expect(runToolSpy).toHaveBeenCalledTimes(2);

      runToolSpy.mockClear();
      await permissionsMod.setPermissions(uid, {
        rules: [{ action: "browser.use", mode: "ask" }],
        autoAllowReadonly: true,
      });
      fetchSpy = makeOpenAiFetch();
      const rePromptAfterSave: string[] = [];
      await executeChat({
        user: { id: uid, email: `${uid}@example.com` as any, name: "LoopbackUser", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "open localhost after saving ask",
          provider: "openai",
          model: "gpt-4o",
          thinkingLevel: "off",
        },
        emit: (e) => {
          if (e.type === "tool_call_permission" && e.approvalId) {
            rePromptAfterSave.push(e.action ?? "");
            promptMod.resolvePendingApproval(uid, e.approvalId, "deny");
          }
        },
      });
      fetchSpy.mockRestore();
      expect(rePromptAfterSave).toEqual(["browser.use", "browser.use"]);
      expect(runToolSpy).not.toHaveBeenCalled();

      // 3) "allow": executes without prompting.
      await permissionsMod.setPermissions(uid, {
        rules: [{ action: "browser.use", mode: "allow" }],
        autoAllowReadonly: true,
      });
      fetchSpy = makeOpenAiFetch();
      const allowPrompts: string[] = [];
      await executeChat({
        user: { id: uid, email: `${uid}@example.com` as any, name: "LoopbackUser", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "open localhost with allow",
          provider: "openai",
          model: "gpt-4o",
          thinkingLevel: "off",
        },
        emit: (e) => {
          if (e.type === "tool_call_permission") allowPrompts.push(e.action ?? "");
        },
      });
      fetchSpy.mockRestore();
      expect(allowPrompts).toHaveLength(0);
      expect(runToolSpy).toHaveBeenCalledTimes(2);

      // 4) "deny": blocks without prompting or running tools.
      runToolSpy.mockClear();
      await permissionsMod.setPermissions(uid, {
        rules: [{ action: "browser.use", mode: "deny" }],
        autoAllowReadonly: true,
      });
      fetchSpy = makeOpenAiFetch();
      const denyPrompts: string[] = [];
      await executeChat({
        user: { id: uid, email: `${uid}@example.com` as any, name: "LoopbackUser", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "open localhost with deny",
          provider: "openai",
          model: "gpt-4o",
          thinkingLevel: "off",
        },
        emit: (e) => {
          if (e.type === "tool_call_permission") denyPrompts.push(e.action ?? "");
        },
      });
      fetchSpy.mockRestore();
      expect(denyPrompts).toHaveLength(0);
      expect(runToolSpy).not.toHaveBeenCalled();
    } finally {
      clearConversationCache(convId);
      runToolSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("nudges once instead of dumping thinking-only output into prose and steps default down to low on retry", async () => {
    const { db } = await import("@/lib/db");
    const providerAuth = await import("@/lib/ai/provider-auth");
    const { executeChat } = await import("@/lib/ai/executor");

    const uid = `u-thk-${Date.now()}`;
    const convId = `conv-thk-${Date.now()}`;
    await db.user.create({
      data: { id: uid, email: `${uid}@example.com` as any, name: "ThinkUser", role: "user" },
    });
    await db.conversation.create({
      data: { id: convId, userId: uid, title: "Thinking recovery", mode: "chat" },
    });

    vi.spyOn(providerAuth, "resolveProviderAuth").mockResolvedValue({
      provider: "openai",
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1",
      row: {
        id: "pk-thk",
        userId: uid,
        provider: "openai",
        encryptedKey: "enc",
        baseUrl: null,
        models: JSON.stringify([
          {
            id: "o4-mini",
            enabled: true,
            thinkingLevel: "default",
            reasoning: { supportedEfforts: ["low", "medium", "high"], defaultEnabled: true },
          },
        ]),
        isActive: true,
      } as never,
    });

    let callNum = 0;
    const seenEfforts: Array<unknown> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("/chat/completions") && !url.includes("/responses")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      callNum++;
      const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      seenEfforts.push(parsedBody.reasoning_effort);
      const ssePayload =
        callNum === 1
          ? 'data: {"choices":[{"delta":{"reasoning_content":"Internal planning step..."}}]}\n\ndata: [DONE]\n\n'
          : 'data: {"choices":[{"delta":{"content":"Clean final answer."}}]}\n\ndata: [DONE]\n\n';
      const sse = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(ssePayload));
          controller.close();
        },
      });
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    });

    const deltas: string[] = [];
    try {
      await executeChat({
        user: { id: uid, email: `${uid}@example.com`, name: "ThinkUser", role: "user" } as any,
        req: {
          conversationId: convId,
          message: "explain briefly",
          provider: "openai",
          model: "o4-mini",
          mode: "chat",
        },
        emit: (e) => {
          if (e.type === "delta" && typeof e.content === "string") deltas.push(e.content);
        },
      });

      expect(callNum).toBe(2);
      expect(seenEfforts).toEqual([undefined, "low"]);
      expect(deltas.join("")).toBe("Clean final answer.");
    } finally {
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });
});

describe("BufferedToolCallStream real-time delta isolation", () => {
  it("streams HTML, JSX, and TypeScript generic angle-brackets immediately without buffering", () => {
    const buf = new BufferedToolCallStream(true);
    expect(buf.push("<div>Hello ")).toBe("<div>Hello ");
    expect(buf.push("Array<string> and <details>open</details></div>")).toBe(
      "Array<string> and <details>open</details></div>",
    );
    expect(buf.flush()).toBe("");
  });

  it("holds genuine tool_call fences and known XML tool tags until closed while preserving surrounding prose", () => {
    const buf = new BufferedToolCallStream(true);
    const out1 = buf.push("Checking file now. ```tool");
    const out2 = buf.push('_call\n{"tool":"read_file","args":{"path":"a.ts"}}\n``` Done!');
    const out3 = buf.push(" <read_file><path>b.ts</path></read_file> All good.");
    const tail = buf.flush();

    expect(out1 + out2 + out3 + tail).toBe("Checking file now.  Done!  All good.");
    expect(buf.getFullText()).toContain('{"tool":"read_file"');
    expect(buf.getFullText()).toContain("<read_file>");
  });

  it("flushes unclosed tool-like starter tails cleanly on EOF", () => {
    const buf = new BufferedToolCallStream(true);
    const out = buf.push("Answer prefix ```tool");
    expect(out).toBe("Answer prefix ");
    expect(buf.flush()).toBe("```tool");
  });
});

describe("streamOpenAICompatible local streaming, split think tags, and EOF flush", () => {
  it("splits <think> blocks across arbitrary token boundaries, flushes EOF data without trailing newline, and sends stream_options locally", async () => {
    let seenBody: Record<string, unknown> | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      seenBody = JSON.parse(String(init?.body ?? "{}"));
      const chunks = [
        'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"nk>plan "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"step</th"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"ink>Hello world"}}]}\n\n',
        // Intentional EOF frame without trailing \n\n
        'data: {"choices":[{"delta":{"content":"!"}}],"usage":{"prompt_tokens":42,"completion_tokens":7}}',
      ];
      const sse = new ReadableStream({
        start(controller) {
          for (const c of chunks) {
            controller.enqueue(new TextEncoder().encode(c));
          }
          controller.close();
        },
      });
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    });

    try {
      const yielded = [];
      for await (const chunk of streamOpenAICompatible(
        "http://127.0.0.1:1234/v1",
        "lm-studio",
        "qwen2.5-coder:14b",
        [{ role: "user", content: "hi" }],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "lmstudio",
      )) {
        yielded.push(chunk);
      }

      expect(seenBody?.stream_options).toEqual({ include_usage: true });
      const thinking = yielded.filter((c) => c.type === "thinking").map((c) => c.text).join("");
      const content = yielded.filter((c) => c.type === "content").map((c) => c.text).join("");
      const usage = yielded.find((c) => c.type === "usage");
      expect(thinking).toBe("plan step");
      expect(content).toBe("Hello world!");
      expect(usage).toEqual({
        type: "usage",
        usage: { promptTokens: 42, completionTokens: 7 },
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("streamOllamaNative /api/chat NDJSON & num_ctx & 404 fallback", () => {
  it("sends options.num_ctx to /api/chat, streams NDJSON thinking/content/tool_calls/usage, and falls back on 404", async () => {
    const seenUrls: string[] = [];
    let seenNativeBody: Record<string, unknown> | undefined;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);

      if (url === "http://127.0.0.1:11434/api/chat") {
        seenNativeBody = JSON.parse(String(init?.body ?? "{}"));
        const lines = [
          JSON.stringify({ message: { role: "assistant", thinking: "Check context" }, done: false }) + "\n",
          JSON.stringify({ message: { role: "assistant", content: "Hi " }, done: false }) + "\n",
          JSON.stringify({ message: { role: "assistant", content: "there!" }, done: false }) + "\n",
          JSON.stringify({
            message: {
              role: "assistant",
              tool_calls: [{ function: { name: "read_file", arguments: { path: "README.md" } } }],
            },
            done: true,
            done_reason: "tool_calls",
            prompt_eval_count: 512,
            eval_count: 19,
          }),
        ];
        const stream = new ReadableStream({
          start(controller) {
            for (const line of lines) controller.enqueue(new TextEncoder().encode(line));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
      }

      if (url === "http://127.0.0.1:11499/api/chat") {
        return new Response("Not Found", { status: 404 });
      }
      if (url === "http://127.0.0.1:11499/v1/chat/completions") {
        const sse = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"Fallback OK"}}]}\n\n'));
            controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      const nativeChunks = [];
      for await (const chunk of streamOllamaNative(
        "http://127.0.0.1:11434/v1",
        "ollama",
        "qwen3:8b",
        [{ role: "user", content: "read readme" }],
        0.1,
        undefined,
        undefined,
        undefined,
        1024,
        "ollama",
        undefined,
        { numCtx: 32768 },
      )) {
        nativeChunks.push(chunk);
      }

      expect(seenUrls).toContain("http://127.0.0.1:11434/api/chat");
      expect((seenNativeBody?.options as Record<string, unknown>)?.num_ctx).toBe(32768);
      expect(nativeChunks.filter((c) => c.type === "thinking").map((c) => c.text).join("")).toBe("Check context");
      expect(nativeChunks.filter((c) => c.type === "content").map((c) => c.text).join("")).toBe("Hi there!");
      expect(nativeChunks.find((c) => c.type === "tool_calls")?.calls).toEqual([
        {
          id: expect.stringMatching(/^call_/),
          name: "read_file",
          arguments: '{"path":"README.md"}',
        },
      ]);
      expect(nativeChunks.find((c) => c.type === "usage")?.usage).toEqual({
        promptTokens: 512,
        completionTokens: 19,
      });

      // Fallback on 404 to OpenAI-compatible /v1/chat/completions
      const fallbackChunks = [];
      for await (const chunk of streamOllamaNative(
        "http://127.0.0.1:11499/v1",
        "ollama",
        "qwen3:8b",
        [{ role: "user", content: "hi" }],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "ollama",
      )) {
        fallbackChunks.push(chunk);
      }
      expect(seenUrls).toContain("http://127.0.0.1:11499/api/chat");
      expect(seenUrls).toContain("http://127.0.0.1:11499/v1/chat/completions");
      expect(fallbackChunks.filter((c) => c.type === "content").map((c) => c.text).join("")).toBe("Fallback OK");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("replays assistant thinking and tool_name in native /api/chat history", async () => {
    let seenNativeBody: Record<string, any> | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      seenNativeBody = JSON.parse(String(init?.body ?? "{}"));
      const line =
        JSON.stringify({ message: { role: "assistant", content: "Done" }, done: true }) + "\n";
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(line));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "application/x-ndjson" } },
      );
    });
    try {
      for await (const _chunk of streamOllamaNative(
        "http://127.0.0.1:11434/v1",
        "ollama",
        "gpt-oss:20b",
        [
          { role: "user", content: "check weather" },
          {
            role: "assistant",
            content: "",
            reasoning_content: "Use weather tool",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "get_weather", arguments: "{}" },
              },
            ],
          },
          { role: "tool", content: "sunny", tool_call_id: "call_1" },
          { role: "user", content: "thanks" },
        ],
        undefined,
        undefined,
        undefined,
        undefined,
        256,
        "ollama",
      )) {
        /* drain */
      }

      expect(seenNativeBody?.messages).toEqual([
        { role: "user", content: "check weather" },
        {
          role: "assistant",
          content: "",
          thinking: "Use weather tool",
          tool_calls: [{ function: { name: "get_weather", arguments: {} } }],
        },
        { role: "tool", content: "sunny", tool_name: "get_weather" },
        { role: "user", content: "thanks" },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("image rejection preserves tools", () => {
  const sampleTools = [
    {
      type: "function" as const,
      function: {
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    },
  ];
  const sampleImageMessages = [
    {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "What is this?" },
        { type: "image_url" as const, image_url: { url: "data:image/png;base64,AA==" } },
      ],
    },
  ];

  it("streamOpenAICompatible does not strip tools on 400 image rejection", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ error: { message: "This model does not support image input." } }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
    );
    try {
      const chunks: unknown[] = [];
      await expect(async () => {
        for await (const c of streamOpenAICompatible(
          "https://api.example.com/v1",
          "sk-test",
          "text-only-model",
          sampleImageMessages,
          undefined,
          undefined,
          undefined,
          sampleTools,
          undefined,
          "openai",
        )) {
          chunks.push(c);
        }
      }).rejects.toThrow(/400/);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(chunks).not.toContainEqual({ type: "tools_rejected" });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("streamOllamaNative does not strip tools on 400 image rejection", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "model does not support vision" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );
    try {
      const chunks: unknown[] = [];
      await expect(async () => {
        for await (const c of streamOllamaNative(
          "http://127.0.0.1:11498/v1",
          "ollama",
          "llama3:8b",
          sampleImageMessages,
          undefined,
          undefined,
          undefined,
          sampleTools,
          undefined,
          "ollama",
        )) {
          chunks.push(c);
        }
      }).rejects.toThrow(/400/);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(chunks).not.toContainEqual({ type: "tools_rejected" });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("streamAnthropic does not strip tools on 400 image media_type rejection", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ error: { type: "invalid_request_error", message: "Invalid media_type for image" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
    );
    try {
      const imageData = new Map([["att-1", { mediaType: "image/png", base64: "AA==" }]]);
      const history = [
        {
          id: "m1",
          role: "user",
          content: "Inspect this",
          attachments: JSON.stringify([{ id: "att-1", name: "a.png", type: "image/png", size: 1 }]),
        },
      ] as any;
      const chunks: unknown[] = [];
      await expect(async () => {
        for await (const c of streamAnthropic(
          "https://api.anthropic.com",
          "sk-ant-test",
          "claude-3-5-sonnet-20241022",
          "system",
          history,
          undefined,
          undefined,
          [{ name: "read_file", description: "Read", input_schema: { type: "object", properties: {} } }],
          undefined,
          undefined,
          imageData,
        )) {
          chunks.push(c);
        }
      }).rejects.toThrow(/400/);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(chunks).not.toContainEqual({ type: "tools_rejected" });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});