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
  windowsJob.indexOf('- script: |\n          for /l %%i in (1,1,3)'),
  windowsJob.indexOf('displayName: "npm ci (with network retry)"'),
);

describe("Azure Windows npm ci retry step", () => {
  it("retries npm ci three times using call so the batch continues after npm.cmd", () => {
    expect(retryStep).toContain("for /l %%i in (1,1,3) do (");
    expect(retryStep).toContain("call npm ci --no-audit --no-fund");
    expect(retryStep).toContain("if not errorlevel 1 exit /b 0");
    expect(retryStep).toContain("exit /b 1");
  });

  it("waits without interactive timeout redirection", () => {
    expect(retryStep).not.toContain("timeout /t");
    expect(retryStep).not.toContain("goto");
    expect(retryStep).not.toContain("enabledelayedexpansion");
    expect(retryStep).toContain("ping -n 11 127.0.0.1 >nul");
  });
});
