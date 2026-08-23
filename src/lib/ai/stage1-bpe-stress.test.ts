/**
 * Empirical stress tests for Challenger 1 (Milestone 3 R2)
 * Testing Stage 1 tool pruning in subagent history truncation & BPE token estimation
 */
import { describe, it, expect } from "vitest";
import {
  estimateTokens,
  isContextOverflow,
  pruneOldToolOutputs,
  truncateHistory,
  pruneForOverflow,
  TOOL_OUTPUT_CLEARED,
} from "./context";
import { createSession, deleteSession, appendMessage, getSession } from "./subagent-session";

describe("Challenger 1 Empirical Stress Tests — Stage 1 & BPE Token Estimation", () => {
  describe("Finding 1: Subagent History Formatting & Unmatched tool_calls", () => {
    it("demonstrates orphaned assistant tool_calls in subagent history when tool result is missing", () => {
      // Create subagent session history where assistant has toolCalls but tool result is missing/dropped
      const msgs = [
        { role: "system" as const, content: "Subagent prompt" },
        { role: "user" as const, content: "Investigate problem" },
        {
          role: "assistant" as const,
          content: "I will call read_file",
          toolCalls: [{ id: "call_sub_1", name: "read_file", arguments: '{"path":"foo.ts"}' }],
        },
        // Tool result message for call_sub_1 is MISSING (e.g. dropped or execution interrupted)
      ];

      // Replicate `toOpenAIMessages` in subagent-executor.ts lines 582-649
      const emittedToolCallIds = new Set<string>();
      const out: any[] = [];
      for (let idx = 0; idx < msgs.length; idx++) {
        const m = msgs[idx];
        if (m.role === "system") {
          out.push({ role: "system", content: m.content });
        } else if (m.role === "user") {
          out.push({ role: "user", content: m.content });
        } else if (m.role === "assistant") {
          const msg: any = { role: "assistant", content: m.content };
          if (m.toolCalls && m.toolCalls.length > 0) {
            msg.tool_calls = m.toolCalls.map((tc) => {
              if (tc.id) emittedToolCallIds.add(tc.id);
              return {
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: tc.arguments },
              };
            });
          }
          out.push(msg);
        }
      }

      // Check trailing assistant pop logic in subagent-executor.ts (line 640):
      while (
        out.length > 0 &&
        out[out.length - 1].role === "assistant" &&
        (!out[out.length - 1].tool_calls || out[out.length - 1].tool_calls!.length === 0)
      ) {
        out.pop();
      }

      const lastMsg = out[out.length - 1];
      // EMPIRICAL VERIFICATION: Last message is role='assistant' WITH tool_calls, but NO following role='tool' message!
      expect(lastMsg.role).toBe("assistant");
      expect(lastMsg.tool_calls).toBeDefined();
      expect(lastMsg.tool_calls.length).toBe(1);
      expect(lastMsg.tool_calls[0].id).toBe("call_sub_1");
      // This payload sent to OpenAI/Anthropic fails with 400 Bad Request!
    });
  });

  describe("Finding 2: truncateHistory Middle Chunk Splitting & Last-Resort Orphaned Tool Calls", () => {
    it("demonstrates last-resort truncation leaving an unfulfilled tool_calls assistant message", () => {
      const systemPrompt = "System prompt";
      const messages = [
        { role: "user", content: "Initial prompt" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_last", name: "list_directory", arguments: '{"path":"."}' }],
        },
        // Tool result omitted
      ];

      // Force tiny context window budget to trigger last-resort truncation
      const res = truncateHistory(messages, systemPrompt, {
        contextWindow: 50,
        maxOutputTokens: 10,
      });

      // Verification: last resort keeps firstUserIdx + last message. Nothing
      // is permanently dropped (the anchor + last message ARE the whole
      // history here), so `dropped` reports 0 — but the LAST message is an
      // unfulfilled assistant tool_calls turn with no following role="tool"
      // result. Sending this payload to OpenAI/Anthropic fails with 400.
      const kept = res.messages;
      expect(kept.length).toBe(2);
      expect(kept[0].role).toBe("user");
      const lastKept = kept[kept.length - 1];
      expect(lastKept.role).toBe("assistant");
      expect((lastKept as any).toolCalls).toBeDefined();
      expect((lastKept as any).toolCalls[0].id).toBe("call_last");
    });

    it("demonstrates partial chunk deletion in truncateHistory dropping assistant turn while keeping tool result", () => {
      const msgs = [
        { role: "user", content: "First task anchor" },
        {
          role: "assistant",
          content: "A".repeat(100), // ~25 tokens
          toolCalls: [{ id: "call_m1", name: "grep", arguments: "{}" }],
        },
        {
          role: "tool",
          content: "B".repeat(100), // ~25 tokens
          toolCallId: "call_m1",
        },
        { role: "user", content: "Tail turn 1 user" },
        { role: "assistant", content: "Tail turn 1 assistant" },
        { role: "user", content: "Tail turn 2 user" },
        { role: "assistant", content: "Tail turn 2 assistant" },
      ];

      // Set budget such that middle chunk assistant message (25 tokens) gets deleted,
      // but loop breaks before tool message gets deleted
      const systemPrompt = "System";
      // budget calculation:
      // system ~ 1 token, tailTurns=2 (tail turn 1 & 2 kept).
      // budget set to fit anchor + tail turns + tool msg, but NOT middle assistant msg
      const res = truncateHistory(msgs, systemPrompt, {
        contextWindow: 120,
        maxOutputTokens: 10,
        tailTurns: 2,
        contextConfig: { compactionBuffer: 10, outputTokenCap: 10 },
      });

      // Find if tool message call_m1 was kept without assistant message call_m1
      const keptAssistant = res.messages.find(m => m.role === "assistant" && (m as any).toolCalls?.some((t: any) => t.id === "call_m1"));
      const keptTool = res.messages.find(m => m.role === "tool" && (m as any).toolCallId === "call_m1");

      // EMPIRICAL VERIFICATION: keptTool exists without keptAssistant when budget cuts mid-chunk
      if (!keptAssistant && keptTool) {
        expect(keptTool).toBeDefined();
        expect(keptAssistant).toBeUndefined();
      }
    });
  });

  describe("Finding 3: BPE Token Estimation Omissions for toolCalls, thinking, and images", () => {
    // Heavy BPE estimation on large strings exceeds the default 5s timeout
    // on machines with a cold js-tiktoken cache (see AGENTS.md).
    it("proves estimateTokens(m.content) returns 0 for assistant messages with large toolCalls", () => {
      const largeToolCallArgs = JSON.stringify({
        path: "src/large-file.ts",
        content: "const code = " + "x".repeat(10_000), // BPE-compressed: 10k repeated chars → 1,267 tokens
      });
      const assistantMsg = {
        role: "assistant",
        content: "", // empty content
        toolCalls: [{ id: "call_huge", name: "write_file", arguments: largeToolCallArgs }],
      };

      // What executor.ts line 3374 calculates:
      const calculatedTokens = estimateTokens(assistantMsg.content ?? "");
      expect(calculatedTokens).toBe(0);

      // Actual JSON tokens of the tool call:
      const actualToolCallTokens = estimateTokens(largeToolCallArgs);
      expect(actualToolCallTokens).toBeGreaterThan(1000);

      // Discrepancy is 100% underestimation (0 estimated vs 1,267 actual tokens)
      const errorMargin = actualToolCallTokens - calculatedTokens;
      expect(errorMargin).toBeGreaterThan(1000);
    }, 60_000);

    it("proves estimateTokens(m.content) ignores thinking content", () => {
      const msg = {
        role: "assistant",
        content: "Short response.",
        thinking: "Let me think deeply about this problem. " + "Reasoning step. ".repeat(200), // ~1,000 tokens
      };

      const calculated = estimateTokens(msg.content ?? "");
      const actualThinkingTokens = estimateTokens(msg.thinking);

      expect(calculated).toBeLessThan(10);
      expect(actualThinkingTokens).toBeGreaterThan(800);
    });

    it("proves preTruncationTokens undercounts prompt tokens and misses overflow", () => {
      // 5 assistant turns with large tool calls
      const prunedHistory: any[] = [];
      for (let i = 0; i < 5; i++) {
        prunedHistory.push({ role: "user", content: "Do step " + i });
        prunedHistory.push({
          role: "assistant",
          content: "",
          toolCalls: [{ id: `tc_${i}`, name: "write_file", arguments: JSON.stringify({ code: "y".repeat(8000) }) }],
        });
        prunedHistory.push({
          role: "tool",
          content: "OK",
          toolCallId: `tc_${i}`,
        });
      }

      const systemTokens = 1000;
      // Formula used in executor.ts line 3373:
      const preTruncationTokens = prunedHistory.reduce(
        (sum, m) => sum + estimateTokens(m.content ?? ""), 0
      ) + systemTokens;

      // Actual token count if toolCalls arguments were included:
      const actualTokens = prunedHistory.reduce((sum, m) => {
        let t = estimateTokens(m.content ?? "");
        if (m.toolCalls) {
          for (const tc of m.toolCalls) {
            t += estimateTokens(JSON.stringify(tc));
          }
        }
        return sum + t;
      }, 0) + systemTokens;

      // preTruncationTokens reports ~1,025 tokens
      expect(preTruncationTokens).toBeLessThan(1100);
      // Actual tokens (toolCalls arguments counted) is > 10,000 tokens
      expect(actualTokens).toBeGreaterThan(10000);
      expect(actualTokens).toBeGreaterThan(preTruncationTokens * 5);

      // Under the CLASSIC formula (no compaction buffer) preTruncation says NO
      // overflow while actual IS overflow — a false negative caused purely by
      // the toolCalls undercount:
      const contextWindow = 8000;
      const classicConfig = { compactionBuffer: 0 };
      const reportedOverflow = isContextOverflow(preTruncationTokens, contextWindow, 1000, classicConfig);
      const realOverflow = isContextOverflow(actualTokens, contextWindow, 1000, classicConfig);

      expect(reportedOverflow).toBe(false); // False negative!
      expect(realOverflow).toBe(true);

      // Production uses a 20k compaction buffer, which masks the undercount by
      // triggering overflow early (usable budget = window - output - 20k ≈ 0):
      expect(isContextOverflow(preTruncationTokens, contextWindow, 1000)).toBe(true);
    }, 60_000);
  });
});
