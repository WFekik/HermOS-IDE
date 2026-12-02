import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";

const MOCK_USER = vi.hoisted(() => ({ id: "cmd-api-user", email: "cmd@hermos.local" }));

vi.mock("@/lib/session", () => ({
  requireUser: async () => MOCK_USER,
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: async () => null,
}));

import { GET, POST } from "./route";
import * as workspace from "@/lib/workspace";
import {
  clearUserRecentBackgroundCommands,
  SERVER_BOOT_ID,
  startBackgroundCommand,
  stopAllUserBackgroundCommands,
} from "@/lib/workspace";

describe("/api/workspace/commands route", () => {
  let wsRoot = "";

  beforeEach(async () => {
    stopAllUserBackgroundCommands(MOCK_USER.id);
    clearUserRecentBackgroundCommands(MOCK_USER.id);
    if (!wsRoot) {
      wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-cmds-api-"));
    }
  });

  it("rejects invalid payloads and missing targets on stop", async () => {
    const badJson = await POST(
      new NextRequest("http://127.0.0.1/api/workspace/commands", {
        method: "POST",
        body: "not json",
      }),
    );
    expect(badJson.status).toBe(400);

    const missingTarget = await POST(
      new NextRequest("http://127.0.0.1/api/workspace/commands", {
        method: "POST",
        body: JSON.stringify({ action: "stop" }),
      }),
    );
    expect(missingTarget.status).toBe(400);
  });

  it("lists running/recent commands, stops specific & all commands, and clears recent history", async () => {
    const start1 = startBackgroundCommand(
      MOCK_USER.id,
      "conv-1",
      "ws",
      'node -e "setInterval(()=>{},1000)"',
      { rootDir: wsRoot },
    );
    const start2 = startBackgroundCommand(
      MOCK_USER.id,
      "conv-2",
      "ws",
      'node -e "setInterval(()=>{},1000)"',
      { rootDir: wsRoot },
    );
    expect(start1.ok).toBe(true);
    expect(start2.ok).toBe(true);

    const listRes = await GET(new NextRequest("http://127.0.0.1/api/workspace/commands"));
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.serverBootId).toBe(SERVER_BOOT_ID);
    expect(listJson.running).toHaveLength(2);

    // Stop a single command by commandId without needing conversationId
    const stopOneRes = await POST(
      new NextRequest("http://127.0.0.1/api/workspace/commands", {
        method: "POST",
        body: JSON.stringify({ action: "stop", commandId: start1.commandId }),
      }),
    );
    expect(stopOneRes.status).toBe(200);
    const stopOneJson = await stopOneRes.json();
    expect(stopOneJson.ok).toBe(true);
    expect(stopOneJson.stoppedCount).toBe(1);
    expect(stopOneJson.running).toHaveLength(1);
    expect(stopOneJson.running[0].commandId).toBe(start2.commandId);
    expect(stopOneJson.recentCompleted[0].status).toBe("stopped");

    // Stop all remaining commands
    const stopAllRes = await POST(
      new NextRequest("http://127.0.0.1/api/workspace/commands", {
        method: "POST",
        body: JSON.stringify({ action: "stop_all" }),
      }),
    );
    expect(stopAllRes.status).toBe(200);
    const stopAllJson = await stopAllRes.json();
    expect(stopAllJson.stoppedCount).toBe(1);
    expect(stopAllJson.running).toHaveLength(0);
    expect(stopAllJson.recentCompleted.length).toBeGreaterThanOrEqual(2);

    // Clear recent history
    const clearRes = await POST(
      new NextRequest("http://127.0.0.1/api/workspace/commands", {
        method: "POST",
        body: JSON.stringify({ action: "clear_recent" }),
      }),
    );
    expect(clearRes.status).toBe(200);
    const clearJson = await clearRes.json();
    expect(clearJson.recentCompleted).toEqual([]);

    await fs.rm(wsRoot, { recursive: true, force: true }).catch(() => {});
    wsRoot = "";
  });

  it("discovers multi-stack quickTasks when includeTasks=1 without affecting default fast polling", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-cmds-tasks-"));
    await fs.writeFile(path.join(tmp, "Cargo.toml"), '[package]\nname = "demo"\n', "utf8");
    const wsSpy = vi.spyOn(workspace, "getActiveWorkspace").mockResolvedValueOnce({
      id: "ws-rust",
      name: "rust-demo",
      rootDir: tmp,
      isActive: true,
    });

    const res = await GET(new NextRequest("http://127.0.0.1/api/workspace/commands?includeTasks=1"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.workspaceId).toBe("ws-rust");
    expect(json.quickTasks.map((t: { command: string }) => t.command)).toContain("cargo check");
    expect(json.quickTasks.map((t: { command: string }) => t.command)).toContain("cargo test");

    wsSpy.mockRestore();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });
});
