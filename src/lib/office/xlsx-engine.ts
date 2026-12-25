import path from "path";
import fs from "fs/promises";
import { existsSync } from "fs";
import crypto from "crypto";
import AdmZip from "adm-zip";
import type { OfficeChartModel, OfficeChartSeries } from "./chart-model";
import {
  DEFAULT_THEME_COLORS,
  EMU_PER_PIXEL,
  MAX_MEDIA_COUNT,
  MAX_XML_ENTRY_BYTES,
  MediaLoaderState,
  XmlNode,
  applyExcelTint,
  attrVal,
  childElements,
  collectDescendants,
  ensureContentTypesDefault,
  ensureContentTypesOverride,
  escapeXmlText,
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
  resolveZipTarget,
  sanitizeExternalHref,
  upsertRelationship,
} from "./xml-utils";

export const MAX_SHEETS = 50;
export const MAX_ROWS_PER_SHEET = 5000;
export const MAX_COLS_PER_SHEET = 100;

export interface XlsxCellStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  fontFamily?: string;
  fontSizePt?: number;
  color?: string;
  fillColor?: string;
  horizontalAlign?: "left" | "center" | "right";
  verticalAlign?: "top" | "middle" | "bottom";
  wrapText?: boolean;
  numFmt?: string;
  borders?: {
    top?: string;
    right?: string;
    bottom?: string;
    left?: string;
  };
}

export interface XlsxCellView {
  row: number;
  col: number;
  ref: string;
  raw: string | number | boolean | null;
  valueType: "string" | "number" | "boolean" | "formula" | "error" | "date" | "empty";
  formula?: string;
  evaluatedValue?: string | number | boolean | null;
  formattedValue: string;
  style?: XlsxCellStyle;
  hyperlink?: string;
}

export interface XlsxMergeRange {
  ref: string;
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

export interface XlsxChartSeriesView extends OfficeChartSeries {
  formula?: string;
  catFormula?: string;
}

export interface XlsxChartView extends Omit<OfficeChartModel, "series"> {
  fromCell?: string;
  toCell?: string;
  fromOffsetXPx?: number;
  fromOffsetYPx?: number;
  toOffsetXPx?: number;
  toOffsetYPx?: number;
  offsetXPx?: number;
  offsetYPx?: number;
  widthPx?: number;
  heightPx?: number;
  series: XlsxChartSeriesView[];
}

export interface XlsxImageView {
  fromCell?: string;
  toCell?: string;
  fromOffsetXPx?: number;
  fromOffsetYPx?: number;
  toOffsetXPx?: number;
  toOffsetYPx?: number;
  offsetXPx?: number;
  offsetYPx?: number;
  alt?: string;
  widthPx?: number;
  heightPx?: number;
  dataUri?: string;
}

export interface XlsxSheetWindow {
  rowStart: number;
  rowEnd: number;
  totalRows: number;
  hasMore: boolean;
  deferred?: boolean;
}

export interface XlsxSheetView {
  name: string;
  index: number;
  state: "visible" | "hidden" | "veryHidden";
  rowCount: number;
  colCount: number;
  formulaCount: number;
  showGridLines: boolean;
  frozenRows: number;
  frozenCols: number;
  tabColor?: string;
  autoFilterRef?: string;
  headerText?: string;
  footerText?: string;
  colWidthsPx: Record<number, number>;
  rowHeightsPx: Record<number, number>;
  hiddenRows: number[];
  merges: XlsxMergeRange[];
  cells: XlsxCellView[];
  window?: XlsxSheetWindow;
  charts?: XlsxChartView[];
  images?: XlsxImageView[];
}

export interface RealXlsxView {
  kind: "xlsx";
  format: "xlsx" | "xlsm" | "csv" | "tsv";
  title?: string;
  author?: string;
  activeSheetIndex: number;
  sheets: XlsxSheetView[];
  truncated?: boolean;
}

export type XlsxBorderStyle = "thin" | "medium" | "thick" | "dashed" | "dotted" | "double";

export interface XlsxApplyStyleSpec {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  fontFamily?: string;
  fontSizePt?: number;
  color?: string;
  textColor?: string;
  fontColor?: string;
  fillColor?: string;
  backgroundColor?: string;
  bgColor?: string;
  fill?: string;
  horizontalAlign?: "left" | "center" | "right";
  verticalAlign?: "top" | "middle" | "bottom";
  wrapText?: boolean;
  numFmt?: string;
  numberFormat?: string;
  format?: string;
  borderAll?: boolean;
  borderOutline?: boolean;
  borderBottom?: boolean;
  borderTop?: boolean;
  borderLeft?: boolean;
  borderRight?: boolean;
  borderStyle?: XlsxBorderStyle;
  borderColor?: string;
  borders?: {
    top?: string | boolean;
    right?: string | boolean;
    bottom?: string | boolean;
    left?: string | boolean;
    all?: string | boolean;
    style?: XlsxBorderStyle;
    color?: string;
  };
}

export interface XlsxChartSeriesInput {
  name?: string;
  valuesRange: string;
  categoriesRange?: string;
  color?: string;
  showMarkers?: boolean;
}

export type XlsxEditOperation =
  | { type: "add_sheet"; name: string; index?: number }
  | { type: "rename_sheet"; sheet: string; newName: string }
  | { type: "delete_sheet"; sheet: string }
  | { type: "duplicate_sheet"; sourceSheet: string; newName: string }
  | { type: "reorder_sheet"; sheet: string; toIndex: number }
  | {
      type: "set_cells";
      sheet?: string;
      cells?: Record<string, string | number | boolean | null>;
      startCell?: string;
      values?: Array<Array<string | number | boolean | null>>;
    }
  | {
      type: "apply_style";
      sheet?: string;
      range: string;
      style: XlsxApplyStyleSpec;
    }
  | { type: "merge_cells"; sheet?: string; range: string }
  | { type: "unmerge_cells"; sheet?: string; range: string }
  | {
      type: "set_column_widths";
      sheet?: string;
      widths: Record<string, number>;
    }
  | {
      type: "auto_fit_columns";
      sheet?: string;
      minWidth?: number;
      maxWidth?: number;
      padding?: number;
    }
  | {
      type: "set_row_heights";
      sheet?: string;
      heights: Record<string, number>;
    }
  | {
      type: "set_sheet_view";
      sheet?: string;
      freezeRows?: number;
      freezeCols?: number;
      showGridLines?: boolean;
      tabColor?: string;
      setActiveSheet?: boolean;
    }
  | { type: "insert_rows"; sheet?: string; rowIndex: number; count?: number }
  | { type: "delete_rows"; sheet?: string; rowIndex: number; count?: number }
  | {
      type: "insert_columns";
      sheet?: string;
      column: string | number;
      count?: number;
    }
  | {
      type: "delete_columns";
      sheet?: string;
      column: string | number;
      count?: number;
    }
  | {
      type: "sort_range";
      sheet?: string;
      range: string;
      byColumn: string | number;
      order?: "asc" | "desc";
      hasHeader?: boolean;
    }
  | { type: "set_auto_filter"; sheet?: string; range: string | null }
  | {
      type: "replace_text";
      sheet?: string;
      search: string;
      replace: string;
      includeFormulas?: boolean;
      all?: boolean;
    }
  | {
      type: "clear_range";
      sheet?: string;
      range: string;
      clearStyles?: boolean;
    }
  | {
      type: "import_csv";
      sheet?: string;
      csvText: string;
      startCell?: string;
      delimiter?: string;
      autoFit?: boolean;
    }
  | {
      type: "add_chart";
      sheet?: string;
      chartType: "bar" | "col" | "line" | "scatter" | "pie";
      title?: string;
      fromCell: string;
      toCell?: string;
      categoriesRange?: string;
      series: XlsxChartSeriesInput[];
      xAxisTitle?: string;
      yAxisTitle?: string;
      logX?: boolean;
      logY?: boolean;
    }
  | {
      type: "add_image";
      sheet?: string;
      resolvedImageAbsPath: string;
      fromCell: string;
      toCell?: string;
      widthPx?: number;
      heightPx?: number;
      alt?: string;
    };

export interface XlsxEditResult {
  ok: true;
  path: string;
  summary: string;
  sheetCount: number;
  sheets: Array<{
    name: string;
    rowCount: number;
    colCount: number;
    formulaCount: number;
  }>;
}

// ---------------------------------------------------------------------------
// Palette & Built-in Formats
// ---------------------------------------------------------------------------

const INDEXED_EXCEL_COLORS: Record<number, string> = {
  0: "#000000",
  1: "#FFFFFF",
  2: "#FF0000",
  3: "#00FF00",
  4: "#0000FF",
  5: "#FFFF00",
  6: "#FF00FF",
  7: "#00FFFF",
  8: "#000000",
  9: "#FFFFFF",
  10: "#FF0000",
  11: "#00FF00",
  12: "#0000FF",
  13: "#FFFF00",
  14: "#FF00FF",
  15: "#00FFFF",
  16: "#800000",
  17: "#008000",
  18: "#000080",
  19: "#808000",
  20: "#800080",
  21: "#008080",
  22: "#C0C0C0",
  23: "#808080",
  24: "#9999FF",
  25: "#993366",
  26: "#FFFFCC",
  27: "#CCFFFF",
  28: "#660066",
  29: "#FF8080",
  30: "#0066CC",
  31: "#CCCCFF",
  32: "#000080",
  33: "#FF00FF",
  34: "#FFFF00",
  35: "#00FFFF",
  36: "#800080",
  37: "#800000",
  38: "#008080",
  39: "#0000FF",
  40: "#00CCFF",
  41: "#CCFFFF",
  42: "#CCFFCC",
  43: "#FFFF99",
  44: "#99CCFF",
  45: "#FF99CC",
  46: "#CC99FF",
  47: "#FFCC99",
  48: "#3366FF",
  49: "#33CCCC",
  50: "#99CC00",
  51: "#FFCC00",
  52: "#FF9900",
  53: "#FF6600",
  54: "#666699",
  55: "#969696",
  56: "#003366",
  57: "#339966",
  58: "#003300",
  59: "#333300",
  60: "#993300",
  61: "#993366",
  62: "#333399",
  63: "#333333",
};

const EXCEL_THEME_SLOT_ORDER = [
  "lt1",
  "dk1",
  "lt2",
  "dk2",
  "accent1",
  "accent2",
  "accent3",
  "accent4",
  "accent5",
  "accent6",
  "hlink",
  "folHlink",
];

const BUILTIN_NUM_FMTS: Record<number, string> = {
  0: "General",
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  5: "$#,##0;($#,##0)",
  6: "$#,##0;[Red]($#,##0)",
  7: "$#,##0.00;($#,##0.00)",
  8: "$#,##0.00;[Red]($#,##0.00)",
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  12: "# ?/?",
  13: "# ??/??",
  14: "yyyy-mm-dd",
  15: "d-mmm-yy",
  16: "d-mmm",
  17: "mmm-yy",
  18: "h:mm AM/PM",
  19: "h:mm:ss AM/PM",
  20: "h:mm",
  21: "h:mm:ss",
  22: "yyyy-mm-dd hh:mm",
  37: "#,##0 ;(#,##0)",
  38: "#,##0 ;[Red](#,##0)",
  39: "#,##0.00;(#,##0.00)",
  40: "#,##0.00;[Red](#,##0.00)",
  41: "#,##0 ;(#,##0)",
  42: "$#,##0 ;($#,##0)",
  43: "#,##0.00;(#,##0.00)",
  44: "$#,##0.00",
  45: "mm:ss",
  46: "[h]:mm:ss",
  47: "mmss.0",
  48: "##0.0E+0",
  49: "@",
};

const NUM_FMT_ALIASES: Record<string, string> = {
  currency: "$#,##0.00",
  currency_eur: "€#,##0.00",
  percent: "0.0%",
  integer: "#,##0",
  decimal: "#,##0.00",
  date: "yyyy-mm-dd",
};

export function resolveNumFmtAlias(numFmt: string | undefined): string | undefined {
  if (!numFmt) return undefined;
  const trimmed = numFmt.trim();
  if (!trimmed) return undefined;
  return NUM_FMT_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

// ---------------------------------------------------------------------------
// Cell Reference & Range Helpers
// ---------------------------------------------------------------------------

const COL_LETTERS_CACHE_LIMIT = 1024;
const COL_LETTERS_CACHE: string[] = [""];
for (let c = 1; c <= COL_LETTERS_CACHE_LIMIT; c++) {
  let n = c;
  let res = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    res = String.fromCharCode(65 + rem) + res;
    n = Math.floor((n - 1) / 26);
  }
  COL_LETTERS_CACHE.push(res);
}

export function colIndexToLetters(col: number): string {
  const idx = Math.floor(col);
  if (idx >= 1 && idx <= COL_LETTERS_CACHE_LIMIT) {
    return COL_LETTERS_CACHE[idx];
  }
  let n = Math.max(1, idx);
  let res = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    res = String.fromCharCode(65 + rem) + res;
    n = Math.floor((n - 1) / 26);
  }
  return res;
}

export function colLettersToIndex(letters: string): number {
  const clean = letters.trim().toUpperCase().replace(/\$/g, "");
  if (!/^[A-Z]+$/.test(clean)) return 0;
  let col = 0;
  for (let i = 0; i < clean.length; i++) {
    col = col * 26 + (clean.charCodeAt(i) - 64);
  }
  return col;
}

export function parseCellRef(ref: string): {
  row: number;
  col: number;
  absCol: boolean;
  absRow: boolean;
} | null {
  const len = ref.length;
  let i = 0;
  while (i < len && ref.charCodeAt(i) <= 32) i++;
  let end = len;
  while (end > i && ref.charCodeAt(end - 1) <= 32) end--;
  if (i >= end) return null;

  let absCol = false;
  if (ref.charCodeAt(i) === 36) {
    absCol = true;
    i++;
  }
  let col = 0;
  let letterCount = 0;
  while (i < end && letterCount < 3) {
    const code = ref.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      col = col * 26 + (code - 64);
      letterCount++;
      i++;
    } else if (code >= 97 && code <= 122) {
      col = col * 26 + (code - 96);
      letterCount++;
      i++;
    } else {
      break;
    }
  }
  if (letterCount === 0 || col < 1) return null;

  let absRow = false;
  if (i < end && ref.charCodeAt(i) === 36) {
    absRow = true;
    i++;
  }
  let row = 0;
  let digitCount = 0;
  while (i < end && digitCount < 7) {
    const code = ref.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      row = row * 10 + (code - 48);
      digitCount++;
      i++;
    } else {
      return null;
    }
  }
  if (i !== end || digitCount === 0 || row < 1) return null;

  return { row, col, absCol, absRow };
}

export function formatCellRef(row: number, col: number): string {
  return `${colIndexToLetters(col)}${row}`;
}

export function parseRangeRef(range: string): XlsxMergeRange | null {
  const clean = range.trim();
  const parts = clean.split(":");
  if (parts.length === 1) {
    const c = parseCellRef(parts[0]);
    if (!c) return null;
    const norm = formatCellRef(c.row, c.col);
    return { ref: norm, startRow: c.row, startCol: c.col, endRow: c.row, endCol: c.col };
  }
  if (parts.length === 2) {
    const a = parseCellRef(parts[0]);
    const b = parseCellRef(parts[1]);
    if (!a || !b) return null;
    const startRow = Math.min(a.row, b.row);
    const endRow = Math.max(a.row, b.row);
    const startCol = Math.min(a.col, b.col);
    const endCol = Math.max(a.col, b.col);
    return {
      ref: `${formatCellRef(startRow, startCol)}:${formatCellRef(endRow, endCol)}`,
      startRow,
      startCol,
      endRow,
      endCol,
    };
  }
  return null;
}

function parseColSpec(spec: string | number): number {
  if (typeof spec === "number") return Math.max(1, Math.floor(spec));
  const trimmed = String(spec).trim();
  if (/^\d+$/.test(trimmed)) return Math.max(1, Number.parseInt(trimmed, 10));
  const idx = colLettersToIndex(trimmed);
  if (idx < 1) throw new Error(`Invalid column specification: "${spec}"`);
  return idx;
}

// ---------------------------------------------------------------------------
// Excel Date & Number Formatting
// ---------------------------------------------------------------------------

function stripFmtLiteralsAndCodes(numFmt: string): string {
  return numFmt
    .replace(/"[^"]*"/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\\./g, "");
}

const DATE_FMT_CACHE = new Map<string, boolean>();

export function isDateNumFmt(numFmt: string | undefined): boolean {
  if (!numFmt) return false;
  const cached = DATE_FMT_CACHE.get(numFmt);
  if (cached !== undefined) return cached;
  const firstSection = numFmt.split(";")[0] ?? numFmt;
  const stripped = stripFmtLiteralsAndCodes(firstSection);
  let isDate = false;
  if (stripped.toLowerCase() !== "general") {
    if (/[#0?%]/.test(stripped) && !/[yd]/i.test(stripped) && !/mm/i.test(stripped) && !/:/.test(stripped)) {
      isDate = false;
    } else {
      isDate = /(?:y{2,4}|d{1,4}|h{1,2}|s{1,2}|mm(?:[-/.\s]|$)|(?:^|[-/.\s])m{1,5}(?:[-/.\s]|$))/i.test(
        stripped,
      );
    }
  }
  if (DATE_FMT_CACHE.size >= 512) DATE_FMT_CACHE.clear();
  DATE_FMT_CACHE.set(numFmt, isDate);
  return isDate;
}

export function excelSerialToDate(serial: number, date1904 = false): Date {
  const wholeDays = Math.floor(serial);
  const frac = serial - wholeDays;
  if (date1904) {
    return new Date(Date.UTC(1904, 0, 1) + wholeDays * 86_400_000 + Math.round(frac * 86_400_000));
  }
  // Excel 1900 system has a bogus leap day at serial 60 (1900-02-29)
  const baseMs =
    wholeDays >= 60 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31);
  return new Date(baseMs + wholeDays * 86_400_000 + Math.round(frac * 86_400_000));
}

export function dateToExcelSerial(d: Date): number {
  const utc = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    d.getUTCHours(),
    d.getUTCMinutes(),
    d.getUTCSeconds(),
  );
  const diff = (utc - Date.UTC(1899, 11, 30)) / 86_400_000;
  return diff >= 60 ? diff : diff - 1;
}

const SHORT_MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
const FULL_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const SHORT_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const FULL_WEEKDAYS = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

function formatExcelDate(serial: number, fmtRaw: string, date1904 = false): string {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return String(serial);
  const d = excelSerialToDate(serial, date1904);
  const yr = d.getUTCFullYear();
  const mo = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const dow = d.getUTCDay();
  const hr24 = d.getUTCHours();
  const min = d.getUTCMinutes();
  const sec = d.getUTCSeconds();

  const hasElapsedHours = /\[h{1,2}\]/i.test(fmtRaw);
  const fmt = fmtRaw
    .replace(/\[(h{1,2})\]/gi, "$1")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/"([^"]*)"/g, "$1")
    .trim();

  const hasAmPm = /AM\/PM|A\/P/i.test(fmt);
  const hr = hasElapsedHours ? Math.floor(serial * 24) : hasAmPm ? hr24 % 12 || 12 : hr24;
  const ampm = hr24 >= 12 ? "PM" : "AM";

  // Detect whether m/mm means minute (immediately after h or before s) vs month
  let out = "";
  let i = 0;
  while (i < fmt.length) {
    if (fmt[i] === "\\") {
      if (i + 1 < fmt.length) out += fmt[i + 1];
      i += 2;
      continue;
    }
    const rest = fmt.slice(i);
    if (/^AM\/PM/i.test(rest)) {
      out += ampm;
      i += 5;
      continue;
    }
    if (/^A\/P/i.test(rest)) {
      out += ampm[0];
      i += 3;
      continue;
    }
    const ch = fmt[i];
    const lower = ch.toLowerCase();
    if (lower === "y" || lower === "m" || lower === "d" || lower === "h" || lower === "s") {
      let run = 1;
      while (i + run < fmt.length && fmt[i + run].toLowerCase() === lower) {
        run++;
      }
      if (lower === "y") {
        out += run <= 2 ? String(yr).slice(-2) : String(yr).padStart(4, "0");
      } else if (lower === "d") {
        if (run === 3) out += SHORT_WEEKDAYS[dow];
        else if (run >= 4) out += FULL_WEEKDAYS[dow];
        else out += run === 1 ? String(day) : String(day).padStart(2, "0");
      } else if (lower === "h") {
        out += run === 1 ? String(hr) : String(hr).padStart(2, "0");
      } else if (lower === "s") {
        out += run === 1 ? String(sec) : String(sec).padStart(2, "0");
      } else if (lower === "m") {
        const before = fmt.slice(0, i).toLowerCase();
        const after = fmt.slice(i + run).toLowerCase();
        const isMinute =
          /h:?\s*$/.test(before) || /^\s*:?s/.test(after);
        if (isMinute) {
          out += run === 1 ? String(min) : String(min).padStart(2, "0");
        } else if (run === 1) {
          out += String(mo);
        } else if (run === 2) {
          out += String(mo).padStart(2, "0");
        } else if (run === 3) {
          out += SHORT_MONTHS[mo - 1];
        } else {
          out += FULL_MONTHS[mo - 1];
        }
      }
      i += run;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function addGroupingCommas(intStr: string): string {
  return intStr.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

interface ParsedSectionFmt {
  activeFmt: string;
  isDate: boolean;
  isSci: boolean;
  sciDecimals: number;
  isPercent: boolean;
  maxDecimals: number;
  minDecimals: number;
  hasComma: boolean;
  currencyPrefix: string;
  unitSuffix: string;
  wrapsParens: boolean;
  hasExplicitMinus: boolean;
}

const SECTION_FMT_CACHE = new Map<string, ParsedSectionFmt>();

function getParsedSectionFmt(activeFmt: string, useAbsForNeg: boolean): ParsedSectionFmt {
  const key = `${useAbsForNeg ? "1" : "0"}:${activeFmt}`;
  const cached = SECTION_FMT_CACHE.get(key);
  if (cached) return cached;

  const isDate = isDateNumFmt(activeFmt);
  let isSci = false;
  let sciDecimals = 2;
  let isPercent = false;
  let maxDecimals = 0;
  let minDecimals = 0;
  let hasComma = false;
  let currencyPrefix = "";
  let unitSuffix = "";
  let wrapsParens = false;
  let hasExplicitMinus = false;

  if (!isDate) {
    const clean = stripFmtLiteralsAndCodes(activeFmt);
    if (/E\+/i.test(activeFmt)) {
      isSci = true;
      const dotMatch = /\.([0#]+)/.exec(clean);
      sciDecimals = dotMatch ? dotMatch[1].length : 2;
    } else {
      isPercent = clean.includes("%");
      const decMatch = /\.([0#]+)/.exec(clean);
      const decPattern = decMatch ? decMatch[1] : "";
      maxDecimals = decPattern.length;
      for (let i = 0; i < decPattern.length; i++) {
        if (decPattern[i] === "0") minDecimals++;
      }
      hasComma = clean.includes(",");
      const currencyMatch = /([$€£¥])/.exec(activeFmt);
      currencyPrefix = currencyMatch ? currencyMatch[1] : "";
      const suffixMatch = /[0#]\s*"([^"]+)"\s*$/.exec(activeFmt);
      unitSuffix = suffixMatch ? suffixMatch[1] : "";
      wrapsParens = useAbsForNeg && activeFmt.includes("(");
      hasExplicitMinus = useAbsForNeg && activeFmt.includes("-");
    }
  }

  const parsed: ParsedSectionFmt = {
    activeFmt,
    isDate,
    isSci,
    sciDecimals,
    isPercent,
    maxDecimals,
    minDecimals,
    hasComma,
    currencyPrefix,
    unitSuffix,
    wrapsParens,
    hasExplicitMinus,
  };
  if (SECTION_FMT_CACHE.size >= 512) SECTION_FMT_CACHE.clear();
  SECTION_FMT_CACHE.set(key, parsed);
  return parsed;
}

export function formatExcelValue(
  val: string | number | boolean | null | undefined,
  numFmt?: string,
  date1904 = false,
): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
  if (typeof val === "string") return val;
  if (!Number.isFinite(val)) return String(val);

  const fmt = resolveNumFmtAlias(numFmt);
  if (!fmt || fmt === "General" || fmt === "general" || fmt === "@") {
    return Number.isInteger(val) ? String(val) : String(Number(val.toPrecision(12)));
  }

  // Pick section based on sign if multiple `;` sections exist
  let activeFmt = fmt;
  let useAbsForNeg = false;
  if (fmt.includes(";")) {
    const sections = fmt.split(";");
    activeFmt = sections[0] ?? fmt;
    if (val < 0 && sections.length >= 2 && sections[1]) {
      activeFmt = sections[1];
      useAbsForNeg = true;
    } else if (val === 0 && sections.length >= 3 && sections[2]) {
      activeFmt = sections[2];
    }
  }

  const spec = getParsedSectionFmt(activeFmt, useAbsForNeg);
  if (spec.isDate) {
    return formatExcelDate(val, activeFmt, date1904);
  }

  // Literal-only section (e.g. accounting zero section `_(* "-"??_)`)
  if (!/[#0?E+]/i.test(stripFmtLiteralsAndCodes(activeFmt))) {
    const lit = activeFmt.match(/"([^"]*)"/);
    if (lit) return lit[1];
  }

  if (spec.isSci) {
    return val.toExponential(spec.sciDecimals).replace(/e\+?(-?\d+)$/i, (_, exp) => {
      const n = Number(exp);
      return `E${n >= 0 ? "+" : "-"}${String(Math.abs(n)).padStart(2, "0")}`;
    });
  }

  const scaled = (useAbsForNeg ? Math.abs(val) : val) * (spec.isPercent ? 100 : 1);
  const fixed = Math.abs(scaled).toFixed(spec.maxDecimals);
  const dotIdx = fixed.indexOf(".");
  const intPart = dotIdx >= 0 ? fixed.slice(0, dotIdx) : fixed;
  let fracPart = dotIdx >= 0 ? fixed.slice(dotIdx + 1) : undefined;
  if (fracPart !== undefined && spec.maxDecimals > spec.minDecimals) {
    let end = fracPart.length;
    while (end > spec.minDecimals && fracPart.charCodeAt(end - 1) === 48) {
      end--;
    }
    fracPart = end === fracPart.length ? fracPart : fracPart.slice(0, end);
  }
  const formattedInt = spec.hasComma ? addGroupingCommas(intPart) : intPart;
  const numStr = fracPart && fracPart.length > 0 ? `${formattedInt}.${fracPart}` : formattedInt;

  const pctSuffix = spec.isPercent ? "%" : spec.unitSuffix;
  if (val < 0 && spec.wrapsParens) {
    return `(${spec.currencyPrefix}${numStr}${pctSuffix})`;
  }
  const sign = val < 0 && (!useAbsForNeg || spec.hasExplicitMinus) ? "-" : "";
  return `${sign}${spec.currencyPrefix}${numStr}${pctSuffix}`;
}

// ---------------------------------------------------------------------------
// SpreadsheetML Style & Theme Parsing
// ---------------------------------------------------------------------------

function resolveSpreadsheetColor(
  colorNode: XmlNode | undefined,
  themeColors: Record<string, string>,
): string | undefined {
  if (!colorNode) return undefined;
  const auto = attrVal(colorNode, "auto");
  if (auto === "1" || auto === "true") return undefined;

  let baseHex: string | undefined;
  const rgb = attrVal(colorNode, "rgb");
  if (rgb) {
    baseHex = normalizeHex6(rgb);
  }
  if (!baseHex) {
    const themeIdx = numAttr(colorNode, "theme");
    if (themeIdx !== undefined) {
      const key = EXCEL_THEME_SLOT_ORDER[themeIdx];
      if (key && themeColors[key]) {
        baseHex = `#${themeColors[key]}`;
      }
    }
  }
  if (!baseHex) {
    const indexed = numAttr(colorNode, "indexed");
    if (indexed !== undefined && INDEXED_EXCEL_COLORS[indexed]) {
      baseHex = INDEXED_EXCEL_COLORS[indexed];
    }
  }
  if (!baseHex) return undefined;

  const tint = numAttr(colorNode, "tint");
  if (tint !== undefined && tint !== 0) {
    return applyExcelTint(baseHex, tint);
  }
  return baseHex;
}

function parseExcelBorderSide(
  sideNode: XmlNode | undefined,
  themeColors: Record<string, string>,
): string | undefined {
  if (!sideNode) return undefined;
  const style = attrVal(sideNode, "style");
  if (!style || style === "none") return undefined;
  const color =
    resolveSpreadsheetColor(firstChild(sideNode, "color"), themeColors) || "#CBD5E1";
  const width =
    style === "thick" ? "3px" : style === "medium" ? "2px" : "1px";
  const lineStyle =
    style === "dashed" || style === "dashDot"
      ? "dashed"
      : style === "dotted"
      ? "dotted"
      : style === "double"
      ? "double"
      : "solid";
  return `${width} ${lineStyle} ${color}`;
}

interface ParsedStylesTable {
  cellStyles: XlsxCellStyle[];
  isDateStyle: boolean[];
  hasStyle: boolean[];
}

function parseSpreadsheetStyles(
  zip: AdmZip,
  themeColors: Record<string, string>,
): ParsedStylesTable {
  const xml = readZipEntryText(zip, "xl/styles.xml");
  if (!xml) return { cellStyles: [], isDateStyle: [], hasStyle: [] };
  const doc = parseXml(xml);
  if (!doc) return { cellStyles: [], isDateStyle: [], hasStyle: [] };

  const numFmtsMap = new Map<number, string>();
  const numFmtsNode = firstChild(doc, "numFmts");
  for (const nf of childElements(numFmtsNode, "numFmt")) {
    const id = numAttr(nf, "numFmtId");
    const code = attrVal(nf, "formatCode");
    if (id !== undefined && code) numFmtsMap.set(id, code);
  }

  const fonts: Array<Partial<XlsxCellStyle>> = [];
  for (const f of childElements(firstChild(doc, "fonts"), "font")) {
    const b = firstChild(f, "b");
    const i = firstChild(f, "i");
    const u = firstChild(f, "u");
    const strike = firstChild(f, "strike");
    const sz = numAttr(firstChild(f, "sz"), "val");
    const name = attrVal(firstChild(f, "name"), "val");
    const color = resolveSpreadsheetColor(firstChild(f, "color"), themeColors);
    fonts.push({
      ...(b ? { bold: parseBoolProp(b) ?? true } : {}),
      ...(i ? { italic: parseBoolProp(i) ?? true } : {}),
      ...(u && attrVal(u, "val") !== "none" ? { underline: true } : {}),
      ...(strike ? { strike: parseBoolProp(strike) ?? true } : {}),
      ...(sz ? { fontSizePt: sz } : {}),
      ...(name ? { fontFamily: name } : {}),
      ...(color ? { color } : {}),
    });
  }

  const fills: Array<string | undefined> = [];
  for (const fl of childElements(firstChild(doc, "fills"), "fill")) {
    const pat = firstChild(fl, "patternFill");
    const patType = attrVal(pat, "patternType") || "";
    if (pat && patType !== "none" && patType !== "gray125" && patType !== "gray0625") {
      const fg = resolveSpreadsheetColor(firstChild(pat, "fgColor"), themeColors);
      fills.push(fg);
    } else {
      fills.push(undefined);
    }
  }

  const borders: Array<XlsxCellStyle["borders"] | undefined> = [];
  for (const bd of childElements(firstChild(doc, "borders"), "border")) {
    const top = parseExcelBorderSide(firstChild(bd, "top"), themeColors);
    const right = parseExcelBorderSide(firstChild(bd, "right"), themeColors);
    const bottom = parseExcelBorderSide(firstChild(bd, "bottom"), themeColors);
    const left = parseExcelBorderSide(firstChild(bd, "left"), themeColors);
    if (top || right || bottom || left) {
      borders.push({
        ...(top ? { top } : {}),
        ...(right ? { right } : {}),
        ...(bottom ? { bottom } : {}),
        ...(left ? { left } : {}),
      });
    } else {
      borders.push(undefined);
    }
  }

  const cellStyles: XlsxCellStyle[] = [];
  const isDateStyle: boolean[] = [];
  const hasStyle: boolean[] = [];

  for (const xf of childElements(firstChild(doc, "cellXfs"), "xf")) {
    const fontId = numAttr(xf, "fontId") ?? 0;
    const fillId = numAttr(xf, "fillId") ?? 0;
    const borderId = numAttr(xf, "borderId") ?? 0;
    const numFmtId = numAttr(xf, "numFmtId") ?? 0;
    const numFmt = numFmtsMap.get(numFmtId) ?? BUILTIN_NUM_FMTS[numFmtId];

    const alignNode = firstChild(xf, "alignment");
    const horizRaw = attrVal(alignNode, "horizontal");
    const vertRaw = attrVal(alignNode, "vertical");
    const wrapRaw = attrVal(alignNode, "wrapText");

    const horizontalAlign: XlsxCellStyle["horizontalAlign"] =
      horizRaw === "left" || horizRaw === "center" || horizRaw === "right"
        ? horizRaw
        : undefined;
    const verticalAlign: XlsxCellStyle["verticalAlign"] =
      vertRaw === "top"
        ? "top"
        : vertRaw === "bottom"
        ? "bottom"
        : vertRaw === "center"
        ? "middle"
        : undefined;
    const wrapText = wrapRaw === "1" || wrapRaw === "true" ? true : undefined;

    const style: XlsxCellStyle = {
      ...(fonts[fontId] ?? {}),
      ...(fills[fillId] ? { fillColor: fills[fillId] } : {}),
      ...(horizontalAlign ? { horizontalAlign } : {}),
      ...(verticalAlign ? { verticalAlign } : {}),
      ...(wrapText ? { wrapText } : {}),
      ...(numFmt && numFmt !== "General" ? { numFmt } : {}),
      ...(borders[borderId] ? { borders: borders[borderId] } : {}),
    };
    cellStyles.push(style);
    isDateStyle.push(isDateNumFmt(numFmt));
    hasStyle.push(Object.keys(style).length > 0);
  }

  return { cellStyles, isDateStyle, hasStyle };
}

function parseSharedStrings(zip: AdmZip): string[] {
  const xml = readZipEntryText(zip, "xl/sharedStrings.xml");
  if (!xml) return [];
  const doc = parseXml(xml);
  if (!doc) return [];
  const list: string[] = [];
  for (const si of childElements(doc, "si")) {
    const directT = firstChild(si, "t");
    if (directT) {
      list.push(directT.text);
    } else {
      const parts: string[] = [];
      for (const r of childElements(si, "r")) {
        const t = firstChild(r, "t");
        if (t) parts.push(t.text);
      }
      list.push(parts.join(""));
    }
  }
  return list;
}

// ---------------------------------------------------------------------------
// Formula Evaluator (Safe Recursive-Descent + 60+ Excel Functions)
// ---------------------------------------------------------------------------

type EvalPrimitive = string | number | boolean | null;

class FormulaError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

function isErrorCode(v: unknown): boolean {
  return typeof v === "string" && /^#(DIV\/0!|VALUE!|REF!|NAME\?|N\/A|NUM!|CIRC!|NULL!)$/.test(v);
}

interface RangeRefValue {
  kind: "range";
  sheetIndex: number;
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

type EvalNodeValue = EvalPrimitive | RangeRefValue;

function isRangeValue(v: EvalNodeValue): v is RangeRefValue {
  return typeof v === "object" && v !== null && "kind" in v && v.kind === "range";
}

type Token =
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "error"; value: string }
  | { kind: "ref"; sheet?: string; ref: string }
  | { kind: "ident"; value: string }
  | { kind: "op"; value: string }
  | { kind: "paren"; value: "(" | ")" }
  | { kind: "comma" }
  | { kind: "colon" };

function tokenizeFormula(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const s = expr.startsWith("=") ? expr.slice(1) : expr;

  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // String literal
    if (ch === '"') {
      i++;
      let str = "";
      while (i < s.length) {
        if (s[i] === '"' && s[i + 1] === '"') {
          str += '"';
          i += 2;
        } else if (s[i] === '"') {
          i++;
          break;
        } else {
          str += s[i++];
        }
      }
      tokens.push({ kind: "string", value: str });
      continue;
    }

    // Error literal e.g. #DIV/0!, #N/A, #REF!, #VALUE!, #NAME?, #NUM!, #CIRC!
    if (ch === "#") {
      const m = /^#(DIV\/0!|N\/A|REF!|VALUE!|NAME\?|NUM!|CIRC!|NULL!)/i.exec(s.slice(i));
      if (m) {
        tokens.push({ kind: "error", value: `#${m[1].toUpperCase()}` });
        i += m[0].length;
        continue;
      }
    }

    // Quoted sheet prefix 'Q1 Data'!B2 or 'Q1 Data'!A1:D10
    if (ch === "'") {
      let j = i + 1;
      let sheetName = "";
      while (j < s.length) {
        if (s[j] === "'" && s[j + 1] === "'") {
          sheetName += "'";
          j += 2;
        } else if (s[j] === "'") {
          j++;
          break;
        } else {
          sheetName += s[j++];
        }
      }
      if (s[j] === "!") {
        j++;
        const refMatch = /^(\$?[A-Za-z]{1,3}\$?\d{1,7}(?::\$?[A-Za-z]{1,3}\$?\d{1,7})?)/.exec(
          s.slice(j),
        );
        if (refMatch) {
          tokens.push({ kind: "ref", sheet: sheetName, ref: refMatch[1] });
          i = j + refMatch[1].length;
          continue;
        }
      }
      throw new FormulaError("#NAME?");
    }

    // Multi-char operators
    const two = s.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "<>" || two === "!=") {
      tokens.push({ kind: "op", value: two });
      i += 2;
      continue;
    }

    if ("+-*/^&=<>%".includes(ch)) {
      tokens.push({ kind: "op", value: ch });
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ kind: "paren", value: ch });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma" });
      i++;
      continue;
    }
    if (ch === ":") {
      tokens.push({ kind: "colon" });
      i++;
      continue;
    }

    // Numbers
    if (/[0-9.]/.test(ch)) {
      const m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(s.slice(i));
      if (m) {
        tokens.push({ kind: "number", value: Number(m[0]) });
        i += m[0].length;
        continue;
      }
    }

    // Unquoted Sheet!Ref, Ref, Boolean, or Function Ident
    const idMatch = /^(\$?[A-Za-z_][A-Za-z0-9_.$]*)(?:!(\$?[A-Za-z]{1,3}\$?\d{1,7}))?/.exec(
      s.slice(i),
    );
    if (idMatch) {
      if (idMatch[2]) {
        tokens.push({
          kind: "ref",
          sheet: idMatch[1].replace(/^\$/, ""),
          ref: idMatch[2],
        });
        i += idMatch[0].length;
        continue;
      }
      const raw = idMatch[1];
      const upper = raw.toUpperCase();
      if (upper === "TRUE") {
        tokens.push({ kind: "bool", value: true });
        i += raw.length;
        continue;
      }
      if (upper === "FALSE") {
        tokens.push({ kind: "bool", value: false });
        i += raw.length;
        continue;
      }
      if (s[i + raw.length] === "(") {
        tokens.push({ kind: "ident", value: upper });
        i += raw.length;
        continue;
      }
      const cell = parseCellRef(raw);
      if (cell) {
        tokens.push({ kind: "ref", ref: raw });
        i += raw.length;
        continue;
      }
      tokens.push({ kind: "ident", value: upper });
      i += raw.length;
      continue;
    }

    throw new FormulaError("#VALUE!");
  }

  return tokens;
}

function toEvalNumber(v: EvalPrimitive): number {
  if (v === null || v === "") return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (isErrorCode(v)) throw new FormulaError(v);
  const cleaned = v.trim();
  const n = Number(cleaned);
  if (!Number.isNaN(n) && cleaned !== "") return n;
  throw new FormulaError("#VALUE!");
}

function toEvalBool(v: EvalPrimitive): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (v === null || v === "") return false;
  if (isErrorCode(v)) throw new FormulaError(v);
  const up = v.trim().toUpperCase();
  if (up === "TRUE") return true;
  if (up === "FALSE") return false;
  throw new FormulaError("#VALUE!");
}

function toEvalString(v: EvalPrimitive): string {
  if (v === null) return "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "string" && isErrorCode(v)) throw new FormulaError(v);
  return String(v);
}

function compareEvalPrimitives(a: EvalPrimitive, b: EvalPrimitive): number {
  if (typeof a === "string" && isErrorCode(a)) throw new FormulaError(a);
  if (typeof b === "string" && isErrorCode(b)) throw new FormulaError(b);
  const na = a === null ? 0 : a;
  const nb = b === null ? 0 : b;
  if (typeof na === "number" && typeof nb === "number") {
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  if (typeof na === "boolean" && typeof nb === "boolean") {
    return na === nb ? 0 : na ? 1 : -1;
  }
  const sa = String(na).toLowerCase();
  const sb = String(nb).toLowerCase();
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function wildcardToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "~" && i + 1 < pattern.length) {
      out += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (c === "*") {
      out += ".*";
    } else if (c === "?") {
      out += ".";
    } else {
      out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

function matchesExcelCriteria(val: EvalPrimitive, criteriaRaw: EvalPrimitive): boolean {
  if (criteriaRaw === null) return val === null || val === "";
  if (typeof criteriaRaw === "number") {
    return typeof val === "number" && Math.abs(val - criteriaRaw) < 1e-12;
  }
  if (typeof criteriaRaw === "boolean") {
    return val === criteriaRaw;
  }
  const crit = String(criteriaRaw);
  const opMatch = /^(<=|>=|<>|!=|=|<|>)(.*)$/.exec(crit);
  if (opMatch) {
    const op = opMatch[1];
    const rhsRaw = opMatch[2];
    const rhsNum = rhsRaw.trim() !== "" ? Number(rhsRaw) : Number.NaN;
    if (op === "=" || op === "<>" || op === "!=") {
      const equal =
        !Number.isNaN(rhsNum) && typeof val === "number"
          ? Math.abs(val - rhsNum) < 1e-12
          : (rhsRaw.includes("*") || rhsRaw.includes("?")) && typeof val === "string"
          ? wildcardToRegExp(rhsRaw).test(val)
          : String(val ?? "").toLowerCase() === rhsRaw.toLowerCase();
      return op === "=" ? equal : !equal;
    }
    if (!Number.isNaN(rhsNum)) {
      if (typeof val !== "number") return false;
      if (op === ">") return val > rhsNum;
      if (op === ">=") return val >= rhsNum;
      if (op === "<") return val < rhsNum;
      if (op === "<=") return val <= rhsNum;
    }
    const cmp = compareEvalPrimitives(val, rhsRaw);
    if (op === ">") return cmp > 0;
    if (op === ">=") return cmp >= 0;
    if (op === "<") return cmp < 0;
    if (op === "<=") return cmp <= 0;
  }
  if (crit.includes("*") || crit.includes("?")) {
    return wildcardToRegExp(crit).test(String(val ?? ""));
  }
  const critNum = crit.trim() !== "" ? Number(crit) : Number.NaN;
  if (!Number.isNaN(critNum) && typeof val === "number") {
    return Math.abs(val - critNum) < 1e-12;
  }
  return String(val ?? "").toLowerCase() === crit.toLowerCase();
}

export interface EvaluateSheetFormulasOptions {
  preserveCachedOnUnsupported?: boolean;
  date1904?: boolean;
}

export function evaluateSheetFormulas(
  sheets: XlsxSheetView[],
  options: EvaluateSheetFormulasOptions = {},
): XlsxSheetView[] {
  const { preserveCachedOnUnsupported = false, date1904 = false } = options;
  // Index cells per sheet by "row:col" for O(1) lookup
  const cellMaps = sheets.map((s) => {
    const m = new Map<string, XlsxCellView>();
    for (const c of s.cells) {
      m.set(`${c.row}:${c.col}`, c);
    }
    return m;
  });
  const sheetByName = new Map<string, number>();
  sheets.forEach((s, idx) => sheetByName.set(s.name.toLowerCase(), idx));

  const memo = new Map<string, EvalPrimitive>();
  const visiting = new Set<string>();

  const evalCell = (sheetIdx: number, row: number, col: number): EvalPrimitive => {
    const key = `${sheetIdx}:${row}:${col}`;
    if (visiting.has(key)) throw new FormulaError("#CIRC!");
    if (memo.has(key)) return memo.get(key)!;

    const cell = cellMaps[sheetIdx]?.get(`${row}:${col}`);
    if (!cell || cell.valueType === "empty") return null;
    if (cell.valueType !== "formula") {
      return cell.raw;
    }

    visiting.add(key);
    let result: EvalPrimitive;
    try {
      result = evalExpression(cell.formula ?? "", sheetIdx);
    } catch (err) {
      if (err instanceof FormulaError) {
        if (preserveCachedOnUnsupported && err.code === "#NAME?" && cell.evaluatedValue !== undefined) {
          result = cell.evaluatedValue;
        } else {
          result = err.code;
        }
      } else {
        result = "#VALUE!";
      }
    } finally {
      visiting.delete(key);
    }

    cell.evaluatedValue = result;
    cell.formattedValue =
      typeof result === "string" && isErrorCode(result)
        ? result
        : formatExcelValue(result, cell.style?.numFmt, date1904);
    memo.set(key, result);
    return result;
  };

  const resolveSheetIndex = (currentIdx: number, name?: string): number => {
    if (!name) return currentIdx;
    const found = sheetByName.get(name.toLowerCase());
    if (found === undefined) throw new FormulaError("#REF!");
    return found;
  };

  const toScalar = (v: EvalNodeValue): EvalPrimitive => {
    if (!isRangeValue(v)) return v;
    return evalCell(v.sheetIndex, v.startRow, v.startCol);
  };

  const flattenRange = (v: EvalNodeValue): EvalPrimitive[] => {
    if (!isRangeValue(v)) return [v];
    const out: EvalPrimitive[] = [];
    for (let r = v.startRow; r <= v.endRow; r++) {
      for (let c = v.startCol; c <= v.endCol; c++) {
        out.push(evalCell(v.sheetIndex, r, c));
      }
    }
    return out;
  };

  const getRangeMatrix = (v: EvalNodeValue): EvalPrimitive[][] => {
    if (!isRangeValue(v)) return [[v]];
    const rows: EvalPrimitive[][] = [];
    for (let r = v.startRow; r <= v.endRow; r++) {
      const rowArr: EvalPrimitive[] = [];
      for (let c = v.startCol; c <= v.endCol; c++) {
        rowArr.push(evalCell(v.sheetIndex, r, c));
      }
      rows.push(rowArr);
    }
    return rows;
  };

  const collectNumbers = (args: EvalNodeValue[], strictScalar = false): number[] => {
    const nums: number[] = [];
    for (const arg of args) {
      if (isRangeValue(arg)) {
        for (const v of flattenRange(arg)) {
          if (typeof v === "string" && isErrorCode(v)) throw new FormulaError(v);
          if (typeof v === "number" && Number.isFinite(v)) nums.push(v);
        }
      } else {
        if (typeof arg === "string" && isErrorCode(arg)) throw new FormulaError(arg);
        if (typeof arg === "number" && Number.isFinite(arg)) {
          nums.push(arg);
        } else if (strictScalar && arg !== null && arg !== "") {
          nums.push(toEvalNumber(arg));
        } else if (typeof arg === "boolean") {
          nums.push(arg ? 1 : 0);
        }
      }
    }
    return nums;
  };

  const evalExpression = (formula: string, sheetIdx: number): EvalPrimitive => {
    const tokens = tokenizeFormula(formula);
    if (tokens.length === 0) return null;
    let pos = 0;

    const peek = () => tokens[pos];
    const consume = () => tokens[pos++];
    const isParen = (val: "(" | ")"): boolean => {
      const t = tokens[pos];
      return t?.kind === "paren" && t.value === val;
    };
    const isOp = (...ops: string[]): boolean => {
      const t = tokens[pos];
      return t?.kind === "op" && ops.includes(t.value);
    };

    const parsePrimary = (): EvalNodeValue => {
      const t = peek();
      if (!t) throw new FormulaError("#VALUE!");

      if (t.kind === "number") {
        consume();
        return t.value;
      }
      if (t.kind === "string") {
        consume();
        return t.value;
      }
      if (t.kind === "bool") {
        consume();
        return t.value;
      }
      if (t.kind === "error") {
        consume();
        throw new FormulaError(t.value);
      }
      if (t.kind === "paren" && t.value === "(") {
        consume();
        const val = parseComparison();
        const close = peek();
        if (!close || close.kind !== "paren" || close.value !== ")") {
          throw new FormulaError("#VALUE!");
        }
        consume();
        return val;
      }
      if (t.kind === "ref") {
        consume();
        const targetSheet = resolveSheetIndex(sheetIdx, t.sheet);
        // Check for colon range A1:B5 or Sheet!A1:B5
        if (peek()?.kind === "colon") {
          consume();
          const next = consume();
          if (!next || next.kind !== "ref") throw new FormulaError("#REF!");
          const a = parseCellRef(t.ref);
          const b = parseCellRef(next.ref);
          if (!a || !b) throw new FormulaError("#REF!");
          return {
            kind: "range",
            sheetIndex: targetSheet,
            startRow: Math.min(a.row, b.row),
            startCol: Math.min(a.col, b.col),
            endRow: Math.max(a.row, b.row),
            endCol: Math.max(a.col, b.col),
          };
        }
        if (t.ref.includes(":")) {
          const parsed = parseRangeRef(t.ref);
          if (!parsed) throw new FormulaError("#REF!");
          return {
            kind: "range",
            sheetIndex: targetSheet,
            startRow: parsed.startRow,
            startCol: parsed.startCol,
            endRow: parsed.endRow,
            endCol: parsed.endCol,
          };
        }
        const cell = parseCellRef(t.ref);
        if (!cell) throw new FormulaError("#REF!");
        return {
          kind: "range",
          sheetIndex: targetSheet,
          startRow: cell.row,
          startCol: cell.col,
          endRow: cell.row,
          endCol: cell.col,
        };
      }
      if (t.kind === "ident") {
        consume();
        const fnName = t.value.replace(/^_XLFN\./, "");
        const next = peek();
        if (!next || next.kind !== "paren" || next.value !== "(") {
          throw new FormulaError("#NAME?");
        }
        consume(); // "("

        // Lazy control-flow functions require unevaluated argument subtrees
        if (
          fnName === "IF" ||
          fnName === "IFS" ||
          fnName === "IFERROR" ||
          fnName === "IFNA" ||
          fnName === "ISERROR" ||
          fnName === "ISNA" ||
          fnName === "CHOOSE" ||
          fnName === "SWITCH"
        ) {
          const lazyArgs: number[] = [];
          const skipSubExpr = (): void => {
            let depth = 0;
            while (pos < tokens.length) {
              const cur = tokens[pos];
              if (cur.kind === "paren" && cur.value === "(") depth++;
              else if (cur.kind === "paren" && cur.value === ")") {
                if (depth === 0) break;
                depth--;
              } else if (cur.kind === "comma" && depth === 0) {
                break;
              }
              pos++;
            }
          };

          if (isParen(")")) {
            consume();
            throw new FormulaError("#VALUE!");
          }

          while (pos < tokens.length) {
            lazyArgs.push(pos);
            skipSubExpr();
            if (peek()?.kind === "comma") {
              consume();
            } else {
              break;
            }
          }
          if (!isParen(")")) {
            throw new FormulaError("#VALUE!");
          }
          const endPos = pos;
          consume();

          const evalArgAt = (idx: number): EvalPrimitive => {
            if (idx >= lazyArgs.length) return false;
            const saved = pos;
            pos = lazyArgs[idx];
            try {
              return toScalar(parseComparison());
            } finally {
              pos = saved;
            }
          };

          void endPos;
          if (fnName === "IF") {
            const cond = toEvalBool(evalArgAt(0));
            if (cond) return evalArgAt(1);
            return lazyArgs.length >= 3 ? evalArgAt(2) : false;
          }
          if (fnName === "IFS") {
            for (let ai = 0; ai + 1 < lazyArgs.length; ai += 2) {
              if (toEvalBool(evalArgAt(ai))) {
                return evalArgAt(ai + 1);
              }
            }
            throw new FormulaError("#N/A");
          }
          if (fnName === "IFERROR" || fnName === "IFNA") {
            try {
              const res = evalArgAt(0);
              if (
                isErrorCode(res) &&
                (fnName === "IFERROR" || res === "#N/A")
              ) {
                return evalArgAt(1);
              }
              return res;
            } catch (err) {
              if (
                err instanceof FormulaError &&
                (fnName === "IFERROR" || err.code === "#N/A")
              ) {
                return evalArgAt(1);
              }
              throw err;
            }
          }
          if (fnName === "ISERROR" || fnName === "ISNA") {
            try {
              const res = evalArgAt(0);
              return isErrorCode(res) && (fnName === "ISERROR" || res === "#N/A");
            } catch (err) {
              if (err instanceof FormulaError) {
                return fnName === "ISERROR" || err.code === "#N/A";
              }
              return false;
            }
          }
          if (fnName === "CHOOSE") {
            const idx = Math.trunc(toEvalNumber(evalArgAt(0)));
            if (idx < 1 || idx >= lazyArgs.length) throw new FormulaError("#VALUE!");
            return evalArgAt(idx);
          }
          if (fnName === "SWITCH") {
            if (lazyArgs.length < 3) throw new FormulaError("#VALUE!");
            const target = evalArgAt(0);
            for (let ai = 1; ai + 1 < lazyArgs.length; ai += 2) {
              if (compareEvalPrimitives(target, evalArgAt(ai)) === 0) {
                return evalArgAt(ai + 1);
              }
            }
            if (lazyArgs.length % 2 === 0) {
              return evalArgAt(lazyArgs.length - 1);
            }
            throw new FormulaError("#N/A");
          }
        }

        // Standard eager function call
        const args: EvalNodeValue[] = [];
        if (!isParen(")")) {
          while (pos < tokens.length) {
            args.push(parseComparison());
            if (peek()?.kind === "comma") {
              consume();
            } else {
              break;
            }
          }
        }
        const close = peek();
        if (!close || close.kind !== "paren" || close.value !== ")") {
          throw new FormulaError("#VALUE!");
        }
        consume();
        return callExcelFunction(fnName, args, sheetIdx);
      }

      throw new FormulaError("#VALUE!");
    };

    const parsePostfix = (): EvalNodeValue => {
      let val = parsePrimary();
      while (isOp("%")) {
        consume();
        val = toEvalNumber(toScalar(val)) / 100;
      }
      return val;
    };

    const parseUnary = (): EvalNodeValue => {
      const t = peek();
      if (t?.kind === "op" && (t.value === "+" || t.value === "-")) {
        consume();
        const rhs = parseUnary();
        const n = toEvalNumber(toScalar(rhs));
        return t.value === "-" ? -n : n;
      }
      return parsePostfix();
    };

    const parsePower = (): EvalNodeValue => {
      let left = parseUnary();
      if (isOp("^")) {
        consume();
        const right = parsePower();
        const res = Math.pow(toEvalNumber(toScalar(left)), toEvalNumber(toScalar(right)));
        if (!Number.isFinite(res)) throw new FormulaError("#NUM!");
        left = res;
      }
      return left;
    };

    const parseMulDiv = (): EvalNodeValue => {
      let left = parsePower();
      while (isOp("*", "/")) {
        const op = consume() as { kind: "op"; value: string };
        const right = parsePower();
        const a = toEvalNumber(toScalar(left));
        const b = toEvalNumber(toScalar(right));
        if (op.value === "/") {
          if (b === 0) throw new FormulaError("#DIV/0!");
          left = a / b;
        } else {
          left = a * b;
        }
      }
      return left;
    };

    const parseAddSub = (): EvalNodeValue => {
      let left = parseMulDiv();
      while (isOp("+", "-")) {
        const op = consume() as { kind: "op"; value: string };
        const right = parseMulDiv();
        const a = toEvalNumber(toScalar(left));
        const b = toEvalNumber(toScalar(right));
        left = op.value === "+" ? a + b : a - b;
      }
      return left;
    };

    const parseConcat = (): EvalNodeValue => {
      let left = parseAddSub();
      while (isOp("&")) {
        consume();
        const right = parseAddSub();
        left = toEvalString(toScalar(left)) + toEvalString(toScalar(right));
      }
      return left;
    };

    const parseComparison = (): EvalNodeValue => {
      let left = parseConcat();
      while (isOp("=", "<>", "!=", "<", ">", "<=", ">=")) {
        const op = (consume() as { kind: "op"; value: string }).value;
        const right = parseConcat();
        const cmp = compareEvalPrimitives(toScalar(left), toScalar(right));
        switch (op) {
          case "=":
            left = cmp === 0;
            break;
          case "<>":
          case "!=":
            left = cmp !== 0;
            break;
          case "<":
            left = cmp < 0;
            break;
          case ">":
            left = cmp > 0;
            break;
          case "<=":
            left = cmp <= 0;
            break;
          case ">=":
            left = cmp >= 0;
            break;
        }
      }
      return left;
    };

    const callExcelFunction = (
      fn: string,
      args: EvalNodeValue[],
      currentSheetIdx: number,
    ): EvalPrimitive => {
      switch (fn) {
        case "SUM": {
          const nums = collectNumbers(args, true);
          return nums.reduce((a, b) => a + b, 0);
        }
        case "AVERAGE":
        case "AVG": {
          const nums = collectNumbers(args, true);
          if (nums.length === 0) throw new FormulaError("#DIV/0!");
          return nums.reduce((a, b) => a + b, 0) / nums.length;
        }
        case "MIN": {
          const nums = collectNumbers(args, true);
          return nums.length === 0 ? 0 : Math.min(...nums);
        }
        case "MAX": {
          const nums = collectNumbers(args, true);
          return nums.length === 0 ? 0 : Math.max(...nums);
        }
        case "COUNT": {
          return collectNumbers(args, false).length;
        }
        case "COUNTA": {
          let cnt = 0;
          for (const arg of args) {
            for (const v of flattenRange(arg)) {
              if (v !== null && v !== "") cnt++;
            }
          }
          return cnt;
        }
        case "COUNTBLANK": {
          let cnt = 0;
          for (const arg of args) {
            for (const v of flattenRange(arg)) {
              if (v === null || v === "") cnt++;
            }
          }
          return cnt;
        }
        case "MEDIAN": {
          const nums = collectNumbers(args, true).sort((a, b) => a - b);
          if (nums.length === 0) throw new FormulaError("#NUM!");
          const mid = Math.floor(nums.length / 2);
          return nums.length % 2 === 0
            ? (nums[mid - 1] + nums[mid]) / 2
            : nums[mid];
        }
        case "SUMPRODUCT": {
          if (args.length === 0) throw new FormulaError("#VALUE!");
          const matrices = args.map((a) => getRangeMatrix(a));
          const rows = matrices[0].length;
          const cols = matrices[0][0]?.length ?? 0;
          for (const m of matrices) {
            if (m.length !== rows || (m[0]?.length ?? 0) !== cols) {
              throw new FormulaError("#VALUE!");
            }
          }
          let total = 0;
          for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
              let prod = 1;
              for (const m of matrices) {
                const cell = m[r][c];
                if (typeof cell === "string" && isErrorCode(cell)) {
                  throw new FormulaError(cell);
                }
                prod *= typeof cell === "number" ? cell : 0;
              }
              total += prod;
            }
          }
          return total;
        }
        case "AND": {
          let any = false;
          for (const arg of args) {
            for (const v of flattenRange(arg)) {
              if (v === null) continue;
              any = true;
              if (!toEvalBool(v)) return false;
            }
          }
          if (!any) throw new FormulaError("#VALUE!");
          return true;
        }
        case "OR": {
          let any = false;
          for (const arg of args) {
            for (const v of flattenRange(arg)) {
              if (v === null) continue;
              any = true;
              if (toEvalBool(v)) return true;
            }
          }
          if (!any) throw new FormulaError("#VALUE!");
          return false;
        }
        case "NOT": {
          return !toEvalBool(toScalar(args[0] ?? false));
        }
        case "XOR": {
          let trueCount = 0;
          for (const arg of args) {
            for (const v of flattenRange(arg)) {
              if (v === null) continue;
              if (toEvalBool(v)) trueCount++;
            }
          }
          return trueCount % 2 === 1;
        }
        case "ISBLANK": {
          const v = toScalar(args[0] ?? null);
          return v === null || v === "";
        }
        case "ISNUMBER": {
          const v = toScalar(args[0] ?? null);
          return typeof v === "number" && Number.isFinite(v);
        }
        case "ISTEXT": {
          const v = toScalar(args[0] ?? null);
          return typeof v === "string" && !isErrorCode(v);
        }
        case "ROUND": {
          const num = toEvalNumber(toScalar(args[0] ?? 0));
          const digits = Math.trunc(toEvalNumber(toScalar(args[1] ?? 0)));
          const factor = Math.pow(10, digits);
          return Math.round((num + Math.sign(num) * Number.EPSILON) * factor) / factor;
        }
        case "ROUNDUP": {
          const num = toEvalNumber(toScalar(args[0] ?? 0));
          const digits = Math.trunc(toEvalNumber(toScalar(args[1] ?? 0)));
          const factor = Math.pow(10, digits);
          return (
            (num >= 0 ? Math.ceil(num * factor) : Math.floor(num * factor)) /
            factor
          );
        }
        case "ROUNDDOWN": {
          const num = toEvalNumber(toScalar(args[0] ?? 0));
          const digits = Math.trunc(toEvalNumber(toScalar(args[1] ?? 0)));
          const factor = Math.pow(10, digits);
          return Math.trunc(num * factor) / factor;
        }
        case "INT": {
          return Math.floor(toEvalNumber(toScalar(args[0] ?? 0)));
        }
        case "ABS": {
          return Math.abs(toEvalNumber(toScalar(args[0] ?? 0)));
        }
        case "MOD": {
          const n = toEvalNumber(toScalar(args[0] ?? 0));
          const d = toEvalNumber(toScalar(args[1] ?? 0));
          if (d === 0) throw new FormulaError("#DIV/0!");
          return n - d * Math.floor(n / d);
        }
        case "POWER": {
          const b = toEvalNumber(toScalar(args[0] ?? 0));
          const e = toEvalNumber(toScalar(args[1] ?? 1));
          const res = Math.pow(b, e);
          if (!Number.isFinite(res)) throw new FormulaError("#NUM!");
          return res;
        }
        case "SQRT": {
          const n = toEvalNumber(toScalar(args[0] ?? 0));
          if (n < 0) throw new FormulaError("#NUM!");
          return Math.sqrt(n);
        }
        case "FLOOR": {
          const n = toEvalNumber(toScalar(args[0] ?? 0));
          const sig = toEvalNumber(toScalar(args[1] ?? 1));
          if (sig === 0) return 0;
          return Math.floor(n / sig) * sig;
        }
        case "CEILING": {
          const n = toEvalNumber(toScalar(args[0] ?? 0));
          const sig = toEvalNumber(toScalar(args[1] ?? 1));
          if (sig === 0) return 0;
          return Math.ceil(n / sig) * sig;
        }
        case "SUMIF": {
          if (args.length < 2) throw new FormulaError("#VALUE!");
          const critVals = flattenRange(args[0]);
          const crit = toScalar(args[1]);
          const sumVals = args[2] ? flattenRange(args[2]) : critVals;
          let sum = 0;
          for (let i = 0; i < critVals.length; i++) {
            if (matchesExcelCriteria(critVals[i], crit)) {
              const sv = sumVals[i];
              if (typeof sv === "number") sum += sv;
            }
          }
          return sum;
        }
        case "AVERAGEIF": {
          if (args.length < 2) throw new FormulaError("#VALUE!");
          const critVals = flattenRange(args[0]);
          const crit = toScalar(args[1]);
          const avgVals = args[2] ? flattenRange(args[2]) : critVals;
          let sum = 0;
          let cnt = 0;
          for (let i = 0; i < critVals.length; i++) {
            if (matchesExcelCriteria(critVals[i], crit)) {
              const sv = avgVals[i];
              if (typeof sv === "number") {
                sum += sv;
                cnt++;
              }
            }
          }
          if (cnt === 0) throw new FormulaError("#DIV/0!");
          return sum / cnt;
        }
        case "COUNTIF": {
          if (args.length < 2) throw new FormulaError("#VALUE!");
          const critVals = flattenRange(args[0]);
          const crit = toScalar(args[1]);
          let cnt = 0;
          for (const v of critVals) {
            if (matchesExcelCriteria(v, crit)) cnt++;
          }
          return cnt;
        }
        case "SUMIFS": {
          if (args.length < 3 || args.length % 2 === 0) throw new FormulaError("#VALUE!");
          const sumVals = flattenRange(args[0]);
          const pairs: Array<{ vals: EvalPrimitive[]; crit: EvalPrimitive }> = [];
          for (let i = 1; i < args.length; i += 2) {
            pairs.push({ vals: flattenRange(args[i]), crit: toScalar(args[i + 1]) });
          }
          let sum = 0;
          for (let idx = 0; idx < sumVals.length; idx++) {
            if (pairs.every((p) => matchesExcelCriteria(p.vals[idx] ?? null, p.crit))) {
              const sv = sumVals[idx];
              if (typeof sv === "number") sum += sv;
            }
          }
          return sum;
        }
        case "COUNTIFS": {
          if (args.length < 2 || args.length % 2 !== 0) throw new FormulaError("#VALUE!");
          const pairs: Array<{ vals: EvalPrimitive[]; crit: EvalPrimitive }> = [];
          for (let i = 0; i < args.length; i += 2) {
            pairs.push({ vals: flattenRange(args[i]), crit: toScalar(args[i + 1]) });
          }
          const len = pairs[0].vals.length;
          let cnt = 0;
          for (let idx = 0; idx < len; idx++) {
            if (pairs.every((p) => matchesExcelCriteria(p.vals[idx] ?? null, p.crit))) {
              cnt++;
            }
          }
          return cnt;
        }
        case "MAXIFS":
        case "MINIFS": {
          if (args.length < 3 || args.length % 2 === 0) throw new FormulaError("#VALUE!");
          const targetVals = flattenRange(args[0]);
          const pairs: Array<{ vals: EvalPrimitive[]; crit: EvalPrimitive }> = [];
          for (let i = 1; i < args.length; i += 2) {
            pairs.push({ vals: flattenRange(args[i]), crit: toScalar(args[i + 1]) });
          }
          const matched: number[] = [];
          for (let idx = 0; idx < targetVals.length; idx++) {
            if (pairs.every((p) => matchesExcelCriteria(p.vals[idx] ?? null, p.crit))) {
              const tv = targetVals[idx];
              if (typeof tv === "number" && Number.isFinite(tv)) matched.push(tv);
            }
          }
          if (matched.length === 0) return 0;
          return fn === "MAXIFS" ? Math.max(...matched) : Math.min(...matched);
        }
        case "CONCAT":
        case "CONCATENATE": {
          return args
            .flatMap((a) => flattenRange(a))
            .map((v) => toEvalString(v))
            .join("");
        }
        case "TEXTJOIN": {
          if (args.length < 3) throw new FormulaError("#VALUE!");
          const delim = toEvalString(toScalar(args[0]));
          const ignoreEmpty = toEvalBool(toScalar(args[1]));
          const parts: string[] = [];
          for (let i = 2; i < args.length; i++) {
            for (const v of flattenRange(args[i])) {
              const str = toEvalString(v);
              if (ignoreEmpty && str === "") continue;
              parts.push(str);
            }
          }
          return parts.join(delim);
        }
        case "LEFT": {
          const str = toEvalString(toScalar(args[0] ?? ""));
          const count = args[1] !== undefined ? Math.max(0, Math.trunc(toEvalNumber(toScalar(args[1])))) : 1;
          return str.slice(0, count);
        }
        case "RIGHT": {
          const str = toEvalString(toScalar(args[0] ?? ""));
          const count = args[1] !== undefined ? Math.max(0, Math.trunc(toEvalNumber(toScalar(args[1])))) : 1;
          return count === 0 ? "" : str.slice(-count);
        }
        case "MID": {
          const str = toEvalString(toScalar(args[0] ?? ""));
          const start = Math.trunc(toEvalNumber(toScalar(args[1] ?? 1)));
          const count = Math.max(0, Math.trunc(toEvalNumber(toScalar(args[2] ?? 0))));
          if (start < 1) throw new FormulaError("#VALUE!");
          return str.slice(start - 1, start - 1 + count);
        }
        case "LEN": {
          return toEvalString(toScalar(args[0] ?? "")).length;
        }
        case "LOWER": {
          return toEvalString(toScalar(args[0] ?? "")).toLowerCase();
        }
        case "UPPER": {
          return toEvalString(toScalar(args[0] ?? "")).toUpperCase();
        }
        case "PROPER": {
          return toEvalString(toScalar(args[0] ?? "")).replace(/\b\w+/g, (w) =>
            w[0].toUpperCase() + w.slice(1).toLowerCase(),
          );
        }
        case "TRIM": {
          return toEvalString(toScalar(args[0] ?? "")).trim().replace(/\s+/g, " ");
        }
        case "FIND":
        case "SEARCH": {
          const needle = toEvalString(toScalar(args[0] ?? ""));
          const hay = toEvalString(toScalar(args[1] ?? ""));
          const start = args[2] !== undefined ? Math.trunc(toEvalNumber(toScalar(args[2]))) : 1;
          if (start < 1) throw new FormulaError("#VALUE!");
          const idx =
            fn === "FIND"
              ? hay.indexOf(needle, start - 1)
              : hay.toLowerCase().indexOf(needle.toLowerCase(), start - 1);
          if (idx < 0) throw new FormulaError("#VALUE!");
          return idx + 1;
        }
        case "SUBSTITUTE": {
          const str = toEvalString(toScalar(args[0] ?? ""));
          const oldTxt = toEvalString(toScalar(args[1] ?? ""));
          const newTxt = toEvalString(toScalar(args[2] ?? ""));
          if (!oldTxt) return str;
          if (args[3] !== undefined) {
            const inst = Math.trunc(toEvalNumber(toScalar(args[3])));
            if (inst < 1) throw new FormulaError("#VALUE!");
            let count = 0;
            let idx = 0;
            while (idx <= str.length) {
              const found = str.indexOf(oldTxt, idx);
              if (found < 0) break;
              count++;
              if (count === inst) {
                return str.slice(0, found) + newTxt + str.slice(found + oldTxt.length);
              }
              idx = found + oldTxt.length;
            }
            return str;
          }
          return str.split(oldTxt).join(newTxt);
        }
        case "TEXT": {
          const val = toScalar(args[0] ?? null);
          const fmt = toEvalString(toScalar(args[1] ?? "General"));
          return formatExcelValue(val, fmt);
        }
        case "VALUE": {
          const raw = toScalar(args[0] ?? "");
          if (typeof raw === "number") return raw;
          const cleaned = toEvalString(raw)
            .replace(/[$€£¥,\s]/g, "")
            .replace(/%$/, (m) => {
              void m;
              return "";
            });
          const isPct = String(raw).trim().endsWith("%");
          const num = Number(cleaned);
          if (!Number.isFinite(num) || cleaned === "") throw new FormulaError("#VALUE!");
          return isPct ? num / 100 : num;
        }
        case "VLOOKUP": {
          if (args.length < 3) throw new FormulaError("#VALUE!");
          const key = toScalar(args[0]);
          const table = getRangeMatrix(args[1]);
          const colIdx = Math.trunc(toEvalNumber(toScalar(args[2])));
          const approx = args[3] !== undefined ? toEvalBool(toScalar(args[3])) : true;
          if (colIdx < 1) throw new FormulaError("#VALUE!");
          if (colIdx > (table[0]?.length ?? 0)) throw new FormulaError("#REF!");
          if (!approx) {
            for (const row of table) {
              if (compareEvalPrimitives(row[0], key) === 0) {
                return row[colIdx - 1] ?? null;
              }
            }
            throw new FormulaError("#N/A");
          }
          let bestRow: EvalPrimitive[] | null = null;
          for (const row of table) {
            if (compareEvalPrimitives(row[0], key) <= 0) bestRow = row;
            else break;
          }
          if (!bestRow) throw new FormulaError("#N/A");
          return bestRow[colIdx - 1] ?? null;
        }
        case "HLOOKUP": {
          if (args.length < 3) throw new FormulaError("#VALUE!");
          const key = toScalar(args[0]);
          const table = getRangeMatrix(args[1]);
          const rowIdx = Math.trunc(toEvalNumber(toScalar(args[2])));
          const approx = args[3] !== undefined ? toEvalBool(toScalar(args[3])) : true;
          if (rowIdx < 1) throw new FormulaError("#VALUE!");
          if (rowIdx > table.length) throw new FormulaError("#REF!");
          const firstRow = table[0] ?? [];
          if (!approx) {
            for (let c = 0; c < firstRow.length; c++) {
              if (compareEvalPrimitives(firstRow[c], key) === 0) {
                return table[rowIdx - 1]?.[c] ?? null;
              }
            }
            throw new FormulaError("#N/A");
          }
          let bestCol = -1;
          for (let c = 0; c < firstRow.length; c++) {
            if (compareEvalPrimitives(firstRow[c], key) <= 0) bestCol = c;
            else break;
          }
          if (bestCol < 0) throw new FormulaError("#N/A");
          return table[rowIdx - 1]?.[bestCol] ?? null;
        }
        case "INDEX": {
          if (args.length < 2) throw new FormulaError("#VALUE!");
          const matrix = getRangeMatrix(args[0]);
          const rowNum = Math.trunc(toEvalNumber(toScalar(args[1])));
          const colNum =
            args[2] !== undefined ? Math.trunc(toEvalNumber(toScalar(args[2]))) : 1;
          if (rowNum < 1 || colNum < 1) throw new FormulaError("#VALUE!");
          if (matrix.length === 1 && args[2] === undefined) {
            // 1D horizontal array indexed by single position
            if (rowNum > matrix[0].length) throw new FormulaError("#REF!");
            return matrix[0][rowNum - 1] ?? null;
          }
          if (rowNum > matrix.length || colNum > (matrix[0]?.length ?? 0)) {
            throw new FormulaError("#REF!");
          }
          return matrix[rowNum - 1]?.[colNum - 1] ?? null;
        }
        case "MATCH": {
          if (args.length < 2) throw new FormulaError("#VALUE!");
          const key = toScalar(args[0]);
          const arr = flattenRange(args[1]);
          const matchType =
            args[2] !== undefined ? Math.trunc(toEvalNumber(toScalar(args[2]))) : 1;
          if (matchType === 0) {
            for (let i = 0; i < arr.length; i++) {
              if (
                typeof key === "string" &&
                (key.includes("*") || key.includes("?")) &&
                typeof arr[i] === "string"
              ) {
                if (wildcardToRegExp(key).test(arr[i] as string)) return i + 1;
              } else if (compareEvalPrimitives(arr[i], key) === 0) {
                return i + 1;
              }
            }
            throw new FormulaError("#N/A");
          }
          let bestIdx = -1;
          for (let i = 0; i < arr.length; i++) {
            const cmp = compareEvalPrimitives(arr[i], key);
            if (matchType > 0 ? cmp <= 0 : cmp >= 0) bestIdx = i;
            else break;
          }
          if (bestIdx < 0) throw new FormulaError("#N/A");
          return bestIdx + 1;
        }
        case "XLOOKUP": {
          if (args.length < 3) throw new FormulaError("#VALUE!");
          const key = toScalar(args[0]);
          const lookupArr = flattenRange(args[1]);
          const returnArr = flattenRange(args[2]);
          const notFound = args[3] !== undefined ? toScalar(args[3]) : undefined;
          const matchMode =
            args[4] !== undefined ? Math.trunc(toEvalNumber(toScalar(args[4]))) : 0;
          const searchMode =
            args[5] !== undefined ? Math.trunc(toEvalNumber(toScalar(args[5]))) : 1;
          const indices = Array.from({ length: lookupArr.length }, (_, i) => i);
          if (searchMode === -1) indices.reverse();

          for (const i of indices) {
            const val = lookupArr[i];
            if (matchMode === 2 && typeof key === "string") {
              if (wildcardToRegExp(key).test(String(val ?? ""))) {
                return returnArr[i] ?? null;
              }
            } else if (compareEvalPrimitives(val, key) === 0) {
              return returnArr[i] ?? null;
            }
          }
          if (matchMode === -1 || matchMode === 1) {
            let bestIdx = -1;
            for (const i of indices) {
              const cmp = compareEvalPrimitives(lookupArr[i], key);
              if (matchMode === -1 && cmp < 0) {
                if (bestIdx < 0 || compareEvalPrimitives(lookupArr[i], lookupArr[bestIdx]) > 0) {
                  bestIdx = i;
                }
              } else if (matchMode === 1 && cmp > 0) {
                if (bestIdx < 0 || compareEvalPrimitives(lookupArr[i], lookupArr[bestIdx]) < 0) {
                  bestIdx = i;
                }
              }
            }
            if (bestIdx >= 0) return returnArr[bestIdx] ?? null;
          }
          if (notFound !== undefined) return notFound;
          throw new FormulaError("#N/A");
        }
        case "TODAY": {
          const now = new Date();
          return Math.floor(
            dateToExcelSerial(
              new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())),
            ),
          );
        }
        case "NOW": {
          return dateToExcelSerial(new Date());
        }
        case "DATE": {
          const yr = Math.trunc(toEvalNumber(toScalar(args[0] ?? 1900)));
          const mo = Math.trunc(toEvalNumber(toScalar(args[1] ?? 1)));
          const day = Math.trunc(toEvalNumber(toScalar(args[2] ?? 1)));
          return Math.floor(dateToExcelSerial(new Date(Date.UTC(yr, mo - 1, day))));
        }
        case "YEAR": {
          const s = toEvalNumber(toScalar(args[0] ?? 0));
          return excelSerialToDate(s).getUTCFullYear();
        }
        case "MONTH": {
          const s = toEvalNumber(toScalar(args[0] ?? 0));
          return excelSerialToDate(s).getUTCMonth() + 1;
        }
        case "DAY": {
          const s = toEvalNumber(toScalar(args[0] ?? 0));
          return excelSerialToDate(s).getUTCDate();
        }
        case "ROW": {
          const arg = args[0];
          if (arg && isRangeValue(arg)) return arg.startRow;
          return 1;
        }
        case "COLUMN": {
          const arg = args[0];
          if (arg && isRangeValue(arg)) return arg.startCol;
          return 1;
        }
        default:
          throw new FormulaError("#NAME?");
      }
    };

    const finalVal = toScalar(parseComparison());
    if (pos < tokens.length) throw new FormulaError("#VALUE!");
    return finalVal;
  };

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const sheet = sheets[sIdx];
    let formulaCount = 0;
    for (const cell of sheet.cells) {
      if (cell.valueType === "formula") {
        formulaCount++;
        evalCell(sIdx, cell.row, cell.col);
      }
    }
    sheet.formulaCount = formulaCount;
  }

  return sheets;
}

// ---------------------------------------------------------------------------
// .xlsx / .xlsm Parser
// ---------------------------------------------------------------------------

function shiftSharedFormulaOffset(
  baseFormula: string,
  rowOffset: number,
  colOffset: number,
): string {
  if (rowOffset === 0 && colOffset === 0) return baseFormula;
  const tokenRe =
    /"(?:""|[^"])*"|('(?:''|[^'])*'!|[A-Za-z0-9_.$]+!)?(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})/g;
  return baseFormula.replace(
    tokenRe,
    (
      full,
      sheetPrefix: string | undefined,
      absCol: string,
      colStr: string,
      absRow: string,
      rowStr: string,
    ) => {
      if (full.startsWith('"')) return full;
      const c = colLettersToIndex(colStr);
      const r = Number.parseInt(rowStr, 10);
      if (c < 1 || r < 1) return full;
      const nextCol = absCol === "$" ? c : Math.max(1, c + colOffset);
      const nextRow = absRow === "$" ? r : Math.max(1, r + rowOffset);
      return `${sheetPrefix ?? ""}${absCol}${colIndexToLetters(nextCol)}${absRow}${nextRow}`;
    },
  );
}

export function parseXlsxBuffer(
  buf: Buffer,
  ext: ".xlsx" | ".xlsm" = ".xlsx",
): RealXlsxView {
  const zip = new AdmZip(buf);
  const wbXml = readZipEntryText(zip, "xl/workbook.xml");
  if (!wbXml) {
    throw new Error("Archive is missing xl/workbook.xml.");
  }
  const wbDoc = parseXml(wbXml);
  if (!wbDoc) {
    throw new Error("Invalid xl/workbook.xml.");
  }

  const wbPr = firstChild(wbDoc, "workbookPr");
  const date1904Raw = attrVal(wbPr, "date1904");
  const date1904 = date1904Raw === "1" || date1904Raw === "true";

  const core = parseCoreProps(zip);
  const wbRels = parseRelationships(zip, "xl/_rels/workbook.xml.rels");

  let themePath = "xl/theme/theme1.xml";
  for (const rel of wbRels.values()) {
    if (!rel.external && rel.type.endsWith("/theme")) {
      const target = resolveZipTarget("xl/workbook.xml", rel.target);
      if (target) themePath = target;
      break;
    }
  }
  const themeColors = zip.getEntry(themePath)
    ? parseThemeColors(zip, themePath).colors
    : { ...DEFAULT_THEME_COLORS };

  const sharedStrings = parseSharedStrings(zip);
  const { cellStyles, isDateStyle, hasStyle } = parseSpreadsheetStyles(zip, themeColors);
  const mediaState: MediaLoaderState = { cache: new Map(), count: 0, totalBytes: 0 };

  const wbView = firstChild(firstChild(wbDoc, "bookViews"), "workbookView");
  const activeTabRaw = numAttr(wbView, "activeTab") ?? 0;

  const sheetNodes = childElements(firstChild(wbDoc, "sheets"), "sheet");
  let truncated = sheetNodes.length > MAX_SHEETS;
  const limitedSheetNodes = sheetNodes.slice(0, MAX_SHEETS);

  const sheets: XlsxSheetView[] = [];
  let needsFormulaEval = false;

  for (let sIdx = 0; sIdx < limitedSheetNodes.length; sIdx++) {
    const sNode = limitedSheetNodes[sIdx];
    const name = attrVal(sNode, "name") || `Sheet${sIdx + 1}`;
    const stateRaw = attrVal(sNode, "state");
    const state: XlsxSheetView["state"] =
      stateRaw === "hidden" || stateRaw === "veryHidden" ? stateRaw : "visible";

    const rId = sNode.attrs["r:id"] || sNode.attrs.id || "";
    const rel = wbRels.get(rId);
    const sheetPath =
      rel && !rel.external
        ? resolveZipTarget("xl/workbook.xml", rel.target)
        : `xl/worksheets/sheet${sIdx + 1}.xml`;
    if (!sheetPath) continue;

    const sheetXml = readZipEntryText(zip, sheetPath);
    if (!sheetXml) continue;
    const sheetDoc = parseXml(sheetXml);
    if (!sheetDoc) continue;

    // Sheet properties: tabColor
    const sheetPr = firstChild(sheetDoc, "sheetPr");
    const tabColor = resolveSpreadsheetColor(
      firstChild(sheetPr, "tabColor"),
      themeColors,
    );

    // Sheet view: showGridLines + frozen panes
    const sheetView = firstChild(firstChild(sheetDoc, "sheetViews"), "sheetView");
    const gridRaw = attrVal(sheetView, "showGridLines");
    const showGridLines = gridRaw === undefined ? true : gridRaw !== "0" && gridRaw !== "false";
    const pane = firstChild(sheetView, "pane");
    const paneState = attrVal(pane, "state");
    const frozenCols =
      paneState === "frozen" || paneState === "frozenSplit"
        ? Math.max(0, Math.round(numAttr(pane, "xSplit") ?? 0))
        : 0;
    const frozenRows =
      paneState === "frozen" || paneState === "frozenSplit"
        ? Math.max(0, Math.round(numAttr(pane, "ySplit") ?? 0))
        : 0;

    // Column widths
    const colWidthsPx: Record<number, number> = {};
    for (const colEl of childElements(firstChild(sheetDoc, "cols"), "col")) {
      const min = numAttr(colEl, "min") ?? 0;
      const max = numAttr(colEl, "max") ?? min;
      const w = numAttr(colEl, "width");
      if (w !== undefined && min >= 1) {
        const px = Math.max(24, Math.round(w * 7 + 5));
        for (let c = min; c <= Math.min(max, MAX_COLS_PER_SHEET); c++) {
          colWidthsPx[c] = px;
        }
      }
    }

    // Hyperlinks
    const sheetFile = path.posix.basename(sheetPath);
    const sheetDir = path.posix.dirname(sheetPath);
    const sheetRels = parseRelationships(
      zip,
      path.posix.join(sheetDir, "_rels", `${sheetFile}.rels`),
    );
    const cellHyperlinks = new Map<string, string>();
    for (const hl of childElements(firstChild(sheetDoc, "hyperlinks"), "hyperlink")) {
      const ref = attrVal(hl, "ref");
      const hRelId = hl.attrs["r:id"] || hl.attrs.id;
      const hRel = hRelId ? sheetRels.get(hRelId) : undefined;
      const safe = hRel?.external ? sanitizeExternalHref(hRel.target) : undefined;
      if (ref && safe) {
        const range = parseRangeRef(ref);
        if (range) {
          for (let r = range.startRow; r <= range.endRow; r++) {
            for (let c = range.startCol; c <= range.endCol; c++) {
              cellHyperlinks.set(formatCellRef(r, c), safe);
            }
          }
        }
      }
    }

    // Merges
    const merges: XlsxMergeRange[] = [];
    for (const mEl of childElements(firstChild(sheetDoc, "mergeCells"), "mergeCell")) {
      const ref = attrVal(mEl, "ref");
      if (!ref) continue;
      const parsed = parseRangeRef(ref);
      if (parsed) merges.push(parsed);
    }

    // AutoFilter
    const autoFilterRef = attrVal(firstChild(sheetDoc, "autoFilter"), "ref") || undefined;

    // Cells & Rows
    const rowHeightsPx: Record<number, number> = {};
    const hiddenRows: number[] = [];
    const cells: XlsxCellView[] = [];
    let maxRow = 0;
    let maxCol = 0;
    let formulaCount = 0;

    const sheetData = firstChild(sheetDoc, "sheetData");
    const rowNodes = childElements(sheetData, "row");
    const sharedFormulas = new Map<string, { formula: string; baseRow: number; baseCol: number }>();
    let seqRowNum = 0;

    for (const rEl of rowNodes) {
      seqRowNum++;
      const rowNum = numAttr(rEl, "r") ?? seqRowNum;
      if (rowNum > MAX_ROWS_PER_SHEET) {
        truncated = true;
        continue;
      }
      const ht = numAttr(rEl, "ht");
      if (ht !== undefined && ht > 0) {
        rowHeightsPx[rowNum] = Math.max(16, Math.round((ht * 96) / 72));
      }
      const hiddenAttr = attrVal(rEl, "hidden");
      if (hiddenAttr === "1" || hiddenAttr === "true") {
        hiddenRows.push(rowNum);
      }

      let seqCol = 0;
      for (const cEl of childElements(rEl, "c")) {
        seqCol++;
        const rawRef = attrVal(cEl, "r");
        const parsedRef = rawRef ? parseCellRef(rawRef) : null;
        const row = parsedRef?.row ?? rowNum;
        const col = parsedRef?.col ?? seqCol;
        if (row > MAX_ROWS_PER_SHEET || col > MAX_COLS_PER_SHEET) {
          truncated = true;
          continue;
        }
        const ref = formatCellRef(row, col);
        maxRow = Math.max(maxRow, row);
        maxCol = Math.max(maxCol, col);

        const sAttr = numAttr(cEl, "s");
        const style = sAttr !== undefined ? cellStyles[sAttr] : undefined;
        const styleNonEmpty = sAttr !== undefined ? Boolean(hasStyle[sAttr]) : false;
        const isDateFmtCell = sAttr !== undefined ? Boolean(isDateStyle[sAttr]) : false;

        const tAttr = attrVal(cEl, "t") || "";
        const fNode = firstChild(cEl, "f");
        const vNode = firstChild(cEl, "v");
        const isNode = firstChild(cEl, "is");
        const vText = vNode ? vNode.text : undefined;

        let raw: XlsxCellView["raw"] = null;
        let valueType: XlsxCellView["valueType"] = "empty";
        let formula: string | undefined;
        let evaluatedValue: XlsxCellView["evaluatedValue"];
        let formattedValue = "";

        let resolvedFormulaText = fNode?.text.trim() ?? "";
        if (fNode) {
          const fType = attrVal(fNode, "t");
          const si = attrVal(fNode, "si");
          if (fType === "shared" && si !== undefined) {
            if (resolvedFormulaText) {
              sharedFormulas.set(si, {
                formula: resolvedFormulaText,
                baseRow: row,
                baseCol: col,
              });
            } else {
              const master = sharedFormulas.get(si);
              if (master) {
                resolvedFormulaText = shiftSharedFormulaOffset(
                  master.formula,
                  row - master.baseRow,
                  col - master.baseCol,
                );
              }
            }
          }
        }

        if (resolvedFormulaText) {
          formulaCount++;
          valueType = "formula";
          formula = resolvedFormulaText.startsWith("=")
            ? resolvedFormulaText
            : `=${resolvedFormulaText}`;
          if (vText !== undefined && vText !== "") {
            if (tAttr === "b") {
              evaluatedValue = vText === "1" || vText.toLowerCase() === "true";
            } else if (tAttr === "e" || tAttr === "str") {
              evaluatedValue = vText;
            } else {
              const num = Number(vText);
              evaluatedValue = Number.isFinite(num) ? num : vText;
            }
            formattedValue = isErrorCode(evaluatedValue)
              ? String(evaluatedValue)
              : formatExcelValue(evaluatedValue, style?.numFmt, date1904);
          } else {
            needsFormulaEval = true;
          }
          raw = formula;
        } else if (tAttr === "s") {
          const idx = vText !== undefined ? Number.parseInt(vText, 10) : -1;
          const strVal = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : "";
          raw = strVal;
          valueType = strVal === "" ? "empty" : "string";
          formattedValue = strVal;
        } else if (tAttr === "inlineStr") {
          const directT = firstChild(isNode, "t");
          const strVal = directT
            ? directT.text
            : childElements(isNode, "r")
                .map((r) => firstChild(r, "t")?.text ?? "")
                .join("");
          raw = strVal;
          valueType = strVal === "" ? "empty" : "string";
          formattedValue = strVal;
        } else if (tAttr === "str") {
          raw = vText ?? "";
          valueType = "string";
          formattedValue = vText ?? "";
        } else if (tAttr === "b") {
          const boolVal = vText === "1" || vText?.toLowerCase() === "true";
          raw = boolVal;
          valueType = "boolean";
          formattedValue = boolVal ? "TRUE" : "FALSE";
        } else if (tAttr === "e") {
          raw = vText ?? "#VALUE!";
          valueType = "error";
          formattedValue = String(raw);
        } else if (vText !== undefined && vText !== "") {
          const num = Number(vText);
          if (Number.isFinite(num)) {
            raw = num;
            valueType = isDateFmtCell ? "date" : "number";
            formattedValue = formatExcelValue(num, style?.numFmt, date1904);
          } else {
            raw = vText;
            valueType = "string";
            formattedValue = vText;
          }
        }

        const hyperlink = cellHyperlinks.get(ref);
        if (valueType !== "empty" || style || hyperlink) {
          cells.push({
            row,
            col,
            ref,
            raw,
            valueType,
            ...(formula ? { formula } : {}),
            ...(evaluatedValue !== undefined ? { evaluatedValue } : {}),
            formattedValue,
            ...(styleNonEmpty ? { style } : {}),
            ...(hyperlink ? { hyperlink } : {}),
          });
        }
      }
    }

    for (const m of merges) {
      maxRow = Math.max(maxRow, m.endRow);
      maxCol = Math.max(maxCol, m.endCol);
    }

    const cleanHeaderFooter = (raw?: string): string | undefined => {
      if (!raw) return undefined;
      const cleaned = raw
        .replace(/&"(?:[^"]|\\")*"/g, "")
        .replace(/&[LCRBIEKUSPAFNDT\d+-]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return cleaned || undefined;
    };
    const hfNode = firstChild(sheetDoc, "headerFooter");
    const headerText = cleanHeaderFooter(firstChild(hfNode, "oddHeader")?.text);
    const footerText = cleanHeaderFooter(firstChild(hfNode, "oddFooter")?.text);

    const charts: XlsxChartView[] = [];
    const images: XlsxImageView[] = [];
    const drawingEl = firstChild(sheetDoc, "drawing");
    const drawingRelId = drawingEl?.attrs["r:id"] || drawingEl?.attrs.id;
    const drawingRel = drawingRelId ? sheetRels.get(drawingRelId) : undefined;
    const drawingPath =
      drawingRel && !drawingRel.external
        ? resolveZipTarget(sheetPath, drawingRel.target)
        : null;
    if (drawingPath) {
      const drawingXml = readZipEntryText(zip, drawingPath);
      const drawingDoc = drawingXml ? parseXml(drawingXml) : null;
      if (drawingDoc) {
        const dFile = path.posix.basename(drawingPath);
        const dDir = path.posix.dirname(drawingPath);
        const drawingRels = parseRelationships(zip, path.posix.join(dDir, "_rels", `${dFile}.rels`));
        const anchorToRef = (anchorNode: XmlNode | undefined): string | undefined => {
          if (!anchorNode) return undefined;
          const c = Number(firstChild(anchorNode, "col")?.text ?? "");
          const r = Number(firstChild(anchorNode, "row")?.text ?? "");
          if (!Number.isFinite(c) || !Number.isFinite(r)) return undefined;
          return formatCellRef(r + 1, c + 1);
        };
        const anchorToOffsets = (
          anchorNode: XmlNode | undefined,
        ): { x?: number; y?: number } => {
          if (!anchorNode) return {};
          const rawX = Number(firstChild(anchorNode, "colOff")?.text ?? "");
          const rawY = Number(firstChild(anchorNode, "rowOff")?.text ?? "");
          return {
            ...(Number.isFinite(rawX) && rawX > 0
              ? { x: Math.round(rawX / EMU_PER_PIXEL) }
              : {}),
            ...(Number.isFinite(rawY) && rawY > 0
              ? { y: Math.round(rawY / EMU_PER_PIXEL) }
              : {}),
          };
        };
        for (const anchor of [
          ...childElements(drawingDoc, "twoCellAnchor"),
          ...childElements(drawingDoc, "oneCellAnchor"),
          ...childElements(drawingDoc, "absoluteAnchor"),
        ]) {
          const fromNode = firstChild(anchor, "from");
          const toNode = firstChild(anchor, "to");
          const fromCell =
            anchorToRef(fromNode) ??
            (anchor.local === "absoluteAnchor" ? "A1" : undefined);
          const toCell = anchorToRef(toNode);
          const fromOff = anchorToOffsets(fromNode);
          const toOff = anchorToOffsets(toNode);
          const anchorPos = anchor.local === "absoluteAnchor" ? firstChild(anchor, "pos") : undefined;
          const posX = numAttr(anchorPos, "x");
          const posY = numAttr(anchorPos, "y");
          const MAX_ANCHOR_PX = 100_000;
          const clampPx = (v: number, min = 0) => Math.max(min, Math.min(MAX_ANCHOR_PX, Math.round(v)));
          const offsetXPx = posX !== undefined ? clampPx(posX / EMU_PER_PIXEL) : undefined;
          const offsetYPx = posY !== undefined ? clampPx(posY / EMU_PER_PIXEL) : undefined;
          const anchorExt = firstChild(anchor, "ext");
          const anchorCx = numAttr(anchorExt, "cx");
          const anchorCy = numAttr(anchorExt, "cy");
          const anchorWidthPx = anchorCx
            ? clampPx(anchorCx / EMU_PER_PIXEL, 16)
            : undefined;
          const anchorHeightPx = anchorCy
            ? clampPx(anchorCy / EMU_PER_PIXEL, 16)
            : undefined;
          for (const chartRefNode of collectDescendants(anchor, "chart")) {
            const chartRelId = chartRefNode.attrs["r:id"] || chartRefNode.attrs.id;
            if (!chartRelId) continue;
            const cRel = drawingRels.get(chartRelId);
            const chartPath =
              cRel && !cRel.external ? resolveZipTarget(drawingPath, cRel.target) : null;
            const parsedChart = chartPath
              ? parseDrawingChartXml(zip, chartPath, themeColors)
              : null;
            if (parsedChart) {
              charts.push({
                ...parsedChart,
                ...(fromCell ? { fromCell } : {}),
                ...(toCell ? { toCell } : {}),
                ...(fromOff.x !== undefined ? { fromOffsetXPx: fromOff.x } : {}),
                ...(fromOff.y !== undefined ? { fromOffsetYPx: fromOff.y } : {}),
                ...(toOff.x !== undefined ? { toOffsetXPx: toOff.x } : {}),
                ...(toOff.y !== undefined ? { toOffsetYPx: toOff.y } : {}),
                ...(offsetXPx !== undefined ? { offsetXPx } : {}),
                ...(offsetYPx !== undefined ? { offsetYPx } : {}),
                ...(anchorWidthPx ? { widthPx: anchorWidthPx } : {}),
                ...(anchorHeightPx ? { heightPx: anchorHeightPx } : {}),
              });
            }
          }
          for (const picNode of collectDescendants(anchor, "pic")) {
            const blip = collectDescendants(picNode, "blip")[0];
            const imgRelId = blip?.attrs["r:embed"] || blip?.attrs.embed;
            const iRel = imgRelId ? drawingRels.get(imgRelId) : undefined;
            const imgPath = iRel && !iRel.external ? resolveZipTarget(drawingPath, iRel.target) : null;
            const dataUri =
              imgPath && mediaState.count < MAX_MEDIA_COUNT
                ? loadSafeMediaDataUri(zip, imgPath, mediaState) ?? undefined
                : undefined;
            const cNvPr = collectDescendants(picNode, "cNvPr")[0];
            const alt = cNvPr?.attrs.descr || cNvPr?.attrs.name || undefined;
            const spPrNode = firstChild(picNode, "spPr");
            const xfrmNode = spPrNode ? firstChild(spPrNode, "xfrm") : undefined;
            const picExt = xfrmNode ? firstChild(xfrmNode, "ext") : collectDescendants(picNode, "ext").find((n) => numAttr(n, "cx") !== undefined || numAttr(n, "cy") !== undefined);
            const cx = numAttr(picExt, "cx") ?? numAttr(anchorExt, "cx");
            const cy = numAttr(picExt, "cy") ?? numAttr(anchorExt, "cy");
            images.push({
              ...(fromCell ? { fromCell } : {}),
              ...(toCell ? { toCell } : {}),
              ...(fromOff.x !== undefined ? { fromOffsetXPx: fromOff.x } : {}),
              ...(fromOff.y !== undefined ? { fromOffsetYPx: fromOff.y } : {}),
              ...(toOff.x !== undefined ? { toOffsetXPx: toOff.x } : {}),
              ...(toOff.y !== undefined ? { toOffsetYPx: toOff.y } : {}),
              ...(offsetXPx !== undefined ? { offsetXPx } : {}),
              ...(offsetYPx !== undefined ? { offsetYPx } : {}),
              ...(alt ? { alt } : {}),
              ...(cx ? { widthPx: clampPx(cx / EMU_PER_PIXEL, 16) } : {}),
              ...(cy ? { heightPx: clampPx(cy / EMU_PER_PIXEL, 16) } : {}),
              ...(dataUri ? { dataUri } : {}),
            });
          }
        }
      }
    }

    sheets.push({
      name,
      index: sIdx,
      state,
      rowCount: maxRow,
      colCount: maxCol,
      formulaCount,
      showGridLines,
      frozenRows,
      frozenCols,
      ...(tabColor ? { tabColor } : {}),
      ...(autoFilterRef ? { autoFilterRef } : {}),
      ...(headerText ? { headerText } : {}),
      ...(footerText ? { footerText } : {}),
      colWidthsPx,
      rowHeightsPx,
      hiddenRows,
      merges,
      cells,
      ...(charts.length > 0 ? { charts } : {}),
      ...(images.length > 0 ? { images } : {}),
    });
  }

  if (needsFormulaEval) {
    evaluateSheetFormulas(sheets, { preserveCachedOnUnsupported: true, date1904 });
  }

  return {
    kind: "xlsx",
    format: ext === ".xlsm" ? "xlsm" : "xlsx",
    title: core.title,
    author: core.author,
    activeSheetIndex: Math.max(0, Math.min(activeTabRaw, Math.max(0, sheets.length - 1))),
    sheets,
    ...(truncated ? { truncated: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// RFC-4180 CSV / TSV Parser
// ---------------------------------------------------------------------------

function detectDelimiter(text: string): "," | "\t" | ";" {
  const sampleLines = text.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(0, 10);
  if (sampleLines.length === 0) return ",";
  let tabs = 0;
  let commas = 0;
  let semis = 0;
  for (const line of sampleLines) {
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') i++;
        else inQuotes = !inQuotes;
      } else if (!inQuotes) {
        if (ch === "\t") tabs++;
        else if (ch === ",") commas++;
        else if (ch === ";") semis++;
      }
    }
  }
  if (tabs > commas && tabs >= semis && tabs > 0) return "\t";
  if (semis > commas && semis > 0) return ";";
  return ",";
}

export function parseCsvRows(text: string, delimiter: string, maxRows?: number): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  const len = text.length;
  const delimCode = delimiter.charCodeAt(0);

  while (i < len) {
    if (maxRows !== undefined && rows.length >= maxRows) {
      return rows;
    }

    if (inQuotes) {
      const qIdx = text.indexOf('"', i);
      if (qIdx < 0) {
        field += text.slice(i);
        i = len;
        break;
      }
      if (qIdx > i) {
        field += text.slice(i, qIdx);
      }
      if (text.charCodeAt(qIdx + 1) === 34) {
        field += '"';
        i = qIdx + 2;
      } else {
        inQuotes = false;
        i = qIdx + 1;
      }
      continue;
    }

    const code = text.charCodeAt(i);
    if (code === 34 && field.length === 0) {
      inQuotes = true;
      i++;
      continue;
    }
    if (code === delimCode) {
      currentRow.push(field);
      field = "";
      i++;
      continue;
    }
    if (code === 13) {
      currentRow.push(field);
      rows.push(currentRow);
      currentRow = [];
      field = "";
      i += text.charCodeAt(i + 1) === 10 ? 2 : 1;
      continue;
    }
    if (code === 10) {
      currentRow.push(field);
      rows.push(currentRow);
      currentRow = [];
      field = "";
      i++;
      continue;
    }

    // Scan contiguous unquoted run up to delimiter or newline
    const runStart = i;
    i++;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === delimCode || c === 10 || c === 13) break;
      i++;
    }
    field += text.slice(runStart, i);
  }

  if ((maxRows === undefined || rows.length < maxRows) && (field.length > 0 || currentRow.length > 0)) {
    currentRow.push(field);
    rows.push(currentRow);
  }
  return rows;
}

function classifyDelimitedCell(rawStr: string, row: number, col: number): XlsxCellView {
  const ref = formatCellRef(row, col);
  const trimmed = rawStr.trim();
  if (trimmed === "") {
    return { row, col, ref, raw: "", valueType: "empty", formattedValue: "" };
  }
  const upper = trimmed.toUpperCase();
  if (upper === "TRUE" || upper === "FALSE") {
    const b = upper === "TRUE";
    return { row, col, ref, raw: b, valueType: "boolean", formattedValue: upper };
  }
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed) && !/^-?0\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      return {
        row,
        col,
        ref,
        raw: num,
        valueType: "number",
        formattedValue: formatExcelValue(num),
      };
    }
  }
  if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?$/.test(trimmed)) {
    return { row, col, ref, raw: trimmed, valueType: "date", formattedValue: trimmed };
  }
  return { row, col, ref, raw: rawStr, valueType: "string", formattedValue: rawStr };
}

export function parseDelimitedSpreadsheet(
  buf: Buffer,
  delimiterHint?: "," | "\t" | ";",
): RealXlsxView {
  let text = buf.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const delimiter = delimiterHint ?? detectDelimiter(text);
  const parsedRows = parseCsvRows(text, delimiter, MAX_ROWS_PER_SHEET + 1);

  let truncated = parsedRows.length > MAX_ROWS_PER_SHEET;
  const limitedRows = truncated ? parsedRows.slice(0, MAX_ROWS_PER_SHEET) : parsedRows;
  const cells: XlsxCellView[] = [];
  let maxCol = 0;

  for (let r = 0; r < limitedRows.length; r++) {
    const rowArr = limitedRows[r];
    if (rowArr.length > MAX_COLS_PER_SHEET) truncated = true;
    const colLimit = Math.min(rowArr.length, MAX_COLS_PER_SHEET);
    maxCol = Math.max(maxCol, colLimit);
    for (let c = 0; c < colLimit; c++) {
      const cell = classifyDelimitedCell(rowArr[c] ?? "", r + 1, c + 1);
      if (cell.valueType !== "empty") cells.push(cell);
    }
  }

  return {
    kind: "xlsx",
    format: delimiter === "\t" ? "tsv" : "csv",
    activeSheetIndex: 0,
    sheets: [
      {
        name: "Sheet1",
        index: 0,
        state: "visible",
        rowCount: limitedRows.length,
        colCount: maxCol,
        formulaCount: 0,
        showGridLines: true,
        frozenRows: 0,
        frozenCols: 0,
        colWidthsPx: {},
        rowHeightsPx: {},
        hiddenRows: [],
        merges: [],
        cells,
      },
    ],
    ...(truncated ? { truncated: true } : {}),
  };
}

export function formatSpreadsheetTextFromView(view: RealXlsxView): string {
  const blocks: string[] = [];
  for (const sheet of view.sheets) {
    const cellMap = new Map<string, XlsxCellView>();
    for (const c of sheet.cells) cellMap.set(`${c.row}:${c.col}`, c);

    const lines: string[] = [];
    const maxR = Math.min(sheet.rowCount, 500);
    const maxC = Math.min(sheet.colCount, 50);
    for (let r = 1; r <= maxR; r++) {
      const rowVals: string[] = [];
      let hasContent = false;
      for (let c = 1; c <= maxC; c++) {
        const cell = cellMap.get(`${r}:${c}`);
        const txt = cell?.formattedValue ?? "";
        if (txt) hasContent = true;
        rowVals.push(txt);
      }
      if (hasContent) lines.push(rowVals.join("\t"));
    }
    const header = `=== Sheet: ${sheet.name} (${sheet.rowCount}x${sheet.colCount}, ${sheet.formulaCount} formulas) ===`;
    blocks.push(lines.length > 0 ? `${header}\n${lines.join("\n")}` : `${header}\n(empty)`);
  }

  let out = blocks.join("\n\n");
  if (out.length > 50_000) {
    out = out.slice(0, 50_000) + "\n…[content truncated]";
  }
  return out;
}

export async function extractSpreadsheetText(
  absPath: string,
): Promise<{ type: "xlsx" | "csv"; text: string }> {
  const ext = path.extname(absPath).toLowerCase();
  const buf = await fs.readFile(absPath);
  const isDelimited = ext === ".csv" || ext === ".tsv";
  const view = isDelimited
    ? parseDelimitedSpreadsheet(buf, ext === ".tsv" ? "\t" : undefined)
    : parseXlsxBuffer(buf, ext === ".xlsm" ? ".xlsm" : ".xlsx");

  return {
    type: isDelimited ? "csv" : "xlsx",
    text: formatSpreadsheetTextFromView(view),
  };
}

export interface XlsxWindowOptions {
  sheetIndex?: number;
  rowStart?: number;
  rowEnd?: number;
  windowSize?: number;
  thresholdCells?: number;
  thresholdRows?: number;
}

/**
 * Slices a parsed workbook view into a bounded active-sheet row window when the
 * workbook exceeds size thresholds, keeping small spreadsheets unwindowed.
 */
export function sliceXlsxViewWindow(
  view: RealXlsxView,
  options: XlsxWindowOptions = {},
): RealXlsxView {
  const thresholdCells = options.thresholdCells ?? 1500;
  const thresholdRows = options.thresholdRows ?? 400;
  let totalCells = 0;
  let maxRows = 0;
  for (const s of view.sheets) {
    totalCells += s.cells.length;
    if (s.rowCount > maxRows) maxRows = s.rowCount;
  }
  if (totalCells <= thresholdCells && maxRows <= thresholdRows && options.sheetIndex === undefined) {
    return view;
  }

  const windowSize = Math.max(50, Math.min(2000, options.windowSize ?? 400));
  const targetIdx =
    options.sheetIndex !== undefined
      ? Math.max(0, Math.min(options.sheetIndex, Math.max(0, view.sheets.length - 1)))
      : view.activeSheetIndex;
  const rowStart = Math.max(1, options.rowStart ?? 1);
  const rowEnd = Math.max(rowStart, options.rowEnd ?? rowStart + windowSize - 1);

  return {
    ...view,
    sheets: view.sheets.map((sheet, idx) => {
      if (idx !== targetIdx) {
        return {
          ...sheet,
          cells: [],
          window: {
            rowStart: 0,
            rowEnd: 0,
            totalRows: sheet.rowCount,
            hasMore: sheet.rowCount > 0,
            deferred: true,
          },
        };
      }
      const clampedEnd = Math.min(Math.max(rowEnd, sheet.frozenRows), Math.max(sheet.rowCount, rowEnd));
      const windowedCells = sheet.cells.filter(
        (c) => c.row <= sheet.frozenRows || (c.row >= rowStart && c.row <= clampedEnd),
      );
      return {
        ...sheet,
        cells: windowedCells,
        window: {
          rowStart,
          rowEnd: Math.min(clampedEnd, sheet.rowCount),
          totalRows: sheet.rowCount,
          hasMore: clampedEnd < sheet.rowCount,
          deferred: false,
        },
      };
    }),
  };
}

export function extractXlsxSheetWindow(
  view: RealXlsxView,
  sheetIndex: number,
  rowStart: number,
  rowEnd: number,
): {
  sheetIndex: number;
  rowStart: number;
  rowEnd: number;
  totalRows: number;
  hasMore: boolean;
  cells: XlsxCellView[];
} {
  const sheet =
    view.sheets.find((s) => s.index === sheetIndex) ??
    view.sheets[Math.max(0, Math.min(sheetIndex, view.sheets.length - 1))];
  if (!sheet) {
    return { sheetIndex, rowStart: 1, rowEnd: 0, totalRows: 0, hasMore: false, cells: [] };
  }
  const safeStart = Math.max(1, rowStart);
  const safeEnd = Math.max(safeStart, rowEnd);
  const cells = sheet.cells.filter(
    (c) => c.row <= sheet.frozenRows || (c.row >= safeStart && c.row <= safeEnd),
  );
  return {
    sheetIndex: sheet.index,
    rowStart: safeStart,
    rowEnd: Math.min(safeEnd, sheet.rowCount),
    totalRows: sheet.rowCount,
    hasMore: safeEnd < sheet.rowCount,
    cells,
  };
}

// ---------------------------------------------------------------------------
// Formula Reference Shifting (Row / Column Insert / Delete + Sheet Rename)
// ---------------------------------------------------------------------------

function shiftFormulaRefString(
  formula: string,
  targetSheetName: string,
  currentSheetName: string,
  mode: "insertRow" | "deleteRow" | "insertCol" | "deleteCol",
  index: number,
  count: number,
): string {
  const targetLow = targetSheetName.toLowerCase();
  const curLow = currentSheetName.toLowerCase();
  // Match string literals (skip), quoted sheet+ref, unquoted sheet+ref, or bare ref
  const tokenRe =
    /"(?:""|[^"])*"|('(?:''|[^'])*'!|[A-Za-z0-9_.$]+!)?(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?::(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7}))?/g;

  const shiftCoord = (
    c: number,
    r: number,
  ): { c: number; r: number; deleted: boolean } => {
    if (mode === "insertRow") {
      return { c, r: r >= index ? r + count : r, deleted: false };
    }
    if (mode === "deleteRow") {
      if (r >= index && r < index + count) return { c, r, deleted: true };
      return { c, r: r >= index + count ? r - count : r, deleted: false };
    }
    if (mode === "insertCol") {
      return { c: c >= index ? c + count : c, r, deleted: false };
    }
    // deleteCol
    if (c >= index && c < index + count) return { c, r, deleted: true };
    return { c: c >= index + count ? c - count : c, r, deleted: false };
  };

  return formula.replace(
    tokenRe,
    (
      full,
      sheetPrefix: string | undefined,
      absC1: string,
      col1Str: string,
      absR1: string,
      row1Str: string,
      absC2: string | undefined,
      col2Str: string | undefined,
      absR2: string | undefined,
      row2Str: string | undefined,
    ) => {
      if (full.startsWith('"')) return full;
      const prefixSheet = sheetPrefix
        ? sheetPrefix.slice(0, -1).replace(/^'|'$/g, "").replace(/''/g, "'")
        : undefined;
      const applies = prefixSheet
        ? prefixSheet.toLowerCase() === targetLow
        : curLow === targetLow;
      if (!applies) return full;

      const c1 = colLettersToIndex(col1Str);
      const r1 = Number.parseInt(row1Str, 10);
      if (c1 < 1 || r1 < 1) return full;

      if (!col2Str || !row2Str) {
        const s1 = shiftCoord(c1, r1);
        if (s1.deleted) return "#REF!";
        return `${sheetPrefix ?? ""}${absC1}${colIndexToLetters(s1.c)}${absR1}${s1.r}`;
      }

      const c2 = colLettersToIndex(col2Str);
      const r2 = Number.parseInt(row2Str, 10);
      if (c2 < 1 || r2 < 1) return full;

      if (mode === "deleteRow" && r1 >= index && r2 < index + count) return "#REF!";
      if (mode === "deleteCol" && c1 >= index && c2 < index + count) return "#REF!";

      const adjustRangeEnd = (val: number, startVal: number, isEnd: boolean) => {
        if (mode === "insertRow" || mode === "insertCol") {
          return val >= index ? val + count : val;
        }
        // delete
        if (val >= index && val < index + count) {
          return isEnd ? Math.max(startVal, index - 1) : index;
        }
        return val >= index + count ? val - count : val;
      };

      const nc1 = mode === "insertCol" || mode === "deleteCol" ? adjustRangeEnd(c1, c1, false) : c1;
      const nc2 = mode === "insertCol" || mode === "deleteCol" ? adjustRangeEnd(c2, c1, true) : c2;
      const nr1 = mode === "insertRow" || mode === "deleteRow" ? adjustRangeEnd(r1, r1, false) : r1;
      const nr2 = mode === "insertRow" || mode === "deleteRow" ? adjustRangeEnd(r2, r1, true) : r2;

      return (
        `${sheetPrefix ?? ""}` +
        `${absC1}${colIndexToLetters(nc1)}${absR1}${nr1}:` +
        `${absC2 ?? ""}${colIndexToLetters(nc2)}${absR2 ?? ""}${nr2}`
      );
    },
  );
}

function renameSheetInFormula(formula: string, oldName: string, newName: string): string {
  const oldLow = oldName.toLowerCase();
  const formattedNew = /^[A-Za-z_][A-Za-z0-9_]*$/.test(newName)
    ? newName
    : `'${newName.replace(/'/g, "''")}'`;
  return formula.replace(
    /"(?:""|[^"])*"|('(?:''|[^'])*'|[A-Za-z0-9_.$]+)!/g,
    (full, sName: string | undefined) => {
      if (full.startsWith('"') || !sName) return full;
      const clean = sName.replace(/^'|'$/g, "").replace(/''/g, "'");
      return clean.toLowerCase() === oldLow ? `${formattedNew}!` : full;
    },
  );
}

// ---------------------------------------------------------------------------
// Mutable Workbook Model + Complete OOXML / CSV Serializer
// ---------------------------------------------------------------------------

interface MutableCell {
  row: number;
  col: number;
  raw: string | number | boolean | null;
  valueType: XlsxCellView["valueType"];
  formula?: string;
  evaluatedValue?: string | number | boolean | null;
  style?: XlsxCellStyle;
  hyperlink?: string;
}

interface PendingXlsxChart {
  chartType: "bar" | "col" | "line" | "scatter" | "pie";
  title?: string;
  fromRow: number; // 0-based
  fromCol: number; // 0-based
  toRow: number;   // 0-based
  toCol: number;   // 0-based
  categoriesRange?: string;
  series: XlsxChartSeriesInput[];
  xAxisTitle?: string;
  yAxisTitle?: string;
  logX?: boolean;
  logY?: boolean;
}

interface PendingXlsxImage {
  imgExt: string;
  mime: string;
  imgBytes: Buffer;
  fromRow: number; // 0-based
  fromCol: number; // 0-based
  toRow?: number;  // 0-based
  toCol?: number;  // 0-based
  widthPx: number;
  heightPx: number;
  alt: string;
}

interface MutableSheet {
  name: string;
  state: "visible" | "hidden" | "veryHidden";
  showGridLines: boolean;
  frozenRows: number;
  frozenCols: number;
  tabColor?: string;
  autoFilterRef?: string;
  headerText?: string;
  footerText?: string;
  colWidthsChars: Map<number, number>;
  rowHeightsPt: Map<number, number>;
  hiddenRows: Set<number>;
  merges: XlsxMergeRange[];
  cells: Map<string, MutableCell>;
  existingSheetPath?: string;
  preservedTailXml?: string;
  existingCharts?: XlsxChartView[];
  existingImages?: XlsxImageView[];
  pendingCharts: PendingXlsxChart[];
  pendingImages: PendingXlsxImage[];
}

function resolveSheetTarget(
  sheets: MutableSheet[],
  activeIdx: number,
  sheetName?: string,
): { sheet: MutableSheet; index: number } {
  if (!sheetName) {
    const sheet = sheets[activeIdx] ?? sheets[0];
    if (!sheet) throw new Error("Workbook has no sheets.");
    return { sheet, index: sheets.indexOf(sheet) };
  }
  const idx = sheets.findIndex((s) => s.name.toLowerCase() === sheetName.toLowerCase());
  if (idx < 0) {
    throw new Error(`Sheet "${sheetName}" not found.`);
  }
  return { sheet: sheets[idx], index: idx };
}

function toViewSheets(sheets: MutableSheet[]): XlsxSheetView[] {
  return sheets.map((s, idx) => {
    let maxR = 0;
    let maxC = 0;
    let formulaCount = 0;
    const cells: XlsxCellView[] = [];
    for (const c of s.cells.values()) {
      maxR = Math.max(maxR, c.row);
      maxC = Math.max(maxC, c.col);
      if (c.valueType === "formula") formulaCount++;
      cells.push({
        row: c.row,
        col: c.col,
        ref: formatCellRef(c.row, c.col),
        raw: c.raw,
        valueType: c.valueType,
        ...(c.formula ? { formula: c.formula } : {}),
        ...(c.evaluatedValue !== undefined ? { evaluatedValue: c.evaluatedValue } : {}),
        formattedValue:
          c.valueType === "formula"
            ? isErrorCode(c.evaluatedValue)
              ? String(c.evaluatedValue)
              : formatExcelValue(c.evaluatedValue ?? null, c.style?.numFmt)
            : formatExcelValue(c.raw, c.style?.numFmt),
        ...(c.style && Object.keys(c.style).length > 0 ? { style: c.style } : {}),
        ...(c.hyperlink ? { hyperlink: c.hyperlink } : {}),
      });
    }
    for (const m of s.merges) {
      maxR = Math.max(maxR, m.endRow);
      maxC = Math.max(maxC, m.endCol);
    }
    const colWidthsPx: Record<number, number> = {};
    for (const [col, w] of s.colWidthsChars.entries()) {
      colWidthsPx[col] = Math.max(24, Math.round(w * 7 + 5));
    }
    const rowHeightsPx: Record<number, number> = {};
    for (const [row, h] of s.rowHeightsPt.entries()) {
      rowHeightsPx[row] = Math.max(16, Math.round((h * 96) / 72));
    }
    return {
      name: s.name,
      index: idx,
      state: s.state,
      rowCount: maxR,
      colCount: maxC,
      formulaCount,
      showGridLines: s.showGridLines,
      frozenRows: s.frozenRows,
      frozenCols: s.frozenCols,
      ...(s.tabColor ? { tabColor: s.tabColor } : {}),
      ...(s.autoFilterRef ? { autoFilterRef: s.autoFilterRef } : {}),
      ...(s.headerText ? { headerText: s.headerText } : {}),
      ...(s.footerText ? { footerText: s.footerText } : {}),
      colWidthsPx,
      rowHeightsPx,
      hiddenRows: Array.from(s.hiddenRows).sort((a, b) => a - b),
      merges: s.merges.map((m) => ({ ...m })),
      cells,
      ...(s.existingCharts && s.existingCharts.length > 0 ? { charts: s.existingCharts } : {}),
      ...(s.existingImages && s.existingImages.length > 0 ? { images: s.existingImages } : {}),
    };
  });
}

function recalculateWorkbook(sheets: MutableSheet[]): void {
  const views = toViewSheets(sheets);
  evaluateSheetFormulas(views);
  for (let i = 0; i < sheets.length; i++) {
    for (const vc of views[i].cells) {
      if (vc.valueType === "formula") {
        const mc = sheets[i].cells.get(`${vc.row}:${vc.col}`);
        if (mc) mc.evaluatedValue = vc.evaluatedValue;
      }
    }
  }
}

function setMutableCellValue(
  sheet: MutableSheet,
  row: number,
  col: number,
  val: string | number | boolean | null,
): void {
  const key = `${row}:${col}`;
  const existing = sheet.cells.get(key);
  if (val === null) {
    if (existing?.style) {
      existing.raw = null;
      existing.valueType = "empty";
      delete existing.formula;
      delete existing.evaluatedValue;
    } else {
      sheet.cells.delete(key);
    }
    return;
  }

  let valueType: XlsxCellView["valueType"] = "string";
  let raw: MutableCell["raw"] = val;
  let formula: string | undefined;

  if (typeof val === "number") {
    valueType = existing?.style?.numFmt && isDateNumFmt(existing.style.numFmt) ? "date" : "number";
  } else if (typeof val === "boolean") {
    valueType = "boolean";
  } else if (typeof val === "string") {
    if (val.startsWith("=")) {
      valueType = "formula";
      formula = val;
      raw = val;
    } else if (val === "") {
      valueType = "empty";
    } else if (/^#(DIV\/0!|VALUE!|REF!|NAME\?|N\/A|NUM!|CIRC!|NULL!)$/.test(val)) {
      valueType = "error";
    } else {
      valueType = "string";
    }
  }

  sheet.cells.set(key, {
    row,
    col,
    raw,
    valueType,
    ...(formula ? { formula } : {}),
    ...(existing?.style ? { style: existing.style } : {}),
    ...(existing?.hyperlink ? { hyperlink: existing.hyperlink } : {}),
  });
}

function formatBorderCssSpec(
  styleVal?: XlsxBorderStyle,
  colorVal?: string,
): string {
  const width =
    styleVal === "thick" ? "3px" : styleVal === "medium" ? "2px" : "1px";
  const lineStyle =
    styleVal === "dashed"
      ? "dashed"
      : styleVal === "dotted"
      ? "dotted"
      : styleVal === "double"
      ? "double"
      : "solid";
  return `${width} ${lineStyle} ${normalizeHex6(colorVal) || "#CBD5E1"}`;
}

function resolveExplicitBorderSide(
  val: string | boolean | undefined,
  defaultCss: string,
  defaultStyle?: XlsxBorderStyle,
): { set: boolean; css?: string } {
  if (val === undefined) return { set: false };
  if (val === false || val === "none") return { set: true, css: undefined };
  if (val === true) return { set: true, css: defaultCss };
  const trimmed = val.trim();
  if (/^#?[0-9a-fA-F]{3,8}$/.test(trimmed)) {
    return { set: true, css: formatBorderCssSpec(defaultStyle, trimmed) };
  }
  return { set: true, css: trimmed };
}

function applyStyleToRange(
  sheet: MutableSheet,
  range: XlsxMergeRange,
  spec: XlsxApplyStyleSpec,
): void {
  const rawNumFmt = spec.numFmt ?? spec.numberFormat ?? spec.format;
  const resolvedFmt = resolveNumFmtAlias(rawNumFmt);
  const rawColor = spec.color ?? spec.textColor ?? spec.fontColor;
  const rawFill = spec.fillColor ?? spec.backgroundColor ?? spec.bgColor ?? spec.fill;
  const effectiveBorderStyle = spec.borderStyle ?? spec.borders?.style;
  const effectiveBorderColor = spec.borderColor ?? spec.borders?.color;
  const borderCss = formatBorderCssSpec(effectiveBorderStyle, effectiveBorderColor);

  for (let r = range.startRow; r <= range.endRow; r++) {
    for (let c = range.startCol; c <= range.endCol; c++) {
      const key = `${r}:${c}`;
      const existing = sheet.cells.get(key) ?? {
        row: r,
        col: c,
        raw: null,
        valueType: "empty" as const,
      };
      const nextStyle: XlsxCellStyle = { ...(existing.style ?? {}) };
      if (spec.bold !== undefined) nextStyle.bold = spec.bold;
      if (spec.italic !== undefined) nextStyle.italic = spec.italic;
      if (spec.underline !== undefined) nextStyle.underline = spec.underline;
      if (spec.strike !== undefined) nextStyle.strike = spec.strike;
      if (spec.fontFamily !== undefined) nextStyle.fontFamily = spec.fontFamily;
      if (spec.fontSizePt !== undefined) nextStyle.fontSizePt = spec.fontSizePt;
      if (rawColor !== undefined) nextStyle.color = normalizeHex6(rawColor) ?? rawColor;
      if (rawFill !== undefined) {
        nextStyle.fillColor = normalizeHex6(rawFill) ?? rawFill;
      }
      if (spec.horizontalAlign !== undefined) nextStyle.horizontalAlign = spec.horizontalAlign;
      if (spec.verticalAlign !== undefined) nextStyle.verticalAlign = spec.verticalAlign;
      if (spec.wrapText !== undefined) nextStyle.wrapText = spec.wrapText;
      if (resolvedFmt !== undefined) nextStyle.numFmt = resolvedFmt;

      const borders = { ...(nextStyle.borders ?? {}) };
      let changedBorder = false;
      const bObj = spec.borders;
      const topSide = resolveExplicitBorderSide(
        bObj?.top ?? bObj?.all ?? (spec.borderAll || spec.borderTop || (spec.borderOutline && r === range.startRow) ? true : undefined),
        borderCss,
        effectiveBorderStyle,
      );
      if (topSide.set) {
        if (topSide.css) borders.top = topSide.css;
        else delete borders.top;
        changedBorder = true;
      }
      const bottomSide = resolveExplicitBorderSide(
        bObj?.bottom ?? bObj?.all ?? (spec.borderAll || spec.borderBottom || (spec.borderOutline && r === range.endRow) ? true : undefined),
        borderCss,
        effectiveBorderStyle,
      );
      if (bottomSide.set) {
        if (bottomSide.css) borders.bottom = bottomSide.css;
        else delete borders.bottom;
        changedBorder = true;
      }
      const leftSide = resolveExplicitBorderSide(
        bObj?.left ?? bObj?.all ?? (spec.borderAll || spec.borderLeft || (spec.borderOutline && c === range.startCol) ? true : undefined),
        borderCss,
        effectiveBorderStyle,
      );
      if (leftSide.set) {
        if (leftSide.css) borders.left = leftSide.css;
        else delete borders.left;
        changedBorder = true;
      }
      const rightSide = resolveExplicitBorderSide(
        bObj?.right ?? bObj?.all ?? (spec.borderAll || spec.borderRight || (spec.borderOutline && c === range.endCol) ? true : undefined),
        borderCss,
        effectiveBorderStyle,
      );
      if (rightSide.set) {
        if (rightSide.css) borders.right = rightSide.css;
        else delete borders.right;
        changedBorder = true;
      }
      if (changedBorder) {
        if (Object.keys(borders).length > 0) nextStyle.borders = borders;
        else delete nextStyle.borders;
      }

      existing.style = nextStyle;
      if (existing.valueType === "number" && resolvedFmt && isDateNumFmt(resolvedFmt)) {
        existing.valueType = "date";
      }
      sheet.cells.set(key, existing);
    }
  }
}

function autoFitSheetColumns(
  sheet: MutableSheet,
  minWidth = 8,
  maxWidth = 60,
  padding = 3,
): void {
  const widths = new Map<number, number>();
  for (const c of sheet.cells.values()) {
    const valText =
      c.valueType === "formula"
        ? isErrorCode(c.evaluatedValue)
          ? String(c.evaluatedValue)
          : formatExcelValue(c.evaluatedValue ?? null, c.style?.numFmt)
        : formatExcelValue(c.raw, c.style?.numFmt);
    const maxLine = valText.split(/\r?\n/).reduce((m, line) => Math.max(m, line.length), 0);
    if (maxLine > 0) {
      widths.set(c.col, Math.max(widths.get(c.col) ?? 0, maxLine));
    }
  }
  for (const [col, len] of widths.entries()) {
    const clamped = Math.max(minWidth, Math.min(maxWidth, len + padding));
    sheet.colWidthsChars.set(col, clamped);
  }
}

function buildStylesXml(sheets: MutableSheet[]): {
  xml: string;
  cellStyleIds: Map<string, number>;
  cellKeyId: (sIdx: number, cell: MutableCell) => number;
} {
  const customNumFmts: string[] = [];
  const customNumFmtIdMap = new Map<string, number>();
  const builtinReverse = new Map<string, number>();
  for (const [idStr, code] of Object.entries(BUILTIN_NUM_FMTS)) {
    builtinReverse.set(code, Number(idStr));
  }

  const getNumFmtId = (fmt: string | undefined): number => {
    if (!fmt || fmt === "General") return 0;
    const builtin = builtinReverse.get(fmt);
    if (builtin !== undefined) return builtin;
    const existing = customNumFmtIdMap.get(fmt);
    if (existing !== undefined) return existing;
    const id = 164 + customNumFmts.length;
    customNumFmts.push(fmt);
    customNumFmtIdMap.set(fmt, id);
    return id;
  };

  const fontKeys = new Map<string, number>();
  const fontsXml: string[] = [
    `<font><sz val="11"/><name val="Calibri"/></font>`,
  ];
  const getFontId = (st?: XlsxCellStyle): number => {
    if (!st) return 0;
    const key = `${Boolean(st.bold)}|${Boolean(st.italic)}|${Boolean(st.underline)}|${Boolean(st.strike)}|${st.fontSizePt ?? 11}|${st.fontFamily ?? "Calibri"}|${st.color ?? ""}`;
    if (key === "false|false|false|false|11|Calibri|") return 0;
    const ex = fontKeys.get(key);
    if (ex !== undefined) return ex;
    const parts = [
      st.bold ? "<b/>" : "",
      st.italic ? "<i/>" : "",
      st.underline ? "<u/>" : "",
      st.strike ? "<strike/>" : "",
      `<sz val="${st.fontSizePt ?? 11}"/>`,
      st.color && normalizeHex6(st.color)
        ? `<color rgb="FF${normalizeHex6(st.color)!.slice(1)}"/>`
        : "",
      `<name val="${escapeXmlText(st.fontFamily ?? "Calibri")}"/>`,
    ];
    const id = fontsXml.length;
    fontsXml.push(`<font>${parts.join("")}</font>`);
    fontKeys.set(key, id);
    return id;
  };

  const fillKeys = new Map<string, number>();
  const fillsXml: string[] = [
    `<fill><patternFill patternType="none"/></fill>`,
    `<fill><patternFill patternType="gray125"/></fill>`,
  ];
  const getFillId = (st?: XlsxCellStyle): number => {
    const hex = normalizeHex6(st?.fillColor);
    if (!hex) return 0;
    const ex = fillKeys.get(hex);
    if (ex !== undefined) return ex;
    const id = fillsXml.length;
    fillsXml.push(
      `<fill><patternFill patternType="solid"><fgColor rgb="FF${hex.slice(1)}"/><bgColor indexed="64"/></patternFill></fill>`,
    );
    fillKeys.set(hex, id);
    return id;
  };

  const borderKeys = new Map<string, number>();
  const bordersXml: string[] = [`<border><left/><right/><top/><bottom/><diagonal/></border>`];
  const parseSideTag = (sideName: string, css?: string): string => {
    if (!css) return `<${sideName}/>`;
    const parts = css.trim().split(/\s+/);
    const width = parts[0] || "1px";
    const lineStyle = parts[1] || "solid";
    const colHex = normalizeHex6(parts[2]) || "#CBD5E1";
    const ooxmlStyle =
      lineStyle === "dashed"
        ? "dashed"
        : lineStyle === "dotted"
        ? "dotted"
        : lineStyle === "double"
        ? "double"
        : width.startsWith("3")
        ? "thick"
        : width.startsWith("2")
        ? "medium"
        : "thin";
    return `<${sideName} style="${ooxmlStyle}"><color rgb="FF${colHex.slice(1)}"/></${sideName}>`;
  };
  const getBorderId = (st?: XlsxCellStyle): number => {
    const b = st?.borders;
    if (!b || (!b.top && !b.right && !b.bottom && !b.left)) return 0;
    const key = `${b.left ?? ""}|${b.right ?? ""}|${b.top ?? ""}|${b.bottom ?? ""}`;
    const ex = borderKeys.get(key);
    if (ex !== undefined) return ex;
    const id = bordersXml.length;
    bordersXml.push(
      `<border>${parseSideTag("left", b.left)}${parseSideTag("right", b.right)}${parseSideTag("top", b.top)}${parseSideTag("bottom", b.bottom)}<diagonal/></border>`,
    );
    borderKeys.set(key, id);
    return id;
  };

  const xfKeys = new Map<string, number>();
  const xfsXml: string[] = [
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`,
  ];
  const cellStyleIds = new Map<string, number>();

  const registerCellStyle = (sIdx: number, cell: MutableCell): number => {
    const st = cell.style;
    if (!st || Object.keys(st).length === 0) return 0;
    const numFmtId = getNumFmtId(st.numFmt);
    const fontId = getFontId(st);
    const fillId = getFillId(st);
    const borderId = getBorderId(st);
    const hAlign = st.horizontalAlign ?? "";
    const vAlign =
      st.verticalAlign === "middle"
        ? "center"
        : st.verticalAlign ?? "";
    const wrap = st.wrapText ? "1" : "";
    const xfKey = `${numFmtId}|${fontId}|${fillId}|${borderId}|${hAlign}|${vAlign}|${wrap}`;
    let xfId = xfKeys.get(xfKey);
    if (xfId === undefined) {
      const alignAttrs: string[] = [];
      if (hAlign) alignAttrs.push(`horizontal="${hAlign}"`);
      if (vAlign) alignAttrs.push(`vertical="${vAlign}"`);
      if (wrap) alignAttrs.push(`wrapText="1"`);
      const alignXml =
        alignAttrs.length > 0 ? `<alignment ${alignAttrs.join(" ")}/>` : "";
      const attrs = [
        `numFmtId="${numFmtId}"`,
        `fontId="${fontId}"`,
        `fillId="${fillId}"`,
        `borderId="${borderId}"`,
        `xfId="0"`,
        fontId > 0 ? `applyFont="1"` : "",
        fillId > 0 ? `applyFill="1"` : "",
        borderId > 0 ? `applyBorder="1"` : "",
        numFmtId > 0 ? `applyNumberFormat="1"` : "",
        alignXml ? `applyAlignment="1"` : "",
      ]
        .filter(Boolean)
        .join(" ");
      xfId = xfsXml.length;
      xfsXml.push(alignXml ? `<xf ${attrs}>${alignXml}</xf>` : `<xf ${attrs}/>`);
      xfKeys.set(xfKey, xfId);
    }
    cellStyleIds.set(`${sIdx}:${cell.row}:${cell.col}`, xfId);
    return xfId;
  };

  for (let i = 0; i < sheets.length; i++) {
    for (const c of sheets[i].cells.values()) {
      registerCellStyle(i, c);
    }
  }

  const numFmtsXml =
    customNumFmts.length > 0
      ? `<numFmts count="${customNumFmts.length}">${customNumFmts
          .map((code, idx) => `<numFmt numFmtId="${164 + idx}" formatCode="${escapeXmlText(code)}"/>`)
          .join("")}</numFmts>`
      : "";

  const xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    numFmtsXml +
    `<fonts count="${fontsXml.length}">${fontsXml.join("")}</fonts>` +
    `<fills count="${fillsXml.length}">${fillsXml.join("")}</fills>` +
    `<borders count="${bordersXml.length}">${bordersXml.join("")}</borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="${xfsXml.length}">${xfsXml.join("")}</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `</styleSheet>`;

  return {
    xml,
    cellStyleIds,
    cellKeyId: (sIdx, cell) => cellStyleIds.get(`${sIdx}:${cell.row}:${cell.col}`) ?? 0,
  };
}

function formatSheetRangeFormula(sheetName: string, range: XlsxMergeRange): string {
  const escaped = `'${sheetName.replace(/'/g, "''")}'`;
  return `${escaped}!$${colIndexToLetters(range.startCol)}$${range.startRow}:$${colIndexToLetters(range.endCol)}$${range.endRow}`;
}

function resolveChartRangeData(
  sheets: MutableSheet[],
  defaultSheet: MutableSheet,
  rawRange: string,
): { formula: string; values: Array<string | number | null> } {
  const trimmed = rawRange.trim();
  const bangIdx = trimmed.lastIndexOf("!");
  let targetSheet = defaultSheet;
  let rangePart = trimmed;
  if (bangIdx >= 0) {
    const rawSheet = trimmed.slice(0, bangIdx).trim().replace(/^'|'$/g, "").replace(/''/g, "'");
    const found = sheets.find((s) => s.name.toLowerCase() === rawSheet.toLowerCase());
    if (!found) throw new Error(`Chart references unknown sheet "${rawSheet}".`);
    targetSheet = found;
    rangePart = trimmed.slice(bangIdx + 1).trim();
  }
  const parsed = parseRangeRef(rangePart);
  if (!parsed) throw new Error(`Invalid chart range: "${rawRange}"`);

  const values: Array<string | number | null> = [];
  for (let r = parsed.startRow; r <= parsed.endRow; r++) {
    for (let c = parsed.startCol; c <= parsed.endCol; c++) {
      const cell = targetSheet.cells.get(`${r}:${c}`);
      if (!cell || cell.valueType === "empty") {
        values.push(null);
      } else if (cell.valueType === "formula") {
        const ev = cell.evaluatedValue;
        values.push(typeof ev === "number" || typeof ev === "string" ? ev : ev != null ? String(ev) : null);
      } else if (typeof cell.raw === "number" || typeof cell.raw === "string") {
        values.push(cell.raw);
      } else {
        values.push(cell.raw != null ? String(cell.raw) : null);
      }
    }
  }
  return { formula: formatSheetRangeFormula(targetSheet.name, parsed), values };
}

function buildXlsxChartXml(
  chart: PendingXlsxChart,
  sheets: MutableSheet[],
  defaultSheet: MutableSheet,
): string {
  const CHART_PALETTE = ["2563EB", "DC2626", "16A34A", "D97706", "7C3AED", "0891B2"];
  const titleXml = chart.title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1400" b="1"/></a:pPr><a:r><a:rPr lang="en-US" sz="1400" b="1"/><a:t>${escapeXmlText(chart.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`
    : `<c:autoTitleDeleted val="1"/>`;

  const buildStrCache = (vals: Array<string | number | null>) =>
    `<c:strCache><c:ptCount count="${vals.length}"/>${vals
      .map((v, i) => `<c:pt idx="${i}"><c:v>${escapeXmlText(v == null ? "" : String(v))}</c:v></c:pt>`)
      .join("")}</c:strCache>`;

  const buildNumCache = (vals: Array<string | number | null>) => {
    const pts = vals
      .map((v, i) => {
        const n = typeof v === "number" ? v : Number(v);
        return Number.isFinite(n) ? `<c:pt idx="${i}"><c:v>${n}</c:v></c:pt>` : "";
      })
      .filter(Boolean)
      .join("");
    return `<c:numCache><c:formatCode>General</c:formatCode><c:ptCount count="${vals.length}"/>${pts}</c:numCache>`;
  };

  const catAxId = 1001;
  const valAxId = 1002;
  const isScatter = chart.chartType === "scatter";
  const isPie = chart.chartType === "pie";

  const serXml = chart.series
    .map((ser, idx) => {
      const hex = normalizeHex6(ser.color)?.slice(1) ?? CHART_PALETTE[idx % CHART_PALETTE.length];
      const yResolved = resolveChartRangeData(sheets, defaultSheet, ser.valuesRange);
      const catExpr = ser.categoriesRange ?? chart.categoriesRange;
      const xResolved = catExpr ? resolveChartRangeData(sheets, defaultSheet, catExpr) : null;
      const serName = ser.name || `Series ${idx + 1}`;
      const txXml = `<c:tx><c:v>${escapeXmlText(serName)}</c:v></c:tx>`;
      const spPrXml =
        chart.chartType === "line" || isScatter
          ? `<c:spPr><a:ln w="25400"><a:solidFill><a:srgbClr val="${hex}"/></a:solidFill></a:ln></c:spPr>`
          : !isPie
          ? `<c:spPr><a:solidFill><a:srgbClr val="${hex}"/></a:solidFill></c:spPr>`
          : "";
      const markerXml =
        chart.chartType === "line" || isScatter
          ? `<c:marker><c:symbol val="${ser.showMarkers === false ? "none" : "circle"}"/><c:size val="5"/></c:marker>`
          : "";

      if (isScatter) {
        const xBlock = xResolved
          ? `<c:xVal><c:numRef><c:f>${escapeXmlText(xResolved.formula)}</c:f>${buildNumCache(xResolved.values)}</c:numRef></c:xVal>`
          : `<c:xVal><c:numLit><c:ptCount count="${yResolved.values.length}"/>${yResolved.values
              .map((_, i) => `<c:pt idx="${i}"><c:v>${i + 1}</c:v></c:pt>`)
              .join("")}</c:numLit></c:xVal>`;
        const yBlock = `<c:yVal><c:numRef><c:f>${escapeXmlText(yResolved.formula)}</c:f>${buildNumCache(yResolved.values)}</c:numRef></c:yVal>`;
        return `<c:ser><c:idx val="${idx}"/><c:order val="${idx}"/>${txXml}${spPrXml}${markerXml}${xBlock}${yBlock}</c:ser>`;
      }

      const catBlock = xResolved
        ? `<c:cat><c:strRef><c:f>${escapeXmlText(xResolved.formula)}</c:f>${buildStrCache(xResolved.values)}</c:strRef></c:cat>`
        : "";
      const valBlock = `<c:val><c:numRef><c:f>${escapeXmlText(yResolved.formula)}</c:f>${buildNumCache(yResolved.values)}</c:numRef></c:val>`;
      return `<c:ser><c:idx val="${idx}"/><c:order val="${idx}"/>${txXml}${spPrXml}${markerXml}${catBlock}${valBlock}</c:ser>`;
    })
    .join("");

  let chartBodyXml = "";
  let axesXml = "";

  const axTitleXml = (title?: string) =>
    title
      ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1000" b="1"/><a:t>${escapeXmlText(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`
      : "";

  if (chart.chartType === "bar" || chart.chartType === "col") {
    const dir = chart.chartType === "bar" ? "bar" : "col";
    chartBodyXml = `<c:barChart><c:barDir val="${dir}"/><c:grouping val="clustered"/><c:varyColors val="0"/>${serXml}<c:axId val="${catAxId}"/><c:axId val="${valAxId}"/></c:barChart>`;
  } else if (chart.chartType === "line") {
    chartBodyXml = `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${serXml}<c:axId val="${catAxId}"/><c:axId val="${valAxId}"/></c:lineChart>`;
  } else if (isScatter) {
    chartBodyXml = `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:varyColors val="0"/>${serXml}<c:axId val="${catAxId}"/><c:axId val="${valAxId}"/></c:scatterChart>`;
  } else {
    chartBodyXml = `<c:pieChart><c:varyColors val="1"/>${serXml}</c:pieChart>`;
  }

  if (!isPie) {
    const xScaling = chart.logX ? `<c:scaling><c:orientation val="minMax"/><c:logBase val="10"/></c:scaling>` : `<c:scaling><c:orientation val="minMax"/></c:scaling>`;
    const yScaling = chart.logY ? `<c:scaling><c:orientation val="minMax"/><c:logBase val="10"/></c:scaling>` : `<c:scaling><c:orientation val="minMax"/></c:scaling>`;
    axesXml = isScatter
      ? `<c:valAx><c:axId val="${catAxId}"/>${xScaling}<c:delete val="0"/><c:axPos val="b"/>${axTitleXml(chart.xAxisTitle)}<c:majorGridlines/><c:crossAx val="${valAxId}"/></c:valAx>` +
        `<c:valAx><c:axId val="${valAxId}"/>${yScaling}<c:delete val="0"/><c:axPos val="l"/>${axTitleXml(chart.yAxisTitle)}<c:majorGridlines/><c:crossAx val="${catAxId}"/></c:valAx>`
      : `<c:catAx><c:axId val="${catAxId}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/>${axTitleXml(chart.xAxisTitle)}<c:crossAx val="${valAxId}"/></c:catAx>` +
        `<c:valAx><c:axId val="${valAxId}"/>${yScaling}<c:delete val="0"/><c:axPos val="l"/>${axTitleXml(chart.yAxisTitle)}<c:majorGridlines/><c:crossAx val="${catAxId}"/></c:valAx>`;
  }

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ` +
    `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<c:lang val="en-US"/><c:roundedCorners val="0"/>` +
    `<c:chart>${titleXml}<c:plotArea><c:layout/>${chartBodyXml}${axesXml}</c:plotArea>` +
    `<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>` +
    `<c:plotVisOnly val="1"/></c:chart></c:chartSpace>`
  );
}

function serializeWorksheetXml(
  sheet: MutableSheet,
  sIdx: number,
  getStringIndex: (s: string) => number,
  getStyleId: (sIdx: number, cell: MutableCell) => number,
  hyperlinkRelIds: Map<string, string>,
  drawingRelId?: string,
): string {
  const tabColorHex = normalizeHex6(sheet.tabColor);
  const sheetPrXml = tabColorHex
    ? `<sheetPr><tabColor rgb="FF${tabColorHex.slice(1)}"/></sheetPr>`
    : "";

  const paneXml =
    sheet.frozenRows > 0 || sheet.frozenCols > 0
      ? `<pane ${sheet.frozenCols > 0 ? `xSplit="${sheet.frozenCols}" ` : ""}${
          sheet.frozenRows > 0 ? `ySplit="${sheet.frozenRows}" ` : ""
        }topLeftCell="${formatCellRef(sheet.frozenRows + 1, sheet.frozenCols + 1)}" activePane="${
          sheet.frozenRows > 0 && sheet.frozenCols > 0
            ? "bottomRight"
            : sheet.frozenRows > 0
            ? "bottomLeft"
            : "topRight"
        }" state="frozen"/>`
      : "";
  const sheetViewsXml =
    `<sheetViews><sheetView workbookViewId="0"${
      sheet.showGridLines ? "" : ' showGridLines="0"'
    }>${paneXml}</sheetView></sheetViews>`;

  const colEntries = Array.from(sheet.colWidthsChars.entries()).sort((a, b) => a[0] - b[0]);
  const colsXml =
    colEntries.length > 0
      ? `<cols>${colEntries
          .map(
            ([col, w]) =>
              `<col min="${col}" max="${col}" width="${Number(w.toFixed(2))}" customWidth="1"/>`,
          )
          .join("")}</cols>`
      : "";

  // Group cells by row sorted ascending
  const rowsMap = new Map<number, MutableCell[]>();
  for (const c of sheet.cells.values()) {
    const arr = rowsMap.get(c.row) ?? [];
    arr.push(c);
    rowsMap.set(c.row, arr);
  }
  for (const r of sheet.rowHeightsPt.keys()) {
    if (!rowsMap.has(r)) rowsMap.set(r, []);
  }
  for (const r of sheet.hiddenRows) {
    if (!rowsMap.has(r)) rowsMap.set(r, []);
  }

  const rowNums = Array.from(rowsMap.keys()).sort((a, b) => a - b);
  const rowsXml = rowNums
    .map((rNum) => {
      const cells = (rowsMap.get(rNum) ?? []).sort((a, b) => a.col - b.col);
      const ht = sheet.rowHeightsPt.get(rNum);
      const hidden = sheet.hiddenRows.has(rNum);
      const rowAttrs = [
        `r="${rNum}"`,
        ht !== undefined ? `ht="${Number(ht.toFixed(2))}" customHeight="1"` : "",
        hidden ? `hidden="1"` : "",
      ]
        .filter(Boolean)
        .join(" ");

      const cellsXml = cells
        .map((c) => {
          const ref = formatCellRef(c.row, c.col);
          const sId = getStyleId(sIdx, c);
          const sAttr = sId > 0 ? ` s="${sId}"` : "";

          if (c.valueType === "formula" && c.formula) {
            const fBody = c.formula.startsWith("=") ? c.formula.slice(1) : c.formula;
            const ev = c.evaluatedValue;
            let tAttr = "";
            let vXml = "";
            if (typeof ev === "number" && Number.isFinite(ev)) {
              vXml = `<v>${ev}</v>`;
            } else if (typeof ev === "boolean") {
              tAttr = ` t="b"`;
              vXml = `<v>${ev ? "1" : "0"}</v>`;
            } else if (typeof ev === "string") {
              tAttr = isErrorCode(ev) ? ` t="e"` : ` t="str"`;
              vXml = `<v>${escapeXmlText(ev)}</v>`;
            }
            return `<c r="${ref}"${sAttr}${tAttr}><f>${escapeXmlText(fBody)}</f>${vXml}</c>`;
          }
          if (c.valueType === "number" || c.valueType === "date") {
            return `<c r="${ref}"${sAttr}><v>${c.raw}</v></c>`;
          }
          if (c.valueType === "boolean") {
            return `<c r="${ref}"${sAttr} t="b"><v>${c.raw ? "1" : "0"}</v></c>`;
          }
          if (c.valueType === "error") {
            return `<c r="${ref}"${sAttr} t="e"><v>${escapeXmlText(String(c.raw ?? "#VALUE!"))}</v></c>`;
          }
          if (c.valueType === "string") {
            const idx = getStringIndex(String(c.raw ?? ""));
            return `<c r="${ref}"${sAttr} t="s"><v>${idx}</v></c>`;
          }
          return `<c r="${ref}"${sAttr}/>`;
        })
        .join("");

      return `<row ${rowAttrs}>${cellsXml}</row>`;
    })
    .join("");

  const autoFilterXml = sheet.autoFilterRef
    ? `<autoFilter ref="${escapeXmlText(sheet.autoFilterRef)}"/>`
    : "";
  const mergesXml =
    sheet.merges.length > 0
      ? `<mergeCells count="${sheet.merges.length}">${sheet.merges
          .map((m) => `<mergeCell ref="${escapeXmlText(m.ref)}"/>`)
          .join("")}</mergeCells>`
      : "";

  const hlEntries = Array.from(hyperlinkRelIds.entries());
  const hlXml =
    hlEntries.length > 0
      ? `<hyperlinks>${hlEntries
          .map(([ref, rId]) => `<hyperlink ref="${ref}" r:id="${rId}"/>`)
          .join("")}</hyperlinks>`
      : "";

  const rawTail = sheet.preservedTailXml ?? "";
  const preDrawingRe = /<(?:pageMargins|pageSetup|headerFooter)\b[^>]*?(?:\/>|>[\s\S]*?<\/(?:pageMargins|pageSetup|headerFooter)>)/g;
  const preDrawingTail = (rawTail.match(preDrawingRe) ?? []).join("");
  let postDrawingTail = rawTail.replace(preDrawingRe, "");
  if (drawingRelId) {
    postDrawingTail = postDrawingTail.replace(/<drawing\b[^>]*\/>/g, "");
  }
  const drawingXml = drawingRelId ? `<drawing r:id="${drawingRelId}"/>` : "";

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    sheetPrXml +
    sheetViewsXml +
    `<sheetFormatPr defaultRowHeight="15"/>` +
    colsXml +
    `<sheetData>${rowsXml}</sheetData>` +
    autoFilterXml +
    mergesXml +
    hlXml +
    preDrawingTail +
    drawingXml +
    postDrawingTail +
    `</worksheet>`
  );
}

const DEFAULT_THEME_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme">
  <a:themeElements>
    <a:clrScheme name="Office">
      <a:dk1><a:srgbClr val="000000"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="1F497D"/></a:dk2>
      <a:lt2><a:srgbClr val="EEECE1"/></a:lt2>
      <a:accent1><a:srgbClr val="4F81BD"/></a:accent1>
      <a:accent2><a:srgbClr val="C0504D"/></a:accent2>
      <a:accent3><a:srgbClr val="9BBB59"/></a:accent3>
      <a:accent4><a:srgbClr val="8064A2"/></a:accent4>
      <a:accent5><a:srgbClr val="4BACC6"/></a:accent5>
      <a:accent6><a:srgbClr val="F79646"/></a:accent6>
      <a:hlink><a:srgbClr val="0563C1"/></a:hlink>
      <a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="Office">
      <a:majorFont><a:latin typeface="Calibri Light"/></a:majorFont>
      <a:minorFont><a:latin typeface="Calibri"/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="Office">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="38100"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`;

function extractPreservedSheetTail(sheetXml: string): string {
  // Preserve print/headerFooter/drawing/tableParts tags in OOXML schema order on existing sheets
  const tags: string[] = [];
  const re =
    /<(pageMargins|pageSetup|headerFooter|drawing|legacyDrawing|tableParts|extLst)\b[^>]*?(?:\/>|>[\s\S]*?<\/\1>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sheetXml)) !== null) {
    tags.push(m[0]);
  }
  return tags.join("");
}

function serializeCsvText(sheet: MutableSheet, delimiter: string): string {
  let maxRow = 0;
  let maxCol = 0;
  for (const c of sheet.cells.values()) {
    maxRow = Math.max(maxRow, c.row);
    maxCol = Math.max(maxCol, c.col);
  }
  const lines: string[] = [];
  for (let r = 1; r <= maxRow; r++) {
    const cols: string[] = [];
    for (let c = 1; c <= maxCol; c++) {
      const cell = sheet.cells.get(`${r}:${c}`);
      const text = cell
        ? cell.valueType === "formula"
          ? isErrorCode(cell.evaluatedValue)
            ? String(cell.evaluatedValue)
            : formatExcelValue(cell.evaluatedValue ?? null, cell.style?.numFmt)
          : formatExcelValue(cell.raw, cell.style?.numFmt)
        : "";
      if (
        text.includes(delimiter) ||
        text.includes('"') ||
        text.includes("\n") ||
        text.includes("\r")
      ) {
        cols.push(`"${text.replace(/"/g, '""')}"`);
      } else {
        cols.push(text);
      }
    }
    lines.push(cols.join(delimiter));
  }
  return lines.join("\n") + (lines.length > 0 ? "\n" : "");
}

export interface EditOfficeFileOptions {
  copyFromAbsPath?: string;
}

export async function editXlsxWorkbook(
  absPath: string,
  operations: XlsxEditOperation[],
  options: EditOfficeFileOptions = {},
): Promise<XlsxEditResult> {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error("At least one spreadsheet edit operation is required.");
  }

  await fs.mkdir(path.dirname(absPath), { recursive: true });
  const ext = path.extname(absPath).toLowerCase();
  const isDelimited = ext === ".csv" || ext === ".tsv";
  const createdNew = !existsSync(absPath) && !options.copyFromAbsPath;

  let existingZip: AdmZip | null = null;
  let sheets: MutableSheet[] = [];
  let activeSheetIndex = 0;

  const hydrateFromView = (view: RealXlsxView, zip?: AdmZip): MutableSheet[] => {
    const wbRels = zip ? parseRelationships(zip, "xl/_rels/workbook.xml.rels") : null;
    const wbDoc = zip ? parseXml(readZipEntryText(zip, "xl/workbook.xml") || "") : null;
    const wbSheetEls = wbDoc ? childElements(firstChild(wbDoc, "sheets"), "sheet") : [];

    return view.sheets.map((sv, idx) => {
      const cells = new Map<string, MutableCell>();
      for (const cv of sv.cells) {
        cells.set(`${cv.row}:${cv.col}`, {
          row: cv.row,
          col: cv.col,
          raw: cv.raw,
          valueType: cv.valueType,
          ...(cv.formula ? { formula: cv.formula } : {}),
          ...(cv.evaluatedValue !== undefined ? { evaluatedValue: cv.evaluatedValue } : {}),
          ...(cv.style ? { style: { ...cv.style } } : {}),
          ...(cv.hyperlink ? { hyperlink: cv.hyperlink } : {}),
        });
      }
      const colWidthsChars = new Map<number, number>();
      for (const [cStr, px] of Object.entries(sv.colWidthsPx)) {
        colWidthsChars.set(Number(cStr), Math.max(4, (px - 5) / 7));
      }
      const rowHeightsPt = new Map<number, number>();
      for (const [rStr, px] of Object.entries(sv.rowHeightsPx)) {
        rowHeightsPt.set(Number(rStr), (px * 72) / 96);
      }

      let existingSheetPath: string | undefined;
      let preservedTailXml: string | undefined;
      if (zip && wbRels && wbSheetEls[idx]) {
        const rId = wbSheetEls[idx].attrs["r:id"] || wbSheetEls[idx].attrs.id || "";
        const rel = wbRels.get(rId);
        if (rel && !rel.external) {
          existingSheetPath = resolveZipTarget("xl/workbook.xml", rel.target) ?? undefined;
          if (existingSheetPath) {
            const rawXml = readZipEntryText(zip, existingSheetPath);
            if (rawXml) preservedTailXml = extractPreservedSheetTail(rawXml);
          }
        }
      }

      return {
        name: sv.name,
        state: sv.state,
        showGridLines: sv.showGridLines,
        frozenRows: sv.frozenRows,
        frozenCols: sv.frozenCols,
        ...(sv.tabColor ? { tabColor: sv.tabColor } : {}),
        ...(sv.autoFilterRef ? { autoFilterRef: sv.autoFilterRef } : {}),
        ...(sv.headerText ? { headerText: sv.headerText } : {}),
        ...(sv.footerText ? { footerText: sv.footerText } : {}),
        colWidthsChars,
        rowHeightsPt,
        hiddenRows: new Set(sv.hiddenRows),
        merges: sv.merges.map((m) => ({ ...m })),
        cells,
        ...(existingSheetPath ? { existingSheetPath } : {}),
        ...(preservedTailXml ? { preservedTailXml } : {}),
        ...(sv.charts ? { existingCharts: sv.charts } : {}),
        ...(sv.images ? { existingImages: sv.images } : {}),
        pendingCharts: [],
        pendingImages: [],
      };
    });
  };

  const sourcePath = options.copyFromAbsPath ?? absPath;
  if (createdNew) {
    sheets = [
      {
        name: "Sheet1",
        state: "visible",
        showGridLines: true,
        frozenRows: 0,
        frozenCols: 0,
        colWidthsChars: new Map(),
        rowHeightsPt: new Map(),
        hiddenRows: new Set(),
        merges: [],
        cells: new Map(),
        pendingCharts: [],
        pendingImages: [],
      },
    ];
  } else {
    const buf = await fs.readFile(sourcePath);
    if (isDelimited) {
      const view = parseDelimitedSpreadsheet(buf, ext === ".tsv" ? "\t" : undefined);
      sheets = hydrateFromView(view);
      activeSheetIndex = view.activeSheetIndex;
    } else {
      existingZip = new AdmZip(buf);
      const srcExt = path.extname(sourcePath).toLowerCase();
      const view = parseXlsxBuffer(buf, srcExt === ".xlsm" || ext === ".xlsm" ? ".xlsm" : ".xlsx");
      sheets = hydrateFromView(view, existingZip);
      activeSheetIndex = view.activeSheetIndex;
    }
  }

  const summaries: string[] = [];

  for (const op of operations) {
    if (op.type === "add_sheet") {
      if (sheets.length >= MAX_SHEETS) {
        throw new Error(`Cannot exceed maximum of ${MAX_SHEETS} sheets.`);
      }
      if (sheets.some((s) => s.name.toLowerCase() === op.name.trim().toLowerCase())) {
        throw new Error(`Sheet "${op.name}" already exists.`);
      }
      const newSheet: MutableSheet = {
        name: op.name.trim(),
        state: "visible",
        showGridLines: true,
        frozenRows: 0,
        frozenCols: 0,
        colWidthsChars: new Map(),
        rowHeightsPt: new Map(),
        hiddenRows: new Set(),
        merges: [],
        cells: new Map(),
        pendingCharts: [],
        pendingImages: [],
      };
      if (op.index !== undefined) {
        const insertAt = Math.max(0, Math.min(sheets.length, op.index - 1));
        sheets.splice(insertAt, 0, newSheet);
        activeSheetIndex = insertAt;
      } else {
        sheets.push(newSheet);
        activeSheetIndex = sheets.length - 1;
      }
      summaries.push(`added sheet "${newSheet.name}"`);
      continue;
    }

    if (op.type === "rename_sheet") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      const oldName = sheet.name;
      const newName = op.newName.trim();
      if (!newName) throw new Error("New sheet name cannot be empty.");
      if (
        sheets.some(
          (s) => s !== sheet && s.name.toLowerCase() === newName.toLowerCase(),
        )
      ) {
        throw new Error(`Sheet "${newName}" already exists.`);
      }
      sheet.name = newName;
      for (const s of sheets) {
        for (const c of s.cells.values()) {
          if (c.valueType === "formula" && c.formula) {
            c.formula = renameSheetInFormula(c.formula, oldName, newName);
            c.raw = c.formula;
          }
        }
      }
      summaries.push(`renamed sheet "${oldName}" -> "${newName}"`);
      continue;
    }

    if (op.type === "delete_sheet") {
      if (sheets.length <= 1) {
        throw new Error("Cannot delete the only remaining sheet.");
      }
      const { sheet, index } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      sheets.splice(index, 1);
      activeSheetIndex = Math.max(0, Math.min(activeSheetIndex, sheets.length - 1));
      summaries.push(`deleted sheet "${sheet.name}"`);
      continue;
    }

    if (op.type === "duplicate_sheet") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sourceSheet);
      const newName = op.newName.trim();
      if (!newName) throw new Error("Duplicate sheet name cannot be empty.");
      if (sheets.some((s) => s.name.toLowerCase() === newName.toLowerCase())) {
        throw new Error(`Sheet "${newName}" already exists.`);
      }
      const cloneCells = new Map<string, MutableCell>();
      for (const [k, c] of sheet.cells.entries()) {
        cloneCells.set(k, {
          ...c,
          ...(c.style
            ? {
                style: {
                  ...c.style,
                  ...(c.style.borders ? { borders: { ...c.style.borders } } : {}),
                },
              }
            : {}),
        });
      }
      sheets.push({
        name: newName,
        state: sheet.state,
        showGridLines: sheet.showGridLines,
        frozenRows: sheet.frozenRows,
        frozenCols: sheet.frozenCols,
        ...(sheet.tabColor ? { tabColor: sheet.tabColor } : {}),
        ...(sheet.autoFilterRef ? { autoFilterRef: sheet.autoFilterRef } : {}),
        colWidthsChars: new Map(sheet.colWidthsChars),
        rowHeightsPt: new Map(sheet.rowHeightsPt),
        hiddenRows: new Set(sheet.hiddenRows),
        merges: sheet.merges.map((m) => ({ ...m })),
        cells: cloneCells,
        pendingCharts: [...sheet.pendingCharts],
        pendingImages: [...sheet.pendingImages],
      });
      summaries.push(`duplicated "${sheet.name}" -> "${newName}"`);
      continue;
    }

    if (op.type === "reorder_sheet") {
      const { sheet, index } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      const toIdx = Math.max(0, Math.min(sheets.length - 1, op.toIndex - 1));
      if (index !== toIdx) {
        const [moved] = sheets.splice(index, 1);
        sheets.splice(toIdx, 0, moved);
        activeSheetIndex = toIdx;
      }
      summaries.push(`moved sheet "${sheet.name}" to position ${toIdx + 1}`);
      continue;
    }

    if (op.type === "set_cells") {
      const { sheet, index } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      if (op.sheet && (sheets[activeSheetIndex]?.cells.size ?? 0) === 0) {
        activeSheetIndex = index;
      }
      let count = 0;
      if (op.cells) {
        for (const [ref, val] of Object.entries(op.cells)) {
          const parsed = parseCellRef(ref);
          if (!parsed) throw new Error(`Invalid cell reference: "${ref}"`);
          setMutableCellValue(sheet, parsed.row, parsed.col, val);
          count++;
        }
      }
      if (op.values) {
        const anchor = parseCellRef(op.startCell || "A1");
        if (!anchor) throw new Error(`Invalid startCell: "${op.startCell}"`);
        for (let r = 0; r < op.values.length; r++) {
          const rowArr = op.values[r] ?? [];
          for (let c = 0; c < rowArr.length; c++) {
            setMutableCellValue(sheet, anchor.row + r, anchor.col + c, rowArr[c]);
            count++;
          }
        }
      }
      summaries.push(`set ${count} cell(s) on "${sheet.name}"`);
      continue;
    }

    if (op.type === "apply_style") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      const range = parseRangeRef(op.range);
      if (!range) throw new Error(`Invalid style range: "${op.range}"`);
      applyStyleToRange(sheet, range, op.style);
      summaries.push(`styled ${range.ref} on "${sheet.name}"`);
      continue;
    }

    if (op.type === "merge_cells") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      const range = parseRangeRef(op.range);
      if (!range) throw new Error(`Invalid merge range: "${op.range}"`);
      const overlaps = (a: XlsxMergeRange, b: XlsxMergeRange) =>
        a.startRow <= b.endRow &&
        a.endRow >= b.startRow &&
        a.startCol <= b.endCol &&
        a.endCol >= b.startCol;
      sheet.merges = sheet.merges.filter((m) => !overlaps(m, range));
      if (range.endRow > range.startRow || range.endCol > range.startCol) {
        sheet.merges.push(range);
      }
      summaries.push(`merged ${range.ref} on "${sheet.name}"`);
      continue;
    }

    if (op.type === "unmerge_cells") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      const range = parseRangeRef(op.range);
      if (!range) throw new Error(`Invalid unmerge range: "${op.range}"`);
      sheet.merges = sheet.merges.filter(
        (m) =>
          !(
            m.startRow <= range.endRow &&
            m.endRow >= range.startRow &&
            m.startCol <= range.endCol &&
            m.endCol >= range.startCol
          ),
      );
      summaries.push(`unmerged ${range.ref} on "${sheet.name}"`);
      continue;
    }

    if (op.type === "set_column_widths") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      for (const [colSpec, width] of Object.entries(op.widths)) {
        const parts = colSpec.split(":");
        if (parts.length === 2) {
          const c1 = parseColSpec(parts[0]);
          const c2 = parseColSpec(parts[1]);
          for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) {
            sheet.colWidthsChars.set(c, Math.max(2, width));
          }
        } else {
          sheet.colWidthsChars.set(parseColSpec(colSpec), Math.max(2, width));
        }
      }
      summaries.push(`updated column widths on "${sheet.name}"`);
      continue;
    }

    if (op.type === "auto_fit_columns") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      recalculateWorkbook(sheets);
      autoFitSheetColumns(sheet, op.minWidth, op.maxWidth, op.padding);
      summaries.push(`auto-fit columns on "${sheet.name}"`);
      continue;
    }

    if (op.type === "set_row_heights") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      for (const [rowSpec, height] of Object.entries(op.heights)) {
        const parts = rowSpec.split(":");
        if (parts.length === 2) {
          const r1 = Number.parseInt(parts[0], 10);
          const r2 = Number.parseInt(parts[1], 10);
          if (r1 >= 1 && r2 >= 1) {
            for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r++) {
              sheet.rowHeightsPt.set(r, Math.max(8, height));
            }
          }
        } else {
          const r = Number.parseInt(rowSpec, 10);
          if (r >= 1) sheet.rowHeightsPt.set(r, Math.max(8, height));
        }
      }
      summaries.push(`updated row heights on "${sheet.name}"`);
      continue;
    }

    if (op.type === "set_sheet_view") {
      const { sheet, index } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      if (op.freezeRows !== undefined) sheet.frozenRows = Math.max(0, Math.floor(op.freezeRows));
      if (op.freezeCols !== undefined) sheet.frozenCols = Math.max(0, Math.floor(op.freezeCols));
      if (op.showGridLines !== undefined) sheet.showGridLines = op.showGridLines;
      if (op.tabColor !== undefined) sheet.tabColor = normalizeHex6(op.tabColor) ?? op.tabColor;
      if (op.setActiveSheet || (op.sheet && (sheets[activeSheetIndex]?.cells.size ?? 0) === 0)) {
        activeSheetIndex = index;
      }
      summaries.push(`updated view on "${sheet.name}"`);
      continue;
    }

    if (op.type === "insert_rows" || op.type === "delete_rows") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      const count = Math.max(1, Math.floor(op.count ?? 1));
      const rowIndex = Math.max(1, Math.floor(op.rowIndex));
      const isInsert = op.type === "insert_rows";

      const nextCells = new Map<string, MutableCell>();
      for (const cell of sheet.cells.values()) {
        if (isInsert) {
          const nextRow = cell.row >= rowIndex ? cell.row + count : cell.row;
          nextCells.set(`${nextRow}:${cell.col}`, { ...cell, row: nextRow });
        } else {
          if (cell.row >= rowIndex && cell.row < rowIndex + count) continue;
          const nextRow = cell.row >= rowIndex + count ? cell.row - count : cell.row;
          nextCells.set(`${nextRow}:${cell.col}`, { ...cell, row: nextRow });
        }
      }
      sheet.cells = nextCells;

      // Shift row heights & hidden rows
      const nextHeights = new Map<number, number>();
      for (const [r, h] of sheet.rowHeightsPt.entries()) {
        if (isInsert) {
          nextHeights.set(r >= rowIndex ? r + count : r, h);
        } else if (r < rowIndex || r >= rowIndex + count) {
          nextHeights.set(r >= rowIndex + count ? r - count : r, h);
        }
      }
      sheet.rowHeightsPt = nextHeights;

      const nextHidden = new Set<number>();
      for (const r of sheet.hiddenRows) {
        if (isInsert) {
          nextHidden.add(r >= rowIndex ? r + count : r);
        } else if (r < rowIndex || r >= rowIndex + count) {
          nextHidden.add(r >= rowIndex + count ? r - count : r);
        }
      }
      sheet.hiddenRows = nextHidden;

      // Shift merges
      const nextMerges: XlsxMergeRange[] = [];
      for (const m of sheet.merges) {
        if (isInsert) {
          const sr = m.startRow >= rowIndex ? m.startRow + count : m.startRow;
          const er = m.endRow >= rowIndex ? m.endRow + count : m.endRow;
          nextMerges.push({
            ...m,
            startRow: sr,
            endRow: er,
            ref: `${formatCellRef(sr, m.startCol)}:${formatCellRef(er, m.endCol)}`,
          });
        } else {
          if (m.startRow >= rowIndex && m.endRow < rowIndex + count) continue;
          const sr =
            m.startRow >= rowIndex + count
              ? m.startRow - count
              : m.startRow >= rowIndex
              ? rowIndex
              : m.startRow;
          const er =
            m.endRow >= rowIndex + count
              ? m.endRow - count
              : m.endRow >= rowIndex
              ? rowIndex - 1
              : m.endRow;
          if (er > sr || m.endCol > m.startCol) {
            nextMerges.push({
              ...m,
              startRow: sr,
              endRow: er,
              ref: `${formatCellRef(sr, m.startCol)}:${formatCellRef(er, m.endCol)}`,
            });
          }
        }
      }
      sheet.merges = nextMerges;

      // Shift formulas across all sheets referencing target sheet
      const mode = isInsert ? "insertRow" : "deleteRow";
      for (const s of sheets) {
        for (const c of s.cells.values()) {
          if (c.valueType === "formula" && c.formula) {
            c.formula = shiftFormulaRefString(
              c.formula,
              sheet.name,
              s.name,
              mode,
              rowIndex,
              count,
            );
            c.raw = c.formula;
          }
        }
      }
      summaries.push(
        `${isInsert ? "inserted" : "deleted"} ${count} row(s) at ${rowIndex} on "${sheet.name}"`,
      );
      continue;
    }

    if (op.type === "insert_columns" || op.type === "delete_columns") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      const count = Math.max(1, Math.floor(op.count ?? 1));
      const colIndex = parseColSpec(op.column);
      const isInsert = op.type === "insert_columns";

      const nextCells = new Map<string, MutableCell>();
      for (const cell of sheet.cells.values()) {
        if (isInsert) {
          const nextCol = cell.col >= colIndex ? cell.col + count : cell.col;
          nextCells.set(`${cell.row}:${nextCol}`, { ...cell, col: nextCol });
        } else {
          if (cell.col >= colIndex && cell.col < colIndex + count) continue;
          const nextCol = cell.col >= colIndex + count ? cell.col - count : cell.col;
          nextCells.set(`${cell.row}:${nextCol}`, { ...cell, col: nextCol });
        }
      }
      sheet.cells = nextCells;

      const nextWidths = new Map<number, number>();
      for (const [c, w] of sheet.colWidthsChars.entries()) {
        if (isInsert) {
          nextWidths.set(c >= colIndex ? c + count : c, w);
        } else if (c < colIndex || c >= colIndex + count) {
          nextWidths.set(c >= colIndex + count ? c - count : c, w);
        }
      }
      sheet.colWidthsChars = nextWidths;

      const nextMerges: XlsxMergeRange[] = [];
      for (const m of sheet.merges) {
        if (isInsert) {
          const sc = m.startCol >= colIndex ? m.startCol + count : m.startCol;
          const ec = m.endCol >= colIndex ? m.endCol + count : m.endCol;
          nextMerges.push({
            ...m,
            startCol: sc,
            endCol: ec,
            ref: `${formatCellRef(m.startRow, sc)}:${formatCellRef(m.endRow, ec)}`,
          });
        } else {
          if (m.startCol >= colIndex && m.endCol < colIndex + count) continue;
          const sc =
            m.startCol >= colIndex + count
              ? m.startCol - count
              : m.startCol >= colIndex
              ? colIndex
              : m.startCol;
          const ec =
            m.endCol >= colIndex + count
              ? m.endCol - count
              : m.endCol >= colIndex
              ? colIndex - 1
              : m.endCol;
          if (m.endRow > m.startRow || ec > sc) {
            nextMerges.push({
              ...m,
              startCol: sc,
              endCol: ec,
              ref: `${formatCellRef(m.startRow, sc)}:${formatCellRef(m.endRow, ec)}`,
            });
          }
        }
      }
      sheet.merges = nextMerges;

      const mode = isInsert ? "insertCol" : "deleteCol";
      for (const s of sheets) {
        for (const c of s.cells.values()) {
          if (c.valueType === "formula" && c.formula) {
            c.formula = shiftFormulaRefString(
              c.formula,
              sheet.name,
              s.name,
              mode,
              colIndex,
              count,
            );
            c.raw = c.formula;
          }
        }
      }
      summaries.push(
        `${isInsert ? "inserted" : "deleted"} ${count} column(s) at ${colIndexToLetters(colIndex)} on "${sheet.name}"`,
      );
      continue;
    }

    if (op.type === "sort_range") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      recalculateWorkbook(sheets);
      const range = parseRangeRef(op.range);
      if (!range) throw new Error(`Invalid sort range: "${op.range}"`);
      const byCol = parseColSpec(op.byColumn);
      const startRow = op.hasHeader ? range.startRow + 1 : range.startRow;
      if (startRow > range.endRow) continue;

      if (
        sheet.merges.some(
          (m) =>
            m.endRow >= startRow &&
            m.startRow <= range.endRow &&
            m.endCol >= range.startCol &&
            m.startCol <= range.endCol,
        )
      ) {
        throw new Error(
          `Cannot sort ${range.ref} on "${sheet.name}" because it intersects merged cells. Unmerge first.`,
        );
      }

      const rowSnapshots: Array<{ srcRow: number; cells: Array<MutableCell | undefined> }> = [];
      for (let r = startRow; r <= range.endRow; r++) {
        const rowCells: Array<MutableCell | undefined> = [];
        for (let c = range.startCol; c <= range.endCol; c++) {
          const k = `${r}:${c}`;
          rowCells.push(sheet.cells.get(k));
          sheet.cells.delete(k);
        }
        rowSnapshots.push({ srcRow: r, cells: rowCells });
      }

      const keyOffset = byCol - range.startCol;
      const asc = (op.order ?? "asc") !== "desc";

      const getSortKey = (cell?: MutableCell): string | number | null => {
        if (!cell || cell.valueType === "empty") return null;
        const v = cell.valueType === "formula" ? cell.evaluatedValue ?? null : cell.raw;
        if (typeof v === "boolean") return v ? 1 : 0;
        return v;
      };

      rowSnapshots.sort((a, b) => {
        const ka = getSortKey(a.cells[keyOffset]);
        const kb = getSortKey(b.cells[keyOffset]);
        if (ka === null && kb === null) return 0;
        if (ka === null) return 1;
        if (kb === null) return -1;
        let cmp = 0;
        if (typeof ka === "number" && typeof kb === "number") {
          cmp = ka - kb;
        } else if (typeof ka === "number") {
          cmp = -1;
        } else if (typeof kb === "number") {
          cmp = 1;
        } else {
          cmp = String(ka).localeCompare(String(kb));
        }
        return asc ? cmp : -cmp;
      });

      for (let idx = 0; idx < rowSnapshots.length; idx++) {
        const targetRow = startRow + idx;
        const { srcRow, cells: snap } = rowSnapshots[idx];
        for (let cOffset = 0; cOffset < snap.length; cOffset++) {
          const item = snap[cOffset];
          if (item) {
            const col = range.startCol + cOffset;
            let nextFormula = item.formula;
            let nextRaw = item.raw;
            if (item.valueType === "formula" && nextFormula && srcRow !== targetRow) {
              // Adjust row-relative references belonging to the moved row (matches Excel sort behavior)
              nextFormula = nextFormula.replace(
                /"(?:""|[^"])*"|('(?:''|[^'])*'!|[A-Za-z0-9_.$]+!)?(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})/g,
                (full, sheetPrefix: string | undefined, absC: string, colStr: string, absR: string, rowStr: string) => {
                  if (full.startsWith('"') || sheetPrefix || absR === "$") return full;
                  if (Number.parseInt(rowStr, 10) !== srcRow) return full;
                  return `${absC}${colStr}${targetRow}`;
                },
              );
              nextRaw = nextFormula;
            }
            sheet.cells.set(`${targetRow}:${col}`, {
              ...item,
              row: targetRow,
              col,
              raw: nextRaw,
              ...(nextFormula ? { formula: nextFormula } : {}),
            });
          }
        }
      }
      summaries.push(`sorted ${range.ref} on "${sheet.name}"`);
      continue;
    }

    if (op.type === "set_auto_filter") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      if (op.range === null) {
        delete sheet.autoFilterRef;
      } else {
        const parsed = parseRangeRef(op.range);
        if (!parsed) throw new Error(`Invalid autoFilter range: "${op.range}"`);
        sheet.autoFilterRef = parsed.ref;
      }
      summaries.push(`updated autoFilter on "${sheet.name}"`);
      continue;
    }

    if (op.type === "replace_text") {
      const targetSheets = op.sheet
        ? [resolveSheetTarget(sheets, activeSheetIndex, op.sheet).sheet]
        : sheets;
      const replaceAll = op.all ?? true;
      let hits = 0;

      for (const s of targetSheets) {
        for (const c of s.cells.values()) {
          if (c.valueType === "formula" && op.includeFormulas && c.formula) {
            if (!c.formula.includes(op.search)) continue;
            if (replaceAll) {
              const parts = c.formula.split(op.search);
              hits += parts.length - 1;
              c.formula = parts.join(op.replace);
            } else {
              hits += 1;
              c.formula = c.formula.replace(op.search, op.replace);
            }
            c.raw = c.formula;
            if (!replaceAll) break;
          } else if (c.valueType === "string" && typeof c.raw === "string") {
            if (!c.raw.includes(op.search)) continue;
            if (replaceAll) {
              const parts = c.raw.split(op.search);
              hits += parts.length - 1;
              c.raw = parts.join(op.replace);
            } else {
              hits += 1;
              c.raw = c.raw.replace(op.search, op.replace);
            }
            if (!replaceAll) break;
          }
        }
        if (!replaceAll && hits > 0) break;
      }
      summaries.push(`replaced "${op.search}" (${hits} match${hits === 1 ? "" : "es"})`);
      continue;
    }

    if (op.type === "clear_range") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      const range = parseRangeRef(op.range);
      if (!range) throw new Error(`Invalid clear range: "${op.range}"`);
      for (let r = range.startRow; r <= range.endRow; r++) {
        for (let c = range.startCol; c <= range.endCol; c++) {
          const k = `${r}:${c}`;
          const cur = sheet.cells.get(k);
          if (!cur) continue;
          if (op.clearStyles) {
            sheet.cells.delete(k);
          } else {
            cur.raw = null;
            cur.valueType = "empty";
            delete cur.formula;
            delete cur.evaluatedValue;
            if (!cur.style) sheet.cells.delete(k);
          }
        }
      }
      summaries.push(`cleared ${range.ref} on "${sheet.name}"`);
      continue;
    }

    if (op.type === "import_csv") {
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      const anchor = parseCellRef(op.startCell || "A1");
      if (!anchor) throw new Error(`Invalid startCell: "${op.startCell}"`);
      const delim = op.delimiter ?? detectDelimiter(op.csvText);
      const rows = parseCsvRows(op.csvText, delim);
      for (let r = 0; r < rows.length; r++) {
        const rowArr = rows[r] ?? [];
        for (let c = 0; c < rowArr.length; c++) {
          const rawStr = rowArr[c] ?? "";
          const trimmed = rawStr.trim();
          let val: string | number | boolean | null = rawStr;
          if (trimmed === "") val = null;
          else if (trimmed.startsWith("=")) val = trimmed;
          else if (trimmed.toUpperCase() === "TRUE") val = true;
          else if (trimmed.toUpperCase() === "FALSE") val = false;
          else if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) val = Number(trimmed);
          setMutableCellValue(sheet, anchor.row + r, anchor.col + c, val);
        }
      }
      if (op.autoFit) {
        recalculateWorkbook(sheets);
        autoFitSheetColumns(sheet);
      }
      summaries.push(`imported ${rows.length} CSV row(s) into "${sheet.name}"`);
      continue;
    }

    if (op.type === "add_chart") {
      if (isDelimited) {
        throw new Error("Charts cannot be embedded in CSV/TSV files; use .xlsx or .xlsm.");
      }
      if (!Array.isArray(op.series) || op.series.length === 0) {
        throw new Error("add_chart requires at least one series.");
      }
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      const fromRef = parseCellRef(op.fromCell);
      if (!fromRef) throw new Error(`Invalid chart fromCell: "${op.fromCell}"`);
      const toRef = op.toCell ? parseCellRef(op.toCell) : null;
      if (op.toCell && !toRef) throw new Error(`Invalid chart toCell: "${op.toCell}"`);

      const fromRow = fromRef.row - 1;
      const fromCol = fromRef.col - 1;
      const toRow = toRef ? Math.max(fromRow + 1, toRef.row - 1) : fromRow + 15;
      const toCol = toRef ? Math.max(fromCol + 1, toRef.col - 1) : fromCol + 7;

      sheet.pendingCharts.push({
        chartType: op.chartType,
        title: op.title,
        fromRow,
        fromCol,
        toRow,
        toCol,
        categoriesRange: op.categoriesRange,
        series: op.series,
        xAxisTitle: op.xAxisTitle,
        yAxisTitle: op.yAxisTitle,
        logX: op.logX,
        logY: op.logY,
      });
      summaries.push(`added ${op.chartType} chart on "${sheet.name}" at ${op.fromCell}`);
      continue;
    }

    if (op.type === "add_image") {
      if (isDelimited) {
        throw new Error("Images cannot be embedded in CSV/TSV files; use .xlsx or .xlsm.");
      }
      const { sheet } = resolveSheetTarget(sheets, activeSheetIndex, op.sheet);
      const fromRef = parseCellRef(op.fromCell);
      if (!fromRef) throw new Error(`Invalid image fromCell: "${op.fromCell}"`);
      const toRef = op.toCell ? parseCellRef(op.toCell) : null;
      if (op.toCell && !toRef) throw new Error(`Invalid image toCell: "${op.toCell}"`);

      const { imgExt, mime, imgBytes } = await readBoundedImageFile(op.resolvedImageAbsPath);
      const natural = inferRasterDimensionsPx(imgBytes, imgExt);
      const widthPx = op.widthPx ?? natural.width;
      const heightPx = op.heightPx ?? natural.height;

      sheet.pendingImages.push({
        imgExt,
        mime,
        imgBytes,
        fromRow: fromRef.row - 1,
        fromCol: fromRef.col - 1,
        ...(toRef ? { toRow: Math.max(fromRef.row - 1, toRef.row - 1), toCol: Math.max(fromRef.col - 1, toRef.col - 1) } : {}),
        widthPx,
        heightPx,
        alt: op.alt || path.basename(op.resolvedImageAbsPath),
      });
      summaries.push(`added image on "${sheet.name}" at ${op.fromCell}`);
    }
  }

  // Always recalculate formulas before persistence
  recalculateWorkbook(sheets);

  if (isDelimited) {
    const delim = ext === ".tsv" ? "\t" : ",";
    const textOut = serializeCsvText(sheets[0], delim);
    const tmpPath = path.join(path.dirname(absPath), `.${path.basename(absPath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(tmpPath, textOut, "utf8");
      await fs.rename(tmpPath, absPath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
    notifyOfficeFileMutated(absPath);
  } else {
    const zip = existingZip ?? new AdmZip();
    const isMacro = ext === ".xlsm";

    if (!zip.getEntry("[Content_Types].xml")) {
      const ctXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="${
          isMacro
            ? "application/vnd.ms-excel.sheet.macroEnabled.main+xml"
            : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"
        }"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
        `<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` +
        `</Types>`;
      zip.addFile("[Content_Types].xml", Buffer.from(ctXml, "utf8"));
    }

    if (!zip.getEntry("_rels/.rels")) {
      const rootRels =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`;
      zip.addFile("_rels/.rels", Buffer.from(rootRels, "utf8"));
    }

    if (!zip.getEntry("xl/theme/theme1.xml")) {
      zip.addFile("xl/theme/theme1.xml", Buffer.from(DEFAULT_THEME_XML, "utf8"));
    }

    // Shared strings table
    const sharedStrings: string[] = [];
    const sharedStringMap = new Map<string, number>();
    const getStringIndex = (s: string): number => {
      const ex = sharedStringMap.get(s);
      if (ex !== undefined) return ex;
      const idx = sharedStrings.length;
      sharedStrings.push(s);
      sharedStringMap.set(s, idx);
      return idx;
    };

    const { xml: stylesXml, cellKeyId } = buildStylesXml(sheets);
    zip.addFile("xl/styles.xml", Buffer.from(stylesXml, "utf8"));
    ensureContentTypesOverride(
      zip,
      "/xl/styles.xml",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml",
    );

    // Preserve non-worksheet entries & workbook relationships (e.g. vbaProject.bin)
    const preservedWbRels = parseRelationships(zip, "xl/_rels/workbook.xml.rels");
    let nextWbRelsXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
    let hasThemeRel = false;
    let hasStylesRel = false;
    let hasSstRel = false;

    for (const rel of preservedWbRels.values()) {
      if (rel.type.endsWith("/worksheet")) continue;
      if (rel.type.endsWith("/theme")) hasThemeRel = true;
      if (rel.type.endsWith("/styles")) hasStylesRel = true;
      if (rel.type.endsWith("/sharedStrings")) hasSstRel = true;
      nextWbRelsXml = upsertRelationship(
        nextWbRelsXml,
        rel.type,
        rel.target,
        rel.external ? "External" : undefined,
      ).xml;
    }
    if (!hasThemeRel) {
      nextWbRelsXml = upsertRelationship(
        nextWbRelsXml,
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme",
        "theme/theme1.xml",
      ).xml;
    }
    if (!hasStylesRel) {
      nextWbRelsXml = upsertRelationship(
        nextWbRelsXml,
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles",
        "styles.xml",
      ).xml;
    }
    if (!hasSstRel) {
      nextWbRelsXml = upsertRelationship(
        nextWbRelsXml,
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings",
        "sharedStrings.xml",
      ).xml;
    }

    // Assign sheet file paths preserving original paths where possible
    const usedPaths = new Set<string>();
    const assignPath = (preferred?: string): string => {
      if (preferred && !usedPaths.has(preferred)) {
        usedPaths.add(preferred);
        return preferred;
      }
      let n = 1;
      while (usedPaths.has(`xl/worksheets/sheet${n}.xml`)) n++;
      const p = `xl/worksheets/sheet${n}.xml`;
      usedPaths.add(p);
      return p;
    };

    const sheetTags: string[] = [];
    for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
      const sheet = sheets[sIdx];
      const sheetPath = assignPath(sheet.existingSheetPath);
      const relTarget = sheetPath.replace(/^xl\//, "");

      const { xml: addedRelXml, rId } = upsertRelationship(
        nextWbRelsXml,
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet",
        relTarget,
      );
      nextWbRelsXml = addedRelXml;

      const stateAttr = sheet.state !== "visible" ? ` state="${sheet.state}"` : "";
      sheetTags.push(
        `<sheet name="${escapeXmlText(sheet.name)}" sheetId="${sIdx + 1}"${stateAttr} r:id="${rId}"/>`,
      );

      // Preserve non-hyperlink sheet relationships (preserving original IDs) and update hyperlinks
      const sheetFile = path.posix.basename(sheetPath);
      const sheetDir = path.posix.dirname(sheetPath);
      const sheetRelsPath = path.posix.join(sheetDir, "_rels", `${sheetFile}.rels`);
      const existingSheetRels = parseRelationships(zip, sheetRelsPath);
      const preservedTags: string[] = [];
      let existingDrawingPath: string | null = null;
      let existingDrawingRelId: string | undefined;
      for (const rel of existingSheetRels.values()) {
        if (rel.type.endsWith("/hyperlink")) continue;
        if (rel.type.endsWith("/drawing") && !rel.external) {
          existingDrawingPath = resolveZipTarget(sheetPath, rel.target);
          existingDrawingRelId = rel.id;
        }
        const modeAttr = rel.external ? ` TargetMode="External"` : "";
        preservedTags.push(
          `<Relationship Id="${escapeXmlText(rel.id)}" Type="${escapeXmlText(rel.type)}" Target="${escapeXmlText(rel.target)}"${modeAttr}/>`,
        );
      }
      let nextSheetRelsXml =
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${preservedTags.join("")}</Relationships>`;
      let nonHyperlinkCount = preservedTags.length;

      let activeDrawingRelId: string | undefined;
      if (sheet.pendingCharts.length > 0 || sheet.pendingImages.length > 0) {
        let drawingPath = existingDrawingPath;
        if (!drawingPath) {
          let dNum = 1;
          while (zip.getEntry(`xl/drawings/drawing${dNum}.xml`)) dNum++;
          drawingPath = `xl/drawings/drawing${dNum}.xml`;
          const added = upsertRelationship(
            nextSheetRelsXml,
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing",
            `../drawings/drawing${dNum}.xml`,
          );
          nextSheetRelsXml = added.xml;
          activeDrawingRelId = added.rId;
          nonHyperlinkCount++;
        } else {
          activeDrawingRelId = existingDrawingRelId;
        }

        const dFile = path.posix.basename(drawingPath);
        const dDir = path.posix.dirname(drawingPath);
        const drawingRelsPath = path.posix.join(dDir, "_rels", `${dFile}.rels`);
        let drawingRelsXml =
          readZipEntryText(zip, drawingRelsPath) ??
          `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;

        const existingDrawingXml = readZipEntryText(zip, drawingPath);
        const existingInnerAnchors = existingDrawingXml
          ? (() => {
              const gt = existingDrawingXml.indexOf(">", existingDrawingXml.indexOf("<xdr:wsDr"));
              const closeIdx = existingDrawingXml.lastIndexOf("</xdr:wsDr>");
              return gt >= 0 && closeIdx > gt ? existingDrawingXml.slice(gt + 1, closeIdx) : "";
            })()
          : "";

        const newAnchors: string[] = [];
        let nvId = 10 + (existingInnerAnchors.match(/<xdr:cNvPr\b/g)?.length ?? 0);

        for (const ch of sheet.pendingCharts) {
          let chartNum = 1;
          while (zip.getEntry(`xl/charts/chart${chartNum}.xml`)) chartNum++;
          const chartPath = `xl/charts/chart${chartNum}.xml`;
          const chartXml = buildXlsxChartXml(ch, sheets, sheet);
          zip.addFile(chartPath, Buffer.from(chartXml, "utf8"));
          ensureContentTypesOverride(
            zip,
            `/${chartPath}`,
            "application/vnd.openxmlformats-officedocument.drawingml.chart+xml",
          );

          const { xml: nextDRels, rId: cRId } = upsertRelationship(
            drawingRelsXml,
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart",
            `../charts/chart${chartNum}.xml`,
          );
          drawingRelsXml = nextDRels;

          nvId++;
          const cName = escapeXmlText(ch.title || `Chart ${chartNum}`);
          newAnchors.push(
            `<xdr:twoCellAnchor>` +
              `<xdr:from><xdr:col>${ch.fromCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${ch.fromRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
              `<xdr:to><xdr:col>${ch.toCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${ch.toRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
              `<xdr:graphicFrame macro="">` +
              `<xdr:nvGraphicFramePr><xdr:cNvPr id="${nvId}" name="${cName}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
              `<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>` +
              `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">` +
              `<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="${cRId}"/>` +
              `</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`,
          );
        }

        for (const img of sheet.pendingImages) {
          let imgNum = 1;
          while (zip.getEntry(`xl/media/image${imgNum}${img.imgExt}`)) imgNum++;
          const imgPath = `xl/media/image${imgNum}${img.imgExt}`;
          zip.addFile(imgPath, img.imgBytes);
          ensureContentTypesDefault(zip, img.imgExt, img.mime);

          const { xml: nextDRels, rId: iRId } = upsertRelationship(
            drawingRelsXml,
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
            `../media/image${imgNum}${img.imgExt}`,
          );
          drawingRelsXml = nextDRels;

          nvId++;
          const cx = Math.round(img.widthPx * EMU_PER_PIXEL);
          const cy = Math.round(img.heightPx * EMU_PER_PIXEL);
          const altEsc = escapeXmlText(img.alt);
          const picBody =
            `<xdr:pic>` +
            `<xdr:nvPicPr><xdr:cNvPr id="${nvId}" name="${altEsc}" descr="${altEsc}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>` +
            `<xdr:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="${iRId}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
            `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>` +
            `</xdr:pic><xdr:clientData/>`;

          if (img.toRow !== undefined && img.toCol !== undefined) {
            newAnchors.push(
              `<xdr:twoCellAnchor>` +
                `<xdr:from><xdr:col>${img.fromCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${img.fromRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
                `<xdr:to><xdr:col>${img.toCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${img.toRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
                `${picBody}</xdr:twoCellAnchor>`,
            );
          } else {
            newAnchors.push(
              `<xdr:oneCellAnchor>` +
                `<xdr:from><xdr:col>${img.fromCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${img.fromRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
                `<xdr:ext cx="${cx}" cy="${cy}"/>${picBody}</xdr:oneCellAnchor>`,
            );
          }
        }

        const drawingXml =
          `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
          `<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ` +
          `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
          existingInnerAnchors +
          newAnchors.join("") +
          `</xdr:wsDr>`;
        zip.addFile(drawingPath, Buffer.from(drawingXml, "utf8"));
        zip.addFile(drawingRelsPath, Buffer.from(drawingRelsXml, "utf8"));
        ensureContentTypesOverride(
          zip,
          `/${drawingPath}`,
          "application/vnd.openxmlformats-officedocument.drawing+xml",
        );
      }

      const hlRelIds = new Map<string, string>();
      for (const c of sheet.cells.values()) {
        if (c.hyperlink) {
          const safe = sanitizeExternalHref(c.hyperlink);
          if (safe) {
            const added = upsertRelationship(
              nextSheetRelsXml,
              "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
              safe,
              "External",
            );
            nextSheetRelsXml = added.xml;
            hlRelIds.set(formatCellRef(c.row, c.col), added.rId);
          }
        }
      }

      if (nonHyperlinkCount > 0 || hlRelIds.size > 0) {
        zip.addFile(sheetRelsPath, Buffer.from(nextSheetRelsXml, "utf8"));
      }

      const wsXml = serializeWorksheetXml(
        sheet,
        sIdx,
        getStringIndex,
        cellKeyId,
        hlRelIds,
        activeDrawingRelId,
      );
      zip.addFile(sheetPath, Buffer.from(wsXml, "utf8"));
      ensureContentTypesOverride(
        zip,
        `/${sheetPath}`,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml",
      );
    }

    // Remove deleted worksheet XML entries so orphan sheets do not linger
    for (const entry of zip.getEntries()) {
      if (
        /^xl\/worksheets\/sheet\d+\.xml$/i.test(entry.entryName) &&
        !usedPaths.has(entry.entryName)
      ) {
        zip.deleteFile(entry.entryName);
      }
    }

    // Write sharedStrings after all sheets populated it
    const sstXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">` +
      sharedStrings
        .map((s) => `<si><t xml:space="preserve">${escapeXmlText(s)}</t></si>`)
        .join("") +
      `</sst>`;
    zip.addFile("xl/sharedStrings.xml", Buffer.from(sstXml, "utf8"));
    ensureContentTypesOverride(
      zip,
      "/xl/sharedStrings.xml",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml",
    );

    zip.addFile("xl/_rels/workbook.xml.rels", Buffer.from(nextWbRelsXml, "utf8"));

    // Preserve workbookPr / definedNames / calcPr if present on existing workbook
    const existingWbXml = readZipEntryText(zip, "xl/workbook.xml") || "";
    const wbPrMatch = existingWbXml.match(/<workbookPr\b[^>]*\/>/);
    const wbPrXml = wbPrMatch ? wbPrMatch[0] : "";
    const definedNamesMatch = existingWbXml.match(/<definedNames\b[^>]*>[\s\S]*?<\/definedNames>/);
    const definedNamesXml = definedNamesMatch ? definedNamesMatch[0] : "";
    const calcPrMatch = existingWbXml.match(/<calcPr\b[^>]*\/>/);
    const calcPrXml = calcPrMatch ? calcPrMatch[0] : "";
    const wbXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
      `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      wbPrXml +
      `<bookViews><workbookView activeTab="${Math.max(0, Math.min(activeSheetIndex, sheets.length - 1))}"/></bookViews>` +
      `<sheets>${sheetTags.join("")}</sheets>` +
      definedNamesXml +
      calcPrXml +
      `</workbook>`;
    zip.addFile("xl/workbook.xml", Buffer.from(wbXml, "utf8"));

    const tmpPath = path.join(path.dirname(absPath), `.${path.basename(absPath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(tmpPath, zip.toBuffer());
      await fs.rename(tmpPath, absPath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
    notifyOfficeFileMutated(absPath);
  }

  const finalView = toViewSheets(sheets);
  const actionPrefix = createdNew
    ? `Created ${ext || ".xlsx"}`
    : `Updated ${ext || ".xlsx"}`;

  return {
    ok: true,
    path: absPath,
    summary: `${actionPrefix}: ${summaries.join("; ")}`,
    sheetCount: finalView.length,
    sheets: finalView.map((s) => ({
      name: s.name,
      rowCount: s.rowCount,
      colCount: s.colCount,
      formulaCount: s.formulaCount,
    })),
  };
}

export { MAX_XML_ENTRY_BYTES };
