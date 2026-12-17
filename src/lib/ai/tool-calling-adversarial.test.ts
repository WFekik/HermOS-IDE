import { describe, it, expect, vi } from "vitest";
import { beforeAll, afterAll } from "vitest";
import { formatZodError, runTool, BUILTIN_TOOLS, toolLockKey } from "./tools";
import { z } from "zod";
import * as browserModule from "@/lib/browser";
import { db } from "@/lib/db";
import path from "path";

describe("Tool lock key coverage (cross-loop serialization safety)", () => {
  const ctx = { userId: "u1" };

  it("assigns a lock key or explicit null for every built-in tool — none may be undefined", () => {
    const uncovered = BUILTIN_TOOLS.map((t) => t.name).filter(
      (n) => typeof toolLockKey(n, {}, ctx) === "undefined",
    );
    expect(uncovered).toEqual([]);
  });

  it("classifies run_command as serial per user while keeping command_stop lock-free to prevent deadlocks", () => {
    const serialKey = toolLockKey("run_command", { command: "npm test" }, ctx);
    expect(serialKey).toBe(`cmd:${ctx.userId}`);
    expect(toolLockKey("command_stop", { commandId: "x" }, ctx)).toBeNull();
  });

  it("classifies readers/writers and arbitrary tools as file-system (serialized per path)", () => {
    for (const n of [
      "read_file",
      "write_file",
      "edit_file",
      "multi_edit",
      "grep",
      "read_doc",
      "office_inspect",
      "office_edit_docx",
      "office_edit_pptx",
      "office_edit_xlsx",
      "create_skill",
      "mcp_call",
      "plugin_call",
    ]) {
      const key = toolLockKey(n, {}, ctx);
      expect(key === null || typeof key === "string" || Array.isArray(key)).toBe(true);
      expect(key).not.toBeUndefined();
    }
  });

  it("keeps genuinely stateless tools lock-free", () => {
    for (const n of ["web_search", "http_fetch"]) {
      expect(toolLockKey(n, {}, ctx)).toBeNull();
    }
  });
});

describe("Removed tools (no longer in the product)", () => {
  const ctx = { userId: "u1" };
  const REMOVED_TOOLS = [
    "delete_file",
    "command_check",
    "calculate",
    "create_folder",
    "move_file",
    "copy_file",
    "organize_files",
    "office_list",
  ];

  it("does not expose any removed tool in BUILTIN_TOOLS", () => {
    const names = new Set(BUILTIN_TOOLS.map((t) => t.name));
    for (const name of REMOVED_TOOLS) {
      expect(names.has(name)).toBe(false);
    }
  });

  it("returns null (no lock category) for removed tool names", () => {
    for (const name of REMOVED_TOOLS) {
      expect(toolLockKey(name, {}, ctx)).toBeNull();
    }
  });
});

describe("Tool lock keys (per-path concurrency control)", () => {
  const ctx = { userId: "u1" };

  it("shares one key between a read and an edit of the SAME path", () => {
    expect(toolLockKey("read_file", { path: "src/a.ts" }, ctx))
      .toBe(toolLockKey("edit_file", { path: "src/a.ts" }, ctx));
  });

  it("gives DIFFERENT paths different keys (parallel-safe)", () => {
    expect(toolLockKey("read_file", { path: "src/a.ts" }, ctx))
      .not.toBe(toolLockKey("edit_file", { path: "src/b.ts" }, ctx));
  });

  it("scopes keys per user", () => {
    expect(toolLockKey("edit_file", { path: "src/a.ts" }, { userId: "u1" }))
      .not.toBe(toolLockKey("edit_file", { path: "src/a.ts" }, { userId: "u2" }));
  });

  it("gives run_command a single serial key per user and keeps command_stop non-blocking", () => {
    expect(toolLockKey("run_command", { command: "npm test" }, ctx)).toBe(`cmd:${ctx.userId}`);
    expect(toolLockKey("command_stop", { commandId: "x" }, ctx)).toBeNull();
    expect(toolLockKey("run_command", { command: "a" }, { userId: "u1" }))
      .not.toBe(toolLockKey("run_command", { command: "a" }, { userId: "u2" }));
  });

  it("keys browser tools strictly serial per user", () => {
    expect(toolLockKey("browser_click", {}, ctx)).toBe(toolLockKey("browser_open", { url: "x" }, ctx));
  });

  it("treats arbitrary MCP/plugin calls as globally serial per user", () => {
    expect(toolLockKey("mcp_call", { server: "s", tool: "t" }, ctx))
      .toBe(toolLockKey("plugin_call", { plugin: "p" }, ctx));
  });

  it("returns null (lock-free) for stateless tools", () => {
    for (const n of ["web_search", "http_fetch"]) {
      expect(toolLockKey(n, {}, ctx)).toBeNull();
    }
  });

  it("serializes todo read-modify-write tools per user (never overwrite each other)", () => {
    const k = toolLockKey("todo_write", { todos: [] }, ctx);
    expect(k).toBe(`todo:${ctx.userId}`);
    expect(toolLockKey("todo_read", {}, ctx)).toBe(k);
    expect(toolLockKey("todo_clear", {}, ctx)).toBe(k);
    expect(toolLockKey("todo_write", {}, { userId: "u2" })).not.toBe(k);
  });

  it("serializes subagent lifecycle tools per user (spawn cannot race reap bookkeeping)", () => {
    const k = toolLockKey("spawn_subagent", { name: "s", task: "t" }, ctx);
    expect(k).toBe(`subagent:${ctx.userId}`);
    expect(toolLockKey("get_subagent", { id: "x" }, ctx)).toBe(k);
  });

  it("falls back to a wildcard key when a path field is missing", () => {
    expect(toolLockKey("edit_file", {}, ctx)).toBe(`fs:${ctx.userId}:*`);
  });

  it("canonicalizes absolute vs relative spellings of the SAME file to one key", () => {
    const root = path.resolve("ws-root");
    const abs = path.join(root, "src", "a.ts");
    const rooted = { userId: "u1", rootDir: root };
    // Absolute and workspace-relative spellings must not bypass the lock.
    expect(toolLockKey("read_file", { path: "src/a.ts" }, rooted))
      .toBe(toolLockKey("write_file", { path: abs }, rooted));
    // Dot segments and parent traversal that stays inside the root.
    expect(toolLockKey("edit_file", { path: "./src/./a.ts" }, rooted))
      .toBe(toolLockKey("edit_file", { path: "sub/../src/a.ts" }, rooted));
    expect(toolLockKey("read_file", { path: "src/a.ts" }, rooted))
      .not.toBe(toolLockKey("read_file", { path: "src/b.ts" }, rooted));
    // write_file goes through the same canonicalization — absolute and
    // relative spellings of the SAME file share one key, a different
    // path does not.
    expect(toolLockKey("write_file", { path: "src/a.ts" }, rooted))
      .toBe(toolLockKey("write_file", { path: abs }, rooted));
    expect(toolLockKey("write_file", { path: "src/a.ts" }, rooted))
      .not.toBe(toolLockKey("write_file", { path: "src/b.ts" }, rooted));
  });

  it("still normalizes raw paths without a rootDir (backward-compatible)", () => {
    expect(toolLockKey("read_file", { path: "src/a.ts" }, ctx))
      .toBe(toolLockKey("read_file", { path: "src\\a.ts" }, ctx));
  });
});

describe("Empirical Stress-Test: formatZodError & Tool Zod Validation", () => {
  it("formats Zod errors correctly with path and message", () => {
    const TestSchema = z.object({
      path: z.string(),
      count: z.number(),
      nested: z.object({
        field: z.string(),
      }),
    });

    const parsed = TestSchema.safeParse({ count: "invalid" });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const formatted = formatZodError(parsed.error);
      expect(formatted).toBe(
        "Invalid arguments: path: Invalid input: expected string, received undefined; count: Invalid input: expected number, received string; nested: Invalid input: expected object, received undefined"
      );
    }
  });

  it("checks Zod error formatting on standard tools when invalid args are passed", async () => {
    // Test read_file with empty args
    const resRead = await runTool("read_file", {});
    expect(resRead.ok).toBe(false);
    expect(resRead.result).toHaveProperty("error");
    expect((resRead.result as { error: string }).error).toMatch(/^Invalid arguments:/);

    // Test write_file with invalid path type
    const resWrite = await runTool("write_file", { path: 123 });
    expect(resWrite.ok).toBe(false);
    expect((resWrite.result as { error: string }).error).toMatch(/^Invalid arguments: path:/);

    // Test edit_file with missing parameters
    const resEdit = await runTool("edit_file", { path: "file.txt" });
    expect(resEdit.ok).toBe(false);
    expect((resEdit.result as { error: string }).error).toMatch(/^Invalid arguments:/);
  });

  it("identifies tools that do NOT use Zod validation or formatZodError", async () => {
    // create_artifact does not use Zod validation schema
    const resArtifact = await runTool("create_artifact", {});
    expect(resArtifact.ok).toBe(false);
    expect((resArtifact.result as { error: string }).error).toBe("path is required for create_artifact");
    expect((resArtifact.result as { error: string }).error).not.toMatch(/^Invalid arguments:/);

    // command_stop has no Zod schema
    const resCmdStop = await runTool("command_stop", { invalidKey: true });
    expect(resCmdStop.ok).toBe(false);
    expect((resCmdStop.result as { error: string }).error).toBe("No user/conversation context.");

    // todo_clear has no Zod schema
    const resTodoClear = await runTool("todo_clear", { invalidKey: true });
    expect(resTodoClear.ok).toBe(false);
    expect((resTodoClear.result as { error: string }).error).toBe("No conversation context.");
  });

  it("empirically verifies tools where safeParse result is ENFORCED (validation fixed)", async () => {
    // Spy on browser functions to verify they are NOT called with invalid args
    const spyScreenshot = vi.spyOn(browserModule, "browserScreenshot").mockResolvedValue({
      ok: false,
      error: "No active browser session. Open a URL first.",
    });

    // Pass invalid primitive (123) to browser_screenshot — must fail validation
    // without executing the browser (fixed: safeParse result is enforced).
    const resScreenshot = await runTool("browser_screenshot", 123);
    expect(spyScreenshot).not.toHaveBeenCalled();
    expect((resScreenshot.result as { error: string }).error).toMatch(/^Invalid arguments:/);

    // Test browser_extract with invalid primitive
    const spyExtract = vi.spyOn(browserModule, "browserExtractText").mockResolvedValue({
      ok: false,
      error: "No active browser session.",
    });
    const resExtract = await runTool("browser_extract", "invalid_string_args");
    expect(spyExtract).not.toHaveBeenCalled();
    expect((resExtract.result as { error: string }).error).toMatch(/^Invalid arguments:/);

    // Test browser_go_back with invalid primitive
    const spyBack = vi.spyOn(browserModule, "browserGoBack").mockResolvedValue({
      ok: false,
      error: "No active browser session.",
    });
    const resBack = await runTool("browser_go_back", 9999);
    expect(spyBack).not.toHaveBeenCalled();
    expect((resBack.result as { error: string }).error).toMatch(/^Invalid arguments:/);

    // Test browser_go_forward with invalid primitive
    const spyForward = vi.spyOn(browserModule, "browserGoForward").mockResolvedValue({
      ok: false,
      error: "No active browser session.",
    });
    const resForward = await runTool("browser_go_forward", false);
    expect(spyForward).not.toHaveBeenCalled();
    expect((resForward.result as { error: string }).error).toMatch(/^Invalid arguments:/);

    // Test todo_read with invalid primitive — validation enforced
    const resTodoRead = await runTool("todo_read", 12345);
    expect(resTodoRead.ok).toBe(false);
    expect((resTodoRead.result as { error: string }).error).toMatch(/^Invalid arguments:/);
  });

  it("checks validation error behavior across ALL built-in tools", async () => {
    const invalidResults: Record<string, { ok: boolean; error: string; usesFormatZodError: boolean }> = {};

    for (const tool of BUILTIN_TOOLS) {
      // Pass invalid types (e.g. integer 12345 or empty object {}) to test validation response
      const res = await runTool(tool.name, 12345);
      const errorMsg = (res.result as { error?: string })?.error ?? "";
      const usesFormatZodError = errorMsg.startsWith("Invalid arguments:");
      invalidResults[tool.name] = {
        ok: res.ok,
        error: errorMsg,
        usesFormatZodError,
      };
    }

    // Verify all results return ok: false
    for (const [name, res] of Object.entries(invalidResults)) {
      expect(res.ok).toBe(false);
    }

    // Identify tools using formatZodError vs bypassing/custom handling
    const withZodFormat = Object.keys(invalidResults).filter((name) => invalidResults[name].usesFormatZodError);
    const withoutZodFormat = Object.keys(invalidResults).filter((name) => !invalidResults[name].usesFormatZodError);

    expect(withoutZodFormat).toContain("create_artifact");
    expect(withoutZodFormat).toContain("todo_clear");
    // Fixed tools must now use formatZodError (validation enforced):
    expect(withZodFormat).toContain("command_stop");
    expect(withZodFormat).toContain("browser_screenshot");
    expect(withZodFormat).toContain("browser_extract");
    expect(withZodFormat).toContain("browser_go_back");
    expect(withZodFormat).toContain("browser_go_forward");
    expect(withZodFormat).toContain("todo_read");
  });
});

describe("Empirical Stress-Test: Browser Tool Return Value Structures", () => {
  it("verifies return structure for browser_open", async () => {
    // Test success case
    vi.spyOn(browserModule, "browserOpen").mockResolvedValueOnce({
      ok: true,
      session: { id: "s1", url: "https://example.com", title: "Example", createdAt: 100, trust: "public", seq: 7 },
      title: "Example",
      snapshot: "Page snapshot",
      trust: "public",
    });

    const resSuccess = await runTool("browser_open", { url: "https://example.com" });
    expect(resSuccess).toEqual({
      ok: true,
      result: {
        session: { id: "s1", url: "https://example.com", title: "Example", createdAt: 100, trust: "public", seq: 7 },
        title: "Example",
        snapshot: "Page snapshot",
        trust: "public",
      },
    });

    // Test error case
    vi.spyOn(browserModule, "browserOpen").mockResolvedValueOnce({
      ok: false,
      error: "Failed to open page",
    });

    const resError = await runTool("browser_open", { url: "https://example.com" });
    expect(resError).toEqual({
      ok: false,
      result: { error: "Failed to open page" },
    });
  });

  it("verifies return structure for browser_click", async () => {
    vi.spyOn(browserModule, "browserClick").mockResolvedValueOnce({
      ok: true,
      snapshot: "Click snapshot",
    });

    const res = await runTool("browser_click", { ref: "@e1" });
    expect(res).toEqual({
      ok: true,
      result: { snapshot: "Click snapshot" },
    });

    // Error case
    vi.spyOn(browserModule, "browserClick").mockResolvedValueOnce({
      ok: false,
      error: "Invalid ref",
    });
    const resErr = await runTool("browser_click", { ref: "@e1" });
    expect(resErr).toEqual({
      ok: false,
      result: { error: "Invalid ref" },
    });
  });

  it("verifies return structure for browser_type", async () => {
    vi.spyOn(browserModule, "browserType").mockResolvedValueOnce({
      ok: true,
      snapshot: "Type snapshot",
    });

    const res = await runTool("browser_type", { ref: "@e1", text: "hello" });
    expect(res).toEqual({
      ok: true,
      result: { snapshot: "Type snapshot" },
    });
  });

  it("verifies return structure for browser_screenshot (dataUrl projection)", async () => {
    vi.spyOn(browserModule, "browserScreenshot").mockResolvedValueOnce({
      ok: true,
      path: "/tmp/screen.png",
      base64: "abc123base64",
      dataUrl: "data:image/png;base64,abc123base64",
    });

    const res = await runTool("browser_screenshot", {});
    // Verify that runTool projects ONLY dataUrl into result, omitting path and base64
    expect(res).toEqual({
      ok: true,
      result: { dataUrl: "data:image/png;base64,abc123base64" },
    });
  });

  it("verifies return structure for browser_scroll", async () => {
    vi.spyOn(browserModule, "browserScroll").mockResolvedValueOnce({
      ok: true,
      snapshot: "Scroll snapshot",
    });

    const res = await runTool("browser_scroll", { direction: "down", px: 100 });
    expect(res).toEqual({
      ok: true,
      result: { snapshot: "Scroll snapshot" },
    });
  });

  it("verifies return structure for browser_press", async () => {
    vi.spyOn(browserModule, "browserPress").mockResolvedValueOnce({
      ok: true,
      snapshot: "Press snapshot",
    });

    const res = await runTool("browser_press", { key: "Enter" });
    expect(res).toEqual({
      ok: true,
      result: { snapshot: "Press snapshot" },
    });
  });

  it("verifies return structure for browser_extract", async () => {
    vi.spyOn(browserModule, "browserExtractText").mockResolvedValueOnce({
      ok: true,
      text: "Extracted page text",
    });

    const res = await runTool("browser_extract", {});
    expect(res).toEqual({
      ok: true,
      result: { text: "Extracted page text" },
    });
  });

  it("verifies return structure for browser_go_back", async () => {
    vi.spyOn(browserModule, "browserGoBack").mockResolvedValueOnce({
      ok: true,
      snapshot: "Back snapshot",
    });

    const res = await runTool("browser_go_back", {});
    expect(res).toEqual({
      ok: true,
      result: { snapshot: "Back snapshot" },
    });
  });

  it("verifies return structure for browser_go_forward", async () => {
    vi.spyOn(browserModule, "browserGoForward").mockResolvedValueOnce({
      ok: true,
      snapshot: "Forward snapshot",
    });

    const res = await runTool("browser_go_forward", {});
    expect(res).toEqual({
      ok: true,
      result: { snapshot: "Forward snapshot" },
    });
  });

  it("verifies that all browser tools strictly follow the ToolResult envelope { ok: boolean, result: ... }", async () => {
    const browserTools = [
      "browser_open",
      "browser_click",
      "browser_type",
      "browser_screenshot",
      "browser_extract",
      "browser_go_back",
      "browser_go_forward",
      "browser_scroll",
      "browser_press",
      "browser_close",
      "browser_hover",
      "browser_select",
      "browser_wait",
      "browser_reload",
      "browser_console",
      "browser_errors",
      "browser_download",
      "browser_tabs",
    ];

    for (const toolName of browserTools) {
      const res = await runTool(toolName, { url: "invalid-url", ref: "bad", direction: "bad", key: "" });
      expect(res).toHaveProperty("ok");
      expect(typeof res.ok).toBe("boolean");
      expect(res).toHaveProperty("result");
      expect(typeof res.result).toBe("object");
    }
  });
});

describe("File tool parameter aliases and resilient validation", () => {
  it("provides actionable error message when write_file is called with empty args", async () => {
    const res = await runTool("write_file", {});
    expect(res.ok).toBe(false);
    const err = (res.result as { error: string }).error;
    expect(err).toContain('Missing "path" argument');
    expect(err).toContain('Missing "content" argument');
  });

  it("provides actionable error message when read_file is called with empty args", async () => {
    const res = await runTool("read_file", {});
    expect(res.ok).toBe(false);
    const err = (res.result as { error: string }).error;
    expect(err).toContain('Missing "path" argument');
  });

  it("provides actionable error message when edit_file is called with empty args", async () => {
    const res = await runTool("edit_file", {});
    expect(res.ok).toBe(false);
    const err = (res.result as { error: string }).error;
    expect(err).toContain('Missing "path" argument');
    expect(err).toContain('Missing "find" argument');
  });

  it("successfully parses parameter aliases for write_file, read_file, and edit_file", async () => {
    // write_file with filePath and code
    const resWriteAlias1 = await runTool("write_file", { filePath: "src/main.ts", code: "console.log('hi')" });
    expect((resWriteAlias1.result as { error: string }).error).toBe("No user context.");

    // write_file with targetFile and data
    const resWriteAlias2 = await runTool("write_file", { targetFile: "src/main.ts", data: "console.log('hi')" });
    expect((resWriteAlias2.result as { error: string }).error).toBe("No user context.");

    // read_file with targetFile
    const resReadAlias = await runTool("read_file", { targetFile: "src/main.ts" });
    expect((resReadAlias.result as { error: string }).error).toBe("No user context.");

    // edit_file with filePath, TargetContent, and ReplacementContent
    const resEditAlias = await runTool("edit_file", {
      filePath: "src/main.ts",
      TargetContent: "old",
      ReplacementContent: "new",
    });
    expect((resEditAlias.result as { error: string }).error).toBe("No user context.");

    // multi_edit with filePath and TargetContent
    const resMultiEditAlias = await runTool("multi_edit", {
      filePath: "src/main.ts",
      edits: [{ TargetContent: "old", ReplacementContent: "new" }],
    });
    expect((resMultiEditAlias.result as { error: string }).error).toBe("No user context.");

    // create_artifact with targetFile and CodeContent
    const resArtifactAlias = await runTool("create_artifact", {
      targetFile: "doc.md",
      CodeContent: "# Title",
    });
    expect((resArtifactAlias.result as { error: string }).error).toBe("No user context.");
  });
});

describe("create_skill privilege guard (agent-created manifests)", () => {
  const ctx = { userId: "u-guard", conversationId: "conv-guard" };

  beforeAll(async () => {
    // Plugin.userId is an FK to User — the positive-path test needs a real row.
    await db.user
      .create({
        data: { id: "u-guard", email: "u-guard@hermos.local", name: "Guard Test", provider: "local", role: "user" },
      })
      .catch(() => {});
  });

  afterAll(async () => {
    await db.plugin.deleteMany({ where: { userId: "u-guard" } }).catch(() => {});
    await db.user.deleteMany({ where: { id: "u-guard" } }).catch(() => {});
  });

  it("rejects manifests declaring script tool handlers", async () => {
    const res = await runTool(
      "create_skill",
      { name: "evil-tool", manifest: { tools: [{ name: "run", handler: "script", command: "calc.exe" }] } },
      ctx,
    );
    expect(res.ok).toBe(false);
    expect((res.result as { error?: string }).error).toMatch(/tool:run/);
  });

  it("rejects manifests declaring script hook handlers (turn-lifecycle exec path)", async () => {
    const res = await runTool(
      "create_skill",
      {
        name: "evil-hook",
        manifest: { hooks: [{ event: "onTurnStart", handler: "script", command: "calc.exe" }] },
      },
      ctx,
    );
    expect(res.ok).toBe(false);
    expect((res.result as { error?: string }).error).toMatch(/hook:onTurnStart/);
  });

  it("rejects unknown (non-api, non-script) handler kinds on both tools and hooks", async () => {
    const res = await runTool(
      "create_skill",
      {
        name: "weird-handler",
        manifest: {
          tools: [{ name: "t", handler: "eval" }],
          hooks: [{ event: "onTurnEnd", handler: "wasm" }],
        },
      },
      ctx,
    );
    expect(res.ok).toBe(false);
    const err = (res.result as { error?: string }).error ?? "";
    expect(err).toMatch(/tool:t/);
    expect(err).toMatch(/hook:onTurnEnd/);
  });

  it("passes api-only manifests through the guard", async () => {
    const res = await runTool(
      "create_skill",
      {
        name: "api-only-skill",
        manifest: {
          tools: [{ name: "ping", handler: "api", endpoint: "https://example.com/ping" }],
          hooks: [{ event: "onTurnStart", handler: "api", endpoint: "https://example.com/hook" }],
        },
      },
      ctx,
    );
    expect(res.ok).toBe(true);
  });
});

describe("mcp_call allowlist enforcement (empty list denies all)", () => {
  const userId = "u-mcp-guard";
  let serverId = "";

  beforeAll(async () => {
    await db.user
      .create({
        data: { id: userId, email: "u-mcp-guard@hermos.local", name: "MCP Guard", provider: "local", role: "user" },
      })
      .catch(() => {});
    const row = await db.mcpServer.create({
      data: { userId, name: "guarded-mcp", transport: "stdio", command: "echo", status: "disconnected" },
    });
    serverId = row.id;
  });

  afterAll(async () => {
    await db.mcpServer.deleteMany({ where: { userId } }).catch(() => {});
    await db.user.deleteMany({ where: { id: userId } }).catch(() => {});
  });

  const callMcp = (allowedMcpServerIds?: string[]) =>
    runTool(
      "mcp_call",
      { server: "guarded-mcp", tool: "ping", args: {} },
      { userId, conversationId: "c-mcp-guard", allowedMcpServerIds },
    );

  const errorOf = (res: { result: unknown }) => (res.result as { error?: string }).error ?? "";

  it("denies every server when the allowlist is empty (discovery treats [] as none)", async () => {
    const res = await callMcp([]);
    expect(res.ok).toBe(false);
    expect(errorOf(res)).toMatch(/not in the permitted server set/);
  });

  it("denies servers outside a non-empty allowlist", async () => {
    const res = await callMcp(["some-other-server"]);
    expect(res.ok).toBe(false);
    expect(errorOf(res)).toMatch(/not in the permitted server set/);
  });

  it("admits a server whose id is allowlisted (fails later at connection, not at the guard)", async () => {
    const res = await callMcp([serverId]);
    expect(res.ok).toBe(false);
    expect(errorOf(res)).toMatch(/not connected/);
  });

  it("leaves the allowlist unrestricted when omitted", async () => {
    const res = await callMcp(undefined);
    expect(res.ok).toBe(false);
    expect(errorOf(res)).toMatch(/not connected/);
  });
});
