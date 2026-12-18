"use client";

import { subscribeHubWatch } from "@/lib/events-hub";
import {
  getCachedInstanceToken,
  getInstanceToken,
  hasInstanceTokenBridge,
  withInstanceTokenQuery,
} from "@/lib/instance-token";

export type WatchEventHandler = (evt: MessageEvent<string>) => void;
export type WatchStatusHandler = (connected: boolean) => void;

const DEFAULT_WATCH_URL = "/api/workspace/watch";

/** If `onopen` hasn't fired within 8s of connecting, treat the endpoint as unavailable. */
const OPEN_WATCHDOG_MS = 8000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

interface WatchEntry {
  source: EventSource | null;
  listeners: Set<WatchEventHandler>;
  statusListeners: Set<WatchStatusHandler>;
  /** Per-handler subscription count so duplicate handler refs refcount safely. */
  handlerCounts: Map<WatchEventHandler, number>;
  refCount: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  watchdogTimer: ReturnType<typeof setTimeout> | null;
  /** Next reconnect delay; doubles on each failure, resets on open. */
  backoffMs: number;
  /** Monotonic generation so a token await that resolves after close is dropped. */
  connectSeq: number;
}

const watches = new Map<string, WatchEntry>();

function notifyStatus(entry: WatchEntry, connected: boolean) {
  for (const cb of [...entry.statusListeners]) {
    try {
      cb(connected);
    } catch {}
  }
}

function clearTimers(entry: WatchEntry) {
  if (entry.reconnectTimer) {
    clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
  }
  if (entry.watchdogTimer) {
    clearTimeout(entry.watchdogTimer);
    entry.watchdogTimer = null;
  }
}

function closeSource(entry: WatchEntry) {
  entry.connectSeq += 1;
  if (!entry.source) return;
  try {
    entry.source.close();
  } catch {}
  entry.source = null;
}

function scheduleReconnect(url: string, entry: WatchEntry) {
  if (entry.reconnectTimer || entry.refCount <= 0) return;
  const delay = entry.backoffMs;
  entry.backoffMs = Math.min(entry.backoffMs * 2, RECONNECT_MAX_MS);
  entry.reconnectTimer = setTimeout(() => {
    entry.reconnectTimer = null;
    if (entry.refCount > 0 && !entry.source) connect(url, entry);
  }, delay);
}

function connect(url: string, entry: WatchEntry) {
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    return;
  }
  closeSource(entry);
  const seq = entry.connectSeq;
  const openWithToken = (token: string | null) => {
    if (entry.connectSeq !== seq) return;
    openSource(url, withInstanceTokenQuery(url, token), entry);
  };
  const cached = getCachedInstanceToken();
  if (cached || !hasInstanceTokenBridge()) {
    openWithToken(cached);
    return;
  }
  void getInstanceToken().then(openWithToken);
}

function openSource(url: string, authedUrl: string, entry: WatchEntry) {
  let source: EventSource;
  try {
    source = new EventSource(authedUrl);
  } catch {
    notifyStatus(entry, false);
    scheduleReconnect(url, entry);
    return;
  }
  entry.source = source;

  // If onopen doesn't fire within 8s, assume the endpoint 404'd or the
  // connection is hung on a slow network. Close the EventSource so we
  // don't leave a dead socket in the browser's per-host pool and retry
  // later with backoff instead of hot-looping.
  entry.watchdogTimer = setTimeout(() => {
    entry.watchdogTimer = null;
    if (entry.source && entry.source.readyState !== EventSource.OPEN) {
      closeSource(entry);
      notifyStatus(entry, false);
      scheduleReconnect(url, entry);
    }
  }, OPEN_WATCHDOG_MS);

  source.onopen = () => {
    entry.backoffMs = RECONNECT_BASE_MS;
    if (entry.watchdogTimer) {
      clearTimeout(entry.watchdogTimer);
      entry.watchdogTimer = null;
    }
    notifyStatus(entry, true);
  };

  source.onmessage = (ev) => {
    for (const listener of [...entry.listeners]) {
      try {
        listener(ev);
      } catch {}
    }
  };

  source.onerror = () => {
    // Transient errors leave the source CONNECTING and the browser keeps
    // auto-reconnecting on its own — leave subscriber status as-is (the
    // next onopen flips it back). Only once the source reaches CLOSED has
    // the browser given up: tear down and reconnect ourselves with backoff.
    if (entry.source && entry.source.readyState === EventSource.CLOSED) {
      closeSource(entry);
      notifyStatus(entry, false);
      scheduleReconnect(url, entry);
    }
  };
}

/**
 * Subscribe to the SSE stream at `url`. Opens (or reuses) a single shared
 * EventSource per distinct URL and delivers every message frame to all
 * subscribers. `onStatus`, when provided, is invoked as the connection
 * opens/drops so consumers can reflect availability (it fires immediately
 * when joining an already-open connection).
 *
 * Returns an unsubscribe function; the underlying connection closes when
 * the last subscriber for that URL goes away.
 */
export function subscribeWatch(
  url: string,
  onEvent: WatchEventHandler,
  onStatus?: WatchStatusHandler,
): () => void {
  if (url === DEFAULT_WATCH_URL) {
    return subscribeHubWatch(onEvent, onStatus);
  }
  let entry = watches.get(url);
  if (!entry) {
    entry = {
      source: null,
      listeners: new Set(),
      statusListeners: new Set(),
      handlerCounts: new Map(),
      refCount: 0,
      reconnectTimer: null,
      watchdogTimer: null,
      backoffMs: RECONNECT_BASE_MS,
      connectSeq: 0,
    };
    watches.set(url, entry);
  }
  const joined = entry;
  joined.refCount += 1;
  joined.handlerCounts.set(onEvent, (joined.handlerCounts.get(onEvent) ?? 0) + 1);
  joined.listeners.add(onEvent);
  if (onStatus) joined.statusListeners.add(onStatus);

  if (!joined.source && !joined.reconnectTimer) {
    connect(url, joined);
  } else if (joined.source && joined.source.readyState === EventSource.OPEN) {
    // Late subscriber joining an already-open connection: report the
    // current status immediately (`onopen` won't fire again).
    onStatus?.(true);
  }

  return () => {
    const current = watches.get(url);
    if (!current) return;
    const refs = current.handlerCounts.get(onEvent);
    if (!refs) return;
    if (refs === 1) {
      current.handlerCounts.delete(onEvent);
      current.listeners.delete(onEvent);
      if (onStatus) current.statusListeners.delete(onStatus);
    } else {
      current.handlerCounts.set(onEvent, refs - 1);
    }
    current.refCount -= 1;
    if (current.refCount <= 0) {
      clearTimers(current);
      closeSource(current);
      watches.delete(url);
    }
  };
}
