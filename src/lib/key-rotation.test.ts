import { describe, it, expect } from "vitest";
import path from "node:path";
import crypto from "node:crypto";

import {
  KeyMismatchError,
  decryptWith,
  encryptWith,
  isEncryptedPayload,
  loadField,
  parseDotEnv,
  resolveAppDataDir,
  resolveDatabaseUrl,
  scrubEncryptionKey,
} from "../../scripts/lib/key-rotation.mjs";

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);

describe("key-rotation helpers", () => {
  it("round-trips a value and rejects the wrong key", () => {
    const cipher = encryptWith(KEY_A, '{"TOKEN":"s3cret"}');
    expect(decryptWith(KEY_A, cipher)).toBe('{"TOKEN":"s3cret"}');
    expect(() => decryptWith(KEY_B, cipher)).toThrow();
  });

  it("treats non-payload text as legacy plaintext", () => {
    expect(loadField(KEY_A, '{"TOKEN":"legacy"}')).toEqual({
      value: '{"TOKEN":"legacy"}',
      wasEncrypted: false,
    });
    expect(loadField(KEY_A, "plain-api-key")).toEqual({
      value: "plain-api-key",
      wasEncrypted: false,
    });
    expect(loadField(KEY_A, "")).toEqual({ value: undefined, wasEncrypted: false });
  });

  it("aborts instead of silently treating an undecryptable payload as plaintext", () => {
    const cipher = encryptWith(KEY_A, "secret");
    expect(() => loadField(KEY_B, cipher, "ProviderKey(openai)")).toThrow(KeyMismatchError);
    expect(() => loadField(KEY_B, cipher)).toThrow(/Refusing to treat it as plaintext/);
  });

  it("only recognizes the exact {ct, iv, tag} shape", () => {
    expect(isEncryptedPayload(encryptWith(KEY_A, "x"))).toBe(true);
    expect(isEncryptedPayload(JSON.stringify({ ct: "a", iv: "b", tag: "c", extra: "d" }))).toBe(false);
    expect(isEncryptedPayload('{"ct":"a","iv":"b"}')).toBe(false);
    expect(isEncryptedPayload("not json")).toBe(false);
    expect(isEncryptedPayload(null)).toBe(false);
  });

  it("mirrors the desktop/dev app-data gate", () => {
    const home = path.join("C:", "Users", "tester");
    expect(resolveAppDataDir({ HERMOS_APP_DATA_DIR: "D:/custom" } as any, "win32", home)).toBe("D:/custom");
    expect(resolveAppDataDir({ HERMOS_DESKTOP: "true", APPDATA: "C:/Roaming" } as any, "win32", home)).toBe(
      path.join("C:/Roaming", "com.hermos.ide"),
    );
    expect(resolveAppDataDir({ HERMOS_DESKTOP: "true", HOME: "/Users/tester" } as any, "darwin", "/Users/tester")).toBe(
      path.join("/Users/tester", "Library", "Application Support", "com.hermos.ide"),
    );
    expect(resolveAppDataDir({ HERMOS_DESKTOP: "true", HOME: "/home/tester" } as any, "linux", "/home/tester")).toBe(
      path.join("/home/tester", ".local", "share", "com.hermos.ide"),
    );
    expect(resolveAppDataDir({} as any, "win32", home)).toBe(path.join(home, ".hermos"));
    // Anything other than the literal string "true" is dev mode.
    expect(resolveAppDataDir({ HERMOS_DESKTOP: "1" } as any, "win32", home)).toBe(path.join(home, ".hermos"));
  });

  it("resolves DATABASE_URL like db.ts, keeping absolute file URLs", () => {
    const appDataDir = path.join("C:", "Users", "tester", ".hermos");
    const derived = `file:${path.join(appDataDir, "db", "hermos.db").replace(/\\/g, "/")}`;

    expect(resolveDatabaseUrl(undefined, appDataDir)).toBe(derived);
    expect(resolveDatabaseUrl("", appDataDir)).toBe(derived);
    expect(resolveDatabaseUrl("file:./dev.db", appDataDir)).toBe(derived);
    expect(resolveDatabaseUrl("file:C:/data/hermos.db", appDataDir)).toBe("file:C:/data/hermos.db");
    expect(resolveDatabaseUrl("file:/var/lib/hermos.db", appDataDir)).toBe("file:/var/lib/hermos.db");
    expect(resolveDatabaseUrl("file:C:/path%20with%20space/db.db", appDataDir)).toBe(
      "file:C:/path with space/db.db",
    );
  });

  it("parses dotenv assignments without touching comments or unrelated keys", () => {
    const entries = parseDotEnv(
      [
        "# ENCRYPTION_KEY=ignored",
        'ENCRYPTION_KEY="abc"',
        "export DATABASE_URL=file:C:/db.sqlite",
        "EMPTY=",
        "not an assignment",
        "COMMENTED = still-parsed",
      ].join("\n"),
    );
    expect(entries).toEqual([
      ["ENCRYPTION_KEY", "abc"],
      ["DATABASE_URL", "file:C:/db.sqlite"],
      ["EMPTY", ""],
      ["COMMENTED", "still-parsed"],
    ]);
  });

  it("scrubs only active ENCRYPTION_KEY assignments", () => {
    const input = ["A=1", "# ENCRYPTION_KEY=keep", "ENCRYPTION_KEY=old", "export ENCRYPTION_KEY=new", "B=2"].join(
      "\n",
    );
    const { text, removed } = scrubEncryptionKey(input);
    expect(removed).toBe(true);
    expect(text.split("\n")).toEqual(["A=1", "# ENCRYPTION_KEY=keep", "B=2"]);
    expect(scrubEncryptionKey("A=1").removed).toBe(false);
  });

  it("uses a 32-byte random key", () => {
    const key = crypto.randomBytes(32).toString("hex");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });
});
