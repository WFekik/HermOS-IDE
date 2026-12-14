/**
 * Loop-convergence detector shared by agent and subagent reasoning loops.
 * Catches repetitive prose, repeated identical tool calls, pure subagent-polling
 * stalls, and multi-step tool-call rotation cycles (period 2..5).
 */
export class ConvergenceDetector {
  private history: string[] = [];
  private toolSignatures: string[] = [];
  private pollOnlyStreak = 0;
  private proseStreak = 0;
  private lastProse = "";
  private sigStreak = 0;
  private lastSigTracked = "";
  public lastConsecutive = 0;
  public lastCycleKind: "two" | "three" | "four" | "rotation" | "prose" | "poll" | "toolloop" | null = null;

  private normalize(text: string): string {
    return text.trim().toLowerCase().replace(/\s+/g, " ");
  }

  /** True when the last 8 tool signatures form an ABABABAB 2-cycle (A != B). */
  private hasTwoCycle(): boolean {
    const s = this.toolSignatures;
    const len = s.length;
    if (len < 8) return false;
    const a = s[len - 1];
    const b = s[len - 2];
    if (a === b) return false;
    for (let i = 0; i < 8; i += 2) {
      if (s[len - 1 - i] !== a || s[len - 2 - i] !== b) return false;
    }
    return true;
  }

  /** True when the last 9 tool signatures form an ABCABCABC 3-cycle (not all equal). */
  private hasThreeCycle(): boolean {
    const s = this.toolSignatures;
    const len = s.length;
    if (len < 9) return false;
    const a = s[len - 1];
    const b = s[len - 2];
    const c = s[len - 3];
    if (a === b && b === c) return false;
    for (let i = 0; i < 9; i += 3) {
      if (s[len - 1 - i] !== a || s[len - 2 - i] !== b || s[len - 3 - i] !== c) return false;
    }
    return true;
  }

  /** True when the last 8 tool signatures form an ABCDABCD 4-cycle (period 4, not all equal). */
  private hasFourCycle(): boolean {
    const s = this.toolSignatures;
    const len = s.length;
    if (len < 8) return false;
    const window = s.slice(len - 8);
    if (new Set(window).size < 2) return false;
    for (let i = 0; i < 8; i++) {
      if (s[len - 1 - i] !== s[len - 1 - (i % 4)]) return false;
    }
    return true;
  }

  /** Generic rotation check for periods 2..5 over up to the last 12 tool signatures. */
  private hasRotationCycle(): number | null {
    const s = this.toolSignatures;
    const len = s.length;
    if (len < 10) return null;
    const windowLen = Math.min(len, 12);
    const window = s.slice(len - windowLen);
    if (new Set(window).size < 2) return null;
    for (let period = 2; period <= 5; period++) {
      if (windowLen < period * 2) continue;
      const checkLen = Math.floor(windowLen / period) * period;
      const tail = window.slice(window.length - checkLen);
      let ok = true;
      for (let i = 0; i < tail.length; i++) {
        if (tail[i] !== tail[i % period]) {
          ok = false;
          break;
        }
      }
      if (ok) return period;
    }
    return null;
  }

  private toolSignature(toolCalls?: Array<{ name?: string; toolName?: string; args?: unknown }>): string {
    if (!toolCalls || toolCalls.length === 0) return "no_tools";
    const progressCalls = toolCalls.filter((t) => (t.name || t.toolName || "") !== "get_subagent");
    if (progressCalls.length === 0) return "no_tools";
    return progressCalls
      .map((t) => {
        const name = t.name || t.toolName || "";
        let a = t.args;
        if (typeof a === "string") {
          try {
            a = JSON.parse(a);
          } catch {
            /* ignore */
          }
        }
        let op = "";
        const aObj = a && typeof a === "object" ? (a as Record<string, unknown>) : null;
        if (aObj) {
          if (Array.isArray(aObj.edits)) {
            op = aObj.edits
              .map((e: unknown) => {
                const ed = e && typeof e === "object" ? (e as Record<string, unknown>) : {};
                return `${ed.find ?? ed.old_string ?? ""}=>${ed.replace ?? ed.new_string ?? ""}`;
              })
              .join(";");
          } else if (aObj.TargetContent !== undefined || aObj.ReplacementContent !== undefined) {
            op = `${aObj.StartLine ?? ""}:${aObj.TargetContent ?? ""}=>${aObj.ReplacementContent ?? ""}`;
          } else if (aObj.find !== undefined || aObj.replace !== undefined) {
            op = `${aObj.find ?? ""}=>${aObj.replace ?? ""}`;
          } else if (aObj.command !== undefined || aObj.CommandLine !== undefined) {
            op = String(aObj.command ?? aObj.CommandLine ?? "");
          } else if (aObj.content !== undefined || aObj.CodeContent !== undefined) {
            const c = String(aObj.content ?? aObj.CodeContent ?? "");
            op = `len:${c.length}:${c.slice(0, 50)}`;
          } else {
            try {
              op = JSON.stringify(aObj);
            } catch {
              op = "";
            }
          }
        }
        if (op.length > 200) op = op.slice(0, 200);
        const p = String(aObj?.path || aObj?.TargetFile || aObj?.file || aObj?.filePath || "");
        return `${name}:${p}:${op}`;
      })
      .join("|");
  }

  /** Record an iteration's text and tool calls; returns `"ok"`, `"warn"` (3 repeats), or `"break"` (5 repeats / cycle). */
  record(
    iterText: string,
    toolCalls?: Array<{ name?: string; toolName?: string; args?: unknown }>,
  ): "ok" | "warn" | "break" {
    const normalized = this.normalize(iterText);
    const toolSig = this.toolSignature(toolCalls);

    const hasTools = Boolean(toolCalls && toolCalls.length > 0);
    const pollOnly =
      hasTools &&
      (toolCalls ?? []).every((t) => (t.name || t.toolName || "") === "get_subagent");

    if (pollOnly) {
      this.pollOnlyStreak++;
      if (this.pollOnlyStreak >= 5) {
        this.lastConsecutive = this.pollOnlyStreak;
        this.lastCycleKind = "poll";
        return "break";
      }
      return "ok";
    }
    this.pollOnlyStreak = 0;

    // Same-signature streak: identical tool batch every iteration regardless
    // of prose is a loop even when narration varies (prose fingerprint and
    // cycle detectors both miss that shape).
    if (toolSig !== "no_tools") {
      this.sigStreak = toolSig === this.lastSigTracked ? this.sigStreak + 1 : 1;
      this.lastSigTracked = toolSig;
    } else {
      this.sigStreak = 0;
      this.lastSigTracked = "";
    }

    // Prose streak independent of tool-signature resets: identical narration
    // across iterations is a loop even when the calls around it vary — but
    // genuinely novel tool signatures count as progress and reset it.
    const sigIsNovel = !this.toolSignatures.includes(toolSig);
    if (normalized) {
      this.proseStreak =
        normalized === this.lastProse && !sigIsNovel ? this.proseStreak + 1 : 1;
      this.lastProse = normalized;
    } else {
      this.proseStreak = 0;
      this.lastProse = "";
    }

    const lastToolSig = this.toolSignatures[this.toolSignatures.length - 1];
    this.toolSignatures.push(toolSig);
    if (this.toolSignatures.length > 20) {
      this.toolSignatures.splice(0, this.toolSignatures.length - 20);
    }

    if (this.hasTwoCycle()) {
      this.lastConsecutive = 8;
      this.lastCycleKind = "two";
      return "break";
    }
    if (this.hasThreeCycle()) {
      this.lastConsecutive = 9;
      this.lastCycleKind = "three";
      return "break";
    }
    if (this.hasFourCycle()) {
      this.lastConsecutive = 8;
      this.lastCycleKind = "four";
      return "break";
    }
    const rotationPeriod = this.hasRotationCycle();
    if (rotationPeriod !== null) {
      this.lastConsecutive = Math.min(this.toolSignatures.length, 12);
      this.lastCycleKind = "rotation";
      return "break";
    }

    if (hasTools && toolSig !== "no_tools" && toolSig !== lastToolSig) {
      this.history = [];
      this.lastConsecutive = 0;
      this.lastCycleKind = null;
    }

    const fingerprint = normalized || (hasTools && toolSig !== "no_tools" ? `__tool__:${toolSig}` : "");
    if (!fingerprint) {
      return "ok";
    }

    this.history.push(fingerprint);
    if (this.history.length > 30) {
      this.history.splice(0, this.history.length - 30);
    }

    let consecutive = 0;
    const current = this.history[this.history.length - 1];
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i] === current) consecutive++;
      else break;
    }
    this.lastConsecutive = consecutive;

    if (consecutive >= 5) {
      this.lastCycleKind = "prose";
      return "break";
    }
    if (consecutive >= 3) return "warn";

    if (this.sigStreak >= 6) {
      this.lastConsecutive = this.sigStreak;
      this.lastCycleKind = "toolloop";
      return "break";
    }

    // Prose-only streak (tool signatures kept changing, resetting history):
    // warn later than the fingerprint path (4) and break at 6.
    if (this.proseStreak >= 6) {
      this.lastConsecutive = this.proseStreak;
      this.lastCycleKind = "prose";
      return "break";
    }
    if (this.proseStreak >= 4) return "warn";
    return "ok";
  }

  reset(): void {
    this.history = [];
    this.toolSignatures = [];
    this.pollOnlyStreak = 0;
    this.proseStreak = 0;
    this.lastProse = "";
    this.sigStreak = 0;
    this.lastSigTracked = "";
    this.lastConsecutive = 0;
    this.lastCycleKind = null;
  }
}
