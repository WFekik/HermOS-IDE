/**
 * Background-run reattachment for dropped SSE streams.
 *
 * When the client's SSE connection drops (sleep/resume, WebView2 throttling
 * of a minimized window, network blip) the server keeps executing — the chat
 * routes deliberately do NOT abort on client disconnect. The client must
 * therefore reattach to the still-running executor instead of declaring the
 * run dead: poll the conversation's `isAgentRunning` flag, keep
 * questions/permissions recovered while it runs, and reconcile the transcript
 * once the server run settles.
 *
 * A run is never polled forever in one handle: a stuck `isAgentRunning` flag
 * (hung provider, crashed worker) must not leave the composer in a permanent
 * spinner, and an unreachable server must surface as an error instead of
 * looking like a still-running agent. The idle deadline SLIDES on every
 * "running" probe (a legitimately long run is never declared settled), with
 * a much larger absolute cap that reports via `onTimeout` — never masquerading
 * as a settle — so callers can keep waiting loudly instead of finalizing a
 * live run.
 */
import { apiGet } from "@/lib/api-client";

export interface RunReattachHandle {
  stop: () => void;
}

/** Three-state probe: a transient fetch failure is "unreachable", not "idle". */
export type ServerRunState = "running" | "idle" | "unreachable";

/**
 * Server-side truth: is the executor still running for this conversation?
 * Probes with take=1 — the route handler otherwise loads up to 1000 messages
 * just to answer this boolean.
 */
export async function probeServerRun(conversationId: string): Promise<ServerRunState> {
  try {
    const snap = await apiGet<{ conversation?: { isAgentRunning?: boolean } }>(
      `/api/conversations/${encodeURIComponent(conversationId)}`,
      { query: { take: 1 } },
    );
    if (!snap || typeof snap !== "object" || !snap.conversation) return "unreachable";
    // A payload without a boolean flag is malformed, not proof of idleness.
    if (typeof snap.conversation.isAgentRunning !== "boolean") return "unreachable";
    return snap.conversation.isAgentRunning ? "running" : "idle";
  } catch {
    return "unreachable";
  }
}

export interface PollBackgroundRunOptions {
  intervalMs?: number;
  /** Idle safety valve: no "running" probe for this long ⇒ treated as settled. Slides on every running probe. */
  maxDurationMs?: number;
  /** Absolute cap even under continuous "running" probes; fires onTimeout. Defaults to 4×maxDurationMs. */
  absoluteMaxDurationMs?: number;
  /** Consecutive unreachable probes before the run is declared lost. */
  maxUnreachablePolls?: number;
  /** Called on every poll while the server run is still active. */
  onTick?: () => void;
  /** Called exactly once when the server run settles (no longer active). */
  onSettled?: () => void;
  /** Called exactly once when the absolute cap expires while still running. */
  onTimeout?: () => void;
  /** Called exactly once when the server stays unreachable past the tolerance. */
  onLost?: (reason: "unreachable") => void;
}

/**
 * Poll `isAgentRunning` until the background run settles. Idempotent stop;
 * never throws. The first probe runs immediately so a socket that drops at the
 * end of a run does not keep a spinner alive for a full interval. Overlapping
 * probes are skipped while one is in flight.
 */
export function pollBackgroundRun(
  conversationId: string,
  opts: PollBackgroundRunOptions = {},
): RunReattachHandle {
  const intervalMs = opts.intervalMs ?? 5_000;
  const maxDurationMs = opts.maxDurationMs ?? 30 * 60_000;
  const absoluteMaxDurationMs = opts.absoluteMaxDurationMs ?? maxDurationMs * 4;
  const maxUnreachablePolls = Math.max(1, opts.maxUnreachablePolls ?? 3);
  let stopped = false;
  let inFlight = false;
  let unreachablePolls = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let idleDeadline: ReturnType<typeof setTimeout> | null = null;
  let absoluteDeadline: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = (): void => {
    if (timer !== null) clearInterval(timer);
    if (idleDeadline !== null) clearTimeout(idleDeadline);
    if (absoluteDeadline !== null) clearTimeout(absoluteDeadline);
    timer = null;
    idleDeadline = null;
    absoluteDeadline = null;
  };

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearTimers();
  };

  const armIdleDeadline = (): void => {
    if (idleDeadline !== null) clearTimeout(idleDeadline);
    idleDeadline = setTimeout(() => {
      if (stopped) return;
      stop();
      opts.onSettled?.();
    }, maxDurationMs);
  };

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const state = await probeServerRun(conversationId);
      if (stopped) return;
      if (state === "running") {
        unreachablePolls = 0;
        armIdleDeadline();
        opts.onTick?.();
        return;
      }
      if (state === "idle") {
        stop();
        opts.onSettled?.();
        return;
      }
      unreachablePolls += 1;
      if (unreachablePolls >= maxUnreachablePolls) {
        stop();
        opts.onLost?.("unreachable");
      }
    } finally {
      inFlight = false;
    }
  };

  timer = setInterval(() => {
    void tick();
  }, intervalMs);
  armIdleDeadline();
  absoluteDeadline = setTimeout(() => {
    if (stopped) return;
    stop();
    if (opts.onTimeout) opts.onTimeout();
    else opts.onSettled?.();
  }, absoluteMaxDurationMs);
  void tick();

  return { stop };
}
