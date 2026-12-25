import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildReport, compactSubagentHistory, toOpenAIMessages } from "./subagent-executor";
import type { SubagentSessionMessage } from "./subagent-session";
import { extractCompactionSummary } from "./context";
import { DEFAULT_SECURITY_SETTINGS } from "@/lib/security-types";

const mocks = vi.hoisted(() => ({
  runStreamingCompaction: vi.fn(),
}));

vi.mock("./context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./context")>();
  return {
    ...actual,
    runStreamingCompaction: (...args: unknown[]) => mocks.runStreamingCompaction(...args),
  };
});

const BYOK = { baseUrl: "https://api.openai.com/v1", apiKey: "test-key", model: "gpt-4o" };

function toolTurn(index: number): SubagentSessionMessage[] {
  return [
    {
      role: "assistant",
      content: `Inspecting file ${index}`,
      toolCalls: [
        { id: `tc-${index}`, name: "read_file", arguments: JSON.stringify({ path: `src/file-${index}.ts` }) },
      ],
    },
    {
      role: "tool",
      toolCallId: `tc-${index}`,
      content: `export const value${index} = ${index}; // ${"detail ".repeat(40)}`,
    },
  ];
}

describe("compactSubagentHistory", () => {
  beforeEach(() => {
    mocks.runStreamingCompaction.mockReset();
    mocks.runStreamingCompaction.mockImplementation(async () => ({
      compactionId: "cmp-test",
      summaryText: "Anchored summary of earlier work",
      tokensBefore: 1000,
      tokensAfter: 20,
      usedFallback: false,
    }));
  });

  it("folds older turns into a summary while keeping the task anchor and recent turns", async () => {
    const messages: SubagentSessionMessage[] = [
      { role: "user", content: "Audit every file and report the findings" },
    ];
    for (let i = 0; i < 14; i++) messages.push(...toolTurn(i));

    const result = await compactSubagentHistory({
      messages,
      systemTokens: 100,
      provider: "openai",
      model: "gpt-4o",
      byok: BYOK,
      maxPromptTokens: 2_000,
      contextWindow: 32_000,
      signal: new AbortController().signal,
      securitySettings: DEFAULT_SECURITY_SETTINGS,
    });

    expect(result).not.toBeNull();
    const compacted = result!.messages;
    expect(compacted.length).toBeLessThan(messages.length);
    expect(compacted[0]).toEqual(messages[0]);
    expect(compacted[1].role).toBe("user");
    expect(compacted[1].content).toContain('<context_summary compacted="true">');
    expect(compacted[1].content).toContain("Anchored summary of earlier work");
    // The newest tool result survives verbatim so the worker keeps its place.
    expect(compacted[compacted.length - 1].content).toContain("value13");
    // Older turns were summarized, not silently dropped without a trace.
    const summarized = mocks.runStreamingCompaction.mock.calls[0][0];
    expect(summarized.messages.length).toBeGreaterThanOrEqual(2);
    expect(summarized.messages[0].content).toContain("Audit every file");
    expect(summarized.contextWindow).toBe(32_000);
    expect(result!.promptTokens).toBeGreaterThan(0);
  });

  it("anchors incremental compactions on the previous summary without duplicating it", async () => {
    const messages: SubagentSessionMessage[] = [
      { role: "user", content: "Audit every file" },
      {
        role: "user",
        content: '<context_summary compacted="true">\nEarlier summary\n</context_summary>',
      },
    ];
    for (let i = 0; i < 14; i++) messages.push(...toolTurn(i));

    const result = await compactSubagentHistory({
      messages,
      systemTokens: 100,
      provider: "openai",
      model: "gpt-4o",
      byok: BYOK,
      maxPromptTokens: 2_000,
      signal: new AbortController().signal,
      securitySettings: DEFAULT_SECURITY_SETTINGS,
    });

    expect(result).not.toBeNull();
    const summarized = mocks.runStreamingCompaction.mock.calls[0][0];
    expect(summarized.previousSummary).toBe("Earlier summary");
    const markers = result!.messages.filter((m) => m.content.includes("<context_summary"));
    expect(markers).toHaveLength(1);
    expect(markers[0].content).toContain("Anchored summary of earlier work");
  });

  it("preserves the runtime system entry for subsequent OpenAI requests", async () => {
    const messages: SubagentSessionMessage[] = [
      { role: "system", content: "Worker instructions" },
      { role: "user", content: "Audit every file" },
    ];
    for (let i = 0; i < 14; i++) messages.push(...toolTurn(i));

    const result = await compactSubagentHistory({
      messages,
      systemTokens: 100,
      provider: "openai",
      model: "gpt-4o",
      byok: BYOK,
      maxPromptTokens: 2_000,
      signal: new AbortController().signal,
      securitySettings: DEFAULT_SECURITY_SETTINGS,
    });

    expect(result).not.toBeNull();
    expect(result!.messages[0]).toEqual(messages[0]);
    expect(result!.messages[1]).toEqual(messages[1]);
    expect(result!.messages.filter((m) => m.role === "system")).toHaveLength(1);
    expect(toOpenAIMessages(result!.messages, "Scrubbed worker instructions")[0]).toEqual({
      role: "system",
      content: "Scrubbed worker instructions",
    });
  });

  it("compacts older turns when the newest tool result exceeds the preserve budget", async () => {
    const messages: SubagentSessionMessage[] = [
      { role: "system", content: "Worker instructions" },
      { role: "user", content: "Audit every file" },
    ];
    for (let i = 0; i < 8; i++) messages.push(...toolTurn(i));
    const oversizedResult = "x".repeat(4_000);
    messages.push(
      {
        role: "assistant",
        content: "Reading the final oversized file",
        toolCalls: [
          { id: "tc-overflow", name: "read_file", arguments: JSON.stringify({ path: "src/large.ts" }) },
        ],
      },
      { role: "tool", toolCallId: "tc-overflow", content: oversizedResult },
    );

    const result = await compactSubagentHistory({
      messages,
      systemTokens: 100,
      provider: "openai",
      model: "gpt-4o",
      byok: BYOK,
      maxPromptTokens: 2_000,
      signal: new AbortController().signal,
      securitySettings: DEFAULT_SECURITY_SETTINGS,
    });

    expect(result).not.toBeNull();
    expect(result!.messages.length).toBeLessThan(messages.length);
    expect(result!.messages[0]).toEqual(messages[0]);
    expect(result!.messages[1]).toEqual(messages[1]);
    expect(result!.messages[result!.messages.length - 2]).toEqual(messages[messages.length - 2]);
    expect(result!.messages[result!.messages.length - 1].content).toBe(oversizedResult);
    const summarized = mocks.runStreamingCompaction.mock.calls[0][0];
    expect(summarized.messages.some((m: SubagentSessionMessage) => m.content.includes("value0"))).toBe(true);
    expect(summarized.messages.some((m: SubagentSessionMessage) => m.content === oversizedResult)).toBe(false);
  });

  it("converts epoch-ms createdAt to Dates for the compaction transcript", async () => {
    const when = new Date(2026, 0, 5, 9, 7).getTime();
    const messages: SubagentSessionMessage[] = [
      { role: "user", content: "Audit every file", createdAt: when },
    ];
    for (let i = 0; i < 14; i++) {
      messages.push(...toolTurn(i).map((m) => ({ ...m, createdAt: when })));
    }

    const result = await compactSubagentHistory({
      messages,
      systemTokens: 100,
      provider: "openai",
      model: "gpt-4o",
      byok: BYOK,
      maxPromptTokens: 2_000,
      signal: new AbortController().signal,
      securitySettings: DEFAULT_SECURITY_SETTINGS,
    });

    expect(result).not.toBeNull();
    const summarized = mocks.runStreamingCompaction.mock.calls[0][0];
    const stamped = summarized.messages.find((m: SubagentSessionMessage) => m.createdAt !== undefined);
    expect(stamped?.createdAt).toBeInstanceOf(Date);
    expect((stamped!.createdAt as Date).getTime()).toBe(when);
  });

  it("returns null when there is not enough history to compact", async () => {
    const result = await compactSubagentHistory({
      messages: [
        { role: "user", content: "Do the thing" },
        { role: "assistant", content: "Done" },
      ],
      systemTokens: 100,
      provider: "openai",
      model: "gpt-4o",
      byok: BYOK,
      maxPromptTokens: 2_000,
      signal: new AbortController().signal,
      securitySettings: DEFAULT_SECURITY_SETTINGS,
    });

    expect(result).toBeNull();
    expect(mocks.runStreamingCompaction).not.toHaveBeenCalled();
  });

  it("keeps read-then-edited file state in a hidden retained block under the summary", async () => {
    const fileContent = "export const feature = 1;\n";
    const editedContent = "export const feature = 42;\n";
    const messages: SubagentSessionMessage[] = [
      { role: "user", content: "Read src/feature.ts then bump the constant" },
      // Read of the file (summarized away).
      {
        role: "assistant",
        content: "Reading",
        toolCalls: [{ id: "tc-read", name: "read_file", arguments: JSON.stringify({ path: "src/feature.ts" }) }],
      },
      {
        role: "tool",
        toolCallId: "tc-read",
        content: JSON.stringify({
          path: "src/feature.ts",
          content: fileContent,
          lines: 1,
          totalLines: 1,
          startLine: 1,
          endLine: 1,
          truncated: false,
        }),
      },
      // Edit of the same file - the post-edit content must win.
      {
        role: "assistant",
        content: "Editing",
        toolCalls: [
          {
            id: "tc-edit",
            name: "edit_file",
            arguments: JSON.stringify({ path: "src/feature.ts", find: "feature = 1", replace: "feature = 42" }),
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "tc-edit",
        content: JSON.stringify({ path: "src/feature.ts", occurrences: 1, newContent: editedContent }),
      },
      // Filler turns so the cut covers the work rows.
      ...Array.from({ length: 12 }, (_, i) => toolTurn(100 + i)).flat(),
    ];

    const result = await compactSubagentHistory({
      messages,
      systemTokens: 100,
      provider: "openai",
      model: "gpt-4o",
      byok: BYOK,
      maxPromptTokens: 2_000,
      signal: new AbortController().signal,
      securitySettings: DEFAULT_SECURITY_SETTINGS,
    });

    expect(result).not.toBeNull();
    const marker = result!.messages.find((m) => m.content.includes("<context_summary"));
    expect(marker?.content).toContain("Anchored summary of earlier work");
    expect(marker?.content).toContain("<retained_files>");
    expect(marker?.content).toContain("src/feature.ts");
    expect(marker?.content).toContain(editedContent);
    expect(marker?.content).not.toContain("feature = 1;\n");
    // The retained block is invisible to the summary extraction used by UI.
    expect(extractCompactionSummary(marker!.content)).not.toContain("retained_files");
  });

  it("does not duplicate file state already visible in the preserved tail", async () => {
    const tailContent = "export const tailFile = true;\n";
    const messages: SubagentSessionMessage[] = [
      { role: "user", content: "Audit the repo" },
      // Old read - summarized away, must be retained.
      {
        role: "assistant",
        content: "Reading old file",
        toolCalls: [{ id: "tc-old", name: "read_file", arguments: JSON.stringify({ path: "src/old.ts" }) }],
      },
      {
        role: "tool",
        toolCallId: "tc-old",
        content: JSON.stringify({ path: "src/old.ts", content: "export const old = 1;\n", lines: 1, totalLines: 1, truncated: false }),
      },
      ...Array.from({ length: 12 }, (_, i) => toolTurn(200 + i)).flat(),
      // Tail read - stays verbatim in the preserved turns.
      {
        role: "assistant",
        content: "Reading tail file",
        toolCalls: [{ id: "tc-tail", name: "read_file", arguments: JSON.stringify({ path: "src/tail.ts" }) }],
      },
      {
        role: "tool",
        toolCallId: "tc-tail",
        content: JSON.stringify({ path: "src/tail.ts", content: tailContent, lines: 1, totalLines: 1, truncated: false }),
      },
    ];

    const result = await compactSubagentHistory({
      messages,
      systemTokens: 100,
      provider: "openai",
      model: "gpt-4o",
      byok: BYOK,
      maxPromptTokens: 2_000,
      signal: new AbortController().signal,
      securitySettings: DEFAULT_SECURITY_SETTINGS,
    });

    expect(result).not.toBeNull();
    const marker = result!.messages.find((m) => m.content.includes("<context_summary"));
    expect(marker?.content).toContain("src/old.ts");
    expect(marker?.content).not.toContain("src/tail.ts");
    // The tail keeps its verbatim read.
    expect(result!.messages[result!.messages.length - 1].content).toContain("tailFile");
  });
});

describe("compactSubagentHistory accounting", () => {
  it("never sends the system entry to the summarizer", async () => {
    const messages: SubagentSessionMessage[] = [
      { role: "system", content: "Worker instructions" },
      { role: "user", content: "Audit every file" },
    ];
    for (let i = 0; i < 14; i++) messages.push(...toolTurn(i));

    const result = await compactSubagentHistory({
      messages,
      systemTokens: 100,
      provider: "openai",
      model: "gpt-4o",
      byok: BYOK,
      maxPromptTokens: 2_000,
      signal: new AbortController().signal,
      securitySettings: DEFAULT_SECURITY_SETTINGS,
    });
    expect(result).not.toBeNull();
    const summarized = mocks.runStreamingCompaction.mock.calls[0][0];
    expect(summarized.messages.every((m: SubagentSessionMessage) => m.role !== "system")).toBe(true);
  });

  it("honors tailTurns when splitting the boundary turn", async () => {
    const stepTurn = (i: number, withUser: boolean): SubagentSessionMessage[] => [
      ...(withUser ? [{ role: "user" as const, content: `step ${i} ` + "word ".repeat(20) }] : []),
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: `tc-${i}`, name: "read_file", arguments: JSON.stringify({ path: `f${i}` }) }],
      },
      { role: "tool", toolCallId: `tc-${i}`, content: "detail ".repeat(30) },
    ];
    const build = (): SubagentSessionMessage[] => [
      { role: "user", content: "task" },
      ...stepTurn(1, true),
      ...stepTurn(2, true),
      ...stepTurn(3, true),
    ];
    const run = async (tailTurns: number) => {
      mocks.runStreamingCompaction.mockClear();
      await compactSubagentHistory({
        messages: build(),
        systemTokens: 100,
        provider: "openai",
        model: "gpt-4o",
        byok: BYOK,
        maxPromptTokens: 576,
        signal: new AbortController().signal,
        securitySettings: DEFAULT_SECURITY_SETTINGS,
        tailTurns,
      });
      return (mocks.runStreamingCompaction.mock.calls[0][0] as { messages: unknown[] }).messages.length;
    };

    const droppedTail1 = await run(1);
    const droppedTail2 = await run(2);
    // Guarantee of 2 turns lets the boundary turn split — less gets summarized.
    expect(droppedTail2).toBeLessThan(droppedTail1);
  });
});

describe("buildReport", () => {
  const asSession = (messages: SubagentSessionMessage[], extra: Record<string, unknown> = {}) =>
    ({
      messages,
      model: "gpt-4o",
      contextWindow: 8192,
      ...extra,
    }) as never;

  it("concatenates length-continuation segments into the conclusion", () => {
    const session = asSession([
      { role: "user", content: "Write the report" },
      { role: "assistant", content: "PART_ONE of the findings." },
      {
        role: "user",
        content:
          "Your previous response was cut off because it exceeded the output limit. Continue exactly from where you stopped — do not repeat anything you already said.",
      },
      { role: "assistant", content: "PART_TWO concludes it." },
    ]);
    const { report } = buildReport(session);
    expect(report.conclusion).toContain("PART_ONE");
    expect(report.conclusion).toContain("PART_TWO");
  });

  it("bounds findings to a share of the report budget with a remainder marker", () => {
    const messages: SubagentSessionMessage[] = [{ role: "user", content: "Audit" }];
    for (let i = 0; i < 8; i++) {
      messages.push(
        {
          role: "assistant",
          content: `checking ${i}`,
          toolCalls: [{ id: `tc-${i}`, name: "read_file", arguments: JSON.stringify({ path: `src/f${i}.ts` }) }],
        },
        { role: "tool", toolCallId: `tc-${i}`, content: "ok result details ".repeat(20) },
      );
    }
    messages.push({ role: "assistant", content: "All done." });
    const { report } = buildReport(asSession(messages));
    expect(report.findings.length).toBeLessThan(8);
    expect(report.findings[report.findings.length - 1]?.evidence).toContain("more findings");
  });

  it("unknown window: conclusion uncapped but summary bounded as a share of it", () => {
    const longFinal = "x".repeat(5000);
    const session = asSession([{ role: "user", content: "task" }, { role: "assistant", content: longFinal }], {
      contextWindow: undefined,
      model: "mystery-model-zzz",
    });
    const { report } = buildReport(session);
    expect(report.conclusion).toBe(longFinal);
    expect(report.summary.length).toBeLessThan(longFinal.length);
    expect(report.summary.length).toBeLessThanOrEqual(Math.floor(longFinal.length * 0.05));
  });
});

describe("toOpenAIMessages timestamps", () => {
  const when = new Date(2026, 0, 5, 9, 7).getTime();

  it("prefixes stamped user and tool turns with their local time", () => {
    const out = toOpenAIMessages([
      { role: "user", content: "Audit the repo", createdAt: when },
      {
        role: "assistant",
        content: "Reading now",
        toolCalls: [{ id: "tc-1", name: "read_file", arguments: "{}" }],
      },
      { role: "tool", toolCallId: "tc-1", content: "file body", createdAt: when },
    ]);
    const userMsg = out.find((m) => m.role === "user");
    const toolMsg = out.find((m) => m.role === "tool");
    expect(userMsg?.content).toBe("[2026-01-05 09:07] Audit the repo");
    expect(toolMsg?.content).toBe("[2026-01-05 09:07] file body");
  });

  it("leaves unstamped legacy messages untouched", () => {
    const out = toOpenAIMessages([{ role: "user", content: "Legacy turn" }]);
    expect(out[0].content).toBe("Legacy turn");
  });

  it("never double-stamps compaction summaries", () => {
    const summary = '<context_summary compacted="true">\n## Objective\n- x\n</context_summary>';
    const out = toOpenAIMessages([{ role: "user", content: summary, createdAt: when }]);
    expect(out[0].content).toBe(summary);
  });
});
