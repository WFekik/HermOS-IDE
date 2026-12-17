import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * Never-log-secrets guard: no console.* / log::* call site may reference
 * credential VALUES (headers, keys, tokens). Path-only logging (e.g. the
 * key file path) is allowed. Scans TS sources + the Tauri entrypoint.
 */
const rootDir = path.resolve(__dirname, "..", "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "target") continue;
      walk(full, out);
    } else if (/\.(ts|tsx|rs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function walkScriptsMjs(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkScriptsMjs(full, out);
    } else if (/\.(mjs|cjs|js)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

// Matches a logging call on the SAME line as a secret-value reference.
const LOG_CALL = /(console\.(log|warn|error|debug|info)|log::(info|warn|error|debug))\(/;
const SECRET_VALUE = /(x-api-key|Authorization|ENCRYPTION_KEY|TAURI_SIGNING_PRIVATE_KEY|GITHUB_TOKEN|Bearer \$\{|apiKey\}|\.apiKey\b)/;
// scripts/ are CLI tools that legitimately name env vars in user guidance
// ("GITHUB_TOKEN is required"), so the bare-name heuristic would false-
// positive there. Instead flag only lines that could carry a VALUE: secret-
// name interpolation, a bare secret-name variable reference (name not wrapped
// in quotes/backticks), or credential member access.
const SECRET_VALUE_IN_SCRIPTS =
  /(\$\{[^}]*\b(?:GITHUB_TOKEN|TAURI_SIGNING_PRIVATE_KEY|ENCRYPTION_KEY|API_KEY|apiKey|SECRET|PASSWORD|TOKEN)\b[^}]*\})|(?<!["'`])\b(?:GITHUB_TOKEN|TAURI_SIGNING_PRIVATE_KEY|ENCRYPTION_KEY|API_KEY)\b(?! ["'`])|\.(?:headers|apiKey|token|secret|password)\b/i;

describe("never log credential values", () => {
  it("has no logging call site referencing secret values", () => {
    const violations: string[] = [];
    const scriptsRoot = path.join(rootDir, "scripts") + path.sep;
    for (const file of [
      ...walk(path.join(rootDir, "src")),
      ...walk(path.join(rootDir, "src-tauri", "src")),
      // Release tooling holds GITHUB_TOKEN/TAURI_SIGNING_PRIVATE_KEY in
      // headers — it must obey the same never-log-secrets rule (value-carrying
      // patterns only; scripts legitimately name env vars in guidance text).
      ...walkScriptsMjs(path.join(rootDir, "scripts")),
    ]) {
      // Test fixtures intentionally contain these strings — only scan prod code paths,
      // and skip the redaction regex itself (sanitize-content.ts defines the patterns).
      if (file.endsWith(".test.ts") || file.endsWith(".test.tsx")) continue;
      if (file.endsWith("sanitize-content.ts")) continue;
      const isScript = file.startsWith(scriptsRoot);
      const lines = fs.readFileSync(file, "utf-8").split("\n");
      lines.forEach((line, i) => {
        const secretRe = isScript ? SECRET_VALUE_IN_SCRIPTS : SECRET_VALUE;
        if (LOG_CALL.test(line) && secretRe.test(line)) {
          violations.push(`${path.relative(rootDir, file)}:${i + 1}: ${line.trim().slice(0, 160)}`);
        }
      });
    }
    expect(violations, `secret values must never appear in log calls:\n${violations.join("\n")}`).toEqual([]);
  });
});
