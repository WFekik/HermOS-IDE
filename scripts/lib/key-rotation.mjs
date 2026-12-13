// Pure helpers for scripts/rotate-encryption-key.mjs.
//
// Kept separate from the CLI script so key parsing, field classification, path
// resolution, and .env handling can be unit-tested without touching a live
// database or the user's real app-data directory.
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALGO = "aes-256-gcm";
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;
const ENV_ASSIGNMENT_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/;

/** Thrown when stored bytes are an encrypted payload but the supplied key cannot open them. */
export class KeyMismatchError extends Error {
  constructor(message) {
    super(message);
    this.name = "KeyMismatchError";
  }
}

export function isValidKeyHex(value) {
  return typeof value === "string" && HEX_KEY_RE.test(value);
}

export function decryptWith(keyHex, serialized) {
  const payload = JSON.parse(serialized);
  if (!payload || typeof payload !== "object" || !payload.ct || !payload.iv || !payload.tag) {
    throw new Error("Invalid encrypted payload structure");
  }
  const iv = Buffer.from(payload.iv, "base64");
  const tag = Buffer.from(payload.tag, "base64");
  if (iv.length !== 12) throw new Error("Invalid initialization vector length (must be 12 bytes)");
  if (tag.length !== 16) throw new Error("Invalid authentication tag length (must be 16 bytes)");
  const decipher = crypto.createDecipheriv(ALGO, Buffer.from(keyHex, "hex"), iv, {
    authTagLength: 16,
  });
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(Buffer.from(payload.ct, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

export function encryptWith(keyHex, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, Buffer.from(keyHex, "hex"), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return JSON.stringify({
    ct: ct.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  });
}

/**
 * True only for the exact `{ ct, iv, tag }` shape produced by encryption.ts.
 * Extra keys make it plaintext JSON (e.g. a legacy env map), not a payload.
 */
export function isEncryptedPayload(raw) {
  if (typeof raw !== "string") return false;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const keys = Object.keys(parsed);
  return (
    keys.length === 3 &&
    keys.every((k) => k === "ct" || k === "iv" || k === "tag") &&
    typeof parsed.ct === "string" &&
    typeof parsed.iv === "string" &&
    typeof parsed.tag === "string"
  );
}

/**
 * Decrypt a stored field with the old key, or pass through legacy plaintext.
 *
 * Mirrors encryption.ts `tryDecryptJson` EXCEPT for the dangerous case: an
 * encrypted-looking payload that fails authentication. The app silently falls
 * back to plaintext there, which would re-encrypt the `{ct,iv,tag}` object as
 * the secret. Rotation must abort instead — that means the old key is wrong.
 */
export function loadField(keyHex, raw, context = "field") {
  if (!raw) return { value: undefined, wasEncrypted: false };
  try {
    return { value: decryptWith(keyHex, raw), wasEncrypted: true };
  } catch (err) {
    if (isEncryptedPayload(raw)) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new KeyMismatchError(
        `${context} is encrypted but cannot be decrypted with the supplied old key (${detail}). ` +
          "Refusing to treat it as plaintext.",
      );
    }
    return { value: raw, wasEncrypted: false };
  }
}

/** Mirrors src/lib/paths.ts computeAppDataDir, including the desktop gate. */
export function resolveAppDataDir(env = process.env, platform = process.platform, homedir = os.homedir()) {
  if (env.HERMOS_APP_DATA_DIR) return env.HERMOS_APP_DATA_DIR;
  if (env.HERMOS_DESKTOP === "true") {
    if (env.APPDATA) return path.join(env.APPDATA, "com.hermos.ide");
    if (env.HOME) {
      const base =
        platform === "darwin"
          ? path.join(env.HOME, "Library", "Application Support")
          : path.join(env.HOME, ".local", "share");
      return path.join(base, "com.hermos.ide");
    }
    // Mirror paths.ts: __dirname/../.. from src/lib == repo root from scripts/lib.
    return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".hermos-data");
  }
  return path.join(homedir, ".hermos");
}

/** Mirrors src/lib/db.ts resolveDatabaseUrl. */
export function resolveDatabaseUrl(envUrl, appDataDir) {
  const derivedUrl = `file:${path.join(appDataDir, "db", "hermos.db").replace(/\\/g, "/")}`;
  if (!envUrl) return derivedUrl;
  if (/^file:(?!([A-Za-z]:|[\\/]))/.test(envUrl)) return derivedUrl;
  if (envUrl.includes("%")) {
    try {
      return decodeURIComponent(envUrl);
    } catch {
      /* keep raw */
    }
  }
  return envUrl;
}

/** Parse a dotenv file into an ordered list of assignments (pure, no fs). */
export function parseDotEnv(text) {
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const m = ENV_ASSIGNMENT_RE.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    entries.push([m[1], value]);
  }
  return entries;
}

/**
 * Return file contents with every active ENCRYPTION_KEY assignment removed.
 * Commented lines and unrelated keys are preserved byte-for-byte apart from
 * line-ending normalization already performed by the caller.
 */
export function scrubEncryptionKey(text) {
  const lines = text.split(/\r?\n/);
  const kept = lines.filter((line) => {
    const m = ENV_ASSIGNMENT_RE.exec(line);
    return !(m && m[1] === "ENCRYPTION_KEY");
  });
  return { text: kept.join("\n"), removed: kept.length !== lines.length };
}
