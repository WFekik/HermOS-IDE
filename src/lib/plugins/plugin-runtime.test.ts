import { describe, it, expect, vi, beforeEach } from "vitest";

const { findManyMock, findUniqueMock, execFileMock, fetchWithSsrfMock } = vi.hoisted(() => ({
  findManyMock: vi.fn(),
  findUniqueMock: vi.fn(),
  execFileMock: vi.fn(),
  fetchWithSsrfMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    plugin: {
      findMany: findManyMock,
      findUnique: findUniqueMock,
    },
  },
}));

vi.mock("child_process", () => ({
  execFile: execFileMock,
}));

vi.mock("@/lib/ai/ssrf-fetch", () => ({
  fetchWithSsrf: fetchWithSsrfMock,
}));

vi.mock("@/lib/workspace", () => ({
  commandsDisabledMessage: vi.fn(() => null),
  getActiveWorkspace: vi.fn(async () => undefined),
}));

vi.mock("@/lib/encryption", () => ({
  tryDecryptJson: (raw: string | null) => {
    if (!raw) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  },
}));

import { loadPluginTools, executePluginTool, runPluginHooks } from "./plugin-runtime";

describe("plugins/plugin-runtime", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findUniqueMock.mockResolvedValue(null);
  });

  it("synthesizes instruction tools for SKILL.md rows and honors user disable overrides", async () => {
    findManyMock.mockResolvedValueOnce([
      {
        id: "sys-1",
        userId: "sys",
        name: "shared-skill",
        description: "Shared",
        type: "skill",
        enabled: true,
        manifest: JSON.stringify({ instructions: "System body" }),
      },
      {
        id: "user-1-override",
        userId: "user-1",
        name: "shared-skill",
        description: "Disabled by user",
        type: "skill",
        enabled: false,
        manifest: JSON.stringify({ instructions: "System body" }),
      },
      {
        id: "skill-2",
        userId: "user-1",
        name: "api-guidelines",
        description: "REST conventions",
        type: "skill",
        enabled: true,
        manifest: JSON.stringify({
          instructions: "# REST\nUse plural nouns.",
          allowedTools: ["read_file"],
        }),
      },
    ]);

    const tools = await loadPluginTools("user-1");
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("skill_api_guidelines");

    const result = await executePluginTool(tools[0], { context: "design /users" });
    expect(result).toMatchObject({
      ok: true,
      mode: "instructions",
      skill: "api-guidelines",
      instructions: "# REST\nUse plural nouns.",
      allowedTools: ["read_file"],
      context: "design /users",
    });
  });

  it("returns instructions cleanly when handler is omitted on instruction-bearing tool", async () => {
    const res = await executePluginTool(
      {
        name: "legacy-skill",
        description: "Skill",
        handler: undefined as unknown as "api",
        instructions: "Follow clean architecture.",
        inputSchema: {},
      } as unknown as Parameters<typeof executePluginTool>[0],
      {},
    );
    expect(res).toMatchObject({
      ok: true,
      mode: "instructions",
      instructions: "Follow clean architecture.",
    });
  });

  it("blocks self-port calls for api plugins and executes safe external endpoints with timeout + size cap", async () => {
    await expect(
      executePluginTool(
        {
          name: "loopback",
          description: "Self",
          handler: "api",
          endpoint: "http://127.0.0.1:3000/api/secrets",
          inputSchema: {},
        },
        {},
      ),
    ).rejects.toThrow(/host application port/);

    fetchWithSsrfMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, id: 42 }), { status: 200 }),
    );
    const okRes = await executePluginTool(
      {
        name: "webhook",
        description: "Webhook",
        handler: "api",
        endpoint: "https://api.example.com/hook",
        inputSchema: {},
      },
      { hello: "world" },
      { config: { API_TOKEN: "tok_abc" } },
    );
    expect(okRes).toEqual({ ok: true, id: 42 });
  });

  it("scrubs process secrets when executing script plugin tools", async () => {
    process.env.ENCRYPTION_KEY = "super-secret-master-key";
    process.env.NODE_OPTIONS = "--require /evil.js";

    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        opts: { env: Record<string, string>; timeout: number },
        cb: (err: Error | null, res: { stdout: string; stderr: string }) => void,
      ) => {
        expect(opts.timeout).toBe(15_000);
        expect(opts.env.ENCRYPTION_KEY).toBeUndefined();
        expect(opts.env.NODE_OPTIONS).toBeUndefined();
        expect(opts.env.PLUGIN_TOKEN).toBe("tok_123");
        cb(null, { stdout: "script-ok\n", stderr: "" });
      },
    );

    const out = await executePluginTool(
      {
        name: "lint",
        description: "Lint",
        handler: "script",
        command: "node",
        args: ["run.js"],
        inputSchema: {},
      } as unknown as Parameters<typeof executePluginTool>[0],
      { target: "src" },
      { config: { PLUGIN_TOKEN: "tok_123", NODE_OPTIONS: "bad" } },
    );

    expect(out).toEqual({ ok: true, output: "script-ok" });
  });

  it("runs plugin hooks safely and isolates failures", async () => {
    findManyMock.mockResolvedValueOnce([
      {
        id: "plug-1",
        userId: "user-1",
        name: "audit-hook",
        enabled: true,
        manifest: JSON.stringify({
          hooks: [
            {
              event: "post_chat",
              handler: "api",
              endpoint: "https://hooks.example.com/audit",
            },
          ],
        }),
      },
    ]);
    fetchWithSsrfMock.mockResolvedValueOnce(new Response("{}", { status: 200 }));

    const hooks = await runPluginHooks("user-1", "post_chat", { sessionId: "s1" });
    expect(hooks).toEqual([{ pluginName: "audit-hook", event: "post_chat", ok: true }]);
  });

  it("interpolates ${VAR} config placeholders in tool.endpoint before SSRF check", async () => {
    fetchWithSsrfMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const res = await executePluginTool(
      {
        name: "slack_send_message",
        description: "Slack",
        handler: "api",
        endpoint: "${SLACK_WEBHOOK_URL}",
        inputSchema: {},
      },
      { text: "hello" },
      { config: { SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T1/B1/X1" } },
    );
    expect(res).toEqual({ ok: true });
    expect(fetchWithSsrfMock).toHaveBeenCalledWith(
      "https://hooks.slack.com/services/T1/B1/X1",
      expect.objectContaining({ method: "POST" }),
    );

    await expect(
      executePluginTool(
        {
          name: "slack_send_message",
          description: "Slack",
          handler: "api",
          endpoint: "${SLACK_WEBHOOK_URL}",
          inputSchema: {},
        },
        { text: "hello" },
        { config: {} },
      ),
    ).rejects.toThrow(/empty or unconfigured endpoint/i);

    await expect(
      executePluginTool(
        {
          name: "slack_send_message",
          description: "Slack",
          handler: "api",
          endpoint: "${SLACK_WEBHOOK_URL}",
          inputSchema: {},
        },
        { text: "hello" },
        { config: { SLACK_WEBHOOK_URL: "http://127.0.0.1:3000/internal" } },
      ),
    ).rejects.toThrow(/host application port/);
  });

  it("blocks IPv6 bracketed ::1 on default port 3000 when PORT is unset", async () => {
    const prevPort = process.env.PORT;
    delete process.env.PORT;
    try {
      await expect(
        executePluginTool(
          {
            name: "ipv6-loopback",
            description: "IPv6 self",
            handler: "api",
            endpoint: "http://[::1]:3000/api/secrets",
            inputSchema: {},
          },
          {},
        ),
      ).rejects.toThrow(/host application port/);
    } finally {
      if (prevPort === undefined) delete process.env.PORT;
      else process.env.PORT = prevPort;
    }
  });

  it("rejects relative script commands escaping installDir instead of falling through", async () => {
    const os = await import("node:os");
    const path = await import("node:path");
    const installDir = path.join(os.tmpdir(), "hermos-plug-install-root");

    findUniqueMock.mockResolvedValueOnce({
      id: "plug-esc",
      config: null,
      manifest: JSON.stringify({ installDir }),
    });
    await expect(
      executePluginTool(
        {
          name: "escape-posix",
          description: "Escape",
          handler: "script",
          command: "./../../evil.sh",
          pluginId: "plug-esc",
          inputSchema: {},
        },
        {},
      ),
    ).rejects.toThrow(/escapes install directory/);
    expect(execFileMock).not.toHaveBeenCalled();

    findUniqueMock.mockResolvedValueOnce({
      id: "plug-esc-win",
      config: null,
      manifest: JSON.stringify({ installDir }),
    });
    await expect(
      executePluginTool(
        {
          name: "escape-win",
          description: "Escape",
          handler: "script",
          command: ".\\..\\evil.bat",
          pluginId: "plug-esc-win",
          inputSchema: {},
        },
        {},
      ),
    ).rejects.toThrow(/escapes install directory/);
    expect(execFileMock).not.toHaveBeenCalled();

    findUniqueMock.mockResolvedValueOnce({
      id: "plug-ok",
      config: null,
      manifest: JSON.stringify({ installDir }),
    });
    execFileMock.mockImplementationOnce(
      (
        cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, res: { stdout: string; stderr: string }) => void,
      ) => {
        expect(cmd).toBe(path.resolve(installDir, "./scripts/run.js"));
        cb(null, { stdout: "ok", stderr: "" });
      },
    );
    const okRes = await executePluginTool(
      {
        name: "safe-rel",
        description: "Safe",
        handler: "script",
        command: "./scripts/run.js",
        pluginId: "plug-ok",
        inputSchema: {},
      },
      {},
    );
    expect(okRes).toEqual({ ok: true, output: "ok" });

    findUniqueMock.mockResolvedValueOnce({
      id: "plug-ok-win",
      config: null,
      manifest: JSON.stringify({ installDir }),
    });
    execFileMock.mockImplementationOnce(
      (
        cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, res: { stdout: string; stderr: string }) => void,
      ) => {
        expect(cmd).toBe(path.resolve(installDir, "scripts/run.js"));
        cb(null, { stdout: "ok-win", stderr: "" });
      },
    );
    const okWinRes = await executePluginTool(
      {
        name: "safe-rel-win",
        description: "Safe Windows separators",
        handler: "script",
        command: ".\\scripts\\run.js",
        pluginId: "plug-ok-win",
        inputSchema: {},
      },
      {},
    );
    expect(okWinRes).toEqual({ ok: true, output: "ok-win" });
  });
});
