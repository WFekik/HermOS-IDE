interface RectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface Interval {
  start: number;
  end: number;
}

const CROSS_EPS_PX = 2;
const MIN_SEGMENT_PX = 1;

function parseCssPx(value: string): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed.endsWith("px")) return null;
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) ? n : null;
}

function getBoxRelativeToTable(el: HTMLElement, table: HTMLElement): RectBox | null {
  let x = 0;
  let y = 0;
  let cur: HTMLElement | null = el;
  let walked = false;

  while (cur && cur !== table) {
    const styleLeft = parseCssPx(cur.style.left);
    const styleTop = parseCssPx(cur.style.top);
    x += styleLeft ?? cur.offsetLeft;
    y += styleTop ?? cur.offsetTop;
    const parent: HTMLElement | null = cur.parentElement;
    if (!parent) break;
    // Skip non-positioned layout wrappers only when walking inline CSS coords.
    cur = parent;
    walked = true;
    if (cur === table) break;
  }

  if (!walked || cur !== table) return null;

  const w = parseCssPx(el.style.width) ?? el.offsetWidth;
  const h = parseCssPx(el.style.height) ?? el.offsetHeight;
  if (!(w > 0) || !(h > 0)) return null;
  return { left: x, top: y, right: x + w, bottom: y + h };
}

function subtractIntervals(totalStart: number, totalEnd: number, blocked: Interval[]): Interval[] {
  if (!(totalEnd > totalStart)) return [];
  if (blocked.length === 0) return [{ start: totalStart, end: totalEnd }];

  const sorted = blocked
    .map((b) => ({
      start: Math.max(totalStart, b.start),
      end: Math.min(totalEnd, b.end),
    }))
    .filter((b) => b.end > b.start)
    .sort((a, b) => a.start - b.start);

  const free: Interval[] = [];
  let cursor = totalStart;
  for (const b of sorted) {
    if (b.start - cursor >= MIN_SEGMENT_PX) {
      free.push({ start: cursor, end: b.start });
    }
    if (b.end > cursor) cursor = b.end;
  }
  if (totalEnd - cursor >= MIN_SEGMENT_PX) {
    free.push({ start: cursor, end: totalEnd });
  }
  return free;
}

function readOriginalCoord(el: HTMLElement, key: string, current: number): number {
  const saved = el.dataset[key];
  if (saved !== undefined) {
    const parsed = Number.parseFloat(saved);
    if (Number.isFinite(parsed)) return parsed;
  }
  el.dataset[key] = String(current);
  return current;
}

function applyHorizontalSegments(handle: HTMLElement, tableWidth: number, segments: Interval[]): void {
  if (segments.length === 0) {
    handle.style.visibility = "hidden";
    handle.style.pointerEvents = "none";
    handle.style.clipPath = "";
    return;
  }

  handle.style.visibility = "";
  handle.style.pointerEvents = "";

  if (segments.length === 1) {
    const seg = segments[0];
    handle.style.left = `${seg.start}px`;
    handle.style.width = `${seg.end - seg.start}px`;
    handle.style.clipPath = "";
    return;
  }

  handle.style.left = "0px";
  handle.style.width = `${tableWidth}px`;
  const h = Math.max(6, parseCssPx(handle.style.height) ?? 6);
  const d = segments
    .map((s) => `M ${s.start} 0 H ${s.end} V ${h} H ${s.start} Z`)
    .join(" ");
  handle.style.clipPath = `path('${d}')`;
}

function applyVerticalSegments(handle: HTMLElement, tableHeight: number, segments: Interval[]): void {
  if (segments.length === 0) {
    handle.style.visibility = "hidden";
    handle.style.pointerEvents = "none";
    handle.style.clipPath = "";
    return;
  }

  handle.style.visibility = "";
  handle.style.pointerEvents = "";

  if (segments.length === 1) {
    const seg = segments[0];
    handle.style.top = `${seg.start}px`;
    handle.style.height = `${seg.end - seg.start}px`;
    handle.style.clipPath = "";
    return;
  }

  handle.style.top = "0px";
  handle.style.height = `${tableHeight}px`;
  const w = Math.max(6, parseCssPx(handle.style.width) ?? 6);
  const d = segments
    .map((s) => `M 0 ${s.start} H ${w} V ${s.end} H 0 Z`)
    .join(" ");
  handle.style.clipPath = `path('${d}')`;
}

/**
 * Clips Eigenpal's full-width/full-height table resize handles so they never
 * cross through vertically (`rowSpan`) or horizontally (`colSpan`) merged cells.
 * Uses unscaled CSS layout pixels so clipping remains exact at any editor zoom.
 */
export function maskMergedCellResizeHandles(container: ParentNode): number {
  const tables = container.querySelectorAll<HTMLElement>(".layout-table");
  let adjusted = 0;

  tables.forEach((table) => {
    const tableWidth = parseCssPx(table.style.width) ?? table.offsetWidth;
    const tableHeight = parseCssPx(table.style.height) ?? table.offsetHeight;
    if (!(tableWidth > 0) || !(tableHeight > 0)) return;

    const cells: RectBox[] = [];
    table.querySelectorAll<HTMLElement>(".layout-table-cell").forEach((cell) => {
      const box = getBoxRelativeToTable(cell, table);
      if (box) cells.push(box);
    });
    if (cells.length === 0) return;

    table.querySelectorAll<HTMLElement>(".layout-table-row-resize-handle").forEach((handle) => {
      const rawTop = parseCssPx(handle.style.top) ?? handle.offsetTop;
      const top = readOriginalCoord(handle, "hermosOrigTop", rawTop);
      const height = Math.max(1, parseCssPx(handle.style.height) ?? handle.offsetHeight ?? 6);
      const midY = top + height / 2;

      const blocked: Interval[] = [];
      for (const cell of cells) {
        if (cell.top + CROSS_EPS_PX < midY && cell.bottom - CROSS_EPS_PX > midY) {
          blocked.push({ start: cell.left, end: cell.right });
        }
      }
      if (blocked.length === 0) {
        if (handle.dataset.hermosMasked === "1") {
          applyHorizontalSegments(handle, tableWidth, [{ start: 0, end: tableWidth }]);
          delete handle.dataset.hermosMasked;
        }
        return;
      }

      const free = subtractIntervals(0, tableWidth, blocked);
      applyHorizontalSegments(handle, tableWidth, free);
      handle.dataset.hermosMasked = "1";
      adjusted++;
    });

    table.querySelectorAll<HTMLElement>(".layout-table-resize-handle").forEach((handle) => {
      const rawLeft = parseCssPx(handle.style.left) ?? handle.offsetLeft;
      const left = readOriginalCoord(handle, "hermosOrigLeft", rawLeft);
      const width = Math.max(1, parseCssPx(handle.style.width) ?? handle.offsetWidth ?? 6);
      const midX = left + width / 2;

      const blocked: Interval[] = [];
      for (const cell of cells) {
        if (cell.left + CROSS_EPS_PX < midX && cell.right - CROSS_EPS_PX > midX) {
          blocked.push({ start: cell.top, end: cell.bottom });
        }
      }
      if (blocked.length === 0) {
        if (handle.dataset.hermosMasked === "1") {
          applyVerticalSegments(handle, tableHeight, [{ start: 0, end: tableHeight }]);
          delete handle.dataset.hermosMasked;
        }
        return;
      }

      const free = subtractIntervals(0, tableHeight, blocked);
      applyVerticalSegments(handle, tableHeight, free);
      handle.dataset.hermosMasked = "1";
      adjusted++;
    });
  });

  return adjusted;
}
