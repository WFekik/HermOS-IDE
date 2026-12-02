"use client";

/**
 * Shared singleton SSE client for `/api/browser/events`.
 * Prevents IdeShell and BrowserPanel from holding duplicate EventSource
 * connections against Chromium's 6-connection per-host pool.
 */

export type BrowserEventHandler = (evt: MessageEvent<string>) => void;
export type BrowserConnectionStatusHandler = (connected: boolean) => void;

const EVENTS_URL = "/api/browser/events";
const OPEN_WATCHDOG_MS = 8000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

interface BrowserEventsState {
  source: EventSource | null;
  listeners: Set<BrowserEventHandler>;
  statusListeners: Map<BrowserConnectionStatusHandler, number>;
  handlerCounts: Map<BrowserEventHandler, number>;
  refCount: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  watchdogTimer: ReturnType<typeof setTimeout> | null;
  backoffMs: number;
}

const state: BrowserEventsState = {
  source: null,
  listeners: new Set(),
  statusListeners: new Map(),
  handlerCounts: new Map(),
  refCount: 0,
  reconnectTimer: null,
  watchdogTimer: null,
  backoffMs: RECONNECT_BASE_MS,
};

function notifyStatus(connected: boolean) {
  for (const cb of [...state.statusListeners.keys()]) {
    try {
      cb(connected);
    } catch {
      /* isolate listener errors */
    }
  }
}

function clearTimers() {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.watchdogTimer) {
    clearTimeout(state.watchdogTimer);
    state.watchdogTimer = null;
  }
}

function closeSource() {
  if (!state.source) return;
  try {
    state.source.close();
  } catch {
    /* ignore */
  }
  state.source = null;
}

function scheduleReconnect() {
  if (state.reconnectTimer || state.refCount <= 0) return;
  const delay = state.backoffMs;
  state.backoffMs = Math.min(state.backoffMs * 2, RECONNECT_MAX_MS);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (state.refCount > 0 && !state.source) connect();
  }, delay);
}

function openEventSource(url: string): EventSource {
  try {
    return new EventSource(url, { withCredentials: true });
  } catch {
    return new EventSource(url);
  }
}

function connect() {
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    return;
  }
  closeSource();
  let source: EventSource;
  try {
    source = openEventSource(EVENTS_URL);
  } catch {
    notifyStatus(false);
    scheduleReconnect();
    return;
  }
  state.source = source;

  state.watchdogTimer = setTimeout(() => {
    state.watchdogTimer = null;
    if (state.source && state.source.readyState !== EventSource.OPEN) {
      closeSource();
      notifyStatus(false);
      scheduleReconnect();
    }
  }, OPEN_WATCHDOG_MS);

  source.onopen = () => {
    state.backoffMs = RECONNECT_BASE_MS;
    if (state.watchdogTimer) {
      clearTimeout(state.watchdogTimer);
      state.watchdogTimer = null;
    }
    notifyStatus(true);
  };

  source.onmessage = (ev) => {
    for (const listener of [...state.listeners]) {
      try {
        listener(ev);
      } catch {
        /* isolate listener errors */
      }
    }
  };

  source.onerror = () => {
    notifyStatus(false);
    if (state.source && state.source.readyState === EventSource.CLOSED) {
      closeSource();
      scheduleReconnect();
    }
  };
}

export function subscribeBrowserEvents(
  onEvent: BrowserEventHandler,
  onStatus?: BrowserConnectionStatusHandler,
): () => void {
  state.refCount += 1;
  state.handlerCounts.set(onEvent, (state.handlerCounts.get(onEvent) ?? 0) + 1);
  state.listeners.add(onEvent);
  if (onStatus) {
    state.statusListeners.set(onStatus, (state.statusListeners.get(onStatus) ?? 0) + 1);
  }

  if (!state.source && !state.reconnectTimer) {
    connect();
  } else if (state.source && state.source.readyState === EventSource.OPEN) {
    onStatus?.(true);
  }

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    const refs = state.handlerCounts.get(onEvent);
    if (refs) {
      if (refs === 1) {
        state.handlerCounts.delete(onEvent);
        state.listeners.delete(onEvent);
      } else {
        state.handlerCounts.set(onEvent, refs - 1);
      }
    }
    if (onStatus) {
      const sRefs = state.statusListeners.get(onStatus);
      if (sRefs) {
        if (sRefs === 1) {
          state.statusListeners.delete(onStatus);
        } else {
          state.statusListeners.set(onStatus, sRefs - 1);
        }
      }
    }
    state.refCount = Math.max(0, state.refCount - 1);
    if (state.refCount === 0) {
      clearTimers();
      closeSource();
      state.backoffMs = RECONNECT_BASE_MS;
    }
  };
}
