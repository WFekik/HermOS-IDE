// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  DEFAULT_SOUND_SETTINGS,
  SOUND_SETTINGS_KEY,
  __resetSoundStateForTests,
  collectSubagentTransitionAlerts,
  installAudioUnlock,
  loadSoundSettings,
  mergeSoundSettings,
  playSound,
  sanitizeSoundSettingsPatch,
  saveSoundSettings,
} from "./sounds";

class FakeAudioParam {
  setValueAtTime = vi.fn();
  linearRampToValueAtTime = vi.fn();
  exponentialRampToValueAtTime = vi.fn();
}

class FakeOscillator {
  type: OscillatorType = "sine";
  frequency = new FakeAudioParam();
  connect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
}

class FakeGain {
  gain = new FakeAudioParam();
  connect = vi.fn();
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  state: AudioContextState = "running";
  currentTime = 1.0;
  destination = {};
  oscillators: FakeOscillator[] = [];
  gains: FakeGain[] = [];
  resume = vi.fn(async () => {
    this.state = "running";
  });
  close = vi.fn(async () => {
    this.state = "closed";
  });

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  createOscillator() {
    const osc = new FakeOscillator();
    this.oscillators.push(osc);
    return osc;
  }

  createGain() {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }
}

describe("sound settings persistence & validation", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("loads defaults when storage is empty or corrupted", () => {
    expect(loadSoundSettings()).toEqual(DEFAULT_SOUND_SETTINGS);
    window.localStorage.setItem(SOUND_SETTINGS_KEY, "{not-json");
    expect(loadSoundSettings()).toEqual(DEFAULT_SOUND_SETTINGS);
    window.localStorage.setItem(SOUND_SETTINGS_KEY, JSON.stringify(["array"]));
    expect(loadSoundSettings()).toEqual(DEFAULT_SOUND_SETTINGS);
  });

  it("saves and restores valid settings with allowlist merging", () => {
    const saved = {
      enabled: false,
      volume: 0.75,
      onlyWhenUnfocused: true,
      events: {
        attention: true,
        done: false,
        subagentDone: false,
        error: true,
      },
    };
    expect(saveSoundSettings(saved)).toBe(true);
    expect(loadSoundSettings()).toEqual(saved);

    window.localStorage.setItem(
      SOUND_SETTINGS_KEY,
      JSON.stringify({ enabled: true, volume: 2, unknown: "bad", events: { done: "nope" } }),
    );
    expect(loadSoundSettings()).toEqual({
      ...DEFAULT_SOUND_SETTINGS,
      enabled: true,
    });
  });

  it("validates patches without silently clamping out-of-range volume", () => {
    expect(sanitizeSoundSettingsPatch({ volume: 0.4 })).toEqual({ volume: 0.4 });
    expect(sanitizeSoundSettingsPatch({ volume: 1.5 })).toBeNull();
    expect(sanitizeSoundSettingsPatch({ volume: -0.1 })).toBeNull();
    expect(sanitizeSoundSettingsPatch({ volume: Number.NaN })).toBeNull();

    const merged = mergeSoundSettings(DEFAULT_SOUND_SETTINGS, {
      events: { subagentDone: false },
    });
    expect(merged.events.subagentDone).toBe(false);
    expect(merged.events.attention).toBe(true);
    expect(merged.events.done).toBe(true);
    expect(merged.events.error).toBe(true);
  });
});

describe("playSound", () => {
  beforeEach(() => {
    FakeAudioContext.instances = [];
    __resetSoundStateForTests();
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T12:00:00Z"));
  });

  afterEach(() => {
    __resetSoundStateForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("plays distinct oscillator patterns for every event kind", () => {
    expect(playSound("attention")).toBe(true);
    expect(playSound("done")).toBe(true);
    expect(playSound("subagent_done")).toBe(true);
    expect(playSound("error")).toBe(true);

    const ctx = FakeAudioContext.instances[0];
    expect(ctx).toBeDefined();
    // 2 (attention) + 3 (done) + 2 (subagent_done) + 2 (error)
    expect(ctx.oscillators.length).toBe(9);
    expect(ctx.oscillators.every((o) => o.start.mock.calls.length === 1)).toBe(true);
    expect(ctx.oscillators.every((o) => o.stop.mock.calls.length === 1)).toBe(true);
  });

  it("respects master toggle, per-event toggle, volume=0, and onlyWhenUnfocused", () => {
    expect(
      playSound("done", { settings: { ...DEFAULT_SOUND_SETTINGS, enabled: false } }),
    ).toBe(false);
    expect(
      playSound("subagent_done", {
        settings: {
          ...DEFAULT_SOUND_SETTINGS,
          events: { ...DEFAULT_SOUND_SETTINGS.events, subagentDone: false },
        },
      }),
    ).toBe(false);
    expect(
      playSound("attention", { settings: { ...DEFAULT_SOUND_SETTINGS, volume: 0 } }),
    ).toBe(false);

    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    expect(
      playSound("done", {
        settings: { ...DEFAULT_SOUND_SETTINGS, onlyWhenUnfocused: true },
      }),
    ).toBe(false);

    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    expect(
      playSound("done", {
        settings: { ...DEFAULT_SOUND_SETTINGS, onlyWhenUnfocused: true },
      }),
    ).toBe(true);
  });

  it("force preview bypasses enabled toggle, focus gate, dedupe, and cooldown", () => {
    const disabled = { ...DEFAULT_SOUND_SETTINGS, enabled: false, onlyWhenUnfocused: true };
    expect(playSound("attention", { settings: disabled, force: true, dedupeKey: "k1" })).toBe(true);
    expect(playSound("attention", { settings: disabled, force: true, dedupeKey: "k1" })).toBe(true);
    expect(FakeAudioContext.instances[0].oscillators.length).toBe(4);
  });

  it("deduplicates by key and enforces per-kind cooldown", () => {
    expect(playSound("attention", { dedupeKey: "perm:1" })).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(playSound("attention", { dedupeKey: "perm:1" })).toBe(false);

    expect(playSound("attention", { dedupeKey: "perm:2" })).toBe(true);
    vi.advanceTimersByTime(100);
    expect(playSound("attention", { dedupeKey: "perm:3" })).toBe(false);
    vi.advanceTimersByTime(500);
    expect(playSound("attention", { dedupeKey: "perm:4" })).toBe(true);
  });

  it("resumes a suspended AudioContext and unlocks on first pointer interaction", () => {
    const cleanup = installAudioUnlock();
    window.dispatchEvent(new Event("pointerdown"));
    expect(FakeAudioContext.instances.length).toBe(1);
    cleanup();

    const ctx = FakeAudioContext.instances[0];
    ctx.state = "suspended";
    expect(playSound("done")).toBe(true);
    expect(ctx.resume).toHaveBeenCalledTimes(1);
  });

  it("returns false cleanly when AudioContext is unavailable or throws", () => {
    vi.stubGlobal("AudioContext", undefined);
    expect(playSound("done")).toBe(false);

    vi.stubGlobal(
      "AudioContext",
      class {
        constructor() {
          throw new Error("blocked");
        }
      },
    );
    expect(playSound("done")).toBe(false);
  });
});

describe("collectSubagentTransitionAlerts", () => {
  beforeEach(() => {
    __resetSoundStateForTests();
  });

  it("seeds initial history silently and alerts on active -> terminal/permission transitions", () => {
    const now = Date.parse("2026-12-25T12:00:00Z");
    const oldTs = "2026-12-25T11:00:00Z";
    const recentTs = "2026-12-25T11:59:55Z";

    // Initial load: old completed subagent must stay silent
    expect(
      collectSubagentTransitionAlerts(
        "conv-1",
        [
          { id: "sa-old", status: "completed", updatedAt: oldTs },
          { id: "sa-run", status: "running", updatedAt: recentTs },
          { id: "sa-fail", status: "running", updatedAt: recentTs },
          { id: "sa-perm", status: "running", updatedAt: recentTs },
        ],
        { now },
      ),
    ).toEqual([]);

    // Explicit re-snapshot also stays silent
    expect(
      collectSubagentTransitionAlerts(
        "conv-1",
        [
          { id: "sa-old", status: "completed", updatedAt: oldTs },
          { id: "sa-run", status: "running", updatedAt: recentTs },
          { id: "sa-fail", status: "running", updatedAt: recentTs },
          { id: "sa-perm", status: "running", updatedAt: recentTs },
        ],
        { isSnapshot: true, now },
      ),
    ).toEqual([]);

    // Transitions emit exact alerts
    expect(
      collectSubagentTransitionAlerts(
        "conv-1",
        [
          { id: "sa-old", status: "completed", updatedAt: oldTs },
          { id: "sa-run", status: "completed", updatedAt: recentTs },
          { id: "sa-fail", status: "failed", updatedAt: recentTs },
          {
            id: "sa-perm",
            status: "awaiting_permission",
            updatedAt: recentTs,
            pendingPermission: { approvalId: "ap-9" },
          },
          { id: "sa-fast", status: "completed", updatedAt: recentTs },
          { id: "sa-stale-new", status: "completed", updatedAt: oldTs },
        ],
        { now },
      ),
    ).toEqual([
      { kind: "subagent_done", dedupeKey: "sa:sa-run:completed" },
      { kind: "error", dedupeKey: "sa:sa-fail:failed" },
      { kind: "attention", dedupeKey: "perm:ap-9" },
      { kind: "subagent_done", dedupeKey: "sa:sa-fast:completed" },
    ]);

    // Repeat of identical state does not re-emit
    expect(
      collectSubagentTransitionAlerts(
        "conv-1",
        [
          { id: "sa-run", status: "completed", updatedAt: recentTs },
          { id: "sa-fail", status: "failed", updatedAt: recentTs },
          {
            id: "sa-perm",
            status: "awaiting_permission",
            updatedAt: recentTs,
            pendingPermission: { approvalId: "ap-9" },
          },
        ],
        { now },
      ),
    ).toEqual([]);
  });
});
