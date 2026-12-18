import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import { translateChainForPowerShell51, resolveCommandSafety } from "./workspace/commands";

describe("translateChainForPowerShell51", () => {
  it("rewrites top-level && chaining into guarded PowerShell statements", () => {
    const out = translateChainForPowerShell51("npm test && npm run build");
    expect(out).not.toContain("&&");
    expect(out).toContain("npm test");
    expect(out).toContain("$__hermosChainOk = $?");
    expect(out).toContain("if ($__hermosChainOk) {\nnpm run build");
  });

  it("rewrites top-level || chaining into a negated guard", () => {
    const out = translateChainForPowerShell51("npm test || npm run fallback");
    expect(out).not.toContain("||");
    expect(out).toContain("if (-not $__hermosChainOk) {\nnpm run fallback");
  });

  it("strips a trailing background & while preserving 2>&1 redirection", () => {
    expect(translateChainForPowerShell51("npx vite --port 8000 2>&1 &")).toBe("npx vite --port 8000 2>&1");
  });

  it("leaves quoted operators and quoted ampersands untouched", () => {
    expect(translateChainForPowerShell51('echo "a && b" && echo done')).toContain("echo \"a && b\"");
    expect(translateChainForPowerShell51('echo "a && b" && echo done')).not.toContain('"a && b" && echo');
    expect(translateChainForPowerShell51('echo "&"')).toBe('echo "&"');
  });

  it("keeps operators inside nested parentheses untouched", () => {
    expect(translateChainForPowerShell51("(Write-Output 1) && Write-Output 2")).toContain("(Write-Output 1)");
  });

  it("adapts the run_command path after safety strips a leading cd clause", () => {
    const safe = resolveCommandSafety("cd . && npx vite --port 8000 2>&1 &", process.cwd());
    expect(safe.ok).toBe(true);
    expect(safe.command).toBe("npx vite --port 8000 2>&1 &");
    expect(translateChainForPowerShell51(safe.command ?? "")).toBe("npx vite --port 8000 2>&1");
  });
});
