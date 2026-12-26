import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const rootDir = path.resolve(__dirname, "..", "..");
const pipeline = fs.readFileSync(path.join(rootDir, "azure-pipelines.yml"), "utf8");

const macosJob = pipeline.slice(
  pipeline.indexOf("  - job: macos"),
  pipeline.indexOf("  - job: linux"),
);
const retryStep = macosJob.slice(
  macosJob.indexOf("- script: |\n          for i in 1 2 3; do\n            if npx tauri bundle"),
  macosJob.indexOf('displayName: "Bundle DMG (macOS universal, with retry)"'),
);

describe("Azure macOS DMG bundling", () => {
  it("builds the app once before bundling DMG", () => {
    expect(macosJob).toContain(
      "npx tauri build --target universal-apple-darwin --bundles app -- --locked",
    );
    expect(macosJob).not.toContain("--bundles app,dmg");
  });

  it("retries DMG bundling and cleans up stale mounted images between attempts", () => {
    expect(retryStep).toContain("for i in 1 2 3; do");
    expect(retryStep).toContain(
      "npx tauri bundle --target universal-apple-darwin --bundles dmg --verbose",
    );
    expect(retryStep).toContain("exit 0");
    expect(retryStep).toContain("exit 1");
    expect(retryStep).toContain("hdiutil detach -force");
    expect(retryStep).toContain("sleep 5");
  });
});
