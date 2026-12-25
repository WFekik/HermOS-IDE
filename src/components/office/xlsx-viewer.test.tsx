// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { RealXlsxViewer } from "./xlsx-viewer";
import type { RealXlsxView } from "@/lib/office/ooxml-viewer";

afterEach(cleanup);

function makeView(): RealXlsxView {
  return {
    kind: "xlsx",
    format: "xlsx",
    activeSheetIndex: 0,
    sheets: [
      {
        name: "Dashboard",
        index: 0,
        state: "visible",
        rowCount: 10,
        colCount: 8,
        formulaCount: 0,
        showGridLines: true,
        frozenRows: 0,
        frozenCols: 0,
        colWidthsPx: {},
        rowHeightsPx: {},
        hiddenRows: [],
        merges: [],
        cells: [],
        charts: [
          {
            chartType: "col",
            title: "Weekly Throughput",
            fromCell: "B2",
            toCell: "D6",
            categories: ["W1", "W2"],
            series: [{ name: "Jobs", values: [12, 18], color: "#2563EB" }],
          },
        ],
        images: [
          {
            fromCell: "E2",
            alt: "Company logo",
            widthPx: 80,
            heightPx: 40,
            dataUri: "data:image/png;base64,iVBORw0KGgo=",
          },
          {
            fromCell: "E8",
            alt: "Unsafe image",
            widthPx: 40,
            heightPx: 40,
            dataUri: "javascript:alert(1)",
          },
        ],
      },
    ],
  };
}

describe("RealXlsxViewer drawing overlays", () => {
  it("renders parsed XLSX charts and safe images at cell-anchored coordinates", () => {
    render(<RealXlsxViewer view={makeView()} />);

    const chart = screen.getByTestId("xlsx-chart-overlay");
    expect(chart).toBeTruthy();
    expect(chart.textContent).toContain("Weekly Throughput");
    expect(chart.style.left).toBe("150px");
    expect(chart.style.top).toBe("50px");
    expect(chart.style.width).toBe("208px");
    expect(chart.style.height).toBe("96px");

    const images = screen.getAllByTestId("xlsx-image-overlay");
    expect(images).toHaveLength(1);
    const imgEl = images[0].querySelector("img");
    expect(imgEl?.getAttribute("alt")).toBe("Company logo");
    expect(imgEl?.getAttribute("src")).toContain("data:image/png;base64,");
    expect(images[0].style.left).toBe("462px");
    expect(images[0].style.top).toBe("50px");
    expect(images[0].style.width).toBe("80px");
    expect(images[0].style.height).toBe("40px");
    expect(images[0].style.cursor).toBe("grab");
  });

  it("supports selecting, moving, and resizing charts with grab cursor and 8 handles", () => {
    render(<RealXlsxViewer view={makeView()} />);

    const chart = screen.getByTestId("xlsx-chart-overlay");
    expect(chart.style.cursor).toBe("grab");
    expect(chart.querySelectorAll("[data-resize-handle]")).toHaveLength(0);

    fireEvent.pointerDown(chart, { button: 0, clientX: 200, clientY: 80 });
    expect(chart.getAttribute("data-selected")).toBe("true");
    expect(chart.querySelectorAll("[data-resize-handle]")).toHaveLength(8);

    fireEvent.pointerMove(window, { clientX: 240, clientY: 110 });
    fireEvent.pointerUp(window);
    expect(chart.style.left).toBe("190px");
    expect(chart.style.top).toBe("80px");

    const seHandle = chart.querySelector('[data-resize-handle="se"]') as HTMLElement;
    fireEvent.pointerDown(seHandle, { button: 0, clientX: 398, clientY: 176 });
    fireEvent.pointerMove(window, { clientX: 450, clientY: 200 });
    fireEvent.pointerUp(window);
    expect(Number.parseInt(chart.style.width, 10)).toBeGreaterThan(208);

    fireEvent.keyDown(screen.getByRole("grid"), { key: "Escape" });
    expect(chart.getAttribute("data-selected")).toBeNull();
  });

  it("rescales overlays with zoom while keeping cell alignment", () => {
    render(<RealXlsxViewer view={makeView()} />);
    fireEvent.change(screen.getByLabelText("Zoom"), { target: { value: "1.5" } });

    const chart = screen.getByTestId("xlsx-chart-overlay");
    expect(chart.style.left).toBe("202px");
    expect(chart.style.top).toBe("62px");
    expect(chart.style.width).toBe("312px");
    expect(chart.style.height).toBe("144px");
  });

  it("uses default row height instead of row 1 height for unspecified overlay rows", () => {
    const view = makeView();
    view.sheets[0].rowHeightsPx = { 1: 60 };
    view.sheets[0].charts = [
      {
        chartType: "bar",
        title: "Horizontal",
        fromCell: "B3",
        categories: ["Alpha", "Beta"],
        series: [{ name: "Score", values: [0.25, 0.75], color: "#2563EB" }],
      },
    ];
    render(<RealXlsxViewer view={view} />);

    const chart = screen.getByTestId("xlsx-chart-overlay");
    // HEADER (26) + row 1 (60) + row 2 default (24) = 110px (not 26 + 60 + 60 = 146px)
    expect(chart.style.top).toBe("110px");
    // Horizontal bar chart renders category labels along the Y-axis with text-anchor="end".
    const yLabel = chart.querySelector('text[text-anchor="end"]');
    expect(yLabel?.textContent).toBe("Alpha");
  });

  it("positions absoluteAnchor overlays using explicit pixel offsets scaled by zoom", () => {
    const view = makeView();
    view.sheets[0].charts = [
      {
        chartType: "col",
        title: "Floating",
        fromCell: "A1",
        offsetXPx: 100,
        offsetYPx: 40,
        widthPx: 200,
        heightPx: 120,
        categories: ["Q1"],
        series: [{ name: "Rev", values: [10] }],
      },
    ];
    render(<RealXlsxViewer view={view} />);
    const chart = screen.getByTestId("xlsx-chart-overlay");
    // ROW_NUM_COL_WIDTH_PX (46) + 100 = 146px, HEADER_HEIGHT_PX (26) + 40 = 66px
    expect(chart.style.left).toBe("146px");
    expect(chart.style.top).toBe("66px");
    fireEvent.change(screen.getByLabelText("Zoom"), { target: { value: "1.5" } });
    // 46 + round(100 * 1.5) = 196px, 26 + round(40 * 1.5) = 86px
    expect(chart.style.left).toBe("196px");
    expect(chart.style.top).toBe("86px");
  });

  it("applies from/to EMU cell offsets and reserves scrollable bounds for charts", () => {
    const view = makeView();
    view.sheets[0].images = [];
    view.sheets[0].charts = [
      {
        chartType: "col",
        title: "Revenue",
        fromCell: "B2",
        toCell: "D6",
        fromOffsetXPx: 12,
        fromOffsetYPx: 8,
        toOffsetXPx: 20,
        toOffsetYPx: 14,
        categories: ["Q1", "Q2"],
        series: [{ name: "Rev", values: [1200, 2400], color: "#2563EB" }],
      },
    ];
    render(<RealXlsxViewer view={view} />);
    const chart = screen.getByTestId("xlsx-chart-overlay");
    // Base B2 left=150, top=50 + fromOffset (12, 8)
    expect(chart.style.left).toBe("162px");
    expect(chart.style.top).toBe("58px");
    // Base width=208 + (20-12)=8 => 216, height=96 + (14-8)=6 => 102
    expect(chart.style.width).toBe("216px");
    expect(chart.style.height).toBe("102px");
    // Drawing layer sets explicit scrollable extent so overlays never clip
    const layer = screen.getByTestId("xlsx-drawing-layer");
    expect(layer.style.width).toBe(`${162 + 216 + 16}px`);
    expect(layer.style.height).toBe(`${58 + 102 + 16}px`);
    // Chart includes SVG numeric tick labels and hover tooltip titles
    expect(chart.querySelector("title")?.textContent).toContain("Rev — Q1: 1200");
    expect(chart.textContent).toContain("k");
  });
});
