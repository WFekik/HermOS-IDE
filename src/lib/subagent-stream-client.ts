"use client";

import type { Subagent, SubagentPartial } from "@/stores/app-store";
import { subscribeHubSubagents, isHubConnected } from "@/lib/events-hub";

export interface SubagentStreamHandlers {
  onSnapshot?: (subagents: Subagent[]) => void;
  onUpdate?: (subagents: Subagent[]) => void;
  onPartial?: (sessionId: string, partial: SubagentPartial | null) => void;
  onWake?: (payload: { delivered?: boolean }) => void;
  onStatus?: (connected: boolean) => void;
}

interface CacheEntry {
  subscribers: Set<SubagentStreamHandlers>;
  lastSnapshot: Subagent[] | null;
  lastPartials: Map<string, SubagentPartial>;
  unsubHub: (() => void) | null;
}

const entries = new Map<string, CacheEntry>();

function prunePartialsFromList(entry: CacheEntry, list: Subagent[]): void {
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
      if (
        !match ||
        match.status === "completed" ||
        match.status === "failed" ||
        match.status === "cancelled" ||
        !match.partial
      ) {
        entry.lastPartials.delete(id);
      }
    }
  }
}

/**
 * Subscribe to subagent updates for a conversation via the shared `/api/events`
 * hub, preserving per-conversation snapshot & partial replay for late callers.
 */
export function subscribeSubagentStream(
  conversationId: string,
  handlers: SubagentStreamHandlers,
): () => void {
  if (!conversationId) return () => {};
  let entry = entries.get(conversationId);
  if (!entry) {
    entry = {
      subscribers: new Set(),
      lastSnapshot: null,
      lastPartials: new Map(),
      unsubHub: null,
    };
    entries.set(conversationId, entry);
  }
  const activeEntry = entry;
  activeEntry.subscribers.add(handlers);

  if (!activeEntry.unsubHub) {
    activeEntry.unsubHub = subscribeHubSubagents(conversationId, {
      onSnapshot: (subagents) => {
        activeEntry.lastSnapshot = subagents;
        prunePartialsFromList(activeEntry, subagents);
        for (const sub of [...activeEntry.subscribers]) {
          try { sub.onSnapshot?.(subagents); } catch {}
        }
      },
      onUpdate: (subagents) => {
        activeEntry.lastSnapshot = subagents;
        prunePartialsFromList(activeEntry, subagents);
        for (const sub of [...activeEntry.subscribers]) {
          try { sub.onUpdate?.(subagents); } catch {}
        }
      },
      onPartial: (sessionId, partial) => {
        if (partial) activeEntry.lastPartials.set(sessionId, partial);
        else activeEntry.lastPartials.delete(sessionId);
        for (const sub of [...activeEntry.subscribers]) {
          try { sub.onPartial?.(sessionId, partial); } catch {}
        }
      },
      onWake: (payload) => {
        for (const sub of [...activeEntry.subscribers]) {
          try { sub.onWake?.(payload); } catch {}
        }
      },
      onStatus: (connected) => {
        for (const sub of [...activeEntry.subscribers]) {
          try { sub.onStatus?.(connected); } catch {}
        }
      },
    });
  } else {
    if (isHubConnected()) handlers.onStatus?.(true);
    if (activeEntry.lastSnapshot) handlers.onSnapshot?.(activeEntry.lastSnapshot);
    for (const [sid, partial] of activeEntry.lastPartials) {
      handlers.onPartial?.(sid, partial);
    }
  }

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    const current = entries.get(conversationId);
    if (!current) return;
    current.subscribers.delete(handlers);
    if (current.subscribers.size <= 0) {
      current.unsubHub?.();
      current.unsubHub = null;
      entries.delete(conversationId);
    }
  };
}

export function getActiveSubagentStreamCount(): number {
  return entries.size;
}
