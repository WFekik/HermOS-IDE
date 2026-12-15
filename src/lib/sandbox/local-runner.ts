import { spawn } from "child_process";
import {
  ISandboxRunner,
  OutputStreamKind,
  SandboxExecutionRequest,
  SandboxExecutionResult,
} from "./types";

const MAX_OUTPUT = 10 * 1024 * 1024;
const ABORT_SETTLE_GRACE_MS = 300;

/**
 * Robust cross-platform process termination helper.
 * Uses async `taskkill` on Windows to terminate subprocess trees without blocking
 * the event loop, and SIGKILL on POSIX.
 * PID-reuse-safe: verifies the Node handle is still alive (killed/exitCode) before
 * issuing `taskkill /PID`.
 */
function killProcess(pid?: number, child?: ReturnType<typeof spawn>): void {
  if (child && (child.killed || child.exitCode !== null)) return;
  const fallbackKill = () => {
    try {
      if (!child || (!child.killed && child.exitCode === null)) {
        child?.kill("SIGKILL");
      }
    } catch {
      try {
        child?.kill();
      } catch {
        /* ignore */
      }
    }
  };
  if (!pid) {
    fallbackKill();
    return;
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", fallbackKill);
      killer.on("close", (code) => {
        if (code !== 0) fallbackKill();
      });
      killer.unref?.();
      return;
    } catch {
      fallbackKill();
      return;
    }
  }
  // POSIX: kill the entire process group (grandchildren included).
  // `detached: true` at spawn makes this child a process group leader,
  // so -pid addresses the whole group, not just the wrapper shell.
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    /* process group may already be dead; fall through to direct-child kill */
  }
  fallbackKill();
}

/**
 * Single-User Desktop / Local Dev Runner.
 * Executes on loopback machine inside the user's local workspace.
 */
export class LocalSandboxRunner implements ISandboxRunner {
  readonly mode = "local" as const;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async executeCommand(
    req: SandboxExecutionRequest,
    onProgress?: (chunk: string) => void,
  ): Promise<SandboxExecutionResult> {
    const startTime = Date.now();
    const isWin = process.platform === "win32";
    const timeoutMs = req.timeoutMs ?? 30000;

    if (req.signal?.aborted) {
      return {
        ok: false,
        stdout: "",
        stderr: "Command aborted before execution",
        exitCode: 124,
        error: "Command aborted before execution",
        durationMs: 0,
      };
    }

    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let aborted = false;
      let truncated = false;
      let settled = false;
      let abortSettleTimer: NodeJS.Timeout | null = null;

      const emitChunk = (stream: OutputStreamKind, text: string) => {
        if (!text) return;
        const cur = stream === "stdout" ? stdout : stderr;
        const remaining = MAX_OUTPUT - cur.length;
        if (remaining <= 0) {
          truncated = true;
          return;
        }
        const bounded = text.length <= remaining ? text : text.slice(0, remaining);
        if (text.length > remaining) truncated = true;
        if (stream === "stdout") stdout += bounded;
        else stderr += bounded;
        req.onOutput?.(stream, bounded);
        onProgress?.(bounded);
      };

      let child: ReturnType<typeof spawn>;
      try {
        const spawnEnv: Record<string, string | undefined> = { ...(req.env || process.env) };
        if (!req.env?.NODE_ENV && spawnEnv.NODE_ENV === "production") {
          spawnEnv.NODE_ENV = "development";
        }
        // Hint runtimes (especially Python) to flush stdout/stderr immediately when piped.
        if (!spawnEnv.PYTHONUNBUFFERED) spawnEnv.PYTHONUNBUFFERED = "1";
        if (!spawnEnv.PYTHONIOENCODING) spawnEnv.PYTHONIOENCODING = "utf-8";

        child = isWin
          ? spawn(
              "powershell.exe",
              ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", req.command],
              {
                cwd: req.cwd,
                env: spawnEnv as NodeJS.ProcessEnv,
                windowsHide: true,
              },
            )
          : spawn(req.command, [], {
              cwd: req.cwd,
              env: spawnEnv as NodeJS.ProcessEnv,
              shell: "/bin/sh",
              windowsHide: true,
              // detached: true makes the child a process group leader on POSIX
              // so we can kill the whole process tree (grandchildren included)
              // via process.kill(-pid, ...) instead of only the direct child.
              detached: true,
            });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return resolve({
          ok: false,
          stdout: "",
          stderr: `Failed to start process: ${message}`,
          exitCode: 1,
          error: message,
          durationMs: Date.now() - startTime,
        });
      }

      const finish = (result: SandboxExecutionResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (abortSettleTimer) clearTimeout(abortSettleTimer);
        if (req.signal) {
          req.signal.removeEventListener("abort", abortHandler);
        }
        resolve(result);
      };

      const abortHandler = () => {
        aborted = true;
        killProcess(child.pid, child);
        abortSettleTimer = setTimeout(() => {
          try {
            child.stdout?.destroy();
          } catch {}
          try {
            child.stderr?.destroy();
          } catch {}
          finish({
            ok: false,
            stdout,
            stderr: stderr + "\nCommand aborted",
            exitCode: 124,
            error: "Command aborted",
            durationMs: Date.now() - startTime,
          });
        }, ABORT_SETTLE_GRACE_MS);
        abortSettleTimer.unref?.();
      };

      if (req.signal) {
        req.signal.addEventListener("abort", abortHandler, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        killProcess(child.pid, child);
      }, timeoutMs);
      timer.unref?.();

      const decoders: Record<OutputStreamKind, TextDecoder> = {
        stdout: new TextDecoder("utf-8"),
        stderr: new TextDecoder("utf-8"),
      };

      const attachStream = (stream: NodeJS.ReadableStream | null | undefined, kind: OutputStreamKind) => {
        stream?.on("data", (chunk: Buffer) => {
          const text = decoders[kind].decode(chunk, { stream: true });
          emitChunk(kind, text);
        });
      };

      attachStream(child.stdout, "stdout");
      attachStream(child.stderr, "stderr");

      const flushDecoders = () => {
        emitChunk("stdout", decoders.stdout.decode());
        emitChunk("stderr", decoders.stderr.decode());
      };

      child.on("close", (code) => {
        flushDecoders();

        if (aborted) {
          finish({
            ok: false,
            stdout,
            stderr: stderr + "\nCommand aborted",
            exitCode: 124,
            error: "Command aborted",
            durationMs: Date.now() - startTime,
          });
          return;
        }

        if (timedOut) {
          finish({
            ok: false,
            stdout,
            stderr: stderr + `\nCommand timed out after ${timeoutMs}ms`,
            exitCode: 124,
            error: `Command timed out after ${timeoutMs}ms`,
            durationMs: Date.now() - startTime,
          });
          return;
        }

        finish({
          ok: code === 0,
          stdout: truncated ? stdout + "\n...[output truncated - cap reached]\n" : stdout,
          stderr: truncated ? stderr + "\n...[output truncated - cap reached]\n" : stderr,
          exitCode: code ?? 0,
          durationMs: Date.now() - startTime,
        });
      });

      child.on("error", (err) => {
        flushDecoders();
        finish({
          ok: false,
          stdout,
          stderr: stderr + `\nFailed to start process: ${err.message}`,
          exitCode: 1,
          error: err.message,
          durationMs: Date.now() - startTime,
        });
      });
    });
  }
}
