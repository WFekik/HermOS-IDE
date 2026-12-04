import path from "path";
import fs from "fs/promises";
import AdmZip from "adm-zip";

export const EMU_PER_PIXEL = 9525; // 914400 EMU/in / 96 px/in
export const EMU_PER_POINT = 12700; // 914400 EMU/in / 72 pt/in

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

export const PRESET_COLORS: Record<string, string> = {
  black: "000000",
  white: "FFFFFF",
  red: "FF0000",
  green: "008000",
  blue: "0000FF",
  yellow: "FFFF00",
  cyan: "00FFFF",
  magenta: "FF00FF",
  gray: "808080",
  grey: "808080",
  dkGray: "404040",
  darkGray: "404040",
  ltGray: "D3D3D3",
  lightGray: "D3D3D3",
  silver: "C0C0C0",
  navy: "000080",
  teal: "008080",
  orange: "FFA500",
  purple: "800080",
};

export const DEFAULT_THEME_COLORS: Record<string, string> = {
  dk1: "000000",
  lt1: "FFFFFF",
  dk2: "1F497D",
  lt2: "EEECE1",
  accent1: "4F81BD",
  accent2: "C0504D",
  accent3: "9BBB59",
  accent4: "8064A2",
  accent5: "4BACC6",
  accent6: "F79646",
  hlink: "0563C1",
  folHlink: "954F72",
};

export interface XmlNode {
  tag: string;
  local: string;
  attrs: Record<string, string>;
  text: string;
  children: XmlNode[];
}

export interface XmlElementSpan {
  start: number;
  end: number;
}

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

export interface ParsedTheme {
  colors: Record<string, string>;
  majorFont?: string;
  minorFont?: string;
}

export function localName(tag: string): string {
  const idx = tag.indexOf(":");
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

export function decodeXmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (full, ent: string) => {
      switch (ent) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default: {
          if (ent.startsWith("#x")) {
            const cp = Number.parseInt(ent.slice(2), 16);
            return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
              ? String.fromCodePoint(cp)
              : "";
          }
          if (ent.startsWith("#")) {
            const cp = Number.parseInt(ent.slice(1), 10);
            return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
              ? String.fromCodePoint(cp)
              : "";
          }
          return full;
        }
      }
    },
  );
}

export function escapeXmlText(raw: string): string {
  return String(raw ?? "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (!raw || !raw.includes("=")) return attrs;
  const attrRe = /([A-Za-z0-9_.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(raw)) !== null) {
    const key = m[1];
    const rawVal = m[2] ?? m[3] ?? "";
    const val = rawVal.includes("&") ? decodeXmlEntities(rawVal) : rawVal;
    attrs[key] = val;
    const colonIdx = key.indexOf(":");
    if (colonIdx >= 0) {
      const loc = key.slice(colonIdx + 1);
      if (!(loc in attrs)) {
        attrs[loc] = val;
      }
    }
  }
  return attrs;
}

export function parseXml(xml: string): XmlNode | null {
  const root: XmlNode = {
    tag: "#root",
    local: "#root",
    attrs: {},
    text: "",
    children: [],
  };
  const stack: XmlNode[] = [root];
  const tokenRe =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[\s\S]*?>|<(\/?)([A-Za-z0-9_.:-]+)((?:\s+[A-Za-z0-9_.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*)(\/?)>|([^<]+)/g;

  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(xml)) !== null) {
    const cdata = m[1];
    const isClosing = m[2] === "/";
    const tagName = m[3];
    const rawAttrs = m[4] || "";
    const isSelfClosing = m[5] === "/";
    const textChunk = m[6];

    const top = stack[stack.length - 1];
    if (cdata !== undefined) {
      top.text += cdata;
      continue;
    }
    if (textChunk !== undefined) {
      top.text += textChunk.includes("&") ? decodeXmlEntities(textChunk) : textChunk;
      continue;
    }
    if (!tagName) continue;

    if (isClosing) {
      const colonIdx = tagName.indexOf(":");
      const closeLoc = colonIdx >= 0 ? tagName.slice(colonIdx + 1) : tagName;
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === tagName || stack[i].local === closeLoc) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const colonIdx = tagName.indexOf(":");
    const node: XmlNode = {
      tag: tagName,
      local: colonIdx >= 0 ? tagName.slice(colonIdx + 1) : tagName,
      attrs: rawAttrs && rawAttrs.includes("=") ? parseAttributes(rawAttrs) : {},
      text: "",
      children: [],
    };
    top.children.push(node);
    if (!isSelfClosing) {
      stack.push(node);
    }
  }

  return root.children[0] ?? null;
}

function hasAlternateContent(nodes: XmlNode[]): boolean {
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].local === "AlternateContent") return true;
  }
  return false;
}

/**
 * Unwrap `mc:AlternateContent` transparently so `mc:Choice` (or fallback)
 * children appear in natural document order without double-rendering.
 */
export function expandAlternateContent(nodes: XmlNode[]): XmlNode[] {
  if (!hasAlternateContent(nodes)) return nodes;
  const out: XmlNode[] = [];
  for (const child of nodes) {
    if (child.local === "AlternateContent") {
      const choice = child.children.find((c) => c.local === "Choice");
      const fallback = child.children.find((c) => c.local === "Fallback");
      const chosen = choice ?? fallback;
      if (chosen) {
        out.push(...expandAlternateContent(chosen.children));
      }
    } else {
      out.push(child);
    }
  }
  return out;
}

export function childElements(node: XmlNode | null | undefined, local?: string): XmlNode[] {
  if (!node) return [];
  const children = node.children;
  if (children.length === 0) return [];
  const list = hasAlternateContent(children) ? expandAlternateContent(children) : children;
  if (!local) return list;
  const out: XmlNode[] = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i].local === local) out.push(list[i]);
  }
  return out;
}

export function firstChild(node: XmlNode | null | undefined, local: string): XmlNode | undefined {
  if (!node) return undefined;
  const children = node.children;
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (c.local === local) return c;
    if (c.local === "AlternateContent") {
      const chosen =
        c.children.find((sub) => sub.local === "Choice") ??
        c.children.find((sub) => sub.local === "Fallback");
      if (chosen) {
        const hit = firstChild(chosen, local);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

export function collectDescendants(node: XmlNode | null | undefined, local: string): XmlNode[] {
  if (!node) return [];
  const res: XmlNode[] = [];
  const visit = (n: XmlNode) => {
    const children = hasAlternateContent(n.children)
      ? expandAlternateContent(n.children)
      : n.children;
    for (let i = 0; i < children.length; i++) {
      const c = children[i];
      if (c.local === local) res.push(c);
      if (c.children.length > 0) visit(c);
    }
  };
  visit(node);
  return res;
}

export function collectPlainText(node: XmlNode | null | undefined): string {
  if (!node) return "";
  const parts: string[] = [];
  const walk = (n: XmlNode) => {
    if (n.local === "t" || n.local === "delText") {
      if (n.local === "t") parts.push(n.text);
      return;
    }
    if (n.local === "br" || n.local === "cr") {
      parts.push("\n");
      return;
    }
    if (n.local === "tab") {
      parts.push("\t");
      return;
    }
    for (const c of expandAlternateContent(n.children)) {
      walk(c);
    }
    if (n.local === "p") {
      parts.push("\n");
    }
  };
  walk(node);
  return parts.join("").trim();
}

export function attrVal(node: XmlNode | undefined, key = "val"): string | undefined {
  if (!node) return undefined;
  return node.attrs[key] ?? node.attrs[`w:${key}`] ?? node.attrs[`r:${key}`];
}

export function numAttr(node: XmlNode | undefined, key: string): number | undefined {
  const raw = attrVal(node, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export function parseBoolProp(node: XmlNode | undefined): boolean | undefined {
  if (!node) return undefined;
  const val = attrVal(node, "val");
  if (val === undefined) return true;
  const low = val.toLowerCase();
  if (low === "0" || low === "false" || low === "off") return false;
  return true;
}

/** Find all balanced top-level spans matching `tagName` inside `[rangeStart, rangeEnd)`. */
export function findBalancedElementSpans(
  xml: string,
  tagName: string,
  rangeStart = 0,
  rangeEnd = xml.length,
): XmlElementSpan[] {
  const spans: XmlElementSpan[] = [];
  let pos = rangeStart;
  const openPrefix = `<${tagName}`;
  const closeTag = `</${tagName}>`;

  while (pos < rangeEnd) {
    const idx = xml.indexOf(openPrefix, pos);
    if (idx < 0 || idx >= rangeEnd) break;

    const afterName = xml[idx + openPrefix.length];
    if (afterName !== ">" && afterName !== "/" && !/\s/.test(afterName ?? "")) {
      pos = idx + openPrefix.length;
      continue;
    }

    const gt = xml.indexOf(">", idx);
    if (gt < 0 || gt >= rangeEnd) break;
    if (xml[gt - 1] === "/") {
      spans.push({ start: idx, end: gt + 1 });
      pos = gt + 1;
      continue;
    }

    let depth = 1;
    let scan = gt + 1;
    let foundEnd = -1;
    while (scan < rangeEnd && depth > 0) {
      const nextOpen = xml.indexOf(openPrefix, scan);
      const nextClose = xml.indexOf(closeTag, scan);
      if (nextClose < 0 || nextClose >= rangeEnd) break;

      if (nextOpen >= 0 && nextOpen < nextClose) {
        const nextAfter = xml[nextOpen + openPrefix.length];
        if (nextAfter === ">" || nextAfter === "/" || /\s/.test(nextAfter ?? "")) {
          const openGt = xml.indexOf(">", nextOpen);
          if (openGt >= 0 && openGt < rangeEnd) {
            if (xml[openGt - 1] !== "/") depth++;
            scan = openGt + 1;
            continue;
          }
        }
        scan = nextOpen + openPrefix.length;
        continue;
      }

      depth--;
      scan = nextClose + closeTag.length;
      if (depth === 0) {
        foundEnd = scan;
      }
    }

    if (foundEnd > idx) {
      spans.push({ start: idx, end: foundEnd });
      pos = foundEnd;
    } else {
      pos = gt + 1;
    }
  }

  return spans;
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

export function normalizeHex6(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^#/, "");
  if (cleaned.toLowerCase() === "auto" || cleaned.toLowerCase() === "none") {
    return undefined;
  }
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return `#${cleaned.toUpperCase()}`;
  }
  if (/^[0-9a-fA-F]{8}$/.test(cleaned)) {
    // SpreadsheetML ARGB (AARRGGBB) -> strip alpha prefix when opaque or standard ARGB
    return `#${cleaned.slice(2).toUpperCase()}`;
  }
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    return `#${cleaned
      .split("")
      .map((c) => c + c)
      .join("")
      .toUpperCase()}`;
  }
  return undefined;
}

export function applyExcelTint(hexColor: string, tint: number): string {
  const r = Number.parseInt(hexColor.slice(1, 3), 16);
  const g = Number.parseInt(hexColor.slice(3, 5), 16);
  const b = Number.parseInt(hexColor.slice(5, 7), 16);
  const adjust = (ch: number) => {
    if (tint < 0) return Math.min(255, Math.max(0, Math.round(ch * (1 + tint))));
    return Math.min(255, Math.max(0, Math.round(ch + (255 - ch) * tint)));
  };
  const toHex = (n: number) => n.toString(16).padStart(2, "0").toUpperCase();
  return `#${toHex(adjust(r))}${toHex(adjust(g))}${toHex(adjust(b))}`;
}

export function applyOoxmlColorTransforms(hexColor: string, colorNode: XmlNode): string {
  let r = Number.parseInt(hexColor.slice(1, 3), 16);
  let g = Number.parseInt(hexColor.slice(3, 5), 16);
  let b = Number.parseInt(hexColor.slice(5, 7), 16);

  const lumModNode = firstChild(colorNode, "lumMod");
  const lumOffNode = firstChild(colorNode, "lumOff");
  const tintNode = firstChild(colorNode, "tint");
  const shadeNode = firstChild(colorNode, "shade");

  const lumMod = numAttr(lumModNode, "val");
  const lumOff = numAttr(lumOffNode, "val");
  const tint = numAttr(tintNode, "val");
  const shade = numAttr(shadeNode, "val");

  if (lumMod !== undefined || lumOff !== undefined) {
    const mod = (lumMod ?? 100000) / 100000;
    const off = ((lumOff ?? 0) / 100000) * 255;
    r = Math.min(255, Math.max(0, Math.round(r * mod + off)));
    g = Math.min(255, Math.max(0, Math.round(g * mod + off)));
    b = Math.min(255, Math.max(0, Math.round(b * mod + off)));
  }

  if (tint !== undefined) {
    const f = tint / 100000;
    r = Math.min(255, Math.max(0, Math.round(r * f + 255 * (1 - f))));
    g = Math.min(255, Math.max(0, Math.round(g * f + 255 * (1 - f))));
    b = Math.min(255, Math.max(0, Math.round(b * f + 255 * (1 - f))));
  }

  if (shade !== undefined) {
    const f = shade / 100000;
    r = Math.min(255, Math.max(0, Math.round(r * f)));
    g = Math.min(255, Math.max(0, Math.round(g * f)));
    b = Math.min(255, Math.max(0, Math.round(b * f)));
  }

  const alphaNode = firstChild(colorNode, "alpha");
  const alphaVal = numAttr(alphaNode, "val");
  if (alphaVal !== undefined && alphaVal < 100000) {
    const a = Math.max(0, Math.min(1, alphaVal / 100000));
    return `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})`;
  }

  const toHex = (n: number) => n.toString(16).padStart(2, "0").toUpperCase();
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function resolveSchemeColorName(
  val: string,
  themeColors: Record<string, string>,
): string | undefined {
  const mapped: Record<string, string> = {
    tx1: "dk1",
    bg1: "lt1",
    tx2: "dk2",
    bg2: "lt2",
    phClr: "accent1",
  };
  const key = mapped[val] || val;
  return themeColors[key];
}

export function resolveDrawingColor(
  container: XmlNode | undefined,
  themeColors: Record<string, string>,
): string | undefined {
  if (!container) return undefined;
  const srgb = firstChild(container, "srgbClr");
  if (srgb) {
    const hex = normalizeHex6(attrVal(srgb, "val"));
    return hex ? applyOoxmlColorTransforms(hex, srgb) : undefined;
  }
  const scheme = firstChild(container, "schemeClr");
  if (scheme) {
    const val = attrVal(scheme, "val") || "";
    const baseHex = normalizeHex6(resolveSchemeColorName(val, themeColors));
    return baseHex ? applyOoxmlColorTransforms(baseHex, scheme) : undefined;
  }
  const prst = firstChild(container, "prstClr");
  if (prst) {
    const val = attrVal(prst, "val") || "";
    const hex = normalizeHex6(PRESET_COLORS[val]);
    return hex ? applyOoxmlColorTransforms(hex, prst) : undefined;
  }
  const sys = firstChild(container, "sysClr");
  if (sys) {
    const hex = normalizeHex6(attrVal(sys, "lastClr") || attrVal(sys, "val"));
    return hex ? applyOoxmlColorTransforms(hex, sys) : undefined;
  }
  return undefined;
}

export function parseThemeColors(zip: AdmZip, themePath: string): ParsedTheme {
  const defaults: Record<string, string> = { ...DEFAULT_THEME_COLORS };
  const xml = readZipEntryText(zip, themePath);
  if (!xml) return { colors: defaults };
  const doc = parseXml(xml);
  if (!doc) return { colors: defaults };

  const clrScheme = collectDescendants(doc, "clrScheme")[0];
  if (clrScheme) {
    for (const entry of childElements(clrScheme)) {
      const srgb = firstChild(entry, "srgbClr");
      const sys = firstChild(entry, "sysClr");
      const hex = attrVal(srgb, "val") || attrVal(sys, "lastClr");
      if (hex && /^[0-9a-fA-F]{6}$/.test(hex)) {
        defaults[entry.local] = hex.toUpperCase();
      }
    }
  }

  const fontScheme = collectDescendants(doc, "fontScheme")[0];
  const majorLatin = firstChild(firstChild(fontScheme, "majorFont"), "latin");
  const minorLatin = firstChild(firstChild(fontScheme, "minorFont"), "latin");

  return {
    colors: defaults,
    majorFont: attrVal(majorLatin, "typeface"),
    minorFont: attrVal(minorLatin, "typeface"),
  };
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

export interface ParsedDrawingChartSeries {
  name: string;
  values: number[];
  color?: string;
  formula?: string;
  catFormula?: string;
}

export interface ParsedDrawingChart {
  chartType: "bar" | "col" | "line" | "pie" | "doughnut" | "area" | "scatter" | "other";
  title?: string;
  categories: string[];
  series: ParsedDrawingChartSeries[];
}

function sortChartPointsByIdx(pts: XmlNode[]): XmlNode[] {
  if (pts.length <= 1) return pts;
  const hasIdx = pts.every((pt) => numAttr(pt, "idx") !== undefined);
  if (!hasIdx) return pts;
  return pts.slice().sort((a, b) => (numAttr(a, "idx") ?? 0) - (numAttr(b, "idx") ?? 0));
}

export function parseDrawingChartXml(
  zip: AdmZip,
  chartPath: string,
  themeColors: Record<string, string>,
): ParsedDrawingChart | null {
  const xml = readZipEntryText(zip, chartPath);
  if (!xml) return null;
  const doc = parseXml(xml);
  if (!doc) return null;

  const chartEl = firstChild(doc, "chart");
  const titleNode = firstChild(chartEl, "title");
  const title = titleNode
    ? collectDescendants(titleNode, "t")
        .map((t) => t.text)
        .join("")
        .trim() ||
      collectDescendants(titleNode, "v")[0]?.text.trim() ||
      undefined
    : undefined;

  const plotArea = firstChild(chartEl, "plotArea");
  if (!plotArea) return null;

  const chartNodes: XmlNode[] = [];
  let chartType: ParsedDrawingChart["chartType"] = "other";

  for (const child of childElements(plotArea)) {
    let detected: ParsedDrawingChart["chartType"] | null = null;
    switch (child.local) {
      case "barChart":
      case "bar3DChart": {
        const barDir = attrVal(firstChild(child, "barDir"), "val");
        detected = barDir === "bar" ? "bar" : "col";
        break;
      }
      case "lineChart":
      case "line3DChart":
        detected = "line";
        break;
      case "pieChart":
      case "pie3DChart":
        detected = "pie";
        break;
      case "doughnutChart":
        detected = "doughnut";
        break;
      case "areaChart":
      case "area3DChart":
        detected = "area";
        break;
      case "scatterChart":
        detected = "scatter";
        break;
    }
    if (detected) {
      if (chartNodes.length === 0) chartType = detected;
      chartNodes.push(child);
    }
  }

  if (chartNodes.length === 0) return null;

  const categories: string[] = [];
  const series: ParsedDrawingChartSeries[] = [];

  for (const chartNode of chartNodes) {
    for (const ser of childElements(chartNode, "ser")) {
      const txNode = firstChild(ser, "tx");
      const name =
        collectDescendants(txNode, "v")[0]?.text.trim() ||
        collectDescendants(txNode, "t")
          .map((t) => t.text)
          .join("")
          .trim() ||
        `Series ${series.length + 1}`;
      const spPr = firstChild(ser, "spPr");
      const color =
        resolveDrawingColor(firstChild(spPr, "solidFill"), themeColors) ??
        resolveDrawingColor(firstChild(firstChild(spPr, "ln"), "solidFill"), themeColors);

      const catNode = firstChild(ser, "cat") ?? firstChild(ser, "xVal");
      const catFormula = catNode ? collectDescendants(catNode, "f")[0]?.text.trim() : undefined;
      if (categories.length === 0 && catNode) {
        const multiLvls = collectDescendants(catNode, "lvl");
        const ptSource =
          multiLvls.length > 0
            ? sortChartPointsByIdx(childElements(multiLvls[0], "pt"))
            : sortChartPointsByIdx(collectDescendants(catNode, "pt"));
        for (const pt of ptSource) {
          categories.push(firstChild(pt, "v")?.text ?? "");
        }
      }

      const valNode = firstChild(ser, "val") ?? firstChild(ser, "yVal");
      const formula = valNode ? collectDescendants(valNode, "f")[0]?.text.trim() : undefined;
      const values = valNode
        ? sortChartPointsByIdx(collectDescendants(valNode, "pt")).map((pt) => {
            const n = Number(firstChild(pt, "v")?.text ?? "0");
            return Number.isFinite(n) ? n : 0;
          })
        : [];

      series.push({
        name,
        values,
        ...(color ? { color } : {}),
        ...(formula ? { formula } : {}),
        ...(catFormula ? { catFormula } : {}),
      });
    }
  }

  return {
    chartType,
    ...(title ? { title } : {}),
    categories,
    series,
  };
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
