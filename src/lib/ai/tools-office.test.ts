import { describe, it, expect, beforeEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { ChatStreamEvent } from "@/lib/types";

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hermos-tools-office-"));
process.env.HERMOS_APP_DATA_DIR = testRoot;

const mockWsDir = path.join(testRoot, "ws");
fs.mkdirSync(mockWsDir, { recursive: true });

const { runTool, toolLockKey } = await import("./tools");

describe("Live Office tools (office_inspect, office_edit_docx, office_edit_pptx, read_doc)", () => {
  let emitted: ChatStreamEvent[];
  let ctx: {
    userId: string;
    conversationId: string;
    workspace: { id: string; name: string; rootDir: string; isActive: boolean };
    rootDir: string;
    emit: (e: ChatStreamEvent) => void;
  };

  beforeEach(() => {
    emitted = [];
    ctx = {
      userId: "u-office",
      conversationId: "conv-office",
      workspace: { id: "ws-office", name: "proj", rootDir: mockWsDir, isActive: true },
      rootDir: mockWsDir,
      emit: (e) => emitted.push(e),
    };
  });

  it("creates, edits, inspects, and reads a real .docx file while emitting live ui_action", async () => {
    const createRes = await runTool(
      "office_edit_docx",
      {
        path: "docs/spec.docx",
        operations: [
          { type: "append_paragraph", text: "Architecture Spec", headingLevel: 1 },
          { type: "append_paragraph", text: "Initial draft body." },
          { type: "append_table", headers: ["Component", "Owner"], rows: [["OOXML", "IDE"]] },
        ],
      },
      ctx,
    );
    expect(createRes.ok).toBe(true);
    expect(createRes.result).toMatchObject({
      ok: true,
      path: "docs/spec.docx",
      paragraphCount: 2,
      tableCount: 1,
    });
    expect(emitted).toContainEqual({
      type: "ui_action",
      action: "switch_panel",
      panel: "office",
      officePath: "docs/spec.docx",
    });

    emitted.length = 0;
    const editRes = await runTool(
      "office_edit_docx",
      {
        path: "docs/spec.docx",
        operations: [
          { type: "replace_paragraph", index: 1, text: "Verified live OOXML body." },
        ],
      },
      ctx,
    );
    expect(editRes.ok).toBe(true);
    expect(emitted).toContainEqual({
      type: "ui_action",
      action: "switch_panel",
      panel: "office",
      officePath: "docs/spec.docx",
    });

    emitted.length = 0;
    const inspectRes = await runTool("office_inspect", { path: "docs/spec.docx" }, ctx);
    expect(inspectRes.ok).toBe(true);
    expect(inspectRes.result).toMatchObject({
      kind: "docx",
      path: "docs/spec.docx",
      paragraphCount: 2,
    });
    const inspectJson = JSON.stringify(inspectRes.result);
    expect(inspectJson).toContain("Architecture Spec");
    expect(inspectJson).toContain("Verified live OOXML body.");
    expect(inspectJson).not.toContain("data:image");
    expect(emitted).toContainEqual({
      type: "ui_action",
      action: "switch_panel",
      panel: "office",
      officePath: "docs/spec.docx",
    });

    const readRes = await runTool("read_doc", { path: "docs/spec.docx" }, ctx);
    expect(readRes.ok).toBe(true);
    expect(readRes.result).toMatchObject({ path: "docs/spec.docx", type: "docx" });
    expect((readRes.result as { text: string }).text).toContain("Verified live OOXML body.");
    expect((readRes.result as Record<string, unknown>).manifest).toBeUndefined();
  });

  it("creates, edits, inspects, and lists a real .pptx deck with 1-based slideIndex", async () => {
    const editRes = await runTool(
      "office_edit_pptx",
      {
        path: "decks/roadmap.pptx",
        operations: [
          { type: "append_slide", title: "Q4 Goals", bullets: ["Ship Real View", "Live OOXML edits"], notes: "Keep concise" },
          { type: "append_slide", title: "Milestones", bullets: ["Phase 1"] },
          { type: "set_notes", slideIndex: 2, notes: "Updated speaker note" },
        ],
      },
      ctx,
    );
    expect(editRes.ok).toBe(true);
    expect(editRes.result).toMatchObject({
      ok: true,
      path: "decks/roadmap.pptx",
      slideCount: 2,
    });
    expect(emitted).toContainEqual({
      type: "ui_action",
      action: "switch_panel",
      panel: "office",
      officePath: "decks/roadmap.pptx",
    });

    emitted.length = 0;
    const inspectRes = await runTool("office_inspect", { path: "decks/roadmap.pptx" }, ctx);
    expect(inspectRes.ok).toBe(true);
    expect(inspectRes.result).toMatchObject({
      kind: "pptx",
      path: "decks/roadmap.pptx",
      slideCount: 2,
    });
    const slides = (inspectRes.result as { slides: Array<{ slideIndex: number; notes?: string; texts: string[] }> }).slides;
    expect(slides[0]?.slideIndex).toBe(1);
    expect(slides[1]?.notes).toBe("Updated speaker note");

    const globRes = await runTool("glob", { pattern: "**/*.{docx,pptx}" }, ctx);
    expect(globRes.ok).toBe(true);
    expect((globRes.result as { matches: string[] }).matches).toEqual(
      expect.arrayContaining(["decks/roadmap.pptx", "docs/spec.docx"]),
    );
  });

  it("enforces path confinement, extension checks, Zod validation, and lock keys", async () => {
    expect(toolLockKey("office_inspect", { path: "docs/spec.docx" }, ctx)).toContain("fs:u-office:");

    const emitSpy = vi.spyOn(ctx, "emit");
    const badExt = await runTool(
      "office_edit_docx",
      { path: "bad.pptx", operations: [{ type: "append_paragraph", text: "x" }] },
      ctx,
    );
    expect(badExt.ok).toBe(false);
    expect(emitSpy).not.toHaveBeenCalled();

    const traversal = await runTool(
      "office_edit_pptx",
      { path: "../escape.pptx", operations: [{ type: "append_slide", title: "x" }] },
      ctx,
    );
    expect(traversal.ok).toBe(false);
    expect((traversal.result as { error: string }).error).toMatch(/Invalid path/i);

    const badOp = await runTool("office_edit_docx", { path: "x.docx", operations: [] }, ctx);
    expect(badOp.ok).toBe(false);
    expect((badOp.result as { error: string }).error).toContain("Invalid arguments");
  });

  it("creates, formulas, styles, shifts rows, inspects diagnostics, and lists a real .xlsx workbook", async () => {
    emitted.length = 0;
    const createRes = await runTool(
      "office_edit_xlsx",
      {
        path: "sheets/budget.xlsx",
        operations: [
          {
            type: "set_cells",
            cells: {
              A1: "Item",
              B1: "Cost",
              A2: "Compute",
              B2: 120,
              A3: "Storage",
              B3: 80,
              A4: "Total",
              B4: "=SUM(B2:B3)",
              C2: "=10/0",
            },
          },
          { type: "apply_style", range: "A1:C1", style: { bold: true, fillColor: "1E293B", color: "FFFFFF" } },
          { type: "auto_fit_columns" },
          { type: "insert_rows", rowIndex: 2, count: 1 },
        ],
      },
      ctx,
    );
    expect(createRes.ok).toBe(true);
    expect(createRes.result).toMatchObject({
      ok: true,
      path: "sheets/budget.xlsx",
      sheetCount: 1,
    });
    expect(emitted).toContainEqual({
      type: "ui_action",
      action: "switch_panel",
      panel: "office",
      officePath: "sheets/budget.xlsx",
    });

    const inspectAll = await runTool("office_inspect", { path: "sheets/budget.xlsx" }, ctx);
    expect(inspectAll.ok).toBe(true);
    expect(inspectAll.result).toMatchObject({
      kind: "xlsx",
      path: "sheets/budget.xlsx",
      sheetCount: 1,
      diagnostics: {
        formulaErrors: [{ ref: "C3", error: "#DIV/0!" }],
      },
    });
    const activeCells = (
      inspectAll.result as {
        activeSheet: { cells: Array<{ ref: string; formula?: string; evaluatedValue?: unknown }> };
      }
    ).activeSheet.cells;
    expect(activeCells.find((c) => c.ref === "B5")?.evaluatedValue).toBe(200);

    const inspectRange = await runTool(
      "office_inspect",
      { path: "sheets/budget.xlsx", range: "A5:B5" },
      ctx,
    );
    expect(inspectRange.ok).toBe(true);
    const sliced = (inspectRange.result as { activeSheet: { cells: Array<{ ref: string }> } }).activeSheet.cells;
    expect(sliced.map((c) => c.ref)).toEqual(["A5", "B5"]);
    expect(toolLockKey("office_edit_xlsx", { path: "sheets/budget.xlsx" }, ctx)).toContain("fs:u-office:");
  });

  it("supports expanded docx/pptx operations, slide diagnostics, and enforces safePath on imagePath", async () => {
    const imgRel = "assets/logo.png";
    const imgAbs = path.join(mockWsDir, imgRel);
    fs.mkdirSync(path.dirname(imgAbs), { recursive: true });
    // Minimal valid 1x1 transparent PNG
    fs.writeFileSync(
      imgAbs,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        "base64",
      ),
    );

    const badImg = await runTool(
      "office_edit_docx",
      {
        path: "docs/rich.docx",
        operations: [{ type: "insert_image", imagePath: "../outside.png" }],
      },
      ctx,
    );
    expect(badImg.ok).toBe(false);
    expect((badImg.result as { error: string }).error).toMatch(/Invalid image path/i);

    const docxRes = await runTool(
      "office_edit_docx",
      {
        path: "docs/rich.docx",
        operations: [
          { type: "set_page_setup", orientation: "landscape", preset: "a4" },
          { type: "set_header_footer", headerText: "Confidential", footerText: "Page 1" },
          { type: "append_paragraph", text: "Styled heading", bold: true, fontSizePt: 18, color: "#10B981" },
          { type: "insert_image", imagePath: imgRel, widthPt: 60, heightPt: 60, alt: "Logo" },
        ],
      },
      ctx,
    );
    expect(docxRes.ok).toBe(true);

    const pptxRes = await runTool(
      "office_edit_pptx",
      {
        path: "decks/rich.pptx",
        operations: [
          { type: "append_slide", title: "Cover", backgroundColor: "#0F172A" },
          {
            type: "add_shape",
            slideIndex: 1,
            geometry: "roundRect",
            leftPct: 10,
            topPct: 20,
            widthPct: 95,
            heightPct: 25,
            text: "Tiny overflow",
            fontSizePt: 8,
            fillColor: "#1E293B",
          },
          { type: "add_image", slideIndex: 1, imagePath: imgRel, leftPct: 5, topPct: 5, widthPct: 10, heightPct: 10 },
          { type: "duplicate_slide", slideIndex: 1 },
        ],
      },
      ctx,
    );
    expect(pptxRes.ok).toBe(true);

    const badPptImg = await runTool(
      "office_edit_pptx",
      {
        path: "decks/rich.pptx",
        operations: [{ type: "add_image", slideIndex: 1, imagePath: "../evil.png", leftPct: 1, topPct: 1, widthPct: 10, heightPct: 10 }],
      },
      ctx,
    );
    expect(badPptImg.ok).toBe(false);

    const pptxInspect = await runTool("office_inspect", { path: "decks/rich.pptx", slideIndex: 1 }, ctx);
    expect(pptxInspect.ok).toBe(true);
    const inspected = pptxInspect.result as {
      slides: Array<{
        slideIndex: number;
        elements: Array<{ elementIndex: number; kind: string }>;
        diagnostics?: { outOfBounds: unknown[]; smallText: unknown[] };
      }>;
    };
    expect(inspected.slides).toHaveLength(1);
    expect(inspected.slides[0].elements.length).toBeGreaterThanOrEqual(2);
    expect(inspected.slides[0].diagnostics?.outOfBounds.length).toBeGreaterThan(0);
    expect(inspected.slides[0].diagnostics?.smallText.length).toBeGreaterThan(0);
  });

  it("enforces undo lock, creates pre-edit snapshots/new-file checkpoint entries, and normalizes officePath", async () => {
    const { tryAcquireUndoLock, releaseUndoLock } = await import("@/lib/checkpoints");
    const cpId = `${Date.now()}-offcp1`;
    const cpDir = path.join(testRoot, "checkpoints", ctx.userId, ctx.conversationId, cpId);
    fs.mkdirSync(path.join(cpDir, "files"), { recursive: true });
    fs.writeFileSync(path.join(cpDir, "manifest.json"), JSON.stringify({ files: {} }), "utf-8");

    const cpCtx = { ...ctx, checkpointId: cpId };

    // 1. Undo lock blocks office_edit_docx, office_edit_pptx, office_edit_xlsx
    expect(tryAcquireUndoLock(ctx.conversationId)).toBe(true);
    try {
      const lockedDocx = await runTool(
        "office_edit_docx",
        { path: "docs/locked.docx", operations: [{ type: "append_paragraph", text: "blocked" }] },
        cpCtx,
      );
      expect(lockedDocx.ok).toBe(false);
      expect((lockedDocx.result as { error: string }).error).toMatch(/Undo in progress/i);

      const lockedPptx = await runTool(
        "office_edit_pptx",
        { path: "decks/locked.pptx", operations: [{ type: "append_slide", title: "blocked" }] },
        cpCtx,
      );
      expect(lockedPptx.ok).toBe(false);

      const lockedXlsx = await runTool(
        "office_edit_xlsx",
        { path: "sheets/locked.xlsx", operations: [{ type: "set_cells", cells: { A1: "x" } }] },
        cpCtx,
      );
      expect(lockedXlsx.ok).toBe(false);
    } finally {
      releaseUndoLock(ctx.conversationId);
    }

    // 2. Normalized path and checkpoint tracking for new vs existing files
    const createRes = await runTool(
      "office_edit_docx",
      {
        path: "./docs/cp-test.docx",
        operations: [{ type: "append_paragraph", text: "v1" }],
      },
      cpCtx,
    );
    expect(createRes.ok).toBe(true);
    expect(createRes.result).toMatchObject({ path: "docs/cp-test.docx" });
    expect(emitted).toContainEqual({
      type: "ui_action",
      action: "switch_panel",
      panel: "office",
      officePath: "docs/cp-test.docx",
    });

    const manifestAfterCreate = JSON.parse(
      fs.readFileSync(path.join(cpDir, "manifest.json"), "utf-8"),
    ) as { files: Record<string, number>; newFiles?: string[] };
    const absCreated = path.join(mockWsDir, "docs", "cp-test.docx");
    expect(manifestAfterCreate.newFiles).toContain(absCreated);

    // Existing file snapshot on second checkpoint
    const cpId2 = `${Date.now() + 1}-offcp2`;
    const cpDir2 = path.join(testRoot, "checkpoints", ctx.userId, ctx.conversationId, cpId2);
    fs.mkdirSync(path.join(cpDir2, "files"), { recursive: true });
    fs.writeFileSync(path.join(cpDir2, "manifest.json"), JSON.stringify({ files: {} }), "utf-8");

    const editRes = await runTool(
      "office_edit_docx",
      {
        path: "docs/cp-test.docx",
        operations: [{ type: "append_paragraph", text: "v2" }],
      },
      { ...ctx, checkpointId: cpId2 },
    );
    expect(editRes.ok).toBe(true);
    const manifestAfterEdit = JSON.parse(
      fs.readFileSync(path.join(cpDir2, "manifest.json"), "utf-8"),
    ) as { files: Record<string, number> };
    expect(manifestAfterEdit.files[absCreated]).toBeGreaterThan(0);
  });

  it("supports copy_from template cloning, DOCX row cloning/merges/cell-images, XLSX charts/images, and office-documents skill", async () => {
    const imgRel = "assets/chart-logo.png";
    const imgAbs = path.join(mockWsDir, imgRel);
    fs.mkdirSync(path.dirname(imgAbs), { recursive: true });
    fs.writeFileSync(
      imgAbs,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        "base64",
      ),
    );

    // 1. Create DOCX template with header and styled table row
    const tplDocx = await runTool(
      "office_edit_docx",
      {
        path: "templates/report.docx",
        operations: [
          { type: "set_header_footer", headerText: "TEMPLATE_HEADER", footerText: "Page 1" },
          { type: "append_paragraph", text: "Summary", headingLevel: 1 },
          { type: "append_table", headers: ["Metric", "Value"], rows: [["Revenue", "$0"]] },
        ],
      },
      ctx,
    );
    expect(tplDocx.ok).toBe(true);

    // Clone template + run surgical OOXML upgrades
    const outDocx = await runTool(
      "office_edit_docx",
      {
        path: "out/q1-report.docx",
        copy_from: "templates/report.docx",
        operations: [
          { type: "replace_text", search: "TEMPLATE_HEADER", replace: "Q1 Report", scope: "headers_footers", all: true },
          {
            type: "clone_table_row",
            tableIndex: 0,
            sourceRowIndex: 1,
            rows: [
              [{ text: "Users", bold: true }, { text: "1,250", fill: "DCFCE7", align: "right" }],
            ],
          },
          {
            type: "update_table",
            tableIndex: 0,
            setCells: [{ row: 1, col: 1, text: "$42k", italic: true, vAlign: "middle", borders: { all: true, color: "10B981" } }],
          },
          { type: "merge_table_cells", tableIndex: 0, startRow: 0, startCol: 0, endRow: 0, endCol: 1 },
          { type: "insert_image", imagePath: imgRel, tableIndex: 0, rowIndex: 2, colIndex: 0, widthPt: 20, heightPt: 20 },
          { type: "copy_block", source: { paragraphIndex: 0 }, target: { position: "after", tableIndex: 0 } },
        ],
      },
      ctx,
    );
    expect(outDocx.ok).toBe(true);

    const inspectDocx = await runTool("office_inspect", { path: "out/q1-report.docx" }, ctx);
    expect(inspectDocx.ok).toBe(true);
    const docxResult = inspectDocx.result as {
      headerText?: string;
      blocks: Array<{ type: string; bodyIndex: number; tableIndex?: number; cellDetails?: Array<Array<{ hasImage?: boolean }>> }>;
    };
    expect(docxResult.headerText).toContain("Q1 Report");
    const tableBlock = docxResult.blocks.find((b) => b.type === "table");
    expect(tableBlock?.tableIndex).toBe(0);
    expect(tableBlock?.cellDetails?.[2]?.[0]?.hasImage).toBe(true);

    // Traversal on copy_from must fail
    const badClone = await runTool(
      "office_edit_docx",
      {
        path: "out/bad.docx",
        copy_from: "../outside.docx",
        operations: [{ type: "append_paragraph", text: "x" }],
      },
      ctx,
    );
    expect(badClone.ok).toBe(false);

    // 2. XLSX template clone + native chart + image + borders
    const tplXlsx = await runTool(
      "office_edit_xlsx",
      {
        path: "templates/kpi.xlsx",
        operations: [
          { type: "set_cells", cells: { A1: "Month", B1: "Sales", A2: "Jan", B2: 100, A3: "Feb", B3: 150 } },
        ],
      },
      ctx,
    );
    expect(tplXlsx.ok).toBe(true);

    const outXlsx = await runTool(
      "office_edit_xlsx",
      {
        path: "out/kpi-q1.xlsx",
        copy_from: "templates/kpi.xlsx",
        operations: [
          { type: "apply_style", range: "A1:B3", style: { borders: { all: true, style: "dotted", color: "334155" } } },
          {
            type: "add_chart",
            chartType: "col",
            title: "Sales Trend",
            fromCell: "D1",
            toCell: "J12",
            categoriesRange: "A2:A3",
            series: [{ name: "Sales", valuesRange: "B2:B3" }],
          },
          { type: "add_image", imagePath: imgRel, fromCell: "D14", widthPx: 40, heightPx: 40, alt: "Logo" },
        ],
      },
      ctx,
    );
    expect(outXlsx.ok).toBe(true);

    const inspectXlsx = await runTool("office_inspect", { path: "out/kpi-q1.xlsx" }, ctx);
    expect(inspectXlsx.ok).toBe(true);
    const xlsxRes = inspectXlsx.result as { activeSheet: { charts: unknown[]; images: unknown[] } };
    expect(xlsxRes.activeSheet.charts).toHaveLength(1);
    expect(xlsxRes.activeSheet.images).toHaveLength(1);

    // 3. Built-in office-documents skill loads via load_skill
    const skillRes = await runTool("load_skill", { name: "office-documents" }, ctx);
    expect(skillRes.ok).toBe(true);
    expect((skillRes.result as { name: string }).name).toBe("office-documents");
    expect((skillRes.result as { instructions: string }).instructions).toContain("visual: true");

    // 4. office_inspect with visual=true returns visualRender + toolchain + renderedPages without breaking default inspect
    const visualInspect = await runTool("office_inspect", { path: "out/kpi-q1.xlsx", visual: true, maxPages: 2 }, ctx);
    expect(visualInspect.ok).toBe(true);
    const visObj = visualInspect.result as {
      renderedPages: Array<{ pageNumber: number; dataUrl: string }>;
      visualRender: { ok: boolean; method: string };
      toolchain: { libreOfficeAvailable: boolean; pythonAvailable: boolean; pythonPackages: Record<string, boolean> };
    };
    expect(Array.isArray(visObj.renderedPages)).toBe(true);
    expect(visObj.visualRender).toHaveProperty("method");
    expect(visObj.toolchain).toHaveProperty("pythonPackages");
  });
});
