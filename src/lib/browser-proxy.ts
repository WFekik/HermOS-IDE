/** Escape a URL for safe interpolation inside an HTML attribute value. */
function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/'/g, "&#39;");
}

/**
 * Convert a relative or protocol-relative URL to a secure absolute URL.
 * Blocks executable schemes (`javascript:`, `vbscript:`, `file:`) and
 * preserves `data:`/`blob:`/`#` passthrough for images/media.
 */
export function toAbsoluteUrl(raw: string, base: string): string {
  if (!raw || typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const schemeProbe = trimmed.replace(/[\x00-\x20]+/g, "").toLowerCase();
  if (
    schemeProbe.startsWith("javascript:") ||
    schemeProbe.startsWith("vbscript:") ||
    schemeProbe.startsWith("file:")
  ) {
    return "#";
  }
  if (
    schemeProbe.startsWith("data:") ||
    schemeProbe.startsWith("blob:") ||
    trimmed.startsWith("#")
  ) {
    return raw;
  }
  if (trimmed.startsWith("//")) {
    const proto = base.toLowerCase().startsWith("http:") ? "http:" : "https:";
    return proto + trimmed;
  }
  try {
    return new URL(trimmed, base).toString();
  } catch {
    return raw;
  }
}

/**
 * Rewrite a `srcset` attribute value (comma-separated `url [descriptor]` list)
 * to absolute URLs. Leaves descriptors (`1x`, `400w`) untouched.
 */
export function rewriteSrcset(srcset: string, base: string): string {
  return srcset
    .split(",")
    .map((part) => {
      const trimmed = part.trim();
      if (!trimmed) return part;
      const spaceIdx = trimmed.search(/\s/);
      if (spaceIdx === -1) return toAbsoluteUrl(trimmed, base);
      const url = trimmed.slice(0, spaceIdx);
      const descriptor = trimmed.slice(spaceIdx);
      return `${toAbsoluteUrl(url, base)}${descriptor}`;
    })
    .join(", ");
}

/**
 * Rewrite CSS `url(...)` references inside inline `style="..."` attributes.
 * Handles quoted and unquoted forms; leaves `data:`/`blob:` untouched via
 * `toAbsoluteUrl`.
 */
export function rewriteStyleUrls(style: string, base: string): string {
  return style.replace(
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi,
    (match, dq: string | undefined, sq: string | undefined, uq: string | undefined) => {
      const original = dq ?? sq ?? uq ?? "";
      const abs = toAbsoluteUrl(original, base);
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
      const safe = abs.replace(/"/g, "&quot;");
      return `url(${quote}${safe}${quote})`;
    },
  );
}

const URL_ATTRS = new Set([
  "href",
  "xlink:href",
  "src",
  "srcset",
  "poster",
  "data",
  "codebase",
  "action",
  "formaction",
]);

/**
 * Rewrite URL-bearing attributes, inline style `url(...)`, and `<meta http-equiv="refresh">`
 * executable targets so proxied HTML stays self-contained and safe.
 */
export function rewriteHtmlUrls(html: string, base: string): string {
  const tagPattern =
    /<(a|link|script|img|image|source|video|audio|embed|iframe|object|form|input|track|button)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
  let out = html.replace(tagPattern, (_match: string, tag: string, attrs: string) => {
    const rewrittenAttrs = attrs.replace(
      /(^|[\s/])([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*("[^"]*"|'[^']*'|[^\s"'`=<>`]+)/g,
      (attrMatch: string, prefix: string, attrName: string, rawValue: string) => {
        const lowerAttr = attrName.toLowerCase();
        if (!URL_ATTRS.has(lowerAttr)) return attrMatch;
        const first = rawValue[0];
        const quoted = first === '"' || first === "'";
        const quote = quoted ? first : '"';
        const inner = quoted ? rawValue.slice(1, -1) : rawValue;
        const rewritten =
          lowerAttr === "srcset" ? rewriteSrcset(inner, base) : toAbsoluteUrl(inner, base);
        const safe = escapeHtmlAttr(rewritten);
        return `${prefix}${attrName}=${quote}${safe}${quote}`;
      },
    );
    return `<${tag}${rewrittenAttrs}>`;
  });

  out = out.replace(
    /\bstyle\s*=\s*("[^"]*"|'[^']*')/gi,
    (match: string, quotedValue: string) => {
      const quote = quotedValue[0];
      const inner = quotedValue.slice(1, -1);
      if (!/url\(/i.test(inner)) return match;
      const rewritten = rewriteStyleUrls(inner, base);
      const safe =
        quote === '"'
          ? rewritten.replace(/"/g, "&quot;")
          : rewritten.replace(/'/g, "&#39;");
      return `style=${quote}${safe}${quote}`;
    },
  );

  out = out.replace(
    /<meta\b[^>]*http-equiv\s*=\s*("[^"]*"|'[^']*'|[^\s"'`>]+)[^>]*>/gi,
    (tag: string) => {
      if (!/refresh/i.test(tag)) return tag;
      const contentMatch = tag.match(/\bcontent\s*=\s*("[^"]*"|'[^']*'|[^\s"'`>]+)/i);
      if (!contentMatch) return tag;
      const rawContent = contentMatch[1];
      const quote = rawContent[0] === '"' || rawContent[0] === "'" ? rawContent[0] : '"';
      const inner =
        quote === '"' && rawContent[0] === '"'
          ? rawContent.slice(1, -1)
          : quote === "'" && rawContent[0] === "'"
            ? rawContent.slice(1, -1)
            : rawContent;
      const urlMatch = inner.match(/url\s*=\s*(.+)/i);
      if (!urlMatch) return tag;
      const target = urlMatch[1].trim().replace(/^["']|["';\s]+$/g, "");
      const schemeProbe = target.replace(/[\x00-\x20]+/g, "").toLowerCase();
      if (
        schemeProbe.startsWith("javascript:") ||
        schemeProbe.startsWith("vbscript:") ||
        schemeProbe.startsWith("file:") ||
        schemeProbe.startsWith("data:")
      ) {
        const safeContent = inner.replace(/url\s*=\s*.+/i, "url=#");
        const safeAttr = `${quote}${escapeHtmlAttr(safeContent)}${quote}`;
        return tag.replace(contentMatch[1], safeAttr);
      }
      return tag;
    },
  );

  return out;
}

/**
 * Inject `<base>` + referrer meta without breaking doctype (quirks mode).
 * Strips attacker-controlled `<base>` tags first so only our trusted base remains.
 */
export function injectBaseTag(html: string, current: string): string {
  const sanitized = html.replace(/<base\b[^>]*>/gi, "");
  const baseTag = `<base href="${escapeHtmlAttr(current)}"><meta name="referrer" content="no-referrer">`;
  const headPattern = /(<head\b[^>]*>)/i;
  if (headPattern.test(sanitized)) return sanitized.replace(headPattern, `$1${baseTag}`);
  const htmlPattern = /(<html\b[^>]*>)/i;
  if (htmlPattern.test(sanitized)) return sanitized.replace(htmlPattern, `$1${baseTag}`);
  const doctypePattern = /(<!doctype\b[^>]*>)/i;
  if (doctypePattern.test(sanitized)) return sanitized.replace(doctypePattern, `$1${baseTag}`);
  return `${baseTag}${sanitized}`;
}
