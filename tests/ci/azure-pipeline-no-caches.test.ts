import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const rootDir = path.resolve(__dirname, "..", "..");
const pipeline = fs.readFileSync(path.join(rootDir, "azure-pipelines.yml"), "utf8");

describe("Azure Pipelines build performance", () => {
  it("does not run Cache@2 tasks that slow down hosted jobs", () => {
    expect(pipeline).not.toContain("Cache@2");
    expect(pipeline).not.toContain("Cache Cargo target");
    expect(pipeline).not.toContain("Cache npm");
  });

  it("still provisions dependencies and sidecars on every platform", () => {
    expect(pipeline).toContain("npm ci --no-audit --no-fund");
    expect(pipeline).toContain("node scripts/provision-node-sidecar.mjs");
    expect(pipeline).toContain("cargo check --locked --manifest-path src-tauri/Cargo.toml");
  });
});
