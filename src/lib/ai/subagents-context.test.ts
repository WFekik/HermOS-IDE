import { describe, it, expect, afterEach } from "vitest";
import { createSession, updateSession, deleteSession } from "./subagent-session";
import { getSubagent } from "./subagents";

describe("subagent context telemetry DTO", () => {
  const ids: string[] = [];

  afterEach(() => {
    for (const id of ids.splice(0)) deleteSession("user-ctx", id);
  });

  it("exposes the worker's context window, usage and compaction count", () => {
    const session = createSession("user-ctx", "conv-ctx", {
      name: "Worker",
      task: "Do work",
      systemPrompt: "sys",
      allowedTools: ["read_file"],
      provider: "openai",
      model: "gpt-4o",
    });
    ids.push(session.id);

    updateSession(session.id, {
      contextWindow: 200_000,
      maxInputTokens: 150_000,
      lastPromptTokens: 42_000,
      lastPromptTokensEstimated: false,
      totalMeasuredUsage: {
        promptTokens: 42_000,
        completionTokens: 900,
        cacheReadTokens: 10,
        cacheWriteTokens: 5,
      },
      compactionCount: 1,
    });

    expect(getSubagent("user-ctx", session.id)).toMatchObject({
      contextWindow: 200_000,
      maxInputTokens: 150_000,
      promptTokens: 42_000,
      promptTokensEstimated: false,
      completionTokens: 900,
      cacheReads: 10,
      cacheWrites: 5,
      compactionCount: 1,
    });
  });
});
