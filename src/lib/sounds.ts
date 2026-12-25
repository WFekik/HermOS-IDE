import { z } from "zod";
import { safeSetItem } from "@/lib/settings-manifest";

export type SoundEventKind = "attention" | "done" | "subagent_done" | "error";

export type SoundEventSettingKey = "attention" | "done" | "subagentDone" | "error";

export interface SoundEventsConfig {
  attention: boolean;
  done: boolean;
  subagentDone: boolean;
  error: boolean;
}

export interface SoundSettings {
  enabled: boolean;
  volume: number;
  onlyWhenUnfocused: boolean;
  events: SoundEventsConfig;
}

export interface SoundSettingsPatch {
  enabled?: boolean;
  volume?: number;
  onlyWhenUnfocused?: boolean;
  events?: Partial<SoundEventsConfig>;
}

export const SOUND_SETTINGS_KEY = "hermos:sound-settings";

export const DEFAULT_SOUND_SETTINGS: SoundSettings = {
  enabled: true,
  volume: 0.5,
  onlyWhenUnfocused: false,
  events: {
    attention: true,
    done: true,
    subagentDone: true,
    error: true,
  },
};

const soundEventsPatchSchema = z
  .object({
    attention: z.boolean(),
    done: z.boolean(),
    subagentDone: z.boolean(),
    error: z.boolean(),
  })
  .partial();

const soundSettingsPatchSchema = z
  .object({
    enabled: z.boolean(),
    volume: z.number().finite().min(0).max(1),
    onlyWhenUnfocused: z.boolean(),
    events: soundEventsPatchSchema,
  })
  .partial();

export function sanitizeSoundSettingsPatch(input: SoundSettingsPatch): SoundSettingsPatch | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const parsed = soundSettingsPatchSchema.safeParse(input);
  if (!parsed.success) return null;
  return parsed.data;
}

export function mergeSoundSettings(base: SoundSettings, patch: SoundSettingsPatch): SoundSettings {
  return {
    enabled: patch.enabled ?? base.enabled,
    volume: patch.volume ?? base.volume,
    onlyWhenUnfocused: patch.onlyWhenUnfocused ?? base.onlyWhenUnfocused,
    events: {
      attention: patch.events?.attention ?? base.events.attention,
      done: patch.events?.done ?? base.events.done,
      subagentDone: patch.events?.subagentDone ?? base.events.subagentDone,
      error: patch.events?.error ?? base.events.error,
    },
  };
}

export function loadSoundSettings(): SoundSettings {
  if (typeof window === "undefined") {
    return { ...DEFAULT_SOUND_SETTINGS, events: { ...DEFAULT_SOUND_SETTINGS.events } };
  }
  try {
    const raw = window.localStorage.getItem(SOUND_SETTINGS_KEY);
    if (!raw) {
      return { ...DEFAULT_SOUND_SETTINGS, events: { ...DEFAULT_SOUND_SETTINGS.events } };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_SOUND_SETTINGS, events: { ...DEFAULT_SOUND_SETTINGS.events } };
    }
    const record = parsed as Record<string, unknown>;
    const eventsRecord =
      record.events && typeof record.events === "object" && !Array.isArray(record.events)
        ? (record.events as Record<string, unknown>)
        : {};
    const volume =
      typeof record.volume === "number" &&
      Number.isFinite(record.volume) &&
      record.volume >= 0 &&
      record.volume <= 1
        ? record.volume
        : DEFAULT_SOUND_SETTINGS.volume;
    return {
      enabled: typeof record.enabled === "boolean" ? record.enabled : DEFAULT_SOUND_SETTINGS.enabled,
      volume,
      onlyWhenUnfocused:
        typeof record.onlyWhenUnfocused === "boolean"
          ? record.onlyWhenUnfocused
          : DEFAULT_SOUND_SETTINGS.onlyWhenUnfocused,
      events: {
        attention:
          typeof eventsRecord.attention === "boolean"
            ? eventsRecord.attention
            : DEFAULT_SOUND_SETTINGS.events.attention,
        done:
          typeof eventsRecord.done === "boolean"
            ? eventsRecord.done
            : DEFAULT_SOUND_SETTINGS.events.done,
        subagentDone:
          typeof eventsRecord.subagentDone === "boolean"
            ? eventsRecord.subagentDone
            : DEFAULT_SOUND_SETTINGS.events.subagentDone,
        error:
          typeof eventsRecord.error === "boolean"
            ? eventsRecord.error
            : DEFAULT_SOUND_SETTINGS.events.error,
      },
    };
  } catch {
    return { ...DEFAULT_SOUND_SETTINGS, events: { ...DEFAULT_SOUND_SETTINGS.events } };
  }
}

export function saveSoundSettings(settings: SoundSettings): boolean {
  return safeSetItem(SOUND_SETTINGS_KEY, JSON.stringify(settings));
}

function eventSettingKey(kind: SoundEventKind): SoundEventSettingKey {
  return kind === "subagent_done" ? "subagentDone" : kind;
}

interface ToneStep {
  freq: number;
  endFreq?: number;
  startOffset: number;
  duration: number;
  gain: number;
  type: OscillatorType;
}

const SOUND_PATTERNS: Record<SoundEventKind, readonly ToneStep[]> = {
  // Warm rising two-note prompt chime (E5 -> A5)
  attention: [
    { freq: 659.25, startOffset: 0, duration: 0.14, gain: 0.24, type: "triangle" },
    { freq: 880, startOffset: 0.11, duration: 0.24, gain: 0.26, type: "sine" },
  ],
  // Soft ascending major triad resolution (C5 -> E5 -> G5)
  done: [
    { freq: 523.25, startOffset: 0, duration: 0.16, gain: 0.2, type: "sine" },
    { freq: 659.25, startOffset: 0.08, duration: 0.18, gain: 0.2, type: "sine" },
    { freq: 783.99, startOffset: 0.16, duration: 0.28, gain: 0.22, type: "sine" },
  ],
  // Lighter double pluck so subagent completions stay unobtrusive (G5 -> C6)
  subagent_done: [
    { freq: 783.99, startOffset: 0, duration: 0.1, gain: 0.12, type: "sine" },
    { freq: 1046.5, startOffset: 0.075, duration: 0.18, gain: 0.13, type: "sine" },
  ],
  // Muted descending two-note tone (D4 -> A3)
  error: [
    { freq: 293.66, endFreq: 277.18, startOffset: 0, duration: 0.15, gain: 0.22, type: "triangle" },
    { freq: 220, endFreq: 196, startOffset: 0.14, duration: 0.24, gain: 0.2, type: "triangle" },
  ],
};

const COOLDOWN_MS: Record<SoundEventKind, number> = {
  attention: 450,
  done: 450,
  subagent_done: 600,
  error: 450,
};

const DEDUPE_TTL_MS = 10 * 60 * 1000;
const DEDUPE_MAX_ENTRIES = 200;

let sharedCtx: AudioContext | null = null;
const lastPlayedByKind = new Map<SoundEventKind, number>();
const seenDedupeKeys = new Map<string, number>();

function getAudioContextCtor(): (new () => AudioContext) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

function getOrCreateAudioContext(): AudioContext | null {
  if (sharedCtx && sharedCtx.state !== "closed") return sharedCtx;
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;
  try {
    sharedCtx = new Ctor();
    return sharedCtx;
  } catch {
    return null;
  }
}

/**
 * Unlocks the shared AudioContext on the first user interaction so autoplay
 * restrictions in browsers and WebViews do not silence later agent chimes.
 */
export function installAudioUnlock(): () => void {
  if (typeof window === "undefined") return () => {};
  const unlock = () => {
    const ctx = getOrCreateAudioContext();
    if (ctx && ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    cleanup();
  };
  const cleanup = () => {
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
  };
  window.addEventListener("pointerdown", unlock, { passive: true, once: true });
  window.addEventListener("keydown", unlock, { passive: true, once: true });
  return cleanup;
}

function isWindowFocused(): boolean {
  if (typeof document === "undefined") return true;
  if (document.hidden) return false;
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

function rememberDedupeKey(key: string, now: number): boolean {
  const existing = seenDedupeKeys.get(key);
  if (existing !== undefined && now - existing < DEDUPE_TTL_MS) {
    return false;
  }
  seenDedupeKeys.set(key, now);
  if (seenDedupeKeys.size > DEDUPE_MAX_ENTRIES) {
    for (const [k, ts] of seenDedupeKeys) {
      if (now - ts >= DEDUPE_TTL_MS || seenDedupeKeys.size > DEDUPE_MAX_ENTRIES) {
        seenDedupeKeys.delete(k);
      }
      if (seenDedupeKeys.size <= DEDUPE_MAX_ENTRIES) break;
    }
  }
  return true;
}

export interface PlaySoundOptions {
  settings?: SoundSettings;
  dedupeKey?: string;
  /** Preview mode: bypasses enabled, event toggle, focus gate, dedupe, and cooldown. */
  force?: boolean;
}

export function playSound(kind: SoundEventKind, opts: PlaySoundOptions = {}): boolean {
  const settings = opts.settings ?? DEFAULT_SOUND_SETTINGS;
  const force = Boolean(opts.force);

  if (!force) {
    if (!settings.enabled) return false;
    if (!settings.events[eventSettingKey(kind)]) return false;
    if (settings.onlyWhenUnfocused && isWindowFocused()) return false;
  }

  const volume = Number.isFinite(settings.volume) ? Math.min(1, Math.max(0, settings.volume)) : DEFAULT_SOUND_SETTINGS.volume;
  if (volume <= 0) return false;

  const now = Date.now();
  if (!force) {
    if (opts.dedupeKey && !rememberDedupeKey(opts.dedupeKey, now)) {
      return false;
    }
    const last = lastPlayedByKind.get(kind);
    if (last !== undefined && now - last < COOLDOWN_MS[kind]) {
      return false;
    }
  }

  const ctx = getOrCreateAudioContext();
  if (!ctx) return false;

  try {
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    const startBase = ctx.currentTime + 0.005;
    const steps = SOUND_PATTERNS[kind];
    for (const step of steps) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const t0 = startBase + step.startOffset;
      const tEnd = t0 + step.duration;
      const peak = step.gain * volume;

      osc.type = step.type;
      osc.frequency.setValueAtTime(step.freq, t0);
      if (step.endFreq !== undefined) {
        osc.frequency.exponentialRampToValueAtTime(step.endFreq, tEnd);
      }

      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(peak, t0 + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, tEnd);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(tEnd + 0.02);
    }
    if (!force) {
      lastPlayedByKind.set(kind, now);
    }
    return true;
  } catch {
    return false;
  }
}

export interface SubagentSoundSnapshot {
  id: string;
  status: string;
  updatedAt?: string;
  pendingPermission?: { approvalId: string } | null;
}

export interface SubagentSoundAlert {
  kind: SoundEventKind;
  dedupeKey: string;
}

const NON_TERMINAL_STATUSES = new Set(["pending", "running", "awaiting_permission"]);
const RECENT_COMPLETION_WINDOW_MS = 30_000;
const MAX_TRACKED_SUBAGENT_CONVS = 50;
const trackedSubagentsByConv = new Map<string, Map<string, string>>();

/**
 * Computes sound alerts for subagent lifecycle transitions in a conversation.
 * The first snapshot for a conversation seeds state silently so opening chat
 * history never replays chimes for old completed or failed workers.
 */
export function collectSubagentTransitionAlerts(
  conversationId: string,
  list: SubagentSoundSnapshot[],
  opts: { isSnapshot?: boolean; now?: number } = {},
): SubagentSoundAlert[] {
  if (!conversationId) return [];
  const now = opts.now ?? Date.now();
  const prevMap = trackedSubagentsByConv.get(conversationId);
  const nextMap = new Map<string, string>();
  const alerts: SubagentSoundAlert[] = [];

  for (const sa of list) {
    nextMap.set(sa.id, sa.status);
  }

  trackedSubagentsByConv.delete(conversationId);
  trackedSubagentsByConv.set(conversationId, nextMap);
  if (trackedSubagentsByConv.size > MAX_TRACKED_SUBAGENT_CONVS) {
    const oldest = trackedSubagentsByConv.keys().next().value;
    if (oldest !== undefined) trackedSubagentsByConv.delete(oldest);
  }

  if (!prevMap || opts.isSnapshot) {
    return alerts;
  }

  for (const sa of list) {
    const prevStatus = prevMap.get(sa.id);
    if (sa.status === "awaiting_permission" && sa.pendingPermission?.approvalId) {
      if (prevStatus !== "awaiting_permission") {
        alerts.push({ kind: "attention", dedupeKey: `perm:${sa.pendingPermission.approvalId}` });
      }
      continue;
    }

    const transitionedFromActive = prevStatus !== undefined && NON_TERMINAL_STATUSES.has(prevStatus);
    const updatedMs = sa.updatedAt ? Date.parse(sa.updatedAt) : NaN;
    const brandNewRecentTerminal =
      prevStatus === undefined &&
      Number.isFinite(updatedMs) &&
      now - updatedMs >= 0 &&
      now - updatedMs <= RECENT_COMPLETION_WINDOW_MS;

    if (sa.status === "completed" && (transitionedFromActive || brandNewRecentTerminal)) {
      alerts.push({ kind: "subagent_done", dedupeKey: `sa:${sa.id}:completed` });
    } else if (sa.status === "failed" && (transitionedFromActive || brandNewRecentTerminal)) {
      alerts.push({ kind: "error", dedupeKey: `sa:${sa.id}:failed` });
    }
  }

  return alerts;
}

/** Test-only reset for module-level audio and dedupe caches. */
export function __resetSoundStateForTests(): void {
  lastPlayedByKind.clear();
  seenDedupeKeys.clear();
  trackedSubagentsByConv.clear();
  if (sharedCtx) {
    try {
      void sharedCtx.close();
    } catch {
      /* ignore */
    }
    sharedCtx = null;
  }
}
