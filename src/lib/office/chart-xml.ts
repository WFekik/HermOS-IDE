import {
  EMU_PER_PIXEL,
  attrVal,
  childElements,
  collectDescendants,
  firstChild,
  numAttr,
  parseXml,
  resolveDrawingColor,
  type XmlNode,
} from "./xml-core";
import type {
  OfficeChartAxis,
  OfficeChartLineStyle,
  OfficeChartMarker,
  OfficeChartModel,
  OfficeChartSeries,
  OfficeChartType,
} from "./chart-model";

export interface ParsedDrawingChartSeries extends OfficeChartSeries {
  formula?: string;
  catFormula?: string;
}

export interface ParsedDrawingChart extends OfficeChartModel {
  series: ParsedDrawingChartSeries[];
}

export interface ParseDrawingChartOptions {
  chartColorPalette?: string[];
}

function buildThemeAccentPalette(themeColors: Record<string, string>): string[] {
  const out: string[] = [];
  for (let i = 1; i <= 6; i++) {
    const raw = themeColors[`accent${i}`];
    if (raw) out.push(raw.startsWith("#") ? raw : `#${raw}`);
  }
  return out;
}

/** Parses Office 2013+ chart color style parts (`word/charts/colors*.xml`). */
export function parseChartColorStyleXmlText(
  xml: string | null | undefined,
  themeColors: Record<string, string>,
): string[] {
  if (!xml) return [];
  const doc = parseXml(xml);
  if (!doc) return [];
  const colors: string[] = [];
  for (const child of childElements(doc)) {
    const resolved = resolveDrawingColor(
      { tag: "wrap", local: "wrap", attrs: {}, text: "", children: [child] },
      themeColors,
    );
    if (resolved) colors.push(resolved);
  }
  return colors;
}

function sortChartPointsByIdx(pts: XmlNode[]): XmlNode[] {
  if (pts.length <= 1) return pts;
  const hasIdx = pts.every((pt) => numAttr(pt, "idx") !== undefined);
  if (!hasIdx) return pts;
  return pts.slice().sort((a, b) => (numAttr(a, "idx") ?? 0) - (numAttr(b, "idx") ?? 0));
}

interface ChartPoints {
  raw: string[];
  numbers: number[];
  hasNonNumeric: boolean;
}

function readChartPoints(node: XmlNode | undefined, numeric: boolean): ChartPoints {
  const raw: string[] = [];
  const numbers: number[] = [];
  let hasNonNumeric = false;
  if (!node) return { raw, numbers, hasNonNumeric };
  const multiLvl = collectDescendants(node, "lvl")[0];
  const ptSource = sortChartPointsByIdx(
    multiLvl ? childElements(multiLvl, "pt") : collectDescendants(node, "pt"),
  );
  for (const pt of ptSource) {
    const value = (firstChild(pt, "v")?.text ?? "").trim();
    raw.push(value);
    const parsed = value === "" ? NaN : Number(value);
    if (numeric) {
      if (Number.isFinite(parsed)) {
        numbers.push(parsed);
      } else {
        hasNonNumeric = true;
        numbers.push(NaN);
      }
    } else {
      if (!Number.isFinite(parsed)) hasNonNumeric = true;
      numbers.push(Number.isFinite(parsed) ? parsed : NaN);
    }
  }
  return { raw, numbers, hasNonNumeric };
}

function readChartTitle(titleNode: XmlNode | undefined): string | undefined {
  if (!titleNode) return undefined;
  return (
    collectDescendants(titleNode, "t")
      .map((t) => t.text)
      .join("")
      .trim() ||
    collectDescendants(titleNode, "v")[0]?.text.trim() ||
    undefined
  );
}

function readChartMarker(
  ser: XmlNode,
  themeColors: Record<string, string>,
): OfficeChartMarker | undefined {
  const markerEl = firstChild(ser, "marker");
  if (!markerEl) return undefined;
  const symbol = attrVal(firstChild(markerEl, "symbol")) || undefined;
  const size = numAttr(firstChild(markerEl, "size"), "val");
  const spPr = firstChild(markerEl, "spPr");
  const noFill = Boolean(spPr && firstChild(spPr, "noFill"));
  const color = resolveDrawingColor(firstChild(spPr, "solidFill"), themeColors);
  const strokeColor = resolveDrawingColor(firstChild(firstChild(spPr, "ln"), "solidFill"), themeColors);
  if (!symbol && size === undefined && !color && !strokeColor && !noFill) return undefined;
  return {
    ...(symbol ? { symbol } : {}),
    ...(size !== undefined ? { size: Math.min(72, Math.max(2, size)) } : {}),
    ...(color ? { color } : {}),
    ...(strokeColor ? { strokeColor } : {}),
    ...(noFill ? { noFill } : {}),
  };
}

function readSeriesPointColors(
  ser: XmlNode,
  themeColors: Record<string, string>,
): Array<string | undefined> | undefined {
  const dPts = childElements(ser, "dPt");
  if (dPts.length === 0) return undefined;
  const out: Array<string | undefined> = [];
  let anyFound = false;
  for (const dPt of dPts) {
    const idx = numAttr(firstChild(dPt, "idx"), "val");
    if (idx === undefined || idx < 0 || idx > 512) continue;
    const spPr = firstChild(dPt, "spPr");
    const color =
      resolveDrawingColor(firstChild(spPr, "solidFill"), themeColors) ??
      resolveDrawingColor(firstChild(firstChild(spPr, "ln"), "solidFill"), themeColors);
    if (color) {
      out[idx] = color;
      anyFound = true;
    }
  }
  return anyFound ? out : undefined;
}

function readLineStyle(
  spPr: XmlNode | undefined,
  themeColors: Record<string, string>,
): OfficeChartLineStyle | undefined {
  const ln = firstChild(spPr, "ln");
  if (!ln) return undefined;
  if (firstChild(ln, "noFill")) return { noLine: true };
  const color = resolveDrawingColor(firstChild(ln, "solidFill"), themeColors);
  const widthRaw = numAttr(ln, "w");
  const widthPx =
    widthRaw !== undefined && widthRaw > 0
      ? Math.max(0.5, Math.min(8, widthRaw / EMU_PER_PIXEL))
      : undefined;
  const dash = attrVal(firstChild(ln, "prstDash")) || undefined;
  if (!color && widthPx === undefined && !dash) return undefined;
  return {
    ...(color ? { color } : {}),
    ...(widthPx !== undefined ? { widthPx } : {}),
    ...(dash && dash !== "solid" ? { dash } : {}),
  };
}

interface ParsedTextStyle {
  fontSizePx?: number;
  color?: string;
  fontFamily?: string;
  bold?: boolean;
}

function readTextProps(
  container: XmlNode | undefined,
  themeColors: Record<string, string>,
): ParsedTextStyle {
  if (!container) return {};
  const rPr =
    collectDescendants(container, "defRPr")[0] ??
    collectDescendants(container, "rPr")[0];
  if (!rPr) return {};
  const sz = numAttr(rPr, "sz");
  // DrawingML sz is in hundredths of a point; 1pt = 96/72 px.
  const fontSizePx =
    sz !== undefined && sz > 0
      ? Math.max(6, Math.min(40, (sz / 100) * (96 / 72)))
      : undefined;
  const color = resolveDrawingColor(firstChild(rPr, "solidFill"), themeColors);
  const latin = firstChild(rPr, "latin");
  const fontFamily = attrVal(latin, "typeface") || undefined;
  const bAttr = attrVal(rPr, "b");
  const bold = bAttr === "1" || bAttr === "true" ? true : bAttr === "0" || bAttr === "false" ? false : undefined;
  return {
    ...(fontSizePx !== undefined ? { fontSizePx } : {}),
    ...(color ? { color } : {}),
    ...(fontFamily && !fontFamily.startsWith("+") ? { fontFamily } : {}),
    ...(bold !== undefined ? { bold } : {}),
  };
}

function readGridlineInfo(
  axisEl: XmlNode,
  local: "majorGridlines" | "minorGridlines",
  themeColors: Record<string, string>,
): { enabled: boolean; style?: OfficeChartLineStyle } {
  const grid = firstChild(axisEl, local);
  if (!grid) return { enabled: false };
  const spPr = firstChild(grid, "spPr");
  if (spPr && firstChild(spPr, "noFill")) return { enabled: false };
  const style = readLineStyle(spPr, themeColors);
  if (style?.noLine) return { enabled: false };
  return { enabled: true, ...(style ? { style } : {}) };
}

interface ParsedAxis {
  axis: OfficeChartAxis;
  pos?: string;
  isValAx: boolean;
}

function readChartAxis(axisEl: XmlNode, themeColors: Record<string, string>): ParsedAxis {
  const scaling = firstChild(axisEl, "scaling");
  const logBase = numAttr(firstChild(scaling, "logBase"), "val");
  const min = numAttr(firstChild(scaling, "min"), "val");
  const max = numAttr(firstChild(scaling, "max"), "val");
  const majorUnit = numAttr(firstChild(axisEl, "majorUnit"), "val");
  const minorUnit = numAttr(firstChild(axisEl, "minorUnit"), "val");
  const numFmtEl = firstChild(axisEl, "numFmt");
  const numFmt = attrVal(numFmtEl, "formatCode") || undefined;
  const rawSourceLinked = attrVal(numFmtEl, "sourceLinked");
  const numFmtSourceLinked =
    rawSourceLinked === "1" || rawSourceLinked === "true"
      ? true
      : rawSourceLinked === "0" || rawSourceLinked === "false"
        ? false
        : undefined;
  const majorTickMark = attrVal(firstChild(axisEl, "majorTickMark")) || undefined;
  const minorTickMark = attrVal(firstChild(axisEl, "minorTickMark")) || undefined;
  const tickLblPos = attrVal(firstChild(axisEl, "tickLblPos")) || undefined;
  const titleEl = firstChild(axisEl, "title");
  const title = readChartTitle(titleEl);
  const titleStyle = readTextProps(titleEl, themeColors);
  const labelStyle = readTextProps(firstChild(axisEl, "txPr"), themeColors);
  const line = readLineStyle(firstChild(axisEl, "spPr"), themeColors);
  const majorGrid = readGridlineInfo(axisEl, "majorGridlines", themeColors);
  const minorGrid = readGridlineInfo(axisEl, "minorGridlines", themeColors);
  return {
    axis: {
      ...(title ? { title } : {}),
      ...(titleStyle.fontSizePx !== undefined ? { titleFontSizePx: titleStyle.fontSizePx } : {}),
      ...(titleStyle.color ? { titleColor: titleStyle.color } : {}),
      ...(titleStyle.bold !== undefined ? { titleBold: titleStyle.bold } : {}),
      ...(logBase !== undefined && logBase > 1 ? { logBase } : {}),
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(majorUnit !== undefined && majorUnit > 0 ? { majorUnit } : {}),
      ...(minorUnit !== undefined && minorUnit > 0 ? { minorUnit } : {}),
      ...(numFmt ? { numFmt } : {}),
      ...(numFmtSourceLinked !== undefined ? { numFmtSourceLinked } : {}),
      ...(majorTickMark ? { majorTickMark } : {}),
      ...(minorTickMark ? { minorTickMark } : {}),
      ...(tickLblPos ? { tickLblPos } : {}),
      ...(line ? { line } : {}),
      majorGridlines: majorGrid.enabled,
      minorGridlines: minorGrid.enabled,
      ...(majorGrid.style ? { majorGridlineStyle: majorGrid.style } : {}),
      ...(minorGrid.style ? { minorGridlineStyle: minorGrid.style } : {}),
      ...(labelStyle.fontSizePx !== undefined ? { labelFontSizePx: labelStyle.fontSizePx } : {}),
      ...(labelStyle.color ? { labelColor: labelStyle.color } : {}),
      ...(labelStyle.fontFamily ? { labelFontFamily: labelStyle.fontFamily } : {}),
    },
    pos: attrVal(firstChild(axisEl, "axPos")) || undefined,
    isValAx: axisEl.local === "valAx",
  };
}

export function parseDrawingChartXmlText(
  xml: string | null | undefined,
  themeColors: Record<string, string>,
  options: ParseDrawingChartOptions = {},
): ParsedDrawingChart | null {
  if (!xml) return null;
  const doc = parseXml(xml);
  if (!doc) return null;

  const chartEl = firstChild(doc, "chart");
  const title = readChartTitle(firstChild(chartEl, "title"));
  const plotArea = firstChild(chartEl, "plotArea");
  if (!plotArea) return null;

  const legendEl = firstChild(chartEl, "legend");
  const showLegend = Boolean(legendEl);
  const rawLegendPos = attrVal(firstChild(legendEl, "legendPos"));
  const legendPos =
    rawLegendPos === "t" ||
    rawLegendPos === "b" ||
    rawLegendPos === "l" ||
    rawLegendPos === "r" ||
    rawLegendPos === "tr"
      ? rawLegendPos
      : undefined;

  const chartSpPr = firstChild(doc, "spPr");
  const plotSpPr = firstChild(plotArea, "spPr");
  const chartBg = resolveDrawingColor(firstChild(chartSpPr, "solidFill"), themeColors);
  const plotBg = resolveDrawingColor(firstChild(plotSpPr, "solidFill"), themeColors);
  const chartBorder = readLineStyle(chartSpPr, themeColors);
  const plotBorder = readLineStyle(plotSpPr, themeColors);
  const defaultText = readTextProps(firstChild(doc, "txPr"), themeColors);

  const customPalette = options.chartColorPalette?.filter(Boolean) ?? [];
  const themePalette = buildThemeAccentPalette(themeColors);
  const palette = customPalette.length > 0 ? customPalette : themePalette;

  const chartNodes: XmlNode[] = [];
  let chartType: OfficeChartType = "other";

  for (const child of childElements(plotArea)) {
    let detected: OfficeChartType | null = null;
    switch (child.local) {
      case "barChart":
      case "bar3DChart": {
        const barDir = attrVal(firstChild(child, "barDir"));
        detected = barDir === "bar" ? "bar" : "col";
        break;
      }
      case "lineChart":
      case "line3DChart":
        detected = "line";
        break;
      case "pieChart":
      case "pie3DChart":
        detected = "pie";
        break;
      case "doughnutChart":
        detected = "doughnut";
        break;
      case "areaChart":
      case "area3DChart":
        detected = "area";
        break;
      case "scatterChart":
        detected = "scatter";
        break;
    }
    if (detected) {
      if (chartNodes.length === 0) chartType = detected;
      chartNodes.push(child);
    }
  }

  if (chartNodes.length === 0) return null;

  const categories: string[] = [];
  const series: ParsedDrawingChartSeries[] = [];
  let inferredXNumFmt: string | undefined;
  let inferredYNumFmt: string | undefined;

  for (const chartNode of chartNodes) {
    for (const ser of childElements(chartNode, "ser")) {
      const txNode = firstChild(ser, "tx");
      const name =
        collectDescendants(txNode, "v")[0]?.text.trim() ||
        collectDescendants(txNode, "t")
          .map((t) => t.text)
          .join("")
          .trim() ||
        `Series ${series.length + 1}`;
      const spPr = firstChild(ser, "spPr");
      const ln = firstChild(spPr, "ln");
      const marker = readChartMarker(ser, themeColors);
      const pointColors = readSeriesPointColors(ser, themeColors);
      const explicitLineColor =
        resolveDrawingColor(firstChild(spPr, "solidFill"), themeColors) ??
        resolveDrawingColor(firstChild(ln, "solidFill"), themeColors);
      const paletteColor = palette.length > 0 ? palette[series.length % palette.length] : undefined;
      const color =
        explicitLineColor ??
        marker?.color ??
        marker?.strokeColor ??
        paletteColor;

      const catNode = firstChild(ser, "cat");
      const xValNode = firstChild(ser, "xVal");
      if (!inferredXNumFmt && xValNode) {
        const fc = collectDescendants(xValNode, "formatCode")[0]?.text.trim();
        if (fc && !/^general$/i.test(fc)) inferredXNumFmt = fc;
      }
      const catFormula = catNode ? collectDescendants(catNode, "f")[0]?.text.trim() : undefined;
      const catPoints = readChartPoints(catNode ?? xValNode, false);
      if (categories.length === 0 && catPoints.raw.length > 0) {
        categories.push(...catPoints.raw);
      }
      const xPoints = readChartPoints(xValNode, true);
      const xValues = xPoints.raw.length > 0 && !xPoints.hasNonNumeric ? xPoints.numbers : undefined;

      const valNode = firstChild(ser, "val") ?? firstChild(ser, "yVal");
      if (!inferredYNumFmt && valNode) {
        const fc = collectDescendants(valNode, "formatCode")[0]?.text.trim();
        if (fc && !/^general$/i.test(fc)) inferredYNumFmt = fc;
      }
      const formula = valNode ? collectDescendants(valNode, "f")[0]?.text.trim() : undefined;
      const valuePoints = readChartPoints(valNode, false);
      const values = valuePoints.raw.map((_, i) => {
        const n = valuePoints.numbers[i];
        return Number.isFinite(n) ? n : 0;
      });

      let showLine: boolean | undefined;
      let lineWidthPx: number | undefined;
      if (ln) {
        showLine = !firstChild(ln, "noFill");
        const widthRaw = numAttr(ln, "w");
        if (widthRaw !== undefined && widthRaw > 0) {
          lineWidthPx = Math.max(0.5, widthRaw / EMU_PER_PIXEL);
        }
      } else if (spPr && firstChild(spPr, "noFill")) {
        showLine = false;
      }

      const smoothEl = firstChild(ser, "smooth");
      const smoothVal = attrVal(smoothEl);
      const smooth = smoothVal === "1" || smoothVal === "true" ? true : undefined;

      series.push({
        name,
        values,
        ...(color ? { color } : {}),
        ...(pointColors ? { pointColors } : {}),
        ...(xValues ? { xValues } : {}),
        ...(marker ? { marker } : {}),
        ...(showLine !== undefined ? { showLine } : {}),
        ...(lineWidthPx !== undefined ? { lineWidthPx } : {}),
        ...(smooth !== undefined ? { smooth } : {}),
        ...(formula ? { formula } : {}),
        ...(catFormula ? { catFormula } : {}),
      });
    }
  }

  const parsedAxes = childElements(plotArea)
    .filter((el) => ["catAx", "valAx", "dateAx", "serAx"].includes(el.local))
    .map((el) => readChartAxis(el, themeColors));
  const xAxisParsed =
    parsedAxes.find((a) => a.pos === "b" || a.pos === "t") ??
    parsedAxes.find((a) => !a.isValAx) ??
    parsedAxes[0];
  const yAxisParsed =
    parsedAxes.find((a) => a.pos === "l" || a.pos === "r") ??
    parsedAxes.find((a) => a.isValAx && a !== xAxisParsed) ??
    parsedAxes.find((a) => a !== xAxisParsed) ??
    parsedAxes[0];

  if (xAxisParsed && inferredXNumFmt && xAxisParsed.axis.numFmtSourceLinked !== false) {
    if (!xAxisParsed.axis.numFmt || /^general$/i.test(xAxisParsed.axis.numFmt)) {
      xAxisParsed.axis.numFmt = inferredXNumFmt;
    }
  }
  if (yAxisParsed && inferredYNumFmt && yAxisParsed.axis.numFmtSourceLinked !== false) {
    if (!yAxisParsed.axis.numFmt || /^general$/i.test(yAxisParsed.axis.numFmt)) {
      yAxisParsed.axis.numFmt = inferredYNumFmt;
    }
  }

  const scatterStyle =
    chartType === "scatter"
      ? attrVal(firstChild(chartNodes[0], "scatterStyle")) || undefined
      : undefined;

  return {
    chartType,
    ...(title ? { title } : {}),
    categories,
    series,
    ...(palette.length > 0 ? { palette } : {}),
    showLegend,
    ...(legendPos ? { legendPos } : {}),
    ...(plotBg ? { plotBg } : {}),
    ...(chartBg ? { chartBg } : {}),
    ...(chartBorder ? { chartBorder } : {}),
    ...(plotBorder ? { plotBorder } : {}),
    ...(defaultText.fontFamily ? { defaultFontFamily: defaultText.fontFamily } : {}),
    ...(defaultText.fontSizePx !== undefined ? { defaultFontSizePx: defaultText.fontSizePx } : {}),
    ...(defaultText.color ? { defaultTextColor: defaultText.color } : {}),
    ...(xAxisParsed ? { xAxis: xAxisParsed.axis } : {}),
    ...(yAxisParsed ? { yAxis: yAxisParsed.axis } : {}),
    ...(scatterStyle ? { scatterStyle } : {}),
  };
}
