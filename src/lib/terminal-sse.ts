import type { NextRequest } from "next/server";
import { runCommandWs } from "@/lib/workspace";
import { ok, audit } from "@/app/api/_lib/helpers";
import type { TerminalStreamEvent } from "@/lib/terminal-stream";
import type { TerminalResponse } from "@/lib/types";

const KEEPALIVE_INTERVAL_MS = 15_000;

export interface RunWorkspaceCommandResponseOptions {
  req: NextRequest;
  userId: string;
  wsName: string;
  rootDir?: string;
  command: string;
  shell?: string;
  includeCwd?: boolean;
  auditAction: "terminal_run" | "workspace_command";
  ip: string;
}

/**
 * Shared execution handler for `/api/terminal/run` and `/api/workspace/command`.
 * - When `Accept` includes `text/event-stream`, returns a zero-buffering SSE
 *   `ReadableStream` flushing stdout/stderr chunks in real time, keepalive pings,
 *   and instant abort/cancel process-tree termination.
 * - Otherwise returns the backward-compatible JSON `TerminalResponse`.
 */
export async function runWorkspaceCommandResponse(
  opts: RunWorkspaceCommandResponseOptions,
): Promise<Response> {
  const { req, userId, wsName, rootDir, command, shell, includeCwd, auditAction, ip } = opts;
  const accept = (req.headers.get("accept") ?? "").toLowerCase();
  const wantsStream = accept.includes("text/event-stream");
  const startedAt = Date.now();

  const recordAudit = async (res: { ok: boolean; blocked?: boolean; exitCode: number }) => {
    try {
      await audit(
        userId,
        auditAction,
        JSON.stringify({
          command: command.slice(0, 200),
          ...(shell ? { shell } : {}),
          ok: res.ok,
          blocked: res.blocked ?? false,
          exitCode: res.exitCode,
        }),
        ip,
      );
    } catch {
      /* best-effort audit */
    }
  };

  if (!wantsStream) {
    const exec = await runCommandWs(userId, wsName, command, {
      rootDir,
      shell,
      signal: req.signal,
    });
    const durationMs = exec.durationMs ?? Date.now() - startedAt;
    await recordAudit(exec);

    const payload: TerminalResponse & { cwd?: string; durationMs?: number } = {
      ok: exec.ok,
      stdout: exec.stdout,
      stderr: exec.stderr,
      exitCode: exec.exitCode,
      command: exec.command,
      blocked: exec.blocked,
      reason: exec.reason,
      durationMs,
      ...(includeCwd ? { cwd: exec.cwd } : {}),
    };
    return ok(payload);
  }

  const encoder = new TextEncoder();
  const streamAbort = new AbortController();
  const onReqAbort = () => streamAbort.abort();
  if (req.signal.aborted) {
    streamAbort.abort();
  } else {
    req.signal.addEventListener("abort", onReqAbort, { once: true });
  }

  let closed = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const safeEnqueue = (raw: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(raw));
        } catch {
          closed = true;
        }
      };

      const sendEvent = (evt: TerminalStreamEvent) => {
        safeEnqueue(`data: ${JSON.stringify(evt)}\n\n`);
      };

      const cleanup = () => {
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        req.signal.removeEventListener("abort", onReqAbort);
      };

      const closeController = () => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      // Flush stream headers and start metadata immediately before child output begins.
      sendEvent({
        type: "start",
        command,
        shell,
        ...(includeCwd && rootDir ? { cwd: rootDir } : {}),
        startedAt,
      });

      keepaliveTimer = setInterval(() => {
        safeEnqueue(": keepalive\n\n");
      }, KEEPALIVE_INTERVAL_MS);
      keepaliveTimer.unref?.();

      let streamedChunk = false;

      void (async () => {
        try {
          const exec = await runCommandWs(userId, wsName, command, {
            rootDir,
            shell,
            signal: streamAbort.signal,
            onOutput: (streamKind, text) => {
              if (!text) return;
              streamedChunk = true;
              sendEvent({ type: "chunk", stream: streamKind, text });
            },
          });

          // Built-in pseudo-commands (e.g. `help`, `clear`) return synchronously without firing onOutput.
          if (!streamedChunk && !exec.blocked) {
            if (exec.stdout) sendEvent({ type: "chunk", stream: "stdout", text: exec.stdout });
            if (exec.stderr) sendEvent({ type: "chunk", stream: "stderr", text: exec.stderr });
          }

          const durationMs = exec.durationMs ?? Date.now() - startedAt;
          sendEvent({
            type: "done",
            ok: exec.ok,
            exitCode: exec.exitCode,
            durationMs,
            command: exec.command,
            ...(includeCwd ? { cwd: exec.cwd } : {}),
            blocked: exec.blocked,
            reason: exec.reason,
            aborted: streamAbort.signal.aborted,
          });
          await recordAudit(exec);
        } catch (err) {
          const message = err instanceof Error ? err.message : "Terminal execution failed";
          sendEvent({ type: "error", message });
          sendEvent({
            type: "done",
            ok: false,
            exitCode: 1,
            durationMs: Date.now() - startedAt,
            command,
            ...(includeCwd && rootDir ? { cwd: rootDir } : {}),
            reason: message,
          });
        } finally {
          closeController();
        }
      })();
    },
    cancel() {
      closed = true;
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      req.signal.removeEventListener("abort", onReqAbort);
      streamAbort.abort();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
