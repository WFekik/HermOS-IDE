import { describe, it, expect, vi, afterEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appData = fs.mkdtempSync(path.join(os.tmpdir(), "hermos-db-wal-"));

afterEach(() => {
  vi.doUnmock("@prisma/client");
  vi.doUnmock("@/lib/provision-db");
  vi.doUnmock("@/lib/paths");
  vi.resetModules();
  vi.restoreAllMocks();
});

afterAll(() => {
  fs.rmSync(appData, { recursive: true, force: true });
});

describe("dbReady SQLite pragmas", () => {
  it("sets busy_timeout before WAL and stays quiet when a test-mode lock hits", async () => {
    const calls: string[] = [];
    const queryRawUnsafe = vi.fn(async (sql: string) => {
      calls.push(sql);
      if (sql.includes("journal_mode") && calls.length === 2) {
        throw new Error("database is locked");
      }
      return [];
    });
    vi.doMock("@prisma/client", () => ({
      PrismaClient: class {
        $queryRawUnsafe = queryRawUnsafe;
      },
    }));
    vi.doMock("@/lib/provision-db", () => ({
      provisionDatabaseIfNeeded: vi.fn(),
      sweepOrphanedUploads: vi.fn(),
    }));
    vi.doMock("@/lib/paths", () => ({ APP_DATA_DIR: appData }));

    const globalForPrisma = globalThis as { prisma?: unknown };
    const prevPrisma = globalForPrisma.prisma;
    const prevDbUrl = process.env.DATABASE_URL;
    globalForPrisma.prisma = undefined;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const mod = await import("./db");
      await mod.dbReady;
      expect(calls[0]).toContain("PRAGMA busy_timeout = 5000");
      expect(calls[1]).toContain("PRAGMA journal_mode = WAL");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      globalForPrisma.prisma = prevPrisma;
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
    }
  });
});
