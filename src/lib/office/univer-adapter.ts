import type { RealXlsxView, XlsxCellStyle, XlsxCellView, XlsxEditOperation, XlsxSheetView } from "./xlsx-engine";

export interface UniverBorderSide {
  s: number;
  cl: { rgb: string };
}

export interface UniverCellStyle {
  ff?: string;
  fs?: number;
  it?: 0 | 1;
  bl?: 0 | 1;
  ul?: { s: 0 | 1 };
  st?: { s: 0 | 1 };
  cl?: { rgb: string };
  bg?: { rgb: string };
  bd?: {
    t?: UniverBorderSide;
    r?: UniverBorderSide;
    b?: UniverBorderSide;
    l?: UniverBorderSide;
  };
  ht?: 1 | 2 | 3;
  vt?: 1 | 2 | 3;
  tb?: 1 | 3;
  n?: { pattern: string };
}

export interface UniverCellData {
  v?: string | number | boolean | null;
  f?: string | null;
  t?: 1 | 2 | 3;
  s?: UniverCellStyle | string | null;
}

export interface UniverMergeRange {
  startRow: number;
  startColumn: number;
  endRow: number;
  endColumn: number;
}

export interface UniverWorksheetData {
  id: string;
  name: string;
  tabColor?: string;
  hidden?: 0 | 1;
  rowCount: number;
  columnCount: number;
  showGridlines?: 0 | 1;
  freeze?: {
    xSplit: number;
    ySplit: number;
    startRow: number;
    startColumn: number;
  };
  mergeData?: UniverMergeRange[];
  rowData?: Record<number, { h?: number; hd?: 0 | 1 }>;
  columnData?: Record<number, { w?: number }>;
  cellData?: Record<number, Record<number, UniverCellData>>;
}

export interface UniverWorkbookSnapshot {
  id: string;
  name: string;
  sheetOrder: string[];
  sheets: Record<string, UniverWorksheetData>;
}

const MIN_UNIVER_ROWS = 60;
const MIN_UNIVER_COLS = 26;

function normalizeColor(hex?: string): string | undefined {
  if (!hex) return undefined;
  const cleaned = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) return `#${cleaned.toUpperCase()}`;
  return undefined;
}

function mapBorderSide(cssBorder?: string): UniverBorderSide | undefined {
  if (!cssBorder) return undefined;
  const match = cssBorder.trim().match(/^(\d+(?:\.\d+)?)px\s+(solid|dashed|dotted|double)\s+(#[0-9a-fA-F]{3,6})$/i);
  if (!match) return undefined;
  const widthPx = Number(match[1]);
  const line = match[2].toLowerCase();
  const rawHex = match[3].replace(/^#/, "");
  const rgb =
    rawHex.length === 3
      ? `#${rawHex[0]}${rawHex[0]}${rawHex[1]}${rawHex[1]}${rawHex[2]}${rawHex[2]}`.toUpperCase()
      : `#${rawHex.toUpperCase()}`;
  // Univer BorderStyleTypes: THIN=1, DOTTED=3, DASHED=4, DOUBLE=7, MEDIUM=8, THICK=13
  let s = 1;
  if (line === "dotted") s = 3;
  else if (line === "dashed") s = 4;
  else if (line === "double") s = 7;
  else if (widthPx >= 3) s = 13;
  else if (widthPx >= 2) s = 8;
  return { s, cl: { rgb } };
}

function mapCellStyle(style?: XlsxCellStyle): UniverCellStyle | undefined {
  if (!style) return undefined;
  const out: UniverCellStyle = {};
  if (style.fontFamily) out.ff = style.fontFamily;
  if (style.fontSizePt && style.fontSizePt > 0) out.fs = style.fontSizePt;
  if (style.bold) out.bl = 1;
  if (style.italic) out.it = 1;
  if (style.underline) out.ul = { s: 1 };
  if (style.strike) out.st = { s: 1 };
  const fg = normalizeColor(style.color);
  if (fg) out.cl = { rgb: fg };
  const bg = normalizeColor(style.fillColor);
  if (bg) out.bg = { rgb: bg };
  if (style.borders) {
    const t = mapBorderSide(style.borders.top);
    const r = mapBorderSide(style.borders.right);
    const b = mapBorderSide(style.borders.bottom);
    const l = mapBorderSide(style.borders.left);
    if (t || r || b || l) {
      out.bd = {
        ...(t ? { t } : {}),
        ...(r ? { r } : {}),
        ...(b ? { b } : {}),
        ...(l ? { l } : {}),
      };
    }
  }
  if (style.horizontalAlign === "left") out.ht = 1;
  else if (style.horizontalAlign === "center") out.ht = 2;
  else if (style.horizontalAlign === "right") out.ht = 3;
  if (style.verticalAlign === "top") out.vt = 1;
  else if (style.verticalAlign === "middle") out.vt = 2;
  else if (style.verticalAlign === "bottom") out.vt = 3;
  if (style.wrapText) out.tb = 3;
  if (style.numFmt && style.numFmt !== "General") out.n = { pattern: style.numFmt };
  return Object.keys(out).length > 0 ? out : undefined;
}

function cellToUniverData(cell: XlsxCellView): UniverCellData | null {
  const s = mapCellStyle(cell.style);
  const formula = cell.formula ? (cell.formula.startsWith("=") ? cell.formula : `=${cell.formula}`) : undefined;
  const val = cell.formula ? (cell.evaluatedValue ?? cell.raw) : cell.raw;

  if (!formula && (val === null || val === undefined || val === "") && !s) {
    return null;
  }

  const out: UniverCellData = {};
  if (formula) out.f = formula;
  if (typeof val === "number" && Number.isFinite(val)) {
    out.v = val;
    out.t = 2;
  } else if (typeof val === "boolean") {
    out.v = val ? 1 : 0;
    out.t = 3;
  } else if (typeof val === "string") {
    out.v = val;
    out.t = 1;
  } else if (val === null || val === undefined) {
    out.v = null;
  }
  if (s) out.s = s;
  return out;
}

export function sheetIdForIndex(index: number): string {
  return `sheet-${index}`;
}

export function colIndexToA1(colOneBased: number): string {
  let n = colOneBased;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function realXlsxViewToUniverWorkbook(
  view: RealXlsxView,
  workbookId = "hermos-workbook",
  workbookName = "Workbook",
): UniverWorkbookSnapshot {
  const sheetOrder: string[] = [];
  const sheets: Record<string, UniverWorksheetData> = {};

  for (const sheet of view.sheets) {
    const id = sheetIdForIndex(sheet.index);
    sheetOrder.push(id);

    const cellData: Record<number, Record<number, UniverCellData>> = {};
    for (const cell of sheet.cells) {
      const converted = cellToUniverData(cell);
      if (!converted) continue;
      const r = cell.row - 1;
      const c = cell.col - 1;
      if (r < 0 || c < 0) continue;
      if (!cellData[r]) cellData[r] = {};
      cellData[r][c] = converted;
    }

    const columnData: Record<number, { w?: number }> = {};
    for (const [colStr, px] of Object.entries(sheet.colWidthsPx ?? {})) {
      const c = Number(colStr) - 1;
      if (c >= 0 && Number.isFinite(px) && px > 0) columnData[c] = { w: Math.round(px) };
    }

    const rowData: Record<number, { h?: number; hd?: 0 | 1 }> = {};
    for (const [rowStr, px] of Object.entries(sheet.rowHeightsPx ?? {})) {
      const r = Number(rowStr) - 1;
      if (r >= 0 && Number.isFinite(px) && px > 0) rowData[r] = { h: Math.round(px) };
    }
    for (const hr of sheet.hiddenRows ?? []) {
      const r = hr - 1;
      if (r >= 0) rowData[r] = { ...rowData[r], hd: 1 };
    }

    const mergeData: UniverMergeRange[] = (sheet.merges ?? []).map((m) => ({
      startRow: m.startRow - 1,
      startColumn: m.startCol - 1,
      endRow: m.endRow - 1,
      endColumn: m.endCol - 1,
    }));

    const ws: UniverWorksheetData = {
      id,
      name: sheet.name,
      hidden: sheet.state === "visible" ? 0 : 1,
      rowCount: Math.max(MIN_UNIVER_ROWS, sheet.rowCount + 20),
      columnCount: Math.max(MIN_UNIVER_COLS, sheet.colCount + 10),
      showGridlines: sheet.showGridLines ? 1 : 0,
      ...(normalizeColor(sheet.tabColor) ? { tabColor: normalizeColor(sheet.tabColor) } : {}),
      ...(sheet.frozenRows > 0 || sheet.frozenCols > 0
        ? {
            freeze: {
              xSplit: sheet.frozenCols,
              ySplit: sheet.frozenRows,
              startRow: sheet.frozenRows,
              startColumn: sheet.frozenCols,
            },
          }
        : {}),
      ...(mergeData.length > 0 ? { mergeData } : {}),
      ...(Object.keys(rowData).length > 0 ? { rowData } : {}),
      ...(Object.keys(columnData).length > 0 ? { columnData } : {}),
      cellData,
    };
    sheets[id] = ws;
  }

  return {
    id: workbookId,
    name: view.title || workbookName,
    sheetOrder,
    sheets,
  };
}

function normalizeUniverCellInput(cell?: UniverCellData | null): string | number | boolean | null {
  if (!cell) return null;
  if (typeof cell.f === "string" && cell.f.trim().length > 0) {
    const f = cell.f.trim();
    return f.startsWith("=") ? f : `=${f}`;
  }
  if (cell.v === undefined || cell.v === null || cell.v === "") return null;
  if (cell.t === 3 && (cell.v === 0 || cell.v === 1)) return cell.v === 1;
  if (typeof cell.v === "boolean" || typeof cell.v === "number" || typeof cell.v === "string") {
    return cell.v;
  }
  return String(cell.v);
}

function normalizeOriginalCellInput(cell?: XlsxCellView): string | number | boolean | null {
  if (!cell) return null;
  if (cell.formula && cell.formula.trim().length > 0) {
    const f = cell.formula.trim();
    return f.startsWith("=") ? f : `=${f}`;
  }
  if (cell.raw === undefined || cell.raw === null || cell.raw === "") return null;
  return cell.raw;
}

/**
 * Computes minimal `set_cells` operations from a Univer workbook snapshot back
 * against the original `RealXlsxView` so charts, images, styles, and OOXML
 * metadata stay intact when saving through `editXlsxWorkbook`.
 */
export function diffUniverCellsToEditOps(
  original: RealXlsxView,
  edited: UniverWorkbookSnapshot,
): { operations: XlsxEditOperation[]; modifiedCells: number } {
  const originalByName = new Map<string, XlsxSheetView>();
  const originalById = new Map<string, XlsxSheetView>();
  for (const s of original.sheets) {
    originalByName.set(s.name, s);
    originalById.set(sheetIdForIndex(s.index), s);
  }

  const operations: XlsxEditOperation[] = [];
  let modifiedCells = 0;

  for (const sheetId of edited.sheetOrder ?? Object.keys(edited.sheets)) {
    const nextSheet = edited.sheets[sheetId];
    if (!nextSheet) continue;
    const origSheet = originalById.get(sheetId) ?? originalByName.get(nextSheet.name);
    if (!origSheet) continue;

    const origMap = new Map<string, string | number | boolean | null>();
    for (const c of origSheet.cells) {
      const val = normalizeOriginalCellInput(c);
      if (val !== null) origMap.set(`${c.row - 1}:${c.col - 1}`, val);
    }

    const seenKeys = new Set<string>();
    const changes: Record<string, string | number | boolean | null> = {};

    const cellData = nextSheet.cellData ?? {};
    for (const [rStr, rowObj] of Object.entries(cellData)) {
      const r = Number(rStr);
      if (!Number.isInteger(r) || r < 0 || !rowObj) continue;
      for (const [cStr, cell] of Object.entries(rowObj)) {
        const c = Number(cStr);
        if (!Number.isInteger(c) || c < 0) continue;
        const key = `${r}:${c}`;
        seenKeys.add(key);
        const nextVal = normalizeUniverCellInput(cell);
        const prevVal = origMap.get(key) ?? null;
        if (!Object.is(nextVal, prevVal)) {
          changes[`${colIndexToA1(c + 1)}${r + 1}`] = nextVal;
          modifiedCells++;
        }
      }
    }

    for (const [key, prevVal] of origMap.entries()) {
      if (seenKeys.has(key)) continue;
      if (prevVal === null) continue;
      const [rStr, cStr] = key.split(":");
      changes[`${colIndexToA1(Number(cStr) + 1)}${Number(rStr) + 1}`] = null;
      modifiedCells++;
    }

    const entries = Object.entries(changes);
    const MAX_CELLS_PER_OP = 5000;
    for (let i = 0; i < entries.length; i += MAX_CELLS_PER_OP) {
      operations.push({
        type: "set_cells",
        sheet: origSheet.name,
        cells: Object.fromEntries(entries.slice(i, i + MAX_CELLS_PER_OP)),
      });
    }
  }

  return { operations, modifiedCells };
}
