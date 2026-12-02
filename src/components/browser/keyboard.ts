import type { BrowserInputPayload } from "@/components/browser/types";

export interface KeyboardEventLike {
  key: string;
  code: string;
  keyCode?: number;
  location?: number;
  repeat?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
  getModifierState?: (key: "AltGraph") => boolean;
}

const SPECIAL_KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Clear: 12,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  Esc: 27,
  " ": 32,
  Space: 32,
  Spacebar: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  Left: 37,
  ArrowUp: 38,
  Up: 38,
  ArrowRight: 39,
  Right: 39,
  ArrowDown: 40,
  Down: 40,
  Insert: 45,
  Delete: 46,
  Del: 46,
  Meta: 91,
  OS: 91,
  ContextMenu: 93,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
  NumLock: 144,
  ScrollLock: 145,
};

const CODE_KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  NumpadEnter: 13,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  NumpadMultiply: 106,
  NumpadAdd: 107,
  NumpadSubtract: 109,
  NumpadDecimal: 110,
  NumpadDivide: 111,
  Semicolon: 186,
  Equal: 187,
  Comma: 188,
  Minus: 189,
  Period: 190,
  Slash: 191,
  Backquote: 192,
  BracketLeft: 219,
  Backslash: 220,
  BracketRight: 221,
  Quote: 222,
};

const SPECIAL_KEY_TEXT: Record<string, string> = {
  Enter: "\r",
  Tab: "\t",
  " ": " ",
  Spacebar: " ",
};

export function getKeyboardModifiers(e: {
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}): number {
  let mod = 0;
  if (e.altKey) mod |= 1;
  if (e.ctrlKey) mod |= 2;
  if (e.metaKey) mod |= 4;
  if (e.shiftKey) mod |= 8;
  return mod;
}

export function isGlobalIdeShortcut(e: {
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  key: string;
}): boolean {
  const meta = Boolean(e.metaKey || e.ctrlKey);
  if (!meta || e.altKey) return false;
  const lower = e.key.toLowerCase();
  if (["k", "j", "b", "l", "\\", ",", "/", "?"].includes(lower)) {
    return true;
  }
  if (e.shiftKey && ["p", "f"].includes(lower)) {
    return true;
  }
  return false;
}

export function isBrowserFocusAddressBarShortcut(e: {
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  key: string;
}): boolean {
  return Boolean((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "l");
}

export function isPasteShortcut(e: {
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  key: string;
}): boolean {
  const lower = e.key.toLowerCase();
  if ((e.metaKey || e.ctrlKey) && !e.altKey && lower === "v") return true;
  if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Insert") return true;
  return false;
}

export function isComposingKeyEvent(e: KeyboardEventLike): boolean {
  const native = e.nativeEvent;
  if (e.isComposing || native?.isComposing) return true;
  return e.key === "Process" || e.keyCode === 229 || native?.keyCode === 229;
}

export function resolveVirtualKeyCode(
  key: string,
  code: string,
  fallbackKeyCode?: number,
): number {
  const special = SPECIAL_KEY_CODES[key];
  if (special !== undefined) return special;

  if (typeof fallbackKeyCode === "number" && fallbackKeyCode > 0 && fallbackKeyCode !== 229) {
    return fallbackKeyCode;
  }

  const mappedCode = CODE_KEY_CODES[code];
  if (mappedCode !== undefined) return mappedCode;

  if (/^Key([A-Z])$/.test(code)) {
    return code.charCodeAt(3);
  }
  if (/^Digit([0-9])$/.test(code)) {
    return code.charCodeAt(5);
  }
  if (/^Numpad([0-9])$/.test(code)) {
    return 96 + Number(code.slice(6));
  }
  if (/^F([1-9]|1[0-2])$/.test(code)) {
    return 111 + Number(code.slice(1));
  }
  if (key.length === 1) {
    const cp = key.toUpperCase().charCodeAt(0);
    if (cp >= 0 && cp <= 65535) return cp;
  }
  return 0;
}

/**
 * Builds a CDP-compatible `input_keyboard` payload.
 * Includes `windowsVirtualKeyCode` / `nativeVirtualKeyCode` so editing keys like
 * Backspace (8) and Delete (46) execute reliably inside Google Search and other
 * complex editors, while omitting printable `text` for non-character editing keys.
 */
export function buildKeyboardInputPayload(
  e: KeyboardEventLike,
  eventType: "keyDown" | "keyUp",
): Extract<BrowserInputPayload, { type: "input_keyboard" }> {
  const modifiers = getKeyboardModifiers(e);
  const keyCode = resolveVirtualKeyCode(e.key, e.code, e.keyCode ?? e.nativeEvent?.keyCode);
  const isKeypad = e.location === 3 || e.code.startsWith("Numpad");

  let text: string | undefined;
  if (eventType === "keyDown") {
    const isAltGraph =
      e.getModifierState?.("AltGraph") ||
      (Boolean(e.ctrlKey) && Boolean(e.altKey) && !e.metaKey);
    const isShortcut = (Boolean(e.ctrlKey) || Boolean(e.metaKey) || Boolean(e.altKey)) && !isAltGraph;
    const specialText = SPECIAL_KEY_TEXT[e.key];
    if (specialText !== undefined) {
      if (!isShortcut) {
        text = specialText;
      }
    } else if (e.key.length === 1 && !isShortcut) {
      text = e.key;
    }
  }

  return {
    type: "input_keyboard",
    eventType,
    key: e.key,
    code: e.code,
    ...(keyCode > 0
      ? { windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }
      : {}),
    ...(text !== undefined ? { text, unmodifiedText: text } : {}),
    modifiers,
    ...(e.repeat ? { autoRepeat: true } : {}),
    ...(isKeypad ? { isKeypad: true } : {}),
    ...(typeof e.location === "number" && e.location > 0 ? { location: e.location } : {}),
  };
}
