"use client";

import * as React from "react";
import { Play, Loader2, ChevronDown, X, AlertTriangle, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import type { CommandResult } from "@/components/workspace/types";
import { AnsiText } from "@/components/workspace/ansi-text";
import { getDefaultShell, type PlatformShell } from "@/lib/platform";
import { useTranslation } from "@/hooks/use-translation";
import { useAppStore } from "@/stores/app-store";
import {
  TerminalLineBuffer,
  formatDurationMs,
  streamTerminalCommand,
} from "@/lib/terminal-stream";
import {
  type QuickTask,
  discoverWorkspaceTasksViaApi,
} from "@/lib/workspace-tasks";

export interface CommandBarProps {
  disabled?: boolean;
  disabledReason?: string;
  cwdLabel?: string;
  onResult?: (result: CommandResult) => void;
}

interface StreamCommandResult extends CommandResult {
  durationMs?: number;
  running?: boolean;
  aborted?: boolean;
}

interface OutputState {
  id: string;
  command: string;
  result: StreamCommandResult;
}

const MAX_COMMAND_BAR_OUTPUTS = 25;
const MAX_COMMAND_BAR_LINES = 300;

let cmdBarSeq = 0;
function makeRunId(): string {
  cmdBarSeq += 1;
  return `cb-${Date.now().toString(36)}-${cmdBarSeq}`;
}

export function CommandBar({
  disabled,
  disabledReason,
  cwdLabel,
  onResult,
}: CommandBarProps) {
  const { t } = useTranslation();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const [input, setInput] = React.useState("");
  const [running, setRunning] = React.useState(false);
  const [outputs, setOutputs] = React.useState<OutputState[]>([]);
  const [open, setOpen] = React.useState(false);
  const [histIdx, setHistIdx] = React.useState<number | null>(null);
  const [shell] = React.useState<PlatformShell>(() => getDefaultShell());
  const [quickTasks, setQuickTasks] = React.useState<QuickTask[]>([]);
  const abortRef = React.useRef<AbortController | null>(null);
  const outputScrollRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  React.useEffect(() => {
    if (disabled || !activeWorkspace?.id) {
      setQuickTasks([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const tasks = await discoverWorkspaceTasksViaApi();
        if (!cancelled) setQuickTasks(tasks.slice(0, 6));
      } catch {
        if (!cancelled) setQuickTasks([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeWorkspace?.id, disabled]);

  React.useEffect(() => {
    if (!open) return;
    const el = outputScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [outputs, open]);

  const stop = React.useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const run = async (rawCommand: string) => {
    const command = rawCommand.trim();
    if (!command || disabled || running) return;
    setInput("");
    setHistIdx(null);
    setRunning(true);
    setOpen(true);

    const runId = makeRunId();
    const controller = new AbortController();
    abortRef.current = controller;

    const initialResult: StreamCommandResult = {
      ok: true,
      stdout: "",
      stderr: "",
      exitCode: 0,
      command,
      cwd: cwdLabel ?? "",
      running: true,
    };

    setOutputs((prev) =>
      [...prev, { id: runId, command, result: initialResult }].slice(-MAX_COMMAND_BAR_OUTPUTS),
    );

    const lineBuffer = new TerminalLineBuffer({
      maxLines: MAX_COMMAND_BAR_LINES,
      createId: makeRunId,
    });
    let rafHandle: number | null = null;
    let settledCwd = cwdLabel ?? "";

    const patchRunOutput = (patch: Partial<StreamCommandResult>) => {
      const stdout = lineBuffer.getJoinedText("out");
      const stderr = lineBuffer.getJoinedText("err");
      setOutputs((prev) =>
        prev.map((item) =>
          item.id === runId
            ? {
                ...item,
                result: {
                  ...item.result,
                  stdout,
                  stderr,
                  cwd: settledCwd,
                  ...patch,
                },
              }
            : item,
        ),
      );
    };

    const scheduleFlush = () => {
      if (rafHandle !== null) return;
      if (typeof requestAnimationFrame === "function") {
        rafHandle = requestAnimationFrame(() => {
          rafHandle = null;
          patchRunOutput({ running: true });
        });
      } else {
        patchRunOutput({ running: true });
      }
    };

    const flushCancelRaf = () => {
      if (rafHandle !== null) {
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
    };

    try {
      const doneEvt = await streamTerminalCommand(
        { command, shell },
        {
          onStart: (evt) => {
            if (evt.cwd) settledCwd = evt.cwd;
          },
          onChunk: (stream, text) => {
            lineBuffer.append(stream, text);
            scheduleFlush();
          },
          onError: (message) => {
            lineBuffer.append("stderr", `${message}\n`);
            scheduleFlush();
          },
        },
        { signal: controller.signal },
      );

      flushCancelRaf();
      if (doneEvt?.cwd) settledCwd = doneEvt.cwd;

      const aborted = Boolean(controller.signal.aborted || doneEvt?.aborted);
      const finalResult: StreamCommandResult = {
        ok: aborted ? false : Boolean(doneEvt?.ok),
        blocked: doneEvt?.blocked,
        reason: aborted ? t("terminal_stopped") : doneEvt?.reason,
        stdout: lineBuffer.getJoinedText("out"),
        stderr: lineBuffer.getJoinedText("err"),
        exitCode: aborted ? 130 : (doneEvt?.exitCode ?? 1),
        command,
        cwd: settledCwd,
        durationMs: doneEvt?.durationMs,
        running: false,
        aborted,
      };
      patchRunOutput(finalResult);
      onResult?.(finalResult);
    } catch (e) {
      flushCancelRaf();
      const aborted =
        controller.signal.aborted ||
        (e instanceof Error && e.name === "AbortError");
      const message = aborted
        ? t("terminal_stopped")
        : e instanceof Error
          ? e.message
          : "request failed";
      if (!aborted) {
        lineBuffer.append("stderr", `${message}\n`);
      }
      const finalResult: StreamCommandResult = {
        ok: false,
        blocked: false,
        stdout: lineBuffer.getJoinedText("out"),
        stderr: lineBuffer.getJoinedText("err"),
        exitCode: aborted ? 130 : 1,
        command,
        cwd: settledCwd,
        reason: message,
        running: false,
        aborted,
      };
      patchRunOutput(finalResult);
      onResult?.(finalResult);
    } finally {
      flushCancelRaf();
      if (abortRef.current === controller) abortRef.current = null;
      setRunning(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.ctrlKey && e.key.toLowerCase() === "c" && running) {
      e.preventDefault();
      stop();
      return;
    }
    if (e.key === "Escape" && running) {
      e.preventDefault();
      stop();
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      void run(input);
      return;
    }
    if (e.key === "ArrowUp" && !e.shiftKey) {
      if (outputs.length === 0) return;
      e.preventDefault();
      const nextIdx =
        histIdx === null ? outputs.length - 1 : Math.max(0, histIdx - 1);
      setHistIdx(nextIdx);
      setInput(outputs[nextIdx].command);
      return;
    }
    if (e.key === "ArrowDown" && !e.shiftKey && histIdx !== null) {
      e.preventDefault();
      const nextIdx = histIdx + 1;
      if (nextIdx >= outputs.length) {
        setHistIdx(null);
        setInput("");
      } else {
        setHistIdx(nextIdx);
        setInput(outputs[nextIdx].command);
      }
    }
  };

  const lastOutput = outputs.length > 0 ? outputs[outputs.length - 1] : null;
  const lastDuration = formatDurationMs(lastOutput?.result.durationMs);

  return (
    <div className="flex flex-col border-t bg-card shrink-0">
      <Collapsible
        open={open && (outputs.length > 0 || running)}
        onOpenChange={setOpen}
      >
        <div className="flex items-center justify-between px-3 py-1 text-[10px] uppercase tracking-wide text-muted-foreground shrink-0">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="flex items-center gap-1 hover:text-foreground"
              aria-label={open ? t("hide_output") : t("show_output")}
              disabled={outputs.length === 0 && !running}
            >
              <ChevronDown
                className={cn(
                  "size-3 transition-transform",
                  open && "rotate-180",
                )}
              />
              <span>{t("output")}</span>
              <span className="text-[10px] text-muted-foreground/60">
                ({outputs.length})
              </span>
              {lastOutput && !lastOutput.result.running && (
                <Badge
                  variant="outline"
                  className={cn(
                    "ms-1 h-3.5 px-1 text-[9px] font-mono",
                    lastOutput.result.exitCode === 0
                      ? "border-brand/40 text-brand"
                      : "border-destructive/40 text-destructive",
                  )}
                >
                  exit {lastOutput.result.exitCode}
                  {lastDuration ? ` · ${lastDuration}` : ""}
                </Badge>
              )}
              {lastOutput?.result.running && (
                <Badge
                  variant="outline"
                  className="ms-1 h-3.5 px-1 text-[9px] font-mono border-brand/40 text-brand"
                >
                  {t("terminal_running")}
                </Badge>
              )}
            </button>
          </CollapsibleTrigger>
          <div className="flex items-center gap-2">
            <span className="font-mono text-[9px] text-muted-foreground/70 lowercase">
              {shell}
            </span>
            {outputs.length > 0 && !running && (
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground"
                onClick={() => {
                  setOutputs([]);
                  setOpen(false);
                }}
                aria-label={t("clear_output")}
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        </div>
        <CollapsibleContent>
          <div
            ref={outputScrollRef}
            className="border-t bg-card text-card-foreground max-h-56 overflow-y-auto"
          >
            <div className="px-3 py-2 font-mono text-[11px] leading-relaxed space-y-3">
              {outputs.map((out) => (
                <CommandOutput key={out.id} output={out} />
              ))}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>

      {quickTasks.length > 0 && !disabled && (
        <div className="flex items-center gap-1 px-3 py-1 border-t border-border/30 bg-muted/20 overflow-x-auto no-scrollbar">
          {quickTasks.map((task) => (
            <button
              key={task.command}
              type="button"
              disabled={running}
              onClick={() => void run(task.command)}
              className="inline-flex items-center gap-1 shrink-0 rounded border border-border/60 bg-background/80 px-1.5 py-0.5 font-mono text-[10px] text-foreground/85 hover:bg-accent disabled:opacity-40"
              title={task.toolchain ? `${task.toolchain}: ${task.command}` : task.command}
            >
              <Play className="size-2.5 text-muted-foreground" />
              <span>{task.label}</span>
            </button>
          ))}
        </div>
      )}

      <div className="flex h-10 items-center gap-2 px-3 border-t border-border/40 shrink-0 relative z-10 bg-card">
        <span className="font-mono text-xs text-brand select-none" aria-hidden>
          &gt;
        </span>
        <Input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={disabled}
          readOnly={running}
          spellCheck={false}
          autoComplete="off"
          className="h-7 flex-1 border-0 bg-transparent px-0 font-mono text-xs shadow-none focus-visible:ring-0"
          placeholder={
            disabled
              ? (disabledReason ?? t("open_folder_to_run_commands"))
              : running
                ? t("running_ellipsis")
                : t("run_command_in_workspace")
          }
          aria-label={t("workspace_command")}
          title={disabled ? disabledReason : undefined}
        />
        {running ? (
          <Button
            size="sm"
            variant="destructive"
            className="h-7 gap-1 px-2 text-[11px] shrink-0"
            onClick={stop}
            aria-label={t("terminal_stop")}
          >
            <Square className="size-3" />
            {t("terminal_stop")}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="default"
            className="h-7 gap-1 px-2 text-[11px] bg-brand text-brand-foreground hover:bg-brand/90 shrink-0"
            onClick={() => void run(input)}
            disabled={disabled || !input.trim()}
            aria-label={t("run_command")}
          >
            <Play className="size-3" />
            {t("run")}
          </Button>
        )}
      </div>
    </div>
  );
}

function CommandOutput({ output }: { output: OutputState }) {
  const { t } = useTranslation();
  const { result } = output;
  const exitCode = result.exitCode ?? 0;
  const dur = formatDurationMs(result.durationMs);
  return (
    <div className="rounded border border-border/40 bg-muted/30 p-2 space-y-1.5 font-mono text-xs my-1">
      <div className="flex items-center gap-2">
        {result.running ? (
          <Badge
            variant="outline"
            className="text-[10px] h-4 font-mono border shrink-0 text-brand bg-brand/10 border-brand/20 gap-1"
          >
            <Loader2 className="size-2.5 animate-spin" />
            {t("terminal_running")}
          </Badge>
        ) : (
          <Badge
            variant="outline"
            className={cn(
              "text-[10px] h-4 font-mono border shrink-0",
              exitCode === 0
                ? "text-success bg-success/10 border-success/20"
                : "text-destructive bg-destructive/10 border-destructive/20",
            )}
          >
            {result.aborted ? t("terminal_stopped") : `exit ${exitCode}`}
            {dur ? ` · ${dur}` : ""}
          </Badge>
        )}
        <span className="text-brand font-bold select-none">$</span>
        <span className="break-all text-foreground font-semibold min-w-0 flex-1">
          {output.command}
        </span>
      </div>
      {result.blocked && result.reason && (
        <div className="flex items-start gap-1.5 text-warning bg-warning/10 p-1.5 rounded">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" />
          <span className="break-all">{result.reason}</span>
        </div>
      )}
      {result.stdout && (
        <pre className="whitespace-pre-wrap break-all text-foreground bg-muted/50 rounded p-1.5 max-h-64 overflow-y-auto">
          <AnsiText text={result.stdout} />
        </pre>
      )}
      {result.stderr && (
        <pre className="whitespace-pre-wrap break-all text-destructive bg-destructive/5 rounded p-1.5 max-h-64 overflow-y-auto">
          <AnsiText text={result.stderr} />
        </pre>
      )}
      {!result.running && !result.blocked && !result.stdout && !result.stderr && (
        <pre className="text-muted-foreground text-[11px] italic">
          {t("no_output_produced")}
        </pre>
      )}
      {result.cwd && (
        <div className="pt-0.5 text-[10px] text-muted-foreground/70">
          cwd: <span className="font-mono">{result.cwd}</span>
        </div>
      )}
    </div>
  );
}
