import { describe, it, expect } from "vitest";
import { ConvergenceDetector } from "./convergence";

describe("ConvergenceDetector", () => {
  it("returns ok on distinct productive tool calls", () => {
    const det = new ConvergenceDetector();
    expect(det.record("Reading file a", [{ name: "read_file", args: { path: "a.ts" } }])).toBe("ok");
    expect(det.record("Reading file b", [{ name: "read_file", args: { path: "b.ts" } }])).toBe("ok");
    expect(det.record("Reading file c", [{ name: "read_file", args: { path: "c.ts" } }])).toBe("ok");
    expect(det.record("Reading file d", [{ name: "read_file", args: { path: "d.ts" } }])).toBe("ok");
  });

  it("warns at 4 and breaks at 6 on identical prose with rotating seen tool calls", () => {
    const det = new ConvergenceDetector();
    const verdicts: string[] = [];
    const queries = ["alpha", "beta", "gamma"];
    for (let i = 0; i < 8; i++) {
      verdicts.push(
        det.record("Let me stop the dev server and check the remaining details", [
          { name: "grep", args: { query: queries[i % 3] } },
        ]),
      );
    }
    // First cycle is novel work (ok); repeats of seen signatures accumulate.
    expect(verdicts).toEqual(["ok", "ok", "ok", "ok", "ok", "warn", "warn", "break"]);
    expect(det.lastCycleKind).toBe("prose");
  });

  it("warns at 3 consecutive identical tool/prose turns and breaks at 5", () => {
    const det = new ConvergenceDetector();
    const calls = [{ name: "grep", args: { query: "foo" } }];
    expect(det.record("", calls)).toBe("ok");
    expect(det.record("", calls)).toBe("ok");
    expect(det.record("", calls)).toBe("warn");
    expect(det.record("", calls)).toBe("warn");
    expect(det.record("", calls)).toBe("break");
    expect(det.lastCycleKind).toBe("prose");
    expect(det.lastConsecutive).toBe(5);
  });

  it("detects ABAB 2-cycle tool loops", () => {
    const det = new ConvergenceDetector();
    const a = [{ name: "read_file", args: { path: "a.ts" } }];
    const b = [{ name: "read_file", args: { path: "b.ts" } }];
    let verdict: string = "ok";
    for (let i = 0; i < 8; i++) {
      verdict = det.record(`step ${i}`, i % 2 === 0 ? a : b);
    }
    expect(verdict).toBe("break");
    expect(det.lastCycleKind).toBe("two");
  });

  it("detects ABC 3-cycle tool loops", () => {
    const det = new ConvergenceDetector();
    const ops = [
      [{ name: "read_file", args: { path: "a.ts" } }],
      [{ name: "read_file", args: { path: "b.ts" } }],
      [{ name: "read_file", args: { path: "c.ts" } }],
    ];
    let verdict: string = "ok";
    for (let i = 0; i < 9; i++) {
      verdict = det.record(`step ${i}`, ops[i % 3]);
    }
    expect(verdict).toBe("break");
    expect(det.lastCycleKind).toBe("three");
  });

  it("breaks at 6 identical tool signatures even when prose varies", () => {
    const det = new ConvergenceDetector();
    let verdict: string = "ok";
    for (let i = 0; i < 6; i++) {
      verdict = det.record(`checking step ${i} now`, [
        { name: "grep", args: { query: "same" } },
      ]);
    }
    expect(verdict).toBe("break");
    expect(det.lastCycleKind).toBe("toolloop");
  });

  it("breaks poll-only get_subagent streaks at 5", () => {
    const det = new ConvergenceDetector();
    const poll = [{ name: "get_subagent", args: { id: "sa-1" } }];
    for (let i = 0; i < 4; i++) {
      expect(det.record("", poll)).toBe("ok");
    }
    expect(det.record("", poll)).toBe("break");
    expect(det.lastCycleKind).toBe("poll");
  });
});
