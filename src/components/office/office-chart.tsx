"use client";

import * as React from "react";
import {
  OFFICE_CHART_PALETTE,
  renderOfficeChartSvgInner,
  type OfficeChartAxis,
  type OfficeChartModel,
  type OfficeChartType,
} from "@/components/office/office-chart-svg";

export type { OfficeChartAxis };
export type { OfficeChartMarker, OfficeChartSeries } from "@/components/office/office-chart-svg";

export interface OfficeChartProps {
  chartType: OfficeChartType;
  title?: string;
  categories: string[];
  series: OfficeChartModel["series"];
  palette?: string[];
  showLegend?: boolean;
  plotBg?: string;
  chartBg?: string;
  xAxis?: OfficeChartAxis;
  yAxis?: OfficeChartAxis;
  scatterStyle?: string;
  width?: number;
  height?: number;
  style?: React.CSSProperties;
  className?: string;
  testId?: string;
}

export const OfficeChart = React.memo(function OfficeChart({
  chartType,
  title,
  categories,
  series,
  palette,
  showLegend: showLegendProp,
  plotBg,
  chartBg,
  xAxis,
  yAxis,
  scatterStyle,
  width = 340,
  height = 190,
  style,
  className,
  testId,
}: OfficeChartProps) {
  const isPie = chartType === "pie" || chartType === "doughnut";
  const showLegend = showLegendProp ?? (series.length > 1 || isPie);
  const activePalette = palette && palette.length > 0 ? palette : OFFICE_CHART_PALETTE;
  const inner = React.useMemo(
    () =>
      renderOfficeChartSvgInner(
        { chartType, title, categories, series, palette, plotBg, chartBg, xAxis, yAxis, scatterStyle },
        { width, height },
      ),
    [chartType, title, categories, series, palette, plotBg, chartBg, xAxis, yAxis, scatterStyle, width, height],
  );

  const mergedStyle = chartBg ? { backgroundColor: chartBg, ...style } : style;

  return (
    <div style={mergedStyle} data-testid={testId} className={className}>
      {title && (
        <div className="text-[11px] font-semibold text-slate-800 text-center truncate mb-0.5 leading-tight shrink-0">
          {title}
        </div>
      )}
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full flex-1 min-h-0"
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label={title || `${chartType} chart`}
        dangerouslySetInnerHTML={{ __html: inner }}
      />
      {showLegend && (
        <div className="flex flex-wrap items-center justify-center gap-x-2.5 gap-y-0.5 pt-1 text-[9.5px] text-slate-600 max-h-9 overflow-hidden shrink-0">
          {(isPie ? categories : series.map((s) => s.name)).map((label, i) => (
            <span key={i} className="inline-flex items-center gap-1 min-w-0">
              <span
                className="size-2 rounded-xs shrink-0"
                style={{
                  backgroundColor: isPie
                    ? series[0]?.pointColors?.[i] || activePalette[i % activePalette.length]
                    : series[i]?.color ||
                      series[i]?.marker?.color ||
                      activePalette[i % activePalette.length],
                }}
              />
              <span className="truncate max-w-[90px]">{label}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
});
