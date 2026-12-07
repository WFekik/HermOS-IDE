/**
 * Pure, zero-dependency context budget constants and math shared between
 * server-side context governance (`src/lib/ai/context.ts`) and client UI
 * (`status-bar.tsx`, `settings-dialog.tsx`).
 *
 * Keeping this module free of `js-tiktoken` prevents multi-megabyte BPE rank
 * tables from entering client bundles.
 */

export interface ContextConfig {
  /** Protection window for recent tool outputs (in estimated tokens). @default 40_000 */
  pruneProtectTokens: number;
  /** Extra reserve buffer beyond maxOutputTokens subtracted from the context window. @default 20_000 */
  compactionBuffer: number;
  /** Cap the reserved output headroom so high-output models don't starve the input budget. @default 32_000 */
  outputTokenCap: number;
  /** Number of recent conversation turns (user+assistant pairs) to ALWAYS preserve. @default 2 */
  tailTurns: number;
}

export const DEFAULT_CONTEXT_CONFIG: ContextConfig = {
  pruneProtectTokens: 40_000,
  compactionBuffer: 20_000,
  outputTokenCap: 32_000,
  tailTurns: 2,
};

/** @deprecated Use `config.compactionBuffer` from a `ContextConfig` object instead. */
export const COMPACTION_BUFFER = DEFAULT_CONTEXT_CONFIG.compactionBuffer;

/**
 * Placeholder text that replaces cleared tool output content.
 * The tool call metadata (name, args, call_id) is always preserved on the assistant turn.
 */
export const TOOL_OUTPUT_CLEARED = "[Old tool result content cleared — re-run tool if needed]";

/** Fraction of the context window treated as usable input when no input limit is declared. */
export const CONTEXT_WINDOW_INPUT_RATIO = 0.9;
/** Auto-compact fires when measured input reaches this fraction of the effective budget. */
export const COMPACTION_TRIGGER_RATIO = 0.9;
/** Auto-compact targets this fraction of the effective budget after the cut. */
export const DEFAULT_TARGET_RATIO = 0.7;

/**
 * Minimum input tokens preserved verbatim after auto-compact (legacy floor;
 * prefer `resolvePreserveRecentBudget`).
 * @deprecated Use `resolvePreserveRecentBudget(usableBudget)` instead.
 */
export const DEFAULT_PRESERVE_RECENT_TOKENS = 8_000;

/** OpenCode-compatible clamp for the verbatim recent tail (MIN side). */
export const MIN_PRESERVE_RECENT_TOKENS = 2_000;
/** OpenCode-compatible clamp for the verbatim recent tail (MAX side). */
export const MAX_PRESERVE_RECENT_TOKENS = 8_000;

/** Resolves preserve-recent budget (25% of usable budget clamped between 2,000 and 8,000 tokens). */
export function resolvePreserveRecentBudget(usableBudget: number): number {
  if (!(usableBudget > 0)) return MAX_PRESERVE_RECENT_TOKENS;
  const minFloor = Math.min(MIN_PRESERVE_RECENT_TOKENS, Math.max(500, Math.round(usableBudget * 0.4)));
  return Math.min(
    MAX_PRESERVE_RECENT_TOKENS,
    Math.max(minFloor, Math.round(usableBudget * 0.25)),
  );
}

export interface ContextBudget {
  contextWindow: number;
  reservedOutput: number;
  compactionBuffer: number;
  usableInputBudget: number;
  triggerThresholdTokens: number;
  targetPostCompactTokens: number;
  preserveRecentTokens: number;
}

/**
 * Resolve the maximum input tokens available for a single request.
 *
 * @param spec `{ contextWindow, maxInputTokens, maxOutputTokens, compactionBuffer }` —
 *        returns `undefined` when neither `contextWindow` nor `maxInputTokens` is known.
 */
export function resolveEffectiveMaxInputBudget(spec: {
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  compactionBuffer?: number;
}): number | undefined {
  const cw =
    typeof spec.contextWindow === "number" && Number.isFinite(spec.contextWindow) && spec.contextWindow > 0
      ? spec.contextWindow
      : undefined;
  const maxInput =
    typeof spec.maxInputTokens === "number" && Number.isFinite(spec.maxInputTokens) && spec.maxInputTokens > 0
      ? spec.maxInputTokens
      : undefined;
  if (maxInput !== undefined) {
    return cw === undefined ? maxInput : Math.min(maxInput, cw);
  }
  if (cw === undefined) return undefined;
  if (spec.maxOutputTokens !== undefined || spec.compactionBuffer !== undefined) {
    const budget = computeContextBudget({
      contextWindow: cw,
      maxOutputTokens: spec.maxOutputTokens,
      contextConfig:
        spec.compactionBuffer !== undefined ? { compactionBuffer: spec.compactionBuffer } : undefined,
    });
    return budget?.usableInputBudget;
  }
  return Math.round(cw * CONTEXT_WINDOW_INPUT_RATIO);
}

/**
 * Compute full input/output/reserve context budget for a model window,
 * scaling reserves cleanly for both small local models (4k-32k) and large cloud models.
 */
export function computeContextBudget(spec: {
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  systemTokens?: number;
  contextConfig?: Partial<ContextConfig>;
}): ContextBudget | undefined {
  const cw =
    typeof spec.contextWindow === "number" && Number.isFinite(spec.contextWindow) && spec.contextWindow > 0
      ? Math.floor(spec.contextWindow)
      : undefined;
  const maxInput =
    typeof spec.maxInputTokens === "number" && Number.isFinite(spec.maxInputTokens) && spec.maxInputTokens > 0
      ? Math.floor(spec.maxInputTokens)
      : undefined;
  if (cw === undefined && maxInput === undefined) return undefined;

  const effectiveCw = cw ?? maxInput!;
  const cfg = { ...DEFAULT_CONTEXT_CONFIG, ...spec.contextConfig };

  const rawMaxOut =
    typeof spec.maxOutputTokens === "number" && Number.isFinite(spec.maxOutputTokens) && spec.maxOutputTokens > 0
      ? Math.floor(spec.maxOutputTokens)
      : Math.min(4_096, Math.max(512, Math.round(effectiveCw * 0.15)));
  const maxSensibleOut = effectiveCw < 32_000 ? Math.max(512, Math.floor(effectiveCw * 0.3)) : cfg.outputTokenCap;
  const reservedOutput = Math.min(rawMaxOut, cfg.outputTokenCap, maxSensibleOut);

  const compactionBuffer =
    effectiveCw >= 1_000 && spec.contextConfig?.compactionBuffer === undefined
      ? Math.min(cfg.compactionBuffer, Math.max(500, Math.round(effectiveCw * 0.15)))
      : cfg.compactionBuffer;

  const rawUsable = Math.max(0, effectiveCw - reservedOutput - compactionBuffer);
  const usableInputBudget = maxInput !== undefined ? Math.min(maxInput, rawUsable) : rawUsable;
  const triggerThresholdTokens = Math.max(1, Math.round(usableInputBudget * COMPACTION_TRIGGER_RATIO));
  const targetPostCompactTokens = Math.max(1, Math.round(usableInputBudget * DEFAULT_TARGET_RATIO));

  const sysTokens =
    typeof spec.systemTokens === "number" && Number.isFinite(spec.systemTokens) && spec.systemTokens > 0
      ? Math.floor(spec.systemTokens)
      : 0;
  const availableAfterSystem = Math.max(0, usableInputBudget - sysTokens);
  const rawPreserve = resolvePreserveRecentBudget(usableInputBudget);
  const preserveRecentTokens =
    availableAfterSystem > 0
      ? Math.min(rawPreserve, Math.max(500, Math.floor(availableAfterSystem * 0.45)))
      : rawPreserve;

  return {
    contextWindow: effectiveCw,
    reservedOutput,
    compactionBuffer,
    usableInputBudget,
    triggerThresholdTokens,
    targetPostCompactTokens,
    preserveRecentTokens,
  };
}

/**
 * Check whether the current input token count overflows the usable context window.
 */
export function isContextOverflow(
  inputTokens: number,
  contextWindow: number,
  maxOutputTokens = 0,
  config?: Partial<ContextConfig>,
): boolean {
  if (!contextWindow || contextWindow <= 0) return false;
  const { compactionBuffer, outputTokenCap } = { ...DEFAULT_CONTEXT_CONFIG, ...config };
  const reservedOutput = Math.min(maxOutputTokens, outputTokenCap);
  const effectiveBuffer =
    contextWindow >= 1000 && config?.compactionBuffer === undefined
      ? Math.min(compactionBuffer, Math.max(500, Math.round(contextWindow * 0.2)))
      : compactionBuffer;
  const usable = Math.max(0, contextWindow - reservedOutput - effectiveBuffer);
  return inputTokens > usable;
}

export interface CompactionTriggerDecision {
  shouldCompact: boolean;
  reason: "overflow" | "threshold" | "none";
  budget?: ContextBudget;
}

/**
 * Determine whether auto-compaction should trigger based on measured/estimated
 * prompt tokens and the model's reserve-adjusted input budget.
 */
export function shouldTriggerCompaction(opts: {
  currentInputTokens: number;
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  systemTokens?: number;
  contextConfig?: Partial<ContextConfig>;
}): CompactionTriggerDecision {
  const budget = computeContextBudget(opts);
  if (!budget || budget.usableInputBudget <= 0) {
    return { shouldCompact: false, reason: "none", budget };
  }
  if (
    isContextOverflow(
      opts.currentInputTokens,
      budget.contextWindow,
      opts.maxOutputTokens ?? 0,
      opts.contextConfig,
    ) ||
    opts.currentInputTokens > budget.usableInputBudget
  ) {
    return { shouldCompact: true, reason: "overflow", budget };
  }
  if (opts.currentInputTokens >= budget.triggerThresholdTokens) {
    return { shouldCompact: true, reason: "threshold", budget };
  }
  return { shouldCompact: false, reason: "none", budget };
}

/**
 * True while the full history still fits below the auto-compact threshold.
 * Pruning/truncation is a pressure valve: callers skip it while this holds so
 * agents keep their tool results and working context instead of forgetting
 * what they already did. Unknown windows return false (legacy pruning path).
 */
export function hasContextHeadroom(opts: {
  currentInputTokens: number;
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  systemTokens?: number;
  contextConfig?: Partial<ContextConfig>;
}): boolean {
  const budget = computeContextBudget(opts);
  if (!budget) return false;
  return opts.currentInputTokens < budget.triggerThresholdTokens;
}
