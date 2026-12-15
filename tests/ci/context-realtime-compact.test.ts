import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  computeContextBudget,
  estimateMessageTokens,
  fitCompactionPrompt,
  planCompactionCut,
  runStreamingCompaction,
  shouldTriggerCompaction,
} from "@/lib/ai/context";

const executorSrc = fs.readFileSync(
  path.resolve(__dirname, "..", "..", "src", "lib", "ai", "executor.ts"),
  "utf-8",
);

describe("Realtime auto-compact trigger integrity", () => {
  it("re-checks the compaction threshold right after measured usage lands", () => {
    // The live usage emit inside the measured-usage block is the anchor —
    // uniquely identified by its estimated-flag field.
    const usageAnchor = executorSrc.indexOf("estimated: lastPromptTokensEstimated,");
    expect(usageAnchor).toBeGreaterThan(0);

    // The post-response trigger must live in the SAME measured-usage block,
    // after the usage emit — not only in the pre-call check at the top of
    // the next iteration (which never runs when the crossing happened on the
    // final response of a run).
    const triggerIdx = executorSrc.indexOf("auto-compact precompute started post-response");
    expect(triggerIdx).toBeGreaterThan(usageAnchor);
    const usageBlockEnd = executorSrc.indexOf("Extract <think> content", triggerIdx);
    expect(usageBlockEnd).toBeGreaterThan(triggerIdx);
  });

  it("guards the post-response trigger against aborts, double-runs, and unknown budgets", () => {
    const triggerIdx = executorSrc.indexOf("auto-compact precompute started post-response");
    const guardBlock = executorSrc.slice(Math.max(0, triggerIdx - 900), triggerIdx);
    expect(guardBlock).toContain("!signal?.aborted");
    expect(guardBlock).toContain("!autoCompactTriggered");
    expect(guardBlock).toContain("effectiveInputBudget > 0");
    expect(guardBlock).toContain("COMPACTION_TRIGGER_RATIO");
    // Fires on the same grounded signal as the pre-call check.
    expect(guardBlock).toContain("Math.max(preTruncationTokens, lastPromptTokens)");
  });

  it("starts the summary in the background after a post-response trigger", () => {
    const triggerIdx = executorSrc.indexOf("auto-compact precompute started post-response");
    expect(triggerIdx).toBeGreaterThan(0);
    const after = executorSrc.slice(triggerIdx, triggerIdx + 500);
    expect(after).toContain("startCompactionPrecompute(effectiveInputBudget");
    // The next pre-call check swaps the summary in and rebuilds history.
    const compactIdx = executorSrc.indexOf("const compactContextNow = async (");
    const compactBody = executorSrc.slice(compactIdx, compactIdx + 4000);
    expect(compactBody).toContain("held?.key === compactionPrefixKey(window, cutIndex)");
    expect(compactBody).toContain("held.promise");
    // Held summaries survive the run that wrote them (opencode service model).
    expect(executorSrc).toContain("const heldCompactions = new Map");
  });
});

describe("Realtime streaming compaction & reserve-budget contracts", () => {
  it("computes local-model compaction thresholds and streams compaction phases/deltas", async () => {
    const budget = computeContextBudget({ contextWindow: 8192, systemTokens: 600 });
    expect(budget).toBeDefined();
    const decision = shouldTriggerCompaction({
      currentInputTokens: budget!.triggerThresholdTokens,
      contextWindow: 8192,
      systemTokens: 600,
    });
    expect(decision.shouldCompact).toBe(true);

    const plan = planCompactionCut(
      [
        { role: "user", content: "Anchor" },
        { role: "assistant", content: "work 1" },
        { role: "tool", content: "x".repeat(4000) },
        { role: "user", content: "recent 1" },
        { role: "assistant", content: "recent 2" },
      ],
      budget!.preserveRecentTokens,
      { tailTurns: 2, estimate: (m) => estimateMessageTokens(m) },
    );
    expect(plan.droppedMsgs.length).toBeGreaterThanOrEqual(2);

    const fitted = fitCompactionPrompt({
      messages: plan.droppedMsgs,
      maxPromptTokens: budget!.usableInputBudget,
    });
    expect(fitted.estimatedTokens).toBeLessThanOrEqual(budget!.usableInputBudget);

    const phases: string[] = [];
    const chunks: string[] = [];
    const result = await runStreamingCompaction({
      via: "auto",
      messages: plan.droppedMsgs,
      maxPromptTokens: budget!.usableInputBudget,
      callbacks: {
        onStart: (e) => phases.push(`start:${e.phase}`),
        onPhase: (e) => phases.push(`phase:${e.phase}`),
        onDelta: (e) => chunks.push(e.content),
        onDone: (e) => phases.push(`done:${e.usedFallback}`),
      },
      streamSummary: async (_prompt, onDelta) => {
        onDelta("## Objective\n");
        onDelta("chunk-2");
        return "## Objective\nchunk-2";
      },
    });
    expect(phases).toEqual(["start:pruning", "phase:summarizing", "done:false"]);
    expect(chunks).toEqual(["## Objective\n", "chunk-2"]);
    expect(result.summaryText).toBe("## Objective\nchunk-2");
  });
});
