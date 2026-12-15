import { db } from "@/lib/db";
import {
  onBackgroundCommandCompleted,
  acknowledgeCompletedCommand,
  isBackgroundCommandAlive,
  listUserBackgroundCommands,
} from "@/lib/workspace";
import { internalGet } from "@/lib/ai/subagent-session";
import { isRunActive } from "@/lib/ai/subagent-queue";
import {
  grantAndPublishWake,
  isConversationDeliveryPaused,
} from "@/lib/ai/subagent-delivery";
import type { BackgroundCommandStatusItem } from "@/lib/types";

interface GlobalCommandDeliveryState {
  initialized: boolean;
  unsubscribe: (() => void) | null;
}

const GLOBAL_COMMAND_DELIVERY_KEY = "__hermosCommandDelivery" as const;

function getCommandDeliveryState(): GlobalCommandDeliveryState {
  const g = globalThis as typeof globalThis & {
    [GLOBAL_COMMAND_DELIVERY_KEY]?: GlobalCommandDeliveryState;
  };
  if (!g[GLOBAL_COMMAND_DELIVERY_KEY]) {
    g[GLOBAL_COMMAND_DELIVERY_KEY] = { initialized: false, unsubscribe: null };
  }
  return g[GLOBAL_COMMAND_DELIVERY_KEY];
}

export interface BackgroundCommandReconcileUpdate {
  commandId?: string;
  execId?: string;
  command?: string;
  status: "completed" | "failed" | "stopped";
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
}

/**
 * Synchronous claim set shared by the delivery handler and the executor
 * drain: whoever claims an execId first owns posting it. Prevents the
 * ack-after-post double-post race (handler vs post-unregister drain)
 * without losing completions on write failure (release + stay unacked).
 */
const completionClaims = new Set<string>();

export function claimCompletion(userId: string, conversationId: string, execId: string | undefined): boolean {
  const key = `${userId}:${conversationId}:${execId ?? ""}`;
  if (completionClaims.has(key)) return false;
  completionClaims.add(key);
  return true;
}

export function releaseCompletionClaim(userId: string, conversationId: string, execId: string | undefined): void {
  completionClaims.delete(`${userId}:${conversationId}:${execId ?? ""}`);
}

/** Release all completion claims for a conversation (called on conversation delete/reset). */
export function releaseCompletionClaimsForConversation(userId: string, conversationId: string): void {
  const prefix = `${userId}:${conversationId}:`;
  for (const key of completionClaims.keys()) {
    if (key.startsWith(prefix)) completionClaims.delete(key);
  }
}

export function resetCommandDeliveryForTest(): void {
  const state = getCommandDeliveryState();
  state.unsubscribe?.();
  state.unsubscribe = null;
  state.initialized = false;
}

function isRunningShellToolCall(tc: Record<string, unknown>): boolean {
  if (tc.name !== "run_command" && tc.name !== "run_terminal") return false;
  if (tc.status === "running") return true;
  const res = tc.result;
  return Boolean(
    res &&
      typeof res === "object" &&
      ((res as Record<string, unknown>).status === "running" ||
        (res as Record<string, unknown>).running === true),
  );
}

function extractCardCommandMeta(tc: Record<string, unknown>): {
  commandId?: string;
  execId?: string;
  command?: string;
  stdout?: string;
  stderr?: string;
} {
  const res =
    tc.result && typeof tc.result === "object"
      ? (tc.result as Record<string, unknown>)
      : null;
  const args =
    tc.args && typeof tc.args === "object"
      ? (tc.args as Record<string, unknown>)
      : null;
  const commandId =
    res && typeof res.commandId === "string" && res.commandId.trim()
      ? res.commandId.trim()
      : undefined;
  const execId = commandId
    ? commandId.includes(":")
      ? commandId.split(":").slice(2).join(":")
      : commandId
    : undefined;
  const rawCmd =
    (res && typeof res.command === "string" ? res.command : undefined) ??
    (args && typeof args.command === "string" ? args.command : undefined);
  return {
    commandId,
    execId: execId || undefined,
    command: rawCmd,
    stdout: res && typeof res.stdout === "string" ? res.stdout : undefined,
    stderr: res && typeof res.stderr === "string" ? res.stderr : undefined,
  };
}

function applyBackgroundCommandUpdateToToolCall(
  tc: Record<string, unknown>,
  update: BackgroundCommandReconcileUpdate,
): void {
  const prev = extractCardCommandMeta(tc);
  const commandId = prev.commandId ?? update.commandId;
  tc.status = update.status === "failed" ? "error" : "done";
  tc.result = {
    status: update.status,
    command: update.command ?? prev.command ?? "",
    stdout: update.stdout ?? prev.stdout ?? "",
    stderr: update.stderr ?? prev.stderr ?? "",
    exitCode:
      update.exitCode !== undefined
        ? update.exitCode
        : update.status === "completed"
          ? 0
          : update.status === "stopped"
            ? null
            : -1,
    running: false,
    ...(commandId ? { commandId } : {}),
  };
}

/**
 * Matches a single running `run_command`/`run_terminal` entry inside `tcs`
 * (by `commandId`/`execId`, or newest running card without a conflicting ID)
 * and transitions it to terminal state. Shared between DB and in-memory loop state.
 */
export function applyBackgroundCommandUpdateToToolCalls(
  tcs: Array<Record<string, unknown>>,
  update: BackgroundCommandReconcileUpdate,
): boolean {
  let exact: Record<string, unknown> | null = null;
  let fallback: Record<string, unknown> | null = null;

  for (const tc of tcs) {
    if (!isRunningShellToolCall(tc)) continue;
    const meta = extractCardCommandMeta(tc);
    const hasExactId = Boolean(update.commandId || update.execId);
    const matchesId =
      (update.commandId && meta.commandId === update.commandId) ||
      (update.execId && meta.execId === update.execId) ||
      (update.execId && meta.commandId === update.execId);
    if (matchesId) {
      exact = tc;
      break;
    }
    if (!hasExactId || !meta.commandId) {
      fallback ??= tc;
    }
  }

  const matched = exact ?? fallback;
  if (!matched) return false;
  applyBackgroundCommandUpdateToToolCall(matched, update);
  return true;
}

async function loadRecentAssistantMessages(conversationId: string, toolCallsContains?: string) {
  if (toolCallsContains) {
    // Targeted lookup first: a running card buried beyond the recent window
    // is still found by its unique exec/command id (or running status).
    const targeted = await db.message.findMany({
      where: { conversationId, role: "assistant", toolCalls: { contains: toolCallsContains } },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    if (Array.isArray(targeted) && targeted.length > 0) return targeted;
  }
  const rows = await db.message.findMany({
    where: { conversationId, role: "assistant" },
    orderBy: { createdAt: "desc" },
    take: 15,
  });
  if (rows.length > 0) return rows;
  // Preserve compatibility with tests that stub only `db.message.findFirst`.
  const first = await db.message.findFirst({
    where: { conversationId, role: "assistant" },
    orderBy: { createdAt: "desc" },
  });
  return first ? [first] : [];
}

/**
 * Updates the matching running `run_command` / `run_terminal` tool call in recent
 * assistant messages of `conversationId` to terminal state.
 */
export async function reconcileRunningCommandToolCalls(
  conversationId: string,
  update: BackgroundCommandReconcileUpdate,
): Promise<boolean> {
  const rows = await loadRecentAssistantMessages(
    conversationId,
    update.execId ?? update.commandId,
  );
  for (const row of rows) {
    if (!row.toolCalls) continue;
    let tcs: Array<Record<string, unknown>>;
    try {
      tcs = JSON.parse(row.toolCalls) as Array<Record<string, unknown>>;
      if (!Array.isArray(tcs)) continue;
    } catch {
      continue;
    }
    if (!applyBackgroundCommandUpdateToToolCalls(tcs, update)) continue;
    try {
      await db.message.update({
        where: { id: row.id },
        data: { toolCalls: JSON.stringify(tcs) },
      });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Inspects recent assistant messages for any `run_command` / `run_terminal` tool
 * calls still marked running whose underlying background process has exited or
 * vanished, reconciles them in DB, and returns status items for live SSE broadcast.
 */
export async function reconcileDeadBackgroundCommands(
  userId: string,
  conversationId: string,
): Promise<BackgroundCommandStatusItem[]> {
  const rows = await loadRecentAssistantMessages(conversationId, '"status":"running"');
  const parsedRows: Array<{ id: string; tcs: Array<Record<string, unknown>> }> = [];
  let hasAnyRunning = false;

  for (const row of rows) {
    if (!row.toolCalls) continue;
    try {
      const tcs = JSON.parse(row.toolCalls) as Array<Record<string, unknown>>;
      if (!Array.isArray(tcs)) continue;
      if (tcs.some(isRunningShellToolCall)) {
        hasAnyRunning = true;
        parsedRows.push({ id: row.id, tcs });
      }
    } catch {
      /* ignore malformed toolCalls */
    }
  }

  if (!hasAnyRunning) return [];

  const snapshot = listUserBackgroundCommands(userId, conversationId);
  const reconciled: BackgroundCommandStatusItem[] = [];

  for (const entry of parsedRows) {
    let rowDirty = false;
    for (const tc of entry.tcs) {
      if (!isRunningShellToolCall(tc)) continue;
      const meta = extractCardCommandMeta(tc);
      const targetId = meta.commandId ?? meta.execId;
      if (isBackgroundCommandAlive(userId, conversationId, targetId)) {
        continue;
      }

      const recent = snapshot.recentCompleted.find(
        (item) =>
          (meta.commandId && item.commandId === meta.commandId) ||
          (meta.execId && item.execId === meta.execId),
      );
      const terminalStatus: "completed" | "failed" | "stopped" =
        recent && recent.status !== "running" ? recent.status : "stopped";
      const now = Date.now();
      const statusItem: BackgroundCommandStatusItem = recent
        ? {
            ...recent,
            status: terminalStatus,
            stdoutTail: recent.stdoutTail ?? meta.stdout,
            stderrTail: recent.stderrTail ?? meta.stderr,
          }
        : {
            commandId: meta.commandId ?? `${userId}:${conversationId}:${meta.execId ?? "unknown"}`,
            execId: meta.execId ?? meta.commandId ?? "unknown",
            conversationId,
            command: meta.command ?? "",
            startedAt: 0,
            elapsedMs: 0,
            status: terminalStatus,
            exitCode: null,
            completedAt: now,
            stdoutTail: meta.stdout,
            stderrTail: meta.stderr,
          };

      applyBackgroundCommandUpdateToToolCall(tc, {
        commandId: statusItem.commandId,
        execId: statusItem.execId,
        command: statusItem.command,
        status: terminalStatus,
        exitCode: statusItem.exitCode ?? null,
        stdout: statusItem.stdoutTail,
        stderr: statusItem.stderrTail,
      });
      rowDirty = true;
      reconciled.push(statusItem);
    }

    if (rowDirty) {
      try {
        await db.message.update({
          where: { id: entry.id },
          data: { toolCalls: JSON.stringify(entry.tcs) },
        });
      } catch {
        /* best-effort persistence */
      }
    }
  }

  return reconciled;
}

export function initCommandDelivery(): void {
  const state = getCommandDeliveryState();
  if (state.initialized) return;
  state.initialized = true;

  state.unsubscribe = onBackgroundCommandCompleted(async (userId, conversationId, completed) => {
    // Subagent sessions key commands by sessionId and the subagent executor
    // drains those completions itself — a sessionId is not a conversation row.
    if (internalGet(conversationId)) return;
    // Transcript undo pauses delivery so nothing lands in a rewound
    // transcript; the entry stays pending for the next executor drain.
    if (isConversationDeliveryPaused(conversationId)) return;
    // If conversation's executor run is currently active,
    // the running loop will drain the completed command directly.
    if (isRunActive(userId, conversationId)) {
      return;
    }

    if (!claimCompletion(userId, conversationId, completed.execId)) {
      return; // Executor drain claimed it first and owns the post
    }

    try {
      const cmdOk = completed.exitCode === 0;
      const statusText = cmdOk
        ? "completed successfully"
        : `failed with exit code ${completed.exitCode ?? "?"}`;
      const stdoutSnippet = completed.stdout.trim() ? completed.stdout : "(no stdout)";
      const stderrSnippet = completed.stderr.trim() ? `\n\n--- STDERR ---\n${completed.stderr}` : "";
      const content = `[System: Background command finished]\nCommand: \`${completed.command}\` ${statusText} (exit code ${completed.exitCode ?? 0}):\n\n\`\`\`\n${stdoutSnippet}${stderrSnippet}\n\`\`\``;

      // 1. Post command result as user-role turn input in the conversation
      await db.message.create({
        data: {
          conversationId,
          role: "user",
          content,
        },
      });

      // Acknowledge only after the durable post: acking before the write
      // loses the completion forever if the write fails (executor drain
      // gates on this ack), and the agent then re-checks endlessly.
      acknowledgeCompletedCommand(userId, conversationId, completed.execId);

      // 2. Update the previous assistant message's running tool call so its
      // card converges to terminal state without waiting for a reload.
      await reconcileRunningCommandToolCalls(conversationId, {
        commandId: `${userId}:${conversationId}:${completed.execId}`,
        execId: completed.execId,
        command: completed.command,
        status: cmdOk ? "completed" : "failed",
        exitCode: completed.exitCode ?? 0,
        stdout: completed.stdout,
        stderr: completed.stderr,
      });

      // 3. Issue wake grant and trigger client autoWake
      grantAndPublishWake(userId, conversationId);
      releaseCompletionClaim(userId, conversationId, completed.execId);
    } catch (err) {
      // Release so the next executor drain can retry the unacked completion.
      releaseCompletionClaim(userId, conversationId, completed.execId);
      console.error("[command-delivery] Failed to deliver completed background command:", err);
    }
  });
}
