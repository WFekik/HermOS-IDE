"use client";

import type { Subagent, SubagentPartial } from "@/stores/app-store";

export interface SubagentStreamHandlers {
  onSnapshot?: (subagents: Subagent[]) => void;
  onUpdate?: (subagents: Subagent[]) => void;
  onPartial?: (sessionId: string, partial: SubagentPartial | null) => void;
  onWake?: (payload: { delivered?: boolean }) => void;
  onStatus?: (connected: boolean) => void;
}

const OPEN_WATCHDOG_MS = 8000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

interface StreamEntry {
  url: string;
  source: EventSource | null;
  subscribers: Set<SubagentStreamHandlers>;
  lastSnapshot: Subagent[] | null;
  lastPartials: Map<string, SubagentPartial>;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  watchdogTimer: ReturnType<typeof setTimeout> | null;
  backoffMs: number;
}

const entries = new Map<string, StreamEntry>();

function jitteredBackoff(baseMs: number): number {
  const jitter = 0.8 + Math.random() * 0.4; // ±20% jitter avoids reconnect storms
  return Math.round(baseMs * jitter);
}

function notifyStatus(entry: StreamEntry, connected: boolean): void {
  for (const sub of [...entry.subscribers]) {
    try {
      sub.onStatus?.(connected);
    } catch {}
  }
}

function clearTimers(entry: StreamEntry): void {
  if (entry.reconnectTimer) {
    clearTimeout(entry.reconnectTimer);
    entry.reconnectTimer = null;
  }
  if (entry.watchdogTimer) {
    clearTimeout(entry.watchdogTimer);
    entry.watchdogTimer = null;
  }
}

function closeSource(entry: StreamEntry): void {
  if (!entry.source) return;
  try {
    entry.source.onopen = null;
    entry.source.onerror = null;
    entry.source.close();
  } catch {}
  entry.source = null;
}

function scheduleReconnect(conversationId: string, entry: StreamEntry): void {
  if (entry.reconnectTimer || entry.subscribers.size <= 0) return;
  const delay = jitteredBackoff(entry.backoffMs);
  entry.backoffMs = Math.min(entry.backoffMs * 2, RECONNECT_MAX_MS);
  entry.reconnectTimer = setTimeout(() => {
    entry.reconnectTimer = null;
    if (entry.subscribers.size > 0 && !entry.source) {
      connect(conversationId, entry);
    }
  }, delay);
}

function prunePartialsFromList(entry: StreamEntry, list: Subagent[]): void {
  const activeIds = new Set<string>();
  for (const item of list) {
    const isTerminal =
      item.status === "completed" || item.status === "failed" || item.status === "cancelled";
    if (!isTerminal && item.partial) {
      activeIds.add(item.id);
      entry.lastPartials.set(item.id, item.partial);
    }
  }
  for (const id of entry.lastPartials.keys()) {
    if (!activeIds.has(id)) {
      const match = list.find((s) => s.id === id);
      if (!match || match.status === "completed" || match.status === "failed" || match.status === "cancelled" || !match.partial) {
        entry.lastPartials.delete(id);
      }
    }
  }
}

function connect(conversationId: string, entry: StreamEntry): void {
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    return;
  }
  closeSource(entry);
  let source: EventSource;
  try {
    source = new EventSource(entry.url);
  } catch {
    notifyStatus(entry, false);
    scheduleReconnect(conversationId, entry);
    return;
  }
  entry.source = source;

  entry.watchdogTimer = setTimeout(() => {
    entry.watchdogTimer = null;
    if (entry.source && entry.source.readyState !== EventSource.OPEN) {
      closeSource(entry);
      notifyStatus(entry, false);
      scheduleReconnect(conversationId, entry);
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

  source.addEventListener("snapshot", (ev: MessageEvent) => {
    try {
      const parsed = JSON.parse(ev.data) as { subagents?: Subagent[] };
      if (!Array.isArray(parsed.subagents)) return;
      entry.lastSnapshot = parsed.subagents;
      prunePartialsFromList(entry, parsed.subagents);
      for (const sub of [...entry.subscribers]) {
        try {
          sub.onSnapshot?.(parsed.subagents);
        } catch {}
      }
    } catch {}
  });

  source.addEventListener("update", (ev: MessageEvent) => {
    try {
      const parsed = JSON.parse(ev.data) as { subagents?: Subagent[] };
      if (!Array.isArray(parsed.subagents)) return;
      entry.lastSnapshot = parsed.subagents;
      prunePartialsFromList(entry, parsed.subagents);
      for (const sub of [...entry.subscribers]) {
        try {
          sub.onUpdate?.(parsed.subagents);
        } catch {}
      }
    } catch {}
  });

  source.addEventListener("partial", (ev: MessageEvent) => {
    try {
      const parsed = JSON.parse(ev.data) as {
        sessionId?: string;
        partial?: SubagentPartial | null;
      };
      if (typeof parsed.sessionId !== "string" || !parsed.sessionId) return;
      if (parsed.partial) {
        entry.lastPartials.set(parsed.sessionId, parsed.partial);
      } else {
        entry.lastPartials.delete(parsed.sessionId);
      }
      for (const sub of [...entry.subscribers]) {
        try {
          sub.onPartial?.(parsed.sessionId, parsed.partial ?? null);
        } catch {}
      }
    } catch {}
  });

  source.addEventListener("wake", (ev: MessageEvent) => {
    try {
      const parsed = (ev.data ? JSON.parse(ev.data) : {}) as { delivered?: boolean };
      for (const sub of [...entry.subscribers]) {
        try {
          sub.onWake?.(parsed);
        } catch {}
      }
    } catch {
      for (const sub of [...entry.subscribers]) {
        try {
          sub.onWake?.({ delivered: true });
        } catch {}
      }
    }
  });

  // Always close and use jittered exponential backoff rather than letting the
  // browser hammer a downed/restarting server with tight EventSource retries.
  source.onerror = () => {
    if (entry.source !== source) return;
    if (entry.watchdogTimer) {
      clearTimeout(entry.watchdogTimer);
      entry.watchdogTimer = null;
    }
    closeSource(entry);
    notifyStatus(entry, false);
    scheduleReconnect(conversationId, entry);
  };
}

/**
 * Subscribe to the shared `/api/agents/subagents/stream` EventSource for a
 * conversation. Multiple consumers (SubagentsPanel, SubagentChatPanel,
 * ChatView) share one SSE socket per `conversationId`.
 */
export function subscribeSubagentStream(
  conversationId: string,
  handlers: SubagentStreamHandlers,
): () => void {
  if (!conversationId) return () => {};
  let entry = entries.get(conversationId);
  if (!entry) {
    entry = {
      url: `/api/agents/subagents/stream?conversationId=${encodeURIComponent(conversationId)}&types=all`,
      source: null,
      subscribers: new Set(),
      lastSnapshot: null,
      lastPartials: new Map(),
      reconnectTimer: null,
      watchdogTimer: null,
      backoffMs: RECONNECT_BASE_MS,
    };
    entries.set(conversationId, entry);
  }
  entry.subscribers.add(handlers);

  if (!entry.source && !entry.reconnectTimer) {
    connect(conversationId, entry);
  } else {
    if (entry.source && entry.source.readyState === EventSource.OPEN) {
      handlers.onStatus?.(true);
    }
    if (entry.lastSnapshot) {
      handlers.onSnapshot?.(entry.lastSnapshot);
    }
    for (const [sid, partial] of entry.lastPartials) {
      handlers.onPartial?.(sid, partial);
    }
  }

  return () => {
    const current = entries.get(conversationId);
    if (!current) return;
    current.subscribers.delete(handlers);
    if (current.subscribers.size <= 0) {
      clearTimers(current);
      closeSource(current);
      entries.delete(conversationId);
    }
  };
}

export function getActiveSubagentStreamCount(): number {
  return entries.size;
}
