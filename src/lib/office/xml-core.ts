export const EMU_PER_PIXEL = 9525;
export const EMU_PER_POINT = 12700;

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

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    let tn = t;
    if (tn < 0) tn += 1;
    if (tn > 1) tn -= 1;
    if (tn < 1 / 6) return p + (q - p) * 6 * tn;
    if (tn < 1 / 2) return q;
    if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, h) * 255),
    Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  ];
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

  // OOXML lumMod/lumOff operate in HSL luminance space.
  if (lumMod !== undefined || lumOff !== undefined) {
    const [h, s, l] = rgbToHsl(r, g, b);
    const mod = (lumMod ?? 100000) / 100000;
    const off = (lumOff ?? 0) / 100000;
    const nextL = Math.min(1, Math.max(0, l * mod + off));
    [r, g, b] = hslToRgb(h, s, nextL);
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

export function parseThemeColorsXml(xml: string | null | undefined): ParsedTheme {
  const defaults: Record<string, string> = { ...DEFAULT_THEME_COLORS };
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
