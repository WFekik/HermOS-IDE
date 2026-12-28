import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import type { PrismaClient } from "@prisma/client";
import { isDirectlySpawnableCli, provisionDatabaseIfNeeded } from "@/lib/provision-db";

// The mocked CLI child reports success; `cliRan` records that a spawn was
// invoked (the CLI branch never touches $executeRawUnsafe, so the fake db
// needs this signal to report the schema as applied on final verification).
const cliRan = { value: false };

vi.mock("child_process", () => ({
  spawn: vi.fn(() => {
    cliRan.value = true;
    return {
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
      kill: vi.fn(),
      on: vi.fn((event: string, cb: (...a: unknown[]) => void) => {
        if (event === "close") setTimeout(() => cb(0), 0);
      }),
    };
  }),
}));

const spawnMock = vi.mocked(spawn);

describe("isDirectlySpawnableCli", () => {
  it("accepts .js scripts", () => {
    expect(isDirectlySpawnableCli("C:\\repo\\node_modules\\prisma\\build\\index.js")).toBe(true);
  });

  it("rejects null/empty/undefined", () => {
    expect(isDirectlySpawnableCli(null)).toBe(false);
    expect(isDirectlySpawnableCli("")).toBe(false);
    expect(isDirectlySpawnableCli(undefined)).toBe(false);
  });

  it("rejects batch shims (.cmd/.bat) so provisioning never routes through a shell", () => {
    expect(isDirectlySpawnableCli("C:\\repo\\node_modules\\.bin\\prisma.cmd")).toBe(false);
    expect(isDirectlySpawnableCli("C:\\repo\\node_modules\\.bin\\prisma.bat")).toBe(false);
  });

  it("accepts native .exe on Windows only", () => {
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    expect(isDirectlySpawnableCli("C:\\prisma.exe")).toBe(true);
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    if (platform !== "win32") {
      expect(isDirectlySpawnableCli("C:\\prisma.exe")).toBe(false);
    }
  });
});

describe("provisionDatabaseIfNeeded — shell-free spawn policy", () => {
  let tmp: string;
  let dbFile: string;
  let migrationsDir: string;

  beforeEach(() => {
    spawnMock.mockClear();
    cliRan.value = false;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "provision-db-test-"));
    dbFile = path.join(tmp, "db", "hermos.db");
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    // Non-empty file: isDatabaseProvisioned treats size-0 as "fresh DB" and
    // would skip the sqlite_master query the fake db answers.
    fs.writeFileSync(dbFile, "0");
    migrationsDir = path.join(tmp, "migrations");
    const mdir = path.join(migrationsDir, "20240101000000_init");
    fs.mkdirSync(mdir, { recursive: true });
    fs.writeFileSync(path.join(mdir, "migration.sql"), "CREATE TABLE User (id TEXT);");
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /**
   * Fake Prisma client keyed by SQL content: the User-table check returns rows
   * only after at least one migration has been applied (or the CLI "ran"),
   * so the exact call order/interleaving of pragmas does not matter.
   */
  function fakeDb(opts: { provisionedAfterWork: boolean }) {
    let schemaApplied = false;
    return {
      $queryRawUnsafe: vi.fn(async (sql: string) => {
        if (typeof sql === "string" && /sqlite_master/i.test(sql)) {
          return opts.provisionedAfterWork && (schemaApplied || cliRan.value) ? [{ name: "User" }] : [];
        }
        return [];
      }),
      $executeRawUnsafe: vi.fn(async (sql: string) => {
        if (/create\s+table/i.test(String(sql))) schemaApplied = true;
        return 1;
      }),
    };
  }

  it("falls back to direct SQL when the CLI is a batch shim (never spawns)", async () => {
    const db = fakeDb({ provisionedAfterWork: true });
    await provisionDatabaseIfNeeded({
      db: db as unknown as PrismaClient,
      dbUrl: `file:${dbFile}`,
      dbFile,
      cliPath: path.join(tmp, "prisma.cmd"),
      migrationsDir,
      timeoutMs: 5000,
    });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(db.$executeRawUnsafe).toHaveBeenCalled();
  });

  it("spawns a .js CLI without shell:true", async () => {
    const db = fakeDb({ provisionedAfterWork: true });
    await provisionDatabaseIfNeeded({
      db: db as unknown as PrismaClient,
      dbUrl: `file:${dbFile}`,
      dbFile,
      cliPath: path.join(tmp, "prisma", "build", "index.js"),
      migrationsDir,
      timeoutMs: 5000,
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnMock.mock.calls[0];
    expect(cmd).toBe(process.execPath);
    expect(args).toEqual([path.join(tmp, "prisma", "build", "index.js"), "migrate", "deploy"]);
    expect((opts as { shell?: boolean }).shell).toBeUndefined();
  });
});