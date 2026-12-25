"use client";

import * as React from "react";
import {
  Search,
  ChevronUp,
  ChevronDown,
  Grid3X3,
  FileSpreadsheet,
  ExternalLink,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type {
  RealXlsxView,
  XlsxCellView,
  XlsxChartView,
  XlsxImageView,
  XlsxMergeRange,
  XlsxSheetView,
} from "@/lib/office/ooxml-viewer";
import { OfficeChart } from "@/components/office/office-chart";
import { XlsxDrawingBox } from "@/components/office/xlsx-drawing-box";
import { isSafeImageDataUri } from "@/components/office/image-uri";

const HEADER_HEIGHT_PX = 26;
const ROW_NUM_COL_WIDTH_PX = 46;
const DEFAULT_COL_WIDTH_PX = 104;
const DEFAULT_ROW_HEIGHT_PX = 24;
const MIN_DISPLAY_COLS = 10;
const MIN_DISPLAY_ROWS = 20;
const VIRTUAL_ROW_THRESHOLD = 120;
const VIRTUAL_ROW_OVERSCAN = 12;
const JSDOM_FALLBACK_VISIBLE_ROWS = 80;
const SHEET_WINDOW_CHUNK = 400;

export function colIndexToLetters(col: number): string {
  let n = Math.max(1, Math.floor(col));
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function sanitizeHref(href?: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (/^(https?:|mailto:|#)/i.test(trimmed)) return trimmed;
  return undefined;
}

function formatFormulaInput(cell: XlsxCellView | undefined): string {
  if (!cell) return "";
  if (cell.formula) {
    return cell.formula.startsWith("=") ? cell.formula : `=${cell.formula}`;
  }
  if (cell.raw !== null && cell.raw !== undefined) {
    return String(cell.raw);
  }
  return cell.formattedValue ?? "";
}

function cellDomId(sheetIndex: number, row: number, col: number): string {
  return `xlsx-cell-${sheetIndex}-${row}-${col}`;
}

function parseCellRef(ref?: string): { row: number; col: number } | null {
  if (!ref) return null;
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(ref.trim());
  if (!m) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  const row = Number(m[2]);
  return row >= 1 && col >= 1 ? { row, col } : null;
}

type XlsxOverlayItem =
  | {
      kind: "chart";
      key: string;
      left: number;
      top: number;
      width: number;
      height: number;
      chart: XlsxChartView;
    }
  | {
      kind: "image";
      key: string;
      left: number;
      top: number;
      width: number;
      height: number;
      image: XlsxImageView;
      dataUri: string;
    };

function isLightColorHex(hex?: string): boolean {
  if (!hex) return true;
  const c = hex.replace("#", "");
  if (c.length !== 6) return true;
  const r = parseInt(c.slice(0, 2), 16);
  const g = parseInt(c.slice(2, 4), 16);
  const b = parseInt(c.slice(4, 6), 16);
  return !isNaN(r) && !isNaN(g) && !isNaN(b) && (0.299 * r + 0.587 * g + 0.114 * b) > 180;
}

function findRowIndexAtOffset(offsets: Float64Array, targetY: number): number {
  let lo = 0;
  let hi = offsets.length - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= targetY) {
      lo = mid + 1;
    } else if (offsets[mid] > targetY) {
      hi = mid - 1;
    } else {
      return mid;
    }
  }
  return Math.max(0, Math.min(lo, Math.max(0, offsets.length - 2)));
}

interface XlsxSheetRowProps {
  row: number;
  sheetIndex: number;
  rHeight: number;
  isFrozenRow: boolean;
  isFrozenRowEdge: boolean;
  frozenTop: number | undefined;
  frozenCols: number;
  frozenLeftPx: Record<number, number>;
  colIndices: number[];
  cellMap: Map<string, XlsxCellView>;
  mergeAnchorMap: Map<string, XlsxMergeRange>;
  mergeCoveredSet: Set<string>;
  selectedCol: number | null;
  activeMatchCol: number | null;
  searchHitCols: Set<number> | undefined;
  showGridLines: boolean;
  zoom: number;
  onSelectCell: (row: number, col: number) => void;
}

const XlsxSheetRow = React.memo(function XlsxSheetRow({
  row,
  sheetIndex,
  rHeight,
  isFrozenRow,
  isFrozenRowEdge,
  frozenTop,
  frozenCols,
  frozenLeftPx,
  colIndices,
  cellMap,
  mergeAnchorMap,
  mergeCoveredSet,
  selectedCol,
  activeMatchCol,
  searchHitCols,
  showGridLines,
  zoom,
  onSelectCell,
}: XlsxSheetRowProps) {
  const isSelectedRow = selectedCol !== null;
  const gridBorder = showGridLines ? "1px solid #E2E8F0" : undefined;

  return (
    <tr style={{ height: `${rHeight}px` }}>
      <th
        style={isFrozenRow ? { top: `${frozenTop}px` } : undefined}
        className={cn(
          "sticky left-0 border-b border-e border-slate-300 text-[11px] font-mono font-medium text-center select-none px-1",
          isFrozenRow ? "z-30" : "z-20",
          isSelectedRow
            ? "bg-emerald-500/15 text-emerald-800 border-e-emerald-500"
            : "bg-slate-100 text-slate-500",
          isFrozenRowEdge && "border-b-2 border-b-emerald-500/60",
        )}
      >
        {row}
      </th>
      {colIndices.map((col) => {
        const key = `${row}:${col}`;
        if (mergeCoveredSet.has(key)) {
          return null;
        }
        const cell = cellMap.get(key);
        const merge = mergeAnchorMap.get(key);
        const isFrozenCol = col <= frozenCols;
        const isFrozenColEdge = frozenCols > 0 && col === frozenCols;
        const isSelected = selectedCol === col;
        const isActiveMatch = activeMatchCol === col;
        const isSearchHit = searchHitCols ? searchHitCols.has(col) : false;

        const st = cell?.style;
        const defaultAlign: React.CSSProperties["textAlign"] =
          cell?.valueType === "number" || cell?.valueType === "date"
            ? "right"
            : cell?.valueType === "boolean" || cell?.valueType === "error"
              ? "center"
              : "left";
        const textAlign = st?.horizontalAlign ?? defaultAlign;
        const decorations: string[] = [];
        if (st?.underline) decorations.push("underline");
        if (st?.strike) decorations.push("line-through");

        const safeHref = sanitizeHref(cell?.hyperlink);

        const stickyPosStyle: React.CSSProperties = {};
        if (isFrozenRow) stickyPosStyle.top = `${frozenTop}px`;
        if (isFrozenCol) stickyPosStyle.left = `${frozenLeftPx[col]}px`;

        const effectiveBg = st?.fillColor;
        const fg = st?.color;
        const cellColor =
          cell?.valueType === "error"
            ? "#DC2626"
            : safeHref
              ? "#2563EB"
              : fg && isLightColorHex(fg) && (!effectiveBg || isLightColorHex(effectiveBg))
                ? "#0F172A"
                : fg || "#0F172A";

        const cellStyle: React.CSSProperties = {
          ...stickyPosStyle,
          backgroundColor: effectiveBg || (isFrozenRow || isFrozenCol ? "#FFFFFF" : undefined),
          color: cellColor,
          fontWeight: st?.bold ? 700 : undefined,
          fontStyle: st?.italic ? "italic" : undefined,
          textDecoration: decorations.length > 0 ? decorations.join(" ") : undefined,
          fontFamily: st?.fontFamily || undefined,
          fontSize: st?.fontSizePt ? `${Math.round(st.fontSizePt * (96 / 72) * zoom)}px` : undefined,
          textAlign,
          verticalAlign: st?.verticalAlign ?? "middle",
          borderTop: st?.borders?.top ?? gridBorder,
          borderRight: st?.borders?.right ?? gridBorder,
          borderBottom: st?.borders?.bottom ?? gridBorder,
          borderLeft: st?.borders?.left ?? gridBorder,
        };

        const zClass =
          isFrozenRow && isFrozenCol
            ? "sticky z-25"
            : isFrozenRow || isFrozenCol
              ? "sticky z-10"
              : "relative";

        return (
          <td
            key={col}
            id={cellDomId(sheetIndex, row, col)}
            data-cell-ref={cell?.ref ?? `${colIndexToLetters(col)}${row}`}
            colSpan={merge ? merge.endCol - merge.startCol + 1 : undefined}
            rowSpan={merge ? merge.endRow - merge.startRow + 1 : undefined}
            onClick={() => onSelectCell(row, col)}
            style={cellStyle}
            className={cn(
              zClass,
              "px-1.5 py-0.5 cursor-cell leading-tight",
              st?.wrapText
                ? "whitespace-pre-wrap break-words"
                : "whitespace-nowrap overflow-hidden text-ellipsis",
              isSelected && "outline-2 -outline-offset-2 outline-emerald-600 z-20",
              !isSelected && isActiveMatch && "bg-amber-200/80 outline-1 -outline-offset-1 outline-amber-600",
              !isSelected && !isActiveMatch && isSearchHit && "bg-amber-100/70",
              isFrozenRowEdge && "border-b-2! border-b-emerald-500/60!",
              isFrozenColEdge && "border-e-2! border-e-emerald-500/60!",
            )}
            title={
              cell?.formula
                ? `=${cell.formula} → ${cell.formattedValue}`
                : cell?.formattedValue || undefined
            }
          >
            {cell?.valueType === "formula" && (
              <span
                aria-hidden
                className="pointer-events-none absolute top-0 right-0 border-t-[5px] border-s-[5px] border-t-emerald-500 border-s-transparent"
              />
            )}
            {cell?.valueType === "error" && (
              <span
                aria-hidden
                className="pointer-events-none absolute top-0 right-0 border-t-[5px] border-s-[5px] border-t-rose-500 border-s-transparent"
              />
            )}
            {safeHref ? (
              <a
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
                className="inline-flex items-center gap-0.5 underline hover:opacity-80"
              >
                <span>{cell?.formattedValue}</span>
                <ExternalLink className="size-2.5 shrink-0 opacity-70" />
              </a>
            ) : (
              cell?.formattedValue ?? ""
            )}
          </td>
        );
      })}
    </tr>
  );
});

export interface RealXlsxViewerProps {
  view: RealXlsxView;
  onRequestSheetWindow?: (
    sheetIndex: number,
    rowStart: number,
    rowEnd: number,
  ) => Promise<void> | void;
  loadingSheetWindow?: boolean;
}

export function RealXlsxViewer({
  view,
  onRequestSheetWindow,
  loadingSheetWindow = false,
}: RealXlsxViewerProps) {
  const sheets = view.sheets;
  const [activeSheetIdx, setActiveSheetIdx] = React.useState<number>(() => {
    if (sheets.length === 0) return 0;
    const targetIdx = sheets.findIndex((s) => s.index === view.activeSheetIndex);
    if (targetIdx >= 0 && sheets[targetIdx].cells.length > 0) return targetIdx;
    const firstWithCells = sheets.findIndex((s) => s.cells.length > 0);
    if (firstWithCells >= 0) return firstWithCells;
    return targetIdx >= 0 ? targetIdx : 0;
  });
  const [selectedPos, setSelectedPos] = React.useState<{ row: number; col: number }>({
    row: 1,
    col: 1,
  });
  const [gridlinesOverride, setGridlinesOverride] = React.useState<boolean | null>(null);
  const [zoom, setZoom] = React.useState<number>(1);
  const [searchQuery, setSearchQuery] = React.useState<string>("");
  const deferredSearchQuery = React.useDeferredValue(searchQuery);
  const [searchCursor, setSearchCursor] = React.useState<number>(0);
  const [scrollState, setScrollState] = React.useState<{ top: number; height: number }>({
    top: 0,
    height: 0,
  });
  const [selectedDrawingKey, setSelectedDrawingKey] = React.useState<string | null>(null);
  const [drawingOverrides, setDrawingOverrides] = React.useState<
    Record<string, { left: number; top: number; width: number; height: number }>
  >({});

  React.useEffect(() => {
    setSelectedDrawingKey(null);
    setDrawingOverrides({});
  }, [activeSheetIdx, view]);

  const gridContainerRef = React.useRef<HTMLDivElement | null>(null);
  const scrollRafRef = React.useRef<number | null>(null);
  const requestedWindowsRef = React.useRef<Set<string>>(new Set());

  React.useEffect(() => {
    setActiveSheetIdx((cur) => {
      if (sheets.length === 0) return 0;
      return Math.min(Math.max(0, cur), sheets.length - 1);
    });
  }, [sheets.length]);

  const activeSheet: XlsxSheetView | undefined = sheets[activeSheetIdx] ?? sheets[0];

  const showGridLines =
    gridlinesOverride !== null ? gridlinesOverride : (activeSheet?.showGridLines ?? true);

  // Sheet structure & cell indexing (only recomputed when activeSheet changes, NOT on zoom!)
  const {
    cellMap,
    mergeAnchorMap,
    mergeCoveredSet,
    hiddenRowsSet,
    displayCols,
    colIndices,
    visibleRows,
    frozenRowsList,
    nonFrozenRows,
    nonFrozenRowIdxByNum,
  } = React.useMemo(() => {
    if (!activeSheet) {
      return {
        cellMap: new Map<string, XlsxCellView>(),
        mergeAnchorMap: new Map<string, XlsxMergeRange>(),
        mergeCoveredSet: new Set<string>(),
        hiddenRowsSet: new Set<number>(),
        displayCols: 0,
        colIndices: [] as number[],
        visibleRows: [] as number[],
        frozenRowsList: [] as number[],
        nonFrozenRows: [] as number[],
        nonFrozenRowIdxByNum: new Map<number, number>(),
      };
    }

    const cMap = new Map<string, XlsxCellView>();
    for (const c of activeSheet.cells) {
      cMap.set(`${c.row}:${c.col}`, c);
    }

    const mAnchors = new Map<string, XlsxMergeRange>();
    const mCovered = new Set<string>();
    for (const m of activeSheet.merges) {
      mAnchors.set(`${m.startRow}:${m.startCol}`, m);
      for (let r = m.startRow; r <= m.endRow; r++) {
        for (let c = m.startCol; c <= m.endCol; c++) {
          if (r === m.startRow && c === m.startCol) continue;
          mCovered.add(`${r}:${c}`);
        }
      }
    }

    const hRows = new Set<number>(activeSheet.hiddenRows ?? []);
    const cols = Math.max(activeSheet.colCount, MIN_DISPLAY_COLS);
    const colArr = Array.from({ length: cols }, (_, i) => i + 1);
    const totalRows = Math.max(activeSheet.rowCount, MIN_DISPLAY_ROWS);
    const vRows: number[] = [];
    const fRows: number[] = [];
    const nfRows: number[] = [];
    const nfIdxMap = new Map<number, number>();
    for (let r = 1; r <= totalRows; r++) {
      if (hRows.has(r)) continue;
      vRows.push(r);
      if (r <= activeSheet.frozenRows) {
        fRows.push(r);
      } else {
        nfIdxMap.set(r, nfRows.length);
        nfRows.push(r);
      }
    }

    return {
      cellMap: cMap,
      mergeAnchorMap: mAnchors,
      mergeCoveredSet: mCovered,
      hiddenRowsSet: hRows,
      displayCols: cols,
      colIndices: colArr,
      visibleRows: vRows,
      frozenRowsList: fRows,
      nonFrozenRows: nfRows,
      nonFrozenRowIdxByNum: nfIdxMap,
    };
  }, [activeSheet]);

  // Zoom-dependent geometry & prefix-sum offsets for O(log N) virtualization
  const {
    frozenLeftPx,
    frozenTopPx,
    frozenBodyHeightPx,
    colWidthScaled,
    rowHeightScaled,
    nonFrozenOffsets,
    totalNonFrozenHeightPx,
  } = React.useMemo(() => {
    if (!activeSheet) {
      return {
        frozenLeftPx: {} as Record<number, number>,
        frozenTopPx: {} as Record<number, number>,
        frozenBodyHeightPx: 0,
        colWidthScaled: {} as Record<number, number>,
        rowHeightScaled: {} as Record<number, number>,
        nonFrozenOffsets: new Float64Array(1),
        totalNonFrozenHeightPx: 0,
      };
    }

    const cw: Record<number, number> = {};
    const fLeft: Record<number, number> = {};
    let accLeft = ROW_NUM_COL_WIDTH_PX;
    for (let c = 1; c <= displayCols; c++) {
      const base = activeSheet.colWidthsPx?.[c] ?? DEFAULT_COL_WIDTH_PX;
      const w = Math.max(44, Math.round(base * zoom));
      cw[c] = w;
      if (c <= activeSheet.frozenCols) {
        fLeft[c] = accLeft;
        accLeft += w;
      }
    }

    const rh: Record<number, number> = {};
    const fTop: Record<number, number> = {};
    let accTop = HEADER_HEIGHT_PX;
    for (const r of frozenRowsList) {
      const base = activeSheet.rowHeightsPx?.[r] ?? DEFAULT_ROW_HEIGHT_PX;
      const h = Math.max(20, Math.round(base * zoom));
      rh[r] = h;
      fTop[r] = accTop;
      accTop += h;
    }

    const offsets = new Float64Array(nonFrozenRows.length + 1);
    let accY = 0;
    for (let i = 0; i < nonFrozenRows.length; i++) {
      const r = nonFrozenRows[i];
      const base = activeSheet.rowHeightsPx?.[r] ?? DEFAULT_ROW_HEIGHT_PX;
      const h = Math.max(20, Math.round(base * zoom));
      rh[r] = h;
      offsets[i] = accY;
      accY += h;
    }
    offsets[nonFrozenRows.length] = accY;

    return {
      frozenLeftPx: fLeft,
      frozenTopPx: fTop,
      frozenBodyHeightPx: accTop - HEADER_HEIGHT_PX,
      colWidthScaled: cw,
      rowHeightScaled: rh,
      nonFrozenOffsets: offsets,
      totalNonFrozenHeightPx: accY,
    };
  }, [activeSheet, displayCols, frozenRowsList, nonFrozenRows, zoom]);

  const { overlayItems, overlayBounds } = React.useMemo<{
    overlayItems: XlsxOverlayItem[];
    overlayBounds: { width: number; height: number };
  }>(() => {
    if (!activeSheet) return { overlayItems: [], overlayBounds: { width: 0, height: 0 } };
    const charts = activeSheet.charts ?? [];
    const images = activeSheet.images ?? [];
    if (charts.length === 0 && images.length === 0) {
      return { overlayItems: [], overlayBounds: { width: 0, height: 0 } };
    }

    const defaultRowHeight = Math.max(20, Math.round(DEFAULT_ROW_HEIGHT_PX * zoom));
    const defaultColWidth = Math.max(44, Math.round(DEFAULT_COL_WIDTH_PX * zoom));

    const items: XlsxOverlayItem[] = [];
    let maxOverlayRow = 1;
    const rawImages = images.map((image) => {
      const dataUri = isSafeImageDataUri(image.dataUri) ? image.dataUri!.trim() : undefined;
      const from = dataUri ? parseCellRef(image.fromCell) : null;
      const to = from ? parseCellRef(image.toCell) : null;
      if (from && from.row > maxOverlayRow) maxOverlayRow = from.row;
      if (to && to.row > maxOverlayRow) maxOverlayRow = to.row;
      return { image, dataUri, from, to };
    });
    const rawCharts = charts.map((chart) => {
      const from = parseCellRef(chart.fromCell);
      const to = from ? parseCellRef(chart.toCell) : null;
      if (from && from.row > maxOverlayRow) maxOverlayRow = from.row;
      if (to && to.row > maxOverlayRow) maxOverlayRow = to.row;
      return { chart, from, to };
    });

    const prefixRows = Math.min(Math.max(activeSheet.rowCount, MIN_DISPLAY_ROWS), maxOverlayRow, 50_000);
    const colPrefix = new Float64Array(displayCols + 2);
    colPrefix[1] = ROW_NUM_COL_WIDTH_PX;
    for (let c = 1; c <= displayCols; c++) {
      colPrefix[c + 1] = colPrefix[c] + (colWidthScaled[c] ?? defaultColWidth);
    }
    const rowPrefix = new Float64Array(prefixRows + 2);
    rowPrefix[1] = HEADER_HEIGHT_PX;
    for (let r = 1; r <= prefixRows; r++) {
      const h = hiddenRowsSet.has(r) ? 0 : (rowHeightScaled[r] ?? defaultRowHeight);
      rowPrefix[r + 1] = rowPrefix[r] + h;
    }
    const colLeft = (col: number): number =>
      col <= displayCols
        ? colPrefix[col]
        : colPrefix[displayCols + 1] + (col - displayCols - 1) * defaultColWidth;
    const rowTop = (row: number): number =>
      row <= prefixRows
        ? rowPrefix[row]
        : rowPrefix[prefixRows + 1] + (row - prefixRows - 1) * defaultRowHeight;

    let maxRight = 0;
    let maxBottom = 0;

    rawImages.forEach(({ image, dataUri, from, to }, i) => {
      if (!dataUri || !from) return;
      const hasAbsOffset = image.offsetXPx !== undefined || image.offsetYPx !== undefined;
      const left = hasAbsOffset
        ? ROW_NUM_COL_WIDTH_PX + Math.round((image.offsetXPx ?? 0) * zoom)
        : colLeft(from.col) + Math.round((image.fromOffsetXPx ?? 0) * zoom);
      const top = hasAbsOffset
        ? HEADER_HEIGHT_PX + Math.round((image.offsetYPx ?? 0) * zoom)
        : rowTop(from.row) + Math.round((image.fromOffsetYPx ?? 0) * zoom);
      let width = !hasAbsOffset && to ? colLeft(to.col) + Math.round((image.toOffsetXPx ?? 0) * zoom) - left : 0;
      let height = !hasAbsOffset && to ? rowTop(to.row) + Math.round((image.toOffsetYPx ?? 0) * zoom) - top : 0;
      if (!(width > 0)) width = Math.round((image.widthPx ?? 160) * zoom);
      if (!(height > 0)) height = Math.round((image.heightPx ?? 120) * zoom);
      const w = Math.max(24, width);
      const h = Math.max(16, height);
      maxRight = Math.max(maxRight, left + w + 16);
      maxBottom = Math.max(maxBottom, top + h + 16);
      items.push({
        kind: "image",
        key: `image-${i}`,
        left,
        top,
        width: w,
        height: h,
        image,
        dataUri,
      });
    });

    rawCharts.forEach(({ chart, from, to }, i) => {
      if (!from) return;
      const hasAbsOffset = chart.offsetXPx !== undefined || chart.offsetYPx !== undefined;
      const left = hasAbsOffset
        ? ROW_NUM_COL_WIDTH_PX + Math.round((chart.offsetXPx ?? 0) * zoom)
        : colLeft(from.col) + Math.round((chart.fromOffsetXPx ?? 0) * zoom);
      const top = hasAbsOffset
        ? HEADER_HEIGHT_PX + Math.round((chart.offsetYPx ?? 0) * zoom)
        : rowTop(from.row) + Math.round((chart.fromOffsetYPx ?? 0) * zoom);
      let width = !hasAbsOffset && to ? colLeft(to.col) + Math.round((chart.toOffsetXPx ?? 0) * zoom) - left : 0;
      let height = !hasAbsOffset && to ? rowTop(to.row) + Math.round((chart.toOffsetYPx ?? 0) * zoom) - top : 0;
      if (!(width > 0)) width = Math.round((chart.widthPx ?? 480) * zoom);
      if (!(height > 0)) height = Math.round((chart.heightPx ?? 300) * zoom);
      const w = Math.max(32, width);
      const h = Math.max(24, height);
      maxRight = Math.max(maxRight, left + w + 16);
      maxBottom = Math.max(maxBottom, top + h + 16);
      items.push({
        kind: "chart",
        key: `chart-${i}`,
        left,
        top,
        width: w,
        height: h,
        chart,
      });
    });

    return { overlayItems: items, overlayBounds: { width: maxRight, height: maxBottom } };
  }, [
    activeSheet,
    displayCols,
    colWidthScaled,
    rowHeightScaled,
    hiddenRowsSet,
    zoom,
  ]);

  // Measure viewport height on mount/resize
  React.useEffect(() => {
    const el = gridContainerRef.current;
    if (!el) return;
    const syncSize = () => {
      setScrollState((prev) =>
        prev.height === el.clientHeight && prev.top === el.scrollTop
          ? prev
          : { top: el.scrollTop, height: el.clientHeight },
      );
    };
    syncSize();
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(syncSize);
    obs.observe(el);
    return () => obs.disconnect();
  }, [activeSheet?.index]);

  const handleGridScroll = React.useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const nextTop = el.scrollTop;
    const nextHeight = el.clientHeight;
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
    }
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      setScrollState((prev) =>
        prev.top === nextTop && prev.height === nextHeight
          ? prev
          : { top: nextTop, height: nextHeight },
      );
    });
  }, []);

  React.useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  // Compute virtualized slice of non-frozen rows
  const { renderedNonFrozenRows, topSpacerPx, bottomSpacerPx, visibleRangeEndRow } = React.useMemo(() => {
    const total = nonFrozenRows.length;
    if (total === 0) {
      return { renderedNonFrozenRows: [] as number[], topSpacerPx: 0, bottomSpacerPx: 0, visibleRangeEndRow: 0 };
    }
    if (total <= VIRTUAL_ROW_THRESHOLD) {
      return {
        renderedNonFrozenRows: nonFrozenRows,
        topSpacerPx: 0,
        bottomSpacerPx: 0,
        visibleRangeEndRow: nonFrozenRows[total - 1],
      };
    }
    if (scrollState.height <= 0) {
      const fallbackEnd = Math.min(total - 1, JSDOM_FALLBACK_VISIBLE_ROWS - 1);
      return {
        renderedNonFrozenRows: nonFrozenRows.slice(0, fallbackEnd + 1),
        topSpacerPx: 0,
        bottomSpacerPx: Math.max(0, totalNonFrozenHeightPx - nonFrozenOffsets[fallbackEnd + 1]),
        visibleRangeEndRow: nonFrozenRows[fallbackEnd],
      };
    }

    const relTop = Math.max(0, scrollState.top - frozenBodyHeightPx);
    const relBottom = Math.max(relTop, relTop + scrollState.height);
    let startIdx = Math.max(0, findRowIndexAtOffset(nonFrozenOffsets, relTop) - VIRTUAL_ROW_OVERSCAN);
    const endIdx = Math.min(total - 1, findRowIndexAtOffset(nonFrozenOffsets, relBottom) + VIRTUAL_ROW_OVERSCAN);

    // Pull startIdx back if a vertical merge starts above startIdx and spans into the visible window
    if (activeSheet && activeSheet.merges.length > 0) {
      const firstVisRow = nonFrozenRows[startIdx];
      for (const m of activeSheet.merges) {
        if (m.startRow < firstVisRow && m.endRow >= firstVisRow) {
          const anchorIdx = nonFrozenRowIdxByNum.get(m.startRow);
          if (anchorIdx !== undefined && anchorIdx < startIdx) {
            startIdx = anchorIdx;
          }
        }
      }
    }

    return {
      renderedNonFrozenRows: nonFrozenRows.slice(startIdx, endIdx + 1),
      topSpacerPx: nonFrozenOffsets[startIdx],
      bottomSpacerPx: Math.max(0, totalNonFrozenHeightPx - nonFrozenOffsets[endIdx + 1]),
      visibleRangeEndRow: nonFrozenRows[endIdx],
    };
  }, [
    nonFrozenRows,
    scrollState.top,
    scrollState.height,
    frozenBodyHeightPx,
    nonFrozenOffsets,
    totalNonFrozenHeightPx,
    activeSheet,
    nonFrozenRowIdxByNum,
  ]);

  // Fetch deferred sheet or next row window on demand when scrolling near unloaded rows
  React.useEffect(() => {
    if (!activeSheet || !onRequestSheetWindow) return;
    const win = activeSheet.window;
    if (!win) return;

    if (win.deferred) {
      const reqKey = `${activeSheet.index}:1:${SHEET_WINDOW_CHUNK}`;
      if (!requestedWindowsRef.current.has(reqKey)) {
        requestedWindowsRef.current.add(reqKey);
        void onRequestSheetWindow(activeSheet.index, 1, SHEET_WINDOW_CHUNK);
      }
      return;
    }

    if (win.hasMore && visibleRangeEndRow >= win.rowEnd - 80) {
      const nextStart = win.rowEnd + 1;
      const nextEnd = Math.min(activeSheet.rowCount, nextStart + SHEET_WINDOW_CHUNK - 1);
      const reqKey = `${activeSheet.index}:${nextStart}:${nextEnd}`;
      if (nextStart <= nextEnd && !requestedWindowsRef.current.has(reqKey)) {
        requestedWindowsRef.current.add(reqKey);
        void onRequestSheetWindow(activeSheet.index, nextStart, nextEnd);
      }
    }
  }, [activeSheet, visibleRangeEndRow, onRequestSheetWindow]);

  const searchMatches = React.useMemo(() => {
    const q = deferredSearchQuery.trim().toLowerCase();
    if (!q || !activeSheet) return [] as XlsxCellView[];
    return activeSheet.cells.filter((cell) => {
      if (hiddenRowsSet.has(cell.row)) return false;
      return (
        cell.ref.toLowerCase().includes(q) ||
        cell.formattedValue.toLowerCase().includes(q) ||
        (cell.formula ? cell.formula.toLowerCase().includes(q) : false)
      );
    });
  }, [deferredSearchQuery, activeSheet, hiddenRowsSet]);

  const searchHitsByRow = React.useMemo(() => {
    const map = new Map<number, Set<number>>();
    for (const m of searchMatches) {
      let cols = map.get(m.row);
      if (!cols) {
        cols = new Set<number>();
        map.set(m.row, cols);
      }
      cols.add(m.col);
    }
    return map;
  }, [searchMatches]);

  React.useEffect(() => {
    setSearchCursor(0);
  }, [deferredSearchQuery, activeSheetIdx]);

  const handleSelectCell = React.useCallback((row: number, col: number) => {
    setSelectedDrawingKey(null);
    setSelectedPos({ row, col });
    gridContainerRef.current?.focus({ preventScroll: true });
  }, []);

  const jumpToCell = React.useCallback(
    (row: number, col: number) => {
      setSelectedPos({ row, col });
      const container = gridContainerRef.current;
      if (container && activeSheet) {
        const nfIdx = nonFrozenRowIdxByNum.get(row);
        if (nfIdx !== undefined && nonFrozenRows.length > VIRTUAL_ROW_THRESHOLD) {
          const targetTop = frozenBodyHeightPx + nonFrozenOffsets[nfIdx];
          const viewTop = container.scrollTop;
          const viewBottom = viewTop + container.clientHeight;
          const rH = rowHeightScaled[row] ?? DEFAULT_ROW_HEIGHT_PX;
          if (targetTop < viewTop + frozenBodyHeightPx) {
            container.scrollTop = Math.max(0, targetTop - frozenBodyHeightPx);
          } else if (targetTop + rH > viewBottom) {
            container.scrollTop = Math.max(0, targetTop + rH - container.clientHeight);
          }
        }
        requestAnimationFrame(() => {
          if (typeof document !== "undefined") {
            const el = document.getElementById(cellDomId(activeSheet.index, row, col));
            el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
          }
        });
      }
    },
    [activeSheet, nonFrozenRowIdxByNum, nonFrozenRows.length, frozenBodyHeightPx, nonFrozenOffsets, rowHeightScaled],
  );

  const handleStepMatch = React.useCallback(
    (dir: 1 | -1) => {
      if (searchMatches.length === 0) return;
      const nextIdx = (searchCursor + dir + searchMatches.length) % searchMatches.length;
      setSearchCursor(nextIdx);
      const hit = searchMatches[nextIdx];
      if (hit) jumpToCell(hit.row, hit.col);
    },
    [searchMatches, searchCursor, jumpToCell],
  );

  const handleGridKeyDown = React.useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!activeSheet || visibleRows.length === 0 || displayCols <= 0) return;
      const curRowIdx = visibleRows.indexOf(selectedPos.row);
      const safeRowIdx = curRowIdx >= 0 ? curRowIdx : 0;

      if (e.key === "ArrowDown" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        const nextRow = visibleRows[Math.min(visibleRows.length - 1, safeRowIdx + 1)];
        if (nextRow !== undefined) jumpToCell(nextRow, selectedPos.col);
      } else if (e.key === "ArrowUp" || (e.key === "Enter" && e.shiftKey)) {
        e.preventDefault();
        const nextRow = visibleRows[Math.max(0, safeRowIdx - 1)];
        if (nextRow !== undefined) jumpToCell(nextRow, selectedPos.col);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        jumpToCell(visibleRows[safeRowIdx], Math.min(displayCols, selectedPos.col + 1));
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        jumpToCell(visibleRows[safeRowIdx], Math.max(1, selectedPos.col - 1));
      } else if (e.key === "Tab") {
        e.preventDefault();
        if (e.shiftKey) {
          if (selectedPos.col > 1) {
            jumpToCell(visibleRows[safeRowIdx], selectedPos.col - 1);
          } else if (safeRowIdx > 0) {
            jumpToCell(visibleRows[safeRowIdx - 1], displayCols);
          }
        } else {
          if (selectedPos.col < displayCols) {
            jumpToCell(visibleRows[safeRowIdx], selectedPos.col + 1);
          } else if (safeRowIdx < visibleRows.length - 1) {
            jumpToCell(visibleRows[safeRowIdx + 1], 1);
          }
        }
      } else if (e.key === "Escape") {
        if (selectedDrawingKey) {
          e.preventDefault();
          setSelectedDrawingKey(null);
        } else if (searchQuery) {
          e.preventDefault();
          setSearchQuery("");
        } else {
          e.currentTarget.blur();
        }
      }
    },
    [activeSheet, visibleRows, displayCols, selectedPos, jumpToCell, searchQuery, selectedDrawingKey],
  );

  if (!activeSheet) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-muted-foreground p-6">
        Spreadsheet contains no worksheets.
      </div>
    );
  }

  const selectedCell = cellMap.get(`${selectedPos.row}:${selectedPos.col}`);
  const selectedRef = selectedCell?.ref ?? `${colIndexToLetters(selectedPos.col)}${selectedPos.row}`;
  const formulaBarValue = formatFormulaInput(selectedCell);
  const activeMatchCell =
    searchMatches.length > 0 ? searchMatches[searchCursor % searchMatches.length] : undefined;

  return (
    <div
      data-testid="real-xlsx-viewer"
      className="flex-1 flex flex-col min-h-0 overflow-hidden bg-background"
    >
      {/* Top Formula & Control Bar */}
      <div className="border-b border-border bg-card/40 px-2.5 py-1.5 flex flex-wrap items-center gap-1.5 shrink-0">
        <div
          data-testid="xlsx-name-box"
          className="h-7 min-w-[54px] px-2 rounded border border-border bg-background flex items-center justify-center font-mono text-xs font-semibold text-foreground shrink-0"
          title="Selected cell reference"
        >
          {selectedRef}
        </div>

        <div className="flex-1 min-w-[160px] h-7 rounded border border-border bg-background flex items-center px-2 gap-1.5 overflow-hidden">
          <span className="font-mono text-[11px] italic font-semibold text-muted-foreground select-none shrink-0">
            fx
          </span>
          <input
            data-testid="xlsx-formula-input"
            type="text"
            readOnly
            value={formulaBarValue}
            placeholder="Empty cell"
            aria-label="Formula bar"
            className="w-full bg-transparent text-xs font-mono text-foreground outline-none truncate"
          />
          {selectedCell?.formula && (
            <Badge
              variant="secondary"
              className="text-[10px] font-mono h-5 px-1.5 shrink-0"
              title="Evaluated formula value"
            >
              = {selectedCell.formattedValue}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <div className="relative flex items-center">
            <Search className="size-3 text-muted-foreground absolute start-2 pointer-events-none" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleStepMatch(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setSearchQuery("");
                  gridContainerRef.current?.focus();
                }
              }}
              placeholder="Find…"
              aria-label="Search cells"
              className="h-7 w-32 sm:w-36 ps-6 pe-2 text-xs font-mono bg-background"
            />
          </div>
          {searchQuery.trim().length > 0 && (
            <div className="flex items-center gap-0.5">
              <span className="text-[10px] font-mono text-muted-foreground px-1 tabular-nums">
                {searchMatches.length > 0
                  ? `${(searchCursor % searchMatches.length) + 1}/${searchMatches.length}`
                  : "0/0"}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={searchMatches.length === 0}
                onClick={() => handleStepMatch(-1)}
                aria-label="Previous match"
                className="h-7 w-6 text-muted-foreground"
              >
                <ChevronUp className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={searchMatches.length === 0}
                onClick={() => handleStepMatch(1)}
                aria-label="Next match"
                className="h-7 w-6 text-muted-foreground"
              >
                <ChevronDown className="size-3.5" />
              </Button>
            </div>
          )}

          <Button
            type="button"
            variant={showGridLines ? "secondary" : "ghost"}
            size="icon"
            onClick={() => setGridlinesOverride((v) => !(v ?? activeSheet.showGridLines))}
            aria-label="Toggle gridlines"
            title="Toggle gridlines"
            className="h-7 w-7"
          >
            <Grid3X3 className="size-3.5" />
          </Button>

          <select
            aria-label="Zoom"
            value={String(zoom)}
            onChange={(e) => setZoom(Number(e.target.value) || 1)}
            className="h-7 rounded border border-border bg-background px-1.5 text-[11px] font-mono text-foreground outline-none"
          >
            <option value="0.75">75%</option>
            <option value="0.9">90%</option>
            <option value="1">100%</option>
            <option value="1.15">115%</option>
            <option value="1.25">125%</option>
            <option value="1.5">150%</option>
          </select>
        </div>
      </div>

      {view.truncated && (
        <div className="px-3 py-1 text-[11px] bg-amber-500/15 border-b border-amber-500/30 text-amber-700 dark:text-amber-300 shrink-0">
          Large workbook preview truncated at sheet/cell display bounds to keep rendering fast.
        </div>
      )}

      {/* Scrollable 2D Spreadsheet Canvas */}
      <div
        ref={gridContainerRef}
        tabIndex={0}
        role="grid"
        aria-label={`Spreadsheet ${activeSheet.name}`}
        onKeyDown={handleGridKeyDown}
        onScroll={handleGridScroll}
        className="flex-1 min-h-0 overflow-auto bg-white text-slate-900 select-text relative focus:outline-none"
      >
        <table
          className="border-collapse table-fixed bg-white text-slate-900"
          style={{ fontSize: `${Math.round(12 * zoom)}px` }}
        >
          <colgroup>
            <col style={{ width: `${ROW_NUM_COL_WIDTH_PX}px` }} />
            {colIndices.map((col) => (
              <col key={col} style={{ width: `${colWidthScaled[col]}px` }} />
            ))}
          </colgroup>
          <thead>
            <tr style={{ height: `${HEADER_HEIGHT_PX}px` }}>
              <th
                className="sticky top-0 left-0 z-30 bg-slate-100 border-b border-e border-slate-300 text-[10px] font-mono text-slate-500 select-none"
                aria-label="Row and column origin"
              />
              {colIndices.map((col) => {
                const isFrozenCol = col <= activeSheet.frozenCols;
                const isFrozenEdge = activeSheet.frozenCols > 0 && col === activeSheet.frozenCols;
                const isSelectedCol = col === selectedPos.col;
                return (
                  <th
                    key={col}
                    style={
                      isFrozenCol ? { left: `${frozenLeftPx[col]}px` } : undefined
                    }
                    className={cn(
                      "sticky top-0 border-b border-e border-slate-300 text-[11px] font-mono font-semibold text-center select-none px-1",
                      isFrozenCol ? "z-30" : "z-20",
                      isSelectedCol
                        ? "bg-emerald-500/15 text-emerald-800 border-b-emerald-500"
                        : "bg-slate-100 text-slate-600",
                      isFrozenEdge && "border-e-2 border-e-emerald-500/60",
                    )}
                  >
                    {colIndexToLetters(col)}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {frozenRowsList.map((row) => (
              <XlsxSheetRow
                key={row}
                row={row}
                sheetIndex={activeSheet.index}
                rHeight={rowHeightScaled[row]}
                isFrozenRow={true}
                isFrozenRowEdge={activeSheet.frozenRows > 0 && row === activeSheet.frozenRows}
                frozenTop={frozenTopPx[row]}
                frozenCols={activeSheet.frozenCols}
                frozenLeftPx={frozenLeftPx}
                colIndices={colIndices}
                cellMap={cellMap}
                mergeAnchorMap={mergeAnchorMap}
                mergeCoveredSet={mergeCoveredSet}
                selectedCol={selectedPos.row === row ? selectedPos.col : null}
                activeMatchCol={activeMatchCell?.row === row ? activeMatchCell.col : null}
                searchHitCols={searchHitsByRow.get(row)}
                showGridLines={showGridLines}
                zoom={zoom}
                onSelectCell={handleSelectCell}
              />
            ))}
            {topSpacerPx > 0 && (
              <tr aria-hidden="true" style={{ height: `${topSpacerPx}px` }}>
                <td colSpan={colIndices.length + 1} className="p-0 border-0" />
              </tr>
            )}
            {renderedNonFrozenRows.map((row) => (
              <XlsxSheetRow
                key={row}
                row={row}
                sheetIndex={activeSheet.index}
                rHeight={rowHeightScaled[row]}
                isFrozenRow={false}
                isFrozenRowEdge={false}
                frozenTop={undefined}
                frozenCols={activeSheet.frozenCols}
                frozenLeftPx={frozenLeftPx}
                colIndices={colIndices}
                cellMap={cellMap}
                mergeAnchorMap={mergeAnchorMap}
                mergeCoveredSet={mergeCoveredSet}
                selectedCol={selectedPos.row === row ? selectedPos.col : null}
                activeMatchCol={activeMatchCell?.row === row ? activeMatchCell.col : null}
                searchHitCols={searchHitsByRow.get(row)}
                showGridLines={showGridLines}
                zoom={zoom}
                onSelectCell={handleSelectCell}
              />
            ))}
            {bottomSpacerPx > 0 && (
              <tr aria-hidden="true" style={{ height: `${bottomSpacerPx}px` }}>
                <td colSpan={colIndices.length + 1} className="p-0 border-0" />
              </tr>
            )}
          </tbody>
        </table>
        {overlayItems.length > 0 && (
          <div
            data-testid="xlsx-drawing-layer"
            style={{
              width: overlayBounds.width > 0 ? `${overlayBounds.width}px` : undefined,
              height: overlayBounds.height > 0 ? `${overlayBounds.height}px` : undefined,
            }}
            className="pointer-events-none absolute top-0 left-0 z-[5]"
          >
            {overlayItems.map((item) => {
              const override = drawingOverrides[item.key];
              const left = override ? override.left * zoom : item.left;
              const top = override ? override.top * zoom : item.top;
              const width = override ? override.width * zoom : item.width;
              const height = override ? override.height * zoom : item.height;
              const updateFrame = (next: {
                left: number;
                top: number;
                width: number;
                height: number;
              }) => {
                const safeZoom = zoom > 0 ? zoom : 1;
                setDrawingOverrides((prev) => ({
                  ...prev,
                  [item.key]: {
                    left: next.left / safeZoom,
                    top: next.top / safeZoom,
                    width: next.width / safeZoom,
                    height: next.height / safeZoom,
                  },
                }));
              };

              if (item.kind === "image") {
                return (
                  <XlsxDrawingBox
                    key={item.key}
                    testId="xlsx-image-overlay"
                    label={item.image.alt || "Spreadsheet image"}
                    left={left}
                    top={top}
                    width={width}
                    height={height}
                    selected={selectedDrawingKey === item.key}
                    onSelect={() => setSelectedDrawingKey(item.key)}
                    onChangeFrame={updateFrame}
                  >
                    <img
                      src={item.dataUri}
                      alt={item.image.alt || "Spreadsheet image"}
                      draggable={false}
                      loading="lazy"
                      decoding="async"
                      className="w-full h-full select-none object-contain pointer-events-none"
                    />
                  </XlsxDrawingBox>
                );
              }

              return (
                <XlsxDrawingBox
                  key={item.key}
                  testId="xlsx-chart-overlay"
                  label={item.chart.title || `${item.chart.chartType} chart`}
                  left={left}
                  top={top}
                  width={width}
                  height={height}
                  selected={selectedDrawingKey === item.key}
                  onSelect={() => setSelectedDrawingKey(item.key)}
                  onChangeFrame={updateFrame}
                >
                  <OfficeChart
                    chartType={item.chart.chartType}
                    title={item.chart.title}
                    categories={item.chart.categories}
                    series={item.chart.series}
                    xAxis={item.chart.xAxis}
                    yAxis={item.chart.yAxis}
                    scatterStyle={item.chart.scatterStyle}
                    width={Math.max(80, Math.round(width))}
                    height={Math.max(60, Math.round(height))}
                    className="w-full h-full bg-white border border-slate-200 rounded-md shadow-sm p-2 flex flex-col overflow-hidden pointer-events-none select-none"
                  />
                </XlsxDrawingBox>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom Interactive Sheet Tabs & Stats Bar */}
      <div className="h-9 border-t border-border bg-card/50 px-2 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 overflow-x-auto no-scrollbar min-w-0 py-1">
          {sheets.map((s, idx) => {
            if (s.state === "veryHidden") return null;
            const isActive = idx === activeSheetIdx;
            return (
              <button
                key={`${s.index}-${s.name}`}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => {
                  setActiveSheetIdx(idx);
                  setSelectedPos({ row: 1, col: 1 });
                }}
                style={
                  s.tabColor
                    ? { borderBottomColor: s.tabColor, borderBottomWidth: "2px" }
                    : undefined
                }
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-t px-2.5 py-1 text-xs font-medium border transition-colors shrink-0",
                  isActive
                    ? "bg-background text-foreground border-border shadow-2xs"
                    : "bg-transparent text-muted-foreground border-transparent hover:bg-accent/50 hover:text-foreground",
                  s.state === "hidden" && "opacity-60 italic",
                )}
              >
                <FileSpreadsheet className="size-3 text-emerald-500 shrink-0" />
                <span className="truncate max-w-[140px]">{s.name}</span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 text-[11px] font-mono text-muted-foreground shrink-0">
          {loadingSheetWindow && (
            <span className="text-[10px] text-emerald-600 dark:text-emerald-400">Loading rows…</span>
          )}
          {activeSheet.autoFilterRef && (
            <Badge variant="outline" className="text-[9px] font-mono h-5 px-1.5">
              Filter {activeSheet.autoFilterRef}
            </Badge>
          )}
          <span>
            {activeSheet.rowCount} × {activeSheet.colCount}
            {activeSheet.formulaCount > 0
              ? ` • ${activeSheet.formulaCount} formula${activeSheet.formulaCount === 1 ? "" : "s"}`
              : ""}
          </span>
        </div>
      </div>
    </div>
  );
}
