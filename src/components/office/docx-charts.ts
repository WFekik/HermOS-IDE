import JSZip from "jszip";
import { parseDocx } from "@eigenpal/docx-editor-core";
import { parseChartColorStyleXmlText, parseDrawingChartXmlText } from "@/lib/office/chart-xml";
import { parseThemeColorsXml } from "@/lib/office/xml-core";
import type { OfficeChartModel } from "@/lib/office/chart-model";
import { renderOfficeChartSvg } from "@/components/office/office-chart-svg";

const EMU_PER_PIXEL = 9525;

export interface PreparedDocxDocument {
  document: Awaited<ReturnType<typeof parseDocx>>;
  restoreOnSave: ((saved: ArrayBuffer) => Promise<ArrayBuffer>) | null;
  rerenderChartSrc: ((docPrId: string, widthPx: number, heightPx: number) => string | null) | null;
  chartCount: number;
}

interface ChartDrawingEntry {
  docPrId: string;
  markerSrc: string;
  markerSvg: string;
  markerSvgs: Set<string>;
  originalDrawingXml: string;
  widthPx: number;
  heightPx: number;
  fontFamily?: string;
  model: OfficeChartModel;
}

interface DrawingSpan {
  start: number;
  end: number;
  xml: string;
}

function scanDrawings(xml: string): DrawingSpan[] {
  const spans: DrawingSpan[] = [];
  const tagRe = /<(\/?)(?:[A-Za-z_][\w.-]*:)?drawing\b[^>]*(\/?)>/g;
  let depth = 0;
  let start = -1;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml)) !== null) {
    const closing = match[1] === "/";
    const selfClosing = match[2] === "/";
    if (closing) {
      if (depth > 0) depth--;
      if (depth === 0 && start >= 0) {
        spans.push({ start, end: tagRe.lastIndex, xml: xml.slice(start, tagRe.lastIndex) });
        start = -1;
      }
    } else if (!selfClosing) {
      if (depth === 0) start = match.index;
      depth++;
    }
  }
  return spans;
}

function hasChartReference(xml: string): boolean {
  return /<(?:[A-Za-z_][\w.-]*:)?chart(?=[\s/>])[^>]*\/?>/.test(xml);
}

function extractDocPrId(xml: string): string | null {
  const tag = xml.match(/<(?:[A-Za-z_][\w.-]*:)?docPr\b[^>]*>/);
  if (!tag) return null;
  const id = tag[0].match(/\bid="([^"]+)"/);
  return id ? id[1] : null;
}

function extractExtentPx(xml: string): { width: number; height: number } | null {
  const tag = xml.match(/<(?:[A-Za-z_][\w.-]*:)?extent\b[^>]*>/);
  if (!tag) return null;
  const cx = Number(tag[0].match(/\bcx="(\d+)"/)?.[1] ?? "");
  const cy = Number(tag[0].match(/\bcy="(\d+)"/)?.[1] ?? "");
  if (!(cx > 0) || !(cy > 0)) return null;
  return {
    width: Math.max(60, Math.round(cx / EMU_PER_PIXEL)),
    height: Math.max(60, Math.round(cy / EMU_PER_PIXEL)),
  };
}

export interface EmbeddedChartSrcInfo {
  docPrId: string;
  width: number;
  height: number;
}

export function extractChartInfoFromSrc(src: string): EmbeddedChartSrcInfo | null {
  if (!src.startsWith("data:image/svg+xml;base64,")) return null;
  try {
    const decoded = atob(src.slice("data:image/svg+xml;base64,".length));
    const match = decoded.match(/<!--hermos-chart:([A-Za-z0-9_-]+)-->/);
    if (!match) return null;
    const vb = decoded.match(/\bviewBox="0\s+0\s+([\d.]+)\s+([\d.]+)"/);
    return {
      docPrId: match[1],
      width: vb ? Math.round(Number(vb[1])) : 0,
      height: vb ? Math.round(Number(vb[2])) : 0,
    };
  } catch {
    return null;
  }
}

/**
 * Copies updated `<wp:extent cx="..." cy="..."/>` dimensions from Eigenpal's saved
 * drawing XML into the restored native Word chart drawing XML so chart resizes persist.
 */
export function applySavedExtentToDrawingXml(
  originalDrawingXml: string,
  savedDrawingXml: string,
): string {
  const savedExtent = savedDrawingXml.match(/<(?:[A-Za-z_][\w.-]*:)?extent\b[^>]*>/);
  if (!savedExtent) return originalDrawingXml;
  const cx = savedExtent[0].match(/\bcx="(\d+)"/)?.[1];
  const cy = savedExtent[0].match(/\bcy="(\d+)"/)?.[1];
  if (!cx || !cy || Number(cx) <= 0 || Number(cy) <= 0) return originalDrawingXml;

  const patchSizeAttrs = (tag: string): string =>
    tag.replace(/\bcx="\d+"/, `cx="${cx}"`).replace(/\bcy="\d+"/, `cy="${cy}"`);

  let next = originalDrawingXml.replace(
    /<(?:[A-Za-z_][\w.-]*:)?extent\b[^>]*>/,
    patchSizeAttrs,
  );
  // Also sync graphic/shape transform `<a:ext cx cy>` inside `<a:xfrm>` when present.
  next = next.replace(
    /(<(?:[A-Za-z_][\w.-]*:)?xfrm\b[^>]*>[\s\S]*?)(<(?:[A-Za-z_][\w.-]*:)?ext\b[^>]*\bcx="\d+"[^>]*\bcy="\d+"[^>]*>)/,
    (_, prefix: string, extTag: string) => `${prefix}${patchSizeAttrs(extTag)}`,
  );
  return next;
}

function extractChartRelId(xml: string): string | null {
  const chartTag = xml.match(/<(?:[A-Za-z_][\w.-]*:)?chart(?=[\s/>])[^>]*>/);
  if (!chartTag) return null;
  const relId =
    chartTag[0].match(/\br:id="([^"]+)"/) ?? chartTag[0].match(/\bid="([^"]+)"/);
  return relId ? relId[1] : null;
}

function parseRelationshipElements(relsXml: string): Array<{
  raw: string;
  id?: string;
  type?: string;
  target?: string;
}> {
  const out: Array<{ raw: string; id?: string; type?: string; target?: string }> = [];
  const relRe = /<Relationship\b[^>]*\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = relRe.exec(relsXml)) !== null) {
    const raw = match[0];
    out.push({
      raw,
      id: raw.match(/\bId="([^"]+)"/)?.[1],
      type: raw.match(/\bType="([^"]+)"/)?.[1],
      target: raw.match(/\bTarget="([^"]+)"/)?.[1],
    });
  }
  return out;
}

function parseRelationshipTargets(relsXml: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rel of parseRelationshipElements(relsXml)) {
    if (rel.id && rel.target) map.set(rel.id, rel.target);
  }
  return map;
}

async function readZipText(zip: JSZip, path: string): Promise<string | null> {
  const entry = zip.file(path);
  if (!entry) return null;
  try {
    return await entry.async("text");
  } catch {
    return null;
  }
}

function extractRootNamespaces(xml: string): Map<string, string> {
  const namespaces = new Map<string, string>();
  const rootTag = xml.match(/<[A-Za-z_][\w.-]*:document\b[^>]*>/)?.[0];
  if (!rootTag) return namespaces;
  const re = /\bxmlns:([A-Za-z_][\w.-]*)="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rootTag)) !== null) {
    namespaces.set(match[1], match[2]);
  }
  return namespaces;
}

function collectUsedPrefixes(xml: string): Set<string> {
  const prefixes = new Set<string>();
  for (const m of xml.matchAll(/<\/?([A-Za-z_][\w.-]*):[A-Za-z_]/g)) {
    prefixes.add(m[1]);
  }
  for (const m of xml.matchAll(/\s([A-Za-z_][\w.-]*):[A-Za-z_][\w.-]*\s*=/g)) {
    prefixes.add(m[1]);
  }
  return prefixes;
}

function ensureDrawingNamespaces(
  documentXml: string,
  entries: Map<string, ChartDrawingEntry>,
  originalNamespaces: Map<string, string>,
): string {
  const rootMatch = documentXml.match(/<[A-Za-z_][\w.-]*:document\b[^>]*>/);
  if (!rootMatch || rootMatch.index === undefined) return documentXml;
  const rootTag = rootMatch[0];
  const declared = new Set<string>();
  for (const m of rootTag.matchAll(/\bxmlns:([A-Za-z_][\w.-]*)="/g)) {
    declared.add(m[1]);
  }
  const needed = new Set<string>();
  for (const entry of entries.values()) {
    for (const prefix of collectUsedPrefixes(entry.originalDrawingXml)) {
      if (!declared.has(prefix)) needed.add(prefix);
    }
  }
  if (needed.size === 0) return documentXml;
  let additions = "";
  for (const prefix of needed) {
    const uri = originalNamespaces.get(prefix);
    if (uri) additions += ` xmlns:${prefix}="${uri.replace(/"/g, "&quot;")}"`;
  }
  if (!additions) return documentXml;
  const replacement = `${rootTag.slice(0, -1)}${additions}>`;
  return (
    documentXml.slice(0, rootMatch.index) +
    replacement +
    documentXml.slice(rootMatch.index + rootTag.length)
  );
}

function resolveZipPath(ownerPart: string, target: string): string {
  const cleaned = target.replace(/\\/g, "/");
  if (cleaned.startsWith("/")) return cleaned.slice(1);
  const ownerDir = ownerPart.includes("/")
    ? ownerPart.slice(0, ownerPart.lastIndexOf("/"))
    : "";
  const parts = (ownerDir ? `${ownerDir}/` : "").concat(cleaned).split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return resolved.join("/");
}

function walkDocumentNodes(root: unknown, visit: (node: Record<string, unknown>) => void): void {
  const seen = new WeakSet<object>();
  const walk = (value: unknown) => {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    const node = value as Record<string, unknown>;
    visit(node);
    for (const child of Object.values(node)) {
      if (child && typeof child === "object") walk(child);
    }
  };
  walk(root);
}

function hasCandidateChartDrawings(document: Awaited<ReturnType<typeof parseDocx>>): boolean {
  let found = false;
  walkDocumentNodes(document.package.document, (node) => {
    if (found || node.type !== "drawing") return;
    const image = node.image;
    if (!image || typeof image !== "object") return;
    const img = image as Record<string, unknown>;
    if (img.type === "image" && (!img.rId || !img.src)) found = true;
  });
  return found;
}

function patchDrawingNodes(
  document: Awaited<ReturnType<typeof parseDocx>>,
  entries: Map<string, ChartDrawingEntry>,
): number {
  let patched = 0;
  walkDocumentNodes(document.package.document, (node) => {
    if (node.type !== "drawing") return;
    const image = node.image;
    if (!image || typeof image !== "object") return;
    const img = image as Record<string, unknown>;
    if (img.type !== "image") return;
    const rawId = img.id;
    const id = typeof rawId === "string" ? rawId : typeof rawId === "number" ? String(rawId) : "";
    const entry = entries.get(id);
    if (!entry) return;
    img.src = entry.markerSrc;
    img.mimeType = "image/svg+xml";
    img.filename = `chart-${id}.svg`;
    img.rId = "";
    patched++;
  });
  return patched;
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function buildChartMarker(
  docPrId: string,
  width: number,
  height: number,
  model: OfficeChartModel,
  fontFamily?: string,
): {
  markerSvg: string;
  markerSrc: string;
} {
  const safeId = docPrId.replace(/[^A-Za-z0-9_-]/g, "");
  const rendered = renderOfficeChartSvg(model, {
    width,
    height,
    showTitle: true,
    background: model.chartBg || "#FFFFFF",
    showChartBorder: true,
    fontFamily: model.defaultFontFamily || fontFamily,
  });
  const markerSvg = rendered.replace("</svg>", `<!--hermos-chart:${safeId}--></svg>`);
  return {
    markerSvg,
    markerSrc: `data:image/svg+xml;base64,${encodeBase64Utf8(markerSvg)}`,
  };
}

async function buildChartEntries(
  zip: JSZip,
  documentXml: string,
  relsXml: string,
): Promise<Map<string, ChartDrawingEntry>> {
  const entries = new Map<string, ChartDrawingEntry>();
  const rels = parseRelationshipTargets(relsXml);
  const themePath = Object.keys(zip.files).find((name) =>
    /^word\/theme\/[^/]+\.xml$/i.test(name),
  );
  const candidates = scanDrawings(documentXml)
    .map((span) => {
      if (!hasChartReference(span.xml)) return null;
      const docPrId = extractDocPrId(span.xml);
      const chartRelId = extractChartRelId(span.xml);
      if (!docPrId || !chartRelId) return null;
      const target = rels.get(chartRelId);
      if (!target) return null;
      return {
        span,
        docPrId,
        chartPath: resolveZipPath("word/document.xml", target),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  if (candidates.length === 0) return entries;

  const chartRelsPath = (chartPath: string) => {
    const slash = chartPath.lastIndexOf("/");
    const dir = slash >= 0 ? chartPath.slice(0, slash) : "";
    const file = slash >= 0 ? chartPath.slice(slash + 1) : chartPath;
    return dir ? `${dir}/_rels/${file}.rels` : `_rels/${file}.rels`;
  };

  const [themeXml, chartXmlList, chartRelsList] = await Promise.all([
    themePath ? readZipText(zip, themePath) : Promise.resolve(null),
    Promise.all(candidates.map((c) => readZipText(zip, c.chartPath))),
    Promise.all(candidates.map((c) => readZipText(zip, chartRelsPath(c.chartPath)))),
  ]);
  const theme = parseThemeColorsXml(themeXml);
  const themeColors = theme.colors;
  const themeFontFamily = theme.minorFont
    ? `${theme.minorFont}, Calibri, Segoe UI, Arial, sans-serif`
    : undefined;

  const colorStyleXmlList = await Promise.all(
    candidates.map((c, i) => {
      const relsText = chartRelsList[i];
      if (!relsText) return Promise.resolve(null);
      const colorRel = parseRelationshipElements(relsText).find(
        (rel) => rel.target && /chartColorStyle$/i.test(rel.type ?? ""),
      );
      if (!colorRel?.target) return Promise.resolve(null);
      return readZipText(zip, resolveZipPath(c.chartPath, colorRel.target));
    }),
  );

  for (let i = 0; i < candidates.length; i++) {
    const { span, docPrId } = candidates[i];
    const chartXml = chartXmlList[i];
    if (!chartXml) continue;
    const chartColorPalette = parseChartColorStyleXmlText(colorStyleXmlList[i], themeColors);
    const model = parseDrawingChartXmlText(chartXml, themeColors, { chartColorPalette });
    if (!model) continue;
    const extent = extractExtentPx(span.xml) ?? { width: 360, height: 240 };
    const { markerSvg, markerSrc } = buildChartMarker(
      docPrId,
      extent.width,
      extent.height,
      model,
      themeFontFamily,
    );
    entries.set(docPrId, {
      docPrId,
      markerSrc,
      markerSvg,
      markerSvgs: new Set([markerSvg]),
      originalDrawingXml: span.xml,
      widthPx: extent.width,
      heightPx: extent.height,
      fontFamily: themeFontFamily,
      model,
    });
  }
  return entries;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function relIdUsedInXml(xml: string, relId: string): boolean {
  return new RegExp(
    `(?:\\br:(?:id|embed|link)="|\\bo:relid=")${escapeRegExp(relId)}"`,
  ).test(xml);
}

async function restoreChartDrawingsOnSave(
  saved: ArrayBuffer,
  entries: Map<string, ChartDrawingEntry>,
  originalNamespaces: Map<string, string>,
): Promise<ArrayBuffer> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(saved);
  } catch {
    return saved;
  }
  const docEntry = zip.file("word/document.xml");
  if (!docEntry) return saved;
  let docXml = await docEntry.async("text");
  const relsPath = "word/_rels/document.xml.rels";
  const relsEntry = zip.file(relsPath);
  let relsXml = relsEntry ? await relsEntry.async("text") : "";

  const artificialEmbeds = new Set<string>();
  const replacements: Array<{ start: number; end: number; xml: string }> = [];
  for (const span of scanDrawings(docXml)) {
    const docPrId = extractDocPrId(span.xml);
    if (!docPrId) continue;
    const entry = entries.get(docPrId);
    if (!entry) continue;
    if (span.xml === entry.originalDrawingXml || hasChartReference(span.xml)) continue;
    for (const m of span.xml.matchAll(/\br:embed="([^"]+)"/g)) {
      artificialEmbeds.add(m[1]);
    }
    replacements.push({
      start: span.start,
      end: span.end,
      xml: applySavedExtentToDrawingXml(entry.originalDrawingXml, span.xml),
    });
  }

  let restoredXml = "";
  let cursor = 0;
  for (const replacement of replacements) {
    restoredXml += docXml.slice(cursor, replacement.start) + replacement.xml;
    cursor = replacement.end;
  }
  restoredXml += docXml.slice(cursor);
  const nextDocXml = ensureDrawingNamespaces(restoredXml, entries, originalNamespaces);
  if (nextDocXml !== docXml) {
    docXml = nextDocXml;
    zip.file("word/document.xml", docXml);
  }

  const markerSvgs = new Set<string>();
  for (const entry of entries.values()) {
    for (const svg of entry.markerSvgs) markerSvgs.add(svg);
  }
  const removedTargets = new Set<string>();
  if (relsXml) {
    let relsChanged = false;
    for (const rel of parseRelationshipElements(relsXml)) {
      if (!rel.id) continue;
      if (relIdUsedInXml(docXml, rel.id)) continue;
      let remove = artificialEmbeds.has(rel.id);
      let targetPath: string | null = null;
      if (rel.target) {
        targetPath = resolveZipPath("word/document.xml", rel.target);
        if (!remove && rel.type?.endsWith("/image") && targetPath.toLowerCase().endsWith(".svg")) {
          const content = await readZipText(zip, targetPath);
          if (content !== null && markerSvgs.has(content)) remove = true;
        }
      }
      if (!remove) continue;
      relsXml = relsXml.replace(rel.raw, "");
      relsChanged = true;
      if (targetPath) removedTargets.add(targetPath);
    }
    if (relsChanged) zip.file(relsPath, relsXml);
  }

  if (removedTargets.size > 0) {
    const relsFiles = Object.keys(zip.files).filter((fileName) =>
      /\/_rels\/[^/]+\.rels$/i.test(fileName),
    );
    const relsTexts = await Promise.all(
      relsFiles.map(async (fileName) => ({
        fileName,
        text: await readZipText(zip, fileName),
      })),
    );
    const referencedTargets = new Set<string>();
    for (const { fileName, text } of relsTexts) {
      if (!text) continue;
      const baseDir = fileName.slice(0, fileName.lastIndexOf("/_rels/"));
      const ownerPart = fileName.slice(
        fileName.indexOf("/_rels/") + "/_rels/".length,
        -".rels".length,
      );
      const ownerPath = baseDir ? `${baseDir}/${ownerPart}` : ownerPart;
      for (const rel of parseRelationshipElements(text)) {
        if (rel.target) referencedTargets.add(resolveZipPath(ownerPath, rel.target));
      }
    }
    for (const targetPath of removedTargets) {
      if (!referencedTargets.has(targetPath)) zip.remove(targetPath);
    }
  }

  const removedSvg = [...removedTargets].some((target) => target.toLowerCase().endsWith(".svg"));
  if (removedSvg) {
    const hasSvgLeft = Object.keys(zip.files).some(
      (name) => !zip.files[name].dir && name.toLowerCase().endsWith(".svg"),
    );
    if (!hasSvgLeft) {
      const ctEntry = zip.file("[Content_Types].xml");
      if (ctEntry) {
        const ctXml = await ctEntry.async("text");
        const nextCtXml = ctXml.replace(
          /\s*<Default\b[^>]*\bExtension="svg"[^>]*\/>/gi,
          "",
        );
        if (nextCtXml !== ctXml) zip.file("[Content_Types].xml", nextCtXml);
      }
    }
  }

  try {
    return await zip.generateAsync({
      type: "arraybuffer",
      compression: "DEFLATE",
      compressionOptions: { level: 6 },
    });
  } catch {
    return saved;
  }
}

export async function prepareDocxDocument(buffer: ArrayBuffer): Promise<PreparedDocxDocument> {
  const document = await parseDocx(buffer, { preloadFonts: false });
  if (!hasCandidateChartDrawings(document)) {
    return { document, restoreOnSave: null, rerenderChartSrc: null, chartCount: 0 };
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    return { document, restoreOnSave: null, rerenderChartSrc: null, chartCount: 0 };
  }
  const documentXml = await readZipText(zip, "word/document.xml");
  const relsXml = (await readZipText(zip, "word/_rels/document.xml.rels")) ?? "";
  if (!documentXml) {
    return { document, restoreOnSave: null, rerenderChartSrc: null, chartCount: 0 };
  }

  let entries: Map<string, ChartDrawingEntry>;
  try {
    entries = await buildChartEntries(zip, documentXml, relsXml);
  } catch {
    return { document, restoreOnSave: null, rerenderChartSrc: null, chartCount: 0 };
  }
  const patched = patchDrawingNodes(document, entries);
  if (patched === 0 || entries.size === 0) {
    return { document, restoreOnSave: null, rerenderChartSrc: null, chartCount: 0 };
  }

  const originalNamespaces = extractRootNamespaces(documentXml);
  const rerenderChartSrc = (docPrId: string, widthPx: number, heightPx: number): string | null => {
    const entry = entries.get(docPrId);
    if (!entry) return null;
    const w = Math.max(60, Math.min(2000, Math.round(widthPx)));
    const h = Math.max(60, Math.min(2000, Math.round(heightPx)));
    const { markerSvg, markerSrc } = buildChartMarker(docPrId, w, h, entry.model, entry.fontFamily);
    if (entry.markerSvgs.size < 24) entry.markerSvgs.add(markerSvg);
    return markerSrc;
  };
  return {
    document,
    restoreOnSave: (saved: ArrayBuffer) =>
      restoreChartDrawingsOnSave(saved, entries, originalNamespaces).catch(() => saved),
    rerenderChartSrc,
    chartCount: patched,
  };
}
