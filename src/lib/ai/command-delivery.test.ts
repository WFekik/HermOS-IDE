import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  initCommandDelivery,
  resetCommandDeliveryForTest,
  reconcileRunningCommandToolCalls,
  reconcileDeadBackgroundCommands,
} from "./command-delivery";
import * as workspace from "@/lib/workspace";
import * as subagentQueue from "@/lib/ai/subagent-queue";
import * as subagentDelivery from "@/lib/ai/subagent-delivery";
import * as subagentSession from "@/lib/ai/subagent-session";
import { db } from "@/lib/db";

describe("command-delivery — background tool wake-up architecture", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetCommandDeliveryForTest();
  });

  it("delivers completed background command, updates tool call, and wakes idle agent", async () => {
    let capturedListener: ((userId: string, conversationId: string, completed: workspace.CompletedCommand) => Promise<void>) | null = null;
    vi.spyOn(workspace, "onBackgroundCommandCompleted").mockImplementation((fn: any) => {
      capturedListener = fn;
      return () => {};
    });

    vi.spyOn(subagentQueue, "isRunActive").mockReturnValue(false);
    const wakeSpy = vi.spyOn(subagentDelivery, "grantAndPublishWake").mockImplementation(() => {});
    const ackSpy = vi.spyOn(workspace, "acknowledgeCompletedCommand").mockImplementation(() => {});

    const mockCreateMessage = vi.spyOn(db.message, "create").mockResolvedValue({ id: "msg-1" } as any);
    vi.spyOn(db.message, "findFirst").mockResolvedValue({
      id: "asst-1",
      role: "assistant",
      toolCalls: JSON.stringify([
        {
          id: "tc-1",
          name: "run_command",
          status: "running",
          result: { status: "running", running: true },
        },
      ]),
    } as any);
    const mockUpdateMessage = vi.spyOn(db.message, "update").mockResolvedValue({} as any);

    initCommandDelivery();

    expect(capturedListener).toBeTruthy();

    // Simulate background command completion
    await capturedListener!("u1", "conv1", {
      command: "npm test",
      stdout: "PASS all 10 tests",
      stderr: "",
      exitCode: 0,
      completedAt: Date.now(),
      execId: "exec_123",
    });

    // 1. Verifies message is created with command output
    expect(mockCreateMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          conversationId: "conv1",
          role: "user",
          content: expect.stringContaining("npm test"),
        }),
      }),
    );

    // 2. Verifies previous assistant tool call is updated from running to done
    expect(mockUpdateMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "asst-1" },
        data: expect.objectContaining({
          toolCalls: expect.stringContaining('"status":"done"'),
        }),
      }),
    );

    // 3. Verifies command was acknowledged
    expect(ackSpy).toHaveBeenCalledWith("u1", "conv1", "exec_123");

    // 4. Verifies wake was issued to wake up the agent
    expect(wakeSpy).toHaveBeenCalledWith("u1", "conv1");

    // 5. Verifies the completion is acknowledged only AFTER the durable
    // post — acking first would lose the completion forever if the write
    // failed (the executor drain gates on this ack and would skip it)
    expect(mockCreateMessage.mock.invocationCallOrder[0]).toBeLessThan(
      ackSpy.mock.invocationCallOrder[0],
    );
  });

  it("does not wake or post message if agent run is currently active", async () => {
    let capturedListener: ((userId: string, conversationId: string, completed: workspace.CompletedCommand) => Promise<void>) | null = null;
    vi.spyOn(workspace, "onBackgroundCommandCompleted").mockImplementation((fn: any) => {
      capturedListener = fn;
      return () => {};
    });

    vi.spyOn(subagentQueue, "isRunActive").mockReturnValue(true);
    const wakeSpy = vi.spyOn(subagentDelivery, "grantAndPublishWake");
    const mockCreateMessage = vi.spyOn(db.message, "create");

    initCommandDelivery();
    expect(capturedListener).toBeTruthy();

    await capturedListener!("u1", "conv1", {
      command: "npm run build",
      stdout: "Building...",
      stderr: "",
      exitCode: 0,
      completedAt: Date.now(),
      execId: "exec_456",
    });

    expect(mockCreateMessage).not.toHaveBeenCalled();
    expect(wakeSpy).not.toHaveBeenCalled();
  });

  it("updates only the tool call whose execId matches the completed command", async () => {
    let capturedListener: ((userId: string, conversationId: string, completed: workspace.CompletedCommand) => Promise<void>) | null = null;
    vi.spyOn(workspace, "onBackgroundCommandCompleted").mockImplementation((fn: any) => {
      capturedListener = fn;
      return () => {};
    });

    vi.spyOn(subagentQueue, "isRunActive").mockReturnValue(false);
    const ackSpy = vi.spyOn(workspace, "acknowledgeCompletedCommand").mockImplementation(() => {});
    const wakeSpy = vi.spyOn(subagentDelivery, "grantAndPublishWake").mockImplementation(() => {});

    vi.spyOn(db.message, "create").mockResolvedValue({ id: "msg-1" } as any);
    vi.spyOn(db.message, "findFirst").mockResolvedValue({
      id: "asst-1",
      role: "assistant",
      toolCalls: JSON.stringify([
        {
          id: "tc-1",
          name: "run_command",
          status: "running",
          result: { status: "running", commandId: "u1:conv1:exec_A", command: "npm test" },
        },
        {
          id: "tc-2",
          name: "run_command",
          status: "running",
          result: { status: "running", commandId: "u1:conv1:exec_B", command: "pytest" },
        },
      ]),
    } as any);
    const mockUpdateMessage = vi.spyOn(db.message, "update").mockResolvedValue({} as any);

    initCommandDelivery();
    expect(capturedListener).toBeTruthy();

    await capturedListener!("u1", "conv1", {
      command: "npm test",
      stdout: "PASS all 10 tests",
      stderr: "",
      exitCode: 0,
      completedAt: Date.now(),
      execId: "exec_A",
    });

    expect(mockUpdateMessage).toHaveBeenCalledTimes(1);
    const written = (mockUpdateMessage.mock.calls[0][0] as { data: { toolCalls: string } }).data.toolCalls;
    const tcs = JSON.parse(written) as Array<Record<string, unknown>>;
    expect(tcs[0].status).toBe("done");
    expect((tcs[0].result as { exitCode: number }).exitCode).toBe(0);
    expect(tcs[1].status).toBe("running");
    expect((tcs[1].result as { status: string }).status).toBe("running");
    expect(ackSpy).toHaveBeenCalledWith("u1", "conv1", "exec_A");
    expect(wakeSpy).toHaveBeenCalledWith("u1", "conv1");
  });

  it("never posts into a live subagent session — the subagent executor drains its own commands", async () => {
    let capturedListener: ((userId: string, conversationId: string, completed: workspace.CompletedCommand) => Promise<void>) | null = null;
    vi.spyOn(workspace, "onBackgroundCommandCompleted").mockImplementation((fn: any) => {
      capturedListener = fn;
      return () => {};
    });

    vi.spyOn(subagentQueue, "isRunActive").mockReturnValue(false);
    vi.spyOn(subagentSession, "internalGet").mockReturnValue({ id: "sa-1" } as never);
    const ackSpy = vi.spyOn(workspace, "acknowledgeCompletedCommand").mockImplementation(() => {});
    const wakeSpy = vi.spyOn(subagentDelivery, "grantAndPublishWake").mockImplementation(() => {});
    const mockCreateMessage = vi.spyOn(db.message, "create");

    initCommandDelivery();
    expect(capturedListener).toBeTruthy();

    await capturedListener!("u1", "sa-1", {
      command: "npm test",
      stdout: "PASS",
      stderr: "",
      exitCode: 0,
      completedAt: Date.now(),
      execId: "exec_sub",
    });

    expect(mockCreateMessage).not.toHaveBeenCalled();
    expect(ackSpy).not.toHaveBeenCalled();
    expect(wakeSpy).not.toHaveBeenCalled();
  });

  it("keeps the completion pending while transcript undo pauses delivery", async () => {
    let capturedListener: ((userId: string, conversationId: string, completed: workspace.CompletedCommand) => Promise<void>) | null = null;
    vi.spyOn(workspace, "onBackgroundCommandCompleted").mockImplementation((fn: any) => {
      capturedListener = fn;
      return () => {};
    });

    vi.spyOn(subagentQueue, "isRunActive").mockReturnValue(false);
    vi.spyOn(subagentDelivery, "isConversationDeliveryPaused").mockReturnValue(true);
    const ackSpy = vi.spyOn(workspace, "acknowledgeCompletedCommand").mockImplementation(() => {});
    const wakeSpy = vi.spyOn(subagentDelivery, "grantAndPublishWake").mockImplementation(() => {});
    const mockCreateMessage = vi.spyOn(db.message, "create");

    initCommandDelivery();
    expect(capturedListener).toBeTruthy();

    await capturedListener!("u1", "conv1", {
      command: "npm run build",
      stdout: "Building...",
      stderr: "",
      exitCode: 0,
      completedAt: Date.now(),
      execId: "exec_789",
    });

    expect(mockCreateMessage).not.toHaveBeenCalled();
    expect(ackSpy).not.toHaveBeenCalled();
    expect(wakeSpy).not.toHaveBeenCalled();
  });

  it("reconcileRunningCommandToolCalls scans earlier assistant messages and preserves commandId", async () => {
    vi.spyOn(db.message, "findMany").mockResolvedValueOnce([
      {
        id: "asst-newer",
        role: "assistant",
        toolCalls: JSON.stringify([{ id: "tc-new", name: "read_file", status: "done" }]),
      },
      {
        id: "asst-older",
        role: "assistant",
        toolCalls: JSON.stringify([
          {
            id: "tc-bg",
            name: "run_command",
            status: "running",
            result: { status: "running", running: true, commandId: "u1:conv1:exec_old", command: "npm run dev" },
          },
        ]),
      },
    ] as any);
    const mockUpdate = vi.spyOn(db.message, "update").mockResolvedValueOnce({} as any);

    const updated = await reconcileRunningCommandToolCalls("conv1", {
      commandId: "u1:conv1:exec_old",
      execId: "exec_old",
      command: "npm run dev",
      status: "stopped",
      exitCode: null,
      stdout: "Server ready",
      stderr: "",
    });

    expect(updated).toBe(true);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const written = JSON.parse(
      (mockUpdate.mock.calls[0][0] as { data: { toolCalls: string } }).data.toolCalls,
    ) as Array<Record<string, unknown>>;
    expect(written[0].status).toBe("done");
    expect(written[0].result).toMatchObject({
      status: "stopped",
      running: false,
      commandId: "u1:conv1:exec_old",
      stdout: "Server ready",
      exitCode: null,
    });
  });

  it("reconcileRunningCommandToolCalls finds a running card buried beyond the recent-15 window", async () => {
    const buried = {
      id: "asst-buried",
      role: "assistant",
      toolCalls: JSON.stringify([
        {
          id: "tc-bg",
          name: "run_command",
          status: "running",
          result: { status: "running", running: true, commandId: "u1:conv1:exec_buried", command: "npm run dev" },
        },
      ]),
    };
    const fillers = Array.from({ length: 17 }, (_, i) => ({
      id: `asst-filler-${i}`,
      role: "assistant",
      toolCalls: JSON.stringify([{ id: `tc-${i}`, name: "read_file", status: "done" }]),
    }));
    // Simulated DB: rows newest-first; honors the `contains` filter + `take`.
    // The buried card is 18th newest — outside the legacy recent-15 window.
    const descRows = [...fillers, buried];
    vi.spyOn(db.message, "findMany").mockImplementation(((args: {
      where?: { toolCalls?: { contains?: string } };
      take?: number;
    }) => {
      let rows = descRows;
      const needle = args?.where?.toolCalls?.contains;
      if (needle) rows = rows.filter((r) => r.toolCalls.includes(needle));
      if (args?.take) rows = rows.slice(0, args.take);
      return Promise.resolve(rows);
    }) as never);
    const mockUpdate = vi.spyOn(db.message, "update").mockResolvedValue({} as any);

    const updated = await reconcileRunningCommandToolCalls("conv1", {
      commandId: "u1:conv1:exec_buried",
      execId: "exec_buried",
      command: "npm run dev",
      status: "completed",
      exitCode: 0,
      stdout: "done",
      stderr: "",
    });

    expect(updated).toBe(true);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect((mockUpdate.mock.calls[0][0] as { where: { id: string } }).where.id).toBe("asst-buried");
  });

  it("reconcileDeadBackgroundCommands skips live commands and settles dead/reaped commands", async () => {
    vi.spyOn(db.message, "findMany").mockResolvedValueOnce([
      {
        id: "asst-1",
        role: "assistant",
        toolCalls: JSON.stringify([
          {
            id: "tc-live",
            name: "run_command",
            status: "running",
            result: { status: "running", running: true, commandId: "u1:conv1:exec_live", command: "vite" },
          },
          {
            id: "tc-dead",
            name: "run_command",
            status: "done",
            result: { status: "running", running: true, commandId: "u1:conv1:exec_dead", command: "node worker.js" },
          },
        ]),
      },
    ] as any);
    vi.spyOn(workspace, "listUserBackgroundCommands").mockReturnValueOnce({
      running: [
        {
          commandId: "u1:conv1:exec_live",
          execId: "exec_live",
          conversationId: "conv1",
          command: "vite",
          startedAt: 100,
          elapsedMs: 500,
          status: "running",
        },
      ],
      recentCompleted: [
        {
          commandId: "u1:conv1:exec_dead",
          execId: "exec_dead",
          conversationId: "conv1",
          command: "node worker.js",
          startedAt: 50,
          elapsedMs: 250,
          status: "failed",
          exitCode: 1,
          completedAt: 300,
          stdoutTail: "",
          stderrTail: "crash",
        },
      ],
      serverBootId: "boot-1",
    });
    vi.spyOn(workspace, "isBackgroundCommandAlive").mockImplementation(
      (_uid, _cid, id) => id === "u1:conv1:exec_live" || id === "exec_live",
    );
    const mockUpdate = vi.spyOn(db.message, "update").mockResolvedValueOnce({} as any);

    const items = await reconcileDeadBackgroundCommands("u1", "conv1");

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      commandId: "u1:conv1:exec_dead",
      status: "failed",
      exitCode: 1,
      stderrTail: "crash",
    });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const written = JSON.parse(
      (mockUpdate.mock.calls[0][0] as { data: { toolCalls: string } }).data.toolCalls,
    ) as Array<Record<string, unknown>>;
    expect((written[0].result as { status: string }).status).toBe("running");
    expect(written[1].status).toBe("error");
    expect((written[1].result as { status: string; running: boolean }).status).toBe("failed");
    expect((written[1].result as { running: boolean }).running).toBe(false);
  });

  it("registers global singleton listener once across repeated initCommandDelivery calls and resets cleanly", () => {
    const unsub = vi.fn();
    const onSpy = vi
      .spyOn(workspace, "onBackgroundCommandCompleted")
      .mockReturnValue(unsub);

    initCommandDelivery();
    initCommandDelivery();
    initCommandDelivery();
    expect(onSpy).toHaveBeenCalledTimes(1);
    expect((globalThis as { __hermosCommandDelivery?: { initialized: boolean } }).__hermosCommandDelivery?.initialized).toBe(true);

    resetCommandDeliveryForTest();
    expect(unsub).toHaveBeenCalledTimes(1);
    expect((globalThis as { __hermosCommandDelivery?: { initialized: boolean } }).__hermosCommandDelivery?.initialized).toBe(false);

    initCommandDelivery();
    expect(onSpy).toHaveBeenCalledTimes(2);
  });
});
