import { describe, expect, it, vi, afterEach } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import {
  clearExecutableCache,
  disposeAllLspClients,
  disposeWorkspaceLsp,
  encodeLspFrame,
  getLspStatus,
  getWorkspaceDiagnostics,
  handleClientStdoutChunk,
  lspHover,
  notifyLspFileChanged,
  parseLspFrames,
  type StdioLspClient,
} from "./client-manager";
import { disposeTsService } from "./ts-service";
import fsSync from "fs";
import { EventEmitter } from "events";
import { PassThrough } from "stream";

describe("LSP Content-Length JSON-RPC framing", () => {
  it("encodes UTF-8 payloads with exact byte Content-Length and decodes split frames", () => {
    const msg1 = { jsonrpc: "2.0", id: 1, result: { text: "café ☕" } };
    const msg2 = { jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: "file:///a.rs" } };

    const combined = Buffer.concat([encodeLspFrame(msg1), encodeLspFrame(msg2)]);
    // Split mid-UTF-8 / mid-frame to simulate chunked stdout delivery.
    const splitAt = 18;
    const part1 = combined.subarray(0, splitAt);
    const part2 = combined.subarray(splitAt);

    const first = parseLspFrames(part1);
    expect(first.messages).toEqual([]);
    expect(first.remainder.length).toBe(splitAt);

    const second = parseLspFrames(Buffer.concat([first.remainder, part2]));
    expect(second.messages).toEqual([msg1, msg2]);
    expect(second.remainder.length).toBe(0);
  });
});

describe("LSP client-manager facade", () => {
  const cleanups: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    clearExecutableCache();
    for (const dir of cleanups) {
      disposeTsService(dir);
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    cleanups.length = 0;
  });

  it("reports embedded TypeScript as always available and routes TS queries accurately", async () => {
    const wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-lsp-mgr-"));
    cleanups.push(wsRoot);
    await fs.writeFile(path.join(wsRoot, "app.ts"), "export const count: number = 42;\n", "utf8");

    const statuses = getLspStatus(wsRoot);
    const tsEntry = statuses.find((s) => s.id === "typescript");
    expect(tsEntry).toBeDefined();
    expect(tsEntry!.available).toBe(true);
    expect(tsEntry!.running).toBe(true);
    expect(tsEntry!.source).toBe("embedded");

    const diagRes = await getWorkspaceDiagnostics(wsRoot, "app.ts", "export const count: number = 'oops';");
    expect(diagRes.source).toBe("ts");
    expect(diagRes.serverAvailable).toBe(true);
    expect(diagRes.diagnostics.length).toBeGreaterThanOrEqual(1);

    const hoverRes = await lspHover(wsRoot, "app.ts", 1, 15, "export const count: number = 42;");
    expect(hoverRes.hover?.contents).toContain("count: number");
  });

  it("returns clean serverAvailable=false when no external binary exists for non-TS file", async () => {
    const wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-lsp-nobin-"));
    cleanups.push(wsRoot);
    vi.stubEnv("PATH", wsRoot);
    clearExecutableCache();

    await fs.writeFile(path.join(wsRoot, "main.rs"), "fn main() {}\n", "utf8");
    const res = await getWorkspaceDiagnostics(wsRoot, "main.rs");
    expect(res.serverAvailable).toBe(false);
    expect(res.diagnostics).toEqual([]);
  });

  it("blocks symlink escapes in resolveInsideWorkspace via notifyLspFileChanged", async () => {
    const wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-lsp-sym-"));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-lsp-out-"));
    cleanups.push(wsRoot, outsideDir);

    const outsideFile = path.join(outsideDir, "secret.rs");
    await fs.writeFile(outsideFile, "fn secret() {}\n", "utf8");
    const escapeTarget = path.join(wsRoot, "escape", "secret.rs");
    let realpathSpy: ReturnType<typeof vi.spyOn> | null = null;
    try {
      await fs.symlink(
        outsideDir,
        path.join(wsRoot, "escape"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EPERM") {
        await fs.mkdir(path.join(wsRoot, "escape"), { recursive: true });
        await fs.writeFile(escapeTarget, "fn secret() {}\n", "utf8");
        const origRealpath = fsSync.realpathSync;
        realpathSpy = vi.spyOn(fsSync, "realpathSync").mockImplementation(((p: fsSync.PathLike) => {
          if (path.resolve(String(p)) === path.resolve(escapeTarget)) {
            return outsideFile;
          }
          return origRealpath(p);
        }) as typeof fsSync.realpathSync);
      } else {
        throw err;
      }
    }

    try {
      const g = globalThis as unknown as { __hermosLspPool?: Map<string, StdioLspClient> };
      const pool = (g.__hermosLspPool ??= new Map());
      const stdin = new PassThrough();
      const written: string[] = [];
      stdin.on("data", (d: Buffer) => written.push(d.toString("utf8")));
      const fakeProc = Object.assign(new EventEmitter(), {
        stdin,
        exitCode: null as number | null,
        killed: false,
        kill: vi.fn(),
      });
      const fakeClient = {
        serverId: "rust-analyzer",
        workspaceRoot: path.resolve(wsRoot),
        command: "rust-analyzer",
        args: [],
        proc: fakeProc,
        initialized: true,
        initPromise: null,
        nextId: 1,
        pending: new Map(),
        readBuffer: Buffer.alloc(0),
        openedDocs: new Map([["file:///dummy", { version: 1, languageId: "rust", content: "" }]]),
        diagnosticsByRel: new Map([["escape/secret.rs", []]]),
        lastError: null,
        disposed: false,
      } as unknown as StdioLspClient;
      const keyPrefix = process.platform === "win32" ? path.resolve(wsRoot).toLowerCase() : path.resolve(wsRoot);
      pool.set(`${keyPrefix}::rust-analyzer`, fakeClient);

      // Symlinked outside path must be rejected and never trigger didClose/didChange
      notifyLspFileChanged(wsRoot, "escape/secret.rs", "delete");
      expect(written).toEqual([]);

      // disposeWorkspaceLsp flushes shutdown + exit before proc.kill()
      await disposeWorkspaceLsp(wsRoot);
      const payload = written.join("");
      expect(payload).toContain('"method":"shutdown"');
      expect(payload).toContain('"method":"exit"');
      expect(fakeProc.kill).toHaveBeenCalled();

      // disposeAllLspClients drains global pool cleanly
      pool.set(`${keyPrefix}::rust-analyzer`, {
        ...fakeClient,
        proc: null,
        disposed: false,
      });
      await disposeAllLspClients();
      expect(pool.size).toBe(0);
    } finally {
      realpathSpy?.mockRestore();
    }
  });

  it("caps readBuffer at MAX_READ_BUFFER_BYTES and invokes overflow handler", () => {
    const onOverflow = vi.fn();
    const fakeClient = {
      serverId: "rust-analyzer",
      workspaceRoot: "/tmp/ws",
      command: "rust-analyzer",
      args: [],
      proc: null,
      initialized: true,
      initPromise: null,
      nextId: 1,
      pending: new Map(),
      readBuffer: Buffer.alloc(0),
      openedDocs: new Map(),
      diagnosticsByRel: new Map(),
      lastError: null,
      disposed: false,
    } as unknown as StdioLspClient;

    handleClientStdoutChunk(fakeClient, Buffer.alloc(17 * 1024 * 1024, 0x41), onOverflow);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(fakeClient.readBuffer.length).toBe(0);
    expect(fakeClient.lastError).toMatch(/exceeded maximum frame size/i);
  });
});
