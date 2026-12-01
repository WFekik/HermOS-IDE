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
  XlsxMergeRange,
  XlsxSheetView,
} from "@/lib/office/ooxml-viewer";

const HEADER_HEIGHT_PX = 26;
const ROW_NUM_COL_WIDTH_PX = 46;
const DEFAULT_COL_WIDTH_PX = 104;
const DEFAULT_ROW_HEIGHT_PX = 24;
const MIN_DISPLAY_COLS = 10;
const MIN_DISPLAY_ROWS = 20;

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

function isLightColorHex(hex?: string): boolean {
  if (!hex) return true;
  const c = hex.replace("#", "");
  if (c.length !== 6) return true;
  const r = parseInt(c.slice(0, 2), 16);
  const g = parseInt(c.slice(2, 4), 16);
  const b = parseInt(c.slice(4, 6), 16);
  return !isNaN(r) && !isNaN(g) && !isNaN(b) && (0.299 * r + 0.587 * g + 0.114 * b) > 180;
}

export function RealXlsxViewer({ view }: { view: RealXlsxView }) {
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
  const [searchCursor, setSearchCursor] = React.useState<number>(0);

  const gridContainerRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    setActiveSheetIdx((cur) => {
      if (sheets.length === 0) return 0;
      return Math.min(Math.max(0, cur), sheets.length - 1);
    });
  }, [sheets.length]);

  const activeSheet: XlsxSheetView | undefined = sheets[activeSheetIdx] ?? sheets[0];

  const showGridLines =
    gridlinesOverride !== null ? gridlinesOverride : (activeSheet?.showGridLines ?? true);

  const {
    cellMap,
    mergeAnchorMap,
    mergeCoveredSet,
    hiddenRowsSet,
    displayCols,
    visibleRows,
    frozenLeftPx,
    frozenTopPx,
    colWidthScaled,
    rowHeightScaled,
  } = React.useMemo(() => {
    const empty = {
      cellMap: new Map<string, XlsxCellView>(),
      mergeAnchorMap: new Map<string, XlsxMergeRange>(),
      mergeCoveredSet: new Set<string>(),
      hiddenRowsSet: new Set<number>(),
      displayCols: 0,
      visibleRows: [] as number[],
      frozenLeftPx: {} as Record<number, number>,
      frozenTopPx: {} as Record<number, number>,
      colWidthScaled: {} as Record<number, number>,
      rowHeightScaled: {} as Record<number, number>,
    };
    if (!activeSheet) return empty;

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
    const totalRows = Math.max(activeSheet.rowCount, MIN_DISPLAY_ROWS);
    const vRows: number[] = [];
    for (let r = 1; r <= totalRows; r++) {
      if (!hRows.has(r)) vRows.push(r);
    }

    const cw: Record<number, number> = {};
    const fLeft: Record<number, number> = {};
    let accLeft = ROW_NUM_COL_WIDTH_PX;
    for (let c = 1; c <= cols; c++) {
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
    for (const r of vRows) {
      const base = activeSheet.rowHeightsPx?.[r] ?? DEFAULT_ROW_HEIGHT_PX;
      const h = Math.max(20, Math.round(base * zoom));
      rh[r] = h;
      if (r <= activeSheet.frozenRows) {
        fTop[r] = accTop;
        accTop += h;
      }
    }

    return {
      cellMap: cMap,
      mergeAnchorMap: mAnchors,
      mergeCoveredSet: mCovered,
      hiddenRowsSet: hRows,
      displayCols: cols,
      visibleRows: vRows,
      frozenLeftPx: fLeft,
      frozenTopPx: fTop,
      colWidthScaled: cw,
      rowHeightScaled: rh,
    };
  }, [activeSheet, zoom]);

  const searchMatches = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || !activeSheet) return [] as XlsxCellView[];
    return activeSheet.cells.filter((cell) => {
      if (hiddenRowsSet.has(cell.row)) return false;
      return (
        cell.ref.toLowerCase().includes(q) ||
        cell.formattedValue.toLowerCase().includes(q) ||
        (cell.formula ? cell.formula.toLowerCase().includes(q) : false)
      );
    });
  }, [searchQuery, activeSheet, hiddenRowsSet]);

  const searchMatchSet = React.useMemo(() => {
    const set = new Set<string>();
    for (const m of searchMatches) {
      set.add(`${m.row}:${m.col}`);
    }
    return set;
  }, [searchMatches]);

  React.useEffect(() => {
    setSearchCursor(0);
  }, [searchQuery, activeSheetIdx]);

  const jumpToCell = React.useCallback(
    (row: number, col: number) => {
      setSelectedPos({ row, col });
      if (typeof document !== "undefined" && activeSheet) {
        const el = document.getElementById(cellDomId(activeSheet.index, row, col));
        el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
    },
    [activeSheet],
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
        if (searchQuery) {
          e.preventDefault();
          setSearchQuery("");
        } else {
          e.currentTarget.blur();
        }
      }
    },
    [activeSheet, visibleRows, displayCols, selectedPos, jumpToCell, searchQuery],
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
  const colIndices = Array.from({ length: displayCols }, (_, i) => i + 1);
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
            {visibleRows.map((row) => {
              const isFrozenRow = row <= activeSheet.frozenRows;
              const isFrozenRowEdge = activeSheet.frozenRows > 0 && row === activeSheet.frozenRows;
              const isSelectedRow = row === selectedPos.row;
              const rHeight = rowHeightScaled[row];

              return (
                <tr key={row} style={{ height: `${rHeight}px` }}>
                  <th
                    style={isFrozenRow ? { top: `${frozenTopPx[row]}px` } : undefined}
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
                    if (mergeCoveredSet.has(`${row}:${col}`)) {
                      return null;
                    }
                    const cell = cellMap.get(`${row}:${col}`);
                    const merge = mergeAnchorMap.get(`${row}:${col}`);
                    const isFrozenCol = col <= activeSheet.frozenCols;
                    const isFrozenColEdge =
                      activeSheet.frozenCols > 0 && col === activeSheet.frozenCols;
                    const isSelected = selectedPos.row === row && selectedPos.col === col;
                    const isActiveMatch =
                      activeMatchCell?.row === row && activeMatchCell?.col === col;
                    const isSearchHit = searchMatchSet.has(`${row}:${col}`);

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
                    const gridBorder = showGridLines ? "1px solid #E2E8F0" : undefined;

                    const stickyPosStyle: React.CSSProperties = {};
                    if (isFrozenRow) stickyPosStyle.top = `${frozenTopPx[row]}px`;
                    if (isFrozenCol) stickyPosStyle.left = `${frozenLeftPx[col]}px`;

                    const effectiveBg = st?.fillColor;
                    const cellColor = (() => {
                      if (cell?.valueType === "error") return "#DC2626";
                      if (safeHref) return "#2563EB";
                      const fg = st?.color;
                      if (fg && isLightColorHex(fg) && (!effectiveBg || isLightColorHex(effectiveBg))) {
                        return "#0F172A";
                      }
                      return fg || "#0F172A";
                    })();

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
                        id={cellDomId(activeSheet.index, row, col)}
                        data-cell-ref={cell?.ref ?? `${colIndexToLetters(col)}${row}`}
                        colSpan={merge ? merge.endCol - merge.startCol + 1 : undefined}
                        rowSpan={merge ? merge.endRow - merge.startRow + 1 : undefined}
                        onClick={() => {
                          setSelectedPos({ row, col });
                          gridContainerRef.current?.focus({ preventScroll: true });
                        }}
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
            })}
          </tbody>
        </table>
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
