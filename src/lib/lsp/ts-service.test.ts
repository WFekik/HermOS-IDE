import fs from "fs/promises";
import fsSync from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearBuffer,
  disposeTsService,
  formatTsContent,
  getCompletions,
  getDefinition,
  getDiagnostics,
  getHover,
  getReferences,
  getRenameEdits,
  getSymbolsFromContent,
  notifyFileChanged,
  updateBuffer,
} from "./ts-service";

describe("ts-service embedded TypeScript LanguageService", () => {
  let wsRoot: string;

  beforeEach(async () => {
    wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-ts-lsp-"));
    await fs.writeFile(
      path.join(wsRoot, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
        },
        include: ["src/**/*"],
      }),
      "utf8",
    );
    await fs.mkdir(path.join(wsRoot, "src"), { recursive: true });
    await fs.writeFile(
      path.join(wsRoot, "src", "math.ts"),
      [
        "/** Adds two numbers. */",
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "export const PI = 3.14159;",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(wsRoot, "src", "index.ts"),
      [
        'import { add, PI } from "./math";',
        "export const total = add(1, 2) + PI;",
      ].join("\n"),
      "utf8",
    );
  });

  afterEach(async () => {
    disposeTsService(wsRoot);
    await fs.rm(wsRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("reports zero diagnostics on valid workspace files and detects dirty-buffer type errors", () => {
    const clean = getDiagnostics(wsRoot, "src/index.ts");
    expect(clean.diagnostics).toEqual([]);

    const dirtySource = [
      'import { add } from "./math";',
      'export const broken: number = add("not-a-number", 2);',
    ].join("\n");
    updateBuffer(wsRoot, "src/index.ts", dirtySource);

    const dirty = getDiagnostics(wsRoot, "src/index.ts");
    expect(dirty.diagnostics.length).toBeGreaterThanOrEqual(1);
    expect(dirty.diagnostics[0].severity).toBe("error");
    expect(dirty.diagnostics[0].source).toBe("ts");

    clearBuffer(wsRoot, "src/index.ts");
    const restored = getDiagnostics(wsRoot, "src/index.ts");
    expect(restored.diagnostics).toEqual([]);
  });

  it("provides hover, go-to-definition, find-references, completions, and rename edits", () => {
    const hover = getHover(wsRoot, "src/index.ts", 2, 22); // `add`
    expect(hover).not.toBeNull();
    expect(hover!.contents).toContain("add(a: number, b: number): number");
    expect(hover!.contents).toContain("Adds two numbers");

    const defs = getDefinition(wsRoot, "src/index.ts", 2, 22);
    expect(defs.length).toBeGreaterThanOrEqual(1);
    expect(defs[0].path).toBe("src/math.ts");
    expect(defs[0].line).toBe(2);

    const refs = getReferences(wsRoot, "src/math.ts", 2, 17);
    const refPaths = new Set(refs.map((r) => r.path));
    expect(refPaths.has("src/math.ts")).toBe(true);
    expect(refPaths.has("src/index.ts")).toBe(true);

    updateBuffer(
      wsRoot,
      "src/comp.ts",
      'const obj = { alphaCount: 1, betaLabel: "x" };\nobj.',
    );
    const comps = getCompletions(wsRoot, "src/comp.ts", 2, 5, ".");
    const labels = comps.items.map((i) => i.label);
    expect(labels).toContain("alphaCount");
    expect(labels).toContain("betaLabel");

    const renames = getRenameEdits(wsRoot, "src/math.ts", 2, 17, "sum");
    const renamedFiles = renames.map((r) => r.path);
    expect(renamedFiles).toContain("src/math.ts");
    expect(renamedFiles).toContain("src/index.ts");
  });

  it("refreshes diagnostics when disk files change via notifyFileChanged", async () => {
    expect(getDiagnostics(wsRoot, "src/index.ts").diagnostics).toEqual([]);
    await fs.writeFile(
      path.join(wsRoot, "src", "index.ts"),
      "export const bad: number = true;\n",
      "utf8",
    );
    notifyFileChanged(wsRoot, "src/index.ts", "change");
    const after = getDiagnostics(wsRoot, "src/index.ts");
    expect(after.diagnostics.length).toBeGreaterThanOrEqual(1);
  });

  it("extracts hierarchical symbols and formats TypeScript content", () => {
    const code = "export class Box<T>{ constructor(private v:T){} get(){return this.v} }";
    const tree = getSymbolsFromContent("box.ts", code);
    expect(tree).toHaveLength(1);
    expect(tree[0].name).toBe("Box");
    expect(tree[0].children?.map((c) => c.name)).toContain("get");

    const formatted = formatTsContent("box.ts", "const x=1+2;\nfunction f( a:number ){return a;}");
    expect(formatted).toContain("const x = 1 + 2;");
    expect(formatted).toContain("function f(a: number)");
  });

  it("rejects symlinked paths escaping workspaceRoot in ts-service", async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "hermos-ts-outside-"));
    const outsideFile = path.join(outsideDir, "secret.ts");
    const linkedFile = path.join(wsRoot, "linked-out", "secret.ts");
    let realpathSpy: ReturnType<typeof vi.spyOn> | null = null;
    try {
      await fs.writeFile(outsideFile, "export const secret: number = 'bad';\n", "utf8");
      try {
        await fs.symlink(
          outsideDir,
          path.join(wsRoot, "linked-out"),
          process.platform === "win32" ? "junction" : "dir",
        );
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") {
          await fs.mkdir(path.join(wsRoot, "linked-out"), { recursive: true });
          await fs.writeFile(linkedFile, "export const secret: number = 'bad';\n", "utf8");
          const origRealpath = fsSync.realpathSync;
          realpathSpy = vi.spyOn(fsSync, "realpathSync").mockImplementation(((p: fsSync.PathLike) => {
            if (path.resolve(String(p)) === path.resolve(linkedFile)) {
              return outsideFile;
            }
            return origRealpath(p);
          }) as typeof fsSync.realpathSync);
        } else {
          throw err;
        }
      }

      expect(updateBuffer(wsRoot, "linked-out/secret.ts", "export const x = 1;")).toBe(false);
      expect(getDiagnostics(wsRoot, "linked-out/secret.ts").diagnostics).toEqual([]);
      expect(getHover(wsRoot, "linked-out/secret.ts", 1, 1)).toBeNull();
    } finally {
      realpathSpy?.mockRestore();
      await fs.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
