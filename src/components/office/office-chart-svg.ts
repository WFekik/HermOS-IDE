import type {
  OfficeChartAxis,
  OfficeChartMarker,
  OfficeChartModel,
  OfficeChartSeries,
  OfficeChartType,
} from "@/lib/office/chart-model";

export type {
  OfficeChartAxis,
  OfficeChartMarker,
  OfficeChartModel,
  OfficeChartSeries,
  OfficeChartType,
};

export const OFFICE_CHART_PALETTE = [
  "#2563EB",
  "#10B981",
  "#F59E0B",
  "#EC4899",
  "#8B5CF6",
  "#06B6D4",
];

export interface OfficeChartSvgOptions {
  width?: number;
  height?: number;
  showTitle?: boolean;
  background?: string;
  fontSize?: number;
  titleFontSize?: number;
  fontFamily?: string;
  showChartBorder?: boolean;
  showPlotBorder?: boolean;
}

interface AxisScale {
  min: number;
  max: number;
  isLog: boolean;
  ticks: number[];
  minorTicks: number[];
  frac: (value: number) => number;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return "0";
  return String(Math.round(n * 100) / 100);
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function formatTickValue(val: number): string {
  if (!Number.isFinite(val)) return "";
  const abs = Math.abs(val);
  if (abs === 0) return "0";
  if (abs >= 1_000_000_000) return `${(val / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 1_000) return `${(val / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  if (abs >= 10) return String(Math.round(val));
  if (abs >= 1) return val.toFixed(1).replace(/\.0$/, "");
  return val.toFixed(2).replace(/\.?0+$/, "");
}

function formatDecimalClean(val: number, maxDecimals = 6): string {
  const fixed = val.toFixed(maxDecimals);
  return fixed.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
}

function dashArrayForOoxml(dash?: string): string | undefined {
  switch (dash) {
    case "dash":
      return "4,3";
    case "lgDash":
      return "7,3";
    case "dot":
    case "sysDot":
      return "1.5,2";
    case "sysDash":
      return "3,2";
    case "dashDot":
    case "sysDashDot":
      return "5,2,1.5,2";
    default:
      return undefined;
  }
}

/** Formats a numeric value using a subset of Excel/OOXML `numFmt` codes. */
export function formatOoxmlNumber(val: number, formatCode?: string): string | null {
  if (!Number.isFinite(val)) return "";
  if (!formatCode) return null;
  const trimmed = formatCode.trim();
  if (!trimmed || /^general$/i.test(trimmed)) return null;

  const sections = trimmed.split(";");
  const section = (val < 0 && sections.length >= 2 ? sections[1] : sections[0]).trim();
  const isNegativeWithAlt = val < 0 && sections.length >= 2;
  const workingVal = isNegativeWithAlt ? Math.abs(val) : val;

  // Strip color/locale brackets like [Red], [$-409].
  const clean = section.replace(/\[[^\]]*\]/g, "");

  // Extract literal quoted strings and backslash-escaped chars into placeholders.
  const literals: string[] = [];
  const tokenized = clean.replace(/"([^"]*)"|\\(.)/g, (_, q: string | undefined, esc: string | undefined) => {
    literals.push(q ?? esc ?? "");
    return `\u0000${literals.length - 1}\u0000`;
  });

  const isPercent = tokenized.includes("%");
  const scaled = isPercent ? workingVal * 100 : workingVal;
  const isSci = /E[+-]0+/i.test(tokenized);

  let coreFormatted = "";
  if (isSci) {
    const expMatch = tokenized.match(/([0#]+)(?:\.([0#]+))?(E[+-]0+)/i);
    if (!expMatch) return null;
    const decPart = expMatch[2] ?? "";
    const rawSci = scaled.toExponential(decPart.length);
    const [mStr, eStr] = rawSci.split("e");
    const expNum = Number.parseInt(eStr, 10);
    const expDigits = (expMatch[3].match(/0+/)?.[0] ?? "0").length;
    const signChar = expNum < 0 ? "-" : expMatch[3].includes("+") ? "+" : "";
    const mantissa =
      decPart.length > 0 && !decPart.includes("0")
        ? mStr.replace(/\.?0+$/, "")
        : mStr;
    coreFormatted = `${mantissa}E${signChar}${String(Math.abs(expNum)).padStart(expDigits, "0")}`;
    const replaced = tokenized.replace(expMatch[0], coreFormatted);
    return replaced.replace(/\u0000(\d+)\u0000/g, (_, i) => literals[Number(i)] ?? "");
  }

  const numMatch = tokenized.match(/([0#,]+)(?:\.([0#]+))?/);
  if (!numMatch) return null;
  const intPattern = numMatch[1];
  const decPattern = numMatch[2] ?? "";
  const useGrouping = intPattern.includes(",");
  const minIntDigits = Math.max(1, (intPattern.match(/0/g) ?? []).length);
  const maxDecDigits = decPattern.length;
  const minDecDigits = (decPattern.match(/0+/)?.[0] ?? "").length;

  const isNegSignNeeded = val < 0 && !isNegativeWithAlt;
  const absScaled = Math.abs(scaled);
  const fixed = absScaled.toFixed(maxDecDigits);
  let [intStr, decStr = ""] = fixed.split(".");
  if (intStr.length < minIntDigits) {
    intStr = intStr.padStart(minIntDigits, "0");
  }
  if (useGrouping) {
    intStr = intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }
  if (maxDecDigits > 0) {
    let keepLen = decStr.length;
    while (keepLen > minDecDigits && decStr[keepLen - 1] === "0") {
      keepLen--;
    }
    decStr = decStr.slice(0, keepLen);
  }
  coreFormatted = `${isNegSignNeeded ? "-" : ""}${intStr}${decStr.length > 0 ? `.${decStr}` : ""}`;
  const replaced = tokenized.replace(numMatch[0], coreFormatted);
  return replaced.replace(/\u0000(\d+)\u0000/g, (_, i) => literals[Number(i)] ?? "");
}

function formatAxisTick(val: number, isLog = false, numFmt?: string): string {
  if (!Number.isFinite(val)) return "";
  const custom = formatOoxmlNumber(val, numFmt);
  if (custom !== null) return custom;
  const abs = Math.abs(val);
  if (abs === 0) return "0";
  if (isLog) {
    // Prefer readable decimals over scientific notation for typical engineering ranges.
    if (abs >= 0.000001 && abs < 1_000_000) {
      return formatDecimalClean(val, 6);
    }
    const exp = Math.floor(Math.log10(abs));
    const mantissa = val / Math.pow(10, exp);
    const coeff = Number(mantissa.toFixed(2));
    return `${coeff}e${exp}`;
  }
  if (abs >= 100_000) {
    const exp = Math.floor(Math.log10(abs));
    const mantissa = val / Math.pow(10, exp);
    const coeff = Number(mantissa.toFixed(2));
    return `${coeff}e${exp}`;
  }
  if (abs < 1) return formatDecimalClean(val, Math.min(6, Math.max(1, Math.ceil(-Math.log10(abs)) + 1)));
  return formatTickValue(val);
}

function niceTicks(minVal: number, maxVal: number, targetCount = 4, explicitStep?: number): number[] {
  const span = maxVal - minVal;
  if (!(span > 0) || !Number.isFinite(span)) return [minVal];
  let step: number;
  if (explicitStep && explicitStep > 0 && Number.isFinite(explicitStep) && span / explicitStep <= 20) {
    step = explicitStep;
  } else {
    const rawStep = span / targetCount;
    const pow = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const frac = rawStep / pow;
    const niceFrac = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
    step = niceFrac * pow;
  }
  const start = Math.floor(minVal / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= maxVal + step * 0.5 && ticks.length <= 20; v += step) {
    ticks.push(Math.abs(v) < 1e-10 ? 0 : v);
  }
  return ticks;
}

function arrayMinMax(values: number[]): { min: number; max: number; count: number } {
  let min = Infinity;
  let max = -Infinity;
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    count++;
  }
  return { min, max, count };
}

function buildSmoothPath(pts: Array<{ x: number; y: number }>): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M ${fmt(pts[0].x)} ${fmt(pts[0].y)}`;
  if (pts.length === 2) {
    return `M ${fmt(pts[0].x)} ${fmt(pts[0].y)} L ${fmt(pts[1].x)} ${fmt(pts[1].y)}`;
  }
  const segs: string[] = [`M ${fmt(pts[0].x)} ${fmt(pts[0].y)}`];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    segs.push(`C ${fmt(cp1x)} ${fmt(cp1y)}, ${fmt(cp2x)} ${fmt(cp2y)}, ${fmt(p2.x)} ${fmt(p2.y)}`);
  }
  return segs.join(" ");
}

function computeLogScale(axis: OfficeChartAxis | undefined, values: number[]): AxisScale {
  const positives = values.filter((v) => Number.isFinite(v) && v > 0);
  const posStats = arrayMinMax(positives);
  const dataMin = posStats.count > 0 ? posStats.min : 0.1;
  const dataMax = posStats.count > 0 ? posStats.max : 10;
  const hasMin = axis?.min !== undefined && axis.min > 0;
  const hasMax = axis?.max !== undefined && axis.max > 0;
  const minExp = Math.floor(Math.log10(hasMin ? axis!.min! : dataMin) + 1e-9);
  const maxExp = Math.ceil(Math.log10(hasMax ? axis!.max! : dataMax) - 1e-9);
  const loExp = Math.min(minExp, maxExp - 1);
  const hiExp = Math.max(maxExp, loExp + 1);
  const min = hasMin ? axis!.min! : Math.pow(10, loExp);
  let max = hasMax ? axis!.max! : Math.pow(10, hiExp);
  if (!(max > min)) max = min * 10;

  const ticks: number[] = [];
  for (let e = loExp; e <= hiExp; e++) {
    const v = Math.pow(10, e);
    if (v >= min * 0.999 && v <= max * 1.001) ticks.push(v);
  }
  // Sub-decade fallback when explicit bounds fall inside a single decade.
  if (ticks.length < 2) {
    for (let e = loExp - 1; e <= hiExp; e++) {
      for (const mult of [2, 5]) {
        const v = mult * Math.pow(10, e);
        if (v >= min * 0.999 && v <= max * 1.001 && !ticks.some((t) => Math.abs(t - v) < v * 1e-6)) {
          ticks.push(v);
        }
      }
    }
    if (ticks.length < 2) {
      if (!ticks.some((t) => Math.abs(t - min) < min * 1e-6)) ticks.push(min);
      if (!ticks.some((t) => Math.abs(t - max) < max * 1e-6)) ticks.push(max);
    }
    ticks.sort((a, b) => a - b);
  }

  const minorTicks: number[] = [];
  for (let e = loExp - 1; e <= hiExp; e++) {
    for (let m = 2; m <= 9; m++) {
      const v = m * Math.pow(10, e);
      if (v > min * 1.0001 && v < max * 0.9999) minorTicks.push(v);
    }
  }

  const minLog = Math.log10(min);
  const maxLog = Math.log10(max);
  const spanLog = maxLog - minLog || 1;
  return {
    min,
    max,
    isLog: true,
    ticks,
    minorTicks,
    frac: (value: number) => {
      if (!(value > 0)) return 0;
      return clamp01((Math.log10(value) - minLog) / spanLog);
    },
  };
}

function computeLinearScale(
  axis: OfficeChartAxis | undefined,
  values: number[],
  options: { forceZero?: boolean; targetCount?: number } = {},
): AxisScale {
  const stats = arrayMinMax(values);
  let dataMin = stats.count > 0 ? stats.min : 0;
  let dataMax = stats.count > 0 ? stats.max : 1;
  if (options.forceZero) {
    dataMin = Math.min(dataMin, 0);
    dataMax = Math.max(dataMax, 0);
  }
  if (axis?.min !== undefined) dataMin = axis.min;
  if (axis?.max !== undefined) dataMax = axis.max;
  if (!(dataMax > dataMin)) {
    if (dataMax === dataMin) {
      if (dataMax === 0) {
        dataMax = 1;
      } else {
        const pad = Math.abs(dataMax) * 0.1;
        dataMin = axis?.min ?? dataMin - pad;
        dataMax = axis?.max ?? dataMax + pad;
      }
    } else {
      const lo = Math.min(dataMin, dataMax);
      const hi = Math.max(dataMin, dataMax);
      dataMin = lo;
      dataMax = hi;
    }
  }

  const ticks = niceTicks(dataMin, dataMax, options.targetCount ?? 4, axis?.majorUnit);
  let min = ticks[0] ?? dataMin;
  let max = ticks[ticks.length - 1] ?? Math.max(dataMax, min + 1);
  if (axis?.min !== undefined || axis?.max !== undefined) {
    if (axis.min !== undefined) min = axis.min;
    if (axis.max !== undefined) max = axis.max;
    if (!(max > min)) max = min + (Math.abs(min) || 1);
  }
  if (!(max > min)) max = min + 1;
  const span = max - min;
  return {
    min,
    max,
    isLog: false,
    ticks: ticks.filter((t) => t >= min - 1e-9 * span && t <= max + 1e-9 * span),
    minorTicks: [],
    frac: (value: number) => clamp01((value - min) / span),
  };
}

function computeScale(
  axis: OfficeChartAxis | undefined,
  values: number[],
  options: { forceZero?: boolean; targetCount?: number } = {},
): AxisScale {
  if (axis?.logBase && axis.logBase > 1) return computeLogScale(axis, values);
  return computeLinearScale(axis, values, options);
}

function starPoints(cx: number, cy: number, outer: number, inner: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? outer : inner;
    const angle = ((-90 + i * 36) * Math.PI) / 180;
    pts.push(`${fmt(cx + r * Math.cos(angle))},${fmt(cy + r * Math.sin(angle))}`);
  }
  return pts.join(" ");
}

function renderMarkerShape(
  symbol: string | undefined,
  cx: number,
  cy: number,
  r: number,
  fill: string,
  stroke = "#FFFFFF",
  noFill = false,
): string {
  const norm = (symbol || "circle").toLowerCase();
  const actualFill = noFill ? "none" : escapeXml(fill);
  const actualStroke = escapeXml(stroke);
  switch (norm) {
    case "none":
      return "";
    case "square":
      return `<rect x="${fmt(cx - r)}" y="${fmt(cy - r)}" width="${fmt(r * 2)}" height="${fmt(r * 2)}" fill="${actualFill}" stroke="${actualStroke}" stroke-width="0.75"/>`;
    case "diamond":
      return `<polygon points="${fmt(cx)},${fmt(cy - r * 1.15)} ${fmt(cx + r * 1.15)},${fmt(cy)} ${fmt(cx)},${fmt(cy + r * 1.15)} ${fmt(cx - r * 1.15)},${fmt(cy)}" fill="${actualFill}" stroke="${actualStroke}" stroke-width="0.75"/>`;
    case "triangle":
      return `<polygon points="${fmt(cx)},${fmt(cy - r * 1.15)} ${fmt(cx + r * 1.1)},${fmt(cy + r * 0.9)} ${fmt(cx - r * 1.1)},${fmt(cy + r * 0.9)}" fill="${actualFill}" stroke="${actualStroke}" stroke-width="0.75"/>`;
    case "star":
      return `<polygon points="${starPoints(cx, cy, r * 1.2, r * 0.5)}" fill="${actualFill}" stroke="${actualStroke}" stroke-width="0.75"/>`;
    case "x":
      return `<path d="M ${fmt(cx - r)} ${fmt(cy - r)} L ${fmt(cx + r)} ${fmt(cy + r)} M ${fmt(cx + r)} ${fmt(cy - r)} L ${fmt(cx - r)} ${fmt(cy + r)}" stroke="${escapeXml(noFill ? stroke : fill)}" stroke-width="${fmt(Math.max(1.5, r * 0.5))}" stroke-linecap="round" fill="none"/>`;
    case "plus":
      return `<path d="M ${fmt(cx - r)} ${fmt(cy)} L ${fmt(cx + r)} ${fmt(cy)} M ${fmt(cx)} ${fmt(cy - r)} L ${fmt(cx)} ${fmt(cy + r)}" stroke="${escapeXml(noFill ? stroke : fill)}" stroke-width="${fmt(Math.max(1.5, r * 0.5))}" stroke-linecap="round" fill="none"/>`;
    case "dash":
      return `<line x1="${fmt(cx - r)}" y1="${fmt(cy)}" x2="${fmt(cx + r)}" y2="${fmt(cy)}" stroke="${escapeXml(noFill ? stroke : fill)}" stroke-width="${fmt(Math.max(1.5, r * 0.5))}" stroke-linecap="round"/>`;
    case "dot":
      return `<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(Math.max(1, r * 0.45))}" fill="${actualFill}"/>`;
    case "circle":
    case "auto":
    default:
      return `<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(r)}" fill="${actualFill}" stroke="${actualStroke}" stroke-width="0.75"/>`;
  }
}

function polarSlicePath(
  cx: number,
  cy: number,
  r: number,
  startDeg: number,
  endDeg: number,
): string {
  const rad = (d: number) => ((d - 90) * Math.PI) / 180;
  const x1 = cx + r * Math.cos(rad(startDeg));
  const y1 = cy + r * Math.sin(rad(startDeg));
  const x2 = cx + r * Math.cos(rad(endDeg));
  const y2 = cy + r * Math.sin(rad(endDeg));
  const large = endDeg - startDeg > 180 ? 1 : 0;
  return `M ${fmt(cx)} ${fmt(cy)} L ${fmt(x1)} ${fmt(y1)} A ${fmt(r)} ${fmt(r)} 0 ${large} 1 ${fmt(x2)} ${fmt(y2)} Z`;
}

export function renderOfficeChartSvgInner(
  model: OfficeChartModel,
  options: OfficeChartSvgOptions = {},
): string {
  const w = options.width ?? 340;
  const h = options.height ?? 190;
  const fontSize =
    options.fontSize ??
    model.defaultFontSizePx ??
    Math.max(8.5, Math.min(11, Math.round(Math.min(w, h) * 0.032 * 2) / 2));
  const titleFontSize = options.titleFontSize ?? Math.max(11, fontSize + 2);
  const showTitle = Boolean(options.showTitle && model.title);
  const { chartType, title, categories, series, xAxis, yAxis, scatterStyle, plotBg, plotBorder } = model;
  const activePalette =
    model.palette && model.palette.length > 0 ? model.palette : OFFICE_CHART_PALETTE;
  const labelColorDefault = model.defaultTextColor || "#334155";
  const xLabelFontSize = xAxis?.labelFontSizePx ?? fontSize;
  const yLabelFontSize = yAxis?.labelFontSizePx ?? fontSize;
  const xTitleFontSize = xAxis?.titleFontSizePx ?? Math.max(fontSize, 9.5);
  const yTitleFontSize = yAxis?.titleFontSizePx ?? Math.max(fontSize, 9.5);

  const parts: string[] = [];
  const textYOffset = yLabelFontSize * 0.35;

  const isPie = chartType === "pie" || chartType === "doughnut";
  const pieSeries = series[0]?.values ?? [];
  const piePointColors = series[0]?.pointColors;
  if (isPie) {
    if (showTitle && title) {
      parts.push(
        `<text x="${fmt(w / 2)}" y="${fmt(titleFontSize + 2)}" text-anchor="middle" font-size="${fmt(titleFontSize)}" font-weight="600" fill="#1E293B">${escapeXml(title)}</text>`,
      );
    }
    const startY = showTitle && title ? titleFontSize + 6 : 0;
    const pieCx = w / 2;
    const pieCy = startY + (h - startY) / 2;
    const pieR = Math.min(w - 24, h - startY - 18) * 0.44;
    const pieTotal = pieSeries.reduce((a, b) => a + (Number.isFinite(b) ? Math.max(0, b) : 0), 0) || 1;
    const slices = pieSeries.reduce<Array<{ start: number; end: number; frac: number; val: number }>>(
      (acc, rawVal) => {
        const val = Number.isFinite(rawVal) ? rawVal : 0;
        const start = acc.length > 0 ? acc[acc.length - 1].end : 0;
        const frac = Math.max(0, val) / pieTotal;
        const deg = Math.min(359.99, frac * 360);
        acc.push({ start, end: start + deg, frac, val });
        return acc;
      },
      [],
    );
    slices.forEach((slice, i) => {
      const midRad = (((slice.start + slice.end) / 2 - 90) * Math.PI) / 180;
      const labelR = chartType === "doughnut" ? pieR * 0.72 : pieR * 0.62;
      const lx = pieCx + labelR * Math.cos(midRad);
      const ly = pieCy + labelR * Math.sin(midRad);
      const label = categories[i] || `Slice ${i + 1}`;
      const pct = Math.round(slice.frac * 100);
      const color = piePointColors?.[i] || activePalette[i % activePalette.length];
      parts.push(
        `<g><title>${escapeXml(`${label}: ${formatTickValue(slice.val)} (${pct}%)`)}</title><path d="${polarSlicePath(pieCx, pieCy, pieR, slice.start, slice.end)}" fill="${color}" stroke="#FFFFFF" stroke-width="1.5"/></g>`,
      );
      if (pct >= 7) {
        parts.push(
          `<text x="${fmt(lx)}" y="${fmt(ly + fontSize * 0.36)}" text-anchor="middle" font-size="${fmt(fontSize)}" font-weight="600" fill="#FFFFFF" pointer-events="none">${pct}%</text>`,
        );
      }
    });
    if (chartType === "doughnut") {
      parts.push(`<circle cx="${fmt(pieCx)}" cy="${fmt(pieCy)}" r="${fmt(pieR * 0.48)}" fill="#FFFFFF"/>`);
    }
    return parts.join("");
  }

  if (showTitle && title) {
    parts.push(
      `<text x="${fmt(w / 2)}" y="${fmt(titleFontSize + 2)}" text-anchor="middle" font-size="${fmt(titleFontSize)}" font-weight="600" fill="#1E293B">${escapeXml(title)}</text>`,
    );
  }

  const isHorizBar = chartType === "bar";
  const scatterNumeric =
    chartType === "scatter" &&
    (series.some((s) => Array.isArray(s.xValues) && s.xValues.length > 0) ||
      Boolean(xAxis?.logBase || xAxis?.title || xAxis?.min !== undefined || xAxis?.max !== undefined));

  const allYValues = series.flatMap((s) => s.values);
  const yScale = computeScale(yAxis, allYValues, {
    forceZero: chartType !== "scatter",
    targetCount: 4,
  });

  let xValues: number[] = [];
  if (isHorizBar) {
    xValues = allYValues;
  } else if (scatterNumeric) {
    xValues = series.flatMap((s) => {
      if (Array.isArray(s.xValues) && s.xValues.length > 0) return s.xValues;
      return s.values.map((_, i) => {
        const parsed = Number(categories[i]);
        return Number.isFinite(parsed) ? parsed : i;
      });
    });
  }
  const xScale =
    isHorizBar || scatterNumeric
      ? computeScale(xAxis, xValues, { forceZero: isHorizBar, targetCount: 4 })
      : null;

  const leftTicks = isHorizBar ? xScale!.ticks : yScale.ticks;
  const leftTickLabels = isHorizBar
    ? categories.map((cat) => (cat.length > 10 ? `${cat.slice(0, 9)}…` : cat))
    : leftTicks.map((t) => formatAxisTick(t, yScale.isLog, yAxis?.numFmt));
  const bottomTickLabels =
    isHorizBar || (scatterNumeric && xScale)
      ? xScale!.ticks.map((t) => formatAxisTick(t, xScale!.isLog, xAxis?.numFmt))
      : [];
  const maxLeftChars = leftTickLabels.reduce((m, label) => Math.max(m, label.length), 1);
  const lastBottomLabelChars =
    bottomTickLabels.length > 0 ? bottomTickLabels[bottomTickLabels.length - 1].length : 0;
  const hasYTitle = Boolean(yAxis?.title);
  const hasXTitle = Boolean(xAxis?.title);
  const yTitleReserve = hasYTitle && !isHorizBar ? yTitleFontSize + 8 : 0;
  const xTitleReserve = hasXTitle ? xTitleFontSize + 8 : 0;
  const padL = Math.max(
    isHorizBar ? 40 : 42,
    Math.ceil(maxLeftChars * yLabelFontSize * 0.58 + 12 + yTitleReserve),
  );
  const padR = Math.max(
    14,
    lastBottomLabelChars > 0 ? Math.ceil(lastBottomLabelChars * xLabelFontSize * 0.32 + 6) : 14,
  );
  const padT = showTitle && title ? titleFontSize + 10 : 12;
  const padB = Math.ceil(xLabelFontSize + 12 + xTitleReserve);
  const plotW = Math.max(10, w - padL - padR);
  const plotH = Math.max(10, h - padT - padB);
  const plotBottom = padT + plotH;
  const plotRight = padL + plotW;

  const mapY = (val: number) => padT + plotH - yScale.frac(val) * plotH;
  const mapX = (val: number) => padL + (xScale ? xScale.frac(val) * plotW : 0);
  const yZeroLine = yScale.isLog ? plotBottom : mapY(0);

  const pointCount = Math.max(
    categories.length,
    ...series.map((s) => s.values.length),
    1,
  );

  // Paint plot background before gridlines so gridlines sit cleanly on top of fill.
  if (plotBg) {
    parts.push(
      `<rect x="${fmt(padL)}" y="${fmt(padT)}" width="${fmt(plotW)}" height="${fmt(plotH)}" fill="${escapeXml(plotBg)}"/>`,
    );
  }

  const gridParts: string[] = [];
  const isSciPlot = scatterNumeric || yScale.isLog || Boolean(xScale?.isLog);
  const drawMajorYGrid = Boolean(yAxis?.majorGridlines) || !yAxis;
  const drawMinorYGrid = Boolean(yAxis?.minorGridlines);
  const drawMajorXGrid = isHorizBar || (scatterNumeric && Boolean(xAxis?.majorGridlines));
  const drawMinorXGrid = scatterNumeric && Boolean(xAxis?.minorGridlines);

  const majorYStroke = yAxis?.majorGridlineStyle?.color ?? (isSciPlot ? "#868686" : "#E2E8F0");
  const majorYWidth = yAxis?.majorGridlineStyle?.widthPx ?? (isSciPlot ? 0.75 : 0.75);
  const majorYDash = dashArrayForOoxml(yAxis?.majorGridlineStyle?.dash);
  const minorYStroke = yAxis?.minorGridlineStyle?.color ?? (isSciPlot ? "#C8C8C8" : "#F1F5F9");
  const minorYWidth = yAxis?.minorGridlineStyle?.widthPx ?? 0.5;
  const minorYDash = dashArrayForOoxml(yAxis?.minorGridlineStyle?.dash);

  const majorXStroke = xAxis?.majorGridlineStyle?.color ?? (isSciPlot ? "#868686" : "#E2E8F0");
  const majorXWidth = xAxis?.majorGridlineStyle?.widthPx ?? 0.75;
  const majorXDash = dashArrayForOoxml(xAxis?.majorGridlineStyle?.dash);
  const minorXStroke = xAxis?.minorGridlineStyle?.color ?? (isSciPlot ? "#C8C8C8" : "#F1F5F9");
  const minorXWidth = xAxis?.minorGridlineStyle?.widthPx ?? 0.5;
  const minorXDash = dashArrayForOoxml(xAxis?.minorGridlineStyle?.dash);

  if (!isHorizBar && drawMinorYGrid && yScale.isLog) {
    for (const tick of yScale.minorTicks) {
      const y = mapY(tick);
      gridParts.push(
        `<line x1="${fmt(padL)}" y1="${fmt(y)}" x2="${fmt(plotRight)}" y2="${fmt(y)}" stroke="${escapeXml(minorYStroke)}" stroke-width="${fmt(minorYWidth)}"${minorYDash ? ` stroke-dasharray="${minorYDash}"` : ""}/>`,
      );
    }
  }
  if (drawMinorXGrid && xScale) {
    for (const tick of xScale.minorTicks) {
      const x = padL + xScale.frac(tick) * plotW;
      gridParts.push(
        `<line x1="${fmt(x)}" y1="${fmt(padT)}" x2="${fmt(x)}" y2="${fmt(plotBottom)}" stroke="${escapeXml(minorXStroke)}" stroke-width="${fmt(minorXWidth)}"${minorXDash ? ` stroke-dasharray="${minorXDash}"` : ""}/>`,
      );
    }
  }
  if (!isHorizBar && yAxis && yAxis.majorGridlines === false) {
    // explicitly disabled
  } else if (drawMajorYGrid) {
    for (const tick of yScale.ticks) {
      const y = mapY(tick);
      const isZero = !yScale.isLog && Math.abs(tick) < 1e-9;
      const stroke = isZero ? "#64748B" : majorYStroke;
      const width = isZero ? 1 : majorYWidth;
      const dash = isZero ? undefined : majorYDash ?? (isSciPlot ? undefined : "2,2");
      gridParts.push(
        `<line x1="${fmt(padL)}" y1="${fmt(y)}" x2="${fmt(plotRight)}" y2="${fmt(y)}" stroke="${escapeXml(stroke)}" stroke-width="${fmt(width)}"${dash ? ` stroke-dasharray="${dash}"` : ""}/>`,
      );
    }
  }
  if (drawMajorXGrid && xScale) {
    for (const tick of xScale.ticks) {
      const x = isHorizBar ? mapX(tick) : padL + xScale.frac(tick) * plotW;
      const isZero = !xScale.isLog && Math.abs(tick) < 1e-9;
      const stroke = isZero ? "#64748B" : majorXStroke;
      const width = isZero ? 1 : majorXWidth;
      const dash = isZero ? undefined : majorXDash ?? (isSciPlot ? undefined : "2,2");
      gridParts.push(
        `<line x1="${fmt(x)}" y1="${fmt(padT)}" x2="${fmt(x)}" y2="${fmt(plotBottom)}" stroke="${escapeXml(stroke)}" stroke-width="${fmt(width)}"${dash ? ` stroke-dasharray="${dash}"` : ""}/>`,
      );
    }
  }
  parts.push(...gridParts);

  const shouldDrawPlotBorder =
    Boolean(plotBorder && !plotBorder.noLine) ||
    (options.showPlotBorder && !plotBorder?.noLine) ||
    (isSciPlot && !plotBorder?.noLine);
  if (shouldDrawPlotBorder) {
    const pColor = plotBorder?.color ?? "#595959";
    const pWidth = plotBorder?.widthPx ?? 0.9;
    const pDash = dashArrayForOoxml(plotBorder?.dash);
    parts.push(
      `<rect x="${fmt(padL)}" y="${fmt(padT)}" width="${fmt(plotW)}" height="${fmt(plotH)}" fill="none" stroke="${escapeXml(pColor)}" stroke-width="${fmt(pWidth)}"${pDash ? ` stroke-dasharray="${pDash}"` : ""}/>`,
    );
  } else {
    const yAxisStroke = yAxis?.line?.noLine ? undefined : (yAxis?.line?.color ?? "#CBD5E1");
    const yAxisWidth = yAxis?.line?.widthPx ?? 1;
    const xAxisStroke = xAxis?.line?.noLine ? undefined : (xAxis?.line?.color ?? "#CBD5E1");
    const xAxisWidth = xAxis?.line?.widthPx ?? 1;
    if (yAxisStroke) {
      parts.push(
        `<line x1="${fmt(padL)}" y1="${fmt(padT)}" x2="${fmt(padL)}" y2="${fmt(plotBottom)}" stroke="${escapeXml(yAxisStroke)}" stroke-width="${fmt(yAxisWidth)}"/>`,
      );
    }
    if (xAxisStroke) {
      parts.push(
        `<line x1="${fmt(padL)}" y1="${fmt(plotBottom)}" x2="${fmt(plotRight)}" y2="${fmt(plotBottom)}" stroke="${escapeXml(xAxisStroke)}" stroke-width="${fmt(xAxisWidth)}"/>`,
      );
    }
  }

  // Draw tick marks when explicitly enabled (or default outward ticks on scientific plots).
  const drawTick = (
    axis: "x" | "y",
    pos: number,
    mark: string | undefined,
    len: number,
    stroke: string,
  ) => {
    if (!mark || mark === "none") return;
    const lo = mark === "in" ? 0 : mark === "cross" ? -len : -len;
    const hi = mark === "in" ? len : mark === "cross" ? len : 0;
    if (axis === "y") {
      parts.push(
        `<line x1="${fmt(padL + lo)}" y1="${fmt(pos)}" x2="${fmt(padL + hi)}" y2="${fmt(pos)}" stroke="${escapeXml(stroke)}" stroke-width="0.75"/>`,
      );
    } else {
      parts.push(
        `<line x1="${fmt(pos)}" y1="${fmt(plotBottom - hi)}" x2="${fmt(pos)}" y2="${fmt(plotBottom - lo)}" stroke="${escapeXml(stroke)}" stroke-width="0.75"/>`,
      );
    }
  };
  const yMajorMark = yAxis?.majorTickMark ?? (isSciPlot ? "out" : "none");
  const xMajorMark = xAxis?.majorTickMark ?? (isSciPlot ? "out" : "none");
  if (!isHorizBar) {
    for (const tick of yScale.ticks) {
      drawTick("y", mapY(tick), yMajorMark, 3.5, yAxis?.line?.color ?? "#595959");
    }
    if (yScale.isLog && yAxis?.minorTickMark && yAxis.minorTickMark !== "none") {
      for (const tick of yScale.minorTicks) {
        drawTick("y", mapY(tick), yAxis.minorTickMark, 2, yAxis?.line?.color ?? "#7F7F7F");
      }
    }
  }
  if (xScale) {
    for (const tick of xScale.ticks) {
      drawTick("x", mapX(tick), xMajorMark, 3.5, xAxis?.line?.color ?? "#595959");
    }
    if (xScale.isLog && xAxis?.minorTickMark && xAxis.minorTickMark !== "none") {
      for (const tick of xScale.minorTicks) {
        drawTick("x", mapX(tick), xAxis.minorTickMark, 2, xAxis?.line?.color ?? "#7F7F7F");
      }
    }
  }

  const clipId = `hermos-plot-${Math.round(w)}-${Math.round(h)}-${Math.round(padL)}-${Math.round(padT)}`;
  const seriesParts: string[] = [];
  parts.push(
    `<defs><clipPath id="${clipId}"><rect x="${fmt(padL - 4)}" y="${fmt(padT - 4)}" width="${fmt(plotW + 8)}" height="${fmt(plotH + 8)}"/></clipPath></defs>`,
  );

  if (isHorizBar) {
    const catH = plotH / pointCount;
    const barH = Math.max(4, (catH * 0.72) / Math.max(1, series.length));
    const baseLineX = xScale && !xScale.isLog ? mapX(0) : padL;
    for (let ci = 0; ci < pointCount; ci++) {
      series.forEach((s, si) => {
        const val = s.values[ci] ?? 0;
        const xVal = mapX(val);
        const rectX = Math.min(xVal, baseLineX);
        const rectW = Math.max(2, Math.abs(baseLineX - xVal));
        const y = padT + ci * catH + catH * 0.14 + si * barH;
        const cat = categories[ci] || `#${ci + 1}`;
        const color =
          s.pointColors?.[ci] || s.color || activePalette[si % activePalette.length];
        seriesParts.push(
          `<g><title>${escapeXml(`${s.name} — ${cat}: ${val}`)}</title><rect x="${fmt(rectX)}" y="${fmt(y)}" width="${fmt(rectW)}" height="${fmt(Math.max(2, barH - 1))}" fill="${escapeXml(color)}" rx="1.5"/></g>`,
        );
      });
    }
  } else if (chartType === "line" || chartType === "area" || chartType === "scatter") {
    const scatterLineStyle = scatterStyle?.toLowerCase();
    const defaultScatterLine =
      scatterLineStyle === "line" ||
      scatterLineStyle === "linemarker" ||
      scatterLineStyle === "smooth" ||
      scatterLineStyle === "smoothmarker";
    const defaultSmooth =
      scatterLineStyle === "smooth" || scatterLineStyle === "smoothmarker";
    const defaultScatterMarkers =
      !scatterLineStyle ||
      scatterLineStyle === "marker" ||
      scatterLineStyle === "linemarker" ||
      scatterLineStyle === "smoothmarker";

    series.forEach((s, si) => {
      const color =
        s.color ||
        s.marker?.color ||
        activePalette[si % activePalette.length];
      const markerColor = s.marker?.color || color;
      const markerStroke = s.marker?.strokeColor || (s.marker?.noFill ? markerColor : "#FFFFFF");
      const pts: Array<{ x: number; y: number; val: number; xVal?: number; cat: string }> = [];
      if (chartType === "scatter" && scatterNumeric) {
        const count = Math.max(s.xValues?.length ?? 0, s.values.length);
        for (let i = 0; i < count; i++) {
          const xRaw = s.xValues?.[i] ?? Number(categories[i]);
          const xVal = Number.isFinite(xRaw) ? xRaw : i;
          const yVal = s.values[i];
          if (!Number.isFinite(yVal)) continue;
          if ((xScale?.isLog && !(xVal > 0)) || (yScale.isLog && !(yVal > 0))) continue;
          pts.push({
            x: mapX(xVal),
            y: mapY(yVal),
            val: yVal,
            xVal,
            cat: String(xVal),
          });
        }
      } else {
        for (let i = 0; i < pointCount; i++) {
          const x =
            pointCount === 1
              ? padL + plotW / 2
              : padL + (i / Math.max(1, pointCount - 1)) * plotW;
          const yVal = s.values[i] ?? 0;
          const y = mapY(yVal);
          pts.push({ x, y, val: yVal, cat: categories[i] || `#${i + 1}` });
        }
      }

      const drawLine =
        chartType === "scatter"
          ? (s.showLine ?? defaultScatterLine)
          : s.showLine !== false;
      const useSmooth = s.smooth ?? defaultSmooth;
      const lineWidth = Math.max(0.75, s.lineWidthPx ?? 2);
      const polyPts = pts.map((p) => `${fmt(p.x)},${fmt(p.y)}`).join(" ");
      const markerSymbol = s.marker?.symbol;
      const showMarkers =
        markerSymbol !== undefined
          ? markerSymbol.toLowerCase() !== "none"
          : chartType === "scatter"
            ? defaultScatterMarkers
            : true;
      const markerR = Math.max(2, (s.marker?.size ?? 5) * 0.65);

      if (chartType === "area") {
        const baseY = yScale.isLog ? plotBottom : mapY(0);
        const firstX = pts[0]?.x ?? padL;
        const lastX = pts[pts.length - 1]?.x ?? padL;
        seriesParts.push(
          `<polygon points="${fmt(firstX)},${fmt(baseY)} ${polyPts} ${fmt(lastX)},${fmt(baseY)}" fill="${escapeXml(color)}" fill-opacity="0.18"/>`,
        );
      }
      if (drawLine && pts.length > 1) {
        if (useSmooth && pts.length > 2) {
          seriesParts.push(
            `<path fill="none" stroke="${escapeXml(color)}" stroke-width="${fmt(lineWidth)}" stroke-linejoin="round" stroke-linecap="round" d="${buildSmoothPath(pts)}"/>`,
          );
        } else {
          seriesParts.push(
            `<polyline fill="none" stroke="${escapeXml(color)}" stroke-width="${fmt(lineWidth)}" stroke-linejoin="round" stroke-linecap="round" points="${polyPts}"/>`,
          );
        }
      }
      if (showMarkers) {
        pts.forEach((p, pi) => {
          const ptFill = s.pointColors?.[pi] || markerColor;
          const shape = renderMarkerShape(
            markerSymbol,
            p.x,
            p.y,
            markerR,
            ptFill,
            markerStroke,
            Boolean(s.marker?.noFill),
          );
          if (!shape) return;
          const tooltip =
            chartType === "scatter" && scatterNumeric
              ? `${s.name} — ${formatTickValue(p.xVal ?? 0)}, ${formatTickValue(p.val)}`
              : `${s.name} — ${p.cat}: ${p.val}`;
          seriesParts.push(`<g><title>${escapeXml(tooltip)}</title>${shape}</g>`);
        });
      }
    });
  } else {
    const catW = plotW / pointCount;
    const barW = Math.max(4, (catW * 0.72) / Math.max(1, series.length));
    const baseLineY = yZeroLine;
    for (let ci = 0; ci < pointCount; ci++) {
      series.forEach((s, si) => {
        const val = s.values[ci] ?? 0;
        const yVal = mapY(val);
        const rectY = Math.min(yVal, baseLineY);
        const rectH = Math.max(2, Math.abs(baseLineY - yVal));
        const x = padL + ci * catW + catW * 0.14 + si * barW;
        const cat = categories[ci] || `#${ci + 1}`;
        const color =
          s.pointColors?.[ci] || s.color || activePalette[si % activePalette.length];
        seriesParts.push(
          `<g><title>${escapeXml(`${s.name} — ${cat}: ${val}`)}</title><rect x="${fmt(x)}" y="${fmt(rectY)}" width="${fmt(Math.max(2, barW - 1))}" height="${fmt(rectH)}" fill="${escapeXml(color)}" rx="1.5"/></g>`,
        );
      });
    }
  }
  parts.push(`<g clip-path="url(#${clipId})">${seriesParts.join("")}</g>`);

  const xLabelColor = xAxis?.labelColor ?? labelColorDefault;
  const yLabelColor = yAxis?.labelColor ?? labelColorDefault;
  const xTitleColor = xAxis?.titleColor ?? "#1E293B";
  const yTitleColor = yAxis?.titleColor ?? "#1E293B";
  if (isHorizBar) {
    categories.slice(0, pointCount).forEach((cat, ci) => {
      const y = padT + ((ci + 0.5) / pointCount) * plotH + textYOffset;
      const label = cat.length > 10 ? `${cat.slice(0, 9)}…` : cat;
      parts.push(
        `<text x="${fmt(padL - 6)}" y="${fmt(y)}" text-anchor="end" font-size="${fmt(yLabelFontSize)}" fill="${escapeXml(yLabelColor)}">${escapeXml(label)}</text>`,
      );
    });
    if (xScale) {
      for (const tick of xScale.ticks) {
        const x = mapX(tick);
        parts.push(
          `<text x="${fmt(x)}" y="${fmt(plotBottom + xLabelFontSize + 5)}" text-anchor="middle" font-size="${fmt(xLabelFontSize)}" fill="${escapeXml(xLabelColor)}">${escapeXml(formatAxisTick(tick, xScale.isLog, xAxis?.numFmt))}</text>`,
        );
      }
    }
  } else {
    for (const tick of yScale.ticks) {
      const y = mapY(tick);
      parts.push(
        `<text x="${fmt(padL - 6)}" y="${fmt(y + textYOffset)}" text-anchor="end" font-size="${fmt(yLabelFontSize)}" fill="${escapeXml(yLabelColor)}">${escapeXml(formatAxisTick(tick, yScale.isLog, yAxis?.numFmt))}</text>`,
      );
    }
    if (scatterNumeric && xScale) {
      for (const tick of xScale.ticks) {
        const x = padL + xScale.frac(tick) * plotW;
        parts.push(
          `<text x="${fmt(x)}" y="${fmt(plotBottom + xLabelFontSize + 5)}" text-anchor="middle" font-size="${fmt(xLabelFontSize)}" fill="${escapeXml(xLabelColor)}">${escapeXml(formatAxisTick(tick, xScale.isLog, xAxis?.numFmt))}</text>`,
        );
      }
    } else {
      const labelStep = Math.max(
        1,
        Math.ceil(pointCount / Math.max(2, Math.floor(plotW / Math.max(30, xLabelFontSize * 6)))),
      );
      categories.slice(0, pointCount).forEach((cat, ci) => {
        if (ci % labelStep !== 0) return;
        const x =
          pointCount === 1
            ? padL + plotW / 2
            : padL + ((ci + 0.5) / pointCount) * plotW;
        const label = cat.length > 10 ? `${cat.slice(0, 9)}…` : cat;
        parts.push(
          `<text x="${fmt(x)}" y="${fmt(plotBottom + xLabelFontSize + 5)}" text-anchor="middle" font-size="${fmt(xLabelFontSize)}" fill="${escapeXml(xLabelColor)}">${escapeXml(label)}</text>`,
        );
      });
    }
  }

  if (hasXTitle && xAxis?.title) {
    parts.push(
      `<text x="${fmt(padL + plotW / 2)}" y="${fmt(h - 5)}" text-anchor="middle" font-size="${fmt(xTitleFontSize)}" font-weight="${xAxis.titleBold === false ? "400" : "600"}" fill="${escapeXml(xTitleColor)}">${escapeXml(xAxis.title)}</text>`,
    );
  }
  if (hasYTitle && yAxis?.title && !isHorizBar) {
    const tx = Math.max(yTitleFontSize, Math.round(yTitleFontSize * 0.95) + 3);
    const ty = padT + plotH / 2;
    parts.push(
      `<text x="${fmt(tx)}" y="${fmt(ty)}" text-anchor="middle" font-size="${fmt(yTitleFontSize)}" font-weight="${yAxis.titleBold === false ? "400" : "600"}" fill="${escapeXml(yTitleColor)}" transform="rotate(-90 ${fmt(tx)} ${fmt(ty)})">${escapeXml(yAxis.title)}</text>`,
    );
  }

  return parts.join("");
}

export function renderOfficeChartSvg(
  model: OfficeChartModel,
  options: OfficeChartSvgOptions = {},
): string {
  const w = options.width ?? 340;
  const h = options.height ?? 190;
  const inner = renderOfficeChartSvgInner(model, options);
  const background = options.background
    ? `<rect width="${fmt(w)}" height="${fmt(h)}" fill="${escapeXml(options.background)}"/>`
    : "";
  const drawBorder =
    Boolean(model.chartBorder && !model.chartBorder.noLine) ||
    Boolean(options.showChartBorder && !model.chartBorder?.noLine);
  let borderRect = "";
  if (drawBorder) {
    const stroke = model.chartBorder?.color ?? "#868686";
    const strokeWidth = model.chartBorder?.widthPx ?? 0.9;
    const inset = strokeWidth / 2;
    const dash = dashArrayForOoxml(model.chartBorder?.dash);
    borderRect = `<rect x="${fmt(inset)}" y="${fmt(inset)}" width="${fmt(Math.max(1, w - strokeWidth))}" height="${fmt(Math.max(1, h - strokeWidth))}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${fmt(strokeWidth)}"${dash ? ` stroke-dasharray="${dash}"` : ""}/>`;
  }
  const fontFamily =
    options.fontFamily ||
    model.defaultFontFamily ||
    "Calibri, Segoe UI, Arial, sans-serif";
  const aria = escapeXml(model.title || `${model.chartType} chart`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(w)}" height="${fmt(h)}" viewBox="0 0 ${fmt(w)} ${fmt(h)}" preserveAspectRatio="xMidYMid meet" font-family="${escapeXml(fontFamily)}" role="img" aria-label="${aria}">${background}${inner}${borderRect}</svg>`;
}
