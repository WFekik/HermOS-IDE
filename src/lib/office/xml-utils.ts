import path from "path";
import fs from "fs/promises";
import AdmZip from "adm-zip";
import {
  DEFAULT_THEME_COLORS,
  attrVal,
  childElements,
  collectDescendants,
  decodeXmlEntities,
  escapeXmlText,
  findBalancedElementSpans,
  firstChild,
  normalizeHex6,
  numAttr,
  parseXml,
  parseThemeColorsXml,
  type ParsedTheme,
  type XmlNode,
} from "./xml-core";
import {
  parseDrawingChartXmlText,
  type ParsedDrawingChart,
  type ParsedDrawingChartSeries,
} from "./chart-xml";

export * from "./xml-core";
export type { ParsedDrawingChart, ParsedDrawingChartSeries } from "./chart-xml";

export const MAX_XML_ENTRY_BYTES = 10 * 1024 * 1024;
export const MAX_MEDIA_ENTRY_BYTES = 8 * 1024 * 1024;
export const MAX_MEDIA_COUNT = 100;
export const MAX_MEDIA_TOTAL_BYTES = 24 * 1024 * 1024;

export const SAFE_IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
};

export interface RelEntry {
  id: string;
  type: string;
  target: string;
  external: boolean;
}

export interface MediaLoaderState {
  cache: Map<string, string>;
  count: number;
  totalBytes: number;
}

function decodeXmlBuffer(data: Buffer): string {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    return data.subarray(2).toString("utf16le");
  }
  const text = data.toString("utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function readZipEntryText(
  zip: AdmZip,
  entryPath: string,
  maxBytes = MAX_XML_ENTRY_BYTES,
): string | null {
  const normalized = entryPath.replace(/^\/+/, "");
  const entry = zip.getEntry(normalized);
  if (!entry || entry.isDirectory) return null;
  if (entry.header.size > maxBytes) return null;
  const data = entry.getData();
  if (data.length > maxBytes) return null;
  return decodeXmlBuffer(data);
}

export function resolveZipTarget(basePartPath: string, target: string): string | null {
  if (!target || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return null;
  const cleanTarget = target.replace(/\\/g, "/");
  if (cleanTarget.startsWith("/")) {
    const normAbs = path.posix.normalize(cleanTarget.slice(1));
    if (normAbs.startsWith("..")) return null;
    return normAbs;
  }
  const baseDir = path.posix.dirname(basePartPath);
  const joined = baseDir === "." ? cleanTarget : path.posix.join(baseDir, cleanTarget);
  const norm = path.posix.normalize(joined);
  if (norm.startsWith("..")) return null;
  return norm;
}

export function sanitizeExternalHref(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === "https:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "mailto:"
    ) {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function parseRelationships(zip: AdmZip, relsPath: string): Map<string, RelEntry> {
  const map = new Map<string, RelEntry>();
  const xml = readZipEntryText(zip, relsPath);
  if (!xml) return map;
  const doc = parseXml(xml);
  if (!doc) return map;
  for (const rel of childElements(doc, "Relationship")) {
    const id = rel.attrs.Id;
    const target = rel.attrs.Target || "";
    const type = rel.attrs.Type || "";
    const external = (rel.attrs.TargetMode || "").toLowerCase() === "external";
    if (id) {
      map.set(id, { id, type, target, external });
    }
  }
  return map;
}

export function loadSafeMediaDataUri(
  zip: AdmZip,
  archivePath: string,
  state: MediaLoaderState,
): string | null {
  const normalized = archivePath.replace(/^\/+/, "");
  if (state.cache.has(normalized)) return state.cache.get(normalized)!;
  if (state.count >= MAX_MEDIA_COUNT || state.totalBytes >= MAX_MEDIA_TOTAL_BYTES) return null;

  const ext = path.posix.extname(normalized).toLowerCase();
  const mime = SAFE_IMAGE_MIME[ext];
  // Block SVG and unsupported vector/scriptable formats explicitly.
  if (!mime) return null;

  const entry = zip.getEntry(normalized);
  if (!entry || entry.isDirectory || entry.header.size > MAX_MEDIA_ENTRY_BYTES) {
    return null;
  }
  if (state.totalBytes + entry.header.size > MAX_MEDIA_TOTAL_BYTES) return null;
  const buf = entry.getData();
  if (buf.length > MAX_MEDIA_ENTRY_BYTES || state.totalBytes + buf.length > MAX_MEDIA_TOTAL_BYTES) {
    return null;
  }

  const dataUri = `data:${mime};base64,${buf.toString("base64")}`;
  state.cache.set(normalized, dataUri);
  state.count++;
  state.totalBytes += buf.length;
  return dataUri;
}

export function parseThemeColors(zip: AdmZip, themePath: string): ParsedTheme {
  return parseThemeColorsXml(readZipEntryText(zip, themePath));
}

export function parseCoreProps(zip: AdmZip): { title?: string; author?: string } {
  const xml = readZipEntryText(zip, "docProps/core.xml");
  if (!xml) return {};
  const doc = parseXml(xml);
  if (!doc) return {};
  const title = collectDescendants(doc, "title")[0]?.text.trim() || undefined;
  const creator = collectDescendants(doc, "creator")[0]?.text.trim() || undefined;
  return { title, author: creator };
}

export function ensureContentTypesOverride(
  zip: AdmZip,
  partName: string,
  contentType: string,
): void {
  const entry = zip.getEntry("[Content_Types].xml");
  if (!entry) return;
  let xml = entry.getData().toString("utf8");
  const normalizedPart = partName.startsWith("/") ? partName : `/${partName}`;
  if (xml.includes(`PartName="${normalizedPart}"`)) return;
  const closeIdx = xml.lastIndexOf("</Types>");
  if (closeIdx < 0) return;
  const overrideTag = `<Override PartName="${escapeXmlText(normalizedPart)}" ContentType="${escapeXmlText(contentType)}"/>`;
  xml = xml.slice(0, closeIdx) + overrideTag + xml.slice(closeIdx);
  zip.updateFile("[Content_Types].xml", Buffer.from(xml, "utf8"));
}

export function ensureContentTypesDefault(
  zip: AdmZip,
  extension: string,
  contentType: string,
): void {
  const entry = zip.getEntry("[Content_Types].xml");
  if (!entry) return;
  let xml = entry.getData().toString("utf8");
  const extClean = extension.replace(/^\./, "").toLowerCase();
  const re = new RegExp(`<Default\\b[^>]*\\bExtension="${extClean}"`, "i");
  if (re.test(xml)) return;
  const closeIdx = xml.lastIndexOf("</Types>");
  if (closeIdx < 0) return;
  const tag = `<Default Extension="${escapeXmlText(extClean)}" ContentType="${escapeXmlText(contentType)}"/>`;
  xml = xml.slice(0, closeIdx) + tag + xml.slice(closeIdx);
  zip.updateFile("[Content_Types].xml", Buffer.from(xml, "utf8"));
}

export function nextUniqueRelId(relsXml: string): string {
  const ids = new Set<number>();
  const re = /\bId="rId(\d+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(relsXml)) !== null) {
    ids.add(Number(m[1]));
  }
  let n = 1;
  while (ids.has(n)) n++;
  return `rId${n}`;
}

export function upsertRelationship(
  relsXml: string,
  typeUri: string,
  target: string,
  targetMode?: "External" | "Internal",
): { xml: string; rId: string } {
  const rId = nextUniqueRelId(relsXml);
  const modeAttr = targetMode === "External" ? ` TargetMode="External"` : "";
  const tag = `<Relationship Id="${rId}" Type="${escapeXmlText(typeUri)}" Target="${escapeXmlText(target)}"${modeAttr}/>`;
  const closeIdx = relsXml.lastIndexOf("</Relationships>");
  if (closeIdx < 0) {
    return {
      xml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${tag}</Relationships>`,
      rId,
    };
  }
  return {
    xml: relsXml.slice(0, closeIdx) + tag + relsXml.slice(closeIdx),
    rId,
  };
}

export function readZipEntryTextStrict(
  zip: AdmZip,
  entryPath: string,
  maxBytes = MAX_XML_ENTRY_BYTES,
): string | null {
  const normalized = entryPath.replace(/^\/+/, "");
  const entry = zip.getEntry(normalized);
  if (!entry || entry.isDirectory) return null;
  if (entry.header.size > maxBytes) {
    throw new Error(`Invalid OOXML file: ${normalized} exceeds maximum supported size.`);
  }
  const data = entry.getData();
  if (data.length > maxBytes) {
    throw new Error(`Invalid OOXML file: ${normalized} exceeds maximum supported size.`);
  }
  return decodeXmlBuffer(data);
}

/**
 * Replaces or inserts a child element inside `<containerTag>...</containerTag>`,
 * creating `<containerTag>` right after the parent's opening tag if absent.
 */
export function upsertXmlChild(
  parentXml: string,
  containerTag: string,
  childTag: string,
  newChildXml: string,
): string {
  const spans = findBalancedElementSpans(parentXml, containerTag);
  if (spans.length === 0) {
    const gt = parentXml.indexOf(">");
    if (gt < 0) return parentXml;
    return (
      parentXml.slice(0, gt + 1) +
      `<${containerTag}>${newChildXml}</${containerTag}>` +
      parentXml.slice(gt + 1)
    );
  }
  const span = spans[0];
  let container = parentXml.slice(span.start, span.end);
  const childRe = new RegExp(`<${childTag}\\b[^>]*?(?:\\/>|>[\\s\\S]*?<\\/${childTag}>)`);
  if (childRe.test(container)) {
    container = container.replace(childRe, newChildXml);
  } else {
    const closeTag = `</${containerTag}>`;
    const closeIdx = container.lastIndexOf(closeTag);
    if (closeIdx >= 0) {
      container = container.slice(0, closeIdx) + newChildXml + container.slice(closeIdx);
    }
  }
  return parentXml.slice(0, span.start) + container + parentXml.slice(span.end);
}

export function inferRasterDimensionsPx(
  buf: Buffer,
  ext: string,
): { width: number; height: number } {
  const fallback = { width: 640, height: 400 };
  try {
    if (ext === ".png" && buf.length >= 24 && buf.subarray(1, 4).toString("ascii") === "PNG") {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    if ((ext === ".jpg" || ext === ".jpeg") && buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) {
          i++;
          continue;
        }
        const marker = buf[i + 1];
        if (marker === 0xc0 || marker === 0xc2) {
          const height = buf.readUInt16BE(i + 5);
          const width = buf.readUInt16BE(i + 7);
          if (width > 0 && height > 0) return { width, height };
          break;
        }
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) break;
        i += 2 + len;
      }
    }
    if (ext === ".gif" && buf.length >= 10 && buf.subarray(0, 3).toString("ascii") === "GIF") {
      const width = buf.readUInt16LE(6);
      const height = buf.readUInt16LE(8);
      if (width > 0 && height > 0) return { width, height };
    }
    if (ext === ".webp" && buf.length >= 30 && buf.subarray(0, 4).toString("ascii") === "RIFF") {
      const chunk = buf.subarray(12, 16).toString("ascii");
      if (chunk === "VP8X") {
        const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        if (width > 0 && height > 0) return { width, height };
      }
    }
  } catch {
    /* ignore malformed header */
  }
  return fallback;
}

export async function readBoundedImageFile(
  absPath: string,
): Promise<{ imgExt: string; mime: string; imgBytes: Buffer }> {
  const imgExt = path.extname(absPath).toLowerCase();
  const mime = SAFE_IMAGE_MIME[imgExt];
  if (!mime) {
    throw new Error(`Unsupported or unsafe image extension "${imgExt}".`);
  }
  const stat = await fs.stat(absPath);
  if (stat.size > MAX_MEDIA_ENTRY_BYTES) {
    throw new Error(
      `Image file exceeds ${Math.round(MAX_MEDIA_ENTRY_BYTES / (1024 * 1024))}MB limit.`,
    );
  }
  const imgBytes = await fs.readFile(absPath);
  return { imgExt, mime, imgBytes };
}

export function parseDrawingChartXml(
  zip: AdmZip,
  chartPath: string,
  themeColors: Record<string, string>,
): ParsedDrawingChart | null {
  return parseDrawingChartXmlText(readZipEntryText(zip, chartPath), themeColors);
}

const PRUNABLE_REL_SUFFIXES = ["/image", "/chart", "/hyperlink", "/header", "/footer"];

/**
 * Strips orphaned relationships from OOXML `.rels` parts when their Id is no longer
 * referenced in the owning XML part, and removes unreferenced media/chart parts.
 */
export function stripOrphanedRels(zip: AdmZip): { removedRels: number; removedParts: number } {
  let removedRels = 0;
  let removedParts = 0;
  const candidateOrphanParts = new Set<string>();

  const relsEntries = zip
    .getEntries()
    .map((e) => e.entryName)
    .filter((name) => /\/_rels\/[^/]+\.rels$/i.test(name));

  for (const relsPath of relsEntries) {
    const slashRelsIdx = relsPath.lastIndexOf("/_rels/");
    if (slashRelsIdx < 0) continue;
    const baseDir = relsPath.slice(0, slashRelsIdx);
    const partFile = relsPath.slice(slashRelsIdx + "/_rels/".length, -".rels".length);
    const ownerPath = `${baseDir}/${partFile}`;
    const ownerXml = readZipEntryText(zip, ownerPath);
    const relsXml = readZipEntryText(zip, relsPath);
    if (!ownerXml || !relsXml) continue;

    const usedIds = new Set<string>();
    const refRe = /\b(?:r:id|r:embed|r:link|r:cs|Id|id)="([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = refRe.exec(ownerXml)) !== null) {
      usedIds.add(m[1]);
    }

    const relsMap = parseRelationships(zip, relsPath);
    let changed = false;
    let nextXml = relsXml;

    for (const rel of relsMap.values()) {
      const isPrunable = PRUNABLE_REL_SUFFIXES.some((sfx) => rel.type.endsWith(sfx));
      if (!isPrunable) continue;
      if (usedIds.has(rel.id)) continue;

      const relTagRe = new RegExp(
        `<Relationship\\b[^>]*\\bId="${rel.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*\\/?>`,
        "g",
      );
      const stripped = nextXml.replace(relTagRe, "");
      if (stripped !== nextXml) {
        nextXml = stripped;
        removedRels++;
        changed = true;
        if (!rel.external) {
          const resolved = resolveZipTarget(ownerPath, rel.target);
          if (resolved && /^(word|xl|ppt)\/(media|charts)\//i.test(resolved)) {
            candidateOrphanParts.add(resolved);
          }
        }
      }
    }

    if (changed) {
      zip.updateFile(relsPath, Buffer.from(nextXml, "utf8"));
    }
  }

  if (candidateOrphanParts.size > 0) {
    const stillReferenced = new Set<string>();
    for (const entry of zip.getEntries()) {
      if (!/\.rels$/i.test(entry.entryName)) continue;
      const slashIdx = entry.entryName.lastIndexOf("/_rels/");
      const ownerPath =
        slashIdx >= 0
          ? `${entry.entryName.slice(0, slashIdx)}/${entry.entryName.slice(slashIdx + 7, -5)}`
          : "";
      const rels = parseRelationships(zip, entry.entryName);
      for (const rel of rels.values()) {
        if (!rel.external && ownerPath) {
          const resolved = resolveZipTarget(ownerPath, rel.target);
          if (resolved) stillReferenced.add(resolved);
        }
      }
    }
    for (const part of candidateOrphanParts) {
      if (!stillReferenced.has(part) && zip.getEntry(part)) {
        zip.deleteFile(part);
        removedParts++;
      }
    }
  }

  return { removedRels, removedParts };
}

// ---------------------------------------------------------------------------
// Bounded Mtime/Size-Keyed LRU Cache & Write Invalidation Hooks
// ---------------------------------------------------------------------------

export function normalizeOfficeCacheKey(absPath: string): string {
  const resolved = path.resolve(absPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

interface MtimeCacheEntry<T> {
  mtimeMs: number;
  size: number;
  approxBytes: number;
  value: T;
}

export class MtimeLruCache<T> {
  private readonly map = new Map<string, MtimeCacheEntry<T>>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxApproxBytes: number,
  ) {}

  get(absPath: string, mtimeMs: number, size: number): T | undefined {
    const key = normalizeOfficeCacheKey(absPath);
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (hit.mtimeMs !== mtimeMs || hit.size !== size) {
      this.totalBytes -= hit.approxBytes;
      this.map.delete(key);
      return undefined;
    }
    // Refresh LRU recency
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(absPath: string, mtimeMs: number, size: number, value: T, approxBytes = 1024): void {
    const boundedBytes = Math.max(256, approxBytes);
    if (boundedBytes > this.maxApproxBytes) return;
    const key = normalizeOfficeCacheKey(absPath);
    const existing = this.map.get(key);
    if (existing) {
      this.totalBytes -= existing.approxBytes;
      this.map.delete(key);
    }
    while (
      this.map.size >= this.maxEntries ||
      (this.totalBytes + boundedBytes > this.maxApproxBytes && this.map.size > 0)
    ) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      if (oldest) this.totalBytes -= oldest.approxBytes;
      this.map.delete(oldestKey);
    }
    this.map.set(key, { mtimeMs, size, approxBytes: boundedBytes, value });
    this.totalBytes += boundedBytes;
  }

  delete(absPath: string): void {
    const key = normalizeOfficeCacheKey(absPath);
    const existing = this.map.get(key);
    if (existing) {
      this.totalBytes -= existing.approxBytes;
      this.map.delete(key);
    }
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.map.size;
  }
}

const officeCacheInvalidators = new Set<(absPath?: string) => void>();

export function registerOfficeCacheInvalidator(fn: (absPath?: string) => void): void {
  officeCacheInvalidators.add(fn);
}

export function notifyOfficeFileMutated(absPath?: string): void {
  for (const fn of officeCacheInvalidators) {
    fn(absPath);
  }
}
