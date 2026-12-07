import { describe, it, expect, vi, beforeEach } from "vitest";
import { compactSubagentHistory, toOpenAIMessages } from "./subagent-executor";
import type { SubagentSessionMessage } from "./subagent-session";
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
});
