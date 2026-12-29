"use client";

import * as React from "react";
import {
  ArrowUp,
  Check,
  GripVertical,
  HelpCircle,
  Maximize2,
  Mic,
  MicOff,
  Pause,
  ShieldAlert,
  Square,
  X,
} from "lucide-react";
import { HermOSLogo } from "@/components/brand/hermos-logo";
import { apiGet, apiPost } from "@/lib/api-client";
import { isDurableAlwaysAllowAction, type PermissionAction } from "@/lib/permissions-core";
import {
  getComputerSession,
  pauseComputerSession,
  resizeComputerFloatingBar,
  restoreComputerMainWindow,
  sendComputerMiniPrompt,
  stopComputerSession,
  type ComputerSessionPhase,
} from "@/lib/computer-use";
import { isTauri } from "@/lib/tauri";
import { cn } from "@/lib/utils";

interface PendingMiniPermission {
  id: string;
  toolName: string;
  action: PermissionAction | null;
  target: string;
  subagent?: { id: string; name: string };
}

interface PendingMiniQuestionItem {
  id?: string;
  question: string;
  options?: string[];
  isMultiSelect?: boolean;
}

interface PendingMiniQuestion {
  id: string;
  questions: PendingMiniQuestionItem[];
  createdAt: number;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

interface ComputerMiniBarProps {
  /** True when rendered inside the dedicated transparent always-on-top Tauri window. */
  standalone?: boolean;
  onClose?: () => void;
}

/**
 * Lightweight expanding HermOS Logo floating pill that stays on top of the PC
 * even when HermOS IDE is minimized, supporting text and live voice steering.
 */
export function ComputerMiniBar({ standalone = false, onClose }: ComputerMiniBarProps) {
  const [expanded, setExpanded] = React.useState(true);
  const [text, setText] = React.useState("");
  const [phase, setPhase] = React.useState<ComputerSessionPhase>("idle");
  const [sending, setSending] = React.useState(false);
  const [listening, setListening] = React.useState(false);
  const [voiceError, setVoiceError] = React.useState<string | null>(null);
  const [pendingPerms, setPendingPerms] = React.useState<PendingMiniPermission[]>([]);
  const [pendingQuestions, setPendingQuestions] = React.useState<PendingMiniQuestion[]>([]);
  const [promptBusy, setPromptBusy] = React.useState(false);
  const [promptError, setPromptError] = React.useState<string | null>(null);
  const [questionIdx, setQuestionIdx] = React.useState(0);
  const [questionAnswers, setQuestionAnswers] = React.useState<
    Record<number, { selected: string[]; text: string }>
  >({});
  const inputRef = React.useRef<HTMLInputElement>(null);
  const containerRef = React.useRef<HTMLDivElement>(null);
  const recognitionRef = React.useRef<SpeechRecognitionLike | null>(null);
  const voiceBaseTextRef = React.useRef("");
  const voiceSentRef = React.useRef(false);
  const [webPos, setWebPos] = React.useState<{ x: number; y: number } | null>(null);
  const dragStateRef = React.useRef<{
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const voiceSupported = React.useMemo(() => getSpeechRecognitionCtor() !== null, []);

  const handleDragStart = React.useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      if (standalone && isTauri()) {
        // Keep default mousedown propagation so Tauri's native data-tauri-drag-region
        // can begin dragging synchronously, with explicit startDragging() as fallback.
        void import("@tauri-apps/api/window")
          .then(({ getCurrentWindow }) => getCurrentWindow().startDragging())
          .catch(() => {});
        return;
      }
      if (standalone) return;
      const host = containerRef.current;
      if (!host) return;
      const rect = host.getBoundingClientRect();
      dragStateRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        originX: rect.left,
        originY: rect.top,
      };
      e.currentTarget.setPointerCapture?.(e.pointerId);
    },
    [standalone],
  );

  const handleDragMove = React.useCallback((e: React.PointerEvent<HTMLElement>) => {
    const drag = dragStateRef.current;
    if (!drag) return;
    const host = containerRef.current;
    const width = host?.offsetWidth ?? 200;
    const height = host?.offsetHeight ?? 44;
    const nextX = Math.max(8, Math.min(window.innerWidth - width - 8, drag.originX + (e.clientX - drag.startX)));
    const nextY = Math.max(8, Math.min(window.innerHeight - height - 8, drag.originY + (e.clientY - drag.startY)));
    setWebPos({ x: nextX, y: nextY });
  }, []);

  const handleDragEnd = React.useCallback(() => {
    dragStateRef.current = null;
  }, []);

  const activePerm = standalone ? (pendingPerms[0] ?? null) : null;
  const activeQuestion = standalone && !activePerm ? (pendingQuestions[0] ?? null) : null;
  const hasOverlayPrompt = Boolean(activePerm || activeQuestion);
  const totalPendingCount = pendingPerms.length + pendingQuestions.length;

  React.useEffect(() => {
    setQuestionIdx(0);
    setQuestionAnswers({});
    setPromptError(null);
  }, [activeQuestion?.id, activePerm?.id]);

  // Poll pending permission approvals and agent questions only in standalone
  // window mode (the main IDE window already renders them inline).
  React.useEffect(() => {
    if (!standalone) return;
    let active = true;
    const syncPrompts = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      void apiGet<{ pending?: PendingMiniPermission[] }>("/api/permissions/pending")
        .then((res) => {
          if (active && Array.isArray(res?.pending)) {
            setPendingPerms(res.pending);
          }
        })
        .catch(() => {});
      void apiGet<{ pending?: PendingMiniQuestion[] }>("/api/agents/questions/pending")
        .then((res) => {
          if (active && Array.isArray(res?.pending)) {
            setPendingQuestions(res.pending);
          }
        })
        .catch(() => {});
    };
    syncPrompts();
    const timer = window.setInterval(syncPrompts, 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [standalone]);

  // Auto-resize the transparent Tauri mini bar window upward when a prompt card appears.
  React.useEffect(() => {
    if (!standalone) return;
    const measureAndResize = () => {
      const h = hasOverlayPrompt && containerRef.current
        ? Math.ceil(containerRef.current.getBoundingClientRect().height) + 16
        : 72;
      void resizeComputerFloatingBar(h);
    };
    measureAndResize();
    if (!hasOverlayPrompt || !containerRef.current || typeof ResizeObserver === "undefined") {
      return;
    }
    const ro = new ResizeObserver(measureAndResize);
    ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, [standalone, hasOverlayPrompt, activePerm?.id, activeQuestion?.id, questionIdx]);

  React.useEffect(() => {
    let active = true;
    const sync = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      void getComputerSession()
        .then((s) => {
          if (active && s?.phase) setPhase(s.phase);
        })
        .catch(() => {});
    };
    sync();
    const timer = window.setInterval(sync, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  // Release microphone immediately on unmount.
  React.useEffect(() => {
    return () => {
      const activeRec = recognitionRef.current;
      recognitionRef.current = null;
      try {
        if (activeRec?.abort) activeRec.abort();
        else activeRec?.stop();
      } catch {
        /* already stopped */
      }
    };
  }, []);

  React.useEffect(() => {
    if (expanded) {
      const id = window.requestAnimationFrame(() => inputRef.current?.focus());
      return () => window.cancelAnimationFrame(id);
    }
  }, [expanded]);

  const stopListening = React.useCallback((abort = false) => {
    const activeRec = recognitionRef.current;
    recognitionRef.current = null;
    try {
      if (abort && activeRec?.abort) activeRec.abort();
      else activeRec?.stop();
    } catch {
      /* ignore */
    }
    setListening(false);
  }, []);

  const sendPrompt = React.useCallback(async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    setSending(true);
    try {
      await sendComputerMiniPrompt(trimmed);
      setText("");
      voiceBaseTextRef.current = "";
      setVoiceError(null);
    } finally {
      setSending(false);
    }
  }, []);

  const toggleVoice = React.useCallback(() => {
    if (listening) {
      stopListening(false);
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setVoiceError("Voice unavailable in this browser.");
      return;
    }

    setVoiceError(null);
    setExpanded(true);
    voiceBaseTextRef.current = text.trim();
    voiceSentRef.current = false;

    const rec = new Ctor();
    rec.lang = typeof navigator !== "undefined" && navigator.language ? navigator.language : "en-US";
    rec.continuous = false;
    rec.interimResults = true;

    rec.onresult = (event: SpeechRecognitionEventLike) => {
      if (recognitionRef.current !== rec) return;
      let interim = "";
      let finalChunk = "";
      for (let i = 0; i < event.results.length; i++) {
        const res = event.results[i];
        const chunk = res?.[0]?.transcript ?? "";
        if (!chunk) continue;
        if (res.isFinal) finalChunk += chunk;
        else interim += chunk;
      }
      const prefix = voiceBaseTextRef.current;
      const combined = [prefix, finalChunk.trim(), interim.trim()].filter(Boolean).join(" ").trim();
      if (combined) setText(combined);

      const finalReady = [prefix, finalChunk.trim()].filter(Boolean).join(" ").trim();
      if (finalChunk.trim() && finalReady && !voiceSentRef.current) {
        voiceSentRef.current = true;
        recognitionRef.current = null;
        setListening(false);
        try {
          rec.stop();
        } catch {
          /* already stopped */
        }
        void sendPrompt(finalReady);
      }
    };

    rec.onerror = (event) => {
      if (recognitionRef.current !== rec) return;
      const code = event?.error;
      const isWin =
        typeof navigator !== "undefined" && /win/i.test(navigator.userAgent || "");
      if (code === "not-allowed" || code === "service-not-allowed") {
        setVoiceError(isWin ? "Mic blocked — try Win+H." : "Mic permission denied.");
      } else if (code === "audio-capture") {
        setVoiceError("No microphone detected.");
      } else if (code === "network") {
        setVoiceError(isWin ? "Unavailable here — press Win+H." : "Speech service unavailable.");
      } else if (code === "language-not-supported") {
        setVoiceError("Voice language unsupported.");
      } else if (code && code !== "aborted" && code !== "no-speech") {
        setVoiceError(`Voice error: ${code}`);
      }
      recognitionRef.current = null;
      setListening(false);
      window.requestAnimationFrame(() => inputRef.current?.focus());
    };

    rec.onend = () => {
      if (recognitionRef.current !== rec) return;
      recognitionRef.current = null;
      setListening(false);
    };

    recognitionRef.current = rec;
    try {
      rec.start();
      setListening(true);
    } catch {
      recognitionRef.current = null;
      setVoiceError("Could not start mic.");
      setListening(false);
    }
  }, [listening, sendPrompt, stopListening, text]);

  const handlePermissionDecision = React.useCallback(
    async (id: string, decision: "allow" | "deny" | "always_allow") => {
      if (promptBusy) return;
      setPromptBusy(true);
      setPromptError(null);
      try {
        await apiPost("/api/permissions/pending", { id, decision });
        setPendingPerms((prev) => prev.filter((p) => p.id !== id));
      } catch (e) {
        setPromptError(e instanceof Error ? e.message : "Failed to submit decision.");
      } finally {
        setPromptBusy(false);
      }
    },
    [promptBusy],
  );

  const handleToggleOption = React.useCallback(
    (idx: number, option: string, isMulti: boolean) => {
      setQuestionAnswers((prev) => {
        const cur = prev[idx] ?? { selected: [], text: "" };
        if (isMulti) {
          const exists = cur.selected.includes(option);
          const next = exists
            ? cur.selected.filter((o) => o !== option)
            : [...cur.selected, option];
          return { ...prev, [idx]: { ...cur, selected: next } };
        }
        return { ...prev, [idx]: { ...cur, selected: [option] } };
      });
    },
    [],
  );

  const submitQuestion = React.useCallback(
    async (questionPrompt: PendingMiniQuestion, overrideOption?: { idx: number; option: string }) => {
      if (promptBusy) return;
      const items = questionPrompt.questions ?? [];
      const answers = items
        .map((q, idx) => {
          const state = questionAnswers[idx] ?? { selected: [], text: "" };
          const selected =
            overrideOption && overrideOption.idx === idx
              ? [overrideOption.option]
              : state.selected;
          const textVal = state.text.trim();
          return {
            questionIndex: idx,
            question: q.question,
            ...(selected.length > 0 ? { selectedOptions: selected } : {}),
            ...(textVal ? { text: textVal } : {}),
          };
        })
        .filter((a) => (a.selectedOptions && a.selectedOptions.length > 0) || Boolean(a.text));

      if (answers.length === 0) {
        setPromptError("Select an option or type an answer first.");
        return;
      }

      setPromptBusy(true);
      setPromptError(null);
      try {
        await apiPost("/api/agents/questions/pending", {
          id: questionPrompt.id,
          answers,
        });
        setPendingQuestions((prev) => prev.filter((q) => q.id !== questionPrompt.id));
      } catch (e) {
        setPromptError(e instanceof Error ? e.message : "Failed to submit answer.");
      } finally {
        setPromptBusy(false);
      }
    },
    [promptBusy, questionAnswers],
  );

  const isRunning = phase === "observing" || phase === "acting";
  const isPaused = phase === "paused_by_user";

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (sending) return;
    if (listening) stopListening(true);
    await sendPrompt(text);
  };

  const handlePause = async () => {
    try {
      const next = await pauseComputerSession("Paused from floating bar.");
      setPhase(next.phase);
    } catch {
      /* ignore transient error */
    }
  };

  const handleStop = async () => {
    stopListening();
    try {
      const next = await stopComputerSession();
      setPhase(next.phase);
    } catch {
      /* ignore transient error */
    }
  };

  const handleRestore = async () => {
    stopListening();
    await restoreComputerMainWindow().catch(() => {});
    onClose?.();
  };

  const dotClass = listening
    ? "bg-rose-500 animate-ping"
    : hasOverlayPrompt
      ? "bg-amber-500 animate-pulse"
      : isRunning
        ? "bg-emerald-500 animate-pulse"
        : isPaused
          ? "bg-amber-500"
          : "bg-muted-foreground/50";

  const currentQuestionItem = activeQuestion?.questions?.[questionIdx] ?? null;
  const currentQuestionState = questionAnswers[questionIdx] ?? { selected: [], text: "" };
  const isLastQuestion =
    !activeQuestion || questionIdx >= Math.max(0, activeQuestion.questions.length - 1);
  const canAlwaysAllow =
    Boolean(activePerm?.action) &&
    isDurableAlwaysAllowAction(activePerm!.action!);

  const promptCard = activePerm ? (
    <div
      data-testid="computer-mini-permission-card"
      className="w-[432px] max-w-[calc(100vw-24px)] rounded-xl border border-amber-500/50 bg-background/95 backdrop-blur-md p-3 shadow-2xl space-y-2 text-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <ShieldAlert className="size-3.5 shrink-0 text-amber-500" />
          <span className="font-semibold truncate">Permission required</span>
          {activePerm.subagent && (
            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground truncate max-w-[110px]">
              {activePerm.subagent.name}
            </span>
          )}
        </div>
        {totalPendingCount > 1 && (
          <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-mono text-amber-500">
            +{totalPendingCount - 1}
          </span>
        )}
      </div>
      <div className="space-y-1">
        <div className="flex items-center gap-1.5 flex-wrap">
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-foreground">
            {activePerm.toolName}
          </code>
          {activePerm.action && (
            <span className="text-[10.5px] text-muted-foreground font-mono">
              {activePerm.action}
            </span>
          )}
        </div>
        <p className="rounded-md border bg-muted/30 px-2 py-1.5 font-mono text-[10.5px] text-foreground/90 break-words max-h-24 overflow-y-auto">
          {activePerm.target}
        </p>
      </div>
      {promptError && (
        <p className="text-[10.5px] text-destructive">{promptError}</p>
      )}
      <div className="flex items-center justify-end gap-1.5 pt-0.5">
        <button
          type="button"
          disabled={promptBusy}
          onClick={() => void handlePermissionDecision(activePerm.id, "deny")}
          className="h-7 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 text-[11px] font-medium text-destructive hover:bg-destructive/20 disabled:opacity-50 transition-colors"
        >
          Deny
        </button>
        {canAlwaysAllow && (
          <button
            type="button"
            disabled={promptBusy}
            onClick={() => void handlePermissionDecision(activePerm.id, "always_allow")}
            className="h-7 rounded-md border border-border bg-muted/50 px-2.5 text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50 transition-colors"
          >
            Always
          </button>
        )}
        <button
          type="button"
          disabled={promptBusy}
          onClick={() => void handlePermissionDecision(activePerm.id, "allow")}
          className="h-7 rounded-md bg-brand px-3 text-[11px] font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50 transition-opacity"
        >
          Allow
        </button>
      </div>
    </div>
  ) : activeQuestion && currentQuestionItem ? (
    <div
      data-testid="computer-mini-question-card"
      className="w-[432px] max-w-[calc(100vw-24px)] rounded-xl border border-brand/50 bg-background/95 backdrop-blur-md p-3 shadow-2xl space-y-2 text-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <HelpCircle className="size-3.5 shrink-0 text-brand" />
          <span className="font-semibold truncate">
            Agent question
            {activeQuestion.questions.length > 1
              ? ` (${questionIdx + 1}/${activeQuestion.questions.length})`
              : ""}
          </span>
        </div>
        {totalPendingCount > 1 && (
          <span className="shrink-0 rounded-full bg-brand/15 px-1.5 py-0.5 text-[10px] font-mono text-brand">
            +{totalPendingCount - 1}
          </span>
        )}
      </div>
      <p className="text-[11.5px] leading-snug text-foreground max-h-20 overflow-y-auto">
        {currentQuestionItem.question}
      </p>
      {currentQuestionItem.options && currentQuestionItem.options.length > 0 && (
        <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
          {currentQuestionItem.options.map((opt) => {
            const isSelected = currentQuestionState.selected.includes(opt);
            const isMulti = Boolean(currentQuestionItem.isMultiSelect);
            return (
              <button
                key={opt}
                type="button"
                disabled={promptBusy}
                onClick={() => {
                  if (!isMulti && activeQuestion.questions.length === 1) {
                    void submitQuestion(activeQuestion, { idx: questionIdx, option: opt });
                  } else {
                    handleToggleOption(questionIdx, opt, isMulti);
                  }
                }}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors text-start disabled:opacity-50",
                  isSelected
                    ? "border-brand bg-brand/15 text-brand font-medium"
                    : "border-border bg-muted/40 text-foreground hover:bg-muted",
                )}
              >
                {isSelected && <Check className="size-3 shrink-0" />}
                <span className="truncate max-w-[340px]">{opt}</span>
              </button>
            );
          })}
        </div>
      )}
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          value={currentQuestionState.text}
          onChange={(e) => {
            const val = e.target.value;
            setQuestionAnswers((prev) => ({
              ...prev,
              [questionIdx]: {
                ...(prev[questionIdx] ?? { selected: [], text: "" }),
                text: val,
              },
            }));
            if (promptError) setPromptError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (!isLastQuestion) {
                setQuestionIdx((i) => i + 1);
              } else {
                void submitQuestion(activeQuestion);
              }
            }
          }}
          placeholder="Or type your answer…"
          aria-label="Answer agent question"
          className="h-7 flex-1 min-w-0 rounded-md border bg-muted/30 px-2 text-[11px] outline-none focus:border-brand"
        />
        {!isLastQuestion ? (
          <button
            type="button"
            disabled={promptBusy}
            onClick={() => setQuestionIdx((i) => i + 1)}
            className="h-7 shrink-0 rounded-md bg-brand px-2.5 text-[11px] font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
          >
            Next
          </button>
        ) : (
          <button
            type="button"
            disabled={promptBusy}
            onClick={() => void submitQuestion(activeQuestion)}
            className="h-7 shrink-0 rounded-md bg-brand px-2.5 text-[11px] font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
          >
            Submit
          </button>
        )}
      </div>
      {promptError && (
        <p className="text-[10.5px] text-destructive">{promptError}</p>
      )}
    </div>
  ) : null;

  const pill = (
    <div
      data-testid="computer-mini-bar"
      data-tauri-drag-region={standalone ? true : undefined}
      className={cn(
        "flex items-center rounded-full border bg-background/95 backdrop-blur-md shadow-xl transition-[width,padding,border-color] duration-200 ease-out overflow-hidden",
        listening ? "border-brand ring-2 ring-brand/30" : "border-border/70",
        expanded ? "w-[432px] max-w-[calc(100vw-24px)] h-11 px-2 gap-1" : "w-11 h-11 p-0 justify-center",
      )}
    >
      {expanded && (
        <div
          data-tauri-drag-region={standalone ? true : undefined}
          onPointerDown={handleDragStart}
          onPointerMove={handleDragMove}
          onPointerUp={handleDragEnd}
          onPointerCancel={handleDragEnd}
          title="Drag bar"
          aria-label="Drag HermOS bar"
          className="flex h-8 w-5 shrink-0 cursor-grab items-center justify-center rounded-full text-muted-foreground/70 hover:bg-muted/60 hover:text-foreground active:cursor-grabbing touch-none"
        >
          <GripVertical className="size-3.5 pointer-events-none" />
        </div>
      )}

      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        data-tauri-drag-region={standalone && !expanded ? true : undefined}
        aria-label={expanded ? "Collapse HermOS bar" : "Expand HermOS input bar"}
        title={expanded ? "Collapse" : "Guide HermOS"}
        className="relative flex size-8 shrink-0 items-center justify-center rounded-full hover:bg-muted/70 transition-colors"
      >
        <HermOSLogo size={22} />
        <span
          className={cn("absolute -bottom-0.5 -end-0.5 size-2 rounded-full ring-2 ring-background", dotClass)}
          aria-hidden
        />
      </button>

      {expanded && (
        <>
          <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-1 min-w-0 items-center gap-1">
            <input
              ref={inputRef}
              type="text"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (voiceError) setVoiceError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  if (listening) stopListening(true);
                  else setExpanded(false);
                }
              }}
              placeholder={
                listening
                  ? "Listening…"
                  : voiceError
                    ? voiceError
                    : "Guide HermOS…"
              }
              aria-label="Guide HermOS"
              className={cn(
                "flex-1 min-w-0 bg-transparent text-xs outline-none px-1",
                voiceError ? "placeholder:text-destructive/80" : "placeholder:text-muted-foreground",
                "text-foreground",
              )}
            />

            <button
              type="button"
              onClick={toggleVoice}
              aria-label={listening ? "Stop voice input" : "Start voice input"}
              aria-pressed={listening}
              title={
                !voiceSupported
                  ? "Use Win+H (Windows) or OS dictation"
                  : listening
                    ? "Stop listening"
                    : "Speak to HermOS (or Win+H)"
              }
              className={cn(
                "flex size-7 shrink-0 items-center justify-center rounded-full transition-colors",
                listening
                  ? "bg-rose-500 text-white animate-pulse"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              {listening ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}
            </button>

            <button
              type="submit"
              disabled={!text.trim() || sending}
              aria-label="Send prompt"
              className="flex size-7 shrink-0 items-center justify-center rounded-full bg-brand text-brand-foreground hover:opacity-90 disabled:opacity-35 transition-opacity"
            >
              <ArrowUp className="size-3.5" />
            </button>
          </form>

          {isRunning && (
            <>
              <button
                type="button"
                onClick={() => void handlePause()}
                aria-label="Pause Computer Use"
                title="Pause"
                className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
              >
                <Pause className="size-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void handleStop()}
                aria-label="Stop Computer Use"
                title="Stop"
                className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-destructive/15 hover:text-destructive transition-colors"
              >
                <Square className="size-3 fill-current" />
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => void handleRestore()}
            aria-label="Restore HermOS IDE"
            title="Restore HermOS IDE"
            className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
          >
            {standalone ? <Maximize2 className="size-3.5" /> : <X className="size-3.5" />}
          </button>
        </>
      )}
    </div>
  );

  if (standalone) {
    return (
      <div className="flex h-screen w-screen flex-col items-end justify-start bg-transparent pt-2 pe-1 select-none">
        <div ref={containerRef} className="flex flex-col items-end gap-2">
          {pill}
          {promptCard}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      style={webPos ? { left: webPos.x, top: webPos.y, right: "auto" } : undefined}
      className="fixed top-4 right-4 z-50 select-none"
    >
      {pill}
    </div>
  );
}
