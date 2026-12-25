import { describe, expect, it } from "vitest";
import {
  colIndexToA1,
  diffUniverCellsToEditOps,
  realXlsxViewToUniverWorkbook,
} from "./univer-adapter";
import type { RealXlsxView } from "./xlsx-engine";

function makeView(): RealXlsxView {
  return {
    kind: "xlsx",
    format: "xlsx",
    title: "Q4 Budget",
    activeSheetIndex: 0,
    sheets: [
      {
        name: "Summary",
        index: 0,
        state: "visible",
        rowCount: 3,
        colCount: 3,
        formulaCount: 1,
        showGridLines: true,
        frozenRows: 1,
        frozenCols: 0,
        tabColor: "#10B981",
        colWidthsPx: { 1: 120 },
        rowHeightsPx: { 1: 32 },
        hiddenRows: [],
        merges: [{ ref: "A3:B3", startRow: 3, startCol: 1, endRow: 3, endCol: 2 }],
        cells: [
          {
            row: 1,
            col: 1,
            ref: "A1",
            raw: "Metric",
            valueType: "string",
            formattedValue: "Metric",
            style: {
              bold: true,
              fillColor: "#F1F5F9",
              borders: {
                top: "1px solid #000000",
                right: "2px solid #334155",
                bottom: "3px solid #0f172a",
                left: "1px dotted #94a3b8",
              },
            },
          },
          {
            row: 2,
            col: 1,
            ref: "A2",
            raw: 100,
            valueType: "number",
            formattedValue: "100",
          },
          {
            row: 2,
            col: 2,
            ref: "B2",
            raw: "=A2*2",
            valueType: "formula",
            formula: "=A2*2",
            evaluatedValue: 200,
            formattedValue: "200",
          },
        ],
      },
    ],
  };
}

describe("univer-adapter", () => {
  it("converts A1 column indices accurately", () => {
    expect(colIndexToA1(1)).toBe("A");
    expect(colIndexToA1(26)).toBe("Z");
    expect(colIndexToA1(27)).toBe("AA");
  });

  it("maps RealXlsxView metadata, styles, formulas, merges, and freeze panes into Univer workbook data", () => {
    const wb = realXlsxViewToUniverWorkbook(makeView());
    expect(wb.name).toBe("Q4 Budget");
    const ws = wb.sheets[wb.sheetOrder[0]];
    expect(ws.name).toBe("Summary");
    expect(ws.freeze).toEqual({ xSplit: 0, ySplit: 1, startRow: 1, startColumn: 0 });
    expect(ws.mergeData).toEqual([{ startRow: 2, startColumn: 0, endRow: 2, endColumn: 1 }]);
    expect(ws.columnData?.[0]).toEqual({ w: 120 });
    expect(ws.rowData?.[0]).toEqual({ h: 32 });
    expect(ws.cellData?.[0]?.[0]).toMatchObject({
      v: "Metric",
      t: 1,
      s: {
        bl: 1,
        bg: { rgb: "#F1F5F9" },
        bd: {
          t: { s: 1, cl: { rgb: "#000000" } },
          r: { s: 8, cl: { rgb: "#334155" } },
          b: { s: 13, cl: { rgb: "#0F172A" } },
          l: { s: 3, cl: { rgb: "#94A3B8" } },
        },
      },
    });
    expect(ws.cellData?.[1]?.[1]).toMatchObject({ f: "=A2*2", v: 200, t: 2 });
  });

  it("diffs edited Univer snapshots into minimal set_cells edit operations", () => {
    const view = makeView();
    const snapshot = realXlsxViewToUniverWorkbook(view);
    const ws = snapshot.sheets[snapshot.sheetOrder[0]];
    // Unchanged round-trip yields zero ops.
    expect(diffUniverCellsToEditOps(view, snapshot)).toEqual({ operations: [], modifiedCells: 0 });

    // Edit A2, add C2, clear A1.
    ws.cellData![1][0] = { v: 250, t: 2 };
    ws.cellData![1][2] = { v: "Updated", t: 1 };
    delete ws.cellData![0][0];

    const diff = diffUniverCellsToEditOps(view, snapshot);
    expect(diff.modifiedCells).toBe(3);
    expect(diff.operations).toEqual([
      {
        type: "set_cells",
        sheet: "Summary",
        cells: {
          A1: null,
          A2: 250,
          C2: "Updated",
        },
      },
    ]);
  });

  it("chunks large per-sheet edits at 5000 cells per operation", () => {
    const view = makeView();
    const snapshot = realXlsxViewToUniverWorkbook(view);
    const ws = snapshot.sheets[snapshot.sheetOrder[0]];
    ws.cellData = ws.cellData ?? {};
    for (let r = 10; r < 5015; r++) {
      ws.cellData[r] = { 0: { v: r, t: 2 } };
    }
    const diff = diffUniverCellsToEditOps(view, snapshot);
    expect(diff.modifiedCells).toBe(5005);
    expect(diff.operations).toHaveLength(2);
    const [op0, op1] = diff.operations;
    expect(op0.type).toBe("set_cells");
    expect(op1.type).toBe("set_cells");
    if (op0.type === "set_cells" && op1.type === "set_cells") {
      expect(Object.keys(op0.cells ?? {})).toHaveLength(5000);
      expect(Object.keys(op1.cells ?? {})).toHaveLength(5);
    }
  });
});
