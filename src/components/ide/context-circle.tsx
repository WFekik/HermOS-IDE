"use client";

import { Separator } from "@/components/ui/separator";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useTranslation } from "@/hooks/use-translation";

const fmtTokensFn = (n: number) => {
  if (n === 0) return "0";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
};

function getContextCircleColor(pct: number): string {
  if (pct < 0.5) {
    return "var(--success)";
  } else if (pct < 0.8) {
    return "oklch(70% 0.18 90)";
  } else {
    return "var(--destructive)";
  }
}

export interface ContextCircleProps {
  /** Provider-measured input tokens of the last request, or null when unknown.
   *  When no measurement exists the caller may pass the last post-trim value
   *  as a fallback so the ring reflects the best known context state. */
  used: number | null;
  /** Effective input budget (resolveEffectiveMaxInputBudget). */
  max?: number;
  /** Raw model context window limit before input reserve margin. */
  rawContextWindow?: number;
  promptTokens: number;
  completionTokens: number;
  cacheReads: number;
  cacheWrites: number;
  /** True when `used` comes from the executor's live estimate, not provider
   *  usage. The unfilled remainder renders as a faint dashed band and the
   *  tooltip/popover add a "~" marker, so estimates are never mistaken for
   *  measured readings. */
  estimated?: boolean;
}

/**
 * Grounded context indicator. Mirrors Cline's behavior: when no provider
 * measured usage is available we render the ring fed by the executor's
 * live pre-stream estimates. The progress arc is always drawn solid so the
 * fill level stays readable; estimates are signaled by a faint dashed
 * remainder band plus the "~" markers in the tooltip/popover, so an
 * estimate is never mistaken for an unlabeled measured value.
 */
export function ContextCircle({
  used,
  max,
  rawContextWindow,
  promptTokens,
  completionTokens,
  cacheReads,
  cacheWrites,
  estimated,
}: ContextCircleProps) {
  const { t } = useTranslation();
  const remaining = max && used != null ? Math.max(0, max - used) : undefined;
  const measured = used != null && used > 0;
  const pct = measured && max && max > 0 ? Math.min(used! / max, 1) : 0;
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - pct);
  const fillColor = getContextCircleColor(pct);
  const displayLimit = max ?? rawContextWindow;

  const title = measured && max
    ? t("usage_reported_budget", {
        est: estimated ? "~" : "",
        used: fmtTokensFn(used!),
        max: fmtTokensFn(max),
        pct: (pct * 100).toFixed(0),
        estSuffix: estimated ? t("usage_estimated_suffix") : "",
      })
    : displayLimit
      ? `${t("context_window")}: ${fmtTokensFn(displayLimit)}`
      : t("usage_not_reported_provider");

  const detail = (
    <div className="w-64 space-y-1.5 text-xs font-mono">
      <div className="flex items-center justify-between text-foreground">
        <span className="text-muted-foreground">{t("context_window")}</span>
        <span>
          {measured && used != null
            ? `${estimated ? "~" : ""}${fmtTokensFn(used)} / ${displayLimit ? fmtTokensFn(displayLimit) : "?"}`
            : displayLimit
              ? `0 / ${fmtTokensFn(displayLimit)}`
              : "—"}{" "}
          {remaining !== undefined ? t("context_left", { remaining: fmtTokensFn(remaining) }) : ""}
        </span>
      </div>
      {rawContextWindow && max && rawContextWindow !== max && (
        <div className="flex items-center justify-between text-[10px] text-muted-foreground">
          <span>Model context limit</span>
          <span>{fmtTokensFn(rawContextWindow)}</span>
        </div>
      )}
      <Separator className="bg-border/60" />
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1 text-muted-foreground">
          <span aria-hidden className="text-[10px]">↑</span> {t("prompt_tokens")}
        </span>
        <span>{promptTokens > 0 ? `${estimated ? "~" : ""}${fmtTokensFn(promptTokens)}` : t("not_reported")}</span>
      </div>
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1 text-muted-foreground">
          <span aria-hidden className="text-[10px]">↓</span> {t("completion_tokens")}
        </span>
        <span>{fmtTokensFn(completionTokens)}</span>
      </div>
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1 text-muted-foreground">
          <span aria-hidden className="text-[10px]">←</span> {t("cache_read")}
        </span>
        <span>{cacheReads > 0 ? fmtTokensFn(cacheReads) : "0"}</span>
      </div>
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1 text-muted-foreground">
          <span aria-hidden className="text-[10px]">→</span> {t("cache_write")}
        </span>
        <span>{cacheWrites > 0 ? fmtTokensFn(cacheWrites) : "0"}</span>
      </div>
      {estimated && (
        <p className="pt-1 text-[10px] text-muted-foreground/70">
          {t("usage_reading_live_estimate")}
        </p>
      )}
      {!measured && (
        <p className="pt-1 text-[10px] text-muted-foreground/70">
          {t("usage_not_reported_empty")}
        </p>
      )}
    </div>
  );

  const trigger = (
    <span
      className="relative inline-flex items-center"
      role="img"
      aria-label={title}
    >
      <svg width="14" height="14" viewBox="0 0 14 14" className="size-3.5">
        <circle
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          className="stroke-muted-foreground/20"
          strokeWidth="1.5"
        />
        {measured && (
          <>
            {/* Faint dashed underlay: only visible in the unfilled remainder
                when the reading is estimated, so the ring keeps signaling
                "estimate" without hiding the progress arc. */}
            {estimated && (
              <circle
                cx="7"
                cy="7"
                r={radius}
                fill="none"
                className="stroke-muted-foreground/25"
                strokeWidth="1.5"
                strokeDasharray="2 1.8"
                strokeLinecap="round"
              />
            )}
            {/* Solid progress arc: dasharray = full circumference with the
                dashoffset trimming the arc to `pct`, so the fill level is
                always visible (a repeating dash pattern would paint the
                same marks at 10% and 90% and lose the progress readout). */}
            <circle
              cx="7"
              cy="7"
              r={radius}
              fill="none"
              strokeWidth="1.5"
              strokeDasharray={circumference}
              strokeDashoffset={pct < 1 ? offset : 0}
              transform="rotate(-90 7 7)"
              strokeLinecap="round"
              style={{ stroke: fillColor, opacity: estimated ? 0.7 : 0.85 }}
            />
          </>
        )}
      </svg>
    </span>
  );

  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              data-testid="context-window-trigger"
              className="flex items-center gap-1.5 px-1 py-0.5 rounded transition-colors hover:bg-accent/70"
              aria-label={title}
            >
              {trigger}
              {measured && displayLimit ? (
                <span className="hidden md:inline tabular-nums text-[10px] text-foreground/80">
                  {estimated ? "~" : ""}
                  {fmtTokensFn(used!)}/{fmtTokensFn(displayLimit)}
                </span>
              ) : displayLimit ? (
                <span className="hidden md:inline tabular-nums text-[10px] text-muted-foreground">
                  {fmtTokensFn(displayLimit)}
                </span>
              ) : null}
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-[11px] font-mono whitespace-pre-line max-w-[320px]">
          {title}
        </TooltipContent>
      </Tooltip>
      <PopoverContent side="top" align="end" className="w-72 p-3 text-xs font-mono">
        {detail}
      </PopoverContent>
    </Popover>
  );
}
