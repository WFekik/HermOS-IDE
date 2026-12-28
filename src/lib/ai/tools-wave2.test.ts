import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hermos-tools-w2-"));
process.env.HERMOS_APP_DATA_DIR = testRoot;

const mockWsDir = path.join(testRoot, "ws");
fs.mkdirSync(mockWsDir, { recursive: true });

vi.mock("@/lib/browser", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/browser")>();
  return {
    ...actual,
    browserOpen: vi.fn(async (url: string) => ({
      ok: true,
      session: { id: "s1", url, title: "App", createdAt: 1, trust: "trusted-loopback", seq: 1 },
      title: "App",
      snapshot: "snap",
      trust: "trusted-loopback" as const,
    })),
    browserHover: vi.fn(async () => ({ ok: true, snapshot: "hover-snap" })),
    browserSelect: vi.fn(async () => ({ ok: true, snapshot: "select-snap" })),
    browserWait: vi.fn(async () => ({ ok: true, snapshot: "wait-snap" })),
    browserReload: vi.fn(async () => ({ ok: true, snapshot: "reload-snap", session: null })),
    browserConsole: vi.fn(async () => ({ ok: true, output: "[log] ok" })),
    browserErrors: vi.fn(async () => ({ ok: true, output: "" })),
    browserDownload: vi.fn(async () => ({ ok: true, fileName: "report.pdf", path: "/dl/report.pdf", sizeBytes: 128 })),
    getBrowserSession: vi.fn(() => null),
    emitBrowserActivity: vi.fn(),
  };
});

vi.mock("@/lib/skills/loader", () => ({
  loadSkillInstructions: vi.fn(async (_uid: string, name: string) =>
    name === "audit"
      ? { id: "sk-1", name: "audit", description: "Audit skill", instructions: "# Audit\nRun checks", allowedTools: ["read_file"], scope: "workspace", filePath: "/ws/.agents/skills/audit/SKILL.md" }
      : null,
  ),
  scanWorkspaceSkills: vi.fn(() => []),
}));

vi.mock("@/lib/lsp/client-manager", () => ({
  getWorkspaceDiagnostics: vi.fn(async () => ({ diagnostics: [], truncated: false, source: "ts", serverAvailable: true })),
  lspDefinition: vi.fn(async () => ({ locations: [{ path: "src/a.ts", line: 10, col: 2 }], source: "ts", serverAvailable: true })),
  lspReferences: vi.fn(async () => ({ locations: [{ path: "src/b.ts", line: 3, col: 1 }], source: "ts", serverAvailable: true })),
  lspSymbols: vi.fn(async () => ({ symbols: [{ name: "foo", kind: "function", line: 1, col: 1 }], source: "ts", serverAvailable: true })),
}));

vi.mock("@/lib/git", () => ({
  gitStatus: vi.fn(async () => ({
    isRepo: true,
    branch: "main",
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: ["src/a.ts"],
    untracked: [],
    conflicted: [],
    clean: false,
    files: [{ path: "src/a.ts", status: "M", staged: false }],
  })),
  gitDiff: vi.fn(async () => ({ files: [], totalAdditions: 1, totalDeletions: 0 })),
  gitLog: vi.fn(async () => [{ hash: "abc123", author: "Dev", date: "2026-01-01T00:00:00Z", message: "init" }]),
}));

const { runTool, toolLockKey } = await import("./tools");
const browserMod = await import("@/lib/browser");
const workspaceMod = await import("@/lib/workspace");
const { db } = await import("@/lib/db");
const { tryDecryptJson } = await import("@/lib/encryption");
const { getIntegrationsVersion } = await import("@/lib/integrations-cache");

const ctx = {
  userId: "u-w2",
  conversationId: "conv-w2",
  workspace: { id: "ws-w2", name: "proj", rootDir: mockWsDir, isActive: true },
};

describe("Wave 2 tools.ts behavior & security fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports run_command exitCode: null as failed (exitCode -1, ok: false) instead of ok: true", async () => {
    vi.spyOn(workspaceMod, "startBackgroundCommand").mockReturnValueOnce({
      ok: true,
      commandId: "u-w2:conv-w2:exec1",
    });
    vi.spyOn(workspaceMod, "waitForCommandCompletion").mockResolvedValueOnce({
      command: "node crash.js",
      stdout: "",
      stderr: "Killed",
      exitCode: null,
    } as never);

    const res = await runTool("run_command", { command: "node crash.js" }, ctx);
    expect(res.ok).toBe(false);
    expect(res.result).toMatchObject({ status: "failed", exitCode: -1 });
  });

  it("keeps command_stop non-blocking relative to run_command", () => {
    expect(toolLockKey("run_command", { command: "sleep 10" }, ctx)).toBe("cmd:u-w2");
    expect(toolLockKey("command_stop", {}, ctx)).toBeNull();
  });

  it("refuses binary corruption in edit_file", async () => {
    const binPath = path.join(mockWsDir, "image.png");
    fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    const res = await runTool(
      "edit_file",
      { path: "image.png", find: "PNG", replace: "JPG" },
      ctx,
    );
    expect(res.ok).toBe(false);
    expect((res.result as { error: string }).error).toMatch(/binary/i);
  });

  it("computes diffs beyond 100k chars before capContent truncates oldContent/newContent", async () => {
    const prefix = "a".repeat(105_000) + "\n";
    const filePath = path.join(mockWsDir, "large.txt");
    fs.writeFileSync(filePath, prefix + "TARGET_LINE\n", "utf8");

    const res = await runTool(
      "edit_file",
      { path: "large.txt", find: "TARGET_LINE", replace: "UPDATED_LINE" },
      ctx,
    );
    expect(res.ok).toBe(true);
    const diff = (res.result as { diff?: Array<{ type: string; content: string }> }).diff ?? [];
    expect(diff.some((d) => d.type === "add" && d.content.includes("UPDATED_LINE"))).toBe(true);
    expect(diff.some((d) => d.type === "del" && d.content.includes("TARGET_LINE"))).toBe(true);
  });

  it("rejects ReDoS nested repetition patterns in grep while allowing normal quantifiers", async () => {
    const bad = await runTool("grep", { pattern: "(a+)+" }, ctx);
    expect(bad.ok).toBe(false);
    expect((bad.result as { error: string }).error).toMatch(/nested repetition/i);

    const good = await runTool("grep", { pattern: "TARGET_[A-Z]+" }, ctx);
    expect(good.ok).toBe(true);
  });

  it("wraps browser_* tools with emitBrowserActivity and executes new browser tools", async () => {
    const openRes = await runTool("browser_open", { url: "http://localhost:3000" }, ctx);
    expect(openRes.ok).toBe(true);
    expect(browserMod.emitBrowserActivity).toHaveBeenCalledWith(
      "u-w2",
      expect.objectContaining({ active: true, source: "agent", tool: "browser_open" }),
    );

    const subRes = await runTool("browser_hover", { ref: "@e2" }, { ...ctx, parentConversationId: "parent-1" });
    expect(subRes.ok).toBe(true);
    expect(browserMod.emitBrowserActivity).toHaveBeenCalledWith(
      "u-w2",
      expect.objectContaining({ active: true, source: "subagent", tool: "browser_hover" }),
    );

    expect((await runTool("browser_select", { ref: "#sel", values: "opt1" }, ctx)).ok).toBe(true);
    expect((await runTool("browser_wait", { text: "Ready" }, ctx)).ok).toBe(true);
    expect((await runTool("browser_reload", {}, ctx)).ok).toBe(true);
    expect((await runTool("browser_console", { clear: false }, ctx)).ok).toBe(true);
    expect((await runTool("browser_errors", {}, ctx)).ok).toBe(true);
    expect((await runTool("browser_download", { ref: "@e5", fileName: "report.pdf" }, ctx)).ok).toBe(true);

    // The lock is released at the end of the run, not after each tool call.
    const activityEvents: Array<Record<string, unknown>> = [];
    const onActivity = (payload: Record<string, unknown>) => activityEvents.push(payload);
    browserMod.browserEvents.on("activity", onActivity);
    browserMod.endBrowserControlScope("u-w2");
    browserMod.browserEvents.off("activity", onActivity);
    expect(activityEvents.at(-1)).toMatchObject({
      active: false,
      tool: "browser_download",
    });
  });

  it("supports load_skill, lsp_*, and git_* read-only tools", async () => {
    const skOk = await runTool("load_skill", { name: "audit" }, ctx);
    expect(skOk.ok).toBe(true);
    expect((skOk.result as { instructions: string }).instructions).toContain("Run checks");
    expect((await runTool("load_skill", { name: "missing" }, ctx)).ok).toBe(false);

    expect((await runTool("lsp_diagnostics", {}, ctx)).ok).toBe(true);
    expect((await runTool("lsp_definition", { path: "large.txt", line: 1, col: 1 }, ctx)).ok).toBe(true);
    expect((await runTool("lsp_references", { path: "large.txt", line: 1, col: 1 }, ctx)).ok).toBe(true);
    expect((await runTool("lsp_symbols", { path: "large.txt" }, ctx)).ok).toBe(true);

    expect((await runTool("git_status", {}, ctx)).ok).toBe(true);
    expect((await runTool("git_diff", { staged: false }, ctx)).ok).toBe(true);
    expect((await runTool("git_log", { limit: 5 }, ctx)).ok).toBe(true);
  });

  it("install_mcp_server encrypts secrets, allows streamable-http, bumps version, and cleans up failed new installs", async () => {
    await db.user.upsert({
      where: { id: ctx.userId },
      update: {},
      create: { id: ctx.userId, email: "w2@test.local" },
    });

    const mcpManager = await import("@/lib/mcp/manager");
    vi.spyOn(mcpManager, "connectMcpClient").mockResolvedValueOnce([
      { name: "ping", description: "Ping", inputSchema: { type: "object" } },
    ] as never);

    const vBefore = getIntegrationsVersion(ctx.userId);
    const okRes = await runTool(
      "install_mcp_server",
      {
        name: "remote-http",
        transport: "streamable-http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer secret-tok" },
      },
      ctx,
    );
    expect(okRes.ok).toBe(true);
    expect(getIntegrationsVersion(ctx.userId)).toBeGreaterThan(vBefore);

    const saved = await db.mcpServer.findFirst({ where: { userId: ctx.userId, name: "remote-http" } });
    expect(saved).not.toBeNull();
    expect(saved!.headers).not.toContain("secret-tok");
    expect(tryDecryptJson<{ Authorization: string }>(saved!.headers)).toEqual({
      Authorization: "Bearer secret-tok",
    });

    vi.spyOn(mcpManager, "connectMcpClient").mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const failRes = await runTool(
      "install_mcp_server",
      { name: "broken-new", transport: "stdio", command: "nonexistent-mcp" },
      ctx,
    );
    expect(failRes.ok).toBe(false);
    const orphan = await db.mcpServer.findFirst({ where: { userId: ctx.userId, name: "broken-new" } });
    expect(orphan).toBeNull();
  });

  it("command_stop targets optional commandId, reconciles DB card, and emits background_command_update", async () => {
    const emitted: Array<{ type: string; command?: unknown }> = [];
    const stoppedItem = {
      commandId: "u-w2:conv-w2:exec99",
      execId: "exec99",
      conversationId: "conv-w2",
      command: "npm run dev",
      startedAt: 1000,
      elapsedMs: 500,
      status: "stopped" as const,
      exitCode: null,
      completedAt: 1500,
      stdoutTail: "ready",
      stderrTail: "",
    };
    const stopSpy = vi
      .spyOn(workspaceMod, "stopBackgroundCommandDetailed")
      .mockReturnValueOnce({ stopped: true, item: stoppedItem });
    const ackSpy = vi.spyOn(workspaceMod, "acknowledgeCompletedCommand").mockImplementation(() => {});
    const cmdDelivery = await import("./command-delivery");
    const reconcileSpy = vi
      .spyOn(cmdDelivery, "reconcileRunningCommandToolCalls")
      .mockResolvedValueOnce(true);

    const res = await runTool(
      "command_stop",
      { commandId: "u-w2:conv-w2:exec99" },
      { ...ctx, emit: (ev) => emitted.push(ev as { type: string; command?: unknown }) },
    );

    expect(res.ok).toBe(true);
    expect(res.result).toMatchObject({
      stopped: true,
      commandId: "u-w2:conv-w2:exec99",
      status: "stopped",
      item: stoppedItem,
    });
    expect(stopSpy).toHaveBeenCalledWith("u-w2", "conv-w2", "u-w2:conv-w2:exec99");
    expect(ackSpy).toHaveBeenCalledWith("u-w2", "conv-w2", "exec99");
    expect(reconcileSpy).toHaveBeenCalledWith(
      "conv-w2",
      expect.objectContaining({ commandId: "u-w2:conv-w2:exec99", status: "stopped" }),
    );
    expect(emitted).toContainEqual({
      type: "background_command_update",
      conversationId: "conv-w2",
      commandId: "u-w2:conv-w2:exec99",
      command: "npm run dev",
      status: "stopped",
      exitCode: null,
      stdout: "ready",
      stderr: "",
    });
  });

  it("command_stop on an already-finished command explains instead of bare stopped:false", async () => {
    vi.spyOn(workspaceMod, "stopBackgroundCommandDetailed").mockReturnValueOnce({
      stopped: false,
      item: undefined,
    } as never);
    vi.spyOn(workspaceMod, "acknowledgeCompletedCommand").mockImplementation(() => {});

    const res = await runTool("command_stop", { commandId: "u-w2:conv-w2:gone" }, ctx);
    expect(res.ok).toBe(true);
    expect(res.result).toMatchObject({ stopped: false });
    expect((res.result as { note?: string }).note).toContain("already stopped, completed, or never started");
  });

  it("isolates concurrent subagent browser lock keys and activity sessionKeys when browserSessionKey is set", async () => {
    const browserModule = await import("@/lib/browser");
    const sub1Ctx = {
      userId: "u-sub",
      conversationId: "sub-1",
      parentConversationId: "conv-parent",
      browserSessionKey: "sa:sub-1",
    };
    const sub2Ctx = {
      userId: "u-sub",
      conversationId: "sub-2",
      parentConversationId: "conv-parent",
      browserSessionKey: "sa:sub-2",
    };

    expect(toolLockKey("browser_open", { url: "https://a.test" }, sub1Ctx)).toBe("browser:u-sub:sa:sub-1");
    expect(toolLockKey("browser_click", { ref: "@e1" }, sub2Ctx)).toBe("browser:u-sub:sa:sub-2");
    expect(toolLockKey("browser_open", { url: "https://a.test" }, { userId: "u-sub" })).toBe("browser:u-sub");

    const openSpy = vi.spyOn(browserModule, "browserOpen").mockResolvedValue({
      ok: true,
      session: {
        id: "s-1",
        url: "https://example.com",
        title: "Example",
        createdAt: Date.now(),
        trust: "public",
        seq: 1,
      },
      title: "Example",
      snapshot: "- heading",
      trust: "public",
    });
    const emitSpy = vi.spyOn(browserModule, "emitBrowserActivity");

    await runTool("browser_open", { url: "https://example.com/1" }, sub1Ctx);
    await runTool("browser_open", { url: "https://example.com/2" }, sub2Ctx);
    await runTool("browser_open", { url: "https://example.com/default" }, { userId: "u-sub", conversationId: "c-sub" });

    expect(openSpy).toHaveBeenNthCalledWith(1, "https://example.com/1", "u-sub:sa:sub-1");
    expect(openSpy).toHaveBeenNthCalledWith(2, "https://example.com/2", "u-sub:sa:sub-2");
    expect(openSpy).toHaveBeenNthCalledWith(3, "https://example.com/default", "u-sub");

    expect(emitSpy).toHaveBeenCalledWith(
      "u-sub:sa:sub-1",
      expect.objectContaining({
        active: true,
        source: "subagent",
        parentConversationId: "conv-parent",
      }),
    );
    expect(emitSpy).toHaveBeenCalledWith(
      "u-sub:sa:sub-2",
      expect.objectContaining({
        active: true,
        source: "subagent",
        parentConversationId: "conv-parent",
      }),
    );
  });

  it("extracts detected dev server URLs (excluding HermOS port) and forwards readyPattern in run_command", async () => {
    const urls = workspaceMod.extractDetectedDevUrls(
      "\x1b[32m  ➜  Local:   http://localhost:4321/\x1b[0m\n  Self: http://localhost:3000/\n  Net:  http://0.0.0.0:8080/app",
      3000,
    );
    expect(urls).toEqual(["http://localhost:4321/", "http://localhost:8080/app"]);

    vi.spyOn(workspaceMod, "startBackgroundCommand").mockReturnValueOnce({
      ok: true,
      commandId: "u-w2:conv-w2:exec-dev",
    });
    const waitSpy = vi.spyOn(workspaceMod, "waitForCommandCompletion").mockResolvedValueOnce(null);
    vi.spyOn(workspaceMod, "getRunningCommand").mockReturnValueOnce({
      command: "npm run dev",
      elapsed: Date.now(),
      stdout: "ready in 220 ms\nLocal: http://127.0.0.1:4321/\n",
      stderr: "",
    });

    const res = await runTool(
      "run_command",
      { command: "npm run dev", WaitMsBeforeAsync: 15000, readyPattern: "localhost:|127\\.0\\.0\\.1:|ready" },
      ctx,
    );
    expect(res.ok).toBe(true);
    expect(waitSpy).toHaveBeenCalledWith(
      "u-w2",
      "conv-w2",
      15000,
      undefined,
      "exec-dev",
      expect.objectContaining({ readyPattern: expect.any(RegExp) }),
    );
    expect(res.result).toMatchObject({
      status: "running",
      url: "http://127.0.0.1:4321/",
      detectedUrls: ["http://127.0.0.1:4321/"],
    });
  });

  it("only appends running dev server URL hints for local or connection-refused browser_open errors", async () => {
    const browserModule = await import("@/lib/browser");
    vi.spyOn(workspaceMod, "getRunningCommand").mockReturnValue({
      command: "npm run dev",
      elapsed: Date.now(),
      stdout: "Local: http://localhost:5173/\n",
      stderr: "",
    });
    const openSpy = vi.spyOn(browserModule, "browserOpen");

    openSpy.mockResolvedValueOnce({ ok: false, error: "DNS resolution failed" });
    const pubErr = await runTool("browser_open", { url: "https://nonexistent.invalid/" }, ctx);
    expect(pubErr.ok).toBe(false);
    expect((pubErr.result as { error: string }).error).toBe("DNS resolution failed");

    openSpy.mockResolvedValueOnce({ ok: false, error: "ERR_CONNECTION_REFUSED" });
    const localErr = await runTool("browser_open", { url: "http://localhost:3001/" }, ctx);
    expect(localErr.ok).toBe(false);
    expect((localErr.result as { error: string }).error).toContain("http://localhost:5173/");
  });
});
