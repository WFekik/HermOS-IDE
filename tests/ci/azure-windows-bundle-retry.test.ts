import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const rootDir = path.resolve(__dirname, "..", "..");
const pipeline = fs.readFileSync(path.join(rootDir, "azure-pipelines.yml"), "utf8");

const windowsJob = pipeline.slice(
  pipeline.indexOf("  - job: windows"),
  pipeline.indexOf("  - job: macos"),
);
const retryStep = windowsJob.slice(
  windowsJob.indexOf("- script: |\n          for /l %%i in (1,1,5)"),
  windowsJob.indexOf('displayName: "Bundle Tauri Installers (Windows NSIS + MSI, with retry)"'),
);

describe("Azure Windows NSIS/MSI bundling", () => {
  it("builds the app once before bundling installers", () => {
    expect(windowsJob).toContain("npx tauri build --no-bundle -- --locked");
    expect(windowsJob).not.toContain("npx tauri build --bundles nsis,msi");
  });

  it("retries NSIS/MSI bundling to recover from transient tool download failures", () => {
    expect(retryStep).toContain("for /l %%i in (1,1,5) do (");
    expect(retryStep).toContain("call npx tauri bundle --bundles nsis,msi --verbose");
    expect(retryStep).toContain("if not errorlevel 1 exit /b 0");
    expect(retryStep).toContain("exit /b 1");
    expect(retryStep).toContain("ping -n 16 127.0.0.1 >nul");
    expect(retryStep).not.toContain("timeout /t");
  });
});
