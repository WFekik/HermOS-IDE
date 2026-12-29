export interface BrowserPickedElement {
  selector: string;
  tag: string;
  id?: string;
  classes?: string[];
  role?: string;
  textSnippet?: string;
  outerHtmlSnippet?: string;
  rect: { x: number; y: number; width: number; height: number };
  url: string;
  title: string;
}

export type BrowserElementCommentMode = "send" | "draft";

export interface BrowserElementComment {
  id: string;
  mode: BrowserElementCommentMode;
  element: BrowserPickedElement;
  comment: string;
  createdAt: number;
}

export interface BrowserPickerPollResult {
  active: boolean;
  hasSelection: boolean;
  cancelled: boolean;
  submitted: BrowserElementComment | null;
}

const MAX_SELECTOR_LEN = 240;
const MAX_TEXT_LEN = 180;
const MAX_HTML_LEN = 400;
const MAX_COMMENT_LEN = 2000;
const MAX_URL_LEN = 1000;
const MAX_TITLE_LEN = 200;

function clip(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim().slice(0, max);
}

function safePageUrl(raw: unknown): string {
  const s = clip(raw, MAX_URL_LEN);
  if (!s) return "";
  try {
    const parsed = new URL(s);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString();
  } catch {
    return "";
  }
  return "";
}

/** Validate and clamp a picker poll payload coming back from an untrusted page. */
export function sanitizePickerPollPayload(raw: unknown): BrowserPickerPollResult {
  if (!raw || typeof raw !== "object") {
    return { active: false, hasSelection: false, cancelled: false, submitted: null };
  }
  const obj = raw as Record<string, unknown>;
  let submitted: BrowserElementComment | null = null;
  if (obj.submitted && typeof obj.submitted === "object") {
    const sub = obj.submitted as Record<string, unknown>;
    const el = sub.element as Record<string, unknown> | undefined;
    const id = clip(sub.id, 64);
    const comment = clip(sub.comment, MAX_COMMENT_LEN);
    const selector = clip(el?.selector, MAX_SELECTOR_LEN);
    const tag = clip(el?.tag, 40).toLowerCase().replace(/[^a-z0-9-]/g, "") || "div";
    if (id && selector && comment && el && typeof el === "object") {
      const rectObj = (el.rect && typeof el.rect === "object" ? el.rect : {}) as Record<string, unknown>;
      const toInt = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 0);
      const classes = Array.isArray(el.classes)
        ? el.classes
            .filter((c): c is string => typeof c === "string")
            .map((c) => clip(c, 64))
            .filter(Boolean)
            .slice(0, 8)
        : undefined;
      const mode: BrowserElementCommentMode = sub.mode === "draft" ? "draft" : "send";
      const element: BrowserPickedElement = {
        selector,
        tag,
        ...(clip(el.id, 80) ? { id: clip(el.id, 80) } : {}),
        ...(classes && classes.length > 0 ? { classes } : {}),
        ...(clip(el.role, 40) ? { role: clip(el.role, 40) } : {}),
        ...(clip(el.textSnippet, MAX_TEXT_LEN) ? { textSnippet: clip(el.textSnippet, MAX_TEXT_LEN) } : {}),
        ...(clip(el.outerHtmlSnippet, MAX_HTML_LEN)
          ? { outerHtmlSnippet: clip(el.outerHtmlSnippet, MAX_HTML_LEN) }
          : {}),
        rect: {
          x: toInt(rectObj.x),
          y: toInt(rectObj.y),
          width: Math.max(0, toInt(rectObj.width)),
          height: Math.max(0, toInt(rectObj.height)),
        },
        url: safePageUrl(el.url),
        title: clip(el.title, MAX_TITLE_LEN),
      };
      submitted = {
        id,
        mode,
        element,
        comment,
        createdAt:
          typeof sub.createdAt === "number" && Number.isFinite(sub.createdAt)
            ? sub.createdAt
            : Date.now(),
      };
    }
  }
  return {
    active: Boolean(obj.active),
    hasSelection: Boolean(obj.hasSelection),
    cancelled: Boolean(obj.cancelled),
    submitted,
  };
}

/** Format a commented browser element as a concise prompt block for the agent. */
export function formatElementCommentForAgent(entry: BrowserElementComment): string {
  const { element, comment } = entry;
  const lines: string[] = ["**Browser element comment**"];
  if (element.title || element.url) {
    const pageLabel = element.title
      ? element.url
        ? `${element.title} (\`${element.url}\`)`
        : element.title
      : `\`${element.url}\``;
    lines.push(`- **Page:** ${pageLabel}`);
  }
  lines.push(`- **Selector:** \`${element.selector}\``);
  const dims =
    element.rect.width > 0 || element.rect.height > 0
      ? ` (${element.rect.width}×${element.rect.height}px at ${element.rect.x},${element.rect.y})`
      : "";
  lines.push(`- **Element:** \`<${element.tag}>\`${dims}`);
  if (element.role) {
    lines.push(`- **Role:** \`${element.role}\``);
  }
  if (element.textSnippet) {
    lines.push(`- **Text:** "${element.textSnippet.replace(/\s+/g, " ")}"`);
  }
  lines.push(`- **Comment:** ${comment}`);
  if (element.outerHtmlSnippet) {
    const longestRun = Math.max(
      2,
      ...(element.outerHtmlSnippet.match(/`+/g) ?? []).map((m) => m.length),
    );
    const fence = "`".repeat(Math.max(3, longestRun + 1));
    lines.push("", `${fence}html`, element.outerHtmlSnippet, fence);
  }
  return lines.join("\n");
}

/**
 * Self-contained, CSP-safe in-page element selector and comment card script.
 * Injected directly into the live page so it sits above native WebView2 panes.
 */
export function buildStartPickerScript(): string {
  return `(function(){
  if (typeof window.__hermosPickerStop === 'function') {
    try { window.__hermosPickerStop(); } catch(_) {}
  }
  var PREFIX = '__hermos_picker_';
  var state = { active: true, hasSelection: false, cancelled: false, submitted: null };
  window.__hermosPickerState = state;

  var root = document.createElement('div');
  root.id = PREFIX + 'root';
  root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';

  var box = document.createElement('div');
  box.id = PREFIX + 'box';
  box.style.cssText = 'position:fixed;display:none;pointer-events:none;border:2px solid #6366f1;background:rgba(99,102,241,0.12);border-radius:4px;box-sizing:border-box;transition:all 60ms ease;';

  var pill = document.createElement('div');
  pill.id = PREFIX + 'pill';
  pill.style.cssText = 'position:fixed;display:none;pointer-events:none;background:#18181b;color:#f4f4f5;border:1px solid rgba(99,102,241,0.65);border-radius:6px;padding:3px 7px;font-size:11px;line-height:1.3;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;max-width:320px;overflow:hidden;text-overflow:ellipsis;box-shadow:0 4px 14px rgba(0,0,0,0.35);';

  var banner = document.createElement('div');
  banner.id = PREFIX + 'banner';
  banner.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);pointer-events:auto;background:#18181b;color:#f4f4f5;border:1px solid rgba(99,102,241,0.55);border-radius:999px;padding:5px 12px;font-size:11.5px;display:flex;align-items:center;gap:8px;box-shadow:0 8px 24px rgba(0,0,0,0.4);';
  var bannerDot = document.createElement('span');
  bannerDot.style.cssText = 'width:7px;height:7px;border-radius:50%;background:#6366f1;display:inline-block;';
  var bannerTxt = document.createElement('span');
  bannerTxt.textContent = 'Click any element to comment · Esc to cancel';
  var bannerCancel = document.createElement('button');
  bannerCancel.type = 'button';
  bannerCancel.textContent = 'Cancel';
  bannerCancel.style.cssText = 'border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.06);color:#e4e4e7;border-radius:999px;padding:2px 8px;font-size:10.5px;cursor:pointer;';
  banner.appendChild(bannerDot);
  banner.appendChild(bannerTxt);
  banner.appendChild(bannerCancel);

  var card = null;
  var hovered = null;
  var lockedEl = null;

  function isOwn(el) {
    return el && (el === root || root.contains(el) || (el.id && el.id.indexOf('__hermos_') === 0));
  }

  function cssEscape(s) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(s);
    return String(s).replace(/[^a-zA-Z0-9_-]/g, function(ch){ return '\\\\' + ch; });
  }

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id && el.id.indexOf('__hermos_') !== 0) return '#' + cssEscape(el.id);
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && depth < 5) {
      var tag = cur.tagName.toLowerCase();
      if (cur.id && cur.id.indexOf('__hermos_') !== 0) {
        parts.unshift('#' + cssEscape(cur.id));
        break;
      }
      var seg = tag;
      var cls = (typeof cur.className === 'string' ? cur.className : '')
        .split(/\\s+/).filter(function(c){ return c && c.indexOf(':') === -1 && c.length < 36; }).slice(0, 2);
      if (cls.length) seg += '.' + cls.map(cssEscape).join('.');
      var parent = cur.parentElement;
      if (parent) {
        var same = [];
        for (var i = 0; i < parent.children.length; i++) {
          if (parent.children[i].tagName === cur.tagName) same.push(parent.children[i]);
        }
        if (same.length > 1) seg += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      if (tag === 'body' || tag === 'html') break;
      cur = parent;
      depth++;
    }
    return parts.join(' > ').slice(0, 240);
  }

  function describeElement(el) {
    var r = el.getBoundingClientRect();
    var cls = (typeof el.className === 'string' ? el.className : '')
      .split(/\\s+/).filter(Boolean).slice(0, 8);
    var text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 180);
    var html = '';
    try {
      var clone = el.cloneNode(false);
      if (clone.removeAttribute && clone.tagName && clone.tagName.toLowerCase() === 'input') {
        clone.removeAttribute('value');
      }
      html = (clone.outerHTML || '').slice(0, 400);
    } catch(_) {}
    return {
      selector: buildSelector(el),
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      classes: cls,
      role: el.getAttribute('role') || '',
      textSnippet: text,
      outerHtmlSnippet: html,
      rect: {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height)
      },
      url: String(location.href || '').slice(0, 1000),
      title: String(document.title || '').slice(0, 200)
    };
  }

  function drawHighlight(el, locked) {
    if (!el || !el.getBoundingClientRect) {
      box.style.display = 'none';
      pill.style.display = 'none';
      return;
    }
    var r = el.getBoundingClientRect();
    box.style.display = 'block';
    box.style.left = Math.max(0, r.left) + 'px';
    box.style.top = Math.max(0, r.top) + 'px';
    box.style.width = Math.max(2, r.width) + 'px';
    box.style.height = Math.max(2, r.height) + 'px';
    box.style.borderColor = locked ? '#10b981' : '#6366f1';
    box.style.background = locked ? 'rgba(16,185,129,0.14)' : 'rgba(99,102,241,0.12)';
    var label = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + ' · ' + Math.round(r.width) + '×' + Math.round(r.height);
    pill.textContent = label;
    pill.style.display = 'block';
    var top = r.top >= 28 ? r.top - 24 : Math.min(window.innerHeight - 28, r.bottom + 6);
    var left = Math.max(6, Math.min(window.innerWidth - 220, r.left));
    pill.style.top = top + 'px';
    pill.style.left = left + 'px';
  }

  function removeCard() {
    if (card && card.parentNode) card.parentNode.removeChild(card);
    card = null;
  }

  function cleanup(cancelled) {
    state.active = false;
    state.hasSelection = false;
    if (cancelled) state.cancelled = true;
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onScroll, true);
    removeCard();
    if (root.parentNode) root.parentNode.removeChild(root);
    if (window.__hermosPickerStop === stopFn) delete window.__hermosPickerStop;
  }

  var stopFn = function() { cleanup(false); };
  window.__hermosPickerStop = stopFn;

  function openCommentCard(el) {
    lockedEl = el;
    state.hasSelection = true;
    var info = describeElement(el);
    drawHighlight(el, true);
    banner.style.display = 'none';
    removeCard();

    card = document.createElement('div');
    card.id = PREFIX + 'card';
    var r = el.getBoundingClientRect();
    var cardW = Math.min(340, Math.max(240, window.innerWidth - 16));
    var left = Math.max(8, Math.min(window.innerWidth - cardW - 8, r.left));
    var preferBelow = r.bottom + 205 < window.innerHeight;
    var top = preferBelow ? Math.max(8, r.bottom + 10) : Math.max(8, Math.min(window.innerHeight - 205, r.top - 195));
    card.style.cssText = 'position:fixed;left:' + left + 'px;top:' + top + 'px;width:' + cardW + 'px;pointer-events:auto;background:#111114;color:#f4f4f5;border:1px solid rgba(99,102,241,0.55);border-radius:10px;padding:10px;box-shadow:0 16px 40px rgba(0,0,0,0.55);display:flex;flex-direction:column;gap:8px;box-sizing:border-box;';

    var header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;';
    var sel = document.createElement('div');
    sel.textContent = info.selector;
    sel.title = info.selector;
    sel.style.cssText = 'font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;color:#a5b4fc;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.style.cssText = 'border:none;background:transparent;color:#a1a1aa;font-size:16px;line-height:1;cursor:pointer;padding:0 2px;';
    header.appendChild(sel);
    header.appendChild(closeBtn);

    var ta = document.createElement('textarea');
    ta.placeholder = 'Comment on this area for HermOS Agent…';
    ta.rows = 3;
    ta.style.cssText = 'width:100%;box-sizing:border-box;resize:vertical;min-height:64px;max-height:160px;background:#18181b;color:#f4f4f5;border:1px solid rgba(255,255,255,0.14);border-radius:6px;padding:7px 8px;font-size:12px;line-height:1.4;outline:none;font-family:inherit;';

    var actions = document.createElement('div');
    actions.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;';
    var pickAgain = document.createElement('button');
    pickAgain.type = 'button';
    pickAgain.textContent = 'Pick another';
    pickAgain.style.cssText = 'border:1px solid rgba(255,255,255,0.14);background:transparent;color:#d4d4d8;border-radius:6px;padding:4px 8px;font-size:11px;cursor:pointer;';

    var rightBtns = document.createElement('div');
    rightBtns.style.cssText = 'display:flex;align-items:center;gap:6px;';
    var addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.textContent = 'Add to Chat';
    addBtn.style.cssText = 'border:1px solid rgba(255,255,255,0.16);background:#27272a;color:#f4f4f5;border-radius:6px;padding:4px 9px;font-size:11px;cursor:pointer;';
    var sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.textContent = 'Send';
    sendBtn.style.cssText = 'border:none;background:#6366f1;color:#ffffff;border-radius:6px;padding:4px 11px;font-size:11px;font-weight:600;cursor:pointer;';
    rightBtns.appendChild(addBtn);
    rightBtns.appendChild(sendBtn);
    actions.appendChild(pickAgain);
    actions.appendChild(rightBtns);

    card.appendChild(header);
    card.appendChild(ta);
    card.appendChild(actions);
    root.appendChild(card);

    function submit(mode) {
      var text = (ta.value || '').trim().slice(0, 2000);
      if (!text) { ta.focus(); return; }
      state.submitted = {
        id: 'el_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
        mode: mode,
        element: info,
        comment: text,
        createdAt: Date.now()
      };
      cleanup(false);
    }

    closeBtn.addEventListener('click', function() { cleanup(true); });
    pickAgain.addEventListener('click', function() {
      lockedEl = null;
      state.hasSelection = false;
      removeCard();
      banner.style.display = 'flex';
    });
    addBtn.addEventListener('click', function() { submit('draft'); });
    sendBtn.addEventListener('click', function() { submit('send'); });
    ta.addEventListener('keydown', function(ev) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        cleanup(true);
      } else if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        ev.stopPropagation();
        submit('send');
      }
    });
    setTimeout(function() { ta.focus(); }, 0);
  }

  function onMove(ev) {
    if (lockedEl) return;
    var t = document.elementFromPoint(ev.clientX, ev.clientY);
    if (!t || isOwn(t)) return;
    if (t !== hovered) {
      hovered = t;
      drawHighlight(t, false);
    }
  }

  function onClick(ev) {
    if (isOwn(ev.target)) return;
    if (lockedEl) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
    var target = document.elementFromPoint(ev.clientX, ev.clientY) || ev.target;
    if (!target || isOwn(target)) return;
    openCommentCard(target);
  }

  function onKeyDown(ev) {
    if (ev.key === 'Escape') {
      if (card && card.contains(document.activeElement)) return;
      ev.preventDefault();
      ev.stopPropagation();
      cleanup(true);
    }
  }

  function onScroll() {
    if (lockedEl) drawHighlight(lockedEl, true);
    else if (hovered) drawHighlight(hovered, false);
  }

  bannerCancel.addEventListener('click', function() { cleanup(true); });
  root.appendChild(box);
  root.appendChild(pill);
  root.appendChild(banner);
  (document.body || document.documentElement).appendChild(root);
  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onScroll, true);
  return JSON.stringify({ active: true });
})();`;
}

export function buildPollPickerScript(): string {
  return `(function(){var s=window.__hermosPickerState;if(!s)return JSON.stringify({active:false,hasSelection:false,cancelled:false,submitted:null});return JSON.stringify(s);})();`;
}

export function buildAckPickerScript(commentId: string): string {
  const safeId = commentId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  return `(function(){var s=window.__hermosPickerState;if(s){if(s.submitted&&s.submitted.id==='${safeId}')s.submitted=null;if(s.cancelled)s.cancelled=false;}return JSON.stringify({ok:true});})();`;
}

export function buildStopPickerScript(): string {
  return `(function(){if(typeof window.__hermosPickerStop==='function'){try{window.__hermosPickerStop();}catch(_){}}var r=document.getElementById('__hermos_picker_root');if(r&&r.parentNode)r.parentNode.removeChild(r);delete window.__hermosPickerState;return JSON.stringify({ok:true});})();`;
}
