"use client";

import * as React from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Presentation,
  FileText,
  FileType,
  FileSpreadsheet,
  Play,
  Download,
  RefreshCw,
  Sparkles,
  ChevronLeft,
  ChevronRight,
  Minimize2,
  Check,
  LayoutGrid,
  ChevronDown,
  ExternalLink,
  ZoomIn,
  ZoomOut,
  StickyNote,
  AlignLeft,
  AlertCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAppStore } from "@/stores/app-store";
import { apiGet } from "@/lib/api-client";
import { withInstanceTokenQuery } from "@/lib/instance-token";
import { useInstanceToken } from "@/hooks/use-instance-token";
import { subscribeWatch } from "@/lib/watch-client";
import type {
  OfficeRealView,
  RealDocxView,
  RealPptxView,
  RealPptxSlide,
  RealInlineSegment,
  RealXlsxView,
  XlsxCellView,
  XlsxSheetWindow,
  DocxBlock,
  DocxPageSetup,
  DocxParagraphBlock,
  PptxChartElement,
  PptxParagraph,
  PptxShapeElement,
} from "@/lib/office/ooxml-viewer";
import {
  inferOfficeDocType,
  type WorkspaceOfficeDocumentMeta as WorkspaceOfficeDoc,
} from "@/lib/office/types";
import { RealXlsxViewer } from "@/components/office/xlsx-viewer";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/hooks/use-translation";

const OFFICE_EXT_RE = /\.(docx|pptx|xlsx|xlsm|csv|tsv|pdf)$/i;
const OFFICE_CLIENT_CACHE_MAX = 12;

interface CachedOfficeDocument {
  realView: OfficeRealView | null;
  fallbackText?: string;
  updatedAt?: number;
  nonce: number;
}

const officeClientViewCache = new Map<string, CachedOfficeDocument>();

export function clearOfficePanelCache(): void {
  officeClientViewCache.clear();
}

function getCachedOfficeDoc(key: string): CachedOfficeDocument | undefined {
  const hit = officeClientViewCache.get(key);
  if (!hit) return undefined;
  officeClientViewCache.delete(key);
  officeClientViewCache.set(key, hit);
  return hit;
}

function setCachedOfficeDoc(key: string, entry: CachedOfficeDocument): void {
  if (officeClientViewCache.has(key)) {
    officeClientViewCache.delete(key);
  }
  while (officeClientViewCache.size >= OFFICE_CLIENT_CACHE_MAX) {
    const oldest = officeClientViewCache.keys().next().value;
    if (oldest === undefined) break;
    officeClientViewCache.delete(oldest);
  }
  officeClientViewCache.set(key, entry);
}

function inferOfficeBadge(docPath: string, realView: OfficeRealView | null): string {
  if (realView?.kind === "xlsx") return realView.format.toUpperCase();
  const lower = docPath.toLowerCase();
  if (lower.endsWith(".xlsm")) return "XLSM";
  if (lower.endsWith(".xlsx")) return "XLSX";
  if (lower.endsWith(".csv")) return "CSV";
  if (lower.endsWith(".tsv")) return "TSV";
  if (lower.endsWith(".pptx")) return "PPTX";
  if (lower.endsWith(".pdf")) return "PDF";
  return "DOCX";
}

function OfficeDocTypeIcon({
  type,
  className = "w-4 h-4",
}: {
  type: "presentation" | "document" | "spreadsheet" | "pdf";
  className?: string;
}) {
  if (type === "presentation") {
    return <Presentation className={cn("text-brand shrink-0", className)} />;
  }
  if (type === "spreadsheet") {
    return <FileSpreadsheet className={cn("text-emerald-500 shrink-0", className)} />;
  }
  if (type === "pdf") {
    return <FileText className={cn("text-rose-500 shrink-0", className)} />;
  }
  return <FileType className={cn("text-blue-500 shrink-0", className)} />;
}

function buildOfficeFileUrl(
  docPath: string,
  workspaceId: string | undefined,
  options: { download?: boolean; disposition?: "inline" | "attachment"; cacheBust?: number } = {},
  instanceToken: string | null = null,
): string {
  const params = new URLSearchParams({ path: docPath });
  if (workspaceId) params.set("workspaceId", workspaceId);
  if (options.download) params.set("download", "1");
  if (options.disposition) params.set("disposition", options.disposition);
  if (options.cacheBust && options.cacheBust > 0) {
    params.set("v", String(options.cacheBust));
  }
  return withInstanceTokenQuery(`/api/office/file?${params.toString()}`, instanceToken);
}

function isDarkHexColor(hex?: string): boolean {
  if (!hex) return false;
  const c = hex.replace("#", "");
  if (c.length !== 6) return false;
  const r = parseInt(c.slice(0, 2), 16);
  const g = parseInt(c.slice(2, 4), 16);
  const b = parseInt(c.slice(4, 6), 16);
  if (isNaN(r) || isNaN(g) || isNaN(b)) return false;
  return (0.299 * r + 0.587 * g + 0.114 * b) < 140;
}

function sanitizeHref(href?: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (/^(https?:|mailto:|#)/i.test(trimmed)) return trimmed;
  return undefined;
}

function isSafeImageDataUri(uri?: string): boolean {
  if (!uri) return false;
  const trimmed = uri.trim();
  if (/["'()\r\n\\]/.test(trimmed)) return false;
  return /^data:image\/(?!svg\+xml)[a-z0-9.+-]+(?:;[a-z0-9=+-]+)*,/i.test(trimmed);
}

function RealInlineRuns({
  runs,
  defaultFontSizePt,
  inheritedColor,
}: {
  runs: RealInlineSegment[];
  defaultFontSizePt?: number;
  inheritedColor?: string;
}) {
  if (!runs || runs.length === 0) {
    return <span>{"\u00A0"}</span>;
  }
  return (
    <>
      {runs.map((seg, idx) => {
        if (seg.kind === "break") return <br key={idx} />;
        if (seg.kind === "tab") {
          return (
            <span key={idx} className="inline-block w-6">
              {"\u00A0"}
            </span>
          );
        }
        if (seg.kind === "image") {
          if (!isSafeImageDataUri(seg.image.dataUri)) return null;
          return (
            <img
              key={idx}
              src={seg.image.dataUri}
              alt={seg.image.alt || "Embedded image"}
              loading="lazy"
              decoding="async"
              style={{
                width: seg.image.widthPx ? `${seg.image.widthPx}px` : undefined,
                maxWidth: "100%",
                height: "auto",
              }}
              className="inline-block align-middle my-1 rounded-xs"
            />
          );
        }

        const st = seg.style;
        const safeHref = sanitizeHref(st?.href);
        const decorations: string[] = [];
        if (st?.underline) decorations.push("underline");
        if (st?.strike) decorations.push("line-through");

        const css: React.CSSProperties = {
          fontWeight: st?.bold ? 700 : undefined,
          fontStyle: st?.italic ? "italic" : undefined,
          textDecoration: decorations.length > 0 ? decorations.join(" ") : undefined,
          color: st?.color || (safeHref ? "#2563EB" : inheritedColor),
          backgroundColor: st?.highlight || undefined,
          fontSize: st?.fontSizePt
            ? `${st.fontSizePt}pt`
            : defaultFontSizePt
            ? `${defaultFontSizePt}pt`
            : undefined,
          fontFamily: st?.fontFamily || undefined,
          verticalAlign: st?.superscript
            ? "super"
            : st?.subscript
            ? "sub"
            : undefined,
        };

        if (safeHref) {
          return (
            <a
              key={idx}
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              style={css}
              className="underline hover:opacity-80"
            >
              {seg.text}
            </a>
          );
        }

        return (
          <span key={idx} style={css}>
            {seg.text}
          </span>
        );
      })}
    </>
  );
}

const RealDocxParagraph = React.memo(function RealDocxParagraph({
  block,
  inheritedColor,
}: {
  block: DocxParagraphBlock;
  inheritedColor?: string;
}) {
  const indentPx = Math.round((block.indentLeftPt ?? 0) * 1.333);
  const marginTopPx =
    block.spaceBeforePt !== undefined ? Math.round(block.spaceBeforePt * 1.333) : undefined;
  const marginBottomPx =
    block.spaceAfterPt !== undefined
      ? Math.round(block.spaceAfterPt * 1.333)
      : block.headingLevel
      ? 8
      : 6;

  const headingFallbackPt = block.isTitle
    ? 22
    : block.isSubtitle
    ? 14
    : block.headingLevel === 1
    ? 18
    : block.headingLevel === 2
    ? 15
    : block.headingLevel === 3
    ? 13
    : block.headingLevel
    ? 11.5
    : 11;

  const hasBoxDecor = Boolean(
    block.backgroundColor || block.borderLeft || block.borderTop || block.borderRight,
  );
  const style: React.CSSProperties = {
    textAlign: block.align,
    marginTop: marginTopPx !== undefined ? `${marginTopPx}px` : undefined,
    marginBottom: `${marginBottomPx}px`,
    lineHeight: block.lineHeight ?? 1.4,
    paddingLeft: indentPx > 0 ? `${indentPx}px` : undefined,
    backgroundColor: block.backgroundColor,
    borderTop: block.borderTop,
    borderRight: block.borderRight,
    borderBottom: block.borderBottom,
    borderLeft: block.borderLeft,
    padding: hasBoxDecor ? "6px 10px" : undefined,
    fontWeight: block.isTitle || block.headingLevel ? 700 : undefined,
  };

  if (block.listMarker) {
    const levelOffsetPx = Math.max(indentPx, ((block.listLevel ?? 0) + 1) * 18);
    return (
      <div
        style={{ ...style, paddingLeft: `${levelOffsetPx}px` }}
        className="flex items-start gap-2 text-slate-900"
      >
        <span className="shrink-0 select-none font-medium text-slate-700 min-w-[1.25rem] -ms-5 text-end">
          {block.listMarker}
        </span>
        <div className="min-w-0 flex-1 whitespace-pre-wrap break-words">
          <RealInlineRuns
            runs={block.runs}
            defaultFontSizePt={headingFallbackPt}
            inheritedColor={inheritedColor}
          />
        </div>
      </div>
    );
  }

  return (
    <div style={style} className="text-slate-900 whitespace-pre-wrap break-words">
      <RealInlineRuns
        runs={block.runs}
        defaultFontSizePt={headingFallbackPt}
        inheritedColor={inheritedColor}
      />
    </div>
  );
});

function estimateParagraphHeightPt(block: DocxParagraphBlock, printableWidthPt: number): number {
  const fontSizePt = block.isTitle
    ? 22
    : block.isSubtitle
      ? 14
      : block.headingLevel === 1
        ? 18
        : block.headingLevel === 2
          ? 15
          : block.headingLevel === 3
            ? 13
            : 11;
  const lineHeight = block.lineHeight ?? 1.4;
  const effWidth = Math.max(120, printableWidthPt - (block.indentLeftPt ?? 0));
  const charsPerLine = Math.max(24, Math.floor(effWidth / (fontSizePt * 0.52)));

  let lines = 0;
  let curLineChars = 0;
  let imagePt = 0;
  for (const seg of block.runs) {
    if (seg.kind === "break") {
      lines += Math.max(1, Math.ceil(curLineChars / charsPerLine));
      curLineChars = 0;
    } else if (seg.kind === "image") {
      imagePt += Math.max(24, Math.round((seg.image.heightPx ?? 120) * 0.75));
    } else if (seg.kind === "tab") {
      curLineChars += 4;
    } else {
      curLineChars += seg.text.length;
    }
  }
  lines += Math.max(1, Math.ceil(curLineChars / charsPerLine));
  const before = block.spaceBeforePt ?? 0;
  const after = block.spaceAfterPt ?? (block.headingLevel ? 6 : 4.5);
  const borderPad =
    block.backgroundColor || block.borderLeft || block.borderTop || block.borderRight ? 9 : 0;
  return before + after + Math.max(lines * fontSizePt * lineHeight, imagePt) + borderPad;
}

function estimateBlockHeightPt(block: DocxBlock, printableWidthPt: number): number {
  if (block.kind === "pageBreak") return 0;
  if (block.kind === "paragraph") {
    return estimateParagraphHeightPt(block, printableWidthPt);
  }
  let tablePt = 14;
  const colCount = Math.max(1, block.rows[0]?.cells.length ?? 1);
  const colWidthPt = printableWidthPt / colCount;
  for (const row of block.rows) {
    let maxCellPt = 20;
    for (const cell of row.cells) {
      let cellPt = 8;
      for (const p of cell.blocks) {
        cellPt += estimateParagraphHeightPt(p, Math.max(60, colWidthPt * cell.colSpan));
      }
      if (cellPt > maxCellPt) maxCellPt = cellPt;
    }
    tablePt += maxCellPt;
  }
  return tablePt;
}

function splitDocxPages(blocks: DocxBlock[], pageSetup: DocxPageSetup): DocxBlock[][] {
  const printableHeightPt = Math.max(
    240,
    pageSetup.heightPt - pageSetup.marginTopPt - pageSetup.marginBottomPt,
  );
  const printableWidthPt = Math.max(
    200,
    pageSetup.widthPt - pageSetup.marginLeftPt - pageSetup.marginRightPt,
  );
  const pages: DocxBlock[][] = [[]];
  let curHeightPt = 0;

  for (const block of blocks) {
    if (block.kind === "pageBreak") {
      if (pages[pages.length - 1].length > 0) {
        pages.push([]);
        curHeightPt = 0;
      }
      continue;
    }
    const blockPt = estimateBlockHeightPt(block, printableWidthPt);
    const currentPage = pages[pages.length - 1];
    if (currentPage.length > 0 && curHeightPt + blockPt > printableHeightPt) {
      pages.push([block]);
      curHeightPt = blockPt;
    } else {
      currentPage.push(block);
      curHeightPt += blockPt;
    }
  }
  return pages.filter((p, idx) => p.length > 0 || idx === 0);
}

const DocxPageFrame = React.memo(function DocxPageFrame({
  pageWidthPx,
  pageMinHeightPx,
  zoom,
  useContentVisibility,
  style,
  children,
}: {
  pageWidthPx: number;
  pageMinHeightPx: number;
  zoom: number;
  useContentVisibility?: boolean;
  style: React.CSSProperties;
  children: React.ReactNode;
}) {
  const innerRef = React.useRef<HTMLDivElement | null>(null);
  const [measuredHeight, setMeasuredHeight] = React.useState<number>(pageMinHeightPx);

  React.useEffect(() => {
    const el = innerRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      setMeasuredHeight(pageMinHeightPx);
      return;
    }
    const update = () => {
      const h = el.offsetHeight;
      if (h > 0) setMeasuredHeight(Math.max(pageMinHeightPx, h));
    };
    update();
    const obs = new ResizeObserver(update);
    obs.observe(el);
    return () => obs.disconnect();
  }, [pageMinHeightPx]);

  const scaledW = Math.round(pageWidthPx * zoom);
  const scaledH = Math.round(Math.max(pageMinHeightPx, measuredHeight) * zoom);

  return (
    <div
      className="relative shrink-0"
      style={{
        width: `${scaledW}px`,
        maxWidth: "100%",
        height: `${scaledH}px`,
        ...(useContentVisibility
          ? {
              contentVisibility: "auto",
              containIntrinsicSize: `${scaledW}px ${scaledH}px`,
            }
          : {}),
      }}
    >
      <div
        ref={innerRef}
        data-testid="real-docx-page"
        className="bg-white text-slate-900 shadow-lg border border-slate-200/90 rounded-sm origin-top-left transition-transform flex flex-col"
        style={{
          ...style,
          width: `${pageWidthPx}px`,
          maxWidth: zoom <= 1 ? "100%" : undefined,
          minHeight: `${pageMinHeightPx}px`,
          transform: zoom !== 1 ? `scale(${zoom})` : undefined,
        }}
      >
        {children}
      </div>
    </div>
  );
});

const DOCX_VIRTUAL_PAGE_THRESHOLD = 10;

function RealDocxViewer({
  view,
  zoom,
}: {
  view: RealDocxView;
  zoom: number;
}) {
  const pages = React.useMemo(
    () => splitDocxPages(view.blocks, view.pageSetup),
    [view.blocks, view.pageSetup],
  );
  const ptToPx = 96 / 72;
  const pageWidthPx = Math.round(view.pageSetup.widthPt * ptToPx);
  const pageMinHeightPx = Math.round(view.pageSetup.heightPt * ptToPx);
  const pagePaddingStyle = React.useMemo(
    () => ({
      paddingTop: `${Math.round(view.pageSetup.marginTopPt * ptToPx)}px`,
      paddingRight: `${Math.round(view.pageSetup.marginRightPt * ptToPx)}px`,
      paddingBottom: `${Math.round(view.pageSetup.marginBottomPt * ptToPx)}px`,
      paddingLeft: `${Math.round(view.pageSetup.marginLeftPt * ptToPx)}px`,
    }),
    [view.pageSetup, ptToPx],
  );

  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const [visRange, setVisRange] = React.useState<{ start: number; end: number }>({
    start: 0,
    end: 12,
  });

  const shouldVirtualize = pages.length > DOCX_VIRTUAL_PAGE_THRESHOLD;

  React.useEffect(() => {
    if (!shouldVirtualize) return;
    const el = scrollRef.current;
    if (!el) return;
    const estStepPx = Math.max(200, Math.round(pageMinHeightPx * zoom) + 24);
    const updateRange = () => {
      if (el.clientHeight <= 0) return;
      const first = Math.max(0, Math.floor(el.scrollTop / estStepPx) - 2);
      const last = Math.min(
        pages.length - 1,
        Math.ceil((el.scrollTop + el.clientHeight) / estStepPx) + 2,
      );
      setVisRange((prev) => (prev.start === first && prev.end === last ? prev : { start: first, end: last }));
    };
    updateRange();
    el.addEventListener("scroll", updateRange, { passive: true });
    return () => el.removeEventListener("scroll", updateRange);
  }, [shouldVirtualize, pages.length, pageMinHeightPx, zoom]);

  const scaledW = Math.round(pageWidthPx * zoom);
  const scaledMinH = Math.round(pageMinHeightPx * zoom);

  return (
    <div
      ref={scrollRef}
      className="flex-1 min-h-0 overflow-auto bg-muted/40 p-4 md:p-8 flex flex-col items-center gap-6 select-text"
    >
      {view.truncated && (
        <div className="text-xs px-3 py-1.5 rounded-md bg-amber-500/15 border border-amber-500/30 text-amber-600 dark:text-amber-300">
          Document preview truncated at block limit to keep the viewer responsive.
        </div>
      )}
      {pages.map((blocks, pageIdx) => {
        if (shouldVirtualize && (pageIdx < visRange.start || pageIdx > visRange.end)) {
          return (
            <div
              key={pageIdx}
              aria-hidden="true"
              className="shrink-0 rounded-sm bg-white/40 border border-slate-200/40"
              style={{
                width: `${scaledW}px`,
                maxWidth: "100%",
                height: `${scaledMinH}px`,
              }}
            />
          );
        }
        return (
        <DocxPageFrame
          key={pageIdx}
          pageWidthPx={pageWidthPx}
          pageMinHeightPx={pageMinHeightPx}
          zoom={zoom}
          useContentVisibility={pages.length > 4}
          style={pagePaddingStyle}
        >
          {view.headerText && (
            <div className="text-[11px] text-slate-400 border-b border-slate-200 pb-2 mb-4 truncate">
              {view.headerText}
            </div>
          )}

          {blocks.length === 0 ? (
            <div className="text-sm text-slate-400 italic py-8 text-center">
              Empty document body
            </div>
          ) : (
            blocks.map((block, bIdx) => {
              if (block.kind === "paragraph") {
                return <RealDocxParagraph key={bIdx} block={block} />;
              }
              if (block.kind === "table") {
                return (
                  <div key={bIdx} className="my-3 overflow-x-auto">
                    <table
                      className="w-full border-collapse text-xs text-slate-900"
                      style={{ borderColor: block.borderColor || "#CBD5E1" }}
                    >
                      {block.colWidthsPct && block.colWidthsPct.length > 0 && (
                        <colgroup>
                          {block.colWidthsPct.map((w, ci) => (
                            <col key={ci} style={{ width: `${w}%` }} />
                          ))}
                        </colgroup>
                      )}
                      <tbody>
                        {block.rows.map((row, rIdx) => (
                          <tr
                            key={rIdx}
                            className={row.isHeader ? "font-semibold" : undefined}
                          >
                            {row.cells.map((cell, cIdx) => {
                              const Tag = row.isHeader ? "th" : "td";
                              const fallbackBorder = `1px solid ${block.borderColor || "#CBD5E1"}`;
                              const isDarkCell = isDarkHexColor(cell.backgroundColor);
                              const cellInheritedColor = isDarkCell ? "#FFFFFF" : undefined;
                              return (
                                <Tag
                                  key={cIdx}
                                  colSpan={cell.colSpan > 1 ? cell.colSpan : undefined}
                                  rowSpan={cell.rowSpan > 1 ? cell.rowSpan : undefined}
                                  style={{
                                    backgroundColor: cell.backgroundColor,
                                    verticalAlign: cell.verticalAlign || "top",
                                    borderTop: cell.borders?.top ?? fallbackBorder,
                                    borderRight: cell.borders?.right ?? fallbackBorder,
                                    borderBottom: cell.borders?.bottom ?? fallbackBorder,
                                    borderLeft: cell.borders?.left ?? fallbackBorder,
                                    paddingTop: cell.paddingPt ? `${cell.paddingPt.top}pt` : undefined,
                                    paddingRight: cell.paddingPt ? `${cell.paddingPt.right}pt` : undefined,
                                    paddingBottom: cell.paddingPt ? `${cell.paddingPt.bottom}pt` : undefined,
                                    paddingLeft: cell.paddingPt ? `${cell.paddingPt.left}pt` : undefined,
                                  }}
                                  className={cn(
                                    "text-start",
                                    !cell.paddingPt && "px-2.5 py-1.5",
                                  )}
                                >
                                  {cell.blocks.map((p, pIdx) => (
                                    <RealDocxParagraph
                                      key={pIdx}
                                      block={p}
                                      inheritedColor={cellInheritedColor}
                                    />
                                  ))}
                                </Tag>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                );
              }
              return null;
            })
          )}

          {(view.footerText || pages.length > 1) && (
            <div className="mt-auto text-[11px] text-slate-400 border-t border-slate-200 pt-2 flex justify-between">
              <span className="truncate">{view.footerText || ""}</span>
              {pages.length > 1 && (
                <span>
                  Page {pageIdx + 1} of {pages.length}
                </span>
              )}
            </div>
          )}
        </DocxPageFrame>
        );
      })}
    </div>
  );
}

function RealPptxParagraphList({ paragraphs }: { paragraphs: PptxParagraph[] }) {
  return (
    <div className="w-full">
      {paragraphs.map((p, idx) => {
        const marginLeft = (p.level ?? 0) * 18;
        return (
          <div
            key={idx}
            style={{
              textAlign: p.align,
              marginLeft: marginLeft > 0 ? `${marginLeft}px` : undefined,
              marginTop: p.spaceBeforePt !== undefined ? `${p.spaceBeforePt}pt` : undefined,
              marginBottom: p.spaceAfterPt !== undefined ? `${p.spaceAfterPt}pt` : "4pt",
              lineHeight: p.lineHeight ?? 1.25,
            }}
            className="flex items-start gap-2 whitespace-pre-wrap break-words"
          >
            {p.bullet && (
              <span className="shrink-0 select-none font-semibold">{p.bullet}</span>
            )}
            <div
              className="min-w-0 flex-1"
              style={{ textAlign: p.align }}
            >
              <RealInlineRuns runs={p.runs} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

const PPTX_CHART_PALETTE = [
  "#2563EB",
  "#10B981",
  "#F59E0B",
  "#EC4899",
  "#8B5CF6",
  "#06B6D4",
];

function polarSlicePath(
  cx: number,
  cy: number,
  r: number,
  startDeg: number,
  endDeg: number,
): string {
  const rad = (d: number) => ((d - 90) * Math.PI) / 180;
  const x1 = cx + r * Math.cos(rad(startDeg));
  const y1 = cy + r * Math.sin(rad(startDeg));
  const x2 = cx + r * Math.cos(rad(endDeg));
  const y2 = cy + r * Math.sin(rad(endDeg));
  const large = endDeg - startDeg > 180 ? 1 : 0;
  return `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2} Z`;
}

const RealPptxChart = React.memo(function RealPptxChart({
  element,
  style,
}: {
  element: PptxChartElement;
  style: React.CSSProperties;
}) {
  const { series, categories, chartType, title } = element;
  const pointCount = Math.max(
    categories.length,
    ...series.map((s) => s.values.length),
    1,
  );
  const allVals = series.flatMap((s) => s.values).filter((v) => Number.isFinite(v));
  const maxVal = Math.max(...allVals, 1);
  const minVal = Math.min(...allVals, 0);
  const span = Math.max(1e-6, maxVal - Math.min(0, minVal));

  const w = 320;
  const h = 180;
  const padL = 28;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const yFor = (val: number) => padT + plotH - ((val - Math.min(0, minVal)) / span) * plotH;

  const isPie = chartType === "pie" || chartType === "doughnut";
  const pieSeries = series[0]?.values ?? [];
  const pieTotal = pieSeries.reduce((a, b) => a + Math.max(0, b), 0) || 1;
  let pieAccDeg = 0;

  return (
    <div
      style={style}
      data-testid="real-pptx-chart"
      className="bg-white/95 border border-slate-200/80 rounded p-2 flex flex-col overflow-hidden"
    >
      {title && (
        <div className="text-[12px] font-semibold text-slate-800 text-center truncate mb-1">
          {title}
        </div>
      )}
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full flex-1 min-h-0" preserveAspectRatio="xMidYMid meet">
        {isPie ? (
          <g>
            {pieSeries.map((val, i) => {
              const frac = Math.max(0, val) / pieTotal;
              const deg = Math.min(359.99, frac * 360);
              const d = polarSlicePath(w / 2, h / 2, Math.min(plotW, plotH) * 0.44, pieAccDeg, pieAccDeg + deg);
              pieAccDeg += deg;
              return (
                <path
                  key={i}
                  d={d}
                  fill={PPTX_CHART_PALETTE[i % PPTX_CHART_PALETTE.length]}
                  stroke="#FFFFFF"
                  strokeWidth={1.5}
                />
              );
            })}
            {chartType === "doughnut" && (
              <circle cx={w / 2} cy={h / 2} r={Math.min(plotW, plotH) * 0.22} fill="#FFFFFF" />
            )}
          </g>
        ) : (
          <g>
            <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="#CBD5E1" strokeWidth={1} />
            <line x1={padL} y1={padT + plotH} x2={padL + plotW} y2={padT + plotH} stroke="#CBD5E1" strokeWidth={1} />
            {chartType === "bar" ? (
              Array.from({ length: pointCount }, (_, ci) => {
                const catH = plotH / pointCount;
                const barH = Math.max(4, (catH * 0.72) / Math.max(1, series.length));
                return series.map((s, si) => {
                  const val = s.values[ci] ?? 0;
                  const barW = Math.max(2, (Math.max(0, val) / maxVal) * plotW);
                  const y = padT + ci * catH + catH * 0.14 + si * barH;
                  return (
                    <rect
                      key={`${ci}-${si}`}
                      x={padL}
                      y={y}
                      width={barW}
                      height={Math.max(2, barH - 1)}
                      fill={s.color || PPTX_CHART_PALETTE[si % PPTX_CHART_PALETTE.length]}
                      rx={1.5}
                    />
                  );
                });
              })
            ) : chartType === "line" || chartType === "area" || chartType === "scatter" ? (
              series.map((s, si) => {
                const color = s.color || PPTX_CHART_PALETTE[si % PPTX_CHART_PALETTE.length];
                const pts = Array.from({ length: pointCount }, (_, i) => {
                  const x =
                    pointCount === 1
                      ? padL + plotW / 2
                      : padL + (i / Math.max(1, pointCount - 1)) * plotW;
                  const y = yFor(s.values[i] ?? 0);
                  return { x, y };
                });
                const polyPts = pts.map((p) => `${p.x},${p.y}`).join(" ");
                const areaPts = `${padL},${padT + plotH} ${polyPts} ${pts[pts.length - 1]?.x ?? padL},${padT + plotH}`;
                return (
                  <g key={si}>
                    {chartType === "area" && (
                      <polygon points={areaPts} fill={color} fillOpacity={0.18} />
                    )}
                    {chartType !== "scatter" && (
                      <polyline
                        fill="none"
                        stroke={color}
                        strokeWidth={2}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        points={polyPts}
                      />
                    )}
                    {pts.map((p, pi) => (
                      <circle key={pi} cx={p.x} cy={p.y} r={3} fill={color} />
                    ))}
                  </g>
                );
              })
            ) : (
              Array.from({ length: pointCount }, (_, ci) => {
                const catW = plotW / pointCount;
                const barW = Math.max(4, (catW * 0.72) / Math.max(1, series.length));
                const baseLineY = yFor(0);
                return series.map((s, si) => {
                  const val = s.values[ci] ?? 0;
                  const yVal = yFor(val);
                  const rectY = Math.min(yVal, baseLineY);
                  const rectH = Math.max(2, Math.abs(baseLineY - yVal));
                  const x = padL + ci * catW + catW * 0.14 + si * barW;
                  return (
                    <rect
                      key={`${ci}-${si}`}
                      x={x}
                      y={rectY}
                      width={Math.max(2, barW - 1)}
                      height={rectH}
                      fill={s.color || PPTX_CHART_PALETTE[si % PPTX_CHART_PALETTE.length]}
                      rx={1.5}
                    />
                  );
                });
              })
            )}
            {categories.slice(0, pointCount).map((cat, ci) => {
              const x =
                pointCount === 1
                  ? padL + plotW / 2
                  : padL + ((ci + 0.5) / pointCount) * plotW;
              return (
                <text
                  key={ci}
                  x={x}
                  y={padT + plotH + 14}
                  textAnchor="middle"
                  fontSize="9"
                  fill="#64748B"
                >
                  {cat.length > 10 ? `${cat.slice(0, 9)}…` : cat}
                </text>
              );
            })}
          </g>
        )}
      </svg>
      {(series.length > 1 || isPie) && (
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1 text-[10px] text-slate-600">
          {(isPie ? categories : series.map((s) => s.name)).map((label, i) => (
            <span key={i} className="inline-flex items-center gap-1">
              <span
                className="size-2 rounded-xs shrink-0"
                style={{
                  backgroundColor:
                    (!isPie ? series[i]?.color : undefined) ||
                    PPTX_CHART_PALETTE[i % PPTX_CHART_PALETTE.length],
                }}
              />
              <span className="truncate max-w-[90px]">{label}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
});

const SVG_GEOMETRIES = new Set([
  "line",
  "triangle",
  "rightArrow",
  "leftArrow",
  "upArrow",
  "downArrow",
  "diamond",
]);

function RealPptxSvgShape({
  element,
  markerPrefix,
}: {
  element: PptxShapeElement;
  markerPrefix: string;
}) {
  const stroke = element.borderColor || (element.geometry === "line" ? "#334155" : "none");
  const strokeW = element.borderWidthPx ?? (element.geometry === "line" ? 2 : 1.5);
  const fill = element.fillColor || "transparent";
  const hasStartArrow = Boolean(element.lineStartArrow && element.lineStartArrow !== "none");
  const hasEndArrow = Boolean(element.lineEndArrow && element.lineEndArrow !== "none");
  const startId = `${markerPrefix}-start`;
  const endId = `${markerPrefix}-end`;

  let shapeNode: React.ReactNode = null;
  switch (element.geometry) {
    case "line":
      shapeNode = (
        <line
          x1={2}
          y1={50}
          x2={98}
          y2={50}
          stroke={stroke === "none" ? "#334155" : stroke}
          strokeWidth={Math.max(2, strokeW * 2)}
          markerStart={hasStartArrow ? `url(#${startId})` : undefined}
          markerEnd={hasEndArrow ? `url(#${endId})` : undefined}
        />
      );
      break;
    case "triangle":
      shapeNode = <polygon points="50,2 98,98 2,98" fill={fill} stroke={stroke} strokeWidth={strokeW} />;
      break;
    case "diamond":
      shapeNode = <polygon points="50,2 98,50 50,98 2,50" fill={fill} stroke={stroke} strokeWidth={strokeW} />;
      break;
    case "rightArrow":
      shapeNode = (
        <polygon points="2,28 64,28 64,8 98,50 64,92 64,72 2,72" fill={fill} stroke={stroke} strokeWidth={strokeW} />
      );
      break;
    case "leftArrow":
      shapeNode = (
        <polygon points="98,28 36,28 36,8 2,50 36,92 36,72 98,72" fill={fill} stroke={stroke} strokeWidth={strokeW} />
      );
      break;
    case "upArrow":
      shapeNode = (
        <polygon points="50,2 92,36 72,36 72,98 28,98 28,36 8,36" fill={fill} stroke={stroke} strokeWidth={strokeW} />
      );
      break;
    case "downArrow":
      shapeNode = (
        <polygon points="28,2 72,2 72,64 92,64 50,98 8,64 28,64" fill={fill} stroke={stroke} strokeWidth={strokeW} />
      );
      break;
  }

  return (
    <svg
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      className="absolute inset-0 w-full h-full pointer-events-none"
    >
      {(hasStartArrow || hasEndArrow) && (
        <defs>
          <marker id={startId} markerWidth="6" markerHeight="6" refX="1" refY="3" orient="auto">
            <path d="M6,0 L0,3 L6,6 Z" fill={stroke === "none" ? "#334155" : stroke} />
          </marker>
          <marker id={endId} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
            <path d="M0,0 L6,3 L0,6 Z" fill={stroke === "none" ? "#334155" : stroke} />
          </marker>
        </defs>
      )}
      {shapeNode}
    </svg>
  );
}

const RealPptxSlideStage = React.memo(function RealPptxSlideStage({
  slide,
  slideWidthPx,
  slideHeightPx,
  scale,
}: {
  slide: RealPptxSlide;
  slideWidthPx: number;
  slideHeightPx: number;
  scale: number;
}) {
  const scaledW = Math.max(60, Math.round(slideWidthPx * scale));
  const scaledH = Math.max(40, Math.round(slideHeightPx * scale));

  const safeBgDataUri = isSafeImageDataUri(slide.backgroundImageDataUri)
    ? slide.backgroundImageDataUri
    : undefined;

  return (
    <div
      style={{ width: `${scaledW}px`, height: `${scaledH}px` }}
      className="relative overflow-hidden bg-white shadow-lg border border-border/80 rounded-sm shrink-0"
    >
      <div
        style={{
          width: `${slideWidthPx}px`,
          height: `${slideHeightPx}px`,
          transform: `scale(${scale})`,
          transformOrigin: "top left",
          backgroundColor: slide.backgroundColor || "#FFFFFF",
          backgroundImage: safeBgDataUri
            ? `url("${safeBgDataUri}")`
            : slide.backgroundGradientCss,
          backgroundSize: safeBgDataUri ? "cover" : undefined,
          backgroundPosition: safeBgDataUri ? "center" : undefined,
        }}
        className="relative overflow-hidden text-slate-900 select-text"
      >
        {slide.elements.map((el, idx) => {
          const transforms: string[] = [];
          if (el.frame.rotationDeg) transforms.push(`rotate(${el.frame.rotationDeg}deg)`);
          if (el.frame.flipH) transforms.push("scaleX(-1)");
          if (el.frame.flipV) transforms.push("scaleY(-1)");

          const posStyle: React.CSSProperties = {
            position: "absolute",
            left: `${el.frame.leftPct}%`,
            top: `${el.frame.topPct}%`,
            width: `${el.frame.widthPct}%`,
            height: `${el.frame.heightPct}%`,
            transform: transforms.length > 0 ? transforms.join(" ") : undefined,
          };

          if (el.kind === "image") {
            if (!isSafeImageDataUri(el.dataUri)) return null;
            return (
              <img
                key={idx}
                src={el.dataUri}
                alt={el.alt || "Slide image"}
                loading="lazy"
                decoding="async"
                style={{
                  ...posStyle,
                  opacity: el.opacity,
                  objectFit: "contain",
                }}
              />
            );
          }

          if (el.kind === "table") {
            return (
              <div key={idx} style={posStyle} className="overflow-hidden">
                <table className="w-full h-full border-collapse text-slate-900">
                  {el.colWidthsPct.length > 0 && (
                    <colgroup>
                      {el.colWidthsPct.map((w, ci) => (
                        <col key={ci} style={{ width: `${w}%` }} />
                      ))}
                    </colgroup>
                  )}
                  <tbody>
                    {el.rows.map((row, ri) => (
                      <tr key={ri}>
                        {row.map((cell, ci) => (
                          <td
                            key={ci}
                            colSpan={cell.colSpan > 1 ? cell.colSpan : undefined}
                            rowSpan={cell.rowSpan > 1 ? cell.rowSpan : undefined}
                            style={{
                              backgroundColor: cell.fillColor,
                              border: `1px solid ${cell.borderColor || "#CBD5E1"}`,
                              verticalAlign: cell.verticalAlign || "middle",
                            }}
                            className="p-2"
                          >
                            <RealPptxParagraphList paragraphs={cell.paragraphs} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          }

          if (el.kind === "chart") {
            return <RealPptxChart key={idx} element={el} style={posStyle} />;
          }

          const justifyMap = {
            top: "flex-start",
            middle: "center",
            bottom: "flex-end",
          } as const;

          const isSvgShape = Boolean(el.geometry && SVG_GEOMETRIES.has(el.geometry));
          if (isSvgShape) {
            return (
              <div
                key={idx}
                style={{
                  ...posStyle,
                  paddingTop: el.paddingPt ? `${el.paddingPt.top}pt` : "4pt",
                  paddingRight: el.paddingPt ? `${el.paddingPt.right}pt` : "8pt",
                  paddingBottom: el.paddingPt ? `${el.paddingPt.bottom}pt` : "4pt",
                  paddingLeft: el.paddingPt ? `${el.paddingPt.left}pt` : "8pt",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: justifyMap[el.verticalAlign || "middle"],
                }}
                className="overflow-visible"
              >
                <RealPptxSvgShape element={el} markerPrefix={`s${slide.index}-e${idx}`} />
                {el.paragraphs.length > 0 && (
                  <div className="relative z-10">
                    <RealPptxParagraphList paragraphs={el.paragraphs} />
                  </div>
                )}
              </div>
            );
          }

          return (
            <div
              key={idx}
              style={{
                ...posStyle,
                backgroundColor: el.fillColor,
                backgroundImage: el.gradientCss,
                border: el.borderColor
                  ? `${el.borderWidthPx ?? 1}px solid ${el.borderColor}`
                  : undefined,
                borderRadius:
                  el.geometry === "ellipse"
                    ? "9999px"
                    : el.borderRadiusPct
                    ? `${el.borderRadiusPct}px`
                    : undefined,
                paddingTop: el.paddingPt ? `${el.paddingPt.top}pt` : "4pt",
                paddingRight: el.paddingPt ? `${el.paddingPt.right}pt` : "8pt",
                paddingBottom: el.paddingPt ? `${el.paddingPt.bottom}pt` : "4pt",
                paddingLeft: el.paddingPt ? `${el.paddingPt.left}pt` : "8pt",
                display: "flex",
                flexDirection: "column",
                justifyContent: justifyMap[el.verticalAlign || "top"],
              }}
              className="overflow-hidden"
            >
              <RealPptxParagraphList paragraphs={el.paragraphs} />
            </div>
          );
        })}
      </div>
    </div>
  );
});

const PPTX_FILMSTRIP_VIRTUAL_THRESHOLD = 18;

function RealPptxViewer({
  view,
  slideIndex,
  onSelectSlide,
  showNotes,
}: {
  view: RealPptxView;
  slideIndex: number;
  onSelectSlide: (idx: number) => void;
  showNotes: boolean;
}) {
  const stageRef = React.useRef<HTMLDivElement | null>(null);
  const filmstripRef = React.useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = React.useState<{ width: number; height: number }>({
    width: 760,
    height: 460,
  });

  React.useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };
    update();
    const obs = new ResizeObserver(update);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const safeIdx = Math.min(Math.max(0, slideIndex), Math.max(0, view.slides.length - 1));
  const activeSlide = view.slides[safeIdx];
  const availW = Math.max(240, stageSize.width - 40);
  const availH = Math.max(180, stageSize.height - 40);
  const stageScale = Math.min(
    availW / view.slideWidthPx,
    availH / view.slideHeightPx,
    1.25,
  );
  const thumbScale = 148 / view.slideWidthPx;
  const thumbHeightPx = Math.max(40, Math.round(view.slideHeightPx * thumbScale));
  const thumbSlotPx = thumbHeightPx + 34;

  const shouldVirtualizeStrip = view.slides.length > PPTX_FILMSTRIP_VIRTUAL_THRESHOLD;
  const [stripRange, setStripRange] = React.useState<{ start: number; end: number }>({
    start: 0,
    end: 18,
  });

  React.useEffect(() => {
    if (!shouldVirtualizeStrip) return;
    const el = filmstripRef.current;
    if (!el) return;
    const updateRange = () => {
      if (el.clientHeight <= 0) return;
      const first = Math.max(0, Math.floor(el.scrollTop / thumbSlotPx) - 4);
      const last = Math.min(
        view.slides.length - 1,
        Math.ceil((el.scrollTop + el.clientHeight) / thumbSlotPx) + 4,
      );
      setStripRange((prev) => (prev.start === first && prev.end === last ? prev : { start: first, end: last }));
    };
    updateRange();
    el.addEventListener("scroll", updateRange, { passive: true });
    return () => el.removeEventListener("scroll", updateRange);
  }, [shouldVirtualizeStrip, view.slides.length, thumbSlotPx]);

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Slide Filmstrip */}
        <div className="w-48 border-e border-border bg-card/20 flex flex-col shrink-0 min-h-0 overflow-hidden">
          <div className="p-2 border-b border-border/60 flex items-center justify-between shrink-0">
            <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">
              Slides ({view.slides.length})
            </span>
            <span className="text-[9px] font-mono text-muted-foreground">
              {view.slides.length > 0 ? `${safeIdx + 1}/${view.slides.length}` : "0/0"}
            </span>
          </div>
          <div ref={filmstripRef} className="flex-1 min-h-0 overflow-y-auto p-2 space-y-2">
            {view.slides.map((s, idx) => {
              const isActive = idx === safeIdx;
              const isThumbVisible =
                !shouldVirtualizeStrip ||
                isActive ||
                (idx >= stripRange.start && idx <= stripRange.end);
              return (
                <button
                  key={s.index}
                  type="button"
                  onClick={() => onSelectSlide(idx)}
                  className={cn(
                    "w-full p-1.5 rounded-lg border transition-all text-start cursor-pointer",
                    isActive
                      ? "border-brand bg-brand/5 ring-1 ring-brand/30 shadow-xs"
                      : "border-border/60 bg-card/50 hover:bg-accent/40",
                  )}
                >
                  <div className="flex items-center justify-between mb-1 px-0.5">
                    <span className="text-[9px] font-mono font-semibold text-muted-foreground">
                      {idx + 1}
                    </span>
                    {s.notes && (
                      <StickyNote className="w-2.5 h-2.5 text-amber-500/80" />
                    )}
                  </div>
                  <div className="pointer-events-none flex justify-center">
                    {isThumbVisible ? (
                      <RealPptxSlideStage
                        slide={s}
                        slideWidthPx={view.slideWidthPx}
                        slideHeightPx={view.slideHeightPx}
                        scale={thumbScale}
                      />
                    ) : (
                      <div
                        style={{ width: "148px", height: `${thumbHeightPx}px` }}
                        className="bg-white/60 border border-border/40 rounded-sm flex items-center justify-center text-[10px] font-mono text-muted-foreground"
                      >
                        {idx + 1}
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Main Stage + Speaker Notes */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
          <div
            ref={stageRef}
            data-testid="real-pptx-stage"
            className="flex-1 min-h-0 bg-muted/40 flex items-center justify-center p-4 overflow-hidden"
          >
            {activeSlide ? (
              <RealPptxSlideStage
                slide={activeSlide}
                slideWidthPx={view.slideWidthPx}
                slideHeightPx={view.slideHeightPx}
                scale={stageScale}
              />
            ) : (
              <div className="text-xs text-muted-foreground">
                Presentation has no slides.
              </div>
            )}
          </div>

          {showNotes && activeSlide?.notes && (
            <div className="max-h-32 border-t border-border bg-card/70 px-4 py-2.5 overflow-y-auto shrink-0">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-1">
                Speaker Notes — Slide {safeIdx + 1}
              </div>
              <p className="text-xs text-foreground whitespace-pre-wrap leading-relaxed">
                {activeSlide.notes}
              </p>
            </div>
          )}

          {/* Scrubber Bar */}
          <div className="h-10 border-t border-border bg-card/80 px-3 flex items-center justify-between shrink-0 text-xs">
            <span className="text-[11px] font-mono text-muted-foreground">
              {view.slideWidthPx}x{view.slideHeightPx}
            </span>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={safeIdx <= 0}
                onClick={() => onSelectSlide(Math.max(0, safeIdx - 1))}
                className="h-7 px-2.5 text-xs"
              >
                <ChevronLeft className="w-3 h-3 me-1" /> Prev
              </Button>
              <span className="text-xs font-mono text-muted-foreground px-2">
                {view.slides.length > 0 ? `${safeIdx + 1} / ${view.slides.length}` : "0 / 0"}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={safeIdx >= view.slides.length - 1}
                onClick={() =>
                  onSelectSlide(Math.min(view.slides.length - 1, safeIdx + 1))
                }
                className="h-7 px-2.5 text-xs"
              >
                Next <ChevronRight className="w-3 h-3 ms-1" />
              </Button>
            </div>
            <span className="text-[11px] text-muted-foreground">
              {view.mediaCount > 0 ? `${view.mediaCount} media` : ""}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

export function OfficePanel() {
  const { t } = useTranslation();
  const instanceToken = useInstanceToken();
  const activeOfficePath = useAppStore((s) => s.activeOfficePath);
  const setActiveOfficePath = useAppStore((s) => s.setActiveOfficePath);
  const officeRefreshNonce = useAppStore((s) => s.officeRefreshNonce);
  const setComposerDraft = useAppStore((s) => s.setComposerDraft);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);

  const [documents, setDocuments] = React.useState<WorkspaceOfficeDoc[]>([]);
  const [loadingDocs, setLoadingDocs] = React.useState(false);
  const [realView, setRealView] = React.useState<OfficeRealView | null>(null);
  const [fallbackText, setFallbackText] = React.useState<string | undefined>(undefined);
  const [loadingRealView, setLoadingRealView] = React.useState(false);
  const [showPdfExtractedText, setShowPdfExtractedText] = React.useState(false);
  const [docxZoom, setDocxZoom] = React.useState<number>(1);
  const [showPptxNotes, setShowPptxNotes] = React.useState(true);
  const [currentSlideIndex, setCurrentSlideIndex] = React.useState(0);
  const [isSlideshow, setIsSlideshow] = React.useState(false);
  const [watchNonce, setWatchNonce] = React.useState(0);
  const [loadingSheetWindow, setLoadingSheetWindow] = React.useState(false);
  const [docVersions, setDocVersions] = React.useState<Record<string, number>>({});

  const fetchSeqRef = React.useRef(0);
  const viewSeqRef = React.useRef(0);
  const loadedRealKeyRef = React.useRef<string | null>(null);
  const tRef = React.useRef(t);
  React.useEffect(() => {
    tRef.current = t;
  }, [t]);

  const fetchDocuments = React.useCallback(
    async (overrideWsId?: string) => {
      const seq = ++fetchSeqRef.current;
      setLoadingDocs(true);
      const wsId = overrideWsId ?? activeWorkspace?.id;
      const wsQuery = wsId ? `&workspaceId=${encodeURIComponent(wsId)}` : "";
      try {
        const res = await apiGet<{ ok: boolean; documents: WorkspaceOfficeDoc[] }>(
          `/api/office/document?action=list${wsQuery}`,
        );
        if (seq !== fetchSeqRef.current) return;
        if (res?.ok && Array.isArray(res.documents)) {
          setDocuments(res.documents);
        }
      } catch {
        /* ignore background poll failures */
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoadingDocs(false);
        }
      }
    },
    [activeWorkspace?.id],
  );

  // Immediate workspace isolation: clear stale state when active workspace changes
  const lastWsIdRef = React.useRef<string | undefined>(activeWorkspace?.id);
  React.useEffect(() => {
    if (activeWorkspace?.id !== lastWsIdRef.current) {
      lastWsIdRef.current = activeWorkspace?.id;
      fetchSeqRef.current++;
      viewSeqRef.current++;
      loadedRealKeyRef.current = null;
      setRealView(null);
      setFallbackText(undefined);
      setDocuments([]);
      setCurrentSlideIndex(0);
      setActiveOfficePath(null);
      void fetchDocuments(activeWorkspace?.id);
    }
  }, [activeWorkspace?.id, setActiveOfficePath, fetchDocuments]);

  // Initial fetch scoped to workspace (updates arrive via workspace watch & officeRefreshNonce)
  React.useEffect(() => {
    void fetchDocuments();
  }, [fetchDocuments]);

  // Live workspace watch: reload Office documents & active Real View on disk edits
  React.useEffect(() => {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let shouldRefreshActive = false;

    const unsubscribe = subscribeWatch("/api/workspace/watch", (ev) => {
      let payload: { path?: string; event?: string } | null = null;
      try {
        payload = JSON.parse(ev.data) as { path?: string; event?: string };
      } catch {
        payload = null;
      }
      const changedPath = payload?.path?.replace(/\\/g, "/");
      if (changedPath && !OFFICE_EXT_RE.test(changedPath)) return;

      const wsPrefix = `${activeWorkspace?.id ?? ""}:`;
      if (changedPath) {
        const docKey = `${wsPrefix}${changedPath}`;
        officeClientViewCache.delete(docKey);
        setDocVersions((prev) => ({ ...prev, [docKey]: (prev[docKey] ?? 0) + 1 }));
      } else {
        for (const k of Array.from(officeClientViewCache.keys())) {
          if (k.startsWith(wsPrefix)) officeClientViewCache.delete(k);
        }
      }

      const curActive = useAppStore.getState().activeOfficePath?.replace(/\\/g, "/");
      if (!changedPath || changedPath === curActive) {
        shouldRefreshActive = true;
      }

      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void fetchDocuments();
        if (shouldRefreshActive) {
          shouldRefreshActive = false;
          setWatchNonce((n) => n + 1);
        }
      }, 250);
    });

    return () => {
      unsubscribe();
      if (debounceTimer) clearTimeout(debounceTimer);
    };
  }, [fetchDocuments, activeWorkspace?.id]);

  // Refresh document list whenever agent triggers an office refresh
  React.useEffect(() => {
    if (officeRefreshNonce > 0) {
      const wsPrefix = `${activeWorkspace?.id ?? ""}:`;
      for (const k of Array.from(officeClientViewCache.keys())) {
        if (k.startsWith(wsPrefix)) officeClientViewCache.delete(k);
      }
      void fetchDocuments();
    }
  }, [officeRefreshNonce, fetchDocuments, activeWorkspace?.id]);

  const combinedNonce = officeRefreshNonce + watchNonce;

  // Load real OOXML / PDF view whenever activeOfficePath or refresh nonce changes
  React.useEffect(() => {
    if (!activeOfficePath) {
      loadedRealKeyRef.current = null;
      setRealView(null);
      setFallbackText(undefined);
      setCurrentSlideIndex(0);
      setShowPdfExtractedText(false);
      return;
    }

    const cacheKey = `${activeWorkspace?.id ?? ""}:${activeOfficePath}`;
    const key = `${cacheKey}:${combinedNonce}`;
    if (loadedRealKeyRef.current === key) return;

    const isPathChange =
      !loadedRealKeyRef.current ||
      !loadedRealKeyRef.current.startsWith(`${cacheKey}:`);
    if (isPathChange) {
      setCurrentSlideIndex(0);
      setDocxZoom(1);
      setShowPdfExtractedText(false);
    }

    // Serve immediately from client LRU cache when switching back to an unmodified document
    const cached = getCachedOfficeDoc(cacheKey);
    if (cached && cached.nonce === combinedNonce) {
      loadedRealKeyRef.current = key;
      setRealView(cached.realView);
      setFallbackText(cached.fallbackText);
      setLoadingRealView(false);
      return;
    }

    let cancelled = false;
    const seq = ++viewSeqRef.current;
    const wsQuery = activeWorkspace?.id
      ? `&workspaceId=${encodeURIComponent(activeWorkspace.id)}`
      : "";

    void (async () => {
      setLoadingRealView(true);
      try {
        const res = await apiGet<{
          ok: boolean;
          document?: {
            updatedAt?: number;
            fallbackText?: string;
            realView?: OfficeRealView;
          };
        }>(`/api/office/document?path=${encodeURIComponent(activeOfficePath)}&windowed=1${wsQuery}`);
        if (cancelled || seq !== viewSeqRef.current) return;
        if (res?.ok && res.document) {
          loadedRealKeyRef.current = key;
          const nextView = res.document.realView ?? null;
          setRealView(nextView);
          setFallbackText(res.document.fallbackText);
          setCachedOfficeDoc(cacheKey, {
            realView: nextView,
            fallbackText: res.document.fallbackText,
            updatedAt: res.document.updatedAt,
            nonce: combinedNonce,
          });
        }
      } catch {
        if (!cancelled && seq === viewSeqRef.current && isPathChange) {
          toast.error(tRef.current("office_manifest_failed"));
        }
      } finally {
        if (!cancelled && seq === viewSeqRef.current) {
          setLoadingRealView(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeOfficePath, activeWorkspace?.id, combinedNonce]);

  const handleRequestSheetWindow = React.useCallback(
    async (sheetIndex: number, rowStart: number, rowEnd: number) => {
      if (!activeOfficePath) return;
      const wsQuery = activeWorkspace?.id
        ? `&workspaceId=${encodeURIComponent(activeWorkspace.id)}`
        : "";
      const cacheKey = `${activeWorkspace?.id ?? ""}:${activeOfficePath}`;
      setLoadingSheetWindow(true);
      try {
        const res = await apiGet<{
          ok: boolean;
          sheetIndex: number;
          rowStart: number;
          rowEnd: number;
          totalRows: number;
          hasMore: boolean;
          cells: XlsxCellView[];
        }>(
          `/api/office/document?path=${encodeURIComponent(activeOfficePath)}&action=sheet-window&sheetIndex=${sheetIndex}&rowStart=${rowStart}&rowEnd=${rowEnd}${wsQuery}`,
        );
        if (!res?.ok || !Array.isArray(res.cells)) return;
        setRealView((prev) => {
          if (!prev || prev.kind !== "xlsx") return prev;
          const nextSheets = prev.sheets.map((s) => {
            if (s.index !== res.sheetIndex) return s;
            const mergedMap = new Map<string, XlsxCellView>();
            for (const c of s.cells) mergedMap.set(`${c.row}:${c.col}`, c);
            for (const c of res.cells) mergedMap.set(`${c.row}:${c.col}`, c);
            const prevWin = s.window;
            const nextWindow: XlsxSheetWindow = {
              rowStart: prevWin && !prevWin.deferred ? Math.min(prevWin.rowStart, res.rowStart) : res.rowStart,
              rowEnd: prevWin && !prevWin.deferred ? Math.max(prevWin.rowEnd, res.rowEnd) : res.rowEnd,
              totalRows: res.totalRows,
              hasMore: res.hasMore,
              deferred: false,
            };
            return {
              ...s,
              cells: Array.from(mergedMap.values()),
              window: nextWindow,
            };
          });
          const nextView: RealXlsxView = { ...prev, sheets: nextSheets };
          const existing = getCachedOfficeDoc(cacheKey);
          if (existing) {
            setCachedOfficeDoc(cacheKey, { ...existing, realView: nextView });
          }
          return nextView;
        });
      } catch {
        /* ignore transient sheet slice error */
      } finally {
        setLoadingSheetWindow(false);
      }
    },
    [activeOfficePath, activeWorkspace?.id],
  );

  const realSlidesLength = realView?.kind === "pptx" ? realView.slides.length : 0;

  React.useEffect(() => {
    if (realSlidesLength > 0) {
      setCurrentSlideIndex((cur) => Math.min(cur, realSlidesLength - 1));
    }
  }, [realSlidesLength]);

  React.useEffect(() => {
    if (!isSlideshow || realSlidesLength <= 0) return;
    const max = realSlidesLength - 1;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight" || e.key === " " || e.key === "PageDown") {
        e.preventDefault();
        setCurrentSlideIndex((cur) => Math.min(cur + 1, max));
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        setCurrentSlideIndex((cur) => Math.max(cur - 1, 0));
      } else if (e.key === "Escape") {
        e.preventDefault();
        setIsSlideshow(false);
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [isSlideshow, realSlidesLength]);

  const handleViewerKeyDown = React.useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (isSlideshow || realSlidesLength <= 1) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      const max = realSlidesLength - 1;
      if (e.key === "ArrowRight" || e.key === "PageDown") {
        e.preventDefault();
        setCurrentSlideIndex((cur) => Math.min(cur + 1, max));
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        setCurrentSlideIndex((cur) => Math.max(cur - 1, 0));
      }
    },
    [isSlideshow, realSlidesLength],
  );

  const handleSelectDoc = (docPath: string) => {
    setActiveOfficePath(docPath);
  };

  const handleTriggerPrompt = React.useCallback(
    (prompt: string) => {
      setComposerDraft(prompt);
      requestAnimationFrame(() => {
        const ta = (document.getElementById("hermos-chat-composer") ||
          document.querySelector('textarea[data-composer="true"]') ||
          document.querySelector("textarea")) as HTMLTextAreaElement | null;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(prompt.length, prompt.length);
        }
      });
      toast.success(t("office_prompt_loaded"));
    },
    [setComposerDraft, t],
  );

  const activeDocType = activeOfficePath ? inferOfficeDocType(activeOfficePath) : null;
  const activeDocBadge = activeOfficePath ? inferOfficeBadge(activeOfficePath, realView) : "DOCX";
  const activeDocTitle =
    (realView &&
      (realView.kind === "docx" ||
        realView.kind === "pptx" ||
        realView.kind === "pdf" ||
        realView.kind === "xlsx") &&
      realView.title) ||
    activeOfficePath?.split("/").pop() ||
    "Document";

  const realSlideshowSlide =
    realView?.kind === "pptx"
      ? realView.slides[
          Math.min(
            Math.max(0, currentSlideIndex),
            Math.max(0, realView.slides.length - 1),
          )
        ]
      : undefined;

  const activeDocMeta = activeOfficePath
    ? documents.find((d) => d.path === activeOfficePath || d.relPath === activeOfficePath)
    : undefined;
  const activeDocBust = activeOfficePath
    ? (docVersions[`${activeWorkspace?.id ?? ""}:${activeOfficePath}`] ?? 0) +
      (activeDocMeta?.updatedAt ?? 0)
    : 0;

  const inlineFileUrl = activeOfficePath
    ? buildOfficeFileUrl(
        activeOfficePath,
        activeWorkspace?.id,
        {
          disposition: "inline",
          cacheBust: activeDocBust || undefined,
        },
        instanceToken,
      )
    : "";
  const downloadFileUrl = activeOfficePath
    ? buildOfficeFileUrl(
        activeOfficePath,
        activeWorkspace?.id,
        {
          download: true,
          cacheBust: activeDocBust || undefined,
        },
        instanceToken,
      )
    : "";

  // =========================================================================
  // EMPTY STATE & DOCUMENT HUB (When no active document is selected)
  // =========================================================================
  if (!activeOfficePath) {
    return (
      <div className="flex flex-col h-full bg-background select-none overflow-y-auto">
        <div className="p-6 max-w-2xl mx-auto w-full">
          {documents.length > 0 ? (
            <div className="space-y-6">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-brand/10 border border-brand/20 flex items-center justify-center text-brand shrink-0">
                    <LayoutGrid className="w-5 h-5" />
                  </div>
                  <div>
                    <h2 className="text-base font-semibold text-foreground">
                      Workspace Office Documents
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      Select a document to inspect or edit live with the AI agent.
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={loadingDocs}
                  onClick={() => void fetchDocuments()}
                  className="h-8 w-8 text-muted-foreground hover:text-foreground shrink-0"
                  title="Refresh Office documents"
                >
                  <RefreshCw className={cn("w-4 h-4", loadingDocs && "animate-spin")} />
                </Button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {documents.map((d) => (
                  <button
                    key={d.path}
                    type="button"
                    onClick={() => handleSelectDoc(d.path)}
                    className="p-3.5 rounded-xl border border-border/80 bg-card/60 hover:bg-accent/40 hover:border-brand/40 transition-all text-start group flex items-start gap-3 cursor-pointer shadow-xs"
                  >
                    <div className="p-2 rounded-lg bg-background border border-border/60 group-hover:scale-105 transition-transform shrink-0">
                      <OfficeDocTypeIcon type={d.type} className="w-4 h-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold text-foreground truncate group-hover:text-brand transition-colors">
                        {d.name}
                      </div>
                      <div className="text-[11px] text-muted-foreground truncate mt-0.5">
                        {d.relPath || d.path}
                      </div>
                      <div className="flex items-center gap-2 text-[10px] text-muted-foreground/80 mt-2 font-mono">
                        <span>{d.size ? `${Math.round(d.size / 1024)} KB` : "0 KB"}</span>
                        <span>•</span>
                        <span>{new Date(d.updatedAt).toLocaleDateString()}</span>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center text-center max-w-md mx-auto pt-12">
              <div className="w-14 h-14 rounded-2xl bg-brand/10 border border-brand/20 flex items-center justify-center text-brand mb-5 shadow-xs">
                <FileText className="w-7 h-7" />
              </div>
              <h2 className="text-base font-semibold tracking-tight text-foreground mb-2">
                Office Document Viewer
              </h2>
              <p className="text-xs text-muted-foreground leading-relaxed mb-5">
                No Office documents in this workspace yet — open or ask the agent to inspect/edit{" "}
                <code className="font-mono text-foreground">.docx</code>,{" "}
                <code className="font-mono text-foreground">.pptx</code>,{" "}
                <code className="font-mono text-foreground">.xlsx</code>,{" "}
                <code className="font-mono text-foreground">.csv</code>, or{" "}
                <code className="font-mono text-foreground">.pdf</code> files.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loadingDocs}
                onClick={() => void fetchDocuments()}
                className="h-8 text-xs gap-1.5"
              >
                <RefreshCw className={cn("w-3.5 h-3.5", loadingDocs && "animate-spin")} />
                <span>Scan workspace</span>
              </Button>
            </div>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // REAL FORMAT OFFICE VIEWER (Native .pdf, Word .docx, PowerPoint .pptx)
  // =========================================================================
  return (
    <div
      tabIndex={0}
      onKeyDown={handleViewerKeyDown}
      className="flex flex-col h-full bg-background border-s border-border select-none overflow-hidden focus:outline-none"
    >
      {/* Top Toolbar */}
      <div className="h-10 border-b border-border px-2.5 flex items-center justify-between gap-1.5 shrink-0 bg-card/50 backdrop-blur-sm">
        <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs font-medium gap-1.5 max-w-[220px] truncate hover:bg-accent/60 shrink-0"
              >
                <OfficeDocTypeIcon type={activeDocType ?? "document"} className="w-3.5 h-3.5" />
                <span className="truncate font-semibold">{activeDocTitle}</span>
                <ChevronDown className="w-3 h-3 opacity-50 shrink-0 ms-0.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-72">
              <div className="px-2 py-1.5 text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">
                Workspace Documents ({documents.length})
              </div>
              <DropdownMenuSeparator />
              {documents.map((d) => (
                <DropdownMenuItem
                  key={d.path}
                  onClick={() => handleSelectDoc(d.path)}
                  className="text-xs cursor-pointer flex items-center gap-2"
                >
                  <OfficeDocTypeIcon type={d.type} className="w-3.5 h-3.5" />
                  <span className="truncate font-medium flex-1">{d.name}</span>
                  {activeOfficePath === d.path && (
                    <Check className="w-3.5 h-3.5 text-brand shrink-0" />
                  )}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => setActiveOfficePath(null)}
                className="text-xs cursor-pointer flex items-center gap-2 text-muted-foreground"
              >
                <LayoutGrid className="w-3.5 h-3.5 shrink-0" />
                <span>All Workspace Documents</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Badge variant="outline" className="text-[9px] font-mono px-1.5 py-0 uppercase shrink-0 font-semibold">
            {activeDocBadge}
          </Badge>

          {activeWorkspace?.name && (
            <Badge
              variant="secondary"
              className="text-[9px] font-mono px-1.5 py-0 shrink-0 opacity-80 max-w-[110px] truncate"
              title={`Active Project: ${activeWorkspace.name}`}
            >
              {activeWorkspace.name}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {activeDocType === "pdf" && (
            <>
              <Button
                type="button"
                variant={showPdfExtractedText ? "secondary" : "ghost"}
                size="sm"
                onClick={() => setShowPdfExtractedText((v) => !v)}
                className="h-7 px-2 text-xs gap-1 text-muted-foreground hover:text-foreground"
                title="Toggle Extracted Text"
              >
                <AlignLeft className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Text</span>
              </Button>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => {
                      if (inlineFileUrl) {
                        window.open(inlineFileUrl, "_blank", "noopener,noreferrer");
                      }
                    }}
                    className="h-7 w-7 text-muted-foreground hover:text-foreground"
                    title="Open Externally"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">Open Externally</TooltipContent>
              </Tooltip>
            </>
          )}

          {realView?.kind === "docx" && (
            <div className="flex items-center gap-0.5 me-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={docxZoom <= 0.75}
                onClick={() => setDocxZoom((z) => Math.max(0.75, Math.round((z - 0.15) * 100) / 100))}
                className="h-7 w-7 text-muted-foreground hover:text-foreground"
                title="Zoom Out"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </Button>
              <span className="text-[10px] font-mono text-muted-foreground min-w-[34px] text-center">
                {Math.round(docxZoom * 100)}%
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={docxZoom >= 1.35}
                onClick={() => setDocxZoom((z) => Math.min(1.35, Math.round((z + 0.15) * 100) / 100))}
                className="h-7 w-7 text-muted-foreground hover:text-foreground"
                title="Zoom In"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </Button>
            </div>
          )}

          {realView?.kind === "pptx" && (
            <Button
              type="button"
              variant={showPptxNotes ? "secondary" : "ghost"}
              size="sm"
              onClick={() => setShowPptxNotes((v) => !v)}
              className="h-7 px-2 text-xs gap-1 text-muted-foreground hover:text-foreground"
              title="Toggle Speaker Notes"
            >
              <StickyNote className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Notes</span>
            </Button>
          )}

          {activeDocType === "presentation" && realSlidesLength > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setIsSlideshow(true)}
                  className="h-7 w-7 text-brand hover:bg-brand/10"
                >
                  <Play className="w-3.5 h-3.5 fill-brand/20" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t("start_slideshow")}</TooltipContent>
            </Tooltip>
          )}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => {
                  if (activeOfficePath) {
                    const cacheKey = `${activeWorkspace?.id ?? ""}:${activeOfficePath}`;
                    officeClientViewCache.delete(cacheKey);
                    setDocVersions((prev) => ({ ...prev, [cacheKey]: (prev[cacheKey] ?? 0) + 1 }));
                  }
                  setWatchNonce((n) => n + 1);
                }}
                className="h-7 w-7 text-muted-foreground hover:text-foreground"
                title="Reload Document"
              >
                <RefreshCw className={cn("w-3.5 h-3.5", loadingRealView && "animate-spin")} />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">Reload Document</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => handleTriggerPrompt(`In @${activeOfficePath}, please `)}
                className="h-7 w-7 text-muted-foreground hover:text-brand"
              >
                <Sparkles className="w-3.5 h-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t("ask_agent_refine")}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => {
                  if (downloadFileUrl) {
                    window.open(downloadFileUrl, "_blank", "noopener,noreferrer");
                  }
                }}
                className="h-7 w-7 text-muted-foreground hover:text-foreground"
                title={t("download_file")}
              >
                <Download className="w-3.5 h-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t("download_file")}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
        {activeDocType === "pdf" ? (
          <div className="flex-1 flex min-h-0 overflow-hidden">
            <div className="flex-1 min-w-0 min-h-0 bg-muted/30 flex flex-col">
              <iframe
                data-testid="real-pdf-frame"
                title={activeDocTitle}
                src={inlineFileUrl}
                className="w-full flex-1 border-0 bg-white"
              >
                <p className="p-4 text-xs text-muted-foreground">
                  Inline PDF preview is unavailable in this environment.
                </p>
              </iframe>
              <div className="border-t border-border/60 bg-card/60 px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] text-muted-foreground shrink-0">
                <span>If the inline PDF preview appears blank, open it externally or download.</span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-6 px-2 text-[11px] gap-1"
                    onClick={() => {
                      if (inlineFileUrl) {
                        window.open(inlineFileUrl, "_blank", "noopener,noreferrer");
                      }
                    }}
                  >
                    <ExternalLink className="w-3 h-3" /> Open Externally
                  </Button>
                </div>
              </div>
            </div>
            {showPdfExtractedText && (
              <div className="w-80 border-s border-border bg-card/60 flex flex-col shrink-0 min-h-0">
                <div className="px-3 py-2 border-b border-border/60 flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Extracted PDF Text
                  </span>
                  {realView?.kind === "pdf" &&
                    (realView.pages?.length ? (
                      <Badge variant="outline" className="text-[10px] font-mono">
                        {realView.pages.length} {realView.pages.length === 1 ? "page" : "pages"}
                      </Badge>
                    ) : realView.pageCountHint ? (
                      <Badge variant="outline" className="text-[10px] font-mono">
                        ~{realView.pageCountHint} pages
                      </Badge>
                    ) : null)}
                </div>
                <div className="flex-1 overflow-y-auto p-3 text-xs whitespace-pre-wrap text-foreground/90 select-text font-mono leading-relaxed space-y-3">
                  {realView?.kind === "pdf" && realView.pages && realView.pages.length > 0 ? (
                    realView.pages.map((p) => (
                      <div key={p.pageNumber} className="space-y-1">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground border-b border-border/50 pb-0.5">
                          Page {p.pageNumber}
                        </div>
                        <div>{p.text || "(no text on page)"}</div>
                      </div>
                    ))
                  ) : (
                    (realView?.kind === "pdf" ? realView.extractedText : undefined) ||
                    fallbackText ||
                    "No extractable text found in this PDF."
                  )}
                </div>
              </div>
            )}
          </div>
        ) : loadingRealView && !realView ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <RefreshCw className="w-4 h-4 animate-spin" />
            <span>Loading real document format...</span>
          </div>
        ) : realView?.kind === "docx" ? (
          <RealDocxViewer key={activeOfficePath} view={realView} zoom={docxZoom} />
        ) : realView?.kind === "pptx" ? (
          <RealPptxViewer
            key={activeOfficePath}
            view={realView}
            slideIndex={currentSlideIndex}
            onSelectSlide={setCurrentSlideIndex}
            showNotes={showPptxNotes}
          />
        ) : realView?.kind === "xlsx" ? (
          <RealXlsxViewer
            key={activeOfficePath}
            view={realView}
            onRequestSheetWindow={handleRequestSheetWindow}
            loadingSheetWindow={loadingSheetWindow}
          />
        ) : realView?.kind === "error" ? (
          <div className="flex-1 overflow-y-auto p-6 flex flex-col items-center justify-center gap-4">
            <div className="max-w-lg w-full rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 space-y-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-amber-600 dark:text-amber-300">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>Could not parse {realView.fileType.toUpperCase()} layout</span>
              </div>
              <p className="text-xs text-muted-foreground">{realView.error}</p>
              {realView.extractedText && (
                <pre className="mt-2 max-h-64 overflow-y-auto rounded-md border border-border bg-background/80 p-3 text-xs whitespace-pre-wrap select-text">
                  {realView.extractedText}
                </pre>
              )}
            </div>
          </div>
        ) : null}
      </div>

      {/* Fullscreen Slideshow Overlay for Real PPTX Slides */}
      <AnimatePresence>
        {isSlideshow && realSlideshowSlide && realView?.kind === "pptx" && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/95 flex flex-col justify-between p-6 select-none"
          >
            <div className="flex items-center justify-between text-white/80">
              <span className="text-sm font-semibold truncate max-w-md">{activeDocTitle}</span>
              <div className="flex items-center gap-3">
                <span className="text-xs font-mono">
                  {currentSlideIndex + 1} / {realView.slides.length}
                </span>
                <Button
                  size="icon"
                  variant="ghost"
                  onClick={() => setIsSlideshow(false)}
                  className="h-7 w-7 text-white hover:bg-white/10"
                >
                  <Minimize2 className="w-4 h-4" />
                </Button>
              </div>
            </div>

            <div className="flex-1 flex items-center justify-center p-4">
              <RealPptxSlideStage
                slide={realSlideshowSlide}
                slideWidthPx={realView.slideWidthPx}
                slideHeightPx={realView.slideHeightPx}
                scale={
                  typeof window !== "undefined"
                    ? Math.min(
                        (window.innerWidth - 96) / realView.slideWidthPx,
                        (window.innerHeight - 150) / realView.slideHeightPx,
                        1.4,
                      )
                    : 0.75
                }
              />
            </div>

            <div className="flex items-center justify-center gap-4 text-white">
              <Button
                size="sm"
                variant="ghost"
                disabled={currentSlideIndex <= 0}
                onClick={() => setCurrentSlideIndex((c) => Math.max(0, c - 1))}
                className="text-white hover:bg-white/10 h-8 px-2"
              >
                <ChevronLeft className="w-4 h-4 me-1" /> Prev
              </Button>
              <span className="text-xs text-white/70">Space / Arrow keys to navigate • Esc to exit</span>
              <Button
                size="sm"
                variant="ghost"
                disabled={currentSlideIndex >= Math.max(1, realSlidesLength) - 1}
                onClick={() =>
                  setCurrentSlideIndex((c) => Math.min(Math.max(1, realSlidesLength) - 1, c + 1))
                }
                className="text-white hover:bg-white/10 h-8 px-2"
              >
                Next <ChevronRight className="w-4 h-4 ms-1" />
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
