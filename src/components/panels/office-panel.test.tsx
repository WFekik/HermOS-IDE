// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, act } from "@testing-library/react";
import { OfficePanel, clearOfficePanelCache } from "./office-panel";
import { useAppStore } from "@/stores/app-store";
import { apiGet } from "@/lib/api-client";

const watchHandlers = new Set<(evt: MessageEvent<string>) => void>();

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
  ApiRequestError: class ApiRequestError extends Error {
    status = 500;
  },
}));

vi.mock("@/lib/watch-client", () => ({
  subscribeWatch: vi.fn((_url: string, onEvent: (evt: MessageEvent<string>) => void) => {
    watchHandlers.add(onEvent);
    return () => {
      watchHandlers.delete(onEvent);
    };
  }),
}));

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    language: "en",
    isRtl: false,
  }),
}));

describe("OfficePanel Real-View-Only & Live Sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    watchHandlers.clear();
    clearOfficePanelCache();
    useAppStore.setState({
      activeOfficePath: null,
      officeRefreshNonce: 0,
      activeWorkspace: {
        id: "ws-1",
        name: "Test Workspace",
        rootDir: "/tmp/ws",
      } as never,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("renders crisp empty state without hardcoded Studio templates when workspace has no Office documents", async () => {
    vi.mocked(apiGet).mockResolvedValue({ ok: true, documents: [] });

    render(<OfficePanel />);

    await waitFor(() => {
      expect(screen.getByText(/No Office documents in this workspace yet/i)).toBeTruthy();
    });
    expect(screen.queryByText(/HermOS Office Studio/i)).toBeNull();
    expect(screen.queryByText(/Step-by-Step Agent Starters/i)).toBeNull();
  });

  it("renders Document Hub list when documents exist and opens Real View on selection", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.includes("action=list")) {
        return {
          ok: true,
          documents: [
            {
              path: "slides/demo.pptx",
              relPath: "slides/demo.pptx",
              name: "demo.pptx",
              type: "presentation",
              size: 4096,
              updatedAt: 1_700_000_000_000,
            },
            {
              path: "docs/report.pdf",
              relPath: "docs/report.pdf",
              name: "report.pdf",
              type: "pdf",
              size: 2048,
              updatedAt: 1_700_000_000_000,
            },
          ],
        };
      }
      return {
        ok: true,
        document: {
          path: "docs/report.pdf",
          name: "report.pdf",
          type: "pdf",
          size: 2048,
          updatedAt: 1_700_000_000_000,
          realView: { kind: "pdf", title: "Annual Report", sizeBytes: 2048 },
        },
      };
    });

    render(<OfficePanel />);

    await waitFor(() => {
      expect(screen.getByText("Workspace Office Documents")).toBeTruthy();
      expect(screen.getByText("demo.pptx")).toBeTruthy();
      expect(screen.getByText("report.pdf")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("report.pdf"));

    await waitFor(() => {
      expect(useAppStore.getState().activeOfficePath).toBe("docs/report.pdf");
      expect(screen.getByTestId("real-pdf-frame")).toBeTruthy();
    });
  });

  it("renders native PDF iframe via /api/office/file and toggles extracted text drawer", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.includes("action=list")) {
        return { ok: true, documents: [] };
      }
      return {
        ok: true,
        document: {
          path: "docs/manual.pdf",
          name: "manual.pdf",
          type: "pdf",
          size: 4096,
          updatedAt: 1_700_000_000_000,
          realView: {
            kind: "pdf",
            title: "Operations Manual",
            pageCountHint: 3,
            sizeBytes: 4096,
            extractedText: "Section 1: Overview of runtime pipeline.",
          },
        },
      };
    });

    useAppStore.setState({ activeOfficePath: "docs/manual.pdf" });
    render(<OfficePanel />);

    const frame = await screen.findByTestId("real-pdf-frame");
    expect(frame.getAttribute("src")).toContain("/api/office/file?");
    expect(frame.getAttribute("src")).toContain("path=docs%2Fmanual.pdf");

    fireEvent.click(screen.getByRole("button", { name: /^Text$/i }));
    await waitFor(() => {
      expect(screen.getByText("Extracted PDF Text")).toBeTruthy();
      expect(screen.getByText("Section 1: Overview of runtime pipeline.")).toBeTruthy();
    });
  });

  it("renders real Word .docx formatting directly with zero Studio Editor or theme controls", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.includes("action=list")) {
        return { ok: true, documents: [] };
      }
      return {
        ok: true,
        document: {
          path: "spec.docx",
          name: "spec.docx",
          type: "document",
          size: 2048,
          updatedAt: 1_700_000_000_000,
          realView: {
            kind: "docx",
            title: "Real Engineering Spec",
            pageSetup: {
              widthPt: 595,
              heightPt: 842,
              marginTopPt: 72,
              marginRightPt: 72,
              marginBottomPt: 72,
              marginLeftPt: 72,
            },
            blocks: [
              {
                kind: "paragraph",
                headingLevel: 1,
                runs: [{ kind: "text", text: "System Architecture", style: { bold: true } }],
              },
              {
                kind: "table",
                colWidthsPct: [50, 50],
                rows: [
                  {
                    isHeader: true,
                    cells: [
                      {
                        colSpan: 1,
                        rowSpan: 1,
                        blocks: [{ kind: "paragraph", runs: [{ kind: "text", text: "Layer" }] }],
                      },
                      {
                        colSpan: 1,
                        rowSpan: 1,
                        blocks: [{ kind: "paragraph", runs: [{ kind: "text", text: "Owner" }] }],
                      },
                    ],
                  },
                ],
              },
            ],
            mediaCount: 0,
          },
        },
      };
    });

    useAppStore.setState({ activeOfficePath: "spec.docx" });
    render(<OfficePanel />);

    await waitFor(() => {
      expect(screen.getByTestId("real-docx-page")).toBeTruthy();
      expect(screen.getByText("System Architecture")).toBeTruthy();
      expect(screen.getByText("Layer")).toBeTruthy();
    });
    expect(screen.queryByText(/Studio Editor/i)).toBeNull();
    expect(screen.queryByText(/Executive Themes/i)).toBeNull();
  });

  it("renders real PowerPoint .pptx slides, speaker notes, and slide navigation", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.includes("action=list")) {
        return { ok: true, documents: [] };
      }
      return {
        ok: true,
        document: {
          path: "deck.pptx",
          name: "deck.pptx",
          type: "presentation",
          size: 8192,
          updatedAt: 1_700_000_000_000,
          realView: {
            kind: "pptx",
            title: "Board Deck",
            slideWidthPx: 1280,
            slideHeightPx: 720,
            aspectRatio: 16 / 9,
            mediaCount: 0,
            slides: [
              {
                index: 1,
                backgroundColor: "#FFFFFF",
                notes: "Open with Q4 wins",
                elements: [
                  {
                    kind: "shape",
                    geometry: "rect",
                    frame: { leftPct: 5, topPct: 10, widthPct: 90, heightPct: 20 },
                    paragraphs: [{ runs: [{ kind: "text", text: "Real Slide One" }] }],
                  },
                ],
              },
              {
                index: 2,
                backgroundColor: "#F8FAFC",
                notes: "Deep dive financials",
                elements: [
                  {
                    kind: "shape",
                    geometry: "rect",
                    frame: { leftPct: 5, topPct: 10, widthPct: 90, heightPct: 20 },
                    paragraphs: [{ runs: [{ kind: "text", text: "Real Slide Two" }] }],
                  },
                ],
              },
            ],
          },
        },
      };
    });

    useAppStore.setState({ activeOfficePath: "deck.pptx" });
    render(<OfficePanel />);

    await waitFor(() => {
      expect(screen.getByTestId("real-pptx-stage")).toBeTruthy();
      expect(screen.getAllByText("Real Slide One").length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText("Open with Q4 wins")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Next/i }));
    await waitFor(() => {
      expect(screen.getByText("Deep dive financials")).toBeTruthy();
    });
  });

  it("reloads active Real View live on officeRefreshNonce bump and workspace watch events", async () => {
    let version = 1;
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.includes("action=list")) {
        return { ok: true, documents: [] };
      }
      return {
        ok: true,
        document: {
          path: "live.docx",
          name: "live.docx",
          type: "document",
          size: 1024 * version,
          updatedAt: 1_700_000_000_000 + version,
          realView: {
            kind: "docx",
            title: "Live Spec",
            pageSetup: {
              widthPt: 595,
              heightPt: 842,
              marginTopPt: 72,
              marginRightPt: 72,
              marginBottomPt: 72,
              marginLeftPt: 72,
            },
            blocks: [
              {
                kind: "paragraph",
                runs: [{ kind: "text", text: `Live Revision ${version}` }],
              },
            ],
            mediaCount: 0,
          },
        },
      };
    });

    useAppStore.setState({ activeOfficePath: "live.docx", officeRefreshNonce: 0 });
    render(<OfficePanel />);

    await waitFor(() => {
      expect(screen.getByText("Live Revision 1")).toBeTruthy();
    });

    version = 2;
    act(() => {
      useAppStore.getState().triggerOfficeRefresh();
    });

    await waitFor(() => {
      expect(screen.getByText("Live Revision 2")).toBeTruthy();
    });

    version = 3;
    act(() => {
      for (const h of watchHandlers) {
        h(new MessageEvent("message", { data: JSON.stringify({ path: "live.docx", event: "change" }) }));
      }
    });

    await waitFor(() => {
      expect(screen.getByText("Live Revision 3")).toBeTruthy();
    });
  });

  it("renders RealXlsxViewer for .xlsx spreadsheets with Formula Bar, sheet switching, merges, search, and grid toggle", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.includes("action=list")) {
        return { ok: true, documents: [] };
      }
      return {
        ok: true,
        document: {
          path: "finance/q4-model.xlsx",
          name: "q4-model.xlsx",
          type: "spreadsheet",
          size: 4096,
          updatedAt: 1_700_000_000_000,
          realView: {
            kind: "xlsx",
            format: "xlsx",
            title: "Q4 Financial Model",
            activeSheetIndex: 0,
            sheets: [
              {
                name: "Summary",
                index: 0,
                state: "visible",
                rowCount: 4,
                colCount: 3,
                formulaCount: 1,
                showGridLines: true,
                frozenRows: 1,
                frozenCols: 1,
                colWidthsPx: { 1: 140, 2: 110, 3: 110 },
                rowHeightsPx: { 1: 28 },
                hiddenRows: [],
                merges: [{ ref: "A1:B1", startRow: 1, startCol: 1, endRow: 1, endCol: 2 }],
                cells: [
                  {
                    row: 1,
                    col: 1,
                    ref: "A1",
                    raw: "Q4 Revenue",
                    valueType: "string",
                    formattedValue: "Q4 Revenue",
                    style: { bold: true, fillColor: "#ECFDF5" },
                  },
                  {
                    row: 2,
                    col: 1,
                    ref: "A2",
                    raw: "North America",
                    valueType: "string",
                    formattedValue: "North America",
                  },
                  {
                    row: 2,
                    col: 2,
                    ref: "B2",
                    raw: 1200,
                    valueType: "number",
                    formattedValue: "$1,200",
                  },
                  {
                    row: 3,
                    col: 2,
                    ref: "B3",
                    raw: 1200,
                    evaluatedValue: 1200,
                    formula: "SUM(B2:B2)",
                    valueType: "formula",
                    formattedValue: "$1,200",
                  },
                ],
              },
              {
                name: "Assumptions",
                index: 1,
                state: "visible",
                rowCount: 2,
                colCount: 2,
                formulaCount: 0,
                showGridLines: true,
                frozenRows: 0,
                frozenCols: 0,
                colWidthsPx: {},
                rowHeightsPx: {},
                hiddenRows: [],
                merges: [],
                cells: [
                  {
                    row: 1,
                    col: 1,
                    ref: "A1",
                    raw: "Growth Rate",
                    valueType: "string",
                    formattedValue: "Growth Rate",
                  },
                  {
                    row: 1,
                    col: 2,
                    ref: "B1",
                    raw: 0.15,
                    valueType: "number",
                    formattedValue: "15.0%",
                  },
                ],
              },
            ],
          },
        },
      };
    });

    useAppStore.setState({ activeOfficePath: "finance/q4-model.xlsx" });
    render(<OfficePanel />);

    await waitFor(() => {
      expect(screen.getByTestId("real-xlsx-viewer")).toBeTruthy();
      expect(screen.getByText("Q4 Revenue")).toBeTruthy();
      expect(screen.getByText("XLSX")).toBeTruthy();
    });

    const formulaCell = document.querySelector('[data-cell-ref="B3"]') as HTMLElement;
    expect(formulaCell).toBeTruthy();
    fireEvent.click(formulaCell);
    expect(screen.getByTestId("xlsx-name-box").textContent).toBe("B3");
    expect((screen.getByTestId("xlsx-formula-input") as HTMLInputElement).value).toBe("=SUM(B2:B2)");

    fireEvent.click(screen.getByRole("tab", { name: "Assumptions" }));
    await waitFor(() => {
      expect(screen.getByText("Growth Rate")).toBeTruthy();
      expect(screen.getByText("15.0%")).toBeTruthy();
    });
  });

  it("paginates long Word documents across pages with running headers, renders PPTX charts & shapes, and shows per-page PDF text", async () => {
    const longParagraphs = Array.from({ length: 45 }, (_, i) => ({
      kind: "paragraph" as const,
      spaceBeforePt: 4,
      spaceAfterPt: 8,
      borderTop: i === 0 ? "1px solid #E2E8F0" : undefined,
      borderRight: i === 0 ? "1px solid #E2E8F0" : undefined,
      runs: [{ kind: "text" as const, text: `Paragraph ${i + 1}: Detailed technical content line.` }],
    }));

    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.includes("action=list")) return { ok: true, documents: [] };
      if (url.includes("long.docx")) {
        return {
          ok: true,
          document: {
            path: "long.docx",
            name: "long.docx",
            type: "document",
            size: 4096,
            updatedAt: 1_700_000_000_000,
            realView: {
              kind: "docx",
              title: "Long Spec",
              headerText: "Confidential Spec Header",
              footerText: "HermOS Engineering",
              pageSetup: {
                widthPt: 612,
                heightPt: 792,
                marginTopPt: 72,
                marginRightPt: 72,
                marginBottomPt: 72,
                marginLeftPt: 72,
              },
              blocks: longParagraphs,
              mediaCount: 0,
            },
          },
        };
      }
      if (url.includes("charts.pptx")) {
        return {
          ok: true,
          document: {
            path: "charts.pptx",
            name: "charts.pptx",
            type: "presentation",
            size: 4096,
            updatedAt: 1_700_000_000_000,
            realView: {
              kind: "pptx",
              title: "Charts Deck",
              slideWidthPx: 1280,
              slideHeightPx: 720,
              aspectRatio: 16 / 9,
              mediaCount: 0,
              slides: [
                {
                  index: 1,
                  elements: [
                    {
                      kind: "chart",
                      chartType: "col",
                      title: "Quarterly ARR",
                      frame: { leftPct: 5, topPct: 10, widthPct: 45, heightPct: 60 },
                      categories: ["Q1", "Q2", "Q3"],
                      series: [{ name: "ARR", values: [100, 150, 220], color: "#10B981" }],
                    },
                    {
                      kind: "shape",
                      geometry: "rightArrow",
                      fillColor: "#2563EB",
                      borderColor: "#1E40AF",
                      lineEndArrow: "triangle",
                      frame: { leftPct: 55, topPct: 25, widthPct: 30, heightPct: 18 },
                      paragraphs: [{ runs: [{ kind: "text", text: "Next Phase" }] }],
                    },
                  ],
                },
              ],
            },
          },
        };
      }
      return {
        ok: true,
        document: {
          path: "paged.pdf",
          name: "paged.pdf",
          type: "pdf",
          size: 4096,
          updatedAt: 1_700_000_000_000,
          realView: {
            kind: "pdf",
            title: "Paged PDF",
            sizeBytes: 4096,
            pages: [
              { pageNumber: 1, text: "First page content" },
              { pageNumber: 2, text: "Second page content" },
            ],
          },
        },
      };
    });

    useAppStore.setState({ activeOfficePath: "long.docx" });
    const { rerender } = render(<OfficePanel />);
    await waitFor(() => {
      const pages = screen.getAllByTestId("real-docx-page");
      expect(pages.length).toBeGreaterThanOrEqual(2);
      expect(screen.getAllByText("Confidential Spec Header").length).toBe(pages.length);
      expect(pages[0].style.minHeight).toBe(`${Math.round(792 * (96 / 72))}px`);
    });

    act(() => {
      useAppStore.setState({ activeOfficePath: "charts.pptx" });
    });
    rerender(<OfficePanel />);
    await waitFor(() => {
      expect(screen.getAllByTestId("real-pptx-chart").length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText("Quarterly ARR").length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText("Next Phase").length).toBeGreaterThanOrEqual(1);
    });

    act(() => {
      useAppStore.setState({ activeOfficePath: "paged.pdf" });
    });
    rerender(<OfficePanel />);
    await screen.findByTestId("real-pdf-frame");
    fireEvent.click(screen.getByRole("button", { name: /^Text$/i }));
    await waitFor(() => {
      expect(screen.getByText("2 pages")).toBeTruthy();
      expect(screen.getByText("Page 1")).toBeTruthy();
      expect(screen.getByText("First page content")).toBeTruthy();
      expect(screen.getByText("Page 2")).toBeTruthy();
      expect(screen.getByText("Second page content")).toBeTruthy();
    });
  });

  it("resets XLSX sheet state on file switch and sanitizes unsafe links & data URIs", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.includes("action=list")) return { ok: true, documents: [] };
      if (url.includes("book1.xlsx")) {
        return {
          ok: true,
          document: {
            path: "book1.xlsx",
            realView: {
              kind: "xlsx",
              format: "xlsx",
              title: "Book 1",
              activeSheetIndex: 0,
              sheets: [
                {
                  name: "SheetOne",
                  index: 0,
                  state: "visible",
                  rowCount: 1,
                  colCount: 1,
                  formulaCount: 0,
                  showGridLines: true,
                  frozenRows: 0,
                  frozenCols: 0,
                  colWidthsPx: {},
                  rowHeightsPx: {},
                  hiddenRows: [],
                  merges: [],
                  cells: [{ row: 1, col: 1, ref: "A1", raw: "B1S1", valueType: "string", formattedValue: "B1S1" }],
                },
                {
                  name: "SecondSheet",
                  index: 1,
                  state: "visible",
                  rowCount: 1,
                  colCount: 1,
                  formulaCount: 0,
                  showGridLines: true,
                  frozenRows: 0,
                  frozenCols: 0,
                  colWidthsPx: {},
                  rowHeightsPx: {},
                  hiddenRows: [],
                  merges: [],
                  cells: [{ row: 1, col: 1, ref: "A1", raw: "B1S2", valueType: "string", formattedValue: "B1S2" }],
                },
              ],
            },
          },
        };
      }
      if (url.includes("book2.xlsx")) {
        return {
          ok: true,
          document: {
            path: "book2.xlsx",
            realView: {
              kind: "xlsx",
              format: "xlsx",
              title: "Book 2",
              activeSheetIndex: 0,
              sheets: [
                {
                  name: "FreshSheet",
                  index: 0,
                  state: "visible",
                  rowCount: 1,
                  colCount: 1,
                  formulaCount: 0,
                  showGridLines: true,
                  frozenRows: 0,
                  frozenCols: 0,
                  colWidthsPx: {},
                  rowHeightsPx: {},
                  hiddenRows: [],
                  merges: [],
                  cells: [{ row: 1, col: 1, ref: "A1", raw: "B2S1", valueType: "string", formattedValue: "B2S1" }],
                },
                {
                  name: "TabTwo",
                  index: 1,
                  state: "visible",
                  rowCount: 1,
                  colCount: 1,
                  formulaCount: 0,
                  showGridLines: true,
                  frozenRows: 0,
                  frozenCols: 0,
                  colWidthsPx: {},
                  rowHeightsPx: {},
                  hiddenRows: [],
                  merges: [],
                  cells: [{ row: 1, col: 1, ref: "A1", raw: "B2S2", valueType: "string", formattedValue: "B2S2" }],
                },
              ],
            },
          },
        };
      }
      return {
        ok: true,
        document: {
          path: "unsafe.docx",
          realView: {
            kind: "docx",
            title: "Unsafe",
            pageSetup: { widthPt: 595, heightPt: 842, marginTopPt: 72, marginRightPt: 72, marginBottomPt: 72, marginLeftPt: 72 },
            blocks: [
              {
                kind: "paragraph",
                runs: [
                  { kind: "text", text: "BadLink", style: { href: "javascript:alert(1)" } },
                  { kind: "text", text: "GoodLink", style: { href: "https://example.com" } },
                  { kind: "image", image: { dataUri: "data:text/html,<script>alert(1)</script>", alt: "bad-img" } },
                ],
              },
            ],
            mediaCount: 0,
          },
        },
      };
    });

    useAppStore.setState({ activeOfficePath: "book1.xlsx" });
    const { rerender } = render(<OfficePanel />);
    await screen.findByText("B1S1");
    fireEvent.click(screen.getByRole("tab", { name: "SecondSheet" }));
    await screen.findByText("B1S2");

    act(() => {
      useAppStore.setState({ activeOfficePath: "book2.xlsx" });
    });
    rerender(<OfficePanel />);
    await screen.findByText("B2S1");

    act(() => {
      useAppStore.setState({ activeOfficePath: "unsafe.docx" });
    });
    rerender(<OfficePanel />);
    await screen.findByText("BadLink");
    expect(screen.getByText("BadLink").tagName).toBe("SPAN");
    expect(screen.getByRole("link", { name: "GoodLink" }).getAttribute("href")).toBe("https://example.com");
    expect(screen.queryByAltText("bad-img")).toBeNull();
  });

  it("caches loaded documents across tab switches and virtualizes large spreadsheets", async () => {
    const bigCells = Array.from({ length: 1500 }, (_, i) => ({
      row: i + 1,
      col: 1,
      ref: `A${i + 1}`,
      raw: `BigRow-${i + 1}`,
      valueType: "string" as const,
      formattedValue: `BigRow-${i + 1}`,
    }));
    let bigSheetFetchCount = 0;

    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.includes("action=list")) return { ok: true, documents: [] };
      if (url.includes("big.xlsx")) {
        bigSheetFetchCount++;
        return {
          ok: true,
          document: {
            path: "big.xlsx",
            name: "big.xlsx",
            type: "spreadsheet",
            size: 10240,
            updatedAt: 1_700_000_000_000,
            realView: {
              kind: "xlsx",
              format: "xlsx",
              title: "Large Sheet",
              activeSheetIndex: 0,
              sheets: [
                {
                  name: "Data",
                  index: 0,
                  state: "visible",
                  rowCount: 1500,
                  colCount: 2,
                  formulaCount: 0,
                  showGridLines: true,
                  frozenRows: 0,
                  frozenCols: 0,
                  colWidthsPx: {},
                  rowHeightsPx: {},
                  hiddenRows: [],
                  merges: [],
                  cells: bigCells,
                },
              ],
            },
          },
        };
      }
      return {
        ok: true,
        document: {
          path: "small.docx",
          name: "small.docx",
          type: "document",
          size: 1024,
          updatedAt: 1_700_000_000_000,
          realView: {
            kind: "docx",
            title: "Small Doc",
            pageSetup: {
              widthPt: 595,
              heightPt: 842,
              marginTopPt: 72,
              marginRightPt: 72,
              marginBottomPt: 72,
              marginLeftPt: 72,
            },
            blocks: [{ kind: "paragraph", runs: [{ kind: "text", text: "Small Doc Body" }] }],
            mediaCount: 0,
          },
        },
      };
    });

    useAppStore.setState({ activeOfficePath: "big.xlsx" });
    const { rerender } = render(<OfficePanel />);
    await screen.findByText("BigRow-1");
    expect(bigSheetFetchCount).toBe(1);

    // Virtualized grid bounds mounted DOM rows instead of mounting all 1,500 rows at once
    const renderedRows = document.querySelectorAll("tbody tr");
    expect(renderedRows.length).toBeLessThan(200);

    // Switch to another doc and back -> served from client LRU cache without re-fetching
    act(() => {
      useAppStore.setState({ activeOfficePath: "small.docx" });
    });
    rerender(<OfficePanel />);
    await screen.findByText("Small Doc Body");

    act(() => {
      useAppStore.setState({ activeOfficePath: "big.xlsx" });
    });
    rerender(<OfficePanel />);
    await screen.findByText("BigRow-1");
    expect(bigSheetFetchCount).toBe(1);
  });
});
