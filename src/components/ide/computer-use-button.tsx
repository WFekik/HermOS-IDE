"use client";

import * as React from "react";
import {
  MousePointerClick,
  Play,
  Pause,
  Square,
  Eye,
  Hand,
  Zap,
  Loader2,
  Minimize2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { HermOSLogo } from "@/components/brand/hermos-logo";
import {
  getComputerCapabilities,
  getComputerSession,
  openComputerFloatingBar,
  pauseComputerSession,
  startComputerSession,
  stopComputerSession,
  type ComputerSessionMode,
  type ComputerSessionSnapshot,
} from "@/lib/computer-use";
import { isTauri } from "@/lib/tauri";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

const MODE_OPTIONS: ReadonlyArray<{
  id: ComputerSessionMode;
  label: string;
  icon: React.ElementType;
}> = [
  { id: "observe", label: "Observe", icon: Eye },
  { id: "ask", label: "Ask", icon: Hand },
  { id: "autonomous", label: "Auto", icon: Zap },
];

export function ComputerUseButton() {
  const [open, setOpen] = React.useState(false);
  const [supported, setSupported] = React.useState<boolean | null>(null);
  const [unavailableReason, setUnavailableReason] = React.useState<string | null>(null);
  const [session, setSession] = React.useState<ComputerSessionSnapshot | null>(null);
  const [mode, setMode] = React.useState<ComputerSessionMode>("ask");
  const [busy, setBusy] = React.useState(false);

  const sync = React.useCallback(async () => {
    try {
      const [c, s] = await Promise.all([getComputerCapabilities(), getComputerSession()]);
      setSupported(Boolean(c?.supported));
      setUnavailableReason(c?.supported ? null : (c?.backend ?? "Unavailable on this host."));
      setSession(s);
      if (s?.mode) setMode(s.mode);
    } catch (e) {
      setSupported(false);
      setUnavailableReason(e instanceof Error ? e.message : String(e));
    }
  }, []);

  React.useEffect(() => {
    if (!open) return;
    void sync();
  }, [open, sync]);

  const isActive = session?.phase === "observing" || session?.phase === "acting";
  const isPaused = session?.phase === "paused_by_user";

  const handleStart = async () => {
    setBusy(true);
    try {
      const next = await startComputerSession(mode);
      setSession(next);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handlePause = async () => {
    setBusy(true);
    try {
      setSession(await pauseComputerSession("Paused from top bar."));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setBusy(true);
    try {
      setSession(await stopComputerSession());
    } finally {
      setBusy(false);
    }
  };

  const handleFloatBar = async () => {
    setBusy(true);
    try {
      if (!isActive && supported) {
        setSession(await startComputerSession(mode));
      }
      setOpen(false);
      await openComputerFloatingBar();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const badgeLabel = isActive
    ? "Active"
    : isPaused
      ? "Paused"
      : supported === false
        ? "Unavailable"
        : "Ready";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              size="sm"
              className={cn(
                "h-6 gap-1 px-1.5 text-[11px] rounded-md border-border/60 bg-muted/40 hover:bg-muted/70 text-foreground/85 hover:text-foreground transition-colors",
                (open || isActive) && "border-brand/50 bg-brand/10 text-brand",
              )}
              aria-label="Computer Use"
              data-testid="top-bar-computer-use-btn"
            >
              <MousePointerClick className="size-3 shrink-0" />
              {isActive && (
                <span className="size-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0" aria-hidden />
              )}
              <span className="hidden lg:inline whitespace-nowrap">Computer Use</span>
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>Computer Use · {badgeLabel}</TooltipContent>
      </Tooltip>

      <PopoverContent align="center" sideOffset={6} className="w-[292px] p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <HermOSLogo size={20} />
            <span className="text-xs font-semibold">Computer Use</span>
            <Badge
              variant={isActive ? "default" : "outline"}
              className={cn(
                "h-4 px-1.5 text-[9px]",
                isActive
                  ? "bg-emerald-600 text-white"
                  : isPaused
                    ? "border-amber-500/40 text-amber-500"
                    : "",
              )}
            >
              {badgeLabel}
            </Badge>
          </div>
          <kbd className="rounded border bg-muted/60 px-1 py-0.5 text-[9px] font-mono text-muted-foreground">
            Esc Esc
          </kbd>
        </div>

        {supported === false ? (
          <p className="text-[11px] text-muted-foreground rounded-md border border-dashed p-2.5">
            {unavailableReason}
          </p>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-1 rounded-md bg-muted/40 p-0.5">
              {MODE_OPTIONS.map((opt) => {
                const Icon = opt.icon;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={isActive}
                    onClick={() => setMode(opt.id)}
                    title={isActive ? "Stop session to change mode" : opt.label}
                    className={cn(
                      "flex items-center justify-center gap-1 rounded py-1 text-[11px] font-medium transition-colors disabled:opacity-60 disabled:cursor-not-allowed",
                      mode === opt.id
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Icon className="size-3" />
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1.5">
              {!isActive ? (
                <Button
                  size="sm"
                  className="flex-1 h-7 text-xs gap-1"
                  disabled={busy || supported === null}
                  onClick={() => void handleStart()}
                >
                  {busy ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
                  Start
                </Button>
              ) : (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    className="flex-1 h-7 text-xs gap-1"
                    disabled={busy}
                    onClick={() => void handlePause()}
                  >
                    <Pause className="size-3" /> Pause
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    className="h-7 text-xs gap-1 px-2.5"
                    disabled={busy}
                    onClick={() => void handleStop()}
                  >
                    <Square className="size-3 fill-current" /> Stop
                  </Button>
                </>
              )}
            </div>

            <Button
              size="sm"
              variant="secondary"
              className="w-full h-7 text-xs gap-1.5"
              disabled={busy}
              onClick={() => void handleFloatBar()}
            >
              <Minimize2 className="size-3" />
              {isTauri() ? "Minimize & Float Bar" : "Float Mini Bar"}
            </Button>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
