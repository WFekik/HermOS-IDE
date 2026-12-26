import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const repoRoot = path.resolve(__dirname, "../..");

function runVersionCheck(cwd: string) {
  return spawnSync(process.execPath, [path.join(cwd, "scripts", "version.mjs"), "check"], {
    cwd,
    encoding: "utf8",
  });
}

function writeFixtureWorkspace(apiSpec: string, crateSpec: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermos-tauri-align-"));
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src-tauri"), { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, "scripts", "version.mjs"),
    path.join(dir, "scripts", "version.mjs"),
  );
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ version: "1.7.0", dependencies: { "@tauri-apps/api": apiSpec } }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, "package-lock.json"),
    JSON.stringify({ version: "1.7.0", packages: { "": { version: "1.7.0" } } }, null, 2),
  );
  fs.writeFileSync(path.join(dir, "src-tauri", "tauri.conf.json"), JSON.stringify({ version: "1.7.0" }));
  fs.writeFileSync(
    path.join(dir, "src-tauri", "Cargo.toml"),
    `[package]\nname = "app"\nversion = "1.7.0"\n\n[dependencies]\ntauri = { version = "${crateSpec}", features = ["unstable"] }\n`,
  );
  fs.writeFileSync(
    path.join(dir, "src-tauri", "Cargo.lock"),
    `version = 4\n\n[[package]]\nname = "app"\nversion = "1.7.0"\n`,
  );
  return dir;
}

describe("Tauri npm/Rust version alignment", () => {
  it("passes on the repository's current dependency set", () => {
    const result = runVersionCheck(repoRoot);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Tauri npm/Rust packages aligned at");
  });

  it("fails when @tauri-apps/api drifts to a different minor than the tauri crate", () => {
    const dir = writeFixtureWorkspace("~2.13.0", "~2.12.2");
    try {
      const result = runVersionCheck(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Tauri version mismatch");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts patch differences within the same minor", () => {
    const dir = writeFixtureWorkspace("~2.12.5", "~2.12.2");
    try {
      const result = runVersionCheck(dir);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("aligned at 2.12");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
