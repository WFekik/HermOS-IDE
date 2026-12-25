export const NATIVE_IMAGE_WRAPPER_SELECTOR =
  ".layout-run-image, .layout-block-image, .layout-page-floating-image, .layout-cell-floating-image";

export const RESIZABLE_IMAGE_SELECTOR = `img[data-hermos-chart="true"], ${NATIVE_IMAGE_WRAPPER_SELECTOR}`;

const INTERACTIVE_OVERLAY_SELECTOR = [
  ".image-selection-overlay",
  "[data-handle]",
  ".layout-table-resize-handle",
  ".layout-table-row-resize-handle",
  ".layout-table-edge-handle-bottom",
  ".layout-table-edge-handle-right",
  ".layout-page-header",
  ".layout-page-footer",
  ".hf-inline-editor",
  "button",
  "input",
  "textarea",
  "select",
  "a[href]",
  '[role="toolbar"]',
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="dialog"]',
].join(", ");

const CLIPPING_OVERFLOW_RE = /^(hidden|clip|auto|scroll)$/;

function rectContainsPoint(rect: DOMRect, x: number, y: number): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    x >= rect.left &&
    x <= rect.right &&
    y >= rect.top &&
    y <= rect.bottom
  );
}

function isOverTextGlyph(target: Element, clientX: number, clientY: number): boolean {
  const runText = target.closest<HTMLElement>(".layout-run-text");
  if (!runText) return false;
  if (!runText.textContent || !runText.textContent.trim()) return false;

  if (typeof document.createRange === "function") {
    const range = document.createRange();
    range.selectNodeContents(runText);
    if (typeof range.getClientRects === "function") {
      const rects = range.getClientRects();
      if (rects.length > 0) {
        for (let i = 0; i < rects.length; i++) {
          if (rectContainsPoint(rects[i], clientX, clientY)) return true;
        }
        return false;
      }
    }
  }
  return rectContainsPoint(runText.getBoundingClientRect(), clientX, clientY);
}

function isPointInsideVisibleBounds(
  el: HTMLElement,
  clientX: number,
  clientY: number,
  boundary: HTMLElement,
): boolean {
  const rect = el.getBoundingClientRect();
  if (!rectContainsPoint(rect, clientX, clientY)) return false;

  let cur: HTMLElement | null = el.parentElement;
  while (cur && cur !== boundary) {
    const style = cur.style;
    const computed =
      typeof window !== "undefined" && typeof window.getComputedStyle === "function"
        ? window.getComputedStyle(cur)
        : null;
    const ox = style.overflowX || style.overflow || computed?.overflowX || "";
    const oy = style.overflowY || style.overflow || computed?.overflowY || "";
    if (CLIPPING_OVERFLOW_RE.test(ox) || CLIPPING_OVERFLOW_RE.test(oy)) {
      const clipRect = cur.getBoundingClientRect();
      if (clipRect.width > 0 && clipRect.height > 0 && !rectContainsPoint(clipRect, clientX, clientY)) {
        return false;
      }
    }
    cur = cur.parentElement;
  }
  return true;
}

function toCanonicalTarget(el: HTMLElement): HTMLElement {
  if (el.tagName === "IMG" && el.classList.contains("layout-run-image")) {
    return el;
  }
  const wrapper = el.closest<HTMLElement>(NATIVE_IMAGE_WRAPPER_SELECTOR);
  if (wrapper) return wrapper;
  return el;
}

function isChartElement(el: HTMLElement): boolean {
  if (el instanceof HTMLImageElement && el.dataset.hermosChart === "true") return true;
  return Boolean(el.querySelector('img[data-hermos-chart="true"]'));
}

export function hasNativeResizableElement(el: HTMLElement): boolean {
  if (el.dataset.pmStart !== undefined && el.dataset.pmStart !== "") {
    if (el.classList.contains("layout-run-image") || el.matches(NATIVE_IMAGE_WRAPPER_SELECTOR)) {
      return true;
    }
  }
  const wrapper = el.closest<HTMLElement>(NATIVE_IMAGE_WRAPPER_SELECTOR);
  return Boolean(wrapper && wrapper.dataset.pmStart !== undefined && wrapper.dataset.pmStart !== "");
}

/**
 * Finds the Word chart or image under `(clientX, clientY)` even when an empty
 * paragraph, table cell wrapper, or behind-text layer intercepts pointer events.
 * Respects interactive controls, resize handles, and actual text glyphs.
 */
export function findResizableImageAtPoint(
  container: HTMLElement,
  clientX: number,
  clientY: number,
  target: EventTarget | null,
): HTMLElement | null {
  if (!(target instanceof Element) || !container.contains(target)) return null;
  if (target.closest(INTERACTIVE_OVERLAY_SELECTOR)) return null;

  const page = target.closest<HTMLElement>(".layout-page");
  if (!page || !container.contains(page)) return null;

  if (isOverTextGlyph(target, clientX, clientY)) return null;

  const direct = target.closest<HTMLElement>(RESIZABLE_IMAGE_SELECTOR);
  if (direct && page.contains(direct)) {
    return toCanonicalTarget(direct);
  }

  const seen = new Set<HTMLElement>();
  let best: HTMLElement | null = null;
  let bestIsChart = false;
  let bestIsNative = false;
  let bestArea = Number.POSITIVE_INFINITY;

  const nodes = page.querySelectorAll<HTMLElement>(RESIZABLE_IMAGE_SELECTOR);
  for (let i = 0; i < nodes.length; i++) {
    const canonical = toCanonicalTarget(nodes[i]);
    if (seen.has(canonical)) continue;
    seen.add(canonical);

    const rectEl =
      canonical instanceof HTMLImageElement
        ? canonical
        : (canonical.querySelector<HTMLElement>("img") ?? canonical);
    if (!isPointInsideVisibleBounds(rectEl, clientX, clientY, page)) continue;

    const rect = rectEl.getBoundingClientRect();
    const area = rect.width * rect.height;
    const chart = isChartElement(canonical);
    const native = hasNativeResizableElement(canonical);

    const better =
      !best ||
      (chart && !bestIsChart) ||
      (chart === bestIsChart && native && !bestIsNative) ||
      (chart === bestIsChart && native === bestIsNative && area < bestArea);

    if (better) {
      best = canonical;
      bestIsChart = chart;
      bestIsNative = native;
      bestArea = area;
    }
  }

  return best;
}
