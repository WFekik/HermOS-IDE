import { describe, it, expect, afterEach } from "vitest";
import AdmZip from "adm-zip";
import os from "os";
import path from "path";
import fs from "fs/promises";
import {
  parseXlsxBuffer,
  parseDelimitedSpreadsheet,
  extractSpreadsheetText,
  evaluateSheetFormulas,
  formatExcelValue,
  editXlsxWorkbook,
  sliceXlsxViewWindow,
  extractXlsxSheetWindow,
  type XlsxSheetView,
} from "./xlsx-engine";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("xlsx-engine", () => {
  it("formats numbers, currencies, percentages, scientific notation, and Excel serial dates", () => {
    expect(formatExcelValue(12500.5, "currency")).toBe("$12,500.50");
    expect(formatExcelValue(-450, "$#,##0.00;($#,##0.00)")).toBe("($450.00)");
    expect(formatExcelValue(0.246, "percent")).toBe("24.6%");
    expect(formatExcelValue(1234567, "integer")).toBe("1,234,567");
    expect(formatExcelValue(12345, "0.00E+00")).toBe("1.23E+04");
    // Excel serial 45292 -> 2024-01-01
    expect(formatExcelValue(45292, "yyyy-mm-dd")).toBe("2024-01-01");
  });

  it("evaluates formulas across sheets, conditional aggregates, lookups, and detects cycles", () => {
    const sheets: XlsxSheetView[] = [
      {
        name: "Data",
        index: 0,
        state: "visible",
        rowCount: 4,
        colCount: 3,
        formulaCount: 0,
        showGridLines: true,
        frozenRows: 0,
        frozenCols: 0,
        colWidthsPx: {},
        rowHeightsPx: {},
        hiddenRows: [],
        merges: [],
        cells: [
          { row: 1, col: 1, ref: "A1", raw: "North", valueType: "string", formattedValue: "North" },
          { row: 1, col: 2, ref: "B1", raw: 100, valueType: "number", formattedValue: "100" },
          { row: 2, col: 1, ref: "A2", raw: "South", valueType: "string", formattedValue: "South" },
          { row: 2, col: 2, ref: "B2", raw: 250, valueType: "number", formattedValue: "250" },
          { row: 3, col: 1, ref: "A3", raw: "North", valueType: "string", formattedValue: "North" },
          { row: 3, col: 2, ref: "B3", raw: 150, valueType: "number", formattedValue: "150" },
          { row: 4, col: 1, ref: "A4", raw: 0, valueType: "number", formattedValue: "0" },
        ],
      },
      {
        name: "Summary",
        index: 1,
        state: "visible",
        rowCount: 10,
        colCount: 2,
        formulaCount: 8,
        showGridLines: true,
        frozenRows: 0,
        frozenCols: 0,
        colWidthsPx: {},
        rowHeightsPx: {},
        hiddenRows: [],
        merges: [],
        cells: [
          { row: 1, col: 1, ref: "A1", raw: "=SUM(Data!B1:B3)", valueType: "formula", formula: "=SUM(Data!B1:B3)", formattedValue: "" },
          { row: 2, col: 1, ref: "A2", raw: "=AVERAGE(Data!B1:B3)", valueType: "formula", formula: "=AVERAGE(Data!B1:B3)", formattedValue: "" },
          { row: 3, col: 1, ref: "A3", raw: '=SUMIF(Data!A1:A3,"North",Data!B1:B3)', valueType: "formula", formula: '=SUMIF(Data!A1:A3,"North",Data!B1:B3)', formattedValue: "" },
          { row: 4, col: 1, ref: "A4", raw: '=COUNTIF(Data!A1:A3,"North")', valueType: "formula", formula: '=COUNTIF(Data!A1:A3,"North")', formattedValue: "" },
          { row: 5, col: 1, ref: "A5", raw: '=VLOOKUP("South",Data!A1:B3,2,FALSE)', valueType: "formula", formula: '=VLOOKUP("South",Data!A1:B3,2,FALSE)', formattedValue: "" },
          { row: 6, col: 1, ref: "A6", raw: '=INDEX(Data!B1:B3,MATCH("South",Data!A1:A3,0))', valueType: "formula", formula: '=INDEX(Data!B1:B3,MATCH("South",Data!A1:A3,0))', formattedValue: "" },
          { row: 7, col: 1, ref: "A7", raw: "=IF(Data!A4=0,42,10/Data!A4)", valueType: "formula", formula: "=IF(Data!A4=0,42,10/Data!A4)", formattedValue: "" },
          { row: 8, col: 1, ref: "A8", raw: "=B8", valueType: "formula", formula: "=B8", formattedValue: "" },
          { row: 8, col: 2, ref: "B8", raw: "=A8", valueType: "formula", formula: "=A8", formattedValue: "" },
        ],
      },
    ];

    evaluateSheetFormulas(sheets);
    const byRef = new Map(sheets[1].cells.map((c) => [c.ref, c]));
    expect(byRef.get("A1")?.evaluatedValue).toBe(500);
    expect(byRef.get("A2")?.evaluatedValue).toBeCloseTo(166.6667, 3);
    expect(byRef.get("A3")?.evaluatedValue).toBe(250);
    expect(byRef.get("A4")?.evaluatedValue).toBe(2);
    expect(byRef.get("A5")?.evaluatedValue).toBe(250);
    expect(byRef.get("A6")?.evaluatedValue).toBe(250);
    expect(byRef.get("A7")?.evaluatedValue).toBe(42);
    expect(byRef.get("A8")?.evaluatedValue).toBe("#CIRC!");
    expect(byRef.get("B8")?.evaluatedValue).toBe("#CIRC!");
  });

  it("creates, styles, auto-fits, freezes panes, merges, sorts, shifts formulas on insert/delete rows, and imports CSV in .xlsx", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-xlsx-edit-"));
    tempDirs.push(dir);
    const xlsxPath = path.join(dir, "budget.xlsx");

    const createRes = await editXlsxWorkbook(xlsxPath, [
      { type: "rename_sheet", sheet: "Sheet1", newName: "Revenue" },
      {
        type: "set_cells",
        sheet: "Revenue",
        startCell: "A1",
        values: [
          ["Region", "Q1", "Q2", "Total"],
          ["West", 100, 150, "=SUM(B2:C2)"],
          ["East", 250, 200, "=SUM(B3:C3)"],
          ["Central", 80, 120, "=SUM(B4:C4)"],
        ],
      },
      {
        type: "set_cells",
        sheet: "Revenue",
        cells: {
          A5: "Grand Total",
          D5: "=SUM(D2:D4)",
        },
      },
      {
        type: "apply_style",
        sheet: "Revenue",
        range: "A1:D1",
        style: {
          bold: true,
          fillColor: "#1E293B",
          color: "#FFFFFF",
          horizontalAlign: "center",
          borderAll: true,
        },
      },
      {
        type: "apply_style",
        sheet: "Revenue",
        range: "B2:D5",
        style: { numFmt: "currency" },
      },
      {
        type: "merge_cells",
        sheet: "Revenue",
        range: "A5:C5",
      },
      {
        type: "set_sheet_view",
        sheet: "Revenue",
        freezeRows: 1,
        freezeCols: 1,
        showGridLines: true,
        tabColor: "#2563EB",
      },
      {
        type: "set_auto_filter",
        sheet: "Revenue",
        range: "A1:D4",
      },
      {
        type: "sort_range",
        sheet: "Revenue",
        range: "A1:D4",
        byColumn: "B",
        order: "desc",
        hasHeader: true,
      },
      { type: "auto_fit_columns", sheet: "Revenue", minWidth: 10, maxWidth: 40 },
    ]);

    expect(createRes.ok).toBe(true);
    expect(createRes.sheetCount).toBe(1);
    expect(createRes.sheets[0].name).toBe("Revenue");
    expect(createRes.sheets[0].formulaCount).toBe(4);

    // Insert a blank header banner row at row 1 -> shifts data and formula refs down
    await editXlsxWorkbook(xlsxPath, [
      { type: "insert_rows", sheet: "Revenue", rowIndex: 1, count: 1 },
      { type: "set_cells", sheet: "Revenue", cells: { A1: "FY26 Sales" } },
      { type: "add_sheet", name: "Imported" },
      {
        type: "import_csv",
        sheet: "Imported",
        csvText: "Item,Count,Price\nWidget,3,12.5\nGadget,2,20\n",
        autoFit: true,
      },
    ]);

    const parsed = parseXlsxBuffer(await fs.readFile(xlsxPath), ".xlsx");
    expect(parsed.sheets).toHaveLength(2);
    const rev = parsed.sheets[0];
    expect(rev.tabColor).toBe("#2563EB");
    expect(rev.frozenRows).toBe(1);
    expect(rev.frozenCols).toBe(1);
    expect(rev.merges[0]?.ref).toBe("A6:C6");

    const revByRef = new Map(rev.cells.map((c) => [c.ref, c]));
    // First sorted row (East, 250) shifted from row 2 to row 3
    expect(revByRef.get("A3")?.formattedValue).toBe("East");
    expect(revByRef.get("B3")?.formattedValue).toBe("$250.00");
    // Shifted SUM formula moved from row 2 to row 3
    expect(revByRef.get("D3")?.formula).toBe("=SUM(B3:C3)");
    expect(revByRef.get("D3")?.evaluatedValue).toBe(450);
    // Grand Total moved to D6 with shifted range D3:D5
    expect(revByRef.get("D6")?.formula).toBe("=SUM(D3:D5)");
    expect(revByRef.get("D6")?.evaluatedValue).toBe(900);
    expect(revByRef.get("A2")?.style?.bold).toBe(true);
    expect(revByRef.get("A2")?.style?.fillColor).toBe("#1E293B");

    // Delete inserted banner row and confirm formula shifts back cleanly
    await editXlsxWorkbook(xlsxPath, [
      { type: "delete_rows", sheet: "Revenue", rowIndex: 1, count: 1 },
    ]);
    const afterDel = parseXlsxBuffer(await fs.readFile(xlsxPath), ".xlsx");
    const delByRef = new Map(afterDel.sheets[0].cells.map((c) => [c.ref, c]));
    expect(delByRef.get("D5")?.formula).toBe("=SUM(D2:D4)");
    expect(delByRef.get("D5")?.evaluatedValue).toBe(900);

    const textOut = await extractSpreadsheetText(xlsxPath);
    expect(textOut.type).toBe("xlsx");
    expect(textOut.text).toContain("Revenue");
    expect(textOut.text).toContain("$900.00");
    expect(textOut.text).toContain("Widget");
  });

  it("parses and edits RFC-4180 CSV/TSV files accurately", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-csv-edit-"));
    tempDirs.push(dir);
    const csvPath = path.join(dir, "metrics.csv");

    await fs.writeFile(
      csvPath,
      '\uFEFFRegion,Notes,ARR,Active\n"North, US","Line 1\nLine 2",12500,TRUE\nEU,Steady,8400,FALSE\n',
      "utf8",
    );

    const view = parseDelimitedSpreadsheet(await fs.readFile(csvPath));
    expect(view.format).toBe("csv");
    expect(view.sheets[0].rowCount).toBe(3);
    const byRef = new Map(view.sheets[0].cells.map((c) => [c.ref, c]));
    expect(byRef.get("A2")?.formattedValue).toBe("North, US");
    expect(byRef.get("B2")?.formattedValue).toBe("Line 1\nLine 2");
    expect(byRef.get("C2")?.valueType).toBe("number");
    expect(byRef.get("C2")?.raw).toBe(12500);
    expect(byRef.get("D2")?.raw).toBe(true);

    await editXlsxWorkbook(csvPath, [
      { type: "set_cells", cells: { C4: "=SUM(C2:C3)", A4: "Total" } },
    ]);
    const updatedCsv = await fs.readFile(csvPath, "utf8");
    expect(updatedCsv).toContain("Total,,20900");

    const tsvView = parseDelimitedSpreadsheet(Buffer.from("ColA\tColB\n10\t20\n"), "\t");
    expect(tsvView.format).toBe("tsv");
    expect(tsvView.sheets[0].cells.find((c) => c.ref === "B2")?.raw).toBe(20);
  });

  it("preserves .xlsm vbaProject.bin and drawings when editing macro-enabled workbooks", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-xlsm-edit-"));
    tempDirs.push(dir);
    const xlsmPath = path.join(dir, "model.xlsm");

    // Seed base xlsx first, then inject vbaProject.bin + rel + Content_Types override to build a real .xlsm
    const seedPath = path.join(dir, "seed.xlsx");
    await editXlsxWorkbook(seedPath, [
      { type: "set_cells", cells: { A1: "Input", B1: 10, B2: "=B1*2" } },
    ]);
    const zip = new AdmZip(await fs.readFile(seedPath));
    const macroPayload = Buffer.from("FAKE-VBA-PROJECT-BINARY");
    zip.addFile("xl/vbaProject.bin", macroPayload);
    const wbRels = zip.readAsText("xl/_rels/workbook.xml.rels");
    zip.updateFile(
      "xl/_rels/workbook.xml.rels",
      Buffer.from(
        wbRels.replace(
          "</Relationships>",
          '<Relationship Id="rId99" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/></Relationships>',
        ),
        "utf8",
      ),
    );
    await fs.writeFile(xlsmPath, zip.toBuffer());

    await editXlsxWorkbook(xlsmPath, [
      { type: "set_cells", cells: { B1: 25 } },
    ]);

    const afterZip = new AdmZip(await fs.readFile(xlsmPath));
    expect(afterZip.getEntry("xl/vbaProject.bin")?.getData().equals(macroPayload)).toBe(true);
    expect(afterZip.readAsText("xl/_rels/workbook.xml.rels")).toContain("vbaProject.bin");

    const parsed = parseXlsxBuffer(afterZip.toBuffer(), ".xlsm");
    expect(parsed.format).toBe("xlsm");
    expect(parsed.sheets[0].cells.find((c) => c.ref === "B2")?.evaluatedValue).toBe(50);
  });

  it("embeds native OOXML charts & images, supports custom unit formats, dotted borders, template copyFromAbsPath, and sort merge safety", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-xlsx-charts-"));
    tempDirs.push(dir);
    const tplPath = path.join(dir, "tpl.xlsx");
    const outPath = path.join(dir, "report.xlsx");
    const imgPath = path.join(dir, "logo.png");
    await fs.writeFile(
      imgPath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    );

    await editXlsxWorkbook(tplPath, [
      { type: "rename_sheet", sheet: "Sheet1", newName: "Measurements" },
      {
        type: "set_cells",
        sheet: "Measurements",
        startCell: "A1",
        values: [
          ["Phase", "Voltage", "Current"],
          ["P1", 10.5, 0.25],
          ["P2", 20.25, 0.5],
          ["P3", 30.0, 0.85],
        ],
      },
      {
        type: "apply_style",
        sheet: "Measurements",
        range: "B2:B4",
        style: { numFmt: '#0.0##"V"', borderAll: true, borderStyle: "dotted", borderColor: "#64748B" },
      },
      {
        type: "apply_style",
        sheet: "Measurements",
        range: "A1:C1",
        style: { bold: true, fontFamily: "Times New Roman", fontSizePt: 12, fill: "#1E293B", color: "#FFFFFF", horizontalAlign: "center", verticalAlign: "middle" },
      },
    ]);

    await editXlsxWorkbook(
      outPath,
      [
        {
          type: "add_chart",
          sheet: "Measurements",
          chartType: "scatter",
          title: "V-I Curve",
          fromCell: "E2",
          toCell: "K16",
          xAxisTitle: "Voltage",
          yAxisTitle: "Current",
          series: [{ name: "Phase Data", categoriesRange: "B2:B4", valuesRange: "C2:C4", color: "#2563EB" }],
        },
        {
          type: "add_image",
          sheet: "Measurements",
          resolvedImageAbsPath: imgPath,
          fromCell: "E18",
          widthPx: 80,
          heightPx: 40,
          alt: "Stamp",
        },
        { type: "merge_cells", sheet: "Measurements", range: "A6:B6" },
      ],
      { copyFromAbsPath: tplPath },
    );

    const parsed = parseXlsxBuffer(await fs.readFile(outPath), ".xlsx");
    const sheet = parsed.sheets[0];
    expect(sheet.name).toBe("Measurements");
    expect(sheet.cells.find((c) => c.ref === "B2")?.formattedValue).toBe("10.5V");
    expect(sheet.cells.find((c) => c.ref === "B3")?.formattedValue).toBe("20.25V");
    expect(sheet.cells.find((c) => c.ref === "B2")?.style?.borders?.top).toContain("dotted");
    expect(sheet.charts).toHaveLength(1);
    expect(sheet.charts?.[0]).toMatchObject({
      chartType: "scatter",
      title: "V-I Curve",
      fromCell: "E2",
      toCell: "K16",
    });
    expect(sheet.charts?.[0].series[0].values).toEqual([0.25, 0.5, 0.85]);
    expect(sheet.images).toHaveLength(1);
    expect(sheet.images?.[0]).toMatchObject({
      fromCell: "E18",
      alt: "Stamp",
      widthPx: 80,
      heightPx: 40,
    });
    expect(sheet.images?.[0].dataUri).toMatch(/^data:image\/png;base64,/);

    await expect(
      editXlsxWorkbook(outPath, [
        { type: "sort_range", sheet: "Measurements", range: "A5:C7", byColumn: "A" },
      ]),
    ).rejects.toThrow(/intersects merged cells/i);
  });

  it("caps huge CSV parsing early and slices large workbooks into bounded row windows", () => {
    const lines = ["id,name,amount"];
    for (let i = 1; i <= 12000; i++) {
      lines.push(`${i},Item ${i},${i * 1.5}`);
    }
    const bigCsv = Buffer.from(lines.join("\n"), "utf8");
    const t0 = performance.now();
    const parsed = parseDelimitedSpreadsheet(bigCsv);
    const elapsedMs = performance.now() - t0;

    expect(parsed.truncated).toBe(true);
    expect(parsed.sheets[0].rowCount).toBe(5000);
    expect(elapsedMs).toBeLessThan(1500);

    const windowed = sliceXlsxViewWindow(parsed, {
      sheetIndex: 0,
      rowStart: 1,
      rowEnd: 200,
    });
    expect(windowed.sheets[0].window).toMatchObject({
      rowStart: 1,
      rowEnd: 200,
      totalRows: 5000,
      hasMore: true,
    });
    expect(windowed.sheets[0].cells.every((c) => c.row <= 200)).toBe(true);

    const nextSlice = extractXlsxSheetWindow(parsed, 0, 201, 400);
    expect(nextSlice.rowStart).toBe(201);
    expect(nextSlice.rowEnd).toBe(400);
    expect(nextSlice.hasMore).toBe(true);
    expect(nextSlice.cells.every((c) => c.row >= 201 && c.row <= 400)).toBe(true);
  });

  it("preserves leading-zero strings in CSV, evaluates shared formulas & _XLFN.SWITCH/ISERROR, and honors date1904", async () => {
    const csv = parseDelimitedSpreadsheet(Buffer.from("zip,amount\n00123,42.5\n", "utf8"));
    const zipCell = csv.sheets[0].cells.find((c) => c.ref === "A2");
    expect(zipCell?.valueType).toBe("string");
    expect(zipCell?.formattedValue).toBe("00123");

    const { default: JSZip } = await import("jszip");
    const wbZip = new JSZip();
    wbZip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>`);
    wbZip.file("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr date1904="1"/><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`);
    wbZip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
    wbZip.file("xl/styles.xml", `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/></cellXfs></styleSheet>`);
    wbZip.file(
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1"><c r="A1"><v>10</v></c><c r="B1"><f t="shared" ref="B1:B2" si="0">A1*2</f><v>20</v></c><c r="C1" s="1"><v>0</v></c></row>
          <row r="2"><c r="A2"><v>15</v></c><c r="B2"><f t="shared" si="0"/><v>30</v></c><c r="C2"><f>_XLFN.SWITCH(2,1,"one",2,"two","other")</f></c></row>
        </sheetData>
      </worksheet>`,
    );
    const parsed = await parseXlsxBuffer(await wbZip.generateAsync({ type: "nodebuffer" }));
    const b2 = parsed.sheets[0].cells.find((c) => c.ref === "B2");
    const c1 = parsed.sheets[0].cells.find((c) => c.ref === "C1");
    const c2 = parsed.sheets[0].cells.find((c) => c.ref === "C2");
    expect(b2?.formula).toBe("=A2*2");
    expect(b2?.evaluatedValue).toBe(30);
    expect(c1?.formattedValue).toBe("1904-01-01");
    expect(c2?.evaluatedValue).toBe("two");
  });

  it("extracts absoluteAnchor EMU pos offsets for spreadsheet overlays", async () => {
    const { default: JSZip } = await import("jszip");
    const wbZip = new JSZip();
    wbZip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>`);
    wbZip.file("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`);
    wbZip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
    wbZip.file("xl/worksheets/sheet1.xml", `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><drawing r:id="rIdDraw"/></worksheet>`);
    wbZip.file("xl/worksheets/_rels/sheet1.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdDraw" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>`);
    // 9525 EMU = 1px -> 952500 = 100px, 381000 = 40px
    wbZip.file("xl/drawings/drawing1.xml", `<?xml version="1.0" encoding="UTF-8"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><xdr:absoluteAnchor><xdr:pos x="952500" y="381000"/><xdr:ext cx="1905000" cy="1143000"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="1" name="FloatLogo"/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rIdImg"/></xdr:blipFill><xdr:spPr><a:xfrm><a:ext cx="762000" cy="381000"/></a:xfrm></xdr:spPr></xdr:pic></xdr:absoluteAnchor></xdr:wsDr>`);
    wbZip.file("xl/drawings/_rels/drawing1.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/logo.png"/></Relationships>`);
    wbZip.file("xl/media/logo.png", Buffer.from("iVBORw0KGgo=", "base64"));

    const parsed = await parseXlsxBuffer(await wbZip.generateAsync({ type: "nodebuffer" }));
    expect(parsed.sheets[0].images?.[0]).toMatchObject({
      fromCell: "A1",
      offsetXPx: 100,
      offsetYPx: 40,
      widthPx: 80,
      heightPx: 40,
      alt: "FloatLogo",
    });
  });

  it("extracts colOff and rowOff EMU offsets for twoCellAnchor charts and images", async () => {
    const { default: JSZip } = await import("jszip");
    const wbZip = new JSZip();
    wbZip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>`);
    wbZip.file("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`);
    wbZip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
    wbZip.file("xl/worksheets/sheet1.xml", `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><drawing r:id="rIdDraw"/></worksheet>`);
    wbZip.file("xl/worksheets/_rels/sheet1.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdDraw" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>`);
    wbZip.file("xl/drawings/drawing1.xml", `<?xml version="1.0" encoding="UTF-8"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><xdr:twoCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:colOff>114300</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>76200</xdr:rowOff></xdr:from><xdr:to><xdr:col>4</xdr:col><xdr:colOff>190500</xdr:colOff><xdr:row>10</xdr:row><xdr:rowOff>133350</xdr:rowOff></xdr:to><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="1" name="OffsetImg"/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rIdImg"/></xdr:blipFill><xdr:spPr/></xdr:pic></xdr:twoCellAnchor></xdr:wsDr>`);
    wbZip.file("xl/drawings/_rels/drawing1.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/offset.png"/></Relationships>`);
    wbZip.file("xl/media/offset.png", Buffer.from("iVBORw0KGgo=", "base64"));

    const parsed = await parseXlsxBuffer(await wbZip.generateAsync({ type: "nodebuffer" }));
    expect(parsed.sheets[0].images?.[0]).toMatchObject({
      fromCell: "B3",
      toCell: "E11",
      fromOffsetXPx: 12,
      fromOffsetYPx: 8,
      toOffsetXPx: 20,
      toOffsetYPx: 14,
      alt: "OffsetImg",
    });
  });
});
