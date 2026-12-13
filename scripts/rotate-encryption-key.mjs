// One-shot maintenance script: rotate the AES-256-GCM master key.
//
// The OLD key is resolved exactly like src/lib/encryption.ts: ENCRYPTION_KEY
// from the environment (loaded from .env.local/.env when absent), otherwise
// <APP_DATA_DIR>/.secret_key. Every encrypted column is decrypted with it and
// re-encrypted with a NEW key that is persisted atomically BEFORE the database
// transaction. That order is deliberate: if the key write failed after the
// transaction committed, every secret would be permanently undecryptable.
//
// Run: node scripts/rotate-encryption-key.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import {
  isValidKeyHex,
  loadField,
  encryptWith,
  resolveAppDataDir,
  resolveDatabaseUrl,
  parseDotEnv,
  scrubEncryptionKey,
} from "./lib/key-rotation.mjs";

function fail(message) {
  console.error(message);
  process.exit(1);
}

// --- Environment -----------------------------------------------------------
// Node does not auto-load dotenv files like Next does. `.env.local` wins over
// `.env`; values already present in the real environment always win.
const repoRoot = path.resolve(import.meta.dirname, "..");
const envFiles = [".env.local", ".env"].map((name) => path.join(repoRoot, name));
for (const envPath of envFiles) {
  if (!fs.existsSync(envPath)) continue;
  for (const [name, value] of parseDotEnv(fs.readFileSync(envPath, "utf8"))) {
    if (process.env[name] === undefined) process.env[name] = value;
  }
}

const appDataDir = resolveAppDataDir();
const keyPath = path.join(appDataDir, ".secret_key");

/** Mirrors getOrInitPersistentKey precedence: env override first, then file. */
function resolveOldKey() {
  const fromEnv = process.env.ENCRYPTION_KEY;
  if (fromEnv !== undefined) {
    if (!isValidKeyHex(fromEnv)) {
      fail("ENCRYPTION_KEY is set but invalid (expected a 64-char hex string). Aborting.");
    }
    return { key: fromEnv, source: "environment" };
  }
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, "utf8").trim();
    if (!isValidKeyHex(raw)) {
      fail(`Persisted key at ${keyPath} is invalid (expected 64 hex chars). Restore it or delete it to start fresh.`);
    }
    return { key: raw, source: keyPath };
  }
  fail(
    `No encryption key found. Set ENCRYPTION_KEY or create ${keyPath}. ` +
      "Nothing was encrypted, so there is nothing to rotate.",
  );
}

const { key: oldKey, source: keySource } = resolveOldKey();

const rl = readline.createInterface({ input: process.stdin, terminal: true });
const answer = await new Promise((res) =>
  rl.question(
    "Rotate the encryption master key now? All stored secrets will be re-encrypted. " +
      "Make sure HermOS IDE is FULLY CLOSED first — a running app would keep writing secrets with the old key, which this rotation cannot migrate. [y/N] ",
    res,
  ),
);
rl.close();
if (!/^(y|yes)$/i.test(answer.trim())) {
  console.log("Aborted — nothing changed.");
  process.exit(0);
}

// --- Re-encrypt everything in memory before touching disk ------------------
const { PrismaClient } = await import("@prisma/client");
const dbUrl = resolveDatabaseUrl(process.env.DATABASE_URL, appDataDir);
const db = new PrismaClient({ datasources: { db: { url: dbUrl } } });

const newKey = crypto.randomBytes(32).toString("hex");

try {
  const providers = await db.providerKey.findMany();
  const servers = await db.mcpServer.findMany();
  const plugins = await db.plugin.findMany();

  const updates = [];
  let rotated = 0;
  let legacy = 0;

  for (const row of providers) {
    if (!row.encryptedKey) continue;
    const { value, wasEncrypted } = loadField(oldKey, row.encryptedKey, `ProviderKey(${row.provider})`);
    if (value === undefined) continue;
    if (!wasEncrypted) legacy++;
    updates.push(
      db.providerKey.update({
        where: { id: row.id },
        data: { encryptedKey: encryptWith(newKey, value) },
      }),
    );
    rotated++;
  }

  for (const row of servers) {
    for (const field of ["env", "headers"]) {
      const raw = row[field];
      if (!raw) continue;
      const { value, wasEncrypted } = loadField(oldKey, raw, `McpServer(${row.name}).${field}`);
      if (value === undefined) continue;
      if (!wasEncrypted) legacy++;
      updates.push(
        db.mcpServer.update({ where: { id: row.id }, data: { [field]: encryptWith(newKey, value) } }),
      );
      rotated++;
    }
  }

  for (const row of plugins) {
    if (!row.config) continue;
    const { value, wasEncrypted } = loadField(oldKey, row.config, `Plugin(${row.name}).config`);
    if (value === undefined) continue;
    if (!wasEncrypted) legacy++;
    updates.push(
      db.plugin.update({ where: { id: row.id }, data: { config: encryptWith(newKey, value) } }),
    );
    rotated++;
  }

  // --- Persist the new key atomically, keeping the old one recoverable ----
  fs.mkdirSync(appDataDir, { recursive: true });
  // Durable atomic write: temp file at final permissions, fsync, rename,
  // best-effort directory fsync. No copy-then-chmod permission window.
  const writeDurable = (target, content, mode) => {
    const tmpPath = `${target}.tmp`;
    const fd = fs.openSync(tmpPath, "w", mode);
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, target);
    try {
      const dirFd = fs.openSync(path.dirname(target), "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      /* directory fsync unsupported on some platforms (Windows) */
    }
  };
  const backupPath = `${keyPath}.bak`;
  let hadPreviousKeyFile = false;
  try {
    if (fs.existsSync(keyPath)) {
      writeDurable(backupPath, fs.readFileSync(keyPath, "utf8"), 0o600);
      hadPreviousKeyFile = true;
    }
    writeDurable(keyPath, newKey, 0o600);
  } catch (err) {
    // Nothing has touched the database yet — put the previous key file back.
    try {
      if (hadPreviousKeyFile) fs.copyFileSync(backupPath, keyPath);
      else fs.rmSync(keyPath, { force: true });
    } catch {
      /* best effort */
    }
    throw err;
  }

  try {
    if (updates.length > 0) await db.$transaction(updates);
  } catch (err) {
    // The transaction rolled back, so the old ciphertext is intact: restore
    // the old key instead of leaving the database unreadable.
    try {
      if (hadPreviousKeyFile) fs.copyFileSync(backupPath, keyPath);
      else fs.rmSync(keyPath, { force: true });
      fs.rmSync(`${keyPath}.tmp`, { force: true });
    } catch {
      console.error(`Failed to restore the previous key from ${backupPath}. Restore it manually.`);
    }
    throw err;
  }

  // --- Remove the superseded env override BEFORE deleting the key backup --
  // The env var takes precedence over the key file in encryption.ts, so a
  // stale ENCRYPTION_KEY would encrypt new secrets with the OLD key. If the
  // scrub fails, restore both the env contents and the old key file — the
  // backup must survive until the env can no longer override it.
  const scrubbedFiles = [];
  const envOriginals = new Map();
  try {
    for (const envPath of envFiles) {
      if (!fs.existsSync(envPath)) continue;
      const original = fs.readFileSync(envPath, "utf8");
      envOriginals.set(envPath, original);
      const { text, removed } = scrubEncryptionKey(original);
      if (!removed) continue;
      writeDurable(envPath, text, 0o600);
      scrubbedFiles.push(path.basename(envPath));
    }
  } catch (err) {
    for (const [envPath, original] of envOriginals) {
      try {
        writeDurable(envPath, original, 0o600);
      } catch {
        /* best effort */
      }
    }
    try {
      if (hadPreviousKeyFile) fs.copyFileSync(backupPath, keyPath);
      else fs.rmSync(keyPath, { force: true });
    } catch {
      console.error(`Failed to restore the previous key from ${backupPath}. Restore it manually.`);
    }
    throw err;
  }

  fs.rmSync(backupPath, { force: true });

  console.log(
    updates.length > 0
      ? `Rotated ${rotated} encrypted field(s) (${legacy} were legacy plaintext, now encrypted).`
      : "No encrypted fields found; only the master key was rotated.",
  );
  console.log(`New key persisted at ${keyPath} (0600).`);
  if (scrubbedFiles.length > 0) {
    console.log(`ENCRYPTION_KEY removed from ${scrubbedFiles.join(" and ")}.`);
  }
  if (keySource === "environment" && !scrubbedFiles.length) {
    console.log("ENCRYPTION_KEY came from the shell environment — unset it before starting the app.");
  }
} finally {
  await db.$disconnect();
}
