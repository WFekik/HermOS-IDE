#!/usr/bin/env node

/**
 * Enterprise Version Control CLI for HermOS IDE.
 * 
 * Synchronizes, validates, and bumps versions in lockstep across:
 * - package.json
 * - package-lock.json
 * - src-tauri/tauri.conf.json
 * - src-tauri/Cargo.toml
 * 
 * Usage:
 *   node scripts/version.mjs get
 *   node scripts/version.mjs check
 *   node scripts/version.mjs sync
 *   node scripts/version.mjs bump [major|minor|patch|<version>]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const PKG_PATH = path.join(ROOT_DIR, "package.json");
const PKG_LOCK_PATH = path.join(ROOT_DIR, "package-lock.json");
const TAURI_CONF_PATH = path.join(ROOT_DIR, "src-tauri", "tauri.conf.json");
const CARGO_TOML_PATH = path.join(ROOT_DIR, "src-tauri", "Cargo.toml");
const CARGO_LOCK_PATH = path.join(ROOT_DIR, "src-tauri", "Cargo.lock");
const WEBSITE_PATH = path.join(ROOT_DIR, "hermos-website", "index.html");

function parseSemver(v) {
  const clean = String(v).trim().replace(/^v/i, "");
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  return {
    major: parseInt(match[1], 10),
    minor: parseInt(match[2], 10),
    patch: parseInt(match[3], 10),
    prerelease: match[4] || null,
    build: match[5] || null,
    raw: clean,
  };
}

function bumpSemver(current, type) {
  const parsed = parseSemver(current);
  if (!parsed) throw new Error(`Invalid base version: ${current}`);

  if (type === "major") {
    return `${parsed.major + 1}.0.0`;
  }
  if (type === "minor") {
    return `${parsed.major}.${parsed.minor + 1}.0`;
  }
  if (type === "patch") {
    return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
  }

  // Explicit target version provided
  const target = parseSemver(type);
  if (target) return target.raw;

  throw new Error(`Unknown bump type or invalid version: "${type}". Expected: major, minor, patch, or x.y.z`);
}

function readVersions() {
  const versions = {};

  try {
    if (fs.existsSync(PKG_PATH)) {
      const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf-8"));
      versions.packageJson = pkg.version;
    }
  } catch (e) {
    throw new Error(`Invalid JSON in package.json: ${e.message}`);
  }

  try {
    if (fs.existsSync(TAURI_CONF_PATH)) {
      const tauri = JSON.parse(fs.readFileSync(TAURI_CONF_PATH, "utf-8"));
      versions.tauriConf = tauri.version;
    }
  } catch (e) {
    throw new Error(`Invalid JSON in tauri.conf.json: ${e.message}`);
  }

  if (fs.existsSync(CARGO_TOML_PATH)) {
    const cargo = fs.readFileSync(CARGO_TOML_PATH, "utf-8");
    const m = cargo.match(/^version\s*=\s*"([^"]+)"/m);
    if (m) versions.cargoToml = m[1];
  }

  if (fs.existsSync(CARGO_LOCK_PATH)) {
    const lockContent = fs.readFileSync(CARGO_LOCK_PATH, "utf-8");
    const m =
      lockContent.match(/\[\[package\]\]\r?\nname = "hermos-ide"\r?\nversion = "([^"]+)"/m) ??
      lockContent.match(/\[\[package\]\]\r?\nname = "app"\r?\nversion = "([^"]+)"/m);
    if (m) versions.cargoLock = m[1];
  }

  if (fs.existsSync(PKG_LOCK_PATH)) {
    try {
      const lock = JSON.parse(fs.readFileSync(PKG_LOCK_PATH, "utf-8"));
      versions.packageLock = lock.version;
    } catch { /* ignore parse errors */ }
  }

  if (fs.existsSync(WEBSITE_PATH)) {
    const html = fs.readFileSync(WEBSITE_PATH, "utf-8");
    const vm = html.match(/"softwareVersion":\s*"([^"]+)"/);
    if (vm) versions.website = vm[1];
  }

  return versions;
}

function updatePackageJson(newVersion) {
  if (!fs.existsSync(PKG_PATH)) return;
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf-8"));
  pkg.version = newVersion;
  fs.writeFileSync(PKG_PATH, JSON.stringify(pkg, null, 2) + "\n", "utf-8");
}

function updatePackageLock(newVersion) {
  if (!fs.existsSync(PKG_LOCK_PATH)) return;
  try {
    const lock = JSON.parse(fs.readFileSync(PKG_LOCK_PATH, "utf-8"));
    lock.version = newVersion;
    if (lock.packages && lock.packages[""]) {
      lock.packages[""].version = newVersion;
    }
    fs.writeFileSync(PKG_LOCK_PATH, JSON.stringify(lock, null, 2) + "\n", "utf-8");
  } catch {
    /* lockfile format optional */
  }
}

function updateTauriConf(newVersion) {
  if (!fs.existsSync(TAURI_CONF_PATH)) return;
  const tauri = JSON.parse(fs.readFileSync(TAURI_CONF_PATH, "utf-8"));
  tauri.version = newVersion;
  fs.writeFileSync(TAURI_CONF_PATH, JSON.stringify(tauri, null, 2) + "\n", "utf-8");
}

function updateCargoToml(newVersion) {
  if (!fs.existsSync(CARGO_TOML_PATH)) return;
  const content = fs.readFileSync(CARGO_TOML_PATH, "utf-8");
  // Scoped to the [package] section so dependency `version = ...` lines
  // (tauri-build, serde, ...) are never touched even if section order changes.
  const sectioned = content.replace(
    /(\[package\][^\[]*?^version\s*=\s*")[^"]+(")/ms,
    `$1${newVersion}$2`,
  );
  if (sectioned === content) throw new Error("Could not locate [package] version in Cargo.toml");
  fs.writeFileSync(CARGO_TOML_PATH, sectioned, "utf-8");
}

function updateCargoLock(newVersion) {
  if (!fs.existsSync(CARGO_LOCK_PATH)) return;
  let content = fs.readFileSync(CARGO_LOCK_PATH, "utf-8");
  const hermosStanza = /(\[\[package\]\]\r?\nname = "hermos-ide"\r?\nversion = )"[^"]+"/m;
  const appStanza = /(\[\[package\]\]\r?\nname = "app"\r?\nversion = )"[^"]+"/m;
  if (hermosStanza.test(content)) {
    content = content.replace(hermosStanza, `$1"${newVersion}"`);
  } else if (appStanza.test(content)) {
    content = content.replace(appStanza, `$1"${newVersion}"`);
  } else {
    // A renamed/removed root package must fail loudly — silently reporting
    // "synchronized" while the lockfile keeps a stale version is worse.
    throw new Error(
      `Could not locate the root package version in ${path.relative(ROOT_DIR, CARGO_LOCK_PATH)} (expected a [[package]] stanza named "hermos-ide" or "app").`,
    );
  }
  fs.writeFileSync(CARGO_LOCK_PATH, content, "utf-8");
}

function updateHermosWebsite(newVersion) {
  if (!fs.existsSync(WEBSITE_PATH)) return;
  let content = fs.readFileSync(WEBSITE_PATH, "utf-8");
  content = content.replace(/"softwareVersion":\s*"[^"]+"/g, `"softwareVersion": "${newVersion}"`);
  // SITE CONFIG block (`var CONFIG = { ... version: "x.y.z" ... }`) — the nav
  // badge and download URLs render from this at runtime. Scoped to
  // semver-valued `version:` keys so unrelated keys are never touched.
  content = content.replace(/\bversion:\s*"\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?"/g, `version: "${newVersion}"`);
  // Versioned installer filenames baked into static download hrefs
  // (e.g. HermOS.IDE_1.0.6_x64-setup.exe, dot-form). Space-form hrefs
  // (HermOS%20IDE_... / HermOS IDE_...) are resolved at runtime via the
  // GitHub API in /api/download and index.html CONFIG, so only dot-form
  // statics need rewriting here.
  content = content.replace(/HermOS\.IDE_\d+\.\d+\.\d+_/g, `HermOS.IDE_${newVersion}_`);
  fs.writeFileSync(WEBSITE_PATH, content, "utf-8");
}

function applyVersion(newVersion) {
  const parsed = parseSemver(newVersion);
  if (!parsed) throw new Error(`Cannot apply invalid version: ${newVersion}`);

  updatePackageJson(parsed.raw);
  updatePackageLock(parsed.raw);
  updateTauriConf(parsed.raw);
  updateCargoToml(parsed.raw);
  updateCargoLock(parsed.raw);
  updateHermosWebsite(parsed.raw);

  console.log(`✓ Synchronized HermOS version to v${parsed.raw}`);
}

// Tauri's CLI aborts `tauri build` when the npm `@tauri-apps/api` and the Rust
// `tauri` crate are on different major/minor lines (e.g. 2.13.0 vs 2.12.2).
// Dependabot bumps the npm and cargo trees in separate PRs, so enforce the
// alignment here - `version check` gates the CI test job on every PR.
function readTauriMinor(name, spec) {
  const m = String(spec || "").match(/(\d+)\.(\d+)/);
  if (!m) throw new Error(`${name} has no parseable major.minor version: "${spec}"`);
  return `${m[1]}.${m[2]}`;
}

function checkTauriVersionAlignment() {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf-8"));
  const apiSpec =
    pkg.dependencies?.["@tauri-apps/api"] ?? pkg.devDependencies?.["@tauri-apps/api"];
  const cargo = fs.readFileSync(CARGO_TOML_PATH, "utf-8");
  const crateSpec = cargo.match(/^tauri\s*=\s*\{[^}]*\bversion\s*=\s*"([^"]+)"/m)?.[1];
  if (!apiSpec) {
    console.error("✗ @tauri-apps/api is missing from package.json");
    process.exit(1);
  }
  if (!crateSpec) {
    console.error("✗ Could not locate the tauri dependency version in src-tauri/Cargo.toml");
    process.exit(1);
  }
  const apiMinor = readTauriMinor("@tauri-apps/api", apiSpec);
  const crateMinor = readTauriMinor("tauri crate", crateSpec);
  if (apiMinor !== crateMinor) {
    console.error(
      `✗ Tauri version mismatch: tauri crate (${crateSpec}) vs @tauri-apps/api (${apiSpec}) — must share major.minor`,
    );
    process.exit(1);
  }
  console.log(`✓ Tauri npm/Rust packages aligned at ${apiMinor}`);
}

const action = process.argv[2] || "get";
const arg = process.argv[3];

try {
  if (action === "get") {
    const vers = readVersions();
    console.log(`HermOS Version: ${vers.packageJson || "unknown"}`);
    console.log(`- package.json:          ${vers.packageJson || "N/A"}`);
    console.log(`- package-lock.json:     ${vers.packageLock || "N/A"}`);
    console.log(`- src-tauri/tauri.conf:  ${vers.tauriConf || "N/A"}`);
    console.log(`- src-tauri/Cargo.toml:  ${vers.cargoToml || "N/A"}`);
    console.log(`- hermos-website:        ${vers.website || "N/A"}`);
  } else if (action === "check") {
    const vers = readVersions();
    // Compare semver-normalized (strip leading v / build metadata) so
    // "1.1.0" vs "v1.1.0" doesn't false-positive; real drift still fails.
    const norm = (v) => String(v || "").trim().replace(/^v/i, "").split("+")[0];
    const entries = Object.entries(vers).filter(([, v]) => Boolean(v));
    const unique = new Set(entries.map(([, v]) => norm(v)));
    if (unique.size > 1) {
      console.error("✗ Version mismatch detected across workspace files:");
      console.error(vers);
      process.exit(1);
    }
    if (entries.length === 0) {
      console.error("✗ No version found in any workspace file.");
      process.exit(1);
    }
    console.log(`✓ All project files are in lockstep at version v${norm(vers.packageJson)}`);
    checkTauriVersionAlignment();
  } else if (action === "sync") {
    const vers = readVersions();
    const target = vers.packageJson;
    if (!target) throw new Error("No version found in package.json");
    applyVersion(target);
  } else if (action === "bump") {
    const vers = readVersions();
    const current = vers.packageJson || "1.0.0";
    const bumpType = arg || "patch";
    const nextVersion = bumpSemver(current, bumpType);
    applyVersion(nextVersion);
  } else {
    console.error(`Unknown command: ${action}`);
    console.error("Usage: node scripts/version.mjs [get|check|sync|bump]");
    process.exit(1);
  }
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(1);
}
