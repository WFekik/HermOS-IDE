/**
 * Shared extraction of inline vision image attachments from tool results
 * (e.g. `browser_screenshot` and `office_inspect` with `visual: true`),
 * stripping raw base64 `dataUrl` blobs from text-serialized tool outputs.
 */

export interface ToolVisionImage {
  mediaType: string;
  base64: string;
  label?: string;
}

export interface ExtractedToolVisionResult {
  images: ToolVisionImage[];
  sanitizedResult: unknown;
  summaryNote: string;
}

const DATA_URL_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/;
const DEFAULT_MAX_TOTAL_BYTES = 5 * 1024 * 1024;
const MAX_OFFICE_PAGES_ATTACHED = 4;

export function parseImageDataUrl(raw: string): { mediaType: string; base64: string } | null {
  const m = DATA_URL_RE.exec(raw.trim());
  if (!m) return null;
  return { mediaType: m[1], base64: m[2] };
}

export function extractToolVisionAttachments(
  toolName: string,
  result: unknown,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
): ExtractedToolVisionResult | null {
  if (!result || typeof result !== "object") return null;
  const obj = result as Record<string, unknown>;

  if (toolName === "browser_screenshot" && typeof obj.dataUrl === "string") {
    const parsed = parseImageDataUrl(obj.dataUrl);
    if (!parsed) return null;
    const approxBytes = Math.round(parsed.base64.length * 0.75);
    const approxKb = Math.round(approxBytes / 1024);
    const images: ToolVisionImage[] =
      approxBytes <= maxTotalBytes
        ? [{ mediaType: parsed.mediaType, base64: parsed.base64, label: "Browser screenshot" }]
        : [];
    return {
      images,
      sanitizedResult: { ok: true, screenshotCaptured: true },
      summaryNote: `Captured browser screenshot (${parsed.mediaType}, ~${approxKb} KB).`,
    };
  }

  if (toolName === "office_inspect" && Array.isArray(obj.renderedPages) && obj.renderedPages.length > 0) {
    const images: ToolVisionImage[] = [];
    let totalBytes = 0;
    const sanitizedPages = obj.renderedPages.map((rawPage) => {
      if (!rawPage || typeof rawPage !== "object") return rawPage;
      const page = rawPage as Record<string, unknown>;
      const dataUrl = typeof page.dataUrl === "string" ? page.dataUrl : undefined;
      if (dataUrl && images.length < MAX_OFFICE_PAGES_ATTACHED) {
        const parsed = parseImageDataUrl(dataUrl);
        if (parsed) {
          const approxBytes = Math.round(parsed.base64.length * 0.75);
          if (totalBytes + approxBytes <= maxTotalBytes) {
            totalBytes += approxBytes;
            const pageNum = typeof page.pageNumber === "number" ? page.pageNumber : images.length + 1;
            images.push({
              mediaType: parsed.mediaType,
              base64: parsed.base64,
              label: `Office page ${pageNum}`,
            });
          }
        }
      }
      const { dataUrl: _omitted, ...rest } = page;
      void _omitted;
      return rest;
    });

    if (images.length === 0) return null;

    return {
      images,
      sanitizedResult: { ...obj, renderedPages: sanitizedPages },
      summaryNote: `Attached ${images.length} rendered Office page image(s) (~${Math.round(totalBytes / 1024)} KB) for visual inspection.`,
    };
  }

  if (
    toolName === "computer_observe" &&
    obj.frame &&
    typeof obj.frame === "object" &&
    typeof (obj.frame as Record<string, unknown>).imageDataUrl === "string"
  ) {
    const frame = obj.frame as Record<string, unknown>;
    const parsed = parseImageDataUrl(frame.imageDataUrl as string);
    if (!parsed) return null;
    const approxBytes = Math.round(parsed.base64.length * 0.75);
    const approxKb = Math.round(approxBytes / 1024);
    const images: ToolVisionImage[] =
      approxBytes <= maxTotalBytes
        ? [{ mediaType: parsed.mediaType, base64: parsed.base64, label: "Desktop screenshot" }]
        : [];
    const { imageDataUrl: _omitted, ...frameMeta } = frame;
    void _omitted;
    const sanitizedResult = {
      ...obj,
      frame: {
        ...frameMeta,
        imageAttached: images.length > 0,
        mediaType: parsed.mediaType,
        approxKb,
      },
    };
    return {
      images,
      sanitizedResult,
      summaryNote: `Captured desktop screenshot (${parsed.mediaType}, ~${approxKb} KB).`,
    };
  }

  return null;
}
