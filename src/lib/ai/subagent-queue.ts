/**
 * Single delivery pipeline for subagent reports (sa→main) and the mailbox
 * for main→subagent instructions. Owns the per-conversation delivered-set
 * (moved here from subagent-delivery.ts) and the active-run gate.
 */
import {
  getSessions,
  internalGet,
  onSubagentEvicted as registerSessionEviction,
  onSubagentDeleted as registerSessionDeletion,
} from "@/lib/ai/subagent-session";

export interface QueuedReport {
  id: string;
  subagentId: string;
  content: string;
}

const MAX_QUEUED_REPORTS = 50;
const MAX_MAILBOX_SIZE = 20;
const MAX_DELIVERED_REPORTS_KEY = 200;

interface SubagentQueueState {
  reportQueues: Map<string, QueuedReport[]>;
  deliveredReports: Map<string, Set<string>>;
  mailboxes: Map<string, string[]>;
  mailboxOwners: Map<string, string>;
  activeRuns: Set<string>;
}

// globalThis so HMR reloads and warm restarts don't wipe pending queues,
// matching subagent-session.ts's registry.
const g = globalThis as typeof globalThis & {
  __subagentQueue?: SubagentQueueState;
  __subagentQueueListenersRegistered?: boolean;
};
if (!g.__subagentQueue) {
  g.__subagentQueue = {
    reportQueues: new Map(),
    deliveredReports: new Map(),
    mailboxes: new Map(),
    mailboxOwners: new Map(),
    activeRuns: new Set(),
  };
}
const state = g.__subagentQueue;

function queueKey(userId: string, conversationId: string): string {
  return `${userId}:${conversationId}`;
}

export function enqueueSubagentReport(
  userId: string,
  conversationId: string,
  subagentId: string,
): void {
  if (isSubagentReportDelivered(userId, conversationId, subagentId)) return;
  // A rolled-back worker belongs to a discarded transcript — reporting it
  // would make the next agent run reason over (and redo) discarded work.
  if (internalGet(subagentId)?.rolledBack) return;
  const key = queueKey(userId, conversationId);
  let queue = state.reportQueues.get(key);
  if (!queue) {
    queue = [];
    state.reportQueues.set(key, queue);
  }
  const content = buildSubagentReportContent(userId, conversationId, subagentId);
  // Deduplicate in-queue reports for the same subagentId so retries/evictions
  // cannot waste queue capacity or double-deliver.
  const existingIdx = queue.findIndex((r) => r.subagentId === subagentId);
  if (existingIdx >= 0) {
    queue[existingIdx].content = content;
    return;
  }
  queue.push({
    id: `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    subagentId,
    content,
  });
  if (queue.length > MAX_QUEUED_REPORTS) {
    queue.shift();
    console.warn(
      `[subagent-queue] evicted oldest queued report for ${key} (cap ${MAX_QUEUED_REPORTS})`,
    );
  }
}

export function drainSubagentReports(
  userId: string,
  conversationId: string,
): QueuedReport[] {
  const key = queueKey(userId, conversationId);
  const queue = state.reportQueues.get(key);
  if (!queue) return [];
  state.reportQueues.delete(key);
  return queue;
}

export function isSubagentReportDelivered(
  userId: string,
  conversationId: string,
  subagentId: string,
): boolean {
  return state.deliveredReports.get(queueKey(userId, conversationId))?.has(subagentId) ?? false;
}

/**
 * Report ids are bucketed per-conversation; LRU eviction drops whole buckets
 * so a delivered id is never removed mid-conversation — only a retired
 * conversation's bucket ages out.
 */
export function markSubagentReportDelivered(
  userId: string,
  conversationId: string,
  subagentId: string,
): void {
  const key = queueKey(userId, conversationId);
  let bucket = state.deliveredReports.get(key);
  if (bucket) {
    // Refresh recency so an active conversation's bucket is evicted last.
    state.deliveredReports.delete(key);
    state.deliveredReports.set(key, bucket);
  } else {
    if (state.deliveredReports.size >= MAX_DELIVERED_REPORTS_KEY) {
      const oldestKey = state.deliveredReports.keys().next().value;
      if (oldestKey !== undefined) state.deliveredReports.delete(oldestKey);
    }
    bucket = new Set();
    state.deliveredReports.set(key, bucket);
  }
  bucket.add(subagentId);
}

export function unmarkSubagentReportDelivered(
  userId: string,
  conversationId: string,
  subagentId: string,
): void {
  state.deliveredReports.get(queueKey(userId, conversationId))?.delete(subagentId);
}

/**
 * Drop the queued reports of rolled-back subagents.
 *
 * A rollback removed their transcript; a queued report would otherwise be
 * drained by the next agent run, which would then reason over — and redo —
 * work the user just discarded.
 */
export function dropQueuedReports(
  userId: string,
  conversationId: string,
  subagentIds: string[],
): void {
  if (subagentIds.length === 0) return;
  const key = queueKey(userId, conversationId);
  const dropped = new Set(subagentIds);
  const queue = state.reportQueues.get(key);
  if (queue) {
    const kept = queue.filter((r) => !dropped.has(r.subagentId));
    if (kept.length) state.reportQueues.set(key, kept);
    else state.reportQueues.delete(key);
  }
  for (const id of subagentIds) {
    unmarkSubagentReportDelivered(userId, conversationId, id);
    state.mailboxes.delete(id);
    state.mailboxOwners.delete(id);
  }
}

export function enqueueSubagentMessage(subagentId: string, content: string): void {
  let box = state.mailboxes.get(subagentId);
  if (!box) {
    box = [];
    state.mailboxes.set(subagentId, box);
    const s = internalGet(subagentId);
    if (s) state.mailboxOwners.set(subagentId, queueKey(s.userId, s.parentConversationId));
  }
  box.push(content);
  if (box.length > MAX_MAILBOX_SIZE) {
    box.shift();
    console.warn(
      `[subagent-queue] dropped oldest message for subagent ${subagentId} (cap ${MAX_MAILBOX_SIZE})`,
    );
  }
}

export function drainSubagentMailbox(subagentId: string): string[] {
  const box = state.mailboxes.get(subagentId);
  if (!box) return [];
  state.mailboxes.delete(subagentId);
  state.mailboxOwners.delete(subagentId);
  return box;
}

export function registerActiveRun(userId: string, conversationId: string): void {
  state.activeRuns.add(queueKey(userId, conversationId));
}

export function unregisterActiveRun(userId: string, conversationId: string): void {
  state.activeRuns.delete(queueKey(userId, conversationId));
}

export function isRunActive(userId: string, conversationId: string): boolean {
  return state.activeRuns.has(queueKey(userId, conversationId));
}

export function clearConversationQueue(userId: string, conversationId: string): void {
  const key = queueKey(userId, conversationId);
  state.reportQueues.delete(key);
  state.deliveredReports.delete(key);
  for (const s of getSessions(userId, conversationId)) {
    state.mailboxes.delete(s.id);
    state.mailboxOwners.delete(s.id);
  }
  for (const [subagentId, owner] of state.mailboxOwners) {
    if (owner === key) {
      state.mailboxes.delete(subagentId);
      state.mailboxOwners.delete(subagentId);
    }
  }
}

export function formatSubagentReportText(report: {
  summary: string;
  findings: Array<{ file?: string; action: string; evidence: string }>;
  conclusion: string;
}): string {
  const parts: string[] = [];
  parts.push(`## Summary\n${escapeXmlText(report.summary)}`);
  if (report.findings.length > 0) {
    parts.push("## Findings");
    for (const f of report.findings) {
      const filePart = f.file ? `\`${escapeXmlText(f.file)}\`` : null;
      parts.push(`- ${[filePart, escapeXmlText(f.action), `(${escapeXmlText(f.evidence)})`].filter(Boolean).join(" — ")}`);
    }
  } else {
    parts.push("## Findings\n(no tool-verified findings — this subagent produced no evidence-backed claims)");
  }
  parts.push(`## Conclusion\n${escapeXmlText(report.conclusion)}`);
  return parts.join("\n\n");
}

export function buildSubagentReportContent(
  userId: string,
  conversationId: string,
  subagentId: string,
): string {
  void userId;
  void conversationId;
  try {
    const session = internalGet(subagentId);
    const name = session?.name ? escapeName(session.name) : "Subagent";
    const trustedAttr = ' trusted="untrusted"';
    if (!session) {
      return `<subagent_report name="${name}" status="failed"${trustedAttr}>\nSubagent was removed before completing.\n</subagent_report>`;
    }
    if (session.status === "cancelled") {
      return `<subagent_report name="${name}" status="cancelled"${trustedAttr}>\n${escapeXmlText(session.error ?? "Subagent was cancelled by the user.")}\n</subagent_report>`;
    }
    if (session.status === "failed") {
      return `<subagent_report name="${name}" status="failed"${trustedAttr}>\n${escapeXmlText(session.error ?? "Subagent failed without an error message.")}\n</subagent_report>`;
    }
    if (session.status === "completed" && session.report && session.report.summary) {
      return `<subagent_report name="${name}"${trustedAttr}>\n${formatSubagentReportText(session.report)}\n</subagent_report>`;
    }
    if (session.status === "completed") {
      return `<subagent_report name="${name}"${trustedAttr}>\n(subagent did not produce a final answer${session.error ? ` — ${escapeXmlText(session.error)}` : ""})\n</subagent_report>`;
    }
    return `<subagent_report name="${name}" status="failed"${trustedAttr}>\n${escapeXmlText(session.error ?? "Subagent failed without an error message.")}\n</subagent_report>`;
  } catch {
    return '<subagent_report name="Subagent" status="failed" trusted="untrusted">\nSubagent failed without an error message.\n</subagent_report>';
  }
}

/**
 * XML-escape text content. Escapes &, <, >, ", ' so model-generated report
 * bodies cannot break out of the surrounding <subagent_report> element or
 * inject sibling elements/attributes. Called on summary, findings, conclusion
 * and error text — never on attribute values (use escapeXmlAttribute for those).
 */
function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * XML-escape an attribute value. Same as escapeXmlText plus newline/CR
 * stripping so a multi-line value cannot inject new attributes or elements.
 */
function escapeXmlAttribute(value: string): string {
  return escapeXmlText(value.replace(/\r\n/g, " ").replace(/\n/g, " ").replace(/\r/g, " "));
}

function escapeName(name: string): string {
  return escapeXmlAttribute(name);
}

// Sweep a deleted session's mailbox so per-session state can't leak for the
// process lifetime (the worker that would have drained it is gone).
// Guarded so HMR reloads of this module don't stack duplicate listeners.
if (!g.__subagentQueueListenersRegistered) {
  g.__subagentQueueListenersRegistered = true;
  registerSessionDeletion((session) => {
    state.mailboxes.delete(session.id);
    state.mailboxOwners.delete(session.id);
  });

  registerSessionEviction((session) => {
    if (session.status === "failed" && session.error?.startsWith("Evicted")) {
      try {
        enqueueSubagentReport(session.userId, session.parentConversationId, session.id);
      } catch {
        /* never let listener failures propagate */
      }
    }
  });
}