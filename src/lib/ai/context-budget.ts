/**
 * Pure, zero-dependency context budget constants and math shared between
 * server-side context governance (`src/lib/ai/context.ts`) and client UI
 * (`settings-dialog.tsx`).
 *
 * Everything the user tunes is expressed as a percentage of the selected
 * model's context window, so one setting behaves identically on a 16k local
 * model and a 1M-token cloud model. Token counts only exist inside the
 * resolvers below — the single place that turns percentages into numbers.
 *
 * Keeping this module free of `js-tiktoken` prevents multi-megabyte BPE rank
 * tables from entering client bundles.
 */

export interface ContextConfig {
  /** Share of the model window whose recent tool outputs stay verbatim before pruning. @default 20 */
  pruneProtectPercent: number;
  /** Share of the model window reserved as headroom below the compaction trigger. @default 5 */
  compactionBufferPercent: number;
  /** Share of the model window a single completion may reserve for its output. @default 10 */
  outputTokenCapPercent: number;
  /** Number of recent conversation turns (user+assistant pairs) to ALWAYS preserve. @default 2 */
  tailTurns: number;
}

export const DEFAULT_CONTEXT_CONFIG: ContextConfig = {
  pruneProtectPercent: 20,
  compactionBufferPercent: 5,
  outputTokenCapPercent: 10,
  tailTurns: 2,
};

/**
 * Accepted range for each knob — shared by validation and the settings UI.
 * Percentages span the full percent domain; the resolvers clamp derived
 * reserves to safe fractions of the window, so extreme-but-valid values
 * degrade gracefully instead of being rejected.
 */
export const CONTEXT_PERCENT_BOUNDS = {
  pruneProtectPercent: { min: 1, max: 100 },
  // Buffer/output reserves are clamped to 50% of the window by the resolvers
  // (safety invariants), so the accepted ranges stop there — the UI can never
  // promise a reserve the resolver would silently not honor.
  compactionBufferPercent: { min: 1, max: 50 },
  outputTokenCapPercent: { min: 1, max: 50 },
  tailTurns: { min: 1, max: 10 },
} as const;

/**
 * Placeholder text that replaces cleared tool output content.
 * The tool call metadata (name, args, call_id) is always preserved on the assistant turn.
 */
export const TOOL_OUTPUT_CLEARED = "[Old tool result content cleared — re-run tool if needed]";

/**
 * Auto-compact fires when measured input reaches this fraction of the effective budget.
 *
 * The effective budget already subtracts the reply reserve and the compaction
 * buffer from the real model window, so this ratio is the last safety margin
 * on top of those reserves (estimator drift, tool output arriving between
 * iterations). With the default reserves (10% reply + 5% buffer) the usable
 * budget is 85% of the real window, so compaction starts at ~81% of the real
 * window — the same headroom OpenCode keeps with its default 15% compaction
 * buffer, instead of compacting while most of the window is still free.
 */
export const COMPACTION_TRIGGER_RATIO = 0.95;
/** Auto-compact targets this fraction of the effective budget after the cut. */
export const DEFAULT_TARGET_RATIO = 0.7;
/** Share of the usable input budget kept verbatim after a compaction cut. */
export const PRESERVE_RECENT_RATIO = 0.25;

/**
 * Ratio floors for the resolvers below. Every bound in this module is a
 * fraction of the model window (or usable budget) — never an absolute token
 * count — so a 4k local model and a 1M cloud model follow the same policy
 * scaled to their size.
 */
const OUTPUT_CAP_FLOOR_RATIO = 0.05;
const PRUNE_PROTECT_FLOOR_RATIO = 0.005;
const COMPACTION_BUFFER_FLOOR_RATIO = 0.01;
const COMPACTION_BUFFER_MAX_RATIO = 0.5;

function clampPercent(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(100, Math.max(0, value));
}

/** Percentage of a context window in tokens, with an absolute floor. */
export function percentOfWindow(percent: number, contextWindow: number, floor = 0): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  const pct = clampPercent(percent, 0);
  return Math.max(floor, Math.round((contextWindow * pct) / 100));
}

/**
 * Output tokens a single completion may reserve: the configured percentage
 * of the window at every size, floored at OUTPUT_CAP_FLOOR_RATIO of the
 * window so a small percentage on a tiny window cannot starve the answer.
 * Returns 0 for an unknown window (no cap is derivable without one).
 */
export function resolveOutputCapTokens(
  contextWindow: number,
  config?: Partial<ContextConfig>,
): number {
  const cfg = { ...DEFAULT_CONTEXT_CONFIG, ...config };
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  // Clamp at half the window (symmetric with the buffer clamp) so extreme
  // percentages can never zero out the usable budget on their own.
  return Math.min(
    Math.floor(contextWindow * COMPACTION_BUFFER_MAX_RATIO),
    Math.max(
      Math.floor(contextWindow * OUTPUT_CAP_FLOOR_RATIO),
      percentOfWindow(cfg.outputTokenCapPercent, contextWindow),
    ),
  );
}

/** Reserve subtracted from the window before compaction triggers. */
export function resolveCompactionBufferTokens(
  contextWindow: number,
  config?: Partial<ContextConfig>,
): number {
  const cfg = { ...DEFAULT_CONTEXT_CONFIG, ...config };
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  const pctReserve = percentOfWindow(cfg.compactionBufferPercent, contextWindow);
  // Clamp to [1%, 50%] of the window: never reserve more than half (the
  // trigger would fire on the first message) or so little it vanishes.
  return Math.max(
    Math.floor(contextWindow * COMPACTION_BUFFER_FLOOR_RATIO),
    Math.min(pctReserve, Math.floor(contextWindow * COMPACTION_BUFFER_MAX_RATIO)),
  );
}

/**
 * Recent tool outputs inside this window are never pruned. Returns 0 when
 * the window is unknown — callers then derive protection from the history
 * size itself (see pruneOldToolOutputs).
 */
export function resolvePruneProtectTokens(
  contextWindow: number | undefined,
  config?: Partial<ContextConfig>,
): number {
  if (!Number.isFinite(contextWindow) || !contextWindow || contextWindow <= 0) {
    return 0;
  }
  const cfg = { ...DEFAULT_CONTEXT_CONFIG, ...config };
  return Math.max(
    Math.floor(contextWindow * PRUNE_PROTECT_FLOOR_RATIO),
    percentOfWindow(cfg.pruneProtectPercent, contextWindow),
  );
}

/** Input budget available once output and compaction reserves are subtracted.
 *  An unknown/zero output allowance reserves the full configured output cap —
 *  the same reserve `computeContextBudget` (trigger/ring denominator) uses. */
export function resolveUsableInputTokens(
  contextWindow: number,
  maxOutputTokens?: number,
  config?: Partial<ContextConfig>,
): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  return (
    computeContextBudget({
      contextWindow,
      maxOutputTokens,
      contextConfig: config,
    })?.usableInputBudget ?? 0
  );
}

/**
 * Verbatim recent-tail budget after a compaction cut: a fixed share of the
 * usable input budget. Tail selection splits the boundary turn to fill this
 * budget, so the latest exchange survives even when it exceeds the share.
 */
export function resolvePreserveRecentBudget(usableBudget: number): number {
  if (!(usableBudget > 0)) return 0;
  return Math.round(usableBudget * PRESERVE_RECENT_RATIO);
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
 * @param spec `{ contextWindow, maxInputTokens, maxOutputTokens, contextConfig }` —
 *        returns `undefined` when neither `contextWindow` nor `maxInputTokens` is known.
 */
export function resolveEffectiveMaxInputBudget(spec: {
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  contextConfig?: Partial<ContextConfig>;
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
  // Always route through the same resolver math the executor triggers on —
  // a separate 90% shortcut made status-bar/manual denominators disagree
  // with the compaction trigger denominator.
  const budget = computeContextBudget({
    contextWindow: cw,
    maxOutputTokens: spec.maxOutputTokens,
    contextConfig: spec.contextConfig,
  });
  return budget?.usableInputBudget;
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

  const outputCap = resolveOutputCapTokens(effectiveCw, spec.contextConfig);
  // Unknown output request → reserve the full configured cap.
  const rawMaxOut =
    typeof spec.maxOutputTokens === "number" && Number.isFinite(spec.maxOutputTokens) && spec.maxOutputTokens > 0
      ? Math.floor(spec.maxOutputTokens)
      : outputCap;
  const reservedOutput = Math.min(rawMaxOut, outputCap);

  // Joint guard: reserves together may never consume the whole window —
  // guarantee a minimum usable share so compaction always has room to work.
  const minUsable = Math.floor(effectiveCw * 0.05);
  const compactionBuffer = Math.min(
    resolveCompactionBufferTokens(effectiveCw, spec.contextConfig),
    Math.max(0, effectiveCw - reservedOutput - minUsable),
  );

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
      ? Math.min(rawPreserve, Math.floor(availableAfterSystem * 0.45))
      : 0;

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

/** Check whether the current input token count overflows the usable context window. */
export function isContextOverflow(
  inputTokens: number,
  contextWindow: number,
  maxOutputTokens?: number,
  config?: Partial<ContextConfig>,
): boolean {
  if (!contextWindow || contextWindow <= 0) return false;
  return inputTokens > resolveUsableInputTokens(contextWindow, maxOutputTokens, config);
}

export type CompactionTriggerReason = "overflow" | "threshold" | "none";

export interface CompactionTriggerDecision {
  shouldCompact: boolean;
  reason: CompactionTriggerReason;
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
  if (opts.currentInputTokens > budget.usableInputBudget) {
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

/**
 * Round `requiredTokens` up to the next power of two, capped at `contextWindow`,
 * for Ollama's `num_ctx` option.
 */
export function resolveOllamaNumCtx(contextWindow: number, requiredTokens: number): number {
  const ceilPow2 = Math.pow(2, Math.ceil(Math.log2(Math.max(1, requiredTokens))));
  return Math.min(contextWindow, ceilPow2);
}
