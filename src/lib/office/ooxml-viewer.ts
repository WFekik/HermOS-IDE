import path from "path";
import fs from "fs/promises";
import { existsSync } from "fs";
import AdmZip from "adm-zip";
import {
  DEFAULT_THEME_COLORS,
  EMU_PER_PIXEL,
  EMU_PER_POINT,
  MAX_MEDIA_COUNT,
  MAX_XML_ENTRY_BYTES,
  MediaLoaderState,
  MtimeLruCache,
  ParsedTheme,
  RelEntry,
  XmlElementSpan,
  XmlNode,
  attrVal,
  childElements,
  collectDescendants,
  collectPlainText,
  decodeXmlEntities,
  ensureContentTypesDefault,
  ensureContentTypesOverride,
  escapeXmlText,
  expandAlternateContent,
  findBalancedElementSpans,
  firstChild,
  inferRasterDimensionsPx,
  loadSafeMediaDataUri,
  normalizeHex6,
  notifyOfficeFileMutated,
  numAttr,
  parseBoolProp,
  parseCoreProps,
  parseDrawingChartXml,
  parseRelationships,
  parseThemeColors,
  parseXml,
  readBoundedImageFile,
  readZipEntryText,
  readZipEntryTextStrict,
  registerOfficeCacheInvalidator,
  resolveDrawingColor,
  resolveZipTarget,
  sanitizeExternalHref,
  stripOrphanedRels,
  upsertRelationship,
  upsertXmlChild,
} from "./xml-utils";
import type { OfficeChartModel, OfficeChartSeries } from "./chart-model";
import {
  EditOfficeFileOptions,
  RealXlsxView,
  XlsxApplyStyleSpec,
  XlsxBorderStyle,
  XlsxCellStyle,
  XlsxCellView,
  XlsxChartSeriesInput,
  XlsxChartSeriesView,
  XlsxChartView,
  XlsxEditOperation,
  XlsxEditResult,
  XlsxImageView,
  XlsxMergeRange,
  XlsxSheetView,
  XlsxSheetWindow,
  XlsxWindowOptions,
  editXlsxWorkbook,
  evaluateSheetFormulas,
  extractSpreadsheetText,
  extractXlsxSheetWindow,
  formatExcelValue,
  formatSpreadsheetTextFromView,
  parseDelimitedSpreadsheet,
  parseRangeRef,
  parseXlsxBuffer,
  sliceXlsxViewWindow,
} from "./xlsx-engine";
import {
  LibreOfficeConvertOptions,
  LibreOfficeConvertResult,
  convertOfficeWithLibreOffice,
  detectLibreOfficeBinary,
} from "./libreoffice";

export type {
  EditOfficeFileOptions,
  RealXlsxView,
  XlsxSheetView,
  XlsxSheetWindow,
  XlsxWindowOptions,
  XlsxCellView,
  XlsxCellStyle,
  XlsxMergeRange,
  XlsxApplyStyleSpec,
  XlsxBorderStyle,
  XlsxChartSeriesInput,
  XlsxChartSeriesView,
  XlsxChartView,
  XlsxImageView,
  XlsxEditOperation,
  XlsxEditResult,
  LibreOfficeConvertOptions,
  LibreOfficeConvertResult,
};
export {
  editXlsxWorkbook,
  parseXlsxBuffer,
  parseDelimitedSpreadsheet,
  extractSpreadsheetText,
  extractXlsxSheetWindow,
  formatSpreadsheetTextFromView,
  sliceXlsxViewWindow,
  evaluateSheetFormulas,
  formatExcelValue,
  stripOrphanedRels,
  detectLibreOfficeBinary,
  convertOfficeWithLibreOffice,
};

const MAX_DOCX_BLOCKS = 4000;
const MAX_PPTX_SLIDES = 150;

const WORD_HIGHLIGHT_MAP: Record<string, string> = {
  yellow: "#fef08a",
  green: "#bbf7d0",
  cyan: "#a5f3fc",
  magenta: "#f5d0fe",
  blue: "#bfdbfe",
  red: "#fecaca",
  darkBlue: "#93c5fd",
  darkCyan: "#67e8f9",
  darkGreen: "#86efac",
  darkMagenta: "#e9d5ff",
  darkRed: "#fca5a5",
  darkYellow: "#fde047",
  darkGray: "#d1d5db",
  lightGray: "#e5e7eb",
  black: "#cbd5e1",
};

export interface RealRunStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  superscript?: boolean;
  subscript?: boolean;
  color?: string;
  highlight?: string;
  fontSizePt?: number;
  fontFamily?: string;
  href?: string;
}

export interface RealInlineImage {
  dataUri: string;
  alt?: string;
  widthPx?: number;
  heightPx?: number;
}

export interface RealInlineChart extends OfficeChartModel {
  widthPx?: number;
  heightPx?: number;
}

export type RealInlineSegment =
  | { kind: "text"; text: string; style?: RealRunStyle }
  | { kind: "break" }
  | { kind: "tab" }
  | { kind: "image"; image: RealInlineImage }
  | { kind: "chart"; chart: RealInlineChart };

export interface DocxPageSetup {
  widthPt: number;
  heightPt: number;
  marginTopPt: number;
  marginRightPt: number;
  marginBottomPt: number;
  marginLeftPt: number;
}

export interface DocxParagraphBlock {
  kind: "paragraph";
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  isTitle?: boolean;
  isSubtitle?: boolean;
  align?: "left" | "center" | "right" | "justify";
  spaceBeforePt?: number;
  spaceAfterPt?: number;
  lineHeight?: number;
  indentLeftPt?: number;
  listMarker?: string;
  listLevel?: number;
  isOrdered?: boolean;
  backgroundColor?: string;
  borderTop?: string;
  borderRight?: string;
  borderBottom?: string;
  borderLeft?: string;
  runs: RealInlineSegment[];
}

export interface DocxTableCell {
  colSpan: number;
  rowSpan: number;
  colIndex?: number;
  rawCellIndex?: number;
  vMerge?: "restart" | "continue";
  backgroundColor?: string;
  verticalAlign?: "top" | "middle" | "bottom";
  paddingPt?: { top: number; right: number; bottom: number; left: number };
  borders?: {
    top?: string;
    right?: string;
    bottom?: string;
    left?: string;
  };
  blocks: DocxParagraphBlock[];
}

export interface DocxTableRawCellInfo {
  rawCellIndex: number;
  colIndex: number;
  colSpan: number;
  vMerge?: "restart" | "continue";
  text: string;
}

export interface DocxTableRow {
  isHeader?: boolean;
  cells: DocxTableCell[];
  rawCellGrid?: DocxTableRawCellInfo[];
}

export interface DocxTableBlock {
  kind: "table";
  colWidthsPct?: number[];
  borderColor?: string;
  rows: DocxTableRow[];
}

export interface DocxPageBreakBlock {
  kind: "pageBreak";
}

export type DocxBlock = DocxParagraphBlock | DocxTableBlock | DocxPageBreakBlock;

export interface RealDocxView {
  kind: "docx";
  title?: string;
  author?: string;
  pageSetup: DocxPageSetup;
  headerText?: string;
  footerText?: string;
  blocks: DocxBlock[];
  mediaCount: number;
  truncated?: boolean;
}

export interface PptxParagraph {
  align?: "left" | "center" | "right" | "justify";
  level?: number;
  bullet?: string;
  spaceBeforePt?: number;
  spaceAfterPt?: number;
  lineHeight?: number;
  runs: RealInlineSegment[];
}

export interface PptxFrame {
  leftPct: number;
  topPct: number;
  widthPct: number;
  heightPct: number;
  rotationDeg?: number;
  flipH?: boolean;
  flipV?: boolean;
}

export type PptxShapeGeometry =
  | "rect"
  | "roundRect"
  | "ellipse"
  | "line"
  | "triangle"
  | "rightArrow"
  | "leftArrow"
  | "upArrow"
  | "downArrow"
  | "diamond"
  | "other";

export interface PptxShapeElement {
  kind: "shape";
  frame: PptxFrame;
  geometry?: PptxShapeGeometry;
  fillColor?: string;
  gradientCss?: string;
  borderColor?: string;
  borderWidthPx?: number;
  borderRadiusPct?: number;
  lineStartArrow?: string;
  lineEndArrow?: string;
  verticalAlign?: "top" | "middle" | "bottom";
  paddingPt?: { top: number; right: number; bottom: number; left: number };
  paragraphs: PptxParagraph[];
}

export interface PptxImageElement {
  kind: "image";
  frame: PptxFrame;
  dataUri: string;
  alt?: string;
  opacity?: number;
}

export interface PptxTableCell {
  colSpan: number;
  rowSpan: number;
  fillColor?: string;
  borderColor?: string;
  verticalAlign?: "top" | "middle" | "bottom";
  paragraphs: PptxParagraph[];
}

export interface PptxTableElement {
  kind: "table";
  frame: PptxFrame;
  colWidthsPct: number[];
  rows: PptxTableCell[][];
}

export type PptxChartSeries = OfficeChartSeries;

export interface PptxChartElement extends Omit<OfficeChartModel, "series"> {
  kind: "chart";
  frame: PptxFrame;
  series: PptxChartSeries[];
}

export type PptxElement =
  | PptxShapeElement
  | PptxImageElement
  | PptxTableElement
  | PptxChartElement;

export interface RealPptxSlide {
  index: number;
  backgroundColor?: string;
  backgroundGradientCss?: string;
  backgroundImageDataUri?: string;
  elements: PptxElement[];
  notes?: string;
}

export interface RealPptxView {
  kind: "pptx";
  title?: string;
  author?: string;
  slideWidthPx: number;
  slideHeightPx: number;
  aspectRatio: number;
  slides: RealPptxSlide[];
  mediaCount: number;
  truncated?: boolean;
}

export interface RealPdfView {
  kind: "pdf";
  title?: string;
  author?: string;
  pageCountHint?: number;
  sizeBytes: number;
  extractedText?: string;
  pages?: Array<{ pageNumber: number; text: string }>;
}

export interface OfficeRealViewError {
  kind: "error";
  fileType: "docx" | "pptx" | "xlsx" | "pdf";
  error: string;
  extractedText?: string;
}

export type OfficeRealView =
  | RealDocxView
  | RealPptxView
  | RealXlsxView
  | RealPdfView
  | OfficeRealViewError;

// ---------------------------------------------------------------------------
// .docx Parser
// ---------------------------------------------------------------------------

interface DocxStyleDef {
  id: string;
  name?: string;
  basedOn?: string;
  isDefaultPara?: boolean;
  pPr?: XmlNode;
  rPr?: XmlNode;
}

interface ParsedDocxStyles {
  styles: Map<string, DocxStyleDef>;
  defaultParaStyleId?: string;
  docDefaultPPr?: XmlNode;
  docDefaultRPr?: XmlNode;
}

function parseDocxStyles(zip: AdmZip): ParsedDocxStyles {
  const styles = new Map<string, DocxStyleDef>();
  const empty: ParsedDocxStyles = { styles };
  const xml = readZipEntryText(zip, "word/styles.xml");
  if (!xml) return empty;
  const doc = parseXml(xml);
  if (!doc) return empty;

  const docDefaults = firstChild(doc, "docDefaults");
  const docDefaultPPr = firstChild(firstChild(docDefaults, "pPrDefault"), "pPr");
  const docDefaultRPr = firstChild(firstChild(docDefaults, "rPrDefault"), "rPr");
  let defaultParaStyleId: string | undefined;

  for (const sNode of childElements(doc, "style")) {
    const id = attrVal(sNode, "styleId");
    if (!id) continue;
    const type = attrVal(sNode, "type");
    const isDef = attrVal(sNode, "default") === "1" || attrVal(sNode, "default") === "true";
    const isDefaultPara = type === "paragraph" && isDef;
    if (isDefaultPara && !defaultParaStyleId) {
      defaultParaStyleId = id;
    }
    const name = attrVal(firstChild(sNode, "name"), "val");
    const basedOn = attrVal(firstChild(sNode, "basedOn"), "val");
    styles.set(id, {
      id,
      name,
      basedOn,
      isDefaultPara,
      pPr: firstChild(sNode, "pPr"),
      rPr: firstChild(sNode, "rPr"),
    });
  }
  return { styles, defaultParaStyleId, docDefaultPPr, docDefaultRPr };
}

function resolveDocxStyleChain(
  styleId: string | undefined,
  styles: Map<string, DocxStyleDef>,
): DocxStyleDef[] {
  const chain: DocxStyleDef[] = [];
  const seen = new Set<string>();
  let cur = styleId;
  while (cur && !seen.has(cur) && chain.length < 10) {
    seen.add(cur);
    const def = styles.get(cur);
    if (!def) break;
    chain.unshift(def);
    cur = def.basedOn;
  }
  return chain;
}

interface NumberingLevel {
  start: number;
  numFmt: string;
  lvlText: string;
}

function parseDocxNumbering(zip: AdmZip): {
  numToAbstract: Map<string, string>;
  abstractLevels: Map<string, Map<number, NumberingLevel>>;
  startOverrides: Map<string, Map<number, number>>;
} {
  const numToAbstract = new Map<string, string>();
  const abstractLevels = new Map<string, Map<number, NumberingLevel>>();
  const startOverrides = new Map<string, Map<number, number>>();
  const xml = readZipEntryText(zip, "word/numbering.xml");
  if (!xml) return { numToAbstract, abstractLevels, startOverrides };
  const doc = parseXml(xml);
  if (!doc) return { numToAbstract, abstractLevels, startOverrides };

  for (const abs of childElements(doc, "abstractNum")) {
    const absId = attrVal(abs, "abstractNumId");
    if (!absId) continue;
    const lvlMap = new Map<number, NumberingLevel>();
    for (const lvl of childElements(abs, "lvl")) {
      const ilvl = numAttr(lvl, "ilvl") ?? 0;
      const start = numAttr(firstChild(lvl, "start"), "val") ?? 1;
      const numFmt = attrVal(firstChild(lvl, "numFmt"), "val") || "decimal";
      const lvlText = attrVal(firstChild(lvl, "lvlText"), "val") || "";
      lvlMap.set(ilvl, { start, numFmt, lvlText });
    }
    abstractLevels.set(absId, lvlMap);
  }

  for (const numNode of childElements(doc, "num")) {
    const numId = attrVal(numNode, "numId");
    const absId = attrVal(firstChild(numNode, "abstractNumId"), "val");
    if (numId && absId) {
      numToAbstract.set(numId, absId);
      for (const ov of childElements(numNode, "lvlOverride")) {
        const ilvl = numAttr(ov, "ilvl") ?? 0;
        const startOv = numAttr(firstChild(ov, "startOverride"), "val");
        if (startOv !== undefined) {
          let ovMap = startOverrides.get(numId);
          if (!ovMap) {
            ovMap = new Map();
            startOverrides.set(numId, ovMap);
          }
          ovMap.set(ilvl, startOv);
        }
      }
    }
  }

  return { numToAbstract, abstractLevels, startOverrides };
}

function formatNumberingValue(num: number, fmt: string): string {
  switch (fmt) {
    case "lowerLetter":
      return String.fromCharCode(97 + ((num - 1) % 26));
    case "upperLetter":
      return String.fromCharCode(65 + ((num - 1) % 26));
    case "lowerRoman":
      return toRoman(num).toLowerCase();
    case "upperRoman":
      return toRoman(num);
    default:
      return String(num);
  }
}

function toRoman(n: number): string {
  const table: Array<[number, string]> = [
    [1000, "M"],
    [900, "CM"],
    [500, "D"],
    [400, "CD"],
    [100, "C"],
    [90, "XC"],
    [50, "L"],
    [40, "XL"],
    [10, "X"],
    [9, "IX"],
    [5, "V"],
    [4, "IV"],
    [1, "I"],
  ];
  let rem = Math.max(1, Math.min(3999, Math.floor(n)));
  let res = "";
  for (const [val, sym] of table) {
    while (rem >= val) {
      res += sym;
      rem -= val;
    }
  }
  return res;
}

function parseDocxParaBorderCss(
  bdrNode: XmlNode | undefined,
  fallbackColor = "#CBD5E1",
  minPx = 1,
): string | undefined {
  if (!bdrNode) return undefined;
  const val = attrVal(bdrNode, "val");
  if (!val || val === "none" || val === "nil") return undefined;
  const col = normalizeHex6(attrVal(bdrNode, "color")) || fallbackColor;
  const sz = Math.max(minPx, Math.round((numAttr(bdrNode, "sz") ?? 6) / 8));
  return `${sz}px solid ${col}`;
}

function extractDocxParagraphProps(
  pPr: XmlNode | undefined,
): Partial<DocxParagraphBlock> {
  if (!pPr) return {};
  const out: Partial<DocxParagraphBlock> = {};

  const jc = attrVal(firstChild(pPr, "jc"), "val");
  if (jc === "left" || jc === "start") out.align = "left";
  else if (jc === "center") out.align = "center";
  else if (jc === "right" || jc === "end") out.align = "right";
  else if (jc === "both" || jc === "distribute") out.align = "justify";

  const spacing = firstChild(pPr, "spacing");
  if (spacing) {
    const before = numAttr(spacing, "before");
    const after = numAttr(spacing, "after");
    const line = numAttr(spacing, "line");
    const lineRule = attrVal(spacing, "lineRule") || "auto";
    if (before !== undefined) out.spaceBeforePt = Math.round((before / 20) * 10) / 10;
    if (after !== undefined) out.spaceAfterPt = Math.round((after / 20) * 10) / 10;
    if (line !== undefined && lineRule === "auto" && line > 0) {
      out.lineHeight = Math.max(1, Math.min(3, Math.round((line / 240) * 100) / 100));
    }
  }

  const ind = firstChild(pPr, "ind");
  if (ind) {
    const left = numAttr(ind, "left") ?? numAttr(ind, "start");
    if (left !== undefined && left > 0) {
      out.indentLeftPt = Math.round((left / 20) * 10) / 10;
    }
  }

  const shd = firstChild(pPr, "shd");
  if (shd) {
    const fill = normalizeHex6(attrVal(shd, "fill"));
    if (fill && fill !== "#FFFFFF") {
      out.backgroundColor = fill;
    }
  }

  const pBdr = firstChild(pPr, "pBdr");
  if (pBdr) {
    const top = parseDocxParaBorderCss(firstChild(pBdr, "top"));
    if (top) out.borderTop = top;
    const right = parseDocxParaBorderCss(firstChild(pBdr, "right"));
    if (right) out.borderRight = right;
    const bottom = parseDocxParaBorderCss(firstChild(pBdr, "bottom"));
    if (bottom) out.borderBottom = bottom;
    const left = firstChild(pBdr, "left");
    if (left && attrVal(left, "val") !== "none" && attrVal(left, "val") !== "nil") {
      const col = normalizeHex6(attrVal(left, "color")) || "#94A3B8";
      const sz = Math.max(2, Math.round((numAttr(left, "sz") ?? 12) / 6));
      out.borderLeft = `${sz}px solid ${col}`;
    }
  }

  return out;
}

function extractDocxRunProps(rPr: XmlNode | undefined): Partial<RealRunStyle> {
  if (!rPr) return {};
  const style: Partial<RealRunStyle> = {};

  const b = firstChild(rPr, "b");
  if (b) style.bold = parseBoolProp(b);
  const i = firstChild(rPr, "i");
  if (i) style.italic = parseBoolProp(i);

  const u = firstChild(rPr, "u");
  if (u) {
    const uVal = (attrVal(u, "val") || "single").toLowerCase();
    style.underline = uVal !== "none";
  }

  const strike = firstChild(rPr, "strike") ?? firstChild(rPr, "dstrike");
  if (strike) style.strike = parseBoolProp(strike);

  const vert = attrVal(firstChild(rPr, "vertAlign"), "val");
  if (vert === "superscript") style.superscript = true;
  else if (vert === "subscript") style.subscript = true;

  const col = normalizeHex6(attrVal(firstChild(rPr, "color"), "val"));
  if (col) style.color = col;

  const hl = attrVal(firstChild(rPr, "highlight"), "val");
  if (hl && WORD_HIGHLIGHT_MAP[hl]) {
    style.highlight = WORD_HIGHLIGHT_MAP[hl];
  } else {
    const shdFill = normalizeHex6(attrVal(firstChild(rPr, "shd"), "fill"));
    if (shdFill) style.highlight = shdFill;
  }

  const sz = numAttr(firstChild(rPr, "sz"), "val");
  if (sz !== undefined && sz > 0) {
    style.fontSizePt = sz / 2;
  }

  const rFonts = firstChild(rPr, "rFonts");
  if (rFonts) {
    const family =
      attrVal(rFonts, "ascii") ||
      attrVal(rFonts, "hAnsi") ||
      attrVal(rFonts, "cs");
    if (family) style.fontFamily = family;
  }

  return style;
}

function cleanStyle(style: RealRunStyle): RealRunStyle | undefined {
  for (const k of Object.keys(style) as Array<keyof RealRunStyle>) {
    if (style[k] === undefined || style[k] === false) {
      delete style[k];
    }
  }
  return Object.keys(style).length > 0 ? style : undefined;
}

function parseDocxRunNode(
  zip: AdmZip,
  rNode: XmlNode,
  inheritedRunStyle: Partial<RealRunStyle>,
  rels: Map<string, RelEntry>,
  mediaState: MediaLoaderState,
  href?: string,
  extractedTextboxNodes?: XmlNode[],
  stylesMap?: Map<string, DocxStyleDef>,
  themeColors: Record<string, string> = {},
): RealInlineSegment[] {
  const segments: RealInlineSegment[] = [];
  const rPr = firstChild(rNode, "rPr");
  const rStyleId = attrVal(firstChild(rPr, "rStyle"), "val");
  const rStyleProps: Partial<RealRunStyle> = {};
  if (rStyleId && stylesMap) {
    for (const st of resolveDocxStyleChain(rStyleId, stylesMap)) {
      Object.assign(rStyleProps, extractDocxRunProps(st.rPr));
    }
  }
  const mergedStyle = cleanStyle({
    ...inheritedRunStyle,
    ...rStyleProps,
    ...extractDocxRunProps(rPr),
    ...(href ? { href } : {}),
  });

  for (const child of expandAlternateContent(rNode.children)) {
    if (child.local === "t") {
      if (child.text.length > 0) {
        segments.push({ kind: "text", text: child.text, style: mergedStyle });
      }
    } else if (child.local === "br" || child.local === "cr") {
      if (attrVal(child, "type") !== "page") {
        segments.push({ kind: "break" });
      }
    } else if (child.local === "tab") {
      segments.push({ kind: "tab" });
    } else if (child.local === "drawing" || child.local === "pict") {
      // Collect nested Word textboxes (w:txbxContent) so callouts/frames render faithfully
      if (extractedTextboxNodes) {
        const txbxs = collectDescendants(child, "txbxContent");
        if (txbxs.length > 0) {
          extractedTextboxNodes.push(...txbxs);
        }
      }

      const chartRef = collectDescendants(child, "chart")[0];
      if (chartRef) {
        const chartRelId = chartRef.attrs["r:id"] || chartRef.attrs.id;
        const chartRel = chartRelId ? rels.get(chartRelId) : undefined;
        const chartPath =
          chartRel && !chartRel.external
            ? resolveZipTarget("word/document.xml", chartRel.target)
            : null;
        const parsedChart = chartPath
          ? parseDrawingChartXml(zip, chartPath, themeColors)
          : null;
        if (parsedChart) {
          const extent = collectDescendants(child, "extent")[0];
          const cx = numAttr(extent, "cx");
          const cy = numAttr(extent, "cy");
          segments.push({
            kind: "chart",
            chart: {
              ...parsedChart,
              ...(cx ? { widthPx: Math.max(120, Math.round(cx / EMU_PER_PIXEL)) } : {}),
              ...(cy ? { heightPx: Math.max(80, Math.round(cy / EMU_PER_PIXEL)) } : {}),
            },
          });
          continue;
        }
      }

      const blip = collectDescendants(child, "blip")[0];
      const imagedata = !blip ? collectDescendants(child, "imagedata")[0] : undefined;
      const embedId = blip
        ? blip.attrs["r:embed"] || blip.attrs.embed || blip.attrs["r:link"]
        : imagedata
          ? imagedata.attrs["r:id"] || imagedata.attrs["o:relid"] || imagedata.attrs.id
          : undefined;
      if (!embedId) continue;

      const rel = rels.get(embedId);
      if (!rel || rel.external) continue;
      const target = resolveZipTarget("word/document.xml", rel.target);
      if (!target) continue;

      const dataUri = loadSafeMediaDataUri(zip, target, mediaState);
      if (!dataUri) continue;

      const extent = collectDescendants(child, "extent")[0];
      const cx = numAttr(extent, "cx");
      const cy = numAttr(extent, "cy");
      const docPr = collectDescendants(child, "docPr")[0];
      const alt = docPr?.attrs.descr || docPr?.attrs.name || undefined;

      segments.push({
        kind: "image",
        image: {
          dataUri,
          alt,
          widthPx: cx ? Math.max(16, Math.round(cx / EMU_PER_PIXEL)) : undefined,
          heightPx: cy ? Math.max(16, Math.round(cy / EMU_PER_PIXEL)) : undefined,
        },
      });
    }
  }

  return segments;
}

function paragraphHasPageBreak(pNode: XmlNode): boolean {
  if (firstChild(firstChild(pNode, "pPr"), "pageBreakBefore")) return true;
  for (const br of collectDescendants(pNode, "br")) {
    if (attrVal(br, "type") === "page") return true;
  }
  return false;
}

function parseDocxParagraph(
  zip: AdmZip,
  pNode: XmlNode,
  parsedStyles: ParsedDocxStyles,
  numbering: ReturnType<typeof parseDocxNumbering>,
  numCounters: Map<string, number>,
  rels: Map<string, RelEntry>,
  mediaState: MediaLoaderState,
  extractedTextboxNodes?: XmlNode[],
  themeColors: Record<string, string> = {},
): DocxParagraphBlock {
  const { styles, defaultParaStyleId, docDefaultPPr, docDefaultRPr } = parsedStyles;
  const pPr = firstChild(pNode, "pPr");
  const pStyleId = attrVal(firstChild(pPr, "pStyle"), "val") ?? defaultParaStyleId;
  const chain = resolveDocxStyleChain(pStyleId, styles);

  const mergedP: DocxParagraphBlock = { kind: "paragraph", runs: [] };
  const inheritedR: Partial<RealRunStyle> = {};

  if (docDefaultPPr) Object.assign(mergedP, extractDocxParagraphProps(docDefaultPPr));
  if (docDefaultRPr) Object.assign(inheritedR, extractDocxRunProps(docDefaultRPr));

  let styleNumPr: XmlNode | undefined;
  for (const st of chain) {
    Object.assign(mergedP, extractDocxParagraphProps(st.pPr));
    Object.assign(inheritedR, extractDocxRunProps(st.rPr));
    const sNumPr = firstChild(st.pPr, "numPr");
    if (sNumPr) styleNumPr = sNumPr;
  }
  Object.assign(mergedP, extractDocxParagraphProps(pPr));
  Object.assign(inheritedR, extractDocxRunProps(firstChild(pPr, "rPr")));

  const styleHints = [pStyleId, ...chain.map((c) => c.name)].filter(Boolean).join(" ").toLowerCase();
  const hMatch = /heading\s*([1-6])/.exec(styleHints);
  if (hMatch) {
    mergedP.headingLevel = Number(hMatch[1]) as 1 | 2 | 3 | 4 | 5 | 6;
  } else if (styleHints.includes("subtitle")) {
    mergedP.isSubtitle = true;
  } else if (/\btitle\b/.test(styleHints)) {
    mergedP.isTitle = true;
  }

  const numPr = firstChild(pPr, "numPr") ?? styleNumPr;
  if (numPr) {
    const numId = attrVal(firstChild(numPr, "numId"), "val");
    if (numId && numId !== "0") {
      const ilvl = numAttr(firstChild(numPr, "ilvl"), "val") ?? 0;
      mergedP.listLevel = Math.max(0, Math.min(6, ilvl));
      const absId = numbering.numToAbstract.get(numId);
      const lvlDef = absId ? numbering.abstractLevels.get(absId)?.get(ilvl) : undefined;

      if (lvlDef) {
        if (lvlDef.numFmt === "bullet") {
          const fallbackBullets = ["•", "◦", "▪"];
          mergedP.listMarker =
            lvlDef.lvlText && lvlDef.lvlText.length <= 2
              ? lvlDef.lvlText
              : fallbackBullets[ilvl % fallbackBullets.length];
          mergedP.isOrdered = false;
        } else {
          const startVal = numbering.startOverrides.get(numId)?.get(ilvl) ?? lvlDef.start;
          const key = `${numId}:${ilvl}`;
          const nextVal = (numCounters.get(key) ?? startVal - 1) + 1;
          numCounters.set(key, nextVal);
          for (const k of Array.from(numCounters.keys())) {
            if (k.startsWith(`${numId}:`)) {
              const kLvl = Number(k.split(":")[1]);
              if (kLvl > ilvl) numCounters.delete(k);
            }
          }
          let marker = lvlDef.lvlText || `%${ilvl + 1}.`;
          for (let l = 0; l <= ilvl; l++) {
            const ph = `%${l + 1}`;
            if (!marker.includes(ph)) continue;
            const lDef = absId ? numbering.abstractLevels.get(absId)?.get(l) : undefined;
            const lVal = numCounters.get(`${numId}:${l}`) ?? (lDef?.start ?? 1);
            marker = marker.split(ph).join(formatNumberingValue(lVal, lDef?.numFmt ?? lvlDef.numFmt));
          }
          mergedP.listMarker = marker;
          mergedP.isOrdered = true;
        }
      } else {
        mergedP.listMarker = ilvl > 0 ? "◦" : "•";
        mergedP.isOrdered = false;
      }
    }
  }

  const collectParaInline = (nodes: XmlNode[], href?: string) => {
    for (const child of expandAlternateContent(nodes)) {
      if (child.local === "r") {
        mergedP.runs.push(
          ...parseDocxRunNode(zip, child, inheritedR, rels, mediaState, href, extractedTextboxNodes, styles, themeColors),
        );
      } else if (child.local === "hyperlink") {
        const rId = child.attrs["r:id"] || child.attrs.id;
        const rel = rId ? rels.get(rId) : undefined;
        const linkHref = rel?.external ? sanitizeExternalHref(rel.target) : undefined;
        collectParaInline(child.children, linkHref ?? href);
      } else if (child.local === "sdt") {
        const sdtContent = firstChild(child, "sdtContent");
        if (sdtContent) collectParaInline(sdtContent.children, href);
      } else if (
        child.local === "ins" ||
        child.local === "moveTo" ||
        child.local === "smartTag" ||
        child.local === "fldSimple" ||
        child.local === "customXml"
      ) {
        collectParaInline(child.children, href);
      }
    }
  };

  collectParaInline(pNode.children);

  return mergedP;
}

function parseBorderCss(borderNode: XmlNode | undefined, fallbackColor = "#CBD5E1"): string | undefined {
  if (!borderNode) return undefined;
  const val = attrVal(borderNode, "val");
  if (!val || val === "none" || val === "nil") return undefined;
  const color = normalizeHex6(attrVal(borderNode, "color")) || fallbackColor;
  const sz = numAttr(borderNode, "sz") ?? 4;
  const widthPx = Math.max(1, Math.min(4, Math.round(sz / 6)));
  return `${widthPx}px solid ${color}`;
}

function parseCellMarginsPt(
  marNode: XmlNode | undefined,
): { top: number; right: number; bottom: number; left: number } | undefined {
  if (!marNode) return undefined;
  const dxaToPt = (side: string, fb: number) => {
    const val = numAttr(firstChild(marNode, side), "w");
    return val !== undefined ? Math.round((val / 20) * 10) / 10 : fb;
  };
  return {
    top: dxaToPt("top", 4),
    right: dxaToPt("right", 6),
    bottom: dxaToPt("bottom", 4),
    left: dxaToPt("left", 6),
  };
}

function parseDocxTable(
  zip: AdmZip,
  tblNode: XmlNode,
  parsedStyles: ParsedDocxStyles,
  numbering: ReturnType<typeof parseDocxNumbering>,
  numCounters: Map<string, number>,
  rels: Map<string, RelEntry>,
  mediaState: MediaLoaderState,
  themeColors: Record<string, string> = {},
): DocxTableBlock {
  const tblPr = firstChild(tblNode, "tblPr");
  const tblBorders = firstChild(tblPr, "tblBorders");
  const defaultBorderColor =
    normalizeHex6(attrVal(firstChild(tblBorders, "insideH"), "color")) ||
    normalizeHex6(attrVal(firstChild(tblBorders, "top"), "color")) ||
    "#CBD5E1";
  const tableShdFill = normalizeHex6(attrVal(firstChild(tblPr, "shd"), "fill"));
  const tablePaddingPt = parseCellMarginsPt(firstChild(tblPr, "tblCellMar"));

  const gridCols = childElements(firstChild(tblNode, "tblGrid"), "gridCol")
    .map((col) => numAttr(col, "w") ?? 0)
    .filter((w) => w > 0);
  const trNodes = childElements(tblNode, "tr");
  const inferredWidths =
    gridCols.length > 0
      ? gridCols
      : trNodes[0]
        ? childElements(trNodes[0], "tc")
            .map((tc) => {
              const tcW = firstChild(firstChild(tc, "tcPr"), "tcW");
              const t = attrVal(tcW, "type");
              return !t || t === "dxa" ? (numAttr(tcW, "w") ?? 0) : 0;
            })
            .filter((w) => w > 0)
        : [];
  const totalGridW = inferredWidths.reduce((a, b) => a + b, 0);
  const colWidthsPct =
    totalGridW > 0
      ? inferredWidths.map((w) => Math.round((w / totalGridW) * 1000) / 10)
      : undefined;

  const rows: DocxTableRow[] = [];
  const activeVerticalMerges = new Map<number, DocxTableCell>();

  const collectCellParagraphs = (container: XmlNode, out: DocxParagraphBlock[]) => {
    for (const c of expandAlternateContent(container.children)) {
      if (c.local === "p") {
        out.push(parseDocxParagraph(zip, c, parsedStyles, numbering, numCounters, rels, mediaState, undefined, themeColors));
      } else if (c.local === "tbl") {
        for (const nestedP of collectDescendants(c, "p")) {
          out.push(parseDocxParagraph(zip, nestedP, parsedStyles, numbering, numCounters, rels, mediaState, undefined, themeColors));
        }
      } else if (c.local === "sdt") {
        const sdtContent = firstChild(c, "sdtContent");
        if (sdtContent) collectCellParagraphs(sdtContent, out);
      }
    }
  };

  for (const trNode of trNodes) {
    const trPr = firstChild(trNode, "trPr");
    const isHeader = Boolean(firstChild(trPr, "tblHeader"));
    const gridBefore = Math.max(0, numAttr(firstChild(trPr, "gridBefore"), "val") ?? 0);
    const cells: DocxTableCell[] = [];
    const rawCellGrid: DocxTableRawCellInfo[] = [];
    let colCursor = gridBefore;
    let rawCellIndex = 0;

    for (const tcNode of childElements(trNode, "tc")) {
      const tcPr = firstChild(tcNode, "tcPr");
      const colSpan = Math.max(1, numAttr(firstChild(tcPr, "gridSpan"), "val") ?? 1);
      const vMergeNode = firstChild(tcPr, "vMerge");
      const vMergeVal = vMergeNode
        ? attrVal(vMergeNode, "val") === "restart"
          ? ("restart" as const)
          : ("continue" as const)
        : undefined;

      const blocks: DocxParagraphBlock[] = [];
      collectCellParagraphs(tcNode, blocks);
      const plainCellText = blocks
        .map((b) =>
          b.runs
            .map((r) => (r.kind === "text" ? r.text : r.kind === "tab" ? "\t" : ""))
            .join(""),
        )
        .join("\n")
        .trim();

      rawCellGrid.push({
        rawCellIndex,
        colIndex: colCursor,
        colSpan,
        ...(vMergeVal ? { vMerge: vMergeVal } : {}),
        text: plainCellText,
      });

      if (vMergeVal === "continue") {
        const anchor = activeVerticalMerges.get(colCursor);
        if (anchor) {
          anchor.rowSpan += 1;
          colCursor += colSpan;
          rawCellIndex++;
          continue;
        }
      } else {
        activeVerticalMerges.delete(colCursor);
      }

      const cellShd = firstChild(tcPr, "shd");
      const backgroundColor = normalizeHex6(attrVal(cellShd, "fill")) ?? tableShdFill;
      const vAlignRaw = attrVal(firstChild(tcPr, "vAlign"), "val");
      const verticalAlign: DocxTableCell["verticalAlign"] =
        vAlignRaw === "center"
          ? "middle"
          : vAlignRaw === "bottom"
          ? "bottom"
          : "top";

      const tcBorders = firstChild(tcPr, "tcBorders");
      const cellPaddingPt = parseCellMarginsPt(firstChild(tcPr, "tcMar")) ?? tablePaddingPt;
      const borders = tcBorders
        ? {
            top: parseBorderCss(firstChild(tcBorders, "top"), defaultBorderColor),
            right: parseBorderCss(firstChild(tcBorders, "right"), defaultBorderColor),
            bottom: parseBorderCss(firstChild(tcBorders, "bottom"), defaultBorderColor),
            left: parseBorderCss(firstChild(tcBorders, "left"), defaultBorderColor),
          }
        : undefined;

      const cell: DocxTableCell = {
        colSpan,
        rowSpan: 1,
        colIndex: colCursor,
        rawCellIndex,
        ...(vMergeVal ? { vMerge: vMergeVal } : {}),
        backgroundColor,
        verticalAlign,
        ...(cellPaddingPt ? { paddingPt: cellPaddingPt } : {}),
        borders,
        blocks,
      };

      if (vMergeVal === "restart") {
        activeVerticalMerges.set(colCursor, cell);
      }

      cells.push(cell);
      colCursor += colSpan;
      rawCellIndex++;
    }

    rows.push({ isHeader, cells, rawCellGrid });
  }

  return {
    kind: "table",
    colWidthsPct,
    borderColor: defaultBorderColor,
    rows,
  };
}

export function parseDocxBuffer(buf: Buffer): RealDocxView {
  const zip = new AdmZip(buf);
  const docXml = readZipEntryText(zip, "word/document.xml");
  if (!docXml) {
    throw new Error("Archive is missing word/document.xml.");
  }
  const docRoot = parseXml(docXml);
  const body = docRoot ? firstChild(docRoot, "body") : undefined;
  if (!body) {
    throw new Error("word/document.xml contains no document body.");
  }

  const core = parseCoreProps(zip);
  const styles = parseDocxStyles(zip);
  const numbering = parseDocxNumbering(zip);
  const rels = parseRelationships(zip, "word/_rels/document.xml.rels");
  const mediaState: MediaLoaderState = { cache: new Map(), count: 0, totalBytes: 0 };
  const docxThemeColors = parseThemeColors(zip, "word/theme/theme1.xml").colors;
  const numCounters = new Map<string, number>();

  const sectPr = firstChild(body, "sectPr") ?? collectDescendants(body, "sectPr")[0];
  const pgSz = firstChild(sectPr, "pgSz");
  const pgMar = firstChild(sectPr, "pgMar");
  const twipToPt = (t: number | undefined, fallback: number) =>
    t !== undefined && t > 0 ? Math.round((t / 20) * 10) / 10 : fallback;

  const pageSetup: DocxPageSetup = {
    widthPt: twipToPt(numAttr(pgSz, "w"), 612),
    heightPt: twipToPt(numAttr(pgSz, "h"), 792),
    marginTopPt: twipToPt(numAttr(pgMar, "top"), 72),
    marginRightPt: twipToPt(numAttr(pgMar, "right"), 72),
    marginBottomPt: twipToPt(numAttr(pgMar, "bottom"), 72),
    marginLeftPt: twipToPt(numAttr(pgMar, "left"), 72),
  };

  const collectHeaderFooterText = (refTag: "headerReference" | "footerReference"): string | undefined => {
    const texts: string[] = [];
    const seenTargets = new Set<string>();
    const allSectPrs = collectDescendants(body, "sectPr");
    for (const sp of allSectPrs) {
      for (const refNode of childElements(sp, refTag)) {
        const rel = rels.get(attrVal(refNode, "id") || "");
        if (!rel || rel.external) continue;
        const target = resolveZipTarget("word/document.xml", rel.target);
        if (!target || seenTargets.has(target)) continue;
        seenTargets.add(target);
        const partXml = readZipEntryText(zip, target);
        const t = partXml ? collectPlainText(parseXml(partXml)) : "";
        if (t) texts.push(t);
      }
    }
    return texts.length > 0 ? texts.join("\n") : undefined;
  };

  const headerText = collectHeaderFooterText("headerReference");
  const footerText = collectHeaderFooterText("footerReference");

  const blocks: DocxBlock[] = [];
  let truncated = false;

  const processBodyContainer = (container: XmlNode) => {
    for (const child of expandAlternateContent(container.children)) {
      if (blocks.length >= MAX_DOCX_BLOCKS) {
        truncated = true;
        return;
      }
      if (child.local === "p") {
        if (paragraphHasPageBreak(child)) {
          blocks.push({ kind: "pageBreak" });
        }
        const textboxNodes: XmlNode[] = [];
        const parsed = parseDocxParagraph(
          zip,
          child,
          styles,
          numbering,
          numCounters,
          rels,
          mediaState,
          textboxNodes,
          docxThemeColors,
        );
        if (parsed.runs.length > 0 || textboxNodes.length === 0) {
          blocks.push(parsed);
        }
        for (const tb of textboxNodes) {
          processBodyContainer(tb);
        }
      } else if (child.local === "tbl") {
        blocks.push(
          parseDocxTable(zip, child, styles, numbering, numCounters, rels, mediaState, docxThemeColors),
        );
      } else if (child.local === "sdt") {
        const sdtContent = firstChild(child, "sdtContent");
        if (sdtContent) processBodyContainer(sdtContent);
      } else if (
        child.local === "ins" ||
        child.local === "moveTo" ||
        child.local === "smartTag" ||
        child.local === "customXml"
      ) {
        processBodyContainer(child);
      }
    }
  };

  processBodyContainer(body);

  return {
    kind: "docx",
    title: core.title,
    author: core.author,
    pageSetup,
    headerText,
    footerText,
    blocks,
    mediaCount: mediaState.count,
    ...(truncated ? { truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// .pptx Parser (Master/Layout Inheritance, Connectors, Charts)
// ---------------------------------------------------------------------------

interface RawXfrm {
  x: number;
  y: number;
  cx: number;
  cy: number;
  rotDeg?: number;
  flipH?: boolean;
  flipV?: boolean;
}

interface TextStyleLevelDefault {
  fontSizePt?: number;
  color?: string;
  fontFamily?: string;
  bold?: boolean;
  italic?: boolean;
  align?: "left" | "center" | "right" | "justify";
}

interface MasterTextStyles {
  titleStyle: Map<number, TextStyleLevelDefault>;
  bodyStyle: Map<number, TextStyleLevelDefault>;
  otherStyle: Map<number, TextStyleLevelDefault>;
}

interface PlaceholderDefaults {
  phType?: string;
  xfrm?: RawXfrm;
  defaultFontSizePt?: number;
  defaultAlign?: "left" | "center" | "right" | "justify";
  defaultColor?: string;
  defaultFontFamily?: string;
  levels?: Map<number, TextStyleLevelDefault>;
}

function resolvePptxThemeFont(
  typeface: string | undefined,
  theme?: ParsedTheme,
): string | undefined {
  if (!typeface) return undefined;
  if (typeface.startsWith("+mj-")) return theme?.majorFont ?? undefined;
  if (typeface.startsWith("+mn-")) return theme?.minorFont ?? undefined;
  return typeface;
}

function readXfrm(xfrmNode: XmlNode | undefined): RawXfrm | undefined {
  if (!xfrmNode) return undefined;
  const off = firstChild(xfrmNode, "off");
  const ext = firstChild(xfrmNode, "ext");
  const x = numAttr(off, "x");
  const y = numAttr(off, "y");
  const cx = numAttr(ext, "cx");
  const cy = numAttr(ext, "cy");
  if (x === undefined || y === undefined || cx === undefined || cy === undefined) {
    return undefined;
  }
  const rotRaw = numAttr(xfrmNode, "rot");
  const rotDeg = rotRaw ? Math.round((rotRaw / 60000) * 10) / 10 : undefined;
  const flipH = attrVal(xfrmNode, "flipH") === "1" || undefined;
  const flipV = attrVal(xfrmNode, "flipV") === "1" || undefined;
  return { x, y, cx, cy, rotDeg, flipH, flipV };
}

function toFrame(xfrm: RawXfrm, slideCx: number, slideCy: number): PptxFrame {
  const safeCx = slideCx > 0 ? slideCx : 12192000;
  const safeCy = slideCy > 0 ? slideCy : 6858000;
  return {
    leftPct: Math.round((xfrm.x / safeCx) * 10000) / 100,
    topPct: Math.round((xfrm.y / safeCy) * 10000) / 100,
    widthPct: Math.max(0.5, Math.round((xfrm.cx / safeCx) * 10000) / 100),
    heightPct: Math.max(0.5, Math.round((xfrm.cy / safeCy) * 10000) / 100),
    ...(xfrm.rotDeg ? { rotationDeg: xfrm.rotDeg } : {}),
    ...(xfrm.flipH ? { flipH: true } : {}),
    ...(xfrm.flipV ? { flipV: true } : {}),
  };
}

function parsePptxFill(
  propsNode: XmlNode | undefined,
  themeColors: Record<string, string>,
): { fillColor?: string; gradientCss?: string } {
  if (!propsNode) return {};
  if (firstChild(propsNode, "noFill")) return {};
  const solid = firstChild(propsNode, "solidFill");
  if (solid) {
    const col = resolveDrawingColor(solid, themeColors);
    return col ? { fillColor: col } : {};
  }
  const grad = firstChild(propsNode, "gradFill");
  if (grad) {
    const gsLst = firstChild(grad, "gsLst");
    const stops = childElements(gsLst, "gs")
      .map((gs) => {
        const pos = numAttr(gs, "pos") ?? 0;
        const col = resolveDrawingColor(gs, themeColors);
        if (!col) return null;
        return `${col} ${Math.round(pos / 1000)}%`;
      })
      .filter((s): s is string => s !== null);
    if (stops.length >= 2) {
      const lin = firstChild(grad, "lin");
      const angRaw = numAttr(lin, "ang") ?? 0;
      const deg = Math.round(angRaw / 60000 + 90) % 360;
      return { gradientCss: `linear-gradient(${deg}deg, ${stops.join(", ")})` };
    }
    if (stops.length === 1) {
      const col = stops[0].split(" ")[0];
      return { fillColor: col };
    }
  }
  return {};
}

function parseListStyleLevels(
  listStyleNode: XmlNode | undefined,
  themeColors: Record<string, string>,
  theme?: ParsedTheme,
): Map<number, TextStyleLevelDefault> {
  const map = new Map<number, TextStyleLevelDefault>();
  if (!listStyleNode) return map;
  for (let lvl = 1; lvl <= 9; lvl++) {
    const lvlPr = firstChild(listStyleNode, `lvl${lvl}pPr`);
    if (!lvlPr) continue;
    const defRPr = firstChild(lvlPr, "defRPr");
    const sz = numAttr(defRPr, "sz");
    const color = resolveDrawingColor(firstChild(defRPr, "solidFill"), themeColors);
    const fontFamily = resolvePptxThemeFont(attrVal(firstChild(defRPr, "latin"), "typeface"), theme);
    const bRaw = attrVal(defRPr, "b");
    const iRaw = attrVal(defRPr, "i");
    const bold = bRaw === "1" || bRaw === "true" ? true : bRaw === "0" || bRaw === "false" ? false : undefined;
    const italic = iRaw === "1" || iRaw === "true" ? true : iRaw === "0" || iRaw === "false" ? false : undefined;
    const algnRaw = attrVal(lvlPr, "algn");
    const align =
      algnRaw === "l"
        ? "left"
        : algnRaw === "ctr"
        ? "center"
        : algnRaw === "r"
        ? "right"
        : algnRaw === "just"
        ? "justify"
        : undefined;
    map.set(lvl - 1, {
      ...(sz ? { fontSizePt: sz / 100 } : {}),
      ...(color ? { color } : {}),
      ...(fontFamily ? { fontFamily } : {}),
      ...(bold !== undefined ? { bold } : {}),
      ...(italic !== undefined ? { italic } : {}),
      ...(align ? { align } : {}),
    });
  }
  return map;
}

function parseMasterTextStyles(
  zip: AdmZip,
  masterPath: string,
  themeColors: Record<string, string>,
  theme?: ParsedTheme,
): MasterTextStyles {
  const empty: MasterTextStyles = {
    titleStyle: new Map(),
    bodyStyle: new Map(),
    otherStyle: new Map(),
  };
  const xml = readZipEntryText(zip, masterPath);
  if (!xml) return empty;
  const doc = parseXml(xml);
  const txStyles = doc ? firstChild(doc, "txStyles") : undefined;
  if (!txStyles) return empty;
  return {
    titleStyle: parseListStyleLevels(firstChild(txStyles, "titleStyle"), themeColors, theme),
    bodyStyle: parseListStyleLevels(firstChild(txStyles, "bodyStyle"), themeColors, theme),
    otherStyle: parseListStyleLevels(firstChild(txStyles, "otherStyle"), themeColors, theme),
  };
}

function parsePptxTextBody(
  txBody: XmlNode | undefined,
  themeColors: Record<string, string>,
  rels: Map<string, RelEntry>,
  defaultFontSizePt?: number,
  defaultAlign?: PptxParagraph["align"],
  defaultColor?: string,
  defaultFontFamily?: string,
  masterLevels?: Map<number, TextStyleLevelDefault>,
  theme?: ParsedTheme,
  placeholderLevels?: Map<number, TextStyleLevelDefault>,
): {
  paragraphs: PptxParagraph[];
  verticalAlign?: "top" | "middle" | "bottom";
  paddingPt?: { top: number; right: number; bottom: number; left: number };
} {
  if (!txBody) return { paragraphs: [] };
  const bodyPr = firstChild(txBody, "bodyPr");
  const anchor = attrVal(bodyPr, "anchor");
  const verticalAlign: "top" | "middle" | "bottom" | undefined =
    anchor === "ctr" ? "middle" : anchor === "b" ? "bottom" : anchor === "t" ? "top" : undefined;

  const emuToPt = (v: number | undefined, fb: number) =>
    v !== undefined ? Math.max(0, Math.round((v / EMU_PER_POINT) * 10) / 10) : fb;
  const paddingPt = bodyPr
    ? {
        top: emuToPt(numAttr(bodyPr, "tIns"), 3.6),
        right: emuToPt(numAttr(bodyPr, "rIns"), 7.2),
        bottom: emuToPt(numAttr(bodyPr, "bIns"), 3.6),
        left: emuToPt(numAttr(bodyPr, "lIns"), 7.2),
      }
    : undefined;

  const lstStyleLevels = parseListStyleLevels(firstChild(txBody, "lstStyle"), themeColors, theme);
  const autoNumCounters = new Map<number, number>();
  const paragraphs: PptxParagraph[] = [];

  for (const pNode of childElements(txBody, "p")) {
    const pPr = firstChild(pNode, "pPr");
    const lvl = numAttr(pPr, "lvl") ?? 0;
    const lstDef = lstStyleLevels.get(lvl);
    const phDef = placeholderLevels?.get(lvl);
    const masterDef = masterLevels?.get(lvl);

    const algnRaw = attrVal(pPr, "algn");
    let align: PptxParagraph["align"] =
      lstDef?.align ?? phDef?.align ?? defaultAlign ?? masterDef?.align;
    if (algnRaw === "l") align = "left";
    else if (algnRaw === "ctr") align = "center";
    else if (algnRaw === "r") align = "right";
    else if (algnRaw === "just") align = "justify";

    let bullet: string | undefined;
    if (firstChild(pPr, "buNone")) {
      bullet = undefined;
    } else if (firstChild(pPr, "buChar")) {
      const ch = attrVal(firstChild(pPr, "buChar"), "char");
      bullet = ch || "•";
    } else if (firstChild(pPr, "buAutoNum")) {
      const num = (autoNumCounters.get(lvl) ?? 0) + 1;
      autoNumCounters.set(lvl, num);
      bullet = `${num}.`;
    }

    const spcBef = numAttr(firstChild(firstChild(pPr, "spcBef"), "spcPts"), "val");
    const spcAft = numAttr(firstChild(firstChild(pPr, "spcAft"), "spcPts"), "val");
    const defRPr = firstChild(pPr, "defRPr");
    const paraDefaultSz =
      (numAttr(defRPr, "sz") ? numAttr(defRPr, "sz")! / 100 : undefined) ??
      lstDef?.fontSizePt ??
      phDef?.fontSizePt ??
      defaultFontSizePt ??
      masterDef?.fontSizePt;
    const paraDefaultColor =
      resolveDrawingColor(firstChild(defRPr, "solidFill"), themeColors) ??
      lstDef?.color ??
      phDef?.color ??
      defaultColor ??
      masterDef?.color;
    const paraDefaultFont =
      resolvePptxThemeFont(attrVal(firstChild(defRPr, "latin"), "typeface"), theme) ??
      lstDef?.fontFamily ??
      phDef?.fontFamily ??
      defaultFontFamily ??
      masterDef?.fontFamily;
    const defBoldRaw = attrVal(defRPr, "b");
    const paraDefaultBold =
      defBoldRaw !== undefined
        ? defBoldRaw === "1" || defBoldRaw === "true"
        : lstDef?.bold ?? phDef?.bold ?? masterDef?.bold;
    const defItalicRaw = attrVal(defRPr, "i");
    const paraDefaultItalic =
      defItalicRaw !== undefined
        ? defItalicRaw === "1" || defItalicRaw === "true"
        : lstDef?.italic ?? phDef?.italic ?? masterDef?.italic;

    const endParaRPr = firstChild(pNode, "endParaRPr");
    const endSz = numAttr(endParaRPr, "sz");

    const runs: RealInlineSegment[] = [];
    for (const child of expandAlternateContent(pNode.children)) {
      if (child.local === "r" || child.local === "fld") {
        const rPr = firstChild(child, "rPr");
        const szRaw = numAttr(rPr, "sz");
        const fontSizePt = szRaw
          ? szRaw / 100
          : paraDefaultSz ?? (endSz ? endSz / 100 : undefined);
        const col =
          resolveDrawingColor(firstChild(rPr, "solidFill"), themeColors) ??
          paraDefaultColor;
        const latin = firstChild(rPr, "latin");
        const hlink = firstChild(rPr, "hlinkClick");
        const hlinkId = hlink?.attrs["r:id"] || hlink?.attrs.id;
        const rel = hlinkId ? rels.get(hlinkId) : undefined;
        const href = rel?.external ? sanitizeExternalHref(rel.target) : undefined;
        const uAttr = attrVal(rPr, "u");
        const strikeAttr = attrVal(rPr, "strike");
        const bAttr = attrVal(rPr, "b");
        const iAttr = attrVal(rPr, "i");
        const runBold =
          bAttr !== undefined ? bAttr === "1" || bAttr === "true" : paraDefaultBold;
        const runItalic =
          iAttr !== undefined ? iAttr === "1" || iAttr === "true" : paraDefaultItalic;

        const runStyle = cleanStyle({
          bold: runBold,
          italic: runItalic,
          underline: Boolean(uAttr && uAttr !== "none"),
          strike: Boolean(strikeAttr && strikeAttr !== "noStrike"),
          color: col,
          fontSizePt,
          fontFamily: resolvePptxThemeFont(attrVal(latin, "typeface"), theme) ?? paraDefaultFont,
          href,
        });

        const tNode = firstChild(child, "t");
        if (tNode && tNode.text.length > 0) {
          runs.push({ kind: "text", text: tNode.text, style: runStyle });
        }
      } else if (child.local === "br") {
        runs.push({ kind: "break" });
      } else if (child.local === "tab") {
        runs.push({ kind: "tab" });
      }
    }

    paragraphs.push({
      align,
      level: lvl,
      bullet,
      spaceBeforePt: spcBef !== undefined ? spcBef / 100 : undefined,
      spaceAfterPt: spcAft !== undefined ? spcAft / 100 : undefined,
      runs,
    });
  }

  return { paragraphs, verticalAlign, paddingPt };
}

function parsePlaceholderMapInto(
  zip: AdmZip,
  partPath: string,
  themeColors: Record<string, string>,
  map: Map<string, PlaceholderDefaults>,
  overrideExisting: boolean,
  theme?: ParsedTheme,
): void {
  const xml = readZipEntryText(zip, partPath);
  if (!xml) return;
  const doc = parseXml(xml);
  const spTree = doc ? collectDescendants(doc, "spTree")[0] : undefined;
  if (!spTree) return;

  for (const sp of childElements(spTree, "sp")) {
    const ph = firstChild(firstChild(firstChild(sp, "nvSpPr"), "nvPr"), "ph");
    if (!ph) continue;
    const phType = attrVal(ph, "type") || "body";
    const phIdx = attrVal(ph, "idx");
    const xfrm = readXfrm(firstChild(firstChild(sp, "spPr"), "xfrm"));

    const lstStyle = firstChild(firstChild(sp, "txBody"), "lstStyle");
    const levels = parseListStyleLevels(lstStyle, themeColors, theme);
    const lvl1 = levels.get(0);

    const entry: PlaceholderDefaults = {
      phType,
      xfrm,
      defaultFontSizePt: lvl1?.fontSizePt,
      defaultAlign: lvl1?.align,
      defaultColor: lvl1?.color,
      defaultFontFamily: lvl1?.fontFamily,
      ...(levels.size > 0 ? { levels } : {}),
    };
    const mergeInto = (key: string) => {
      const prev = map.get(key);
      if (!prev) {
        map.set(key, entry);
      } else if (overrideExisting) {
        const mergedLevels = new Map<number, TextStyleLevelDefault>(prev.levels ?? []);
        if (entry.levels) {
          for (const [lvl, val] of entry.levels) {
            mergedLevels.set(lvl, { ...(mergedLevels.get(lvl) ?? {}), ...val });
          }
        }
        map.set(key, {
          phType: entry.phType ?? prev.phType,
          xfrm: entry.xfrm ?? prev.xfrm,
          defaultFontSizePt: entry.defaultFontSizePt ?? prev.defaultFontSizePt,
          defaultAlign: entry.defaultAlign ?? prev.defaultAlign,
          defaultColor: entry.defaultColor ?? prev.defaultColor,
          defaultFontFamily: entry.defaultFontFamily ?? prev.defaultFontFamily,
          ...(mergedLevels.size > 0 ? { levels: mergedLevels } : {}),
        });
      }
    };
    if (phIdx) mergeInto(`idx:${phIdx}`);
    mergeInto(`type:${phType}`);
  }
}

function parseSlideBackground(
  zip: AdmZip,
  doc: XmlNode | null,
  slidePath: string,
  rels: Map<string, RelEntry>,
  themeColors: Record<string, string>,
  mediaState: MediaLoaderState,
): {
  backgroundColor?: string;
  backgroundGradientCss?: string;
  backgroundImageDataUri?: string;
} {
  if (!doc) return {};
  const cSld = firstChild(doc, "cSld");
  const bg = firstChild(cSld, "bg");
  const bgPr = firstChild(bg, "bgPr");
  if (bgPr) {
    const { fillColor, gradientCss } = parsePptxFill(bgPr, themeColors);
    let backgroundImageDataUri: string | undefined;
    const blipFill = firstChild(bgPr, "blipFill");
    const blip = firstChild(blipFill, "blip");
    const embedId = blip?.attrs["r:embed"] || blip?.attrs.embed;
    if (embedId) {
      const rel = rels.get(embedId);
      const target =
        rel && !rel.external ? resolveZipTarget(slidePath, rel.target) : null;
      if (target) {
        backgroundImageDataUri =
          loadSafeMediaDataUri(zip, target, mediaState) ?? undefined;
      }
    }
    if (fillColor || gradientCss || backgroundImageDataUri) {
      return {
        backgroundColor: fillColor,
        backgroundGradientCss: gradientCss,
        backgroundImageDataUri,
      };
    }
  }
  const bgRef = firstChild(bg, "bgRef");
  if (bgRef) {
    const col = resolveDrawingColor(bgRef, themeColors);
    if (col) return { backgroundColor: col };
  }
  return {};
}

function mapChildXfrmToSlide(child: RawXfrm, grp: XmlNode): RawXfrm {
  const grpXfrm = firstChild(firstChild(grp, "grpSpPr"), "xfrm");
  const off = firstChild(grpXfrm, "off");
  const ext = firstChild(grpXfrm, "ext");
  const chOff = firstChild(grpXfrm, "chOff");
  const chExt = firstChild(grpXfrm, "chExt");

  const gx = numAttr(off, "x");
  const gy = numAttr(off, "y");
  const gcx = numAttr(ext, "cx");
  const gcy = numAttr(ext, "cy");
  const cx0 = numAttr(chOff, "x");
  const cy0 = numAttr(chOff, "y");
  const ccx = numAttr(chExt, "cx");
  const ccy = numAttr(chExt, "cy");

  if (
    gx === undefined ||
    gy === undefined ||
    gcx === undefined ||
    gcy === undefined ||
    cx0 === undefined ||
    cy0 === undefined ||
    !ccx ||
    !ccy
  ) {
    return child;
  }

  return {
    x: gx + ((child.x - cx0) * gcx) / ccx,
    y: gy + ((child.y - cy0) * gcy) / ccy,
    cx: (child.cx * gcx) / ccx,
    cy: (child.cy * gcy) / ccy,
    rotDeg: child.rotDeg,
    flipH: child.flipH,
    flipV: child.flipV,
  };
}

function mapPresetGeometry(prst: string | undefined, defaultLine = false): PptxShapeGeometry {
  switch (prst) {
    case "rect":
      return "rect";
    case "roundRect":
      return "roundRect";
    case "ellipse":
      return "ellipse";
    case "line":
    case "straightConnector1":
      return "line";
    case "triangle":
      return "triangle";
    case "rightArrow":
      return "rightArrow";
    case "leftArrow":
      return "leftArrow";
    case "upArrow":
      return "upArrow";
    case "downArrow":
      return "downArrow";
    case "diamond":
      return "diamond";
    default:
      return defaultLine ? "line" : "other";
  }
}

function parsePptxTreeNodes(
  zip: AdmZip,
  nodes: XmlNode[],
  slidePath: string,
  rels: Map<string, RelEntry>,
  themeColors: Record<string, string>,
  placeholders: Map<string, PlaceholderDefaults>,
  masterTxStyles: MasterTextStyles,
  mediaState: MediaLoaderState,
  slideCx: number,
  slideCy: number,
  groupAncestors: XmlNode[] = [],
  theme?: ParsedTheme,
): PptxElement[] {
  const elements: PptxElement[] = [];

  const applyAncestors = (raw: RawXfrm): RawXfrm => {
    let cur = raw;
    for (let i = groupAncestors.length - 1; i >= 0; i--) {
      cur = mapChildXfrmToSlide(cur, groupAncestors[i]);
    }
    return cur;
  };

  for (const node of nodes) {
    if (node.local === "grpSp") {
      elements.push(
        ...parsePptxTreeNodes(
          zip,
          expandAlternateContent(node.children),
          slidePath,
          rels,
          themeColors,
          placeholders,
          masterTxStyles,
          mediaState,
          slideCx,
          slideCy,
          [...groupAncestors, node],
          theme,
        ),
      );
      continue;
    }

    if (node.local === "cxnSp") {
      const spPr = firstChild(node, "spPr");
      const rawXfrm = readXfrm(firstChild(spPr, "xfrm"));
      if (!rawXfrm) continue;
      const frame = toFrame(applyAncestors(rawXfrm), slideCx, slideCy);
      const geometry = mapPresetGeometry(
        attrVal(firstChild(spPr, "prstGeom"), "prst"),
        true,
      );
      const ln = firstChild(spPr, "ln");
      const borderColor = firstChild(ln, "noFill")
        ? undefined
        : resolveDrawingColor(firstChild(ln, "solidFill"), themeColors) ??
          resolveDrawingColor(firstChild(firstChild(node, "style"), "lnRef"), themeColors) ??
          "#475569";
      const lnW = numAttr(ln, "w");
      const borderWidthPx = Math.max(1, Math.round((lnW ?? 12700) / EMU_PER_PIXEL));
      const headEnd = attrVal(firstChild(ln, "headEnd"), "type");
      const tailEnd = attrVal(firstChild(ln, "tailEnd"), "type");

      elements.push({
        kind: "shape",
        frame,
        geometry,
        borderColor,
        borderWidthPx,
        ...(headEnd && headEnd !== "none" ? { lineStartArrow: headEnd } : {}),
        ...(tailEnd && tailEnd !== "none" ? { lineEndArrow: tailEnd } : {}),
        paragraphs: [],
      });
      continue;
    }

    if (node.local === "sp") {
      const spPr = firstChild(node, "spPr");
      const ph = firstChild(firstChild(firstChild(node, "nvSpPr"), "nvPr"), "ph");
      const phKeyIdx = ph ? `idx:${attrVal(ph, "idx") ?? ""}` : "";
      const phKeyType = ph ? `type:${attrVal(ph, "type") || "body"}` : "";
      const phDefaults =
        (phKeyIdx ? placeholders.get(phKeyIdx) : undefined) ??
        (phKeyType ? placeholders.get(phKeyType) : undefined);

      const rawXfrm = readXfrm(firstChild(spPr, "xfrm")) ?? phDefaults?.xfrm;
      if (!rawXfrm) continue;
      const frame = toFrame(applyAncestors(rawXfrm), slideCx, slideCy);

      const geometry = mapPresetGeometry(
        attrVal(firstChild(spPr, "prstGeom"), "prst"),
        false,
      );

      const parsedFill = parsePptxFill(spPr, themeColors);
      let fillColor = parsedFill.fillColor;
      const gradientCss = parsedFill.gradientCss;
      if (!fillColor && !gradientCss) {
        const styleFillRef = firstChild(firstChild(node, "style"), "fillRef");
        const styleIdx = numAttr(styleFillRef, "idx");
        if (styleIdx && styleIdx > 0) {
          fillColor = resolveDrawingColor(styleFillRef, themeColors);
        }
      }

      const ln = firstChild(spPr, "ln");
      const borderColor = firstChild(ln, "noFill")
        ? undefined
        : resolveDrawingColor(firstChild(ln, "solidFill"), themeColors) ??
          resolveDrawingColor(firstChild(firstChild(node, "style"), "lnRef"), themeColors);
      const lnW = numAttr(ln, "w");
      const borderWidthPx = borderColor
        ? Math.max(1, Math.round((lnW ?? 12700) / EMU_PER_PIXEL))
        : undefined;
      const headEnd = attrVal(firstChild(ln, "headEnd"), "type");
      const tailEnd = attrVal(firstChild(ln, "tailEnd"), "type");

      const blipFill = firstChild(spPr, "blipFill") ?? firstChild(node, "blipFill");
      if (blipFill) {
        const blip = firstChild(blipFill, "blip");
        const embedId = blip?.attrs["r:embed"] || blip?.attrs.embed;
        const rel = embedId ? rels.get(embedId) : undefined;
        const target =
          rel && !rel.external ? resolveZipTarget(slidePath, rel.target) : null;
        const dataUri = target
          ? loadSafeMediaDataUri(zip, target, mediaState)
          : null;
        if (dataUri) {
          elements.push({ kind: "image", frame, dataUri });
          continue;
        }
      }

      const phType = attrVal(ph, "type") ?? phDefaults?.phType;
      const masterLevels =
        phType === "title" || phType === "ctrTitle"
          ? masterTxStyles.titleStyle
          : phType
          ? masterTxStyles.bodyStyle
          : masterTxStyles.otherStyle;

      const inferredPt =
        phDefaults?.defaultFontSizePt ??
        masterLevels.get(0)?.fontSizePt ??
        (phType === "title" || phType === "ctrTitle"
          ? 28
          : phType === "subTitle"
          ? 18
          : 14);
      const inferredAlign =
        phDefaults?.defaultAlign ??
        masterLevels.get(0)?.align ??
        (phType === "ctrTitle" || phType === "subTitle" ? "center" : undefined);

      const txBody = firstChild(node, "txBody");
      const parsedBody = parsePptxTextBody(
        txBody,
        themeColors,
        rels,
        inferredPt,
        inferredAlign,
        phDefaults?.defaultColor ?? masterLevels.get(0)?.color,
        phDefaults?.defaultFontFamily ?? masterLevels.get(0)?.fontFamily,
        masterLevels,
        theme,
        phDefaults?.levels,
      );

      const hasVisibleText = parsedBody.paragraphs.some((p) =>
        p.runs.some((r) => r.kind === "text" && r.text.trim().length > 0),
      );
      if (!hasVisibleText && !fillColor && !gradientCss && !borderColor) {
        continue;
      }

      elements.push({
        kind: "shape",
        frame,
        geometry,
        fillColor,
        gradientCss,
        borderColor,
        borderWidthPx,
        borderRadiusPct: geometry === "roundRect" ? 8 : undefined,
        ...(headEnd && headEnd !== "none" ? { lineStartArrow: headEnd } : {}),
        ...(tailEnd && tailEnd !== "none" ? { lineEndArrow: tailEnd } : {}),
        verticalAlign: parsedBody.verticalAlign,
        paddingPt: parsedBody.paddingPt,
        paragraphs: parsedBody.paragraphs,
      });
      continue;
    }

    if (node.local === "pic") {
      const spPr = firstChild(node, "spPr");
      const rawXfrm = readXfrm(firstChild(spPr, "xfrm"));
      if (!rawXfrm) continue;
      const frame = toFrame(applyAncestors(rawXfrm), slideCx, slideCy);

      const blip = firstChild(firstChild(node, "blipFill"), "blip");
      const embedId = blip?.attrs["r:embed"] || blip?.attrs.embed;
      if (!embedId) continue;
      const rel = rels.get(embedId);
      if (!rel || rel.external) continue;
      const target = resolveZipTarget(slidePath, rel.target);
      if (!target) continue;
      const dataUri = loadSafeMediaDataUri(zip, target, mediaState);
      if (!dataUri) continue;

      const cNvPr = firstChild(firstChild(node, "nvPicPr"), "cNvPr");
      const alphaModFix = firstChild(blip, "alphaModFix");
      const amt = numAttr(alphaModFix, "amt");
      const opacity = amt !== undefined ? Math.max(0.05, Math.min(1, amt / 100000)) : undefined;

      elements.push({
        kind: "image",
        frame,
        dataUri,
        alt: cNvPr?.attrs.descr || cNvPr?.attrs.name || undefined,
        opacity,
      });
      continue;
    }

    if (node.local === "graphicFrame") {
      const rawXfrm = readXfrm(firstChild(node, "xfrm"));
      if (!rawXfrm) continue;
      const frame = toFrame(applyAncestors(rawXfrm), slideCx, slideCy);

      // Check for embedded chart
      const chartRef = collectDescendants(node, "chart")[0];
      if (chartRef) {
        const cRelId = chartRef.attrs["r:id"] || chartRef.attrs.id;
        const cRel = cRelId ? rels.get(cRelId) : undefined;
        const chartPath =
          cRel && !cRel.external ? resolveZipTarget(slidePath, cRel.target) : null;
        if (chartPath) {
          const parsedChart = parseDrawingChartXml(zip, chartPath, themeColors);
          if (parsedChart) {
            elements.push({
              kind: "chart",
              frame,
              ...parsedChart,
            });
            continue;
          }
        }
      }

      const tbl = collectDescendants(node, "tbl")[0];
      if (!tbl) continue;

      const gridCols = childElements(firstChild(tbl, "tblGrid"), "gridCol")
        .map((c) => numAttr(c, "w") ?? 0)
        .filter((w) => w > 0);
      const totalW = gridCols.reduce((a, b) => a + b, 0);
      const colWidthsPct =
        totalW > 0
          ? gridCols.map((w) => Math.round((w / totalW) * 1000) / 10)
          : [];

      const rows: PptxTableCell[][] = [];
      for (const tr of childElements(tbl, "tr")) {
        const rowCells: PptxTableCell[] = [];
        for (const tc of childElements(tr, "tc")) {
          if (attrVal(tc, "hMerge") === "1" || attrVal(tc, "vMerge") === "1") {
            continue;
          }
          const colSpan = Math.max(1, numAttr(tc, "gridSpan") ?? 1);
          const rowSpan = Math.max(1, numAttr(tc, "rowSpan") ?? 1);
          const tcPr = firstChild(tc, "tcPr");
          const { fillColor } = parsePptxFill(tcPr, themeColors);
          const anchor = attrVal(tcPr, "anchor");
          const verticalAlign: PptxTableCell["verticalAlign"] =
            anchor === "ctr" ? "middle" : anchor === "b" ? "bottom" : "top";
          const borderColor =
            resolveDrawingColor(firstChild(firstChild(tcPr, "lnB"), "solidFill"), themeColors) ??
            resolveDrawingColor(firstChild(firstChild(tcPr, "lnT"), "solidFill"), themeColors) ??
            resolveDrawingColor(firstChild(firstChild(tcPr, "lnL"), "solidFill"), themeColors) ??
            resolveDrawingColor(firstChild(firstChild(tcPr, "lnR"), "solidFill"), themeColors);
          const parsedBody = parsePptxTextBody(
            firstChild(tc, "txBody"),
            themeColors,
            rels,
            12,
            undefined,
            undefined,
            undefined,
            undefined,
            theme,
          );
          rowCells.push({
            colSpan,
            rowSpan,
            fillColor,
            borderColor,
            verticalAlign,
            paragraphs: parsedBody.paragraphs,
          });
        }
        rows.push(rowCells);
      }

      elements.push({ kind: "table", frame, colWidthsPct, rows });
    }
  }

  return elements;
}

function getPartRelsPath(partPath: string): string {
  const file = path.posix.basename(partPath);
  const dir = path.posix.dirname(partPath);
  return path.posix.join(dir, "_rels", `${file}.rels`);
}

export function parsePptxBuffer(buf: Buffer): RealPptxView {
  const zip = new AdmZip(buf);
  const presXml = readZipEntryText(zip, "ppt/presentation.xml");
  if (!presXml) {
    throw new Error("Archive is missing ppt/presentation.xml.");
  }
  const presDoc = parseXml(presXml);
  if (!presDoc) {
    throw new Error("Invalid ppt/presentation.xml.");
  }

  const core = parseCoreProps(zip);
  const presRels = parseRelationships(zip, "ppt/_rels/presentation.xml.rels");
  const mediaState: MediaLoaderState = { cache: new Map(), count: 0, totalBytes: 0 };

  const sldSz = firstChild(presDoc, "sldSz");
  const slideCx = numAttr(sldSz, "cx") || 12192000;
  const slideCy = numAttr(sldSz, "cy") || 6858000;
  const slideWidthPx = Math.max(320, Math.round(slideCx / EMU_PER_PIXEL));
  const slideHeightPx = Math.max(200, Math.round(slideCy / EMU_PER_PIXEL));
  const aspectRatio = Math.round((slideCx / slideCy) * 10000) / 10000;

  let themePath = "ppt/theme/theme1.xml";
  for (const rel of presRels.values()) {
    if (!rel.external && rel.type.endsWith("/theme")) {
      const resolved = resolveZipTarget("ppt/presentation.xml", rel.target);
      if (resolved) {
        themePath = resolved;
        break;
      }
    }
  }
  const parsedTheme = parseThemeColors(zip, themePath);
  const themeColors = parsedTheme.colors;

  const orderedSlidePaths: string[] = [];
  const sldIdLst = firstChild(presDoc, "sldIdLst");
  if (sldIdLst) {
    for (const sldId of childElements(sldIdLst, "sldId")) {
      const rId = sldId.attrs["r:id"] || sldId.attrs.id;
      const rel = rId ? presRels.get(rId) : undefined;
      if (rel && !rel.external) {
        const target = resolveZipTarget("ppt/presentation.xml", rel.target);
        if (target) orderedSlidePaths.push(target);
      }
    }
  }

  if (orderedSlidePaths.length === 0) {
    const slideEntries = zip
      .getEntries()
      .map((e) => e.entryName)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => {
        const na = Number(/slide(\d+)\.xml/i.exec(a)?.[1] ?? 0);
        const nb = Number(/slide(\d+)\.xml/i.exec(b)?.[1] ?? 0);
        return na - nb;
      });
    orderedSlidePaths.push(...slideEntries);
  }

  const truncated = orderedSlidePaths.length > MAX_PPTX_SLIDES;
  const slidePaths = orderedSlidePaths.slice(0, MAX_PPTX_SLIDES);
  const slides: RealPptxSlide[] = [];

  // Memoize shared presentation parts (rels, theme, master, layouts, backgrounds) across slides
  const relsCache = new Map<string, Map<string, RelEntry>>();
  const getCachedRels = (relsPath: string): Map<string, RelEntry> => {
    let hit = relsCache.get(relsPath);
    if (!hit) {
      hit = parseRelationships(zip, relsPath);
      relsCache.set(relsPath, hit);
    }
    return hit;
  };
  const themeCache = new Map<string, ParsedTheme>();
  const getCachedTheme = (tPath: string): ParsedTheme => {
    let hit = themeCache.get(tPath);
    if (!hit) {
      hit = parseThemeColors(zip, tPath);
      themeCache.set(tPath, hit);
    }
    return hit;
  };
  const masterTxStylesCache = new Map<string, MasterTextStyles>();
  const placeholdersCache = new Map<string, Map<string, PlaceholderDefaults>>();
  const partBgCache = new Map<string, { backgroundColor?: string; backgroundGradientCss?: string; backgroundImageDataUri?: string }>();

  const hasBg = (info: { backgroundColor?: string; backgroundGradientCss?: string; backgroundImageDataUri?: string }) =>
    Boolean(info.backgroundColor || info.backgroundGradientCss || info.backgroundImageDataUri);

  for (let i = 0; i < slidePaths.length; i++) {
    const slidePath = slidePaths[i];
    const slideXml = readZipEntryText(zip, slidePath);
    if (!slideXml) continue;
    const slideDoc = parseXml(slideXml);
    if (!slideDoc) continue;

    const rels = getCachedRels(getPartRelsPath(slidePath));

    let layoutPath: string | null = null;
    let notesPath: string | null = null;
    for (const rel of rels.values()) {
      if (rel.external) continue;
      if (rel.type.endsWith("/slideLayout")) {
        layoutPath = resolveZipTarget(slidePath, rel.target);
      } else if (rel.type.endsWith("/notesSlide")) {
        notesPath = resolveZipTarget(slidePath, rel.target);
      }
    }

    let masterPath: string | null = null;
    let layoutRels = new Map<string, RelEntry>();
    if (layoutPath) {
      layoutRels = getCachedRels(getPartRelsPath(layoutPath));
      for (const rel of layoutRels.values()) {
        if (!rel.external && rel.type.endsWith("/slideMaster")) {
          masterPath = resolveZipTarget(layoutPath, rel.target);
          break;
        }
      }
    }

    // Inherit placeholders & master text styles cleanly: slideMaster -> slideLayout
    const placeholders = new Map<string, PlaceholderDefaults>();
    let masterTxStyles: MasterTextStyles = {
      titleStyle: new Map(),
      bodyStyle: new Map(),
      otherStyle: new Map(),
    };
    let slideTheme = parsedTheme;
    let resolvedThemePath = themePath;

    if (masterPath) {
      const masterRels = getCachedRels(getPartRelsPath(masterPath));
      for (const rel of masterRels.values()) {
        if (!rel.external && rel.type.endsWith("/theme")) {
          const mTheme = resolveZipTarget(masterPath, rel.target);
          if (mTheme) {
            resolvedThemePath = mTheme;
            slideTheme = getCachedTheme(mTheme);
          }
          break;
        }
      }
      const mStyleKey = `${masterPath}:${resolvedThemePath}`;
      let cachedTx = masterTxStylesCache.get(mStyleKey);
      if (!cachedTx) {
        cachedTx = parseMasterTextStyles(zip, masterPath, slideTheme.colors, slideTheme);
        masterTxStylesCache.set(mStyleKey, cachedTx);
      }
      masterTxStyles = cachedTx;

      const mPhKey = `master:${masterPath}:${resolvedThemePath}`;
      let masterPh = placeholdersCache.get(mPhKey);
      if (!masterPh) {
        masterPh = new Map<string, PlaceholderDefaults>();
        parsePlaceholderMapInto(zip, masterPath, slideTheme.colors, masterPh, false, slideTheme);
        placeholdersCache.set(mPhKey, masterPh);
      }
      for (const [k, v] of masterPh) placeholders.set(k, v);
    }
    if (layoutPath) {
      const lPhKey = `layout:${layoutPath}:${resolvedThemePath}`;
      let layoutPh = placeholdersCache.get(lPhKey);
      if (!layoutPh) {
        layoutPh = new Map<string, PlaceholderDefaults>();
        parsePlaceholderMapInto(zip, layoutPath, slideTheme.colors, layoutPh, true, slideTheme);
        placeholdersCache.set(lPhKey, layoutPh);
      }
      for (const [k, v] of layoutPh) {
        const existing = placeholders.get(k);
        placeholders.set(k, existing ? { ...existing, ...v } : v);
      }
    }

    const slideThemeColors = slideTheme.colors;

    // Background cascade: slide -> slideLayout -> slideMaster
    let bgInfo = parseSlideBackground(
      zip,
      slideDoc,
      slidePath,
      rels,
      slideThemeColors,
      mediaState,
    );

    if (!hasBg(bgInfo) && layoutPath) {
      let cachedLBg = partBgCache.get(layoutPath);
      if (!cachedLBg) {
        const layoutXml = readZipEntryText(zip, layoutPath);
        cachedLBg = layoutXml
          ? parseSlideBackground(zip, parseXml(layoutXml), layoutPath, layoutRels, slideThemeColors, mediaState)
          : {};
        partBgCache.set(layoutPath, cachedLBg);
      }
      bgInfo = cachedLBg;
    }
    if (!hasBg(bgInfo) && masterPath) {
      let cachedMBg = partBgCache.get(masterPath);
      if (!cachedMBg) {
        const masterXml = readZipEntryText(zip, masterPath);
        const masterRels = getCachedRels(getPartRelsPath(masterPath));
        cachedMBg = masterXml
          ? parseSlideBackground(zip, parseXml(masterXml), masterPath, masterRels, slideThemeColors, mediaState)
          : {};
        partBgCache.set(masterPath, cachedMBg);
      }
      bgInfo = cachedMBg;
    }

    const spTree = firstChild(firstChild(slideDoc, "cSld"), "spTree");
    const elements = parsePptxTreeNodes(
      zip,
      expandAlternateContent(spTree?.children ?? []),
      slidePath,
      rels,
      slideThemeColors,
      placeholders,
      masterTxStyles,
      mediaState,
      slideCx,
      slideCy,
      [],
      slideTheme,
    );

    let notes: string | undefined;
    if (notesPath) {
      const notesXml = readZipEntryText(zip, notesPath);
      if (notesXml) {
        const notesDoc = parseXml(notesXml);
        const notesText = collectDescendants(notesDoc, "txBody")
          .map((tb) => collectPlainText(tb))
          .filter((t) => t.length > 0 && !/^\d+$/.test(t))
          .join("\n\n");
        if (notesText) notes = notesText;
      }
    }

    slides.push({
      index: i + 1,
      ...bgInfo,
      elements,
      notes,
    });
  }

  return {
    kind: "pptx",
    title: core.title,
    author: core.author,
    slideWidthPx,
    slideHeightPx,
    aspectRatio,
    slides,
    mediaCount: mediaState.count,
    ...(truncated ? { truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// .pdf Per-Page Metadata + Text Extraction + Unified Entrypoint
// ---------------------------------------------------------------------------

function extractPdfInfoString(headerSample: string, key: string): string | undefined {
  const re = new RegExp(`/${key}\\s*\\(([^()]{1,200})\\)`);
  const match = re.exec(headerSample);
  if (match) {
    return (
      decodePdfStringLiteral(match[1])
        .replace(/[\x00-\x1f]/g, " ")
        .trim() || undefined
    );
  }
  const hexRe = new RegExp(`/${key}\\s*<([0-9A-Fa-f\\s]{2,400})>`);
  const hexMatch = hexRe.exec(headerSample);
  if (hexMatch) {
    return (
      decodePdfHexString(hexMatch[1])
        .replace(/[\x00-\x1f]/g, " ")
        .trim() || undefined
    );
  }
  return undefined;
}

function capExtractedText(s: string, max = 50_000): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + "\n…[content truncated]";
}

function decodePdfStringLiteral(s: string): string {
  return s
    .replace(/\\([0-7]{1,3})/g, (_, oct: string) =>
      String.fromCharCode(Number.parseInt(oct, 8) & 0xff),
    )
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\\/g, "\\");
}

function decodePdfHexString(hexRaw: string): string {
  const hex = hexRaw.replace(/\s+/g, "");
  if (hex.length < 2) return "";
  const bytes: number[] = [];
  for (let i = 0; i + 1 < hex.length; i += 2) {
    bytes.push(Number.parseInt(hex.slice(i, i + 2), 16));
  }
  const buf = Buffer.from(bytes);
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // UTF-16BE
    const chars: string[] = [];
    for (let i = 2; i + 1 < buf.length; i += 2) {
      chars.push(String.fromCharCode((buf[i] << 8) | buf[i + 1]));
    }
    return chars.join("");
  }
  return buf.toString("latin1");
}

function extractTextFromContentStream(
  rawStream: string,
  inflateFn: (b: Buffer, opts?: { maxOutputLength?: number }) => Buffer,
  inflateRawFn: (b: Buffer, opts?: { maxOutputLength?: number }) => Buffer,
): string {
  let content = rawStream;
  // Inflate compressed streams cleanly; fall back to plain content if uncompressed
  try {
    content = inflateFn(Buffer.from(rawStream, "latin1"), {
      maxOutputLength: MAX_XML_ENTRY_BYTES,
    }).toString("latin1");
  } catch {
    try {
      content = inflateRawFn(Buffer.from(rawStream, "latin1"), {
        maxOutputLength: MAX_XML_ENTRY_BYTES,
      }).toString("latin1");
    } catch {
      // Uncompressed PDF content stream if it contains BT/ET text operators
      if (!/\bBT\b[\s\S]*?\bET\b/.test(rawStream)) {
        return "";
      }
    }
  }

  const blocks: string[] = [];
  const btChunks = content.split(/\bET\b/);
  for (const chunk of btChunks) {
    const parts: string[] = [];
    // Parse TJ arrays (strings + kerning numbers), Tj/single strings, hex strings, and line-break operators
    const tokenRe = /\[([^\]]*)\]\s*TJ|\(([^()\\]*(?:\\.[^()\\]*)*)\)|<([0-9A-Fa-f\s]+)>|\b(?:T\*|TD|Td)\b/g;
    let tm: RegExpExecArray | null;
    while ((tm = tokenRe.exec(chunk)) !== null) {
      if (tm[1] !== undefined) {
        // TJ array: [(hel) -200 (lo)] TJ
        const innerRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)|<([0-9A-Fa-f\s]+)>|(-?\d+(?:\.\d+)?)/g;
        let im: RegExpExecArray | null;
        while ((im = innerRe.exec(tm[1])) !== null) {
          if (im[1] !== undefined) {
            const t = decodePdfStringLiteral(im[1]);
            if (t) parts.push(t);
          } else if (im[2] !== undefined) {
            const t = decodePdfHexString(im[2]);
            if (t) parts.push(t);
          } else if (im[3] !== undefined) {
            const kern = Number(im[3]);
            if (Number.isFinite(kern) && kern < -180 && parts.length > 0 && !parts[parts.length - 1].endsWith(" ")) {
              parts.push(" ");
            }
          }
        }
      } else if (tm[2] !== undefined) {
        const t = decodePdfStringLiteral(tm[2]);
        if (t && /[^\s]/.test(t)) parts.push(t);
      } else if (tm[3] !== undefined) {
        const t = decodePdfHexString(tm[3]);
        if (t && /[^\s]/.test(t)) parts.push(t);
      } else {
        // T* / Td / TD newline hint
        if (parts.length > 0 && !/\s$/.test(parts[parts.length - 1])) {
          parts.push(" ");
        }
      }
    }

    const joined = parts.join("").trim();
    if (joined) {
      blocks.push(joined);
    }
  }

  return blocks.join(" ").replace(/\s+/g, " ").trim();
}

const MAX_PDF_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_PDF_TEXT_ACCUM_CHARS = 100_000;

function collectPdfPageIdsInOrder(objBodies: Map<number, string>): number[] {
  const ordered: number[] = [];
  const visited = new Set<number>();

  // Find root /Pages object via /Catalog -> /Pages N 0 R, or direct /Type /Pages without /Parent
  let rootPagesId: number | undefined;
  for (const [id, body] of objBodies.entries()) {
    if (/\/Type\s*\/Catalog\b/.test(body)) {
      const m = /\/Pages\s+(\d+)\s+\d+\s+R/.exec(body);
      if (m) {
        rootPagesId = Number(m[1]);
        break;
      }
    }
  }
  if (rootPagesId === undefined) {
    for (const [id, body] of objBodies.entries()) {
      if (/\/Type\s*\/Pages\b/.test(body) && !/\/Parent\s+\d+\s+\d+\s+R/.test(body)) {
        rootPagesId = id;
        break;
      }
    }
  }

  const walk = (objId: number) => {
    if (visited.has(objId) || ordered.length >= 2000) return;
    visited.add(objId);
    const body = objBodies.get(objId);
    if (!body) return;
    if (/\/Type\s*\/Page\b(?!s)/.test(body)) {
      ordered.push(objId);
      return;
    }
    const kidsMatch = /\/Kids\s*\[([^\]]*)\]/.exec(body);
    if (kidsMatch) {
      for (const m of kidsMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
        walk(Number(m[1]));
      }
    }
  };

  if (rootPagesId !== undefined) {
    walk(rootPagesId);
  }
  if (ordered.length === 0) {
    for (const [id, body] of objBodies.entries()) {
      if (/\/Type\s*\/Page\b(?!s)/.test(body)) {
        ordered.push(id);
      }
    }
  }
  return ordered;
}

async function extractPdfPagesFromBuffer(
  buf: Buffer,
  preDecodedLatin?: string,
): Promise<{ pages: Array<{ pageNumber: number; text: string }>; extractedText: string }> {
  const { inflateRawSync, inflateSync } = await import("node:zlib");
  const latin =
    preDecodedLatin ??
    (buf.length <= MAX_PDF_SCAN_BYTES
      ? buf.toString("latin1")
      : buf.subarray(0, MAX_PDF_SCAN_BYTES).toString("latin1"));

  // Index PDF objects by object id so /Page -> /Contents N 0 R maps accurately per page
  const objBodies = new Map<number, string>();
  const objRe = /(?:^|[\r\n])\s*(\d+)\s+\d+\s+obj\b([\s\S]*?)\bendobj\b/g;
  let om: RegExpExecArray | null;
  while ((om = objRe.exec(latin)) !== null) {
    objBodies.set(Number(om[1]), om[2]);
  }

  const orderedPageIds = collectPdfPageIdsInOrder(objBodies);
  const pages: Array<{ pageNumber: number; text: string }> = [];
  let pageCounter = 0;
  let totalChars = 0;

  for (const pageId of orderedPageIds) {
    const body = objBodies.get(pageId);
    if (!body) continue;
    pageCounter++;
    if (totalChars >= MAX_PDF_TEXT_ACCUM_CHARS) {
      pages.push({ pageNumber: pageCounter, text: "" });
      continue;
    }
    const contentRefs: number[] = [];
    const arrMatch = /\/Contents\s*\[([^\]]+)\]/.exec(body);
    if (arrMatch) {
      for (const m of arrMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
        contentRefs.push(Number(m[1]));
      }
    } else {
      const singleMatch = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(body);
      if (singleMatch) contentRefs.push(Number(singleMatch[1]));
    }

    const pageParts: string[] = [];
    for (const refId of contentRefs) {
      const streamObj = objBodies.get(refId);
      if (!streamObj) continue;
      const sm = /stream\r?\n([\s\S]*?)endstream/.exec(streamObj);
      if (!sm) continue;
      const txt = extractTextFromContentStream(sm[1], inflateSync, inflateRawSync);
      if (txt) {
        pageParts.push(txt);
        totalChars += txt.length;
      }
      if (totalChars >= MAX_PDF_TEXT_ACCUM_CHARS) break;
    }
    pages.push({ pageNumber: pageCounter, text: pageParts.join(" ").trim() });
  }

  const hasPerPageText = pages.some((p) => p.text.length > 0);
  if (hasPerPageText) {
    const joined = pages
      .filter((p) => p.text.length > 0)
      .map((p) => `[Page ${p.pageNumber}]\n${p.text}`)
      .join("\n\n");
    return { pages, extractedText: capExtractedText(joined) };
  }

  // Fallback for PDFs without explicit /Page -> /Contents object references
  const streamRe = /stream\r?\n([\s\S]*?)endstream/g;
  const fallbackBlocks: string[] = [];
  let fallbackChars = 0;
  let sm: RegExpExecArray | null;
  while ((sm = streamRe.exec(latin)) !== null) {
    const t = extractTextFromContentStream(sm[1], inflateSync, inflateRawSync);
    if (t) {
      fallbackBlocks.push(t);
      fallbackChars += t.length;
      if (fallbackChars >= MAX_PDF_TEXT_ACCUM_CHARS) break;
    }
  }
  const combined = fallbackBlocks.join(" ").replace(/\s+/g, " ").trim();
  return { pages, extractedText: capExtractedText(combined) };
}

// ---------------------------------------------------------------------------
// Mtime/Size-Keyed In-Memory LRU Caches for Parsed Views & Extracted Text
// ---------------------------------------------------------------------------

type ExtractedOfficeTextResult = {
  path: string;
  type: "docx" | "pptx" | "xlsx" | "csv" | "pdf" | "unknown";
  text: string;
};

const realViewCache = new MtimeLruCache<OfficeRealView>(24, 64 * 1024 * 1024);
const extractedTextCache = new MtimeLruCache<ExtractedOfficeTextResult>(32, 16 * 1024 * 1024);

registerOfficeCacheInvalidator((absPath?: string) => {
  if (absPath) {
    realViewCache.delete(absPath);
    extractedTextCache.delete(absPath);
  } else {
    realViewCache.clear();
    extractedTextCache.clear();
  }
});

function estimateOfficeViewBytes(view: OfficeRealView, fallbackSize: number): number {
  if (view.kind === "xlsx") {
    let cellCount = 0;
    for (const s of view.sheets) cellCount += s.cells.length;
    return Math.max(1024, cellCount * 220);
  }
  return Math.max(1024, fallbackSize * 2);
}

/**
 * Derives a compact plain-text representation directly from an already-parsed
 * OfficeRealView without re-reading disk or re-parsing ZIP/XML archives.
 */
export function extractPlainTextFromRealView(view: OfficeRealView): string | undefined {
  if (view.kind === "pdf" || view.kind === "error") {
    return view.extractedText;
  }
  if (view.kind === "xlsx") {
    return formatSpreadsheetTextFromView(view);
  }
  if (view.kind === "docx") {
    const parts: string[] = [];
    for (const block of view.blocks) {
      if (block.kind === "paragraph") {
        const line = runsToPlainText(block.runs);
        if (line) parts.push(line);
      } else if (block.kind === "table") {
        for (const row of block.rows) {
          const rowTxt = row.cells
            .map((c) => c.blocks.map((p) => runsToPlainText(p.runs)).join(" "))
            .join("\t");
          if (rowTxt.trim()) parts.push(rowTxt);
        }
      }
    }
    return capExtractedText(parts.join("\n"));
  }
  if (view.kind === "pptx") {
    const parts: string[] = [];
    for (const slide of view.slides) {
      const slideTexts: string[] = [];
      for (const el of slide.elements) {
        if (el.kind === "shape") {
          for (const p of el.paragraphs) {
            const t = runsToPlainText(p.runs);
            if (t) slideTexts.push(t);
          }
        } else if (el.kind === "table") {
          for (const row of el.rows) {
            const rt = row.map((c) => c.paragraphs.map((p) => runsToPlainText(p.runs)).join(" ")).join(" ");
            if (rt.trim()) slideTexts.push(rt);
          }
        }
      }
      if (slideTexts.length > 0) {
        parts.push(`--- Slide ${slide.index} ---\n${slideTexts.join(" ")}`);
      }
    }
    return capExtractedText(parts.join("\n\n"));
  }
  return undefined;
}

export async function inspectPdfFile(absPath: string, preStat?: { size: number }): Promise<RealPdfView> {
  const stat = preStat ?? (await fs.stat(absPath));
  const buf = await fs.readFile(absPath);
  const fullLatin =
    buf.length <= MAX_PDF_SCAN_BYTES
      ? buf.toString("latin1")
      : buf.subarray(0, Math.min(buf.length, 512 * 1024)).toString("latin1");
  const pageMatches = fullLatin.match(/\/Type\s*\/Page\b(?!s)/g);
  const { pages, extractedText } = await extractPdfPagesFromBuffer(
    buf,
    buf.length <= MAX_PDF_SCAN_BYTES ? fullLatin : undefined,
  );

  const pageCountHint =
    pages.length > 0
      ? pages.length
      : pageMatches && pageMatches.length > 0
      ? pageMatches.length
      : undefined;

  return {
    kind: "pdf",
    title: extractPdfInfoString(fullLatin, "Title"),
    author: extractPdfInfoString(fullLatin, "Author"),
    pageCountHint,
    sizeBytes: stat.size,
    extractedText: extractedText || undefined,
    ...(pages.length > 0 ? { pages } : {}),
  };
}

export async function parseOfficeRealView(absPath: string): Promise<OfficeRealView> {
  const ext = path.extname(absPath).toLowerCase();
  const fileType: "docx" | "pptx" | "xlsx" | "pdf" =
    ext === ".pptx"
      ? "pptx"
      : ext === ".pdf"
      ? "pdf"
      : ext === ".xlsx" || ext === ".xlsm" || ext === ".csv" || ext === ".tsv"
      ? "xlsx"
      : "docx";

  try {
    const stat = await fs.stat(absPath);
    const cached = realViewCache.get(absPath, stat.mtimeMs, stat.size);
    if (cached) {
      return cached;
    }

    let view: OfficeRealView;
    if (fileType === "pdf") {
      view = await inspectPdfFile(absPath, stat);
    } else {
      const buf = await fs.readFile(absPath);
      if (ext === ".csv" || ext === ".tsv") {
        view = parseDelimitedSpreadsheet(buf, ext === ".tsv" ? "\t" : undefined);
      } else if (ext === ".xlsx" || ext === ".xlsm") {
        view = parseXlsxBuffer(buf, ext);
      } else if (fileType === "docx") {
        view = parseDocxBuffer(buf);
      } else {
        view = parsePptxBuffer(buf);
      }
    }

    realViewCache.set(absPath, stat.mtimeMs, stat.size, view, estimateOfficeViewBytes(view, stat.size));
    return view;
  } catch (err) {
    let extractedText: string | undefined;
    try {
      const extracted = await extractOfficeText(absPath);
      if (extracted.text) extractedText = extracted.text;
    } catch {
      /* ignore */
    }
    return {
      kind: "error",
      fileType,
      error: err instanceof Error ? err.message : "Failed to parse document",
      extractedText,
    };
  }
}

// ---------------------------------------------------------------------------
// Text Extraction (.docx, .pptx, .xlsx, .xlsm, .csv, .tsv, .pdf)
// ---------------------------------------------------------------------------

function resolvePresentationSlides(zip: AdmZip): Array<{ slidePath: string }> {
  const presXml = readZipEntryText(zip, "ppt/presentation.xml");
  const presDoc = presXml ? parseXml(presXml) : null;
  if (!presDoc) return [];

  const presRels = parseRelationships(zip, "ppt/_rels/presentation.xml.rels");
  const out: Array<{ slidePath: string }> = [];
  const sldIdLst = firstChild(presDoc, "sldIdLst");
  if (!sldIdLst) return [];

  for (const sldId of childElements(sldIdLst, "sldId")) {
    const rId = sldId.attrs["r:id"] || sldId.attrs.id;
    const rel = rId ? presRels.get(rId) : undefined;
    if (rel && !rel.external) {
      const target = resolveZipTarget("ppt/presentation.xml", rel.target);
      if (target) out.push({ slidePath: target });
    }
  }
  return out;
}

export async function extractOfficeText(
  absPath: string,
): Promise<ExtractedOfficeTextResult> {
  const ext = path.extname(absPath).toLowerCase();
  try {
    const stat = await fs.stat(absPath);
    const cachedText = extractedTextCache.get(absPath, stat.mtimeMs, stat.size);
    if (cachedText) {
      return { ...cachedText, path: absPath };
    }

    const cachedView = realViewCache.get(absPath, stat.mtimeMs, stat.size);
    if (cachedView) {
      if (cachedView.kind === "xlsx") {
        const res: ExtractedOfficeTextResult = {
          path: absPath,
          type: ext === ".csv" || ext === ".tsv" ? "csv" : "xlsx",
          text: formatSpreadsheetTextFromView(cachedView),
        };
        extractedTextCache.set(absPath, stat.mtimeMs, stat.size, res, res.text.length * 2);
        return res;
      }
      if (cachedView.kind === "pdf" && cachedView.extractedText !== undefined) {
        const res: ExtractedOfficeTextResult = {
          path: absPath,
          type: "pdf",
          text: cachedView.extractedText,
        };
        extractedTextCache.set(absPath, stat.mtimeMs, stat.size, res, res.text.length * 2);
        return res;
      }
    }

    let result: ExtractedOfficeTextResult | null = null;
    if (ext === ".xlsx" || ext === ".xlsm" || ext === ".csv" || ext === ".tsv") {
      const res = await extractSpreadsheetText(absPath);
      result = { path: absPath, type: res.type, text: res.text };
    } else if (ext === ".docx") {
      const zip = new AdmZip(await fs.readFile(absPath));
      const xml = readZipEntryText(zip, "word/document.xml");
      if (xml) {
        const out: string[] = [];
        const tokenRe = /<w:t[^>]*>([\s\S]*?)<\/w:t>|<\/w:p>/g;
        let m: RegExpExecArray | null;
        while ((m = tokenRe.exec(xml)) !== null) {
          if (m[0] === "</w:p>") out.push("\n");
          else if (m[1] !== undefined) out.push(decodeXmlEntities(m[1]));
        }
        result = { path: absPath, type: "docx", text: capExtractedText(out.join("").trim()) };
      }
    } else if (ext === ".pptx") {
      const zip = new AdmZip(await fs.readFile(absPath));
      const slideTargets = resolvePresentationSlides(zip);
      const fallbackEntries =
        slideTargets.length > 0
          ? slideTargets.map((s, idx) => ({ path: s.slidePath, num: idx + 1 }))
          : zip
              .getEntries()
              .map((e) => e.entryName)
              .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
              .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
              .map((p, idx) => ({ path: p, num: idx + 1 }));

      const parts: string[] = [];
      for (const s of fallbackEntries) {
        const xml = readZipEntryText(zip, s.path);
        if (!xml) continue;
        const runs: string[] = [];
        const tRe = /<a:t[^>]*>([\s\S]*?)<\/a:t>/g;
        let m: RegExpExecArray | null;
        while ((m = tRe.exec(xml)) !== null) {
          runs.push(decodeXmlEntities(m[1]));
        }
        if (runs.length > 0) {
          parts.push(`--- Slide ${s.num} ---\n${runs.join(" ")}`);
        }
      }
      result = { path: absPath, type: "pptx", text: capExtractedText(parts.join("\n\n")) };
    } else if (ext === ".pdf") {
      const buf = await fs.readFile(absPath);
      const { extractedText } = await extractPdfPagesFromBuffer(buf);
      result = { path: absPath, type: "pdf", text: extractedText };
    }

    if (result) {
      extractedTextCache.set(absPath, stat.mtimeMs, stat.size, result, result.text.length * 2);
      return result;
    }
  } catch {
    /* fall through */
  }
  return {
    path: absPath,
    type: "unknown",
    text: "(binary file — open in the file editor)",
  };
}

// ---------------------------------------------------------------------------
// Template Cloning & Inspection Summaries
// ---------------------------------------------------------------------------

export interface CloneOfficeTemplateOptions {
  stripOrphanRels?: boolean;
}

export interface CloneOfficeTemplateResult {
  ok: true;
  sourcePath: string;
  targetPath: string;
  entryCount: number;
  removedOrphanRels: number;
  removedOrphanParts: number;
}

const OOXML_ARCHIVE_EXT_RE = /\.(docx|pptx|xlsx|xlsm)$/i;

/**
 * Clones an Office template preserving all styles, media, headers/footers, themes,
 * and relationships, while cleanly stripping orphaned relationships by default.
 */
export async function cloneOfficeTemplate(
  sourceAbsPath: string,
  targetAbsPath: string,
  options: CloneOfficeTemplateOptions = {},
): Promise<CloneOfficeTemplateResult> {
  const buf = await fs.readFile(sourceAbsPath);
  await fs.mkdir(path.dirname(targetAbsPath), { recursive: true });

  if (!OOXML_ARCHIVE_EXT_RE.test(sourceAbsPath) && !OOXML_ARCHIVE_EXT_RE.test(targetAbsPath)) {
    await fs.writeFile(targetAbsPath, buf);
    notifyOfficeFileMutated(targetAbsPath);
    return {
      ok: true,
      sourcePath: sourceAbsPath,
      targetPath: targetAbsPath,
      entryCount: 1,
      removedOrphanRels: 0,
      removedOrphanParts: 0,
    };
  }

  const zip = new AdmZip(buf);
  const shouldStrip = options.stripOrphanRels ?? true;
  const { removedRels, removedParts } = shouldStrip
    ? stripOrphanedRels(zip)
    : { removedRels: 0, removedParts: 0 };

  const outBuf = zip.toBuffer();
  await fs.writeFile(targetAbsPath, outBuf);
  notifyOfficeFileMutated(targetAbsPath);
  return {
    ok: true,
    sourcePath: sourceAbsPath,
    targetPath: targetAbsPath,
    entryCount: zip.getEntries().length,
    removedOrphanRels: removedRels,
    removedOrphanParts: removedParts,
  };
}

export interface OfficeInspectOptions {
  sheet?: string;
  range?: string;
  slideIndex?: number;
  pageRange?: string;
}

const XLSX_INSPECT_CELL_CAP = 500;
const EXCEL_ERROR_RE = /^#(DIV\/0!|REF!|NAME\?|VALUE!|N\/A|NUM!|NULL!|CIRC!)$/;

function runsToPlainText(runs: RealInlineSegment[]): string {
  return runs
    .map((r) => (r.kind === "text" ? r.text : r.kind === "tab" ? "\t" : r.kind === "break" ? "\n" : ""))
    .join("");
}

function summarizeRunStyle(runs: RealInlineSegment[]) {
  const textStyles = runs
    .filter((s): s is Extract<RealInlineSegment, { kind: "text" }> => s.kind === "text")
    .map((s) => s.style)
    .filter((st): st is NonNullable<typeof st> => Boolean(st));
  if (textStyles.length === 0) return undefined;
  const first = textStyles[0];
  const summary: Record<string, unknown> = {};
  if (textStyles.some((s) => s.bold)) summary.bold = true;
  if (textStyles.some((s) => s.italic)) summary.italic = true;
  if (textStyles.some((s) => s.underline)) summary.underline = true;
  if (first.fontFamily) summary.fontFamily = first.fontFamily;
  if (first.fontSizePt !== undefined) summary.fontSizePt = first.fontSizePt;
  if (first.color) summary.color = first.color;
  return Object.keys(summary).length > 0 ? summary : undefined;
}

function parsePageRangeFilter(raw?: string): { start: number; end: number } | null {
  if (!raw) return null;
  const m = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(raw);
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start) return null;
  return { start, end };
}

function parseHexRgb(color?: string): [number, number, number] | null {
  if (!color) return null;
  const m = /^#([0-9a-fA-F]{6})$/.exec(color.trim());
  if (!m) return null;
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function relativeLuminance(rgb: [number, number, number]): number {
  const linear = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(hexA: string, hexB: string): number | null {
  const a = parseHexRgb(hexA);
  const b = parseHexRgb(hexB);
  if (!a || !b) return null;
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function computePptxSlideDiagnostics(
  elements: Array<PptxShapeElement & { elementIndex: number }>,
  slideWidthPx = 960,
  slideHeightPx = 540,
) {
  const outOfBounds: Array<{ elementIndex: number; reason: string }> = [];
  const smallText: Array<{ elementIndex: number; fontSizePt: number }> = [];
  const overlaps: Array<{ a: number; b: number }> = [];
  const textOverflow: Array<{ elementIndex: number; estimatedLines: number; capacityLines: number }> = [];
  const lowContrast: Array<{ elementIndex: number; fill: string; textColor: string; ratio: number }> = [];

  for (const el of elements) {
    const { leftPct, topPct, widthPct, heightPct } = el.frame;
    if (leftPct < -0.5 || topPct < -0.5 || leftPct + widthPct > 100.5 || topPct + heightPct > 100.5) {
      outOfBounds.push({
        elementIndex: el.elementIndex,
        reason: `frame (${leftPct.toFixed(1)}%,${topPct.toFixed(1)}% +${widthPct.toFixed(1)}%x${heightPct.toFixed(1)}%) exceeds slide bounds`,
      });
    }
    let maxFontPt = 14;
    let totalChars = 0;
    let firstTextColor: string | undefined;
    for (const p of el.paragraphs) {
      for (const r of p.runs) {
        if (r.kind === "text" && r.text.trim()) {
          totalChars += r.text.length;
          if (r.style?.fontSizePt !== undefined) {
            if (r.style.fontSizePt < 10) {
              smallText.push({ elementIndex: el.elementIndex, fontSizePt: r.style.fontSizePt });
            }
            maxFontPt = Math.max(maxFontPt, r.style.fontSizePt);
          }
          firstTextColor ??= r.style?.color;
        }
      }
    }
    if (totalChars > 0 && widthPct > 2 && heightPct > 2) {
      const boxW = (widthPct / 100) * slideWidthPx;
      const boxH = (heightPct / 100) * slideHeightPx;
      const charW = Math.max(4, maxFontPt * 0.55);
      const lineH = Math.max(10, maxFontPt * 1.35);
      const charsPerLine = Math.max(1, Math.floor(boxW / charW));
      const estimatedLines = el.paragraphs.reduce((acc, p) => {
        const pLen = runsToPlainText(p.runs).length;
        return acc + Math.max(1, Math.ceil(pLen / charsPerLine));
      }, 0);
      const capacityLines = Math.max(1, Math.floor(boxH / lineH));
      if (estimatedLines > capacityLines + 1) {
        textOverflow.push({ elementIndex: el.elementIndex, estimatedLines, capacityLines });
      }
    }
    if (el.fillColor && firstTextColor) {
      const ratio = contrastRatio(el.fillColor, firstTextColor);
      if (ratio !== null && ratio < 2.2) {
        lowContrast.push({
          elementIndex: el.elementIndex,
          fill: el.fillColor,
          textColor: firstTextColor,
          ratio: Number(ratio.toFixed(2)),
        });
      }
    }
  }

  for (let i = 0; i < elements.length; i++) {
    const a = elements[i];
    if (a.frame.widthPct > 85 && a.frame.heightPct > 85) continue;
    for (let j = i + 1; j < elements.length; j++) {
      const b = elements[j];
      if (b.frame.widthPct > 85 && b.frame.heightPct > 85) continue;
      const ix = Math.max(0, Math.min(a.frame.leftPct + a.frame.widthPct, b.frame.leftPct + b.frame.widthPct) - Math.max(a.frame.leftPct, b.frame.leftPct));
      const iy = Math.max(0, Math.min(a.frame.topPct + a.frame.heightPct, b.frame.topPct + b.frame.heightPct) - Math.max(a.frame.topPct, b.frame.topPct));
      const interArea = ix * iy;
      const minArea = Math.min(a.frame.widthPct * a.frame.heightPct, b.frame.widthPct * b.frame.heightPct);
      if (minArea > 0 && interArea / minArea > 0.15) {
        overlaps.push({ a: a.elementIndex, b: b.elementIndex });
      }
    }
  }

  if (
    outOfBounds.length === 0 &&
    smallText.length === 0 &&
    overlaps.length === 0 &&
    textOverflow.length === 0 &&
    lowContrast.length === 0
  ) {
    return undefined;
  }
  return { outOfBounds, overlaps, smallText, textOverflow, lowContrast };
}

/**
 * Produces an agent-ready inspection summary with exact 0-based indices, merged cell spans,
 * formatting summaries, header/footer text, sheet merges/widths/charts, and slide coordinates.
 */
export function summarizeOfficeRealView(
  view: Exclude<OfficeRealView, { kind: "error" }>,
  relPath: string,
  options?: OfficeInspectOptions,
) {
  if (view.kind === "docx") {
    let paragraphIndex = 0;
    let tableIndex = 0;
    const blocks = view.blocks.map((block, bodyIndex) => {
      if (block.kind === "paragraph") {
        const style = summarizeRunStyle(block.runs);
        const imageCount = block.runs.filter((r) => r.kind === "image").length;
        const charts = block.runs
          .filter((r): r is Extract<RealInlineSegment, { kind: "chart" }> => r.kind === "chart")
          .map((r) => ({
            chartType: r.chart.chartType,
            ...(r.chart.title ? { title: r.chart.title } : {}),
            seriesCount: r.chart.series.length,
          }));
        return {
          type: "paragraph" as const,
          bodyIndex,
          index: paragraphIndex++,
          headingLevel: block.headingLevel,
          isTitle: block.isTitle,
          isSubtitle: block.isSubtitle,
          listMarker: block.listMarker,
          align: block.align,
          ...(style ? { style } : {}),
          ...(imageCount > 0 ? { imageCount } : {}),
          ...(charts.length > 0 ? { chartCount: charts.length, charts } : {}),
          text: runsToPlainText(block.runs),
        };
      }
      if (block.kind === "table") {
        const curTableIdx = tableIndex++;
        const spans: Array<{
          row: number;
          col: number;
          rawCellIndex?: number;
          colSpan: number;
          rowSpan: number;
          vMerge?: "restart" | "continue";
        }> = [];
        const cellDetails: Array<
          Array<{
            rowIndex: number;
            colIndex: number;
            rawCellIndex?: number;
            colSpan: number;
            rowSpan: number;
            vMerge?: "restart" | "continue";
            text: string;
            style?: Record<string, unknown>;
            hasImage?: boolean;
          }>
        > = [];
        const rows = block.rows.map((row, rIdx) => {
          const rowDetails: (typeof cellDetails)[number] = [];
          const rowTexts = row.cells.map((cell, cIdx) => {
            if (cell.colSpan > 1 || cell.rowSpan > 1 || cell.vMerge) {
              spans.push({
                row: rIdx,
                col: cell.colIndex ?? cIdx,
                rawCellIndex: cell.rawCellIndex,
                colSpan: cell.colSpan,
                rowSpan: cell.rowSpan,
                ...(cell.vMerge ? { vMerge: cell.vMerge } : {}),
              });
            }
            const text = cell.blocks.map((p) => runsToPlainText(p.runs)).join("\n");
            const firstPara = cell.blocks[0];
            const runStyle = firstPara ? summarizeRunStyle(firstPara.runs) : undefined;
            const styleSummary: Record<string, unknown> = { ...(runStyle ?? {}) };
            if (firstPara?.align) styleSummary.align = firstPara.align;
            if (cell.verticalAlign && cell.verticalAlign !== "top") styleSummary.vAlign = cell.verticalAlign;
            if (cell.backgroundColor) styleSummary.fill = cell.backgroundColor;
            if (cell.borders) styleSummary.borders = cell.borders;
            const hasImage = cell.blocks.some((p) => p.runs.some((r) => r.kind === "image"));
            rowDetails.push({
              rowIndex: rIdx,
              colIndex: cell.colIndex ?? cIdx,
              ...(cell.rawCellIndex !== undefined ? { rawCellIndex: cell.rawCellIndex } : {}),
              colSpan: cell.colSpan,
              rowSpan: cell.rowSpan,
              ...(cell.vMerge ? { vMerge: cell.vMerge } : {}),
              text,
              ...(Object.keys(styleSummary).length > 0 ? { style: styleSummary } : {}),
              ...(hasImage ? { hasImage: true } : {}),
            });
            return text;
          });
          if (row.rawCellGrid) {
            for (const rc of row.rawCellGrid) {
              if (rc.vMerge === "continue") {
                spans.push({
                  row: rIdx,
                  col: rc.colIndex,
                  rawCellIndex: rc.rawCellIndex,
                  colSpan: rc.colSpan,
                  rowSpan: 0,
                  vMerge: "continue",
                });
              }
            }
          }
          cellDetails.push(rowDetails);
          return rowTexts;
        });
        return {
          type: "table" as const,
          bodyIndex,
          tableIndex: curTableIdx,
          rowCount: block.rows.length,
          colCount: block.colWidthsPct?.length ?? (block.rows[0]?.rawCellGrid?.length ?? block.rows[0]?.cells.length ?? 0),
          colWidthsPct: block.colWidthsPct,
          ...(spans.length > 0 ? { spans } : {}),
          rows,
          cellDetails,
        };
      }
      return { type: "pageBreak" as const, bodyIndex };
    });
    const pageBreaks = blocks.filter((b) => b.type === "pageBreak").length;
    const totalWordEstimate = blocks.reduce((acc, b) => {
      if (b.type === "paragraph") return acc + b.text.split(/\s+/).filter(Boolean).length;
      if (b.type === "table") {
        return acc + b.rows.flat().join(" ").split(/\s+/).filter(Boolean).length;
      }
      return acc;
    }, 0);
    const estimatedPages = Math.max(1, pageBreaks + 1, Math.ceil(totalWordEstimate / 420));
    const wideTables = blocks
      .filter((b): b is Extract<typeof blocks[number], { type: "table" }> => b.type === "table" && b.colCount >= 8)
      .map((b) => ({ tableIndex: b.tableIndex, colCount: b.colCount }));
    return {
      kind: "docx" as const,
      path: relPath,
      title: view.title,
      author: view.author,
      pageSetup: view.pageSetup,
      headerText: view.headerText,
      footerText: view.footerText,
      paragraphCount: paragraphIndex,
      tableCount: tableIndex,
      mediaCount: view.mediaCount,
      truncated: view.truncated,
      diagnostics: {
        estimatedPages,
        ...(wideTables.length > 0 ? { wideTables } : {}),
        ...(paragraphIndex === 0 && tableIndex === 0 ? { emptyDocument: true } : {}),
      },
      blocks,
    };
  }

  if (view.kind === "pptx") {
    const targetSlides =
      options?.slideIndex !== undefined
        ? view.slides.filter((s) => s.index === options.slideIndex)
        : view.slides;
    const slides = targetSlides.map((slide) => {
      const texts: string[] = [];
      const tables: string[][][] = [];
      const shapeRefs: Array<PptxShapeElement & { elementIndex: number }> = [];
      let imageCount = slide.backgroundImageDataUri ? 1 : 0;
      const elements = slide.elements.map((el, elementIndex) => {
        if (el.kind === "image") {
          imageCount += 1;
          return { elementIndex, kind: "image" as const, frame: el.frame, alt: el.alt };
        }
        if (el.kind === "shape") {
          shapeRefs.push({ ...el, elementIndex });
          const shapeText = el.paragraphs.map((p) => runsToPlainText(p.runs)).filter(Boolean).join("\n");
          if (shapeText) texts.push(shapeText);
          let fontSizePt: number | undefined;
          let fontColor: string | undefined;
          let fontFamily: string | undefined;
          for (const p of el.paragraphs) {
            const firstRun = p.runs.find((r): r is Extract<RealInlineSegment, { kind: "text" }> => r.kind === "text");
            if (firstRun?.style) {
              fontSizePt ??= firstRun.style.fontSizePt;
              fontColor ??= firstRun.style.color;
              fontFamily ??= firstRun.style.fontFamily;
            }
          }
          return {
            elementIndex,
            kind: "shape" as const,
            frame: el.frame,
            geometry: el.geometry,
            fillColor: el.fillColor,
            borderColor: el.borderColor,
            fontFamily,
            fontSizePt,
            fontColor,
            text: shapeText || undefined,
          };
        }
        if (el.kind === "table") {
          const tableRows = el.rows.map((row) =>
            row.map((cell) => cell.paragraphs.map((p) => runsToPlainText(p.runs)).join("\n")),
          );
          tables.push(tableRows);
          return {
            elementIndex,
            kind: "table" as const,
            frame: el.frame,
            rowCount: el.rows.length,
            colCount: el.rows[0]?.length ?? 0,
            rows: tableRows,
          };
        }
        return {
          elementIndex,
          kind: "chart" as const,
          frame: el.frame,
          chartType: el.chartType,
          title: el.title,
          categories: el.categories,
          series: el.series,
        };
      });
      const diagnostics = computePptxSlideDiagnostics(
        shapeRefs,
        view.slideWidthPx,
        view.slideHeightPx,
      );
      return {
        slideIndex: slide.index,
        backgroundColor: slide.backgroundColor,
        notes: slide.notes,
        texts,
        tables: tables.length > 0 ? tables : undefined,
        imageCount,
        elements,
        ...(diagnostics ? { diagnostics } : {}),
      };
    });
    return {
      kind: "pptx" as const,
      path: relPath,
      title: view.title,
      author: view.author,
      slideWidthPx: view.slideWidthPx,
      slideHeightPx: view.slideHeightPx,
      slideCount: view.slides.length,
      mediaCount: view.mediaCount,
      truncated: view.truncated,
      slides,
    };
  }

  if (view.kind === "xlsx") {
    const sheetSummaries = view.sheets.map((s) => ({
      name: s.name,
      index: s.index,
      state: s.state,
      rowCount: s.rowCount,
      colCount: s.colCount,
      formulaCount: s.formulaCount,
      frozenRows: s.frozenRows,
      frozenCols: s.frozenCols,
      showGridLines: s.showGridLines,
      autoFilterRef: s.autoFilterRef,
      ...(s.headerText ? { headerText: s.headerText } : {}),
      ...(s.footerText ? { footerText: s.footerText } : {}),
      merges: s.merges,
      colWidthsPx: s.colWidthsPx,
      charts: s.charts ?? [],
      images: (s.images ?? []).map(({ fromCell, toCell, alt, widthPx, heightPx }) => ({
        fromCell,
        toCell,
        alt,
        widthPx,
        heightPx,
      })),
    }));
    const reqSheet = options?.sheet?.trim().toLowerCase();
    const targetSheet =
      (reqSheet ? view.sheets.find((s) => s.name.trim().toLowerCase() === reqSheet) : undefined) ??
      view.sheets[view.activeSheetIndex] ??
      view.sheets[0];

    const rangeFilter = options?.range ? parseRangeRef(options.range) : null;
    const rawCells = targetSheet
      ? targetSheet.cells.filter((c) => {
          if (!rangeFilter) return true;
          return (
            c.row >= rangeFilter.startRow &&
            c.row <= rangeFilter.endRow &&
            c.col >= rangeFilter.startCol &&
            c.col <= rangeFilter.endCol
          );
        })
      : [];

    const formulaErrors: Array<{ ref: string; error: string }> = [];
    const clippedColSet = new Set<number>();
    for (const c of rawCells) {
      const displayVal = String(c.evaluatedValue ?? c.formattedValue ?? "");
      if (c.valueType === "error" || EXCEL_ERROR_RE.test(displayVal)) {
        formulaErrors.push({ ref: c.ref, error: displayVal || "#ERROR!" });
      }
      const colPx = targetSheet?.colWidthsPx[c.col];
      if (colPx !== undefined && !c.style?.wrapText && c.formattedValue.length * 7 > colPx) {
        clippedColSet.add(c.col);
      }
    }

    const cappedCells = rawCells.slice(0, XLSX_INSPECT_CELL_CAP).map((c) => {
      const compactStyle: Record<string, unknown> = {};
      if (c.style?.bold) compactStyle.bold = true;
      if (c.style?.italic) compactStyle.italic = true;
      if (c.style?.underline) compactStyle.underline = true;
      if (c.style?.fontFamily) compactStyle.fontFamily = c.style.fontFamily;
      if (c.style?.fontSizePt !== undefined) compactStyle.fontSizePt = c.style.fontSizePt;
      if (c.style?.color) compactStyle.color = c.style.color;
      if (c.style?.fillColor) compactStyle.fillColor = c.style.fillColor;
      if (c.style?.numFmt) compactStyle.numFmt = c.style.numFmt;
      if (c.style?.horizontalAlign) compactStyle.horizontalAlign = c.style.horizontalAlign;
      if (c.style?.verticalAlign) compactStyle.verticalAlign = c.style.verticalAlign;
      if (c.style?.wrapText) compactStyle.wrapText = true;
      if (c.style?.borders) compactStyle.borders = c.style.borders;
      return {
        ref: c.ref,
        row: c.row,
        col: c.col,
        raw: c.raw,
        valueType: c.valueType,
        ...(c.formula !== undefined ? { formula: c.formula } : {}),
        ...(c.evaluatedValue !== undefined ? { evaluatedValue: c.evaluatedValue } : {}),
        formattedValue: c.formattedValue,
        ...(Object.keys(compactStyle).length > 0 ? { style: compactStyle } : {}),
      };
    });

    return {
      kind: "xlsx" as const,
      format: view.format,
      path: relPath,
      title: view.title,
      author: view.author,
      activeSheetIndex: view.activeSheetIndex,
      sheetCount: view.sheets.length,
      truncated: view.truncated,
      sheets: sheetSummaries,
      activeSheet: targetSheet
        ? {
            name: targetSheet.name,
            index: targetSheet.index,
            colWidthsPx: targetSheet.colWidthsPx,
            rowHeightsPx: targetSheet.rowHeightsPx,
            merges: targetSheet.merges,
            charts: targetSheet.charts ?? [],
            images: (targetSheet.images ?? []).map(({ fromCell, toCell, alt, widthPx, heightPx }) => ({
              fromCell,
              toCell,
              alt,
              widthPx,
              heightPx,
            })),
            totalMatchingCells: rawCells.length,
            cellsTruncated: rawCells.length > XLSX_INSPECT_CELL_CAP,
            cells: cappedCells,
          }
        : undefined,
      diagnostics: {
        formulaErrors,
        narrowColumns: Array.from(clippedColSet).sort((a, b) => a - b),
      },
    };
  }

  const pageFilter = parsePageRangeFilter(options?.pageRange);
  const pages = view.pages
    ? pageFilter
      ? view.pages.filter((p) => p.pageNumber >= pageFilter.start && p.pageNumber <= pageFilter.end)
      : view.pages
    : undefined;
  return {
    kind: "pdf" as const,
    path: relPath,
    title: view.title,
    author: view.author,
    pageCountHint: view.pageCountHint,
    sizeBytes: view.sizeBytes,
    ...(pages ? { pages } : {}),
    extractedText: (view.extractedText ?? "").slice(0, 50_000),
  };
}

// ---------------------------------------------------------------------------
// Live Surgical OOXML Editing (.docx)
// ---------------------------------------------------------------------------

export interface DocxRunInput {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string;
  highlight?: string;
  fontSizePt?: number;
  fontFamily?: string;
  href?: string;
}

export interface DocxParagraphStyleOptions {
  headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  fontSizePt?: number;
  fontFamily?: string;
  color?: string;
  highlight?: string;
  align?: "left" | "center" | "right" | "justify";
  spaceBeforePt?: number;
  spaceAfterPt?: number;
  lineHeight?: number;
  listType?: "bullet" | "number";
  listLevel?: number;
  backgroundColor?: string;
  borderLeft?: string;
  runs?: DocxRunInput[];
}

export interface DocxAnchor {
  position?: "before" | "after";
  paragraphIndex?: number;
  tableIndex?: number;
  bodyIndex?: number;
  matchText?: string;
}

export interface DocxTableCellBordersInput {
  top?: string | boolean;
  right?: string | boolean;
  bottom?: string | boolean;
  left?: string | boolean;
  all?: string | boolean;
  color?: string;
  sz?: number;
}

export interface DocxTableCellStyleInput {
  row: number;
  col: number;
  text?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  fontFamily?: string;
  fontSizePt?: number;
  color?: string;
  fill?: string;
  backgroundColor?: string;
  align?: "left" | "center" | "right" | "justify";
  vAlign?: "top" | "middle" | "bottom";
  borders?: DocxTableCellBordersInput;
}

export interface DocxClonedRowCellInput {
  text?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  fontFamily?: string;
  fontSizePt?: number;
  color?: string;
  fill?: string;
  backgroundColor?: string;
  align?: "left" | "center" | "right" | "justify";
  vAlign?: "top" | "middle" | "bottom";
  borders?: DocxTableCellBordersInput;
}

export type DocxEditOperation =
  | ({ type: "append_paragraph"; text: string } & DocxParagraphStyleOptions)
  | ({ type: "insert_paragraph"; index?: number; anchor?: DocxAnchor; text: string } & DocxParagraphStyleOptions)
  | ({ type: "replace_paragraph"; index: number; text: string } & DocxParagraphStyleOptions)
  | { type: "delete_paragraph"; index: number }
  | {
      type: "update_paragraph_style";
      index: number;
      align?: "left" | "center" | "right" | "justify";
      spaceBeforePt?: number;
      spaceAfterPt?: number;
      lineHeight?: number;
      backgroundColor?: string;
      borderLeft?: string;
      bold?: boolean;
      italic?: boolean;
      underline?: boolean;
      strike?: boolean;
      fontSizePt?: number;
      fontFamily?: string;
      color?: string;
      highlight?: string;
    }
  | {
      type: "replace_text";
      search: string;
      replace: string;
      all?: boolean;
      scope?: "all" | "body" | "headers_footers";
    }
  | {
      type: "append_table";
      headers: string[];
      rows: string[][];
      headerFill?: string;
      zebraFill?: string;
      borderColor?: string;
      colWidthsPct?: number[];
    }
  | {
      type: "insert_table";
      index?: number;
      anchor?: DocxAnchor;
      headers: string[];
      rows: string[][];
      headerFill?: string;
      zebraFill?: string;
      borderColor?: string;
      colWidthsPct?: number[];
    }
  | {
      type: "update_table";
      tableIndex: number;
      setCells?: DocxTableCellStyleInput[];
      appendRows?: string[][];
      deleteRowIndex?: number;
      headerFill?: string;
      zebraFill?: string;
      borderColor?: string;
    }
  | {
      type: "clone_table_row";
      tableIndex: number;
      sourceRowIndex: number;
      insertAtRowIndex?: number;
      count?: number;
      cells?: Array<string | DocxClonedRowCellInput>;
      rows?: Array<Array<string | DocxClonedRowCellInput>>;
    }
  | {
      type: "merge_table_cells";
      tableIndex: number;
      startRow: number;
      startCol: number;
      endRow: number;
      endCol: number;
    }
  | {
      type: "copy_block";
      source: DocxAnchor;
      target?: DocxAnchor;
      stripNumPr?: boolean;
      stripAutoSpacing?: boolean;
    }
  | {
      type: "insert_image";
      resolvedImageAbsPath: string;
      widthPt?: number;
      heightPt?: number;
      alt?: string;
      index?: number;
      anchor?: DocxAnchor;
      tableIndex?: number;
      rowIndex?: number;
      colIndex?: number;
      replaceCellContent?: boolean;
      align?: "left" | "center" | "right";
    }
  | {
      type: "set_header_footer";
      headerText?: string;
      footerText?: string;
      align?: "left" | "center" | "right";
    }
  | {
      type: "set_page_setup";
      orientation?: "portrait" | "landscape";
      preset?: "letter" | "a4";
      widthPt?: number;
      heightPt?: number;
      marginTopPt?: number;
      marginRightPt?: number;
      marginBottomPt?: number;
      marginLeftPt?: number;
    }
  | {
      type: "insert_page_break";
      index?: number;
      anchor?: DocxAnchor;
    };

export interface DocxEditResult {
  ok: true;
  path: string;
  summary: string;
  paragraphCount: number;
  tableCount: number;
}

function ensureDocxNumberingXml(zip: AdmZip): void {
  const existing = readZipEntryText(zip, "word/numbering.xml");
  if (!existing) {
    const numberingXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:abstractNum w:abstractNumId="1">` +
      `<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>` +
      `<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="◦"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl>` +
      `</w:abstractNum>` +
      `<w:abstractNum w:abstractNumId="2">` +
      `<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>` +
      `<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl>` +
      `</w:abstractNum>` +
      `<w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>` +
      `<w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num>` +
      `</w:numbering>`;
    zip.addFile("word/numbering.xml", Buffer.from(numberingXml, "utf8"));
  }
  ensureContentTypesOverride(
    zip,
    "/word/numbering.xml",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml",
  );
  const relsXml =
    readZipEntryText(zip, "word/_rels/document.xml.rels") ??
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
  if (!relsXml.includes("numbering.xml")) {
    const { xml } = upsertRelationship(
      relsXml,
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering",
      "numbering.xml",
    );
    zip.updateFile("word/_rels/document.xml.rels", Buffer.from(xml, "utf8"));
  }
}

function buildDocxRunRPrXml(opts: {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  fontSizePt?: number;
  fontFamily?: string;
  color?: string;
  highlight?: string;
}): string {
  const parts: string[] = [];
  if (opts.fontFamily) {
    const f = escapeXmlText(opts.fontFamily);
    parts.push(`<w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:cs="${f}"/>`);
  }
  if (opts.bold) parts.push("<w:b/>");
  if (opts.italic) parts.push("<w:i/>");
  if (opts.underline) parts.push(`<w:u w:val="single"/>`);
  if (opts.strike) parts.push("<w:strike/>");
  const col = normalizeHex6(opts.color);
  if (col) parts.push(`<w:color w:val="${col.slice(1)}"/>`);
  if (opts.fontSizePt && opts.fontSizePt > 0) {
    parts.push(`<w:sz w:val="${Math.round(opts.fontSizePt * 2)}"/>`);
  }
  if (opts.highlight) {
    const hlLower = opts.highlight.trim().toLowerCase();
    const matchedName = Object.keys(WORD_HIGHLIGHT_MAP).find(
      (k) => k.toLowerCase() === hlLower,
    );
    if (matchedName) {
      parts.push(`<w:highlight w:val="${matchedName}"/>`);
    } else {
      const hex = normalizeHex6(opts.highlight);
      if (hex) parts.push(`<w:shd w:val="clear" w:color="auto" w:fill="${hex.slice(1)}"/>`);
    }
  }
  return parts.length > 0 ? `<w:rPr>${parts.join("")}</w:rPr>` : "";
}

function buildDocxPPrXml(opts: DocxParagraphStyleOptions): string {
  const parts: string[] = [];
  if (opts.headingLevel) {
    parts.push(`<w:pStyle w:val="Heading${opts.headingLevel}"/>`);
  }
  if (opts.listType) {
    const numId = opts.listType === "number" ? 2 : 1;
    const lvl = Math.max(0, Math.min(6, opts.listLevel ?? 0));
    parts.push(`<w:numPr><w:ilvl w:val="${lvl}"/><w:numId w:val="${numId}"/></w:numPr>`);
  }
  if (opts.borderLeft) {
    const colMatch = /#([0-9a-fA-F]{6})/.exec(opts.borderLeft);
    const colHex = colMatch ? colMatch[1].toUpperCase() : "94A3B8";
    parts.push(
      `<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="${colHex}"/></w:pBdr>`,
    );
  }
  const bg = normalizeHex6(opts.backgroundColor);
  if (bg) {
    parts.push(`<w:shd w:val="clear" w:color="auto" w:fill="${bg.slice(1)}"/>`);
  }
  if (
    opts.spaceBeforePt !== undefined ||
    opts.spaceAfterPt !== undefined ||
    opts.lineHeight !== undefined
  ) {
    const attrs: string[] = [];
    if (opts.spaceBeforePt !== undefined) {
      attrs.push(`w:before="${Math.max(0, Math.round(opts.spaceBeforePt * 20))}"`);
    }
    if (opts.spaceAfterPt !== undefined) {
      attrs.push(`w:after="${Math.max(0, Math.round(opts.spaceAfterPt * 20))}"`);
    }
    if (opts.lineHeight !== undefined && opts.lineHeight > 0) {
      attrs.push(`w:line="${Math.round(opts.lineHeight * 240)}" w:lineRule="auto"`);
    }
    parts.push(`<w:spacing ${attrs.join(" ")}/>`);
  }
  if (opts.align) {
    const jcVal = opts.align === "justify" ? "both" : opts.align;
    parts.push(`<w:jc w:val="${jcVal}"/>`);
  }
  return parts.length > 0 ? `<w:pPr>${parts.join("")}</w:pPr>` : "";
}

function buildDocxParagraphXml(
  opts: { text: string } & DocxParagraphStyleOptions,
  zip?: AdmZip,
): string {
  if (opts.listType && zip) {
    ensureDocxNumberingXml(zip);
  }
  const pPrXml = buildDocxPPrXml(opts);
  const headingDefaultPt: Record<number, number> = {
    1: 18,
    2: 14,
    3: 12,
    4: 11,
    5: 10,
    6: 9,
  };
  const baseFontSizePt =
    opts.fontSizePt ?? (opts.headingLevel ? headingDefaultPt[opts.headingLevel] : undefined);
  const baseBold = opts.bold ?? (opts.headingLevel ? true : undefined);

  if (Array.isArray(opts.runs) && opts.runs.length > 0) {
    const segsXml = opts.runs
      .map((run) => {
        const rPr = buildDocxRunRPrXml({
          bold: run.bold ?? baseBold,
          italic: run.italic ?? opts.italic,
          underline: run.underline ?? opts.underline,
          strike: run.strike ?? opts.strike,
          fontSizePt: run.fontSizePt ?? baseFontSizePt,
          fontFamily: run.fontFamily ?? opts.fontFamily,
          color: run.color ?? opts.color,
          highlight: run.highlight ?? opts.highlight,
        });
        const runInner = String(run.text ?? "")
          .split(/\r?\n/)
          .map((line, idx) =>
            `<w:r>${rPr}${idx > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${escapeXmlText(line)}</w:t></w:r>`,
          )
          .join("");

        const safeHref = run.href ? sanitizeExternalHref(run.href) : undefined;
        if (safeHref && zip) {
          const relsPath = "word/_rels/document.xml.rels";
          const curRels =
            readZipEntryText(zip, relsPath) ??
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
          const { xml: nextRels, rId } = upsertRelationship(
            curRels,
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
            safeHref,
            "External",
          );
          zip.updateFile(relsPath, Buffer.from(nextRels, "utf8"));
          return `<w:hyperlink r:id="${rId}">${runInner}</w:hyperlink>`;
        }
        return runInner;
      })
      .join("");
    return `<w:p>${pPrXml}${segsXml}</w:p>`;
  }

  const rPrXml = buildDocxRunRPrXml({
    bold: baseBold,
    italic: opts.italic,
    underline: opts.underline,
    strike: opts.strike,
    fontSizePt: baseFontSizePt,
    fontFamily: opts.fontFamily,
    color: opts.color,
    highlight: opts.highlight,
  });

  const lines = String(opts.text ?? "").split(/\r?\n/);
  const runs = lines
    .map((line, i) => {
      const br = i > 0 ? "<w:br/>" : "";
      return `<w:r>${rPrXml}${br}<w:t xml:space="preserve">${escapeXmlText(line)}</w:t></w:r>`;
    })
    .join("");

  return `<w:p>${pPrXml}${runs}</w:p>`;
}

function buildDocxTableXml(
  headers: string[],
  rows: string[][],
  opts: {
    headerFill?: string;
    zebraFill?: string;
    borderColor?: string;
    colWidthsPct?: number[];
  } = {},
): string {
  const colCount = Math.max(headers.length, ...rows.map((r) => r.length), 1);
  const totalWidthDxa = 9000;
  const colWidthsDxa =
    opts.colWidthsPct && opts.colWidthsPct.length === colCount
      ? opts.colWidthsPct.map((pct) => Math.max(600, Math.round((pct / 100) * totalWidthDxa)))
      : Array.from({ length: colCount }, () => Math.max(1000, Math.floor(totalWidthDxa / colCount)));

  const gridCols = colWidthsDxa.map((w) => `<w:gridCol w:w="${w}"/>`).join("");
  const headerHex = normalizeHex6(opts.headerFill)?.slice(1) ?? "F1F5F9";
  const zebraHex = normalizeHex6(opts.zebraFill)?.slice(1);
  const borderHex = normalizeHex6(opts.borderColor)?.slice(1) ?? "CBD5E1";

  const makeRow = (cells: string[], isHeader: boolean, bodyRowIdx: number): string => {
    const tcXml = Array.from({ length: colCount }, (_, idx) => {
      const cellText = cells[idx] ?? "";
      const fillHex = isHeader
        ? headerHex
        : zebraHex && bodyRowIdx % 2 === 1
        ? zebraHex
        : undefined;
      const shdXml = fillHex
        ? `<w:shd w:val="clear" w:color="auto" w:fill="${fillHex}"/>`
        : "";
      const tcPr = `<w:tcPr><w:tcW w:w="${colWidthsDxa[idx]}" w:type="dxa"/>${shdXml}</w:tcPr>`;
      return `<w:tc>${tcPr}${buildDocxParagraphXml({ text: cellText, bold: isHeader })}</w:tc>`;
    }).join("");
    return `<w:tr>${isHeader ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${tcXml}</w:tr>`;
  };

  const borderXml =
    `<w:tblBorders>` +
    `<w:top w:val="single" w:sz="4" w:space="0" w:color="${borderHex}"/>` +
    `<w:left w:val="single" w:sz="4" w:space="0" w:color="${borderHex}"/>` +
    `<w:bottom w:val="single" w:sz="4" w:space="0" w:color="${borderHex}"/>` +
    `<w:right w:val="single" w:sz="4" w:space="0" w:color="${borderHex}"/>` +
    `<w:insideH w:val="single" w:sz="4" w:space="0" w:color="${borderHex}"/>` +
    `<w:insideV w:val="single" w:sz="4" w:space="0" w:color="${borderHex}"/>` +
    `</w:tblBorders>`;

  const tblPr = `<w:tblPr><w:tblW w:w="${totalWidthDxa}" w:type="dxa"/>${borderXml}</w:tblPr>`;
  const headerXml = headers.length > 0 ? makeRow(headers, true, 0) : "";
  const bodyRowsXml = rows.map((r, rIdx) => makeRow(r, false, rIdx)).join("");

  return `<w:tbl>${tblPr}<w:tblGrid>${gridCols}</w:tblGrid>${headerXml}${bodyRowsXml}</w:tbl>`;
}

function getDocxBodyRange(xml: string): { contentStart: number; contentEnd: number; insertPos: number } {
  const bodyOpenIdx = xml.indexOf("<w:body");
  if (bodyOpenIdx < 0) {
    throw new Error("Invalid .docx archive: missing <w:body>.");
  }
  const bodyOpenGt = xml.indexOf(">", bodyOpenIdx);
  const bodyCloseIdx = xml.lastIndexOf("</w:body>");
  if (bodyOpenGt < 0 || bodyCloseIdx < 0 || bodyCloseIdx <= bodyOpenGt) {
    throw new Error("Invalid .docx archive: malformed <w:body>.");
  }
  const contentStart = bodyOpenGt + 1;
  const contentEnd = bodyCloseIdx;
  const sectPrSpans = findBalancedElementSpans(xml, "w:sectPr", contentStart, contentEnd);
  const insertPos = sectPrSpans.length > 0 ? sectPrSpans[sectPrSpans.length - 1].start : contentEnd;
  return { contentStart, contentEnd, insertPos };
}

function replaceTextAcrossRuns(
  containerXml: string,
  textTag: "w:t" | "a:t",
  search: string,
  replace: string,
  all: boolean,
): { xml: string; replacements: number } {
  if (!search) return { xml: containerXml, replacements: 0 };

  const re = new RegExp(`<${textTag}([^>]*)>([\\s\\S]*?)<\\/${textTag}>`, "g");
  const matches: Array<{
    start: number;
    end: number;
    attrs: string;
    decoded: string;
    cStart: number;
    cEnd: number;
  }> = [];
  let m: RegExpExecArray | null;
  let cursor = 0;
  while ((m = re.exec(containerXml)) !== null) {
    const decoded = decodeXmlEntities(m[2] || "");
    matches.push({
      start: m.index,
      end: m.index + m[0].length,
      attrs: m[1] || "",
      decoded,
      cStart: cursor,
      cEnd: cursor + decoded.length,
    });
    cursor += decoded.length;
  }
  if (matches.length === 0) return { xml: containerXml, replacements: 0 };

  const combined = matches.map((x) => x.decoded).join("");
  const occurrences: Array<{ start: number; end: number }> = [];
  let searchFrom = 0;
  while (searchFrom <= combined.length) {
    const idx = combined.indexOf(search, searchFrom);
    if (idx < 0) break;
    occurrences.push({ start: idx, end: idx + search.length });
    if (!all) break;
    searchFrom = idx + Math.max(1, search.length);
  }
  if (occurrences.length === 0) return { xml: containerXml, replacements: 0 };

  let out = containerXml;
  for (let i = matches.length - 1; i >= 0; i--) {
    const item = matches[i];
    const parts: string[] = [];
    let c = item.cStart;
    let touched = false;
    for (const occ of occurrences) {
      if (occ.end <= item.cStart) continue;
      if (occ.start >= item.cEnd) break;
      touched = true;
      if (occ.start >= item.cStart && occ.start < item.cEnd) {
        parts.push(combined.slice(c, occ.start), replace);
        c = Math.min(item.cEnd, occ.end);
      } else {
        c = Math.min(item.cEnd, occ.end);
      }
    }
    if (!touched) continue;
    parts.push(combined.slice(c, item.cEnd));
    const nextText = parts.join("");
    const attrs = item.attrs.includes("xml:space") ? item.attrs : `${item.attrs} xml:space="preserve"`;
    const tag = `<${textTag}${attrs}>${escapeXmlText(nextText)}</${textTag}>`;
    out = out.slice(0, item.start) + tag + out.slice(item.end);
  }
  return { xml: out, replacements: occurrences.length };
}

function findTopLevelDocxParagraphSpans(
  xml: string,
  contentStart: number,
  insertPos: number,
): XmlElementSpan[] {
  const allP = findBalancedElementSpans(xml, "w:p", contentStart, insertPos);
  const allTbl = findBalancedElementSpans(xml, "w:tbl", contentStart, insertPos);
  if (allTbl.length === 0) return allP;
  return allP.filter((p) => !allTbl.some((t) => p.start >= t.start && p.end <= t.end));
}

function findTopLevelDocxBodyBlockSpans(
  xml: string,
  contentStart: number,
  insertPos: number,
): Array<XmlElementSpan & { tag: "w:p" | "w:tbl" }> {
  const pSpans = findTopLevelDocxParagraphSpans(xml, contentStart, insertPos).map((s) => ({
    ...s,
    tag: "w:p" as const,
  }));
  const tSpans = findBalancedElementSpans(xml, "w:tbl", contentStart, insertPos).map((s) => ({
    ...s,
    tag: "w:tbl" as const,
  }));
  return [...pSpans, ...tSpans].sort((a, b) => a.start - b.start);
}

function resolveDocxAnchorSpan(xml: string, anchor: DocxAnchor): XmlElementSpan {
  const { contentStart, insertPos } = getDocxBodyRange(xml);
  if (anchor.paragraphIndex !== undefined) {
    const pSpans = findTopLevelDocxParagraphSpans(xml, contentStart, insertPos);
    if (anchor.paragraphIndex < 0 || anchor.paragraphIndex >= pSpans.length) {
      throw new Error(`Anchor paragraphIndex ${anchor.paragraphIndex} out of range.`);
    }
    return pSpans[anchor.paragraphIndex];
  }
  if (anchor.tableIndex !== undefined) {
    const tblSpans = findBalancedElementSpans(xml, "w:tbl", contentStart, insertPos);
    if (anchor.tableIndex < 0 || anchor.tableIndex >= tblSpans.length) {
      throw new Error(`Anchor tableIndex ${anchor.tableIndex} out of range.`);
    }
    return tblSpans[anchor.tableIndex];
  }
  if (anchor.bodyIndex !== undefined) {
    const blocks = findTopLevelDocxBodyBlockSpans(xml, contentStart, insertPos);
    if (anchor.bodyIndex < 0 || anchor.bodyIndex >= blocks.length) {
      throw new Error(`Anchor bodyIndex ${anchor.bodyIndex} out of range.`);
    }
    return blocks[anchor.bodyIndex];
  }
  if (anchor.matchText) {
    const blocks = findTopLevelDocxBodyBlockSpans(xml, contentStart, insertPos);
    for (const blk of blocks) {
      const slice = xml.slice(blk.start, blk.end);
      const plain = Array.from(slice.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g))
        .map((m) => decodeXmlEntities(m[1] || ""))
        .join("");
      if (plain.includes(anchor.matchText)) {
        return blk;
      }
    }
    throw new Error(`Anchor matchText "${anchor.matchText}" not found in document body.`);
  }
  throw new Error("DocxAnchor must specify paragraphIndex, tableIndex, bodyIndex, or matchText.");
}

function resolveDocxInsertPosition(xml: string, index?: number, anchor?: DocxAnchor): number {
  const { contentStart, insertPos } = getDocxBodyRange(xml);
  if (anchor) {
    const span = resolveDocxAnchorSpan(xml, anchor);
    return anchor.position === "after" ? span.end : span.start;
  }
  if (index !== undefined) {
    const pSpans = findTopLevelDocxParagraphSpans(xml, contentStart, insertPos);
    return index <= 0
      ? pSpans[0]?.start ?? insertPos
      : index >= pSpans.length
      ? insertPos
      : pSpans[index].start;
  }
  return insertPos;
}

function patchDocxRunStyle(
  rXml: string,
  opts: {
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    strike?: boolean;
    fontSizePt?: number;
    fontFamily?: string;
    color?: string;
  },
): string {
  const rPrPatch = buildDocxRunRPrXml(opts);
  const hasExplicitBool =
    opts.bold !== undefined ||
    opts.italic !== undefined ||
    opts.underline !== undefined ||
    opts.strike !== undefined;
  if (!rPrPatch && !hasExplicitBool) return rXml;
  const rPrSpans = findBalancedElementSpans(rXml, "w:rPr");
  if (rPrSpans.length > 0) {
    let curRPr = rXml.slice(rPrSpans[0].start, rPrSpans[0].end);
    if (opts.bold !== undefined) curRPr = upsertXmlChild(curRPr, "w:rPr", "w:b", opts.bold ? "<w:b/>" : '<w:b w:val="0"/>');
    if (opts.italic !== undefined) curRPr = upsertXmlChild(curRPr, "w:rPr", "w:i", opts.italic ? "<w:i/>" : '<w:i w:val="0"/>');
    if (opts.underline !== undefined) curRPr = upsertXmlChild(curRPr, "w:rPr", "w:u", opts.underline ? '<w:u w:val="single"/>' : '<w:u w:val="none"/>');
    if (opts.strike !== undefined) curRPr = upsertXmlChild(curRPr, "w:rPr", "w:strike", opts.strike ? "<w:strike/>" : '<w:strike w:val="0"/>');
    if (opts.color) {
      const hex = normalizeHex6(opts.color);
      if (hex) curRPr = upsertXmlChild(curRPr, "w:rPr", "w:color", `<w:color w:val="${hex.slice(1)}"/>`);
    }
    if (opts.fontSizePt) {
      const szTag = `<w:sz w:val="${Math.round(opts.fontSizePt * 2)}"/>`;
      curRPr = upsertXmlChild(curRPr, "w:rPr", "w:sz", szTag);
      curRPr = upsertXmlChild(curRPr, "w:rPr", "w:szCs", `<w:szCs w:val="${Math.round(opts.fontSizePt * 2)}"/>`);
    }
    if (opts.fontFamily) {
      const f = escapeXmlText(opts.fontFamily);
      curRPr = upsertXmlChild(curRPr, "w:rPr", "w:rFonts", `<w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:cs="${f}"/>`);
    }
    return rXml.slice(0, rPrSpans[0].start) + curRPr + rXml.slice(rPrSpans[0].end);
  }
  const inner = buildDocxRunRPrXml(opts);
  if (!inner) return rXml;
  const gt = rXml.indexOf(">");
  return rXml.slice(0, gt + 1) + inner + rXml.slice(gt + 1);
}

function buildDocxTcBorderSideXml(
  side: "top" | "left" | "bottom" | "right",
  val: string | boolean | undefined,
  defaultColor?: string,
  defaultSz?: number,
): string | null {
  if (val === undefined) return null;
  if (val === false || val === "none" || val === "nil") {
    return `<w:${side} w:val="none"/>`;
  }
  const fbColor = normalizeHex6(defaultColor)?.slice(1) ?? "CBD5E1";
  const fbSz = defaultSz ?? 4;
  if (val === true) {
    return `<w:${side} w:val="single" w:sz="${fbSz}" w:space="0" w:color="${fbColor}"/>`;
  }
  const trimmed = val.trim();
  const hexOnly = normalizeHex6(trimmed);
  if (hexOnly) {
    return `<w:${side} w:val="single" w:sz="${fbSz}" w:space="0" w:color="${hexOnly.slice(1)}"/>`;
  }
  const colMatch = /#?[0-9a-fA-F]{6}/.exec(trimmed);
  const colHex = colMatch ? normalizeHex6(colMatch[0])?.slice(1) ?? fbColor : fbColor;
  const lineStyle = /\bdashed\b/i.test(trimmed)
    ? "dashed"
    : /\bdotted\b/i.test(trimmed)
    ? "dotted"
    : /\bdouble\b/i.test(trimmed)
    ? "double"
    : "single";
  const ptMatch = /(\d+(?:\.\d+)?)\s*pt/i.exec(trimmed);
  const pxMatch = /(\d+(?:\.\d+)?)\s*px/i.exec(trimmed);
  const sz = ptMatch
    ? Math.max(2, Math.round(Number(ptMatch[1]) * 8))
    : pxMatch
    ? Math.max(2, Math.round(Number(pxMatch[1]) * 6))
    : fbSz;
  return `<w:${side} w:val="${lineStyle}" w:sz="${sz}" w:space="0" w:color="${colHex}"/>`;
}

function findDocxTableCellByGridOrRawIndex(
  trXml: string,
  colIndex: number,
): { span: XmlElementSpan; rawIndex: number } {
  const tcSpans = findBalancedElementSpans(trXml, "w:tc");
  let gridCursor = 0;
  for (let i = 0; i < tcSpans.length; i++) {
    const tcSlice = trXml.slice(tcSpans[i].start, tcSpans[i].end);
    const gsMatch = /<w:gridSpan\b[^>]*\bw:val="(\d+)"/.exec(tcSlice);
    const span = gsMatch ? Math.max(1, Number(gsMatch[1])) : 1;
    if (colIndex >= gridCursor && colIndex < gridCursor + span) {
      return { span: tcSpans[i], rawIndex: i };
    }
    gridCursor += span;
  }
  if (colIndex >= 0 && colIndex < tcSpans.length) {
    return { span: tcSpans[colIndex], rawIndex: colIndex };
  }
  throw new Error(`Table column ${colIndex} out of range.`);
}

function applyDocxCellUpdate(tcXml: string, editCell: DocxClonedRowCellInput): string {
  let nextTc = tcXml;

  if (editCell.text !== undefined) {
    const pSpans = findBalancedElementSpans(nextTc, "w:p");
    const firstPSlice = pSpans.length > 0 ? nextTc.slice(pSpans[0].start, pSpans[0].end) : "";
    const firstPPr = firstPSlice ? findBalancedElementSpans(firstPSlice, "w:pPr")[0] : undefined;
    const firstR = firstPSlice ? findBalancedElementSpans(firstPSlice, "w:r")[0] : undefined;
    const firstRPr = firstR
      ? findBalancedElementSpans(firstPSlice.slice(firstR.start, firstR.end), "w:rPr")[0]
      : undefined;

    if (pSpans.length > 0 && (firstPPr || firstRPr)) {
      let pPrXml = firstPPr ? firstPSlice.slice(firstPPr.start, firstPPr.end) : "";
      if (editCell.align) {
        const jcVal = editCell.align === "justify" ? "both" : editCell.align;
        pPrXml = pPrXml
          ? upsertXmlChild(pPrXml, "w:pPr", "w:jc", `<w:jc w:val="${jcVal}"/>`)
          : `<w:pPr><w:jc w:val="${jcVal}"/></w:pPr>`;
      }
      const baseRPrXml = firstRPr
        ? firstPSlice.slice(firstR!.start + firstRPr.start, firstR!.start + firstRPr.end)
        : "";
      const patchedRun = patchDocxRunStyle(
        `<w:r>${baseRPrXml}<w:t xml:space="preserve">__T__</w:t></w:r>`,
        editCell,
      );
      const patchedRPrSpan = findBalancedElementSpans(patchedRun, "w:rPr")[0];
      const finalRPr = patchedRPrSpan
        ? patchedRun.slice(patchedRPrSpan.start, patchedRPrSpan.end)
        : "";
      const runs = String(editCell.text)
        .split(/\r?\n/)
        .map((line, i) => `<w:r>${finalRPr}${i > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${escapeXmlText(line)}</w:t></w:r>`)
        .join("");
      const newP = `<w:p>${pPrXml}${runs}</w:p>`;
      nextTc = nextTc.slice(0, pSpans[0].start) + newP + nextTc.slice(pSpans[pSpans.length - 1].end);
    } else {
      const newP = buildDocxParagraphXml({
        text: editCell.text,
        bold: editCell.bold,
        italic: editCell.italic,
        underline: editCell.underline,
        fontFamily: editCell.fontFamily,
        fontSizePt: editCell.fontSizePt,
        color: editCell.color,
        align: editCell.align,
      });
      if (pSpans.length > 0) {
        nextTc = nextTc.slice(0, pSpans[0].start) + newP + nextTc.slice(pSpans[pSpans.length - 1].end);
      } else {
        const closeIdx = nextTc.lastIndexOf("</w:tc>");
        nextTc = nextTc.slice(0, closeIdx) + newP + nextTc.slice(closeIdx);
      }
    }
  } else {
    // Style-only update preserving existing text
    if (editCell.align) {
      const jcVal = editCell.align === "justify" ? "both" : editCell.align;
      const pSpans = findBalancedElementSpans(nextTc, "w:p");
      for (let i = pSpans.length - 1; i >= 0; i--) {
        const pSlice = nextTc.slice(pSpans[i].start, pSpans[i].end);
        const pPrSpans = findBalancedElementSpans(pSlice, "w:pPr");
        const finalP =
          pPrSpans.length > 0
            ? upsertXmlChild(pSlice, "w:pPr", "w:jc", `<w:jc w:val="${jcVal}"/>`)
            : upsertXmlChild(pSlice, "w:p", "w:pPr", `<w:jc w:val="${jcVal}"/>`);
        nextTc = nextTc.slice(0, pSpans[i].start) + finalP + nextTc.slice(pSpans[i].end);
      }
    }
    const rSpans = findBalancedElementSpans(nextTc, "w:r");
    for (let i = rSpans.length - 1; i >= 0; i--) {
      const rSlice = nextTc.slice(rSpans[i].start, rSpans[i].end);
      const patched = patchDocxRunStyle(rSlice, editCell);
      nextTc = nextTc.slice(0, rSpans[i].start) + patched + nextTc.slice(rSpans[i].end);
    }
  }

  const fillHex = normalizeHex6(editCell.fill ?? editCell.backgroundColor)?.slice(1);
  if (fillHex) {
    nextTc = upsertXmlChild(
      nextTc,
      "w:tcPr",
      "w:shd",
      `<w:shd w:val="clear" w:color="auto" w:fill="${fillHex}"/>`,
    );
  }
  if (editCell.vAlign) {
    const vVal = editCell.vAlign === "middle" ? "center" : editCell.vAlign;
    nextTc = upsertXmlChild(nextTc, "w:tcPr", "w:vAlign", `<w:vAlign w:val="${vVal}"/>`);
  }
  if (editCell.borders) {
    const b = editCell.borders;
    const sides = (["top", "left", "bottom", "right"] as const)
      .map((s) => buildDocxTcBorderSideXml(s, b[s] ?? b.all, b.color, b.sz))
      .filter((x): x is string => Boolean(x));
    if (sides.length > 0) {
      const tcPrSpans = findBalancedElementSpans(nextTc, "w:tcPr");
      const existingTcBorders =
        tcPrSpans.length > 0
          ? findBalancedElementSpans(nextTc.slice(tcPrSpans[0].start, tcPrSpans[0].end), "w:tcBorders")[0]
          : undefined;
      if (existingTcBorders) {
        let tcBordersXml = nextTc.slice(
          tcPrSpans[0].start + existingTcBorders.start,
          tcPrSpans[0].start + existingTcBorders.end,
        );
        for (const sideTag of sides) {
          const nameM = /^<w:([a-z]+)/i.exec(sideTag);
          if (nameM) {
            tcBordersXml = upsertXmlChild(tcBordersXml, "w:tcBorders", `w:${nameM[1]}`, sideTag);
          }
        }
        nextTc = upsertXmlChild(nextTc, "w:tcPr", "w:tcBorders", tcBordersXml);
      } else {
        nextTc = upsertXmlChild(nextTc, "w:tcPr", "w:tcBorders", `<w:tcBorders>${sides.join("")}</w:tcBorders>`);
      }
    }
  }

  return nextTc;
}

function ensureDocxSectPr(xml: string): { xml: string; sectSpan: XmlElementSpan } {
  const { contentStart, contentEnd } = getDocxBodyRange(xml);
  const spans = findBalancedElementSpans(xml, "w:sectPr", contentStart, contentEnd);
  if (spans.length > 0) {
    return { xml, sectSpan: spans[spans.length - 1] };
  }
  const inserted = `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>`;
  const nextXml = xml.slice(0, contentEnd) + inserted + xml.slice(contentEnd);
  const nextSpans = findBalancedElementSpans(nextXml, "w:sectPr", contentStart, contentEnd + inserted.length);
  return { xml: nextXml, sectSpan: nextSpans[nextSpans.length - 1] };
}

export async function editDocxDocument(
  absPath: string,
  operations: DocxEditOperation[],
  options: EditOfficeFileOptions = {},
): Promise<DocxEditResult> {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error("At least one .docx edit operation is required.");
  }

  await fs.mkdir(path.dirname(absPath), { recursive: true });
  let zip: AdmZip;
  let createdNew = false;

  if (options.copyFromAbsPath) {
    createdNew = !existsSync(absPath);
    zip = new AdmZip(await fs.readFile(options.copyFromAbsPath));
    stripOrphanedRels(zip);
  } else if (!existsSync(absPath)) {
    createdNew = true;
    const { Document, Packer } = await import("docx");
    const blankDoc = new Document({ sections: [{ children: [] }] });
    const blankBuf = await Packer.toBuffer(blankDoc);
    zip = new AdmZip(blankBuf);
  } else {
    zip = new AdmZip(await fs.readFile(absPath));
  }

  let xml = readZipEntryTextStrict(zip, "word/document.xml");
  if (!xml) {
    throw new Error("Invalid .docx file: missing word/document.xml.");
  }
  const appliedSummaries: string[] = [];

  for (const op of operations) {
    if (op.type === "append_paragraph") {
      const { insertPos } = getDocxBodyRange(xml);
      const pXml = buildDocxParagraphXml(op, zip);
      xml = xml.slice(0, insertPos) + pXml + xml.slice(insertPos);
      appliedSummaries.push("appended paragraph");
      continue;
    }

    if (op.type === "insert_paragraph") {
      const targetPos = resolveDocxInsertPosition(xml, op.index, op.anchor);
      const pXml = buildDocxParagraphXml(op, zip);
      xml = xml.slice(0, targetPos) + pXml + xml.slice(targetPos);
      appliedSummaries.push(op.anchor ? "inserted paragraph at anchor" : `inserted paragraph at ${op.index ?? "end"}`);
      continue;
    }

    if (op.type === "replace_paragraph") {
      const { contentStart, insertPos } = getDocxBodyRange(xml);
      const pSpans = findTopLevelDocxParagraphSpans(xml, contentStart, insertPos);
      if (op.index < 0 || op.index >= pSpans.length) {
        throw new Error(`Paragraph index ${op.index} out of range (0..${Math.max(0, pSpans.length - 1)}).`);
      }
      const target = pSpans[op.index];
      const pXml = buildDocxParagraphXml(op, zip);
      xml = xml.slice(0, target.start) + pXml + xml.slice(target.end);
      appliedSummaries.push(`replaced paragraph ${op.index}`);
      continue;
    }

    if (op.type === "delete_paragraph") {
      const { contentStart, insertPos } = getDocxBodyRange(xml);
      const pSpans = findTopLevelDocxParagraphSpans(xml, contentStart, insertPos);
      if (op.index < 0 || op.index >= pSpans.length) {
        throw new Error(`Paragraph index ${op.index} out of range (0..${Math.max(0, pSpans.length - 1)}).`);
      }
      const target = pSpans[op.index];
      xml = xml.slice(0, target.start) + xml.slice(target.end);
      appliedSummaries.push(`deleted paragraph ${op.index}`);
      continue;
    }

    if (op.type === "update_paragraph_style") {
      const { contentStart, insertPos } = getDocxBodyRange(xml);
      const pSpans = findTopLevelDocxParagraphSpans(xml, contentStart, insertPos);
      if (op.index < 0 || op.index >= pSpans.length) {
        throw new Error(`Paragraph index ${op.index} out of range (0..${Math.max(0, pSpans.length - 1)}).`);
      }
      const span = pSpans[op.index];
      let pXml = xml.slice(span.start, span.end);

      // Update or build <w:pPr>
      const pPrPatch = buildDocxPPrXml(op);
      if (pPrPatch) {
        const pPrSpans = findBalancedElementSpans(pXml, "w:pPr");
        if (pPrSpans.length > 0) {
          let existingPPr = pXml.slice(pPrSpans[0].start, pPrSpans[0].end);
          const innerPatch = pPrPatch.slice("<w:pPr>".length, -"</w:pPr>".length);
          const innerTags = innerPatch.match(/<w:([A-Za-z0-9]+)\b[^>]*?(?:\/>|>[\s\S]*?<\/w:\1>)/g) ?? [];
          for (const tag of innerTags) {
            const nameMatch = /^<w:([A-Za-z0-9]+)/.exec(tag);
            if (!nameMatch) continue;
            const tName = `w:${nameMatch[1]}`;
            const tagRe = new RegExp(`<${tName}\\b[^>]*?(?:\\/>|>[\\s\\S]*?<\\/${tName}>)`);
            if (tagRe.test(existingPPr)) {
              existingPPr = existingPPr.replace(tagRe, tag);
            } else {
              const closeIdx = existingPPr.lastIndexOf("</w:pPr>");
              existingPPr = existingPPr.slice(0, closeIdx) + tag + existingPPr.slice(closeIdx);
            }
          }
          pXml = pXml.slice(0, pPrSpans[0].start) + existingPPr + pXml.slice(pPrSpans[0].end);
        } else {
          const gt = pXml.indexOf(">");
          pXml = pXml.slice(0, gt + 1) + pPrPatch + pXml.slice(gt + 1);
        }
      }

      // Update run styles across all <w:r> elements inside paragraph
      const rSpans = findBalancedElementSpans(pXml, "w:r");
      for (let i = rSpans.length - 1; i >= 0; i--) {
        const rs = rSpans[i];
        const patched = patchDocxRunStyle(pXml.slice(rs.start, rs.end), op);
        pXml = pXml.slice(0, rs.start) + patched + pXml.slice(rs.end);
      }

      xml = xml.slice(0, span.start) + pXml + xml.slice(span.end);
      appliedSummaries.push(`updated paragraph ${op.index} style`);
      continue;
    }

    if (op.type === "replace_text") {
      const replaceAll = op.all ?? true;
      const scope = op.scope ?? "all";
      let totalHits = 0;

      const replaceInPart = (partXml: string, start: number, end: number): { xml: string; hits: number } => {
        const pSpans = findBalancedElementSpans(partXml, "w:p", start, end);
        let next = partXml;
        let hits = 0;
        for (let i = pSpans.length - 1; i >= 0; i--) {
          const span = pSpans[i];
          const res = replaceTextAcrossRuns(next.slice(span.start, span.end), "w:t", op.search, op.replace, replaceAll);
          if (res.replacements > 0) {
            next = next.slice(0, span.start) + res.xml + next.slice(span.end);
            hits += res.replacements;
            if (!replaceAll) break;
          }
        }
        return { xml: next, hits };
      };

      if (scope === "all" || scope === "body") {
        const { contentStart, insertPos } = getDocxBodyRange(xml);
        const bodyRes = replaceInPart(xml, contentStart, insertPos);
        xml = bodyRes.xml;
        totalHits += bodyRes.hits;
      }

      if ((scope === "all" || scope === "headers_footers") && (replaceAll || totalHits === 0)) {
        const hfEntries = zip
          .getEntries()
          .map((e) => e.entryName)
          .filter((name) => /^word\/(?:header|footer)\d*\.xml$/i.test(name))
          .sort();
        for (const hfPath of hfEntries) {
          const hfXml = readZipEntryTextStrict(zip, hfPath);
          if (!hfXml) continue;
          const hfRes = replaceInPart(hfXml, 0, hfXml.length);
          if (hfRes.hits > 0) {
            zip.updateFile(hfPath, Buffer.from(hfRes.xml, "utf8"));
            totalHits += hfRes.hits;
            if (!replaceAll) break;
          }
        }
      }

      appliedSummaries.push(`replaced "${op.search}" (${totalHits} match${totalHits === 1 ? "" : "es"})`);
      continue;
    }

    if (op.type === "append_table" || op.type === "insert_table") {
      const tblXml = buildDocxTableXml(op.headers ?? [], op.rows ?? [], {
        headerFill: op.headerFill,
        zebraFill: op.zebraFill,
        borderColor: op.borderColor,
        colWidthsPct: op.colWidthsPct,
      });
      if (op.type === "insert_table" && (op.index !== undefined || op.anchor !== undefined)) {
        const targetPos = resolveDocxInsertPosition(xml, op.index, op.anchor);
        xml = xml.slice(0, targetPos) + tblXml + xml.slice(targetPos);
        appliedSummaries.push(op.anchor ? "inserted table at anchor" : `inserted table at ${op.index}`);
      } else {
        const { insertPos } = getDocxBodyRange(xml);
        xml = xml.slice(0, insertPos) + tblXml + xml.slice(insertPos);
        appliedSummaries.push(`appended table (${op.rows?.length ?? 0} rows)`);
      }
      continue;
    }

    if (op.type === "update_table") {
      const { contentStart, insertPos } = getDocxBodyRange(xml);
      const tblSpans = findBalancedElementSpans(xml, "w:tbl", contentStart, insertPos);
      if (op.tableIndex < 0 || op.tableIndex >= tblSpans.length) {
        throw new Error(`Table index ${op.tableIndex} out of range (0..${Math.max(0, tblSpans.length - 1)}).`);
      }
      const tblSpan = tblSpans[op.tableIndex];
      let tblXml = xml.slice(tblSpan.start, tblSpan.end);

      if (op.borderColor) {
        const bHex = normalizeHex6(op.borderColor)?.slice(1);
        if (bHex) {
          tblXml = tblXml.replace(
            /(<w:(?:top|left|bottom|right|insideH|insideV)\b[^>]*\bw:color=")[0-9A-Fa-f]{6}(")/g,
            `$1${bHex}$2`,
          );
        }
      }

      if (op.deleteRowIndex !== undefined) {
        const trSpans = findBalancedElementSpans(tblXml, "w:tr");
        if (op.deleteRowIndex < 0 || op.deleteRowIndex >= trSpans.length) {
          throw new Error(`Row index ${op.deleteRowIndex} out of range.`);
        }
        const victim = trSpans[op.deleteRowIndex];
        tblXml = tblXml.slice(0, victim.start) + tblXml.slice(victim.end);
      }

      if (op.setCells && op.setCells.length > 0) {
        for (const editCell of op.setCells) {
          const trSpans = findBalancedElementSpans(tblXml, "w:tr");
          if (editCell.row < 0 || editCell.row >= trSpans.length) {
            throw new Error(`Table row ${editCell.row} out of range.`);
          }
          const trSpan = trSpans[editCell.row];
          const trXml = tblXml.slice(trSpan.start, trSpan.end);
          const { span: tcSpan } = findDocxTableCellByGridOrRawIndex(trXml, editCell.col);
          const nextTc = applyDocxCellUpdate(trXml.slice(tcSpan.start, tcSpan.end), editCell);
          const nextTr = trXml.slice(0, tcSpan.start) + nextTc + trXml.slice(tcSpan.end);
          tblXml = tblXml.slice(0, trSpan.start) + nextTr + tblXml.slice(trSpan.end);
        }
      }

      if (op.appendRows && op.appendRows.length > 0) {
        const trSpans = findBalancedElementSpans(tblXml, "w:tr");
        const firstRowCols = trSpans[0]
          ? findBalancedElementSpans(tblXml.slice(trSpans[0].start, trSpans[0].end), "w:tc").length
          : 1;
        const colW = Math.max(1000, Math.floor(9000 / Math.max(1, firstRowCols)));
        const existingCount = trSpans.length;
        const zebraHex = normalizeHex6(op.zebraFill)?.slice(1);
        const newRowsXml = op.appendRows
          .map((cells, rIdx) => {
            const fillHex = zebraHex && (existingCount + rIdx) % 2 === 0 ? zebraHex : undefined;
            const shd = fillHex ? `<w:shd w:val="clear" w:color="auto" w:fill="${fillHex}"/>` : "";
            const tcs = Array.from({ length: Math.max(firstRowCols, cells.length) }, (_, ci) => {
              return `<w:tc><w:tcPr><w:tcW w:w="${colW}" w:type="dxa"/>${shd}</w:tcPr>${buildDocxParagraphXml({ text: cells[ci] ?? "" })}</w:tc>`;
            }).join("");
            return `<w:tr>${tcs}</w:tr>`;
          })
          .join("");
        const closeTbl = tblXml.lastIndexOf("</w:tbl>");
        tblXml = tblXml.slice(0, closeTbl) + newRowsXml + tblXml.slice(closeTbl);
      }

      if (op.headerFill || op.zebraFill) {
        const headerHex = normalizeHex6(op.headerFill)?.slice(1);
        const zebraHex = normalizeHex6(op.zebraFill)?.slice(1);
        const trSpans = findBalancedElementSpans(tblXml, "w:tr");
        for (let r = trSpans.length - 1; r >= 0; r--) {
          const fillHex = r === 0 ? headerHex : zebraHex && r % 2 === 0 ? zebraHex : undefined;
          if (!fillHex) continue;
          let trXml = tblXml.slice(trSpans[r].start, trSpans[r].end);
          const tcSpans = findBalancedElementSpans(trXml, "w:tc");
          for (let c = tcSpans.length - 1; c >= 0; c--) {
            const nextTc = upsertXmlChild(
              trXml.slice(tcSpans[c].start, tcSpans[c].end),
              "w:tcPr",
              "w:shd",
              `<w:shd w:val="clear" w:color="auto" w:fill="${fillHex}"/>`,
            );
            trXml = trXml.slice(0, tcSpans[c].start) + nextTc + trXml.slice(tcSpans[c].end);
          }
          tblXml = tblXml.slice(0, trSpans[r].start) + trXml + tblXml.slice(trSpans[r].end);
        }
      }

      xml = xml.slice(0, tblSpan.start) + tblXml + xml.slice(tblSpan.end);
      appliedSummaries.push(`updated table ${op.tableIndex}`);
      continue;
    }

    if (op.type === "clone_table_row") {
      const { contentStart, insertPos } = getDocxBodyRange(xml);
      const tblSpans = findBalancedElementSpans(xml, "w:tbl", contentStart, insertPos);
      if (op.tableIndex < 0 || op.tableIndex >= tblSpans.length) {
        throw new Error(`Table index ${op.tableIndex} out of range (0..${Math.max(0, tblSpans.length - 1)}).`);
      }
      const tblSpan = tblSpans[op.tableIndex];
      let tblXml = xml.slice(tblSpan.start, tblSpan.end);
      const trSpans = findBalancedElementSpans(tblXml, "w:tr");
      if (op.sourceRowIndex < 0 || op.sourceRowIndex >= trSpans.length) {
        throw new Error(`Source row index ${op.sourceRowIndex} out of range.`);
      }
      const templateRowXml = tblXml.slice(trSpans[op.sourceRowIndex].start, trSpans[op.sourceRowIndex].end);
      const rowPayloads = op.rows && op.rows.length > 0 ? op.rows : undefined;
      const cloneCount = Math.max(1, Math.min(500, rowPayloads ? rowPayloads.length : op.count ?? 1));

      const builtClones = Array.from({ length: cloneCount }, (_, idx) => {
        let cloned = templateRowXml.replace(/<w:tblHeader\b[^>]*\/>/g, "");
        const cellInputs = rowPayloads ? rowPayloads[idx] : op.cells;
        if (cellInputs && cellInputs.length > 0) {
          for (let c = 0; c < cellInputs.length; c++) {
            const rawVal = cellInputs[c];
            if (rawVal === undefined) continue;
            const input: DocxClonedRowCellInput =
              typeof rawVal === "string" ? { text: rawVal } : rawVal;
            const tcSpans = findBalancedElementSpans(cloned, "w:tc");
            if (c < tcSpans.length) {
              const nextTc = applyDocxCellUpdate(cloned.slice(tcSpans[c].start, tcSpans[c].end), input);
              cloned = cloned.slice(0, tcSpans[c].start) + nextTc + cloned.slice(tcSpans[c].end);
            }
          }
        }
        return cloned;
      }).join("");

      const insertAt = op.insertAtRowIndex ?? op.sourceRowIndex + 1;
      const pos =
        insertAt <= 0
          ? trSpans[0].start
          : insertAt >= trSpans.length
          ? tblXml.lastIndexOf("</w:tbl>")
          : trSpans[insertAt].start;
      tblXml = tblXml.slice(0, pos) + builtClones + tblXml.slice(pos);
      xml = xml.slice(0, tblSpan.start) + tblXml + xml.slice(tblSpan.end);
      appliedSummaries.push(`cloned row ${op.sourceRowIndex} (${cloneCount}x) in table ${op.tableIndex}`);
      continue;
    }

    if (op.type === "merge_table_cells") {
      const { contentStart, insertPos } = getDocxBodyRange(xml);
      const tblSpans = findBalancedElementSpans(xml, "w:tbl", contentStart, insertPos);
      if (op.tableIndex < 0 || op.tableIndex >= tblSpans.length) {
        throw new Error(`Table index ${op.tableIndex} out of range (0..${Math.max(0, tblSpans.length - 1)}).`);
      }
      const tblSpan = tblSpans[op.tableIndex];
      let tblXml = xml.slice(tblSpan.start, tblSpan.end);
      const trSpans = findBalancedElementSpans(tblXml, "w:tr");
      const r1 = Math.min(op.startRow, op.endRow);
      const r2 = Math.max(op.startRow, op.endRow);
      const c1 = Math.min(op.startCol, op.endCol);
      const c2 = Math.max(op.startCol, op.endCol);
      if (r1 < 0 || r2 >= trSpans.length || c1 < 0) {
        throw new Error(`Merge cell range (${r1},${c1})..(${r2},${c2}) out of table bounds.`);
      }

      const hSpan = c2 - c1 + 1;
      const vSpan = r2 - r1 + 1;
      if (hSpan > 1 || vSpan > 1) {
        for (let r = r2; r >= r1; r--) {
          const trSpan = trSpans[r];
          let trXml = tblXml.slice(trSpan.start, trSpan.end);
          const tcSpans = findBalancedElementSpans(trXml, "w:tc");

          // Map each <w:tc> to its logical grid range
          const mapped: Array<{ span: XmlElementSpan; gridStart: number; gridSpan: number }> = [];
          let gc = 0;
          for (const ts of tcSpans) {
            const slice = trXml.slice(ts.start, ts.end);
            const gsM = /<w:gridSpan\b[^>]*\bw:val="(\d+)"/.exec(slice);
            const gs = gsM ? Math.max(1, Number(gsM[1])) : 1;
            mapped.push({ span: ts, gridStart: gc, gridSpan: gs });
            gc += gs;
          }

          const involved = mapped.filter(
            (m) => m.gridStart + m.gridSpan > c1 && m.gridStart <= c2,
          );
          if (involved.length === 0) {
            throw new Error(`Merge columns ${c1}..${c2} out of bounds on row ${r}.`);
          }

          const firstCell = involved[0];
          let anchorTc = trXml.slice(firstCell.span.start, firstCell.span.end);
          const totalGridSpan = involved.reduce((acc, m) => acc + m.gridSpan, 0);

          if (totalGridSpan > 1) {
            let sumW = 0;
            let hasAllW = true;
            for (const m of involved) {
              const wM = /<w:tcW\b[^>]*\bw:w="(\d+)"/.exec(trXml.slice(m.span.start, m.span.end));
              if (wM) sumW += Number(wM[1]);
              else hasAllW = false;
            }
            if (hasAllW && sumW > 0) {
              anchorTc = upsertXmlChild(anchorTc, "w:tcPr", "w:tcW", `<w:tcW w:w="${sumW}" w:type="dxa"/>`);
            }
            anchorTc = upsertXmlChild(anchorTc, "w:tcPr", "w:gridSpan", `<w:gridSpan w:val="${totalGridSpan}"/>`);
          }

          if (vSpan > 1) {
            if (r === r1) {
              anchorTc = upsertXmlChild(anchorTc, "w:tcPr", "w:vMerge", `<w:vMerge w:val="restart"/>`);
            } else {
              anchorTc = upsertXmlChild(anchorTc, "w:tcPr", "w:vMerge", `<w:vMerge/>`);
              const pSpans = findBalancedElementSpans(anchorTc, "w:p");
              if (pSpans.length > 0) {
                anchorTc =
                  anchorTc.slice(0, pSpans[0].start) +
                  `<w:p/>` +
                  anchorTc.slice(pSpans[pSpans.length - 1].end);
              }
            }
          }

          const lastCell = involved[involved.length - 1];
          trXml = trXml.slice(0, firstCell.span.start) + anchorTc + trXml.slice(lastCell.span.end);
          tblXml = tblXml.slice(0, trSpan.start) + trXml + tblXml.slice(trSpan.end);
        }
      }

      xml = xml.slice(0, tblSpan.start) + tblXml + xml.slice(tblSpan.end);
      appliedSummaries.push(`merged cells (${r1},${c1})..(${r2},${c2}) in table ${op.tableIndex}`);
      continue;
    }

    if (op.type === "copy_block") {
      const srcSpan = resolveDocxAnchorSpan(xml, op.source);
      let blockXml = xml.slice(srcSpan.start, srcSpan.end);
      if (op.stripNumPr) {
        blockXml = blockXml.replace(/<w:numPr\b[^>]*>[\s\S]*?<\/w:numPr>/g, "");
      }
      if (op.stripAutoSpacing) {
        blockXml = blockXml.replace(/\bw:(?:beforeAutospacing|afterAutospacing)="[^"]*"/g, "");
      }
      const copyTargetPos: number = op.target
        ? resolveDocxInsertPosition(xml, undefined, op.target)
        : getDocxBodyRange(xml).insertPos;
      xml = xml.slice(0, copyTargetPos) + blockXml + xml.slice(copyTargetPos);
      appliedSummaries.push("copied block");
      continue;
    }

    if (op.type === "insert_image") {
      const { imgExt, mime, imgBytes } = await readBoundedImageFile(op.resolvedImageAbsPath);
      const natural = inferRasterDimensionsPx(imgBytes, imgExt);
      const widthPt = op.widthPt ?? Math.min(440, Math.round(natural.width * 0.75));
      const heightPt =
        op.heightPt ?? Math.max(24, Math.round((widthPt * natural.height) / Math.max(1, natural.width)));
      const cx = Math.round(widthPt * EMU_PER_POINT);
      const cy = Math.round(heightPt * EMU_PER_POINT);

      let mediaNum = 1;
      while (zip.getEntry(`word/media/image${mediaNum}${imgExt}`)) mediaNum++;
      const mediaRelTarget = `media/image${mediaNum}${imgExt}`;
      const mediaFullPath = `word/${mediaRelTarget}`;
      zip.addFile(mediaFullPath, imgBytes);
      ensureContentTypesDefault(zip, imgExt, mime);

      const relsPath = "word/_rels/document.xml.rels";
      const curRels =
        readZipEntryText(zip, relsPath) ??
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
      const { xml: nextRels, rId } = upsertRelationship(
        curRels,
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
        mediaRelTarget,
      );
      zip.updateFile(relsPath, Buffer.from(nextRels, "utf8"));

      const jcXml = op.align ? `<w:pPr><w:jc w:val="${op.align}"/></w:pPr>` : "";
      const altEsc = escapeXmlText(op.alt || path.basename(op.resolvedImageAbsPath));
      const imgParaXml =
        `<w:p>${jcXml}<w:r><w:drawing>` +
        `<wp:inline distT="0" distB="0" distL="0" distR="0">` +
        `<wp:extent cx="${cx}" cy="${cy}"/>` +
        `<wp:docPr id="${mediaNum}" name="${altEsc}" descr="${altEsc}"/>` +
        `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
        `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
        `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
        `<pic:nvPicPr><pic:cNvPr id="${mediaNum}" name="${altEsc}" descr="${altEsc}"/><pic:cNvPicPr/></pic:nvPicPr>` +
        `<pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
        `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
        `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;

      if (!xml.includes("xmlns:wp=")) {
        xml = xml.replace(
          "<w:document ",
          '<w:document xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ',
        );
      }

      if (op.tableIndex !== undefined) {
        const { contentStart, insertPos } = getDocxBodyRange(xml);
        const tblSpans = findBalancedElementSpans(xml, "w:tbl", contentStart, insertPos);
        if (op.tableIndex < 0 || op.tableIndex >= tblSpans.length) {
          throw new Error(`Table index ${op.tableIndex} out of range (0..${Math.max(0, tblSpans.length - 1)}).`);
        }
        const tblSpan = tblSpans[op.tableIndex];
        let tblXml = xml.slice(tblSpan.start, tblSpan.end);
        const trSpans = findBalancedElementSpans(tblXml, "w:tr");
        const rowIdx = op.rowIndex ?? 0;
        if (rowIdx < 0 || rowIdx >= trSpans.length) {
          throw new Error(`Table row ${rowIdx} out of range.`);
        }
        const trSpan = trSpans[rowIdx];
        const trXml = tblXml.slice(trSpan.start, trSpan.end);
        const { span: tcSpan } = findDocxTableCellByGridOrRawIndex(trXml, op.colIndex ?? 0);
        let tcXml = trXml.slice(tcSpan.start, tcSpan.end);
        const pSpans = findBalancedElementSpans(tcXml, "w:p");
        if (op.replaceCellContent !== false && pSpans.length > 0) {
          tcXml = tcXml.slice(0, pSpans[0].start) + imgParaXml + tcXml.slice(pSpans[pSpans.length - 1].end);
        } else {
          const closeTc = tcXml.lastIndexOf("</w:tc>");
          tcXml = tcXml.slice(0, closeTc) + imgParaXml + tcXml.slice(closeTc);
        }
        const nextTr = trXml.slice(0, tcSpan.start) + tcXml + trXml.slice(tcSpan.end);
        tblXml = tblXml.slice(0, trSpan.start) + nextTr + tblXml.slice(trSpan.end);
        xml = xml.slice(0, tblSpan.start) + tblXml + xml.slice(tblSpan.end);
        appliedSummaries.push(
          `inserted image ${path.basename(op.resolvedImageAbsPath)} into table ${op.tableIndex} (${rowIdx},${op.colIndex ?? 0})`,
        );
      } else {
        const pos = resolveDocxInsertPosition(xml, op.index, op.anchor);
        xml = xml.slice(0, pos) + imgParaXml + xml.slice(pos);
        appliedSummaries.push(`inserted image ${path.basename(op.resolvedImageAbsPath)}`);
      }
      continue;
    }

    if (op.type === "set_header_footer") {
      const ensured = ensureDocxSectPr(xml);
      xml = ensured.xml;
      let sectXml = xml.slice(ensured.sectSpan.start, ensured.sectSpan.end);
      const relsPath = "word/_rels/document.xml.rels";
      let curRels =
        readZipEntryText(zip, relsPath) ??
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;

      if (op.headerText !== undefined) {
        const hdrXml =
          `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
          `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
          buildDocxParagraphXml({ text: op.headerText, align: op.align ?? "right", fontSizePt: 9, color: "#64748B" }) +
          `</w:hdr>`;
        zip.addFile("word/header1.xml", Buffer.from(hdrXml, "utf8"));
        ensureContentTypesOverride(
          zip,
          "/word/header1.xml",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml",
        );
        const { xml: nextRels, rId } = upsertRelationship(
          curRels,
          "http://schemas.openxmlformats.org/officeDocument/2006/relationships/header",
          "header1.xml",
        );
        curRels = nextRels;
        const hdrRef = `<w:headerReference w:type="default" r:id="${rId}"/>`;
        sectXml = sectXml.replace(/<w:headerReference\b[^>]*\/>/g, "");
        const gt = sectXml.indexOf(">");
        sectXml = sectXml.slice(0, gt + 1) + hdrRef + sectXml.slice(gt + 1);
      }

      if (op.footerText !== undefined) {
        const ftrXml =
          `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
          `<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
          buildDocxParagraphXml({ text: op.footerText, align: op.align ?? "center", fontSizePt: 9, color: "#64748B" }) +
          `</w:ftr>`;
        zip.addFile("word/footer1.xml", Buffer.from(ftrXml, "utf8"));
        ensureContentTypesOverride(
          zip,
          "/word/footer1.xml",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml",
        );
        const { xml: nextRels, rId } = upsertRelationship(
          curRels,
          "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer",
          "footer1.xml",
        );
        curRels = nextRels;
        const ftrRef = `<w:footerReference w:type="default" r:id="${rId}"/>`;
        sectXml = sectXml.replace(/<w:footerReference\b[^>]*\/>/g, "");
        const gt = sectXml.indexOf(">");
        sectXml = sectXml.slice(0, gt + 1) + ftrRef + sectXml.slice(gt + 1);
      }

      zip.updateFile(relsPath, Buffer.from(curRels, "utf8"));
      xml = xml.slice(0, ensured.sectSpan.start) + sectXml + xml.slice(ensured.sectSpan.end);
      appliedSummaries.push("updated header/footer");
      continue;
    }

    if (op.type === "set_page_setup") {
      const ensured = ensureDocxSectPr(xml);
      xml = ensured.xml;
      let sectXml = xml.slice(ensured.sectSpan.start, ensured.sectSpan.end);

      const presetDims =
        op.preset === "a4"
          ? { wPt: 595.3, hPt: 841.9 }
          : { wPt: 612, hPt: 792 };
      const existingPgSz = sectXml.match(/<w:pgSz\b[^>]*\/>/);
      const curWT = existingPgSz?.[0].match(/w:w="(\d+)"/)?.[1];
      const curHT = existingPgSz?.[0].match(/w:h="(\d+)"/)?.[1];

      let wPt = op.widthPt ?? (op.preset ? presetDims.wPt : curWT ? Number(curWT) / 20 : 612);
      let hPt = op.heightPt ?? (op.preset ? presetDims.hPt : curHT ? Number(curHT) / 20 : 792);
      if (op.orientation === "landscape" && wPt < hPt) [wPt, hPt] = [hPt, wPt];
      if (op.orientation === "portrait" && wPt > hPt) [wPt, hPt] = [hPt, wPt];

      const orientAttr = op.orientation === "landscape" ? ' w:orient="landscape"' : "";
      const pgSzTag = `<w:pgSz w:w="${Math.round(wPt * 20)}" w:h="${Math.round(hPt * 20)}"${orientAttr}/>`;
      if (/<w:pgSz\b[^>]*\/>/.test(sectXml)) {
        sectXml = sectXml.replace(/<w:pgSz\b[^>]*\/>/, pgSzTag);
      } else {
        const gt = sectXml.indexOf(">");
        sectXml = sectXml.slice(0, gt + 1) + pgSzTag + sectXml.slice(gt + 1);
      }

      if (
        op.marginTopPt !== undefined ||
        op.marginRightPt !== undefined ||
        op.marginBottomPt !== undefined ||
        op.marginLeftPt !== undefined
      ) {
        const curMar = sectXml.match(/<w:pgMar\b[^>]*\/>/)?.[0] ?? "";
        const getMar = (side: string, fb: number) => {
          const m = curMar.match(new RegExp(`w:${side}="(\\d+)"`));
          return m ? Number(m[1]) : fb * 20;
        };
        const top = op.marginTopPt !== undefined ? Math.round(op.marginTopPt * 20) : getMar("top", 72);
        const right = op.marginRightPt !== undefined ? Math.round(op.marginRightPt * 20) : getMar("right", 72);
        const bottom = op.marginBottomPt !== undefined ? Math.round(op.marginBottomPt * 20) : getMar("bottom", 72);
        const left = op.marginLeftPt !== undefined ? Math.round(op.marginLeftPt * 20) : getMar("left", 72);
        const pgMarTag = `<w:pgMar w:top="${top}" w:right="${right}" w:bottom="${bottom}" w:left="${left}" w:header="708" w:footer="708" w:gutter="0"/>`;
        if (/<w:pgMar\b[^>]*\/>/.test(sectXml)) {
          sectXml = sectXml.replace(/<w:pgMar\b[^>]*\/>/, pgMarTag);
        } else {
          const closeIdx = sectXml.lastIndexOf("</w:sectPr>");
          sectXml = sectXml.slice(0, closeIdx) + pgMarTag + sectXml.slice(closeIdx);
        }
      }

      xml = xml.slice(0, ensured.sectSpan.start) + sectXml + xml.slice(ensured.sectSpan.end);
      appliedSummaries.push("updated page setup");
      continue;
    }

    if (op.type === "insert_page_break") {
      const breakXml = `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`;
      const pos = resolveDocxInsertPosition(xml, op.index, op.anchor);
      xml = xml.slice(0, pos) + breakXml + xml.slice(pos);
      appliedSummaries.push("inserted page break");
    }
  }

  zip.updateFile("word/document.xml", Buffer.from(xml, "utf8"));
  const outBuf = zip.toBuffer();
  await fs.writeFile(absPath, outBuf);
  notifyOfficeFileMutated(absPath);

  const verified = parseDocxBuffer(outBuf);
  try {
    const st = await fs.stat(absPath);
    realViewCache.set(absPath, st.mtimeMs, st.size, verified, estimateOfficeViewBytes(verified, st.size));
  } catch {
    /* ignore cache priming error */
  }
  const paragraphCount = verified.blocks.filter((b) => b.kind === "paragraph").length;
  const tableCount = verified.blocks.filter((b) => b.kind === "table").length;
  const actionPrefix = createdNew ? "Created .docx" : "Updated .docx";

  return {
    ok: true,
    path: absPath,
    summary: `${actionPrefix}: ${appliedSummaries.join("; ")}`,
    paragraphCount,
    tableCount,
  };
}

// ---------------------------------------------------------------------------
// PPTX Live Surgical Editing
// ---------------------------------------------------------------------------

export type PptxBorderDash = "solid" | "dash" | "dot" | "dashDot" | "lgDash";
export type PptxTextAlign = "left" | "center" | "right" | "justify";
export type PptxVerticalAlign = "top" | "center" | "bottom";

export type PptxEditOperation =
  | {
      type: "append_slide";
      title?: string;
      body?: string[];
      bullets?: string[];
      notes?: string;
      layout?: "title" | "content" | "blank";
      backgroundColor?: string;
      titleColor?: string;
      textColor?: string;
      fontFamily?: string;
      titleFontSizePt?: number;
      bodyFontSizePt?: number;
      italic?: boolean;
      align?: PptxTextAlign;
      lineSpacing?: number;
    }
  | {
      type: "update_slide_text";
      slideIndex: number;
      title?: string;
      body?: string[];
      bullets?: string[];
      titleColor?: string;
      textColor?: string;
      fontFamily?: string;
      italic?: boolean;
      align?: PptxTextAlign;
    }
  | {
      type: "replace_text";
      search: string;
      replace: string;
      slideIndex?: number;
      all?: boolean;
    }
  | {
      type: "set_notes";
      slideIndex: number;
      notes: string;
    }
  | {
      type: "delete_slide";
      slideIndex: number;
    }
  | {
      type: "reorder_slide";
      fromIndex: number;
      toIndex: number;
    }
  | {
      type: "duplicate_slide";
      slideIndex: number;
      insertAt?: number;
    }
  | {
      type: "add_shape";
      slideIndex: number;
      geometry?: Exclude<PptxShapeGeometry, "other">;
      leftPct: number;
      topPct: number;
      widthPct: number;
      heightPct: number;
      text?: string;
      paragraphs?: string[];
      bullet?: boolean;
      bulletChar?: string;
      fillColor?: string;
      noFill?: boolean;
      borderColor?: string;
      noBorder?: boolean;
      borderWidthPt?: number;
      borderDash?: PptxBorderDash;
      opacity?: number;
      rotationDeg?: number;
      cornerRadius?: number;
      shadow?: boolean;
      textColor?: string;
      fontSizePt?: number;
      bold?: boolean;
      italic?: boolean;
      underline?: boolean;
      strike?: boolean;
      letterSpacingPt?: number;
      lineSpacing?: number;
      spaceBeforePt?: number;
      spaceAfterPt?: number;
      fontFamily?: string;
      align?: PptxTextAlign;
      verticalAlign?: PptxVerticalAlign;
    }
  | {
      type: "update_element";
      slideIndex: number;
      elementIndex: number;
      text?: string;
      paragraphs?: string[];
      bullet?: boolean;
      bulletChar?: string;
      leftPct?: number;
      topPct?: number;
      widthPct?: number;
      heightPct?: number;
      fillColor?: string;
      noFill?: boolean;
      borderColor?: string;
      noBorder?: boolean;
      borderWidthPt?: number;
      borderDash?: PptxBorderDash;
      opacity?: number;
      rotationDeg?: number;
      shadow?: boolean;
      textColor?: string;
      fontSizePt?: number;
      bold?: boolean;
      italic?: boolean;
      underline?: boolean;
      strike?: boolean;
      letterSpacingPt?: number;
      lineSpacing?: number;
      spaceBeforePt?: number;
      spaceAfterPt?: number;
      fontFamily?: string;
      align?: PptxTextAlign;
      verticalAlign?: PptxVerticalAlign;
    }
  | {
      type: "delete_element";
      slideIndex: number;
      elementIndex: number;
    }
  | {
      type: "add_table";
      slideIndex: number;
      leftPct?: number;
      topPct?: number;
      widthPct?: number;
      heightPct?: number;
      headers: string[];
      rows: string[][];
      headerFill?: string;
      zebraFill?: string;
      borderColor?: string;
      fontSizePt?: number;
    }
  | {
      type: "add_image";
      slideIndex: number;
      resolvedImageAbsPath: string;
      leftPct: number;
      topPct: number;
      widthPct: number;
      heightPct: number;
      alt?: string;
    }
  | {
      type: "set_slide_background";
      slideIndex: number;
      backgroundColor: string;
    };

export interface PptxEditResult {
  ok: true;
  path: string;
  summary: string;
  slideCount: number;
}

function getPptxPresentationDimensions(presXml: string): { cx: number; cy: number } {
  const m = presXml.match(/<p:sldSz\b[^>]*>/);
  if (!m) return { cx: 12192000, cy: 6858000 };
  const cxM = m[0].match(/\bcx="(\d+)"/);
  const cyM = m[0].match(/\bcy="(\d+)"/);
  return {
    cx: cxM ? Number(cxM[1]) : 12192000,
    cy: cyM ? Number(cyM[1]) : 6858000,
  };
}

function buildPptxParagraphXml(
  text: string,
  opts: {
    fontSizeHundredthsPt?: number;
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    strike?: boolean;
    letterSpacingPt?: number;
    lineSpacing?: number;
    spaceBeforePt?: number;
    spaceAfterPt?: number;
    colorHex?: string;
    bullet?: boolean;
    bulletChar?: string;
    fontFamily?: string;
    align?: PptxTextAlign;
  } = {},
): string {
  const sz = opts.fontSizeHundredthsPt ?? 1800;
  const rPrAttrs = [
    `lang="en-US"`,
    `sz="${sz}"`,
    opts.bold ? `b="1"` : "",
    opts.italic ? `i="1"` : "",
    opts.underline ? `u="sng"` : "",
    opts.strike ? `strike="sngStrike"` : "",
    opts.letterSpacingPt !== undefined
      ? `spc="${Math.round(opts.letterSpacingPt * 100)}"`
      : "",
    `dirty="0"`,
  ]
    .filter(Boolean)
    .join(" ");
  const colorHex = normalizeHex6(opts.colorHex)?.slice(1) ?? "1E293B";
  const colorXml = `<a:solidFill><a:srgbClr val="${colorHex}"/></a:solidFill>`;
  const fontXml = opts.fontFamily
    ? `<a:latin typeface="${escapeXmlText(opts.fontFamily)}"/><a:ea typeface="${escapeXmlText(opts.fontFamily)}"/><a:cs typeface="${escapeXmlText(opts.fontFamily)}"/>`
    : "";
  const algnAttr =
    opts.align === "center"
      ? ` algn="ctr"`
      : opts.align === "right"
      ? ` algn="r"`
      : opts.align === "justify"
      ? ` algn="just"`
      : opts.align === "left"
      ? ` algn="l"`
      : "";
  const pPrChildren: string[] = [];
  if (opts.lineSpacing !== undefined && Number.isFinite(opts.lineSpacing) && opts.lineSpacing > 0) {
    const pctVal = Math.round(Math.max(50, Math.min(400, opts.lineSpacing * 100)) * 1000);
    pPrChildren.push(`<a:lnSpc><a:spcPct val="${pctVal}"/></a:lnSpc>`);
  }
  if (opts.spaceBeforePt !== undefined && opts.spaceBeforePt >= 0) {
    pPrChildren.push(`<a:spcBef><a:spcPts val="${Math.round(opts.spaceBeforePt * 100)}"/></a:spcBef>`);
  }
  if (opts.spaceAfterPt !== undefined && opts.spaceAfterPt >= 0) {
    pPrChildren.push(`<a:spcAft><a:spcPts val="${Math.round(opts.spaceAfterPt * 100)}"/></a:spcAft>`);
  }
  let pPrAttrs = algnAttr;
  if (opts.bullet) {
    pPrAttrs = ` marL="342900" indent="-228600"${algnAttr}`;
    const ch = escapeXmlText((opts.bulletChar || "•").slice(0, 4));
    pPrChildren.push(`<a:buChar char="${ch}"/>`);
  }
  const pPrXml =
    pPrChildren.length > 0
      ? `<a:pPr${pPrAttrs}>${pPrChildren.join("")}</a:pPr>`
      : pPrAttrs
      ? `<a:pPr${pPrAttrs}/>`
      : "";
  return `<a:p>${pPrXml}<a:r><a:rPr ${rPrAttrs}>${colorXml}${fontXml}</a:rPr><a:t>${escapeXmlText(text)}</a:t></a:r></a:p>`;
}

function verticalAnchorAttr(align?: PptxVerticalAlign): string {
  if (align === "top") return "t";
  if (align === "bottom") return "b";
  return "ctr";
}

function buildAlphaXml(opacity?: number): string {
  if (opacity === undefined || !Number.isFinite(opacity)) return "";
  const clamped = Math.max(0, Math.min(1, opacity));
  if (clamped >= 1) return "";
  return `<a:alpha val="${Math.round(clamped * 100000)}"/>`;
}

function buildPptxShadowXml(enabled?: boolean): string {
  if (!enabled) return "";
  return `<a:effectLst><a:outerShdw blurRad="63500" dist="25400" dir="5400000" algn="tl" rotWithShape="0"><a:srgbClr val="000000"><a:alpha val="22000"/></a:srgbClr></a:outerShdw></a:effectLst>`;
}

function buildPptxShapeXml(opts: {
  id: number;
  name: string;
  phType?: "title" | "body";
  geometry?: string;
  x: number;
  y: number;
  cx: number;
  cy: number;
  fillHex?: string;
  noFill?: boolean;
  borderHex?: string;
  noBorder?: boolean;
  borderWidthEmu?: number;
  borderDash?: PptxBorderDash;
  opacity?: number;
  rotationDeg?: number;
  cornerRadius?: number;
  shadow?: boolean;
  verticalAlign?: PptxVerticalAlign;
  paragraphsXml: string;
}): string {
  const nvPr = opts.phType ? `<p:nvPr><p:ph type="${opts.phType}"/></p:nvPr>` : "<p:nvPr/>";
  const geom = escapeXmlText(opts.geometry || "rect");
  const avLst =
    geom === "roundRect" && opts.cornerRadius !== undefined
      ? `<a:avLst><a:gd name="adj" fmla="val ${Math.round(Math.max(0, Math.min(0.5, opts.cornerRadius)) * 100000)}"/></a:avLst>`
      : `<a:avLst/>`;
  const rotAttr =
    opts.rotationDeg !== undefined && Number.isFinite(opts.rotationDeg)
      ? ` rot="${Math.round(opts.rotationDeg * 60000)}"`
      : "";
  const alphaXml = buildAlphaXml(opts.opacity);
  const fillXml = opts.noFill
    ? `<a:noFill/>`
    : opts.fillHex
    ? `<a:solidFill><a:srgbClr val="${opts.fillHex}">${alphaXml}</a:srgbClr></a:solidFill>`
    : "";
  const dashXml =
    opts.borderDash && opts.borderDash !== "solid"
      ? `<a:prstDash val="${opts.borderDash}"/>`
      : "";
  const lnXml = opts.noBorder
    ? `<a:ln><a:noFill/></a:ln>`
    : opts.borderHex
    ? `<a:ln w="${opts.borderWidthEmu ?? 12700}"><a:solidFill><a:srgbClr val="${opts.borderHex}"/></a:solidFill>${dashXml}</a:ln>`
    : "";
  const anchor = verticalAnchorAttr(opts.verticalAlign);

  return (
    `<p:sp>` +
    `<p:nvSpPr><p:cNvPr id="${opts.id}" name="${escapeXmlText(opts.name)}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>${nvPr}</p:nvSpPr>` +
    `<p:spPr><a:xfrm${rotAttr}><a:off x="${opts.x}" y="${opts.y}"/><a:ext cx="${opts.cx}" cy="${opts.cy}"/></a:xfrm>` +
    `<a:prstGeom prst="${geom}">${avLst}</a:prstGeom>${fillXml}${lnXml}${buildPptxShadowXml(opts.shadow)}</p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" anchor="${anchor}"/><a:lstStyle/>${opts.paragraphsXml}</p:txBody>` +
    `</p:sp>`
  );
}

function buildPptxBgXml(backgroundColor?: string): string {
  const hex = normalizeHex6(backgroundColor);
  if (!hex) return "";
  return `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${hex.slice(1)}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`;
}

function buildPptxSlideXml(opts: {
  title?: string;
  lines: string[];
  bulletMode: boolean;
  cx: number;
  cy: number;
  layout?: "title" | "content" | "blank";
  backgroundColor?: string;
  titleColor?: string;
  textColor?: string;
  fontFamily?: string;
  titleFontSizePt?: number;
  bodyFontSizePt?: number;
  italic?: boolean;
  align?: PptxTextAlign;
  lineSpacing?: number;
}): string {
  const shapes: string[] = [];
  const marginX = Math.round(opts.cx * 0.06);
  const contentW = Math.round(opts.cx * 0.88);
  let nextId = 2;

  if (opts.layout !== "blank" && opts.title) {
    const isTitleLayout = opts.layout === "title" || opts.lines.length === 0;
    const titleY = isTitleLayout ? Math.round(opts.cy * 0.34) : Math.round(opts.cy * 0.07);
    const titleH = Math.round(opts.cy * 0.14);
    shapes.push(
      buildPptxShapeXml({
        id: nextId++,
        name: "Title",
        phType: "title",
        x: marginX,
        y: titleY,
        cx: contentW,
        cy: titleH,
        paragraphsXml: buildPptxParagraphXml(opts.title, {
          fontSizeHundredthsPt: opts.titleFontSizePt
            ? Math.round(opts.titleFontSizePt * 100)
            : isTitleLayout
            ? 3600
            : 2800,
          bold: true,
          italic: opts.italic,
          align: opts.align,
          colorHex: opts.titleColor ?? "0F172A",
          fontFamily: opts.fontFamily,
        }),
      }),
    );
  }

  if (opts.layout !== "blank" && opts.lines.length > 0) {
    const bodyY = opts.title ? Math.round(opts.cy * 0.24) : Math.round(opts.cy * 0.1);
    const bodyH = Math.round(opts.cy * 0.68);
    const pXml = opts.lines
      .map((line) =>
        buildPptxParagraphXml(line, {
          fontSizeHundredthsPt: opts.bodyFontSizePt
            ? Math.round(opts.bodyFontSizePt * 100)
            : 1800,
          italic: opts.italic,
          align: opts.align,
          lineSpacing: opts.lineSpacing,
          colorHex: opts.textColor ?? "334155",
          bullet: opts.bulletMode,
          fontFamily: opts.fontFamily,
        }),
      )
      .join("");
    shapes.push(
      buildPptxShapeXml({
        id: nextId++,
        name: "Content",
        phType: "body",
        x: marginX,
        y: bodyY,
        cx: contentW,
        cy: bodyH,
        paragraphsXml: pXml,
      }),
    );
  }

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:cSld>${buildPptxBgXml(opts.backgroundColor)}<p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    shapes.join("") +
    `</p:spTree></p:cSld>` +
    `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>` +
    `</p:sld>`
  );
}

function buildPptxNotesXml(notesText: string, slideRelId = "rId1"): string {
  const paragraphs = String(notesText ?? "")
    .split(/\r?\n/)
    .map((line) => `<a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>${escapeXmlText(line)}</a:t></a:r></a:p>`)
    .join("");
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:cSld><p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    `<p:sp>` +
    `<p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>` +
    `<p:spPr/>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/>${paragraphs || `<a:p><a:endParaRPr lang="en-US"/></a:p>`}</p:txBody>` +
    `</p:sp>` +
    `</p:spTree></p:cSld>` +
    `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>` +
    `<!-- linked ${slideRelId} -->` +
    `</p:notes>`
  );
}

function nextNumericSlideNumber(zip: AdmZip, prefixRegex: RegExp): number {
  let maxN = 0;
  for (const e of zip.getEntries()) {
    const m = prefixRegex.exec(e.entryName);
    if (m) {
      maxN = Math.max(maxN, Number(m[1]));
    }
  }
  return maxN + 1;
}

function updateTxBodyParagraphs(shapeXml: string, newParagraphsXml: string): string {
  const txSpans = findBalancedElementSpans(shapeXml, "p:txBody");
  if (txSpans.length === 0) return shapeXml;
  const tb = txSpans[0];
  const tbXml = shapeXml.slice(tb.start, tb.end);
  const bodyPrSpans = findBalancedElementSpans(tbXml, "a:bodyPr");
  const lstStyleSpans = findBalancedElementSpans(tbXml, "a:lstStyle");
  const bodyPrXml = bodyPrSpans.length > 0 ? tbXml.slice(bodyPrSpans[0].start, bodyPrSpans[0].end) : `<a:bodyPr/>`;
  const lstStyleXml =
    lstStyleSpans.length > 0 ? tbXml.slice(lstStyleSpans[0].start, lstStyleSpans[0].end) : `<a:lstStyle/>`;
  const rebuilt = `<p:txBody>${bodyPrXml}${lstStyleXml}${newParagraphsXml}</p:txBody>`;
  return shapeXml.slice(0, tb.start) + rebuilt + shapeXml.slice(tb.end);
}

function findTopLevelSlideElementSpans(slideXml: string): Array<XmlElementSpan & { tag: string }> {
  const treeSpans = findBalancedElementSpans(slideXml, "p:spTree");
  if (treeSpans.length === 0) return [];
  const tree = treeSpans[0];
  const tags = ["p:sp", "p:cxnSp", "p:pic", "p:graphicFrame", "p:grpSp"];
  const all: Array<XmlElementSpan & { tag: string }> = [];
  for (const tag of tags) {
    for (const sp of findBalancedElementSpans(slideXml, tag, tree.start, tree.end)) {
      all.push({ ...sp, tag });
    }
  }
  all.sort((a, b) => a.start - b.start);
  // Keep top-level visible elements matching parsePptxTreeNodes order
  return all.filter((item) => {
    if (
      all.some(
        (other) => other !== item && item.start >= other.start && item.end <= other.end,
      )
    ) {
      return false;
    }
    if (item.tag === "p:sp") {
      const slice = slideXml.slice(item.start, item.end);
      const hasText = /<a:t\b[^>]*>[^<]+<\/a:t>/.test(slice);
      const hasFillOrLine =
        /<a:(?:solidFill|gradFill|ln)\b/.test(slice) ||
        /<p:blipFill\b/.test(slice) ||
        /<(?:a|p):fillRef\b[^>]*\bidx="[1-9]/.test(slice);
      return hasText || hasFillOrLine;
    }
    return true;
  });
}

function appendNodeToSlideSpTree(slideXml: string, nodeXml: string): string {
  const treeClose = slideXml.lastIndexOf("</p:spTree>");
  if (treeClose < 0) throw new Error("Malformed slide XML: missing </p:spTree>.");
  return slideXml.slice(0, treeClose) + nodeXml + slideXml.slice(treeClose);
}

export async function editPptxDeck(
  absPath: string,
  operations: PptxEditOperation[],
  options: EditOfficeFileOptions = {},
): Promise<PptxEditResult> {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error("At least one .pptx edit operation is required.");
  }

  await fs.mkdir(path.dirname(absPath), { recursive: true });
  let zip: AdmZip;
  let createdNew = false;
  let dropInitialBlankSlide = false;

  if (options.copyFromAbsPath) {
    createdNew = !existsSync(absPath);
    zip = new AdmZip(await fs.readFile(options.copyFromAbsPath));
    stripOrphanedRels(zip);
  } else if (!existsSync(absPath)) {
    createdNew = true;
    const PptxGenJS = (await import("pptxgenjs")).default;
    const pptx = new PptxGenJS();
    pptx.layout = "LAYOUT_WIDE";
    pptx.addSlide();
    const rawOut = await pptx.write({ outputType: "nodebuffer" });
    zip = new AdmZip(Buffer.isBuffer(rawOut) ? rawOut : Buffer.from(rawOut as ArrayBuffer));
    dropInitialBlankSlide = operations[0]?.type === "append_slide";
  } else {
    zip = new AdmZip(await fs.readFile(absPath));
  }

  const presEntry = zip.getEntry("ppt/presentation.xml");
  if (!presEntry) {
    throw new Error("Invalid .pptx archive: missing ppt/presentation.xml.");
  }

  const appliedSummaries: string[] = [];

  for (let opIdx = 0; opIdx < operations.length; opIdx++) {
    const op = operations[opIdx];

    if (op.type === "append_slide") {
      const presXml = readZipEntryText(zip, "ppt/presentation.xml")!;
      const { cx, cy } = getPptxPresentationDimensions(presXml);
      const lines = op.bullets ?? op.body ?? [];
      const bulletMode = Array.isArray(op.bullets);
      const slideXml = buildPptxSlideXml({
        title: op.title,
        lines,
        bulletMode,
        cx,
        cy,
        layout: op.layout,
        backgroundColor: op.backgroundColor,
        titleColor: op.titleColor,
        textColor: op.textColor,
        fontFamily: op.fontFamily,
        titleFontSizePt: op.titleFontSizePt,
        bodyFontSizePt: op.bodyFontSizePt,
        italic: op.italic,
        align: op.align,
        lineSpacing: op.lineSpacing,
      });

      if (dropInitialBlankSlide && opIdx === 0) {
        const existingSlides = resolvePresentationSlides(zip);
        const firstPath = existingSlides[0]?.slidePath ?? "ppt/slides/slide1.xml";
        zip.updateFile(firstPath, Buffer.from(slideXml, "utf8"));
        dropInitialBlankSlide = false;

        if (op.notes !== undefined) {
          await applySetNotesToSlide(zip, firstPath, op.notes);
        }
        appliedSummaries.push(`added slide "${op.title ?? "Untitled"}"`);
        continue;
      }

      const nextNum = nextNumericSlideNumber(zip, /^ppt\/slides\/slide(\d+)\.xml$/i);
      const slideRelTarget = `slides/slide${nextNum}.xml`;
      const slideFullPath = `ppt/${slideRelTarget}`;
      zip.addFile(slideFullPath, Buffer.from(slideXml, "utf8"));

      ensureContentTypesOverride(
        zip,
        `/${slideFullPath}`,
        "application/vnd.openxmlformats-officedocument.presentationml.slide+xml",
      );

      const existingSlides = resolvePresentationSlides(zip);
      let slideLayoutTarget = "../slideLayouts/slideLayout1.xml";
      if (existingSlides.length > 0) {
        const firstRels = parseRelationships(zip, getPartRelsPath(existingSlides[0].slidePath));
        for (const rel of firstRels.values()) {
          if (rel.type.includes("/slideLayout")) {
            slideLayoutTarget = rel.target;
            break;
          }
        }
      }
      const slideRelsPath = getPartRelsPath(slideFullPath);
      const slideRelsXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="${escapeXmlText(slideLayoutTarget)}"/>` +
        `</Relationships>`;
      zip.addFile(slideRelsPath, Buffer.from(slideRelsXml, "utf8"));

      const presRelsXml =
        readZipEntryText(zip, "ppt/_rels/presentation.xml.rels") ??
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
      const { xml: nextPresRelsXml, rId } = upsertRelationship(
        presRelsXml,
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide",
        slideRelTarget,
      );
      zip.updateFile("ppt/_rels/presentation.xml.rels", Buffer.from(nextPresRelsXml, "utf8"));

      const idMatches = [...presXml.matchAll(/<p:sldId\b[^>]*\bid="(\d+)"/g)].map((m) => Number(m[1]));
      const nextSlideId = idMatches.length > 0 ? Math.max(256, ...idMatches) + 1 : 256;
      const newSldIdTag = `<p:sldId id="${nextSlideId}" r:id="${rId}"/>`;

      let nextPresXml = presXml;
      const lstClose = nextPresXml.indexOf("</p:sldIdLst>");
      if (lstClose >= 0) {
        nextPresXml = nextPresXml.slice(0, lstClose) + newSldIdTag + nextPresXml.slice(lstClose);
      } else {
        const sldSzIdx = nextPresXml.indexOf("<p:sldSz");
        const insertAt = sldSzIdx >= 0 ? sldSzIdx : nextPresXml.lastIndexOf("</p:presentation>");
        nextPresXml =
          nextPresXml.slice(0, insertAt) +
          `<p:sldIdLst>${newSldIdTag}</p:sldIdLst>` +
          nextPresXml.slice(insertAt);
      }
      zip.updateFile("ppt/presentation.xml", Buffer.from(nextPresXml, "utf8"));

      if (op.notes !== undefined) {
        await applySetNotesToSlide(zip, slideFullPath, op.notes);
      }
      appliedSummaries.push(`appended slide "${op.title ?? `#${nextNum}`}"`);
      continue;
    }

    if (op.type === "duplicate_slide") {
      const slides = resolvePresentationSlides(zip);
      if (op.slideIndex < 1 || op.slideIndex > slides.length) {
        throw new Error(`Slide index ${op.slideIndex} out of range (1..${slides.length}).`);
      }
      const sourcePath = slides[op.slideIndex - 1].slidePath;
      const sourceXml = readZipEntryText(zip, sourcePath);
      if (!sourceXml) throw new Error(`Missing slide XML: ${sourcePath}`);

      const nextNum = nextNumericSlideNumber(zip, /^ppt\/slides\/slide(\d+)\.xml$/i);
      const slideRelTarget = `slides/slide${nextNum}.xml`;
      const slideFullPath = `ppt/${slideRelTarget}`;
      zip.addFile(slideFullPath, Buffer.from(sourceXml, "utf8"));
      ensureContentTypesOverride(
        zip,
        `/${slideFullPath}`,
        "application/vnd.openxmlformats-officedocument.presentationml.slide+xml",
      );

      // Copy relationships excluding shared notesSlide
      const srcRels = parseRelationships(zip, getPartRelsPath(sourcePath));
      let newRelsXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
      for (const rel of srcRels.values()) {
        if (rel.type.endsWith("/notesSlide")) continue;
        newRelsXml = upsertRelationship(
          newRelsXml,
          rel.type,
          rel.target,
          rel.external ? "External" : undefined,
        ).xml;
      }
      zip.addFile(getPartRelsPath(slideFullPath), Buffer.from(newRelsXml, "utf8"));

      const presXml = readZipEntryText(zip, "ppt/presentation.xml")!;
      const presRelsXml = readZipEntryText(zip, "ppt/_rels/presentation.xml.rels")!;
      const { xml: nextPresRelsXml, rId } = upsertRelationship(
        presRelsXml,
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide",
        slideRelTarget,
      );
      zip.updateFile("ppt/_rels/presentation.xml.rels", Buffer.from(nextPresRelsXml, "utf8"));

      const idMatches = [...presXml.matchAll(/<p:sldId\b[^>]*\bid="(\d+)"/g)].map((m) => Number(m[1]));
      const nextSlideId = idMatches.length > 0 ? Math.max(256, ...idMatches) + 1 : 256;
      const newSldIdTag = `<p:sldId id="${nextSlideId}" r:id="${rId}"/>`;

      const lstSpans = findBalancedElementSpans(presXml, "p:sldIdLst");
      const lst = lstSpans[0];
      const sldIds = findBalancedElementSpans(presXml, "p:sldId", lst.start, lst.end);
      const items = sldIds.map((s) => presXml.slice(s.start, s.end));
      const insertIdx =
        op.insertAt !== undefined
          ? Math.max(0, Math.min(items.length, op.insertAt - 1))
          : op.slideIndex;
      items.splice(insertIdx, 0, newSldIdTag);
      const nextPresXml =
        presXml.slice(0, lst.start) + `<p:sldIdLst>${items.join("")}</p:sldIdLst>` + presXml.slice(lst.end);
      zip.updateFile("ppt/presentation.xml", Buffer.from(nextPresXml, "utf8"));
      appliedSummaries.push(`duplicated slide ${op.slideIndex}`);
      continue;
    }

    if (op.type === "update_slide_text") {
      const slides = resolvePresentationSlides(zip);
      if (op.slideIndex < 1 || op.slideIndex > slides.length) {
        throw new Error(`Slide index ${op.slideIndex} out of range (1..${slides.length}).`);
      }
      const targetSlide = slides[op.slideIndex - 1];
      let slideXml = readZipEntryText(zip, targetSlide.slidePath);
      if (!slideXml) throw new Error(`Missing slide XML: ${targetSlide.slidePath}`);

      const presXml = readZipEntryText(zip, "ppt/presentation.xml")!;
      const { cx, cy } = getPptxPresentationDimensions(presXml);

      const spTreeSpans = findBalancedElementSpans(slideXml, "p:spTree");
      if (spTreeSpans.length === 0) throw new Error(`Malformed slide XML: ${targetSlide.slidePath}`);
      const tree = spTreeSpans[0];
      const spSpans = findBalancedElementSpans(slideXml, "p:sp", tree.start, tree.end);

      let titleSpanIdx = -1;
      let bodySpanIdx = -1;
      for (let i = 0; i < spSpans.length; i++) {
        const spXml = slideXml.slice(spSpans[i].start, spSpans[i].end);
        const phMatch = spXml.match(/<p:ph\b[^>]*\btype="([^"]+)"/);
        const phType = phMatch ? phMatch[1] : "";
        if ((phType === "title" || phType === "ctrTitle") && titleSpanIdx < 0) {
          titleSpanIdx = i;
        } else if (spXml.includes("<p:txBody") && bodySpanIdx < 0) {
          bodySpanIdx = i;
        }
      }
      if (titleSpanIdx < 0 && spSpans.length > 0 && slideXml.slice(spSpans[0].start, spSpans[0].end).includes("<p:txBody")) {
        titleSpanIdx = 0;
        if (bodySpanIdx === 0) bodySpanIdx = spSpans.length > 1 ? 1 : -1;
      }

      const replacements: Array<{ start: number; end: number; xml: string }> = [];
      const additions: string[] = [];

      if (op.title !== undefined) {
        const pXml = buildPptxParagraphXml(op.title, {
          fontSizeHundredthsPt: 2800,
          bold: true,
          italic: op.italic,
          align: op.align,
          fontFamily: op.fontFamily,
          colorHex: op.titleColor ?? "0F172A",
        });
        if (titleSpanIdx >= 0) {
          const sp = spSpans[titleSpanIdx];
          replacements.push({
            start: sp.start,
            end: sp.end,
            xml: updateTxBodyParagraphs(slideXml.slice(sp.start, sp.end), pXml),
          });
        } else {
          additions.push(
            buildPptxShapeXml({
              id: 900 + op.slideIndex,
              name: "Title",
              phType: "title",
              x: Math.round(cx * 0.06),
              y: Math.round(cy * 0.07),
              cx: Math.round(cx * 0.88),
              cy: Math.round(cy * 0.14),
              paragraphsXml: pXml,
            }),
          );
        }
      }

      const bodyLines = op.bullets ?? op.body;
      if (bodyLines !== undefined) {
        const isBullets = Array.isArray(op.bullets);
        const pXml = bodyLines
          .map((line) =>
            buildPptxParagraphXml(line, {
              fontSizeHundredthsPt: 1800,
              italic: op.italic,
              align: op.align,
              fontFamily: op.fontFamily,
              colorHex: op.textColor ?? "334155",
              bullet: isBullets,
            }),
          )
          .join("");
        if (bodySpanIdx >= 0) {
          const sp = spSpans[bodySpanIdx];
          replacements.push({
            start: sp.start,
            end: sp.end,
            xml: updateTxBodyParagraphs(slideXml.slice(sp.start, sp.end), pXml),
          });
        } else {
          additions.push(
            buildPptxShapeXml({
              id: 950 + op.slideIndex,
              name: "Content",
              phType: "body",
              x: Math.round(cx * 0.06),
              y: Math.round(cy * 0.24),
              cx: Math.round(cx * 0.88),
              cy: Math.round(cy * 0.68),
              paragraphsXml: pXml,
            }),
          );
        }
      }

      replacements.sort((a, b) => b.start - a.start);
      for (const rep of replacements) {
        slideXml = slideXml.slice(0, rep.start) + rep.xml + slideXml.slice(rep.end);
      }
      if (additions.length > 0) {
        slideXml = appendNodeToSlideSpTree(slideXml, additions.join(""));
      }

      zip.updateFile(targetSlide.slidePath, Buffer.from(slideXml, "utf8"));
      appliedSummaries.push(`updated slide ${op.slideIndex}`);
      continue;
    }

    if (op.type === "add_shape") {
      const slides = resolvePresentationSlides(zip);
      if (op.slideIndex < 1 || op.slideIndex > slides.length) {
        throw new Error(`Slide index ${op.slideIndex} out of range (1..${slides.length}).`);
      }
      const targetSlide = slides[op.slideIndex - 1];
      let slideXml = readZipEntryText(zip, targetSlide.slidePath);
      if (!slideXml) throw new Error(`Missing slide XML: ${targetSlide.slidePath}`);

      const presXml = readZipEntryText(zip, "ppt/presentation.xml")!;
      const { cx: slideCx, cy: slideCy } = getPptxPresentationDimensions(presXml);
      const x = Math.round((op.leftPct / 100) * slideCx);
      const y = Math.round((op.topPct / 100) * slideCy);
      const cx = Math.max(10000, Math.round((op.widthPct / 100) * slideCx));
      const cy = Math.max(10000, Math.round((op.heightPct / 100) * slideCy));

      const pLines = op.paragraphs ?? (op.text !== undefined ? [op.text] : []);
      const pXml =
        pLines.length > 0
          ? pLines
              .map((line) =>
                buildPptxParagraphXml(line, {
                  fontSizeHundredthsPt: Math.round((op.fontSizePt ?? 16) * 100),
                  bold: op.bold,
                  italic: op.italic,
                  underline: op.underline,
                  strike: op.strike,
                  letterSpacingPt: op.letterSpacingPt,
                  lineSpacing: op.lineSpacing,
                  spaceBeforePt: op.spaceBeforePt,
                  spaceAfterPt: op.spaceAfterPt,
                  bullet: op.bullet,
                  bulletChar: op.bulletChar,
                  colorHex: op.textColor ?? "0F172A",
                  fontFamily: op.fontFamily,
                  align: op.align ?? "center",
                }),
              )
              .join("")
          : `<a:p><a:endParaRPr lang="en-US"/></a:p>`;

      const shapeId = 100 + findTopLevelSlideElementSpans(slideXml).length + opIdx;
      const shapeXml = buildPptxShapeXml({
        id: shapeId,
        name: `Shape ${shapeId}`,
        geometry: op.geometry ?? "rect",
        x,
        y,
        cx,
        cy,
        fillHex: normalizeHex6(op.fillColor)?.slice(1),
        noFill: op.noFill,
        borderHex: normalizeHex6(op.borderColor)?.slice(1),
        noBorder: op.noBorder,
        borderWidthEmu: op.borderWidthPt ? Math.round(op.borderWidthPt * EMU_PER_POINT) : undefined,
        borderDash: op.borderDash,
        opacity: op.opacity,
        rotationDeg: op.rotationDeg,
        cornerRadius: op.cornerRadius,
        shadow: op.shadow,
        verticalAlign: op.verticalAlign,
        paragraphsXml: pXml,
      });

      slideXml = appendNodeToSlideSpTree(slideXml, shapeXml);
      zip.updateFile(targetSlide.slidePath, Buffer.from(slideXml, "utf8"));
      appliedSummaries.push(`added ${op.geometry ?? "rect"} shape to slide ${op.slideIndex}`);
      continue;
    }

    if (op.type === "update_element" || op.type === "delete_element") {
      const slides = resolvePresentationSlides(zip);
      if (op.slideIndex < 1 || op.slideIndex > slides.length) {
        throw new Error(`Slide index ${op.slideIndex} out of range (1..${slides.length}).`);
      }
      const targetSlide = slides[op.slideIndex - 1];
      let slideXml = readZipEntryText(zip, targetSlide.slidePath);
      if (!slideXml) throw new Error(`Missing slide XML: ${targetSlide.slidePath}`);

      const spans = findTopLevelSlideElementSpans(slideXml);
      if (op.elementIndex < 0 || op.elementIndex >= spans.length) {
        throw new Error(
          `Element index ${op.elementIndex} out of range (0..${Math.max(0, spans.length - 1)}).`,
        );
      }
      const target = spans[op.elementIndex];

      if (op.type === "delete_element") {
        slideXml = slideXml.slice(0, target.start) + slideXml.slice(target.end);
        zip.updateFile(targetSlide.slidePath, Buffer.from(slideXml, "utf8"));
        appliedSummaries.push(`deleted element ${op.elementIndex} on slide ${op.slideIndex}`);
        continue;
      }

      let elXml = slideXml.slice(target.start, target.end);
      const presXml = readZipEntryText(zip, "ppt/presentation.xml")!;
      const { cx: slideCx, cy: slideCy } = getPptxPresentationDimensions(presXml);

      if (
        op.leftPct !== undefined ||
        op.topPct !== undefined ||
        op.widthPct !== undefined ||
        op.heightPct !== undefined
      ) {
        const xfrmSpans =
          findBalancedElementSpans(elXml, "a:xfrm").length > 0
            ? findBalancedElementSpans(elXml, "a:xfrm")
            : findBalancedElementSpans(elXml, "p:xfrm");
        if (xfrmSpans.length > 0) {
          let xfrmXml = elXml.slice(xfrmSpans[0].start, xfrmSpans[0].end);
          if (op.leftPct !== undefined) {
            xfrmXml = xfrmXml.replace(/\bx="[^"]*"/, `x="${Math.round((op.leftPct / 100) * slideCx)}"`);
          }
          if (op.topPct !== undefined) {
            xfrmXml = xfrmXml.replace(/\by="[^"]*"/, `y="${Math.round((op.topPct / 100) * slideCy)}"`);
          }
          if (op.widthPct !== undefined) {
            xfrmXml = xfrmXml.replace(/\bcx="[^"]*"/, `cx="${Math.max(10000, Math.round((op.widthPct / 100) * slideCx))}"`);
          }
          if (op.heightPct !== undefined) {
            xfrmXml = xfrmXml.replace(/\bcy="[^"]*"/, `cy="${Math.max(10000, Math.round((op.heightPct / 100) * slideCy))}"`);
          }
          if (op.rotationDeg !== undefined && Number.isFinite(op.rotationDeg)) {
            const rot = Math.round(op.rotationDeg * 60000);
            if (/\brot="[^"]*"/.test(xfrmXml)) {
              xfrmXml = xfrmXml.replace(/\brot="[^"]*"/, `rot="${rot}"`);
            } else {
              xfrmXml = xfrmXml.replace(/<(a|p):xfrm/, `<$1:xfrm rot="${rot}"`);
            }
          }
          elXml = elXml.slice(0, xfrmSpans[0].start) + xfrmXml + elXml.slice(xfrmSpans[0].end);
        }
      } else if (op.rotationDeg !== undefined && Number.isFinite(op.rotationDeg)) {
        const xfrmSpans =
          findBalancedElementSpans(elXml, "a:xfrm").length > 0
            ? findBalancedElementSpans(elXml, "a:xfrm")
            : findBalancedElementSpans(elXml, "p:xfrm");
        if (xfrmSpans.length > 0) {
          let xfrmXml = elXml.slice(xfrmSpans[0].start, xfrmSpans[0].end);
          const rot = Math.round(op.rotationDeg * 60000);
          if (/\brot="[^"]*"/.test(xfrmXml)) {
            xfrmXml = xfrmXml.replace(/\brot="[^"]*"/, `rot="${rot}"`);
          } else {
            xfrmXml = xfrmXml.replace(/<(a|p):xfrm/, `<$1:xfrm rot="${rot}"`);
          }
          elXml = elXml.slice(0, xfrmSpans[0].start) + xfrmXml + elXml.slice(xfrmSpans[0].end);
        }
      }

      if (op.noFill || op.fillColor) {
        const spPrSpans = findBalancedElementSpans(elXml, "p:spPr");
        if (spPrSpans.length > 0) {
          let spPr = elXml.slice(spPrSpans[0].start, spPrSpans[0].end);
          spPr = spPr
            .replace(/<a:noFill\s*\/>/g, "")
            .replace(/<a:solidFill>[\s\S]*?<\/a:solidFill>/g, "");
          const closeIdx = spPr.lastIndexOf("</p:spPr>");
          if (op.noFill) {
            spPr = spPr.slice(0, closeIdx) + `<a:noFill/>` + spPr.slice(closeIdx);
          } else {
            const hex = normalizeHex6(op.fillColor)?.slice(1);
            if (hex) {
              const fillTag = `<a:solidFill><a:srgbClr val="${hex}">${buildAlphaXml(op.opacity)}</a:srgbClr></a:solidFill>`;
              spPr = spPr.slice(0, closeIdx) + fillTag + spPr.slice(closeIdx);
            }
          }
          elXml = elXml.slice(0, spPrSpans[0].start) + spPr + elXml.slice(spPrSpans[0].end);
        }
      }

      if (op.noBorder || op.borderColor) {
        const spPrSpans = findBalancedElementSpans(elXml, "p:spPr");
        if (spPrSpans.length > 0) {
          let spPr = elXml.slice(spPrSpans[0].start, spPrSpans[0].end);
          spPr = spPr.replace(/<a:ln\b[^>]*?(?:\/>|>[\s\S]*?<\/a:ln>)/g, "");
          const closeIdx = spPr.lastIndexOf("</p:spPr>");
          if (op.noBorder) {
            spPr = spPr.slice(0, closeIdx) + `<a:ln><a:noFill/></a:ln>` + spPr.slice(closeIdx);
          } else {
            const hex = normalizeHex6(op.borderColor)?.slice(1);
            if (hex) {
              const widthEmu = op.borderWidthPt ? Math.round(op.borderWidthPt * EMU_PER_POINT) : 12700;
              const dashXml =
                op.borderDash && op.borderDash !== "solid"
                  ? `<a:prstDash val="${op.borderDash}"/>`
                  : "";
              const lnTag = `<a:ln w="${widthEmu}"><a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>${dashXml}</a:ln>`;
              spPr = spPr.slice(0, closeIdx) + lnTag + spPr.slice(closeIdx);
            }
          }
          elXml = elXml.slice(0, spPrSpans[0].start) + spPr + elXml.slice(spPrSpans[0].end);
        }
      }

      if (op.shadow !== undefined) {
        const spPrSpans = findBalancedElementSpans(elXml, "p:spPr");
        if (spPrSpans.length > 0) {
          let spPr = elXml.slice(spPrSpans[0].start, spPrSpans[0].end);
          spPr = spPr.replace(/<a:effectLst\b[^>]*?(?:\/>|>[\s\S]*?<\/a:effectLst>)/g, "");
          if (op.shadow) {
            const closeIdx = spPr.lastIndexOf("</p:spPr>");
            spPr = spPr.slice(0, closeIdx) + buildPptxShadowXml(true) + spPr.slice(closeIdx);
          }
          elXml = elXml.slice(0, spPrSpans[0].start) + spPr + elXml.slice(spPrSpans[0].end);
        }
      }

      if (op.verticalAlign) {
        const anchor = verticalAnchorAttr(op.verticalAlign);
        if (/<a:bodyPr\b[^>]*\banchor="[^"]*"/.test(elXml)) {
          elXml = elXml.replace(/(<a:bodyPr\b[^>]*\banchor=")[^"]*"/, `$1${anchor}"`);
        } else {
          elXml = elXml.replace(/<a:bodyPr\b/, `<a:bodyPr anchor="${anchor}"`);
        }
      }

      const nextLines = op.paragraphs ?? (op.text !== undefined ? [op.text] : undefined);
      if (nextLines !== undefined) {
        const pXml = nextLines
          .map((line) =>
            buildPptxParagraphXml(line, {
              fontSizeHundredthsPt: op.fontSizePt ? Math.round(op.fontSizePt * 100) : 1800,
              bold: op.bold,
              italic: op.italic,
              underline: op.underline,
              strike: op.strike,
              letterSpacingPt: op.letterSpacingPt,
              lineSpacing: op.lineSpacing,
              spaceBeforePt: op.spaceBeforePt,
              spaceAfterPt: op.spaceAfterPt,
              bullet: op.bullet,
              bulletChar: op.bulletChar,
              fontFamily: op.fontFamily,
              colorHex: op.textColor,
              align: op.align,
            }),
          )
          .join("");
        elXml = updateTxBodyParagraphs(elXml, pXml);
      }

      slideXml = slideXml.slice(0, target.start) + elXml + slideXml.slice(target.end);
      zip.updateFile(targetSlide.slidePath, Buffer.from(slideXml, "utf8"));
      appliedSummaries.push(`updated element ${op.elementIndex} on slide ${op.slideIndex}`);
      continue;
    }

    if (op.type === "add_table") {
      const slides = resolvePresentationSlides(zip);
      if (op.slideIndex < 1 || op.slideIndex > slides.length) {
        throw new Error(`Slide index ${op.slideIndex} out of range (1..${slides.length}).`);
      }
      const targetSlide = slides[op.slideIndex - 1];
      let slideXml = readZipEntryText(zip, targetSlide.slidePath);
      if (!slideXml) throw new Error(`Missing slide XML: ${targetSlide.slidePath}`);

      const presXml = readZipEntryText(zip, "ppt/presentation.xml")!;
      const { cx: slideCx, cy: slideCy } = getPptxPresentationDimensions(presXml);
      const x = Math.round(((op.leftPct ?? 6) / 100) * slideCx);
      const y = Math.round(((op.topPct ?? 24) / 100) * slideCy);
      const cx = Math.max(10000, Math.round(((op.widthPct ?? 88) / 100) * slideCx));
      const cy = Math.max(10000, Math.round(((op.heightPct ?? 60) / 100) * slideCy));

      const allRows = [...(op.headers.length > 0 ? [op.headers] : []), ...op.rows];
      const colCount = Math.max(1, ...allRows.map((r) => r.length));
      const colW = Math.floor(cx / colCount);
      const rowH = Math.max(300000, Math.floor(cy / Math.max(1, allRows.length)));
      const headerHex = normalizeHex6(op.headerFill)?.slice(1) ?? "1E293B";
      const zebraHex = normalizeHex6(op.zebraFill)?.slice(1);
      const borderHex = normalizeHex6(op.borderColor)?.slice(1) ?? "CBD5E1";
      const sz = Math.round((op.fontSizePt ?? 12) * 100);

      const gridCols = Array.from({ length: colCount }, () => `<a:gridCol w="${colW}"/>`).join("");
      const trsXml = allRows
        .map((rowCells, rIdx) => {
          const isHeader = op.headers.length > 0 && rIdx === 0;
          const fillHex = isHeader
            ? headerHex
            : zebraHex && rIdx % 2 === 1
            ? zebraHex
            : undefined;
          const fillXml = fillHex ? `<a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>` : "";
          const borderXml = `<a:lnB w="12700"><a:solidFill><a:srgbClr val="${borderHex}"/></a:solidFill></a:lnB>`;
          const tcsXml = Array.from({ length: colCount }, (_, cIdx) => {
            const pXml = buildPptxParagraphXml(rowCells[cIdx] ?? "", {
              fontSizeHundredthsPt: sz,
              bold: isHeader,
              colorHex: isHeader ? "FFFFFF" : "0F172A",
            });
            return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${pXml}</a:txBody><a:tcPr anchor="ctr">${fillXml}${borderXml}</a:tcPr></a:tc>`;
          }).join("");
          return `<a:tr h="${rowH}">${tcsXml}</a:tr>`;
        })
        .join("");

      const tblId = 200 + findTopLevelSlideElementSpans(slideXml).length + opIdx;
      const frameXml =
        `<p:graphicFrame>` +
        `<p:nvGraphicFramePr><p:cNvPr id="${tblId}" name="Table ${tblId}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
        `<p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></p:xfrm>` +
        `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
        `<a:tbl><a:tblPr/><a:tblGrid>${gridCols}</a:tblGrid>${trsXml}</a:tbl>` +
        `</a:graphicData></a:graphic></p:graphicFrame>`;

      slideXml = appendNodeToSlideSpTree(slideXml, frameXml);
      zip.updateFile(targetSlide.slidePath, Buffer.from(slideXml, "utf8"));
      appliedSummaries.push(`added table to slide ${op.slideIndex}`);
      continue;
    }

    if (op.type === "add_image") {
      const slides = resolvePresentationSlides(zip);
      if (op.slideIndex < 1 || op.slideIndex > slides.length) {
        throw new Error(`Slide index ${op.slideIndex} out of range (1..${slides.length}).`);
      }
      const { imgExt, mime, imgBytes } = await readBoundedImageFile(op.resolvedImageAbsPath);

      let mediaNum = 1;
      while (zip.getEntry(`ppt/media/image${mediaNum}${imgExt}`)) mediaNum++;
      const mediaFullPath = `ppt/media/image${mediaNum}${imgExt}`;
      zip.addFile(mediaFullPath, imgBytes);
      ensureContentTypesDefault(zip, imgExt, mime);

      const targetSlide = slides[op.slideIndex - 1];
      const slideRelsPath = getPartRelsPath(targetSlide.slidePath);
      const curRels =
        readZipEntryText(zip, slideRelsPath) ??
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
      const { xml: nextRels, rId } = upsertRelationship(
        curRels,
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
        `../media/image${mediaNum}${imgExt}`,
      );
      zip.updateFile(slideRelsPath, Buffer.from(nextRels, "utf8"));

      let slideXml = readZipEntryText(zip, targetSlide.slidePath);
      if (!slideXml) throw new Error(`Missing slide XML: ${targetSlide.slidePath}`);
      const presXml = readZipEntryText(zip, "ppt/presentation.xml")!;
      const { cx: slideCx, cy: slideCy } = getPptxPresentationDimensions(presXml);
      const x = Math.round((op.leftPct / 100) * slideCx);
      const y = Math.round((op.topPct / 100) * slideCy);
      const cx = Math.max(10000, Math.round((op.widthPct / 100) * slideCx));
      const cy = Math.max(10000, Math.round((op.heightPct / 100) * slideCy));
      const picId = 300 + findTopLevelSlideElementSpans(slideXml).length + opIdx;
      const altEsc = escapeXmlText(op.alt || path.basename(op.resolvedImageAbsPath));

      const picXml =
        `<p:pic>` +
        `<p:nvPicPr><p:cNvPr id="${picId}" name="${altEsc}" descr="${altEsc}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>` +
        `<p:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
        `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
        `</p:pic>`;

      slideXml = appendNodeToSlideSpTree(slideXml, picXml);
      zip.updateFile(targetSlide.slidePath, Buffer.from(slideXml, "utf8"));
      appliedSummaries.push(`added image to slide ${op.slideIndex}`);
      continue;
    }

    if (op.type === "set_slide_background") {
      const slides = resolvePresentationSlides(zip);
      if (op.slideIndex < 1 || op.slideIndex > slides.length) {
        throw new Error(`Slide index ${op.slideIndex} out of range (1..${slides.length}).`);
      }
      const targetSlide = slides[op.slideIndex - 1];
      let slideXml = readZipEntryText(zip, targetSlide.slidePath);
      if (!slideXml) throw new Error(`Missing slide XML: ${targetSlide.slidePath}`);
      const bgXml = buildPptxBgXml(op.backgroundColor);
      if (!bgXml) throw new Error(`Invalid background color "${op.backgroundColor}".`);

      slideXml = slideXml.replace(/<p:bg\b[^>]*?(?:\/>|>[\s\S]*?<\/p:bg>)/g, "");
      const cSldIdx = slideXml.indexOf("<p:cSld");
      const cSldGt = slideXml.indexOf(">", cSldIdx);
      slideXml = slideXml.slice(0, cSldGt + 1) + bgXml + slideXml.slice(cSldGt + 1);
      zip.updateFile(targetSlide.slidePath, Buffer.from(slideXml, "utf8"));
      appliedSummaries.push(`set background on slide ${op.slideIndex}`);
      continue;
    }

    if (op.type === "replace_text") {
      const slides = resolvePresentationSlides(zip);
      const targets =
        op.slideIndex !== undefined
          ? (() => {
              if (op.slideIndex < 1 || op.slideIndex > slides.length) {
                throw new Error(`Slide index ${op.slideIndex} out of range (1..${slides.length}).`);
              }
              return [slides[op.slideIndex - 1]];
            })()
          : slides;

      const replaceAll = op.all ?? true;
      let totalHits = 0;

      for (const targetSlide of targets) {
        let slideXml = readZipEntryText(zip, targetSlide.slidePath);
        if (!slideXml) continue;
        const pSpans = findBalancedElementSpans(slideXml, "a:p");
        let slideModified = false;

        for (let i = pSpans.length - 1; i >= 0; i--) {
          const span = pSpans[i];
          const res = replaceTextAcrossRuns(
            slideXml.slice(span.start, span.end),
            "a:t",
            op.search,
            op.replace,
            replaceAll,
          );
          if (res.replacements > 0) {
            slideXml = slideXml.slice(0, span.start) + res.xml + slideXml.slice(span.end);
            totalHits += res.replacements;
            slideModified = true;
            if (!replaceAll) break;
          }
        }
        if (slideModified) {
          zip.updateFile(targetSlide.slidePath, Buffer.from(slideXml, "utf8"));
          if (!replaceAll) break;
        }
      }
      appliedSummaries.push(`replaced "${op.search}" (${totalHits} match${totalHits === 1 ? "" : "es"})`);
      continue;
    }

    if (op.type === "set_notes") {
      const slides = resolvePresentationSlides(zip);
      if (op.slideIndex < 1 || op.slideIndex > slides.length) {
        throw new Error(`Slide index ${op.slideIndex} out of range (1..${slides.length}).`);
      }
      await applySetNotesToSlide(zip, slides[op.slideIndex - 1].slidePath, op.notes);
      appliedSummaries.push(`updated notes on slide ${op.slideIndex}`);
      continue;
    }

    if (op.type === "delete_slide") {
      const presXml = readZipEntryText(zip, "ppt/presentation.xml")!;
      const lstSpans = findBalancedElementSpans(presXml, "p:sldIdLst");
      if (lstSpans.length === 0) throw new Error("Presentation has no slides.");
      const lst = lstSpans[0];
      const sldIds = findBalancedElementSpans(presXml, "p:sldId", lst.start, lst.end);
      if (sldIds.length <= 1) {
        throw new Error("Cannot delete the only remaining slide in a presentation.");
      }
      if (op.slideIndex < 1 || op.slideIndex > sldIds.length) {
        throw new Error(`Slide index ${op.slideIndex} out of range (1..${sldIds.length}).`);
      }
      const victim = sldIds[op.slideIndex - 1];
      const nextPresXml = presXml.slice(0, victim.start) + presXml.slice(victim.end);
      zip.updateFile("ppt/presentation.xml", Buffer.from(nextPresXml, "utf8"));
      appliedSummaries.push(`deleted slide ${op.slideIndex}`);
      continue;
    }

    if (op.type === "reorder_slide") {
      const presXml = readZipEntryText(zip, "ppt/presentation.xml")!;
      const lstSpans = findBalancedElementSpans(presXml, "p:sldIdLst");
      if (lstSpans.length === 0) throw new Error("Presentation has no slides.");
      const lst = lstSpans[0];
      const sldIds = findBalancedElementSpans(presXml, "p:sldId", lst.start, lst.end);
      if (
        op.fromIndex < 1 ||
        op.fromIndex > sldIds.length ||
        op.toIndex < 1 ||
        op.toIndex > sldIds.length
      ) {
        throw new Error(
          `Slide indices (${op.fromIndex}, ${op.toIndex}) out of range (1..${sldIds.length}).`,
        );
      }
      if (op.fromIndex !== op.toIndex) {
        const items = sldIds.map((s) => presXml.slice(s.start, s.end));
        const [moved] = items.splice(op.fromIndex - 1, 1);
        items.splice(op.toIndex - 1, 0, moved);
        const nextPresXml =
          presXml.slice(0, lst.start) + `<p:sldIdLst>${items.join("")}</p:sldIdLst>` + presXml.slice(lst.end);
        zip.updateFile("ppt/presentation.xml", Buffer.from(nextPresXml, "utf8"));
      }
      appliedSummaries.push(`moved slide ${op.fromIndex} to ${op.toIndex}`);
    }
  }

  const outBuf = zip.toBuffer();
  await fs.writeFile(absPath, outBuf);
  notifyOfficeFileMutated(absPath);
  const verified = parsePptxBuffer(outBuf);
  try {
    const st = await fs.stat(absPath);
    realViewCache.set(absPath, st.mtimeMs, st.size, verified, estimateOfficeViewBytes(verified, st.size));
  } catch {
    /* ignore cache priming error */
  }
  const actionPrefix = createdNew ? "Created .pptx" : "Updated .pptx";

  return {
    ok: true,
    path: absPath,
    summary: `${actionPrefix}: ${appliedSummaries.join("; ")}`,
    slideCount: verified.slides.length,
  };
}

async function applySetNotesToSlide(zip: AdmZip, slidePath: string, notesText: string): Promise<void> {
  const slideRelsPath = getPartRelsPath(slidePath);
  const rels = parseRelationships(zip, slideRelsPath);
  let notesPath: string | null = null;
  for (const rel of rels.values()) {
    if (rel.type.includes("/notesSlide")) {
      notesPath = resolveZipTarget(slidePath, rel.target);
      break;
    }
  }

  if (notesPath && zip.getEntry(notesPath)) {
    const existingNotesXml = readZipEntryText(zip, notesPath)!;
    const spSpans = findBalancedElementSpans(existingNotesXml, "p:sp");
    let updated = false;
    for (const sp of spSpans) {
      const slice = existingNotesXml.slice(sp.start, sp.end);
      if (slice.includes('type="body"') || !slice.includes('type="sldImg"')) {
        const paragraphs = String(notesText ?? "")
          .split(/\r?\n/)
          .map((line) => `<a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>${escapeXmlText(line)}</a:t></a:r></a:p>`)
          .join("");
        const nextSp = updateTxBodyParagraphs(slice, paragraphs || `<a:p><a:endParaRPr lang="en-US"/></a:p>`);
        if (nextSp !== slice) {
          zip.updateFile(
            notesPath,
            Buffer.from(
              existingNotesXml.slice(0, sp.start) + nextSp + existingNotesXml.slice(sp.end),
              "utf8",
            ),
          );
          updated = true;
          break;
        }
      }
    }
    if (!updated) {
      zip.updateFile(notesPath, Buffer.from(buildPptxNotesXml(notesText), "utf8"));
    }
    return;
  }

  const nextNotesNum = nextNumericSlideNumber(zip, /^ppt\/notesSlides\/notesSlide(\d+)\.xml$/i);
  const newNotesPath = `ppt/notesSlides/notesSlide${nextNotesNum}.xml`;
  zip.addFile(newNotesPath, Buffer.from(buildPptxNotesXml(notesText), "utf8"));

  const slideName = slidePath.split("/").pop()!;
  const notesRelsPath = `ppt/notesSlides/_rels/notesSlide${nextNotesNum}.xml.rels`;
  const notesRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/${escapeXmlText(slideName)}"/>` +
    `</Relationships>`;
  zip.addFile(notesRelsPath, Buffer.from(notesRelsXml, "utf8"));

  const existingSlideRels =
    readZipEntryText(zip, slideRelsPath) ??
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
  const { xml: nextSlideRelsXml } = upsertRelationship(
    existingSlideRels,
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide",
    `../notesSlides/notesSlide${nextNotesNum}.xml`,
  );
  zip.addFile(slideRelsPath, Buffer.from(nextSlideRelsXml, "utf8"));

  ensureContentTypesOverride(
    zip,
    `/${newNotesPath}`,
    "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml",
  );
}

export { DEFAULT_THEME_COLORS, MAX_MEDIA_COUNT, MAX_XML_ENTRY_BYTES };
