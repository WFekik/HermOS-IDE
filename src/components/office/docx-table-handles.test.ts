// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { maskMergedCellResizeHandles } from "./docx-table-handles";

function el(tag: string, className: string, style: Partial<CSSStyleDeclaration>): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  Object.assign(node.style, style);
  return node;
}

describe("maskMergedCellResizeHandles", () => {
  it("trims row resize handles so they stop before a vertically merged right cell", () => {
    const root = document.createElement("div");
    const table = el("div", "layout-table", { width: "600px", height: "120px" });

    // Row 0: two left cells + right cell spanning all 3 rows (height 120px)
    const row0 = el("div", "layout-table-row", { left: "0px", top: "0px", width: "600px", height: "40px" });
    row0.append(
      el("div", "layout-table-cell", { left: "0px", top: "0px", width: "120px", height: "40px" }),
      el("div", "layout-table-cell", { left: "120px", top: "0px", width: "160px", height: "40px" }),
      el("div", "layout-table-cell", { left: "280px", top: "0px", width: "320px", height: "120px" }),
    );
    const row1 = el("div", "layout-table-row", { left: "0px", top: "40px", width: "600px", height: "40px" });
    row1.append(
      el("div", "layout-table-cell", { left: "0px", top: "0px", width: "120px", height: "40px" }),
      el("div", "layout-table-cell", { left: "120px", top: "0px", width: "160px", height: "40px" }),
    );
    const row2 = el("div", "layout-table-row", { left: "0px", top: "80px", width: "600px", height: "40px" });
    row2.append(
      el("div", "layout-table-cell", { left: "0px", top: "0px", width: "120px", height: "40px" }),
      el("div", "layout-table-cell", { left: "120px", top: "0px", width: "160px", height: "40px" }),
    );

    const h0 = el("div", "layout-table-row-resize-handle", { left: "0px", top: "37px", width: "600px", height: "6px" });
    const h1 = el("div", "layout-table-row-resize-handle", { left: "0px", top: "77px", width: "600px", height: "6px" });
    table.append(row0, row1, row2, h0, h1);
    root.append(table);

    const count = maskMergedCellResizeHandles(root);
    expect(count).toBe(2);
    expect(h0.style.left).toBe("0px");
    expect(h0.style.width).toBe("280px");
    expect(h0.style.clipPath).toBe("");
    expect(h1.style.left).toBe("0px");
    expect(h1.style.width).toBe("280px");

    // Idempotent on repeat passes.
    maskMergedCellResizeHandles(root);
    expect(h0.style.width).toBe("280px");
  });

  it("clips row resize handles into disjoint segments around a merged middle cell", () => {
    const root = document.createElement("div");
    const table = el("div", "layout-table", { width: "600px", height: "80px" });
    const row0 = el("div", "layout-table-row", { left: "0px", top: "0px", width: "600px", height: "40px" });
    row0.append(
      el("div", "layout-table-cell", { left: "0px", top: "0px", width: "150px", height: "40px" }),
      el("div", "layout-table-cell", { left: "150px", top: "0px", width: "300px", height: "80px" }),
      el("div", "layout-table-cell", { left: "450px", top: "0px", width: "150px", height: "40px" }),
    );
    const h0 = el("div", "layout-table-row-resize-handle", { left: "0px", top: "37px", width: "600px", height: "6px" });
    table.append(row0, h0);
    root.append(table);

    maskMergedCellResizeHandles(root);
    expect(h0.style.clipPath).toContain("M 0 0 H 150");
    expect(h0.style.clipPath).toContain("M 450 0 H 600");
  });

  it("masks vertical column resize handles across horizontally merged header and footer rows", () => {
    const root = document.createElement("div");
    const table = el("div", "layout-table", { width: "400px", height: "120px" });
    const headerRow = el("div", "layout-table-row", { left: "0px", top: "0px", width: "400px", height: "30px" });
    headerRow.append(el("div", "layout-table-cell", { left: "0px", top: "0px", width: "400px", height: "30px" }));
    const bodyRow = el("div", "layout-table-row", { left: "0px", top: "30px", width: "400px", height: "60px" });
    bodyRow.append(
      el("div", "layout-table-cell", { left: "0px", top: "0px", width: "200px", height: "60px" }),
      el("div", "layout-table-cell", { left: "200px", top: "0px", width: "200px", height: "60px" }),
    );
    const footerRow = el("div", "layout-table-row", { left: "0px", top: "90px", width: "400px", height: "30px" });
    footerRow.append(el("div", "layout-table-cell", { left: "0px", top: "0px", width: "400px", height: "30px" }));

    const colHandle = el("div", "layout-table-resize-handle", { left: "197px", top: "0px", width: "6px", height: "120px" });
    table.append(headerRow, bodyRow, footerRow, colHandle);
    root.append(table);

    maskMergedCellResizeHandles(root);
    expect(colHandle.style.top).toBe("30px");
    expect(colHandle.style.height).toBe("60px");
  });

  it("masks row handles crossed by vmergeContinuation cells across page breaks", () => {
    const root = document.createElement("div");
    const table = el("div", "layout-table", { width: "500px", height: "80px" });
    const bodyWrap = el("div", "", { left: "0px", top: "0px", width: "500px", height: "80px" });
    const contCell = el("div", "layout-table-cell", { left: "250px", top: "-40px", width: "250px", height: "120px" });
    contCell.dataset.vmergeContinuation = "true";
    const row = el("div", "layout-table-row", { left: "0px", top: "0px", width: "500px", height: "40px" });
    row.append(el("div", "layout-table-cell", { left: "0px", top: "0px", width: "250px", height: "40px" }));
    bodyWrap.append(contCell, row);

    const h0 = el("div", "layout-table-row-resize-handle", { left: "0px", top: "37px", width: "500px", height: "6px" });
    table.append(bodyWrap, h0);
    root.append(table);

    maskMergedCellResizeHandles(root);
    expect(h0.style.left).toBe("0px");
    expect(h0.style.width).toBe("250px");
  });
});
