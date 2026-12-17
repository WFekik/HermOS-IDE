"use client";

import * as React from "react";
import {
  Terminal as TerminalIcon,
  Trash2,
  CornerDownLeft,
  AlertTriangle,
  ChevronDown,
  Check,
  Square,
  Plus,
  X,
  Play,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { useAppStore } from "@/stores/app-store";
import { useTranslation } from "@/hooks/use-translation";
import { tOr } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { getPlatformShells, getDefaultShell } from "@/lib/platform";
import { AnsiText } from "@/components/workspace/ansi-text";
import {
  type QuickTask,
  discoverWorkspaceTasksViaApi,
  loadCustomQuickTasks,
  saveCustomQuickTasks,
} from "@/lib/workspace-tasks";
import {
  TerminalLineBuffer,
  formatDurationMs,
  streamTerminalCommand,
} from "@/lib/terminal-stream";
import type { TerminalRequest } from "@/lib/types";

type Shell = TerminalRequest["shell"];
type LinePayload =
  | { kind: "in"; text: string; shell: Shell }
  | { kind: "out"; text: string }
  | { kind: "err"; text: string }
  | { kind: "warn"; text: string }
  | { kind: "banner"; text: string };

type Line = { id: string } & LinePayload;

interface TerminalTab {
  id: string;
  title: string;
  shell: Shell;
  lines: Line[];
  history: string[];
}

const PROMPTS: Record<Shell, string> = {
  bash: "$",
  zsh: "%",
  pwsh: "PS>",
  cmd: "C:\\>",
};

const MAX_VISIBLE_LINES = 1000;
const MAX_PERSISTED_LINES = 200;
const MAX_PERSISTED_HISTORY = 50;

const inFlightOutputCache = new Map<string, Line[]>();
const inFlightTabIds = new Set<string>();
// Hard bound so the module-level cache cannot grow without limit even while
// commands are in flight (a stray entry is a bounded 1000-line snapshot).
const MAX_IN_FLIGHT_CACHE_ENTRIES = 32;
const pruneInFlightOutputCache = () => {
  while (inFlightOutputCache.size > MAX_IN_FLIGHT_CACHE_ENTRIES) {
    const oldest = inFlightOutputCache.keys().next();
    if (oldest.done) break;
    inFlightOutputCache.delete(oldest.value);
  }
};
const flightKey = (wsId: string | null | undefined, tabId: string) =>
  `${wsId ?? "__default__"}::${tabId}`;

function makeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `term-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeLine(payload: LinePayload): Line {
  return { id: makeId(), ...payload };
}

function createTab(
  index: number,
  shell: Shell,
  welcomeText: string,
): TerminalTab {
  return {
    id: makeId(),
    title: `${shell} #${index}`,
    shell,
    lines: [makeLine({ kind: "banner", text: welcomeText })],
    history: [],
  };
}

function storageKeyForWorkspace(wsId: string | null | undefined): string {
  return `hermos:terminal:tabs:${wsId || "__default__"}`;
}

function loadSavedTabs(
  wsId: string | null | undefined,
  defaultShell: Shell,
  welcomeText: string,
): TerminalTab[] {
  if (typeof window === "undefined") {
    return [createTab(1, defaultShell, welcomeText)];
  }
  try {
    const raw = window.localStorage.getItem(storageKeyForWorkspace(wsId));
    if (!raw) return [createTab(1, defaultShell, welcomeText)];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return [createTab(1, defaultShell, welcomeText)];
    }
    const valid: TerminalTab[] = parsed
      .slice(0, 8)
      .map((item, idx) => {
        const t = item as Partial<TerminalTab>;
        const shell: Shell =
          t.shell === "bash" ||
          t.shell === "zsh" ||
          t.shell === "pwsh" ||
          t.shell === "cmd"
            ? t.shell
            : defaultShell;
        return {
          id: typeof t.id === "string" ? t.id : makeId(),
          title:
            typeof t.title === "string" && t.title.trim()
              ? t.title
              : `${shell} #${idx + 1}`,
          shell,
          lines: Array.isArray(t.lines)
            ? t.lines.slice(-MAX_PERSISTED_LINES)
            : [makeLine({ kind: "banner", text: welcomeText })],
          history: Array.isArray(t.history)
            ? t.history.slice(-MAX_PERSISTED_HISTORY)
            : [],
        };
      });
    return valid.length > 0 ? valid : [createTab(1, defaultShell, welcomeText)];
  } catch {
    return [createTab(1, defaultShell, welcomeText)];
  }
}

function withCachedOutput(
  tabs: TerminalTab[],
  wsId: string | null | undefined,
): TerminalTab[] {
  return tabs.map((tab) => {
    const cached = inFlightOutputCache.get(flightKey(wsId, tab.id));
    return cached ? { ...tab, lines: cached } : tab;
  });
}

export function TerminalPanel() {
  const { t, language } = useTranslation();
  const langKey = language ?? "en";

  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const availableShells = React.useMemo(() => getPlatformShells(), []);
  const defaultShell = React.useMemo(() => getDefaultShell(), []);
  const welcomeText = t("terminal_welcome");

  const [tabs, setTabs] = React.useState<TerminalTab[]>(() =>
    withCachedOutput(loadSavedTabs(activeWorkspace?.id, defaultShell, welcomeText), activeWorkspace?.id),
  );
  const [activeTabId, setActiveTabId] = React.useState<string>(
    () => tabs[0]?.id ?? "",
  );
  const [inputByTab, setInputByTab] = React.useState<Record<string, string>>(
    {},
  );
  const [histIdxByTab, setHistIdxByTab] = React.useState<
    Record<string, number | null>
  >({});
  const [busyTabIds, setBusyTabIds] = React.useState<Record<string, boolean>>(
    () => {
      const initial: Record<string, boolean> = {};
      const ws = activeWorkspace?.id;
      for (const key of inFlightTabIds) {
        const sep = key.lastIndexOf("::");
        if (sep === -1) continue;
        const wsPart = key.slice(0, sep);
        const tabPart = key.slice(sep + 2);
        if ((wsPart === "__default__" ? undefined : wsPart) === ws) {
          initial[tabPart] = true;
        }
      }
      return initial;
    },
  );
  const [detectedTasks, setDetectedTasks] = React.useState<QuickTask[]>([]);
  const [customTasks, setCustomTasks] = React.useState<QuickTask[]>([]);
  const [addingTask, setAddingTask] = React.useState(false);
  const [newTaskLabel, setNewTaskLabel] = React.useState("");
  const [newTaskCommand, setNewTaskCommand] = React.useState("");

  const quickTasks = React.useMemo(
    () => [...detectedTasks, ...customTasks],
    [detectedTasks, customTasks],
  );

  const abortMapRef = React.useRef<Map<string, AbortController>>(new Map());
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = React.useRef(true);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const tabListRef = React.useRef<HTMLDivElement | null>(null);

  // Mount-state gate for the module-level in-flight output cache: a completed
  // command deletes its cache entry only while a panel is mounted; an
  // unmounted panel's remount replays the entry (see withCachedOutput).
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Restore saved sessions when switching workspaces
  const prevWsIdRef = React.useRef<string | null | undefined>(
    activeWorkspace?.id,
  );
  const restoredForWsRef = React.useRef<string | null | undefined>(
    activeWorkspace?.id,
  );
  const restoredTabsRef = React.useRef<TerminalTab[] | null>(null);

  React.useEffect(() => {
    if (prevWsIdRef.current === activeWorkspace?.id) return;
    prevWsIdRef.current = activeWorkspace?.id;
    // Keep in-flight commands alive across workspace switches; their streamed
    // output keeps accumulating in the module cache and is replayed on return.
    setInputByTab({});
    setHistIdxByTab({});
    setBusyTabIds({});
    const restored = withCachedOutput(
      loadSavedTabs(activeWorkspace?.id, defaultShell, welcomeText),
      activeWorkspace?.id,
    );
    restoredTabsRef.current = restored;
    setTabs(restored);
    const busy: Record<string, boolean> = {};
    for (const key of inFlightTabIds) {
      const sep = key.lastIndexOf("::");
      if (sep === -1) continue;
      const wsPart = key.slice(0, sep);
      const tabPart = key.slice(sep + 2);
      if ((wsPart === "__default__" ? undefined : wsPart) === activeWorkspace?.id) {
        busy[tabPart] = true;
      }
    }
    setBusyTabIds(busy);
    setActiveTabId(restored[0]?.id ?? "");
  }, [activeWorkspace?.id, defaultShell, welcomeText]);

  // Persist tabs/history safely to localStorage only after workspace restore commits
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    if (restoredForWsRef.current !== activeWorkspace?.id) {
      if (tabs !== restoredTabsRef.current) return;
      restoredForWsRef.current = activeWorkspace?.id;
    }
    try {
      const compact = tabs.slice(0, 8).map((tab) => ({
        ...tab,
        lines: tab.lines.slice(-MAX_PERSISTED_LINES),
        history: tab.history.slice(-MAX_PERSISTED_HISTORY),
      }));
      window.localStorage.setItem(
        storageKeyForWorkspace(activeWorkspace?.id),
        JSON.stringify(compact),
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [tabs, activeWorkspace?.id]);

  // Discover workspace scripts/commands from the file tree without blind 404 probes
  React.useEffect(() => {
    const wsId = activeWorkspace?.id;
    if (!wsId) {
      setDetectedTasks([]);
      setCustomTasks([]);
      setAddingTask(false);
      return;
    }
    setCustomTasks(loadCustomQuickTasks(wsId));
    let cancelled = false;
    void (async () => {
      try {
        const tasks = await discoverWorkspaceTasksViaApi();
        if (!cancelled) setDetectedTasks(tasks);
      } catch {
        if (!cancelled) setDetectedTasks([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeWorkspace?.id]);

  const handleAddCustomTask = React.useCallback(
    (e?: React.FormEvent) => {
      e?.preventDefault();
      const wsId = activeWorkspace?.id;
      const command = newTaskCommand.trim();
      const label = (newTaskLabel.trim() || command.split(/\s+/)[0] || "task").slice(0, 32);
      if (!wsId || !command) return;
      const next = [
        ...customTasks.filter((t) => t.command !== command),
        { label, command, custom: true },
      ];
      setCustomTasks(next);
      saveCustomQuickTasks(wsId, next);
      setNewTaskLabel("");
      setNewTaskCommand("");
      setAddingTask(false);
    },
    [activeWorkspace?.id, customTasks, newTaskCommand, newTaskLabel],
  );

  const handleRemoveCustomTask = React.useCallback(
    (command: string) => {
      const wsId = activeWorkspace?.id;
      const next = customTasks.filter((t) => t.command !== command);
      setCustomTasks(next);
      saveCustomQuickTasks(wsId, next);
    },
    [activeWorkspace?.id, customTasks],
  );

  const activeTab =
    tabs.find((tab) => tab.id === activeTabId) ?? tabs[0] ?? null;
  const effectiveTabId = activeTab?.id ?? "";
  const rawShell = activeTab?.shell ?? defaultShell;
  const shell: Shell = availableShells.some((s) => s.value === rawShell)
    ? rawShell
    : defaultShell;
  const lines = activeTab?.lines ?? [];
  const history = activeTab?.history ?? [];
  const input = inputByTab[effectiveTabId] ?? "";
  const histIdx = histIdxByTab[effectiveTabId] ?? null;
  const busy = !!busyTabIds[effectiveTabId];

  const wsPrefix = activeWorkspace?.name ? `[${activeWorkspace.name}] ` : "";
  const currentPrompt = `${wsPrefix}${PROMPTS[shell]}`;

  React.useEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [lines, effectiveTabId]);

  const updateTab = React.useCallback(
    (tabId: string, updater: (prev: TerminalTab) => TerminalTab) => {
      setTabs((prev) =>
        prev.map((tab) => (tab.id === tabId ? updater(tab) : tab)),
      );
    },
    [],
  );

  const appendToTab = React.useCallback(
    (tabId: string, ...payloads: LinePayload[]) => {
      const nextLines = payloads.map(makeLine);
      updateTab(tabId, (tab) => ({
        ...tab,
        lines: [...tab.lines, ...nextLines].slice(-MAX_VISIBLE_LINES),
      }));
    },
    [updateTab],
  );

  const stopTab = React.useCallback((tabId: string) => {
    abortMapRef.current.get(tabId)?.abort();
  }, []);

  const addNewTab = () => {
    const maxNum = tabs.reduce((max, tab) => {
      const match = /#(\d+)$/.exec(tab.title);
      const n = match ? Number(match[1]) : 0;
      return n > max ? n : max;
    }, 0);
    const next = createTab(Math.max(tabs.length, maxNum) + 1, defaultShell, welcomeText);
    setTabs((prev) => [...prev, next]);
    setActiveTabId(next.id);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const closeTab = (tabId: string) => {
    if (tabs.length <= 1) return;
    stopTab(tabId);
    // Compute the next active tab outside the updater — state updaters must
    // stay pure (StrictMode double-invocation / concurrent retries).
    const remaining = tabs.filter((t) => t.id !== tabId);
    setTabs(remaining);
    if (effectiveTabId === tabId && remaining[0]) {
      setActiveTabId(remaining[0].id);
    }
  };

  const helpForTab = (tabId: string) =>
    appendToTab(
      tabId,
      { kind: "out", text: t("terminal_help_available") },
      { kind: "out", text: t("terminal_help_cmd_help") },
      { kind: "out", text: t("terminal_help_cmd_echo") },
      { kind: "out", text: t("terminal_help_cmd_ls") },
      { kind: "out", text: t("terminal_help_cmd_pwd") },
      { kind: "out", text: t("terminal_help_cmd_whoami") },
      { kind: "out", text: t("terminal_help_cmd_clear") },
      { kind: "out", text: t("terminal_help_sandboxed_desc") },
    );

  const handleCommand = async (raw: string, targetTabId = effectiveTabId) => {
    const tab = tabs.find((t) => t.id === targetTabId);
    if (!tab || busyTabIds[targetTabId]) return;
    const cmd = raw.trim();
    if (!cmd) return;

    const tabShell = availableShells.some((s) => s.value === tab.shell)
      ? tab.shell
      : defaultShell;

    stickToBottomRef.current = true;
    const inputLine = makeLine({ kind: "in", text: cmd, shell: tabShell });
    const prefixLines = [...tab.lines, inputLine].slice(-MAX_VISIBLE_LINES);

    updateTab(targetTabId, (prev) => ({
      ...prev,
      lines: [...prev.lines, inputLine].slice(-MAX_VISIBLE_LINES),
      history: [...prev.history, cmd].slice(-MAX_PERSISTED_HISTORY),
    }));
    setHistIdxByTab((prev) => ({ ...prev, [targetTabId]: null }));

    if (cmd === "clear" || cmd === "cls") {
      updateTab(targetTabId, (prev) => ({
        ...prev,
        lines: [makeLine({ kind: "banner", text: welcomeText })],
      }));
      return;
    }
    if (cmd === "help") {
      helpForTab(targetTabId);
      return;
    }

    const requestWsId = activeWorkspace?.id;
    const flightKeyRef = flightKey(requestWsId, targetTabId);
    inFlightTabIds.add(flightKeyRef);
    inFlightOutputCache.set(flightKeyRef, prefixLines);
    pruneInFlightOutputCache();
    setBusyTabIds((prev) => ({ ...prev, [targetTabId]: true }));
    const controller = new AbortController();
    abortMapRef.current.set(targetTabId, controller);

    const lineBuffer = new TerminalLineBuffer({
      maxLines: MAX_VISIBLE_LINES,
      createId: makeId,
    });
    let rafHandle: number | null = null;

    const flushBufferToTab = (extraLine?: LinePayload) => {
      if (rafHandle !== null) {
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
      const streamedLines: Line[] = lineBuffer.getLines();
      const tail = extraLine ? [...streamedLines, makeLine(extraLine)] : streamedLines;
      const snapshot = [...prefixLines, ...tail].slice(-MAX_VISIBLE_LINES);
      // Mirror into the module cache so an unmounted/remounting panel replays
      // in-flight output instead of losing it.
      inFlightOutputCache.set(flightKeyRef, snapshot);
      pruneInFlightOutputCache();
      if (prevWsIdRef.current !== requestWsId) return;
      updateTab(targetTabId, (prev) => ({
        ...prev,
        lines: snapshot,
      }));
    };

    const scheduleFlush = () => {
      if (rafHandle !== null) return;
      if (typeof requestAnimationFrame === "function") {
        rafHandle = requestAnimationFrame(() => {
          rafHandle = null;
          flushBufferToTab();
        });
      } else {
        flushBufferToTab();
      }
    };

    try {
      const doneEvt = await streamTerminalCommand(
        { command: cmd, shell: tabShell },
        {
          onChunk: (stream, text) => {
            if (prevWsIdRef.current !== requestWsId) return;
            lineBuffer.append(stream, text);
            scheduleFlush();
          },
          onError: (message) => {
            if (prevWsIdRef.current !== requestWsId) return;
            lineBuffer.append("stderr", `${message}\n`);
            scheduleFlush();
          },
        },
        { signal: controller.signal },
      );

      if (prevWsIdRef.current !== requestWsId) return;

      const dur = formatDurationMs(doneEvt?.durationMs);
      if (controller.signal.aborted || doneEvt?.aborted) {
        flushBufferToTab({
          kind: "warn",
          text: dur ? `${t("terminal_stopped")} (${dur})` : t("terminal_stopped"),
        });
      } else if (!doneEvt) {
        flushBufferToTab({ kind: "err", text: t("terminal_no_response") });
      } else if (doneEvt.blocked) {
        flushBufferToTab({
          kind: "warn",
          text: t("terminal_blocked_prefix", {
            reason: doneEvt.reason ?? t("terminal_blocked_default"),
          }),
        });
      } else {
        const icon = doneEvt.ok ? "✓" : "✗";
        const durPart = dur ? ` · ${dur}` : "";
        flushBufferToTab({
          kind: doneEvt.ok ? "out" : "err",
          text: `${icon} exit ${doneEvt.exitCode}${durPart}`,
        });
      }
    } catch (e: unknown) {
      if (prevWsIdRef.current !== requestWsId) return;
      const aborted =
        controller.signal.aborted ||
        (e instanceof Error && e.name === "AbortError");
      if (aborted) {
        flushBufferToTab({ kind: "warn", text: t("terminal_stopped") });
      } else {
        const message =
          e instanceof Error ? e.message : t("terminal_failed_default");
        flushBufferToTab({
          kind: "err",
          text: t("terminal_error_prefix", { message }),
        });
      }
    } finally {
      if (rafHandle !== null) {
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
      if (abortMapRef.current.get(targetTabId) === controller) {
        abortMapRef.current.delete(targetTabId);
      }
      inFlightTabIds.delete(flightKeyRef);
      // Completed flights drop the cache entry so the module-level map cannot
      // grow without bound across workspaces/tabs. While unmounted the entry
      // must survive: withCachedOutput replays in-flight output (and the
      // completion event lands here after remount) — deleting it would lose
      // the tail for an unmounted panel's next mount.
      if (mountedRef.current) inFlightOutputCache.delete(flightKeyRef);
      setBusyTabIds((prev) => ({ ...prev, [targetTabId]: false }));
    }
  };

  const setActiveInput = (val: string) =>
    setInputByTab((prev) => ({ ...prev, [effectiveTabId]: val }));

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.ctrlKey && e.key.toLowerCase() === "c") {
      if (busy) {
        e.preventDefault();
        appendToTab(effectiveTabId, { kind: "warn", text: "^C" });
        stopTab(effectiveTabId);
        return;
      }
      const sel = window.getSelection()?.toString();
      if (!sel && input) {
        e.preventDefault();
        appendToTab(effectiveTabId, {
          kind: "in",
          text: `${input}^C`,
          shell,
        });
        setActiveInput("");
        return;
      }
    }

    if (e.ctrlKey && e.key.toLowerCase() === "l") {
      e.preventDefault();
      updateTab(effectiveTabId, (prev) => ({
        ...prev,
        lines: [makeLine({ kind: "banner", text: welcomeText })],
      }));
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      if (busy) return;
      const next = input;
      setActiveInput("");
      void handleCommand(next, effectiveTabId);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (history.length === 0) return;
      const idx =
        histIdx === null ? history.length - 1 : Math.max(0, histIdx - 1);
      setHistIdxByTab((prev) => ({ ...prev, [effectiveTabId]: idx }));
      setActiveInput(history[idx]);
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (history.length === 0 || histIdx === null) return;
      const idx = histIdx + 1;
      if (idx >= history.length) {
        setHistIdxByTab((prev) => ({ ...prev, [effectiveTabId]: null }));
        setActiveInput("");
      } else {
        setHistIdxByTab((prev) => ({ ...prev, [effectiveTabId]: idx }));
        setActiveInput(history[idx]);
      }
    }
  };

  return (
    <div
      className="flex h-full flex-col bg-background text-foreground"
      onKeyDown={(e) => {
        if (e.ctrlKey && e.key.toLowerCase() === "c" && busy) {
          const sel = window.getSelection()?.toString();
          if (!sel) {
            e.preventDefault();
            stopTab(effectiveTabId);
          }
        }
      }}
    >
      {/* Header + Multi-tab Sessions */}
      <div className="flex items-center gap-1.5 px-2 h-8 border-b bg-muted/40 overflow-x-auto no-scrollbar">
        <TerminalIcon className="size-3.5 shrink-0 text-brand" />
        <div
          ref={tabListRef}
          role="tablist"
          aria-label={tOr("terminal_tabs", "Terminal tabs", langKey)}
          className="flex items-center gap-1 min-w-0"
        >
          {tabs.map((tab, idx) => {
            const isTabActive = tab.id === effectiveTabId;
            const isTabBusy = !!busyTabIds[tab.id];
            const label = tab.title || `${tab.shell} #${idx + 1}`;
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={isTabActive}
                aria-label={label}
                tabIndex={isTabActive ? 0 : -1}
                onClick={() => setActiveTabId(tab.id)}
                onKeyDown={(e) => {
                  const focusIdx = (nextIdx: number) => {
                    const target = tabs[nextIdx];
                    if (!target) return;
                    setActiveTabId(target.id);
                    requestAnimationFrame(() => {
                      const els = tabListRef.current?.querySelectorAll<HTMLElement>('[role="tab"]');
                      els?.[nextIdx]?.focus();
                    });
                  };
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setActiveTabId(tab.id);
                  } else if (e.key === "ArrowRight") {
                    e.preventDefault();
                    focusIdx((idx + 1) % tabs.length);
                  } else if (e.key === "ArrowLeft") {
                    e.preventDefault();
                    focusIdx((idx - 1 + tabs.length) % tabs.length);
                  } else if (e.key === "Home") {
                    e.preventDefault();
                    focusIdx(0);
                  } else if (e.key === "End") {
                    e.preventDefault();
                    focusIdx(tabs.length - 1);
                  }
                }}
                className={cn(
                  "group flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-mono cursor-pointer transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  isTabActive
                    ? "bg-background text-foreground border border-border/70"
                    : "text-muted-foreground hover:text-foreground hover:bg-muted/60",
                )}
              >
                <span className="flex items-center gap-1 truncate max-w-[90px]">
                  {isTabBusy && (
                    <span className="size-1.5 rounded-full bg-brand animate-pulse shrink-0" />
                  )}
                  <span className="truncate">{label}</span>
                </span>
                {tabs.length > 1 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(tab.id);
                    }}
                    aria-label={tOr("terminal_close_tab", "Close terminal tab", langKey)}
                    className="opacity-60 hover:opacity-100"
                  >
                    <X className="size-2.5" />
                  </button>
                )}
              </div>
            );
          })}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-5 shrink-0 text-muted-foreground hover:text-foreground"
            onClick={addNewTab}
            aria-label={tOr("terminal_new_tab", "New terminal tab", langKey)}
            title={tOr("terminal_new_tab", "New terminal tab", langKey)}
          >
            <Plus className="size-3" />
          </Button>
        </div>

        <Badge
          variant="outline"
          className="hidden sm:inline-flex text-[9px] font-normal px-1.5 py-0 h-4 text-muted-foreground border-border/50 bg-background/50 select-none shrink-0"
          title={t("terminal_non_interactive_tooltip")}
        >
          {t("terminal_non_interactive")}
        </Badge>

        <div className="ms-auto flex items-center gap-1 shrink-0">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-6 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground font-mono"
                aria-label={t("terminal_shell_aria", { shell })}
                title={t("terminal_select_shell")}
              >
                <span>{shell}</span>
                <ChevronDown className="size-3 opacity-60" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuLabel className="text-[10px] text-muted-foreground uppercase tracking-wider font-semibold py-1">
                {t("terminal_available_shells")}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              {availableShells.map((s) => (
                <DropdownMenuItem
                  key={s.value}
                  onClick={() =>
                    updateTab(effectiveTabId, (tab) => ({
                      ...tab,
                      shell: s.value,
                    }))
                  }
                  className={cn(
                    "flex items-center justify-between text-xs cursor-pointer py-1.5",
                    shell === s.value && "text-brand font-medium",
                  )}
                >
                  <div className="flex flex-col">
                    <span className="font-mono text-xs">{s.value}</span>
                    <span className="text-[10px] text-muted-foreground font-sans">
                      {s.label}
                    </span>
                  </div>
                  {shell === s.value && <Check className="size-3.5 text-brand" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {busy && (
            <Button
              size="sm"
              variant="destructive"
              className="h-6 gap-1 px-2 text-[11px]"
              onClick={() => stopTab(effectiveTabId)}
              aria-label={t("terminal_stop")}
              title={t("terminal_stop")}
            >
              <Square className="size-3" /> {t("terminal_stop")}
            </Button>
          )}
          <Button
            size="icon"
            variant="ghost"
            className="size-6 text-muted-foreground hover:text-foreground"
            onClick={() =>
              updateTab(effectiveTabId, (tab) => ({
                ...tab,
                lines: [makeLine({ kind: "banner", text: welcomeText })],
              }))
            }
            aria-label={t("terminal_clear")}
            title={t("terminal_clear")}
          >
            <Trash2 className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Quick Task Runner Pills (auto-detected per stack + user-customizable) */}
      {activeWorkspace?.id && (
        <div className="flex flex-col border-b bg-muted/20">
          <div className="flex items-center gap-1 px-2 py-1 overflow-x-auto no-scrollbar">
            <span className="text-[10px] text-muted-foreground shrink-0 me-1">
              {tOr("terminal_tasks", "Tasks:", langKey)}
            </span>
            {quickTasks.map((task) => (
              <span
                key={`${task.custom ? "custom" : "auto"}:${task.command}`}
                className="inline-flex items-center shrink-0 rounded border border-border/60 bg-background/80 overflow-hidden"
              >
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleCommand(task.command, effectiveTabId)}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 font-mono text-[10px] text-foreground/85 hover:bg-accent disabled:opacity-40"
                  title={task.toolchain ? `${task.toolchain}: ${task.command}` : task.command}
                >
                  <Play className="size-2.5 text-muted-foreground" />
                  <span>{task.label}</span>
                </button>
                {task.custom && (
                  <button
                    type="button"
                    aria-label={`Remove task ${task.label}`}
                    onClick={() => handleRemoveCustomTask(task.command)}
                    className="px-1 py-0.5 text-muted-foreground hover:text-destructive hover:bg-accent/60"
                    title="Remove custom task"
                  >
                    <X className="size-2.5" />
                  </button>
                )}
              </span>
            ))}
            {quickTasks.length === 0 && (
              <span className="text-[10px] text-muted-foreground/75 italic me-1">
                {tOr("terminal_no_tasks_detected", "No project tasks detected", langKey)}
              </span>
            )}
            <button
              type="button"
              aria-label="Add custom task"
              onClick={() => setAddingTask((v) => !v)}
              className="inline-flex items-center gap-0.5 rounded border border-dashed border-border/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground hover:text-foreground hover:bg-accent shrink-0"
              title="Add custom task button"
            >
              <Plus className="size-2.5" />
              {quickTasks.length === 0 && <span>Add task</span>}
            </button>
          </div>
          {addingTask && (
            <form
              onSubmit={handleAddCustomTask}
              className="flex items-center gap-1.5 px-2 pb-1.5 text-[11px]"
            >
              <input
                type="text"
                aria-label="Custom task label"
                value={newTaskLabel}
                onChange={(e) => setNewTaskLabel(e.target.value)}
                placeholder="Label (e.g. run)"
                className="h-6 w-28 rounded border bg-background px-1.5 text-[11px] focus:outline-none focus:ring-1 focus:ring-ring"
              />
              <input
                type="text"
                aria-label="Custom task command"
                value={newTaskCommand}
                onChange={(e) => setNewTaskCommand(e.target.value)}
                placeholder="Command (e.g. python app.py)"
                className="h-6 flex-1 min-w-0 rounded border bg-background px-1.5 font-mono text-[11px] focus:outline-none focus:ring-1 focus:ring-ring"
              />
              <Button type="submit" size="sm" variant="secondary" className="h-6 px-2 text-[10px]">
                Save
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[10px]"
                onClick={() => setAddingTask(false)}
              >
                Cancel
              </Button>
            </form>
          )}
        </div>
      )}

      {/* Output Log */}
      <div
        ref={scrollRef}
        onScroll={() => {
          const el = scrollRef.current;
          if (!el) return;
          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        onClick={() => {
          const sel = window.getSelection()?.toString();
          if (!sel) inputRef.current?.focus();
        }}
        className="terminal-lines flex-1 min-h-0 overflow-y-auto px-3 py-2 font-mono text-[12px] leading-relaxed"
        role="log"
      >
        {lines.map((l) => (
          <MemoLineView key={l.id} line={l} prompt={currentPrompt} />
        ))}
      </div>

      {/* Command Prompt Input */}
      <div className="flex items-center gap-2 border-t bg-muted/40 px-3 py-1.5">
        <span className="font-mono text-[12px] text-brand shrink-0">
          {currentPrompt}
        </span>
        <input
          ref={inputRef}
          value={input}
          onChange={(e) => setActiveInput(e.target.value)}
          onKeyDown={onKeyDown}
          readOnly={busy}
          spellCheck={false}
          autoComplete="off"
          className="flex-1 bg-transparent font-mono text-[12px] text-foreground outline-none placeholder:text-muted-foreground"
          placeholder={
            busy
              ? tOr(
                  "terminal_running_ctrl_c",
                  "Running… (Ctrl+C or Stop to cancel)",
                  langKey,
                )
              : `${wsPrefix}${t("terminal_placeholder")}`
          }
          aria-label={t("terminal_input_aria")}
        />
        <CornerDownLeft className="size-3 text-muted-foreground" />
      </div>
    </div>
  );
}

function LineView({ line, prompt }: { line: Line; prompt: string }) {
  if (line.kind === "banner") {
    return <div className="text-brand/90 italic">{line.text}</div>;
  }
  if (line.kind === "in") {
    return (
      <div className="flex gap-2">
        <span className="text-brand shrink-0">{prompt}</span>
        <span className="text-foreground">{line.text}</span>
      </div>
    );
  }
  if (line.kind === "err") {
    return (
      <div className="text-red-400 whitespace-pre-wrap">
        <AnsiText text={line.text} />
      </div>
    );
  }
  if (line.kind === "warn") {
    return (
      <div className="flex items-start gap-1.5 text-amber-400 whitespace-pre-wrap">
        <AlertTriangle className="size-3 shrink-0 mt-0.5" />
        <span>
          <AnsiText text={line.text} />
        </span>
      </div>
    );
  }
  return (
    <div className="text-muted-foreground whitespace-pre-wrap">
      <AnsiText text={line.text} />
    </div>
  );
}

const MemoLineView = React.memo(LineView);
