// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { findResizableImageAtPoint, hasNativeResizableElement } from "./docx-chart-hit";

function mockRect(el: Element, left: number, top: number, width: number, height: number): void {
  const rect = {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rect);
}

describe("docx-chart-hit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("senses a cell floating chart when an empty paragraph layer sits above it", () => {
    const shell = document.createElement("div");
    const page = document.createElement("div");
    page.className = "layout-page";
    const cell = document.createElement("div");
    cell.className = "layout-table-cell";
    cell.style.overflow = "hidden";
    mockRect(cell, 0, 0, 400, 300);

    const layer = document.createElement("div");
    layer.className = "layout-cell-floating-images-layer";
    layer.style.overflow = "hidden";
    mockRect(layer, 0, 0, 400, 300);

    const wrapper = document.createElement("div");
    wrapper.className = "layout-cell-floating-image";
    wrapper.dataset.pmStart = "42";
    const img = document.createElement("img");
    img.dataset.hermosChart = "true";
    mockRect(img, 20, 20, 300, 200);
    wrapper.appendChild(img);
    layer.appendChild(wrapper);

    const emptyParagraph = document.createElement("div");
    emptyParagraph.className = "layout-paragraph";
    mockRect(emptyParagraph, 0, 0, 400, 300);

    cell.appendChild(layer);
    cell.appendChild(emptyParagraph);
    page.appendChild(cell);
    shell.appendChild(page);
    document.body.appendChild(shell);

    const hit = findResizableImageAtPoint(shell, 170, 120, emptyParagraph);
    expect(hit).toBe(wrapper);
    expect(hasNativeResizableElement(wrapper)).toBe(true);

    // Outside the chart bounds inside the cell should return null.
    expect(findResizableImageAtPoint(shell, 360, 260, emptyParagraph)).toBeNull();
  });

  it("ignores interactive controls, resize handles, and actual text glyphs", () => {
    const shell = document.createElement("div");
    const page = document.createElement("div");
    page.className = "layout-page";

    const img = document.createElement("img");
    img.className = "layout-run-image";
    img.dataset.pmStart = "5";
    img.dataset.hermosChart = "true";
    mockRect(img, 0, 0, 400, 300);
    page.appendChild(img);

    const textRun = document.createElement("span");
    textRun.className = "layout-run-text";
    textRun.textContent = "Label text";
    mockRect(textRun, 50, 50, 80, 18);
    page.appendChild(textRun);

    const emptyRun = document.createElement("span");
    emptyRun.className = "layout-run-text";
    emptyRun.textContent = "   ";
    mockRect(emptyRun, 150, 50, 80, 18);
    page.appendChild(emptyRun);

    const handle = document.createElement("div");
    handle.dataset.handle = "se";
    page.appendChild(handle);

    const tableHandle = document.createElement("div");
    tableHandle.className = "layout-table-resize-handle";
    page.appendChild(tableHandle);

    shell.appendChild(page);
    document.body.appendChild(shell);

    // Real text glyph wins over behind-text chart.
    expect(findResizableImageAtPoint(shell, 80, 60, textRun)).toBeNull();
    // Whitespace-only run does NOT block sensing the chart underneath.
    expect(findResizableImageAtPoint(shell, 180, 60, emptyRun)).toBe(img);
    // Active resize handles are ignored.
    expect(findResizableImageAtPoint(shell, 100, 100, handle)).toBeNull();
    expect(findResizableImageAtPoint(shell, 100, 100, tableHandle)).toBeNull();
  });

  it("respects overflow clipping on ancestor table cells", () => {
    const shell = document.createElement("div");
    const page = document.createElement("div");
    page.className = "layout-page";

    const cell = document.createElement("div");
    cell.className = "layout-table-cell";
    cell.style.overflow = "hidden";
    mockRect(cell, 0, 0, 200, 200);

    const wrapper = document.createElement("div");
    wrapper.className = "layout-cell-floating-image";
    wrapper.dataset.pmStart = "10";
    const img = document.createElement("img");
    img.dataset.hermosChart = "true";
    mockRect(img, 0, 0, 350, 200);
    wrapper.appendChild(img);
    cell.appendChild(wrapper);
    page.appendChild(cell);

    const sibling = document.createElement("div");
    sibling.className = "layout-paragraph";
    page.appendChild(sibling);
    shell.appendChild(page);
    document.body.appendChild(shell);

    // Inside cell & image
    expect(findResizableImageAtPoint(shell, 100, 100, sibling)).toBe(wrapper);
    // Inside image rect, but clipped outside cell boundary
    expect(findResizableImageAtPoint(shell, 280, 100, sibling)).toBeNull();
  });

  it("prefers chart candidates over plain decorative images when overlapping", () => {
    const shell = document.createElement("div");
    const page = document.createElement("div");
    page.className = "layout-page";

    const bgImg = document.createElement("div");
    bgImg.className = "layout-page-floating-image";
    bgImg.dataset.pmStart = "1";
    const bgInner = document.createElement("img");
    mockRect(bgInner, 0, 0, 400, 300);
    bgImg.appendChild(bgInner);
    page.appendChild(bgImg);

    const chart = document.createElement("div");
    chart.className = "layout-page-floating-image";
    chart.dataset.pmStart = "2";
    const chartInner = document.createElement("img");
    chartInner.dataset.hermosChart = "true";
    mockRect(chartInner, 0, 0, 400, 300);
    chart.appendChild(chartInner);
    page.appendChild(chart);

    const overlay = document.createElement("div");
    overlay.className = "layout-paragraph";
    page.appendChild(overlay);
    shell.appendChild(page);
    document.body.appendChild(shell);

    expect(findResizableImageAtPoint(shell, 150, 150, overlay)).toBe(chart);
  });
});
