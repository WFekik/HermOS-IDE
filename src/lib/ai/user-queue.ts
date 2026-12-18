/** In-memory globalThis registry of mid-loop queued user message IDs per conversation. */

interface UserQueueEntry {
  ids: string[];
  /** Last write time — swept after QUEUE_TTL_MS to avoid leaks on idle/deleted conversations. */
  ts: number;
}

interface UserQueueState {
  /** conversationKey -> ordered list of queued user-message ids. */
  queued: Map<string, UserQueueEntry>;
}

const MAX_QUEUED_USER_TURNS = 20;
const QUEUE_TTL_MS = 10 * 60 * 1000;

const g = globalThis as typeof globalThis & {
  __userQueue?: UserQueueState;
};
if (!g.__userQueue) {
  g.__userQueue = { queued: new Map() };
}
const state = g.__userQueue;

function queueKey(userId: string, conversationId: string): string {
  return `${userId}:${conversationId}`;
}

function sweepExpired(now: number): void {
  for (const [key, entry] of state.queued) {
    if (now - entry.ts > QUEUE_TTL_MS) state.queued.delete(key);
  }
}

/** Record a queued user turn after DB commit for mid-loop ingestion.
 * Returns false when the conversation's queue is already full (MAX_QUEUED_USER_TURNS)
 * and the turn was NOT recorded — callers must surface that instead of letting a
 * persisted row sit in the queue registry silently. */
export function enqueueUserTurn(userId: string, conversationId: string, messageId: string): boolean {
  sweepExpired(Date.now());
  const key = queueKey(userId, conversationId);
  const entry = state.queued.get(key);
  if (entry?.ids.includes(messageId)) {
    entry.ts = Date.now();
    return true;
  }
  const list = entry ? [...entry.ids, messageId] : [messageId];
  if (list.length > MAX_QUEUED_USER_TURNS) {
    return false;
  }
  state.queued.set(key, { ids: list, ts: Date.now() });
  return true;
}

/** True when `messageId` is still waiting in the in-memory queue. */
export function hasQueuedUserTurn(userId: string, conversationId: string, messageId: string): boolean {
  sweepExpired(Date.now());
  const entry = state.queued.get(queueKey(userId, conversationId));
  return Boolean(entry?.ids.includes(messageId));
}

/** Remove a single queued turn before the executor drains it. Returns true if removed. */
export function removeQueuedUserTurn(userId: string, conversationId: string, messageId: string): boolean {
  sweepExpired(Date.now());
  const key = queueKey(userId, conversationId);
  const entry = state.queued.get(key);
  if (!entry || !entry.ids.includes(messageId)) return false;
  const remaining = entry.ids.filter((id) => id !== messageId);
  if (remaining.length === 0) {
    state.queued.delete(key);
  } else {
    state.queued.set(key, { ids: remaining, ts: Date.now() });
  }
  return true;
}

/**
 * Drain and return every currently-queued user turn id for a conversation.
 * Empty when nothing is pending.
 */
export function takeQueuedUserTurns(userId: string, conversationId: string): string[] {
  sweepExpired(Date.now());
  const key = queueKey(userId, conversationId);
  const entry = state.queued.get(key);
  if (!entry || entry.ids.length === 0) return [];
  state.queued.delete(key);
  return entry.ids;
}

/** Drop queue bookkeeping for a conversation (delete/reset/run teardown). */
export function clearQueuedUserTurns(userId: string, conversationId: string): void {
  state.queued.delete(queueKey(userId, conversationId));
}