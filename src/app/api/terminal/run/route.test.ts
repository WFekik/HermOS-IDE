import { NextRequest } from "next/server";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";

const MOCK_USER = vi.hoisted(() => ({ id: "term-run-user", email: "term@hermos.local" }));
const MOCK_WS = vi.hoisted(() => ({ id: "ws-term-run", name: "ws-term", rootDir: "" }));

vi.mock("@/lib/session", () => ({
  requireUser: async () => MOCK_USER,
}));

vi.mock("@/lib/rate-limit", () => ({
  RATE_LIMITS: { terminal: { capacity: 100, refillPerSec: 100 } },
  withRateLimit: async () => null,
  getClientIp: () => "127.0.0.1",
}));

vi.mock("@/lib/workspace", async () => {
  const actual = await vi.importActual<typeof import("@/lib/workspace")>("@/lib/workspace");
  return {
    ...actual,
    getActiveWorkspace: async () => MOCK_WS,
    ensureDefaultWorkspace: async () => MOCK_WS,
  };
});

vi.mock("@/app/api/_lib/helpers", async () => {
  const actual = await vi.importActual<typeof import("@/app/api/_lib/helpers")>("@/app/api/_lib/helpers");
  return {
    ...actual,
    audit: vi.fn(async () => {}),
  };
});

import { POST } from "./route";

describe("POST /api/terminal/run", () => {
  let wsRoot = "";

  beforeEach(async () => {
    wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-term-run-"));
    MOCK_WS.rootDir = wsRoot;
  });

  afterEach(async () => {
    if (wsRoot) {
      await fs.rm(wsRoot, { recursive: true, force: true }).catch(() => {});
      wsRoot = "";
    }
  });

  it("streams stdout chunks in real time over SSE before process exits", async () => {
    const cmd = 'node -e "console.log(\'tick1\'); setTimeout(() => { console.log(\'tick2\'); console.error(\'err1\'); }, 60)"';
    const req = new NextRequest("http://127.0.0.1:3000/api/terminal/run", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        command: cmd,
        shell: process.platform === "win32" ? "pwsh" : "bash",
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.body).toBeTruthy();

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const events: Array<{ type: string; stream?: string; text?: string; exitCode?: number; durationMs?: number }> = [];
    let buf = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const frames = buf.split("\n\n");
      buf = frames.pop() ?? "";
      for (const frame of frames) {
        if (!frame.startsWith("data:")) continue;
        events.push(JSON.parse(frame.slice(5).trim()));
      }
    }

    expect(events[0]?.type).toBe("start");
    const chunks = events.filter((e) => e.type === "chunk");
    const joinedOut = chunks.filter((c) => c.stream === "stdout").map((c) => c.text).join("");
    const joinedErr = chunks.filter((c) => c.stream === "stderr").map((c) => c.text).join("");
    expect(joinedOut).toContain("tick1");
    expect(joinedOut).toContain("tick2");
    expect(joinedErr).toContain("err1");

    const doneEvt = events.find((e) => e.type === "done");
    expect(doneEvt?.exitCode).toBe(0);
    expect(typeof doneEvt?.durationMs).toBe("number");
  }, 15000);

  it("preserves JSON response for Accept: application/json callers", async () => {
    const req = new NextRequest("http://127.0.0.1:3000/api/terminal/run", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        command: 'node -e "console.log(\'json-ok\')"',
        shell: process.platform === "win32" ? "pwsh" : "bash",
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.stdout).toContain("json-ok");
    expect(json.exitCode).toBe(0);
  }, 15000);

  it("rejects invalid payloads with 400", async () => {
    const req = new NextRequest("http://127.0.0.1:3000/api/terminal/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: "", shell: "bash" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });
});
