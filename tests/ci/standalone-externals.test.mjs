import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertHashedExternalsResolvable,
  collectHashedExternalRequires,
  materializeHashedExternals,
  packageNameForAlias,
} from "../../scripts/standalone-externals.mjs";
import { prepareStagingDirectory } from "../../scripts/pack-msix.mjs";

const TYPE_ALIAS = "typescript-279735412610ef8d";
const PRISMA_ALIAS = "@prisma/client-2c3a283f134fdcb6";
const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const tempDirs = [];

function createStandalone() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hermos-externals-"));
  tempDirs.push(root);
  const standalone = path.join(root, "standalone");

  fs.mkdirSync(path.join(standalone, ".next-build", "server", "chunks"), {
    recursive: true,
  });
  const tsDir = path.join(standalone, "node_modules", "typescript");
  fs.mkdirSync(path.join(tsDir, "lib"), { recursive: true });
  fs.writeFileSync(
    path.join(tsDir, "package.json"),
    JSON.stringify({ name: "typescript", main: "./lib/typescript.js" }),
  );
  fs.writeFileSync(
    path.join(tsDir, "lib", "typescript.js"),
    "module.exports = { version: '5.9.3' };",
  );

  return standalone;
}

function writeChunk(standalone, requires) {
  fs.writeFileSync(
    path.join(standalone, ".next-build", "server", "chunks", "server.js"),
    `${requires.map((name) => `require("${name}")`).join("\n")}\n`,
  );
}

function aliasPath(standalone, name = TYPE_ALIAS) {
  return path.join(standalone, ".next-build", "node_modules", name);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("standalone hashed external aliases", () => {
  it("collects mangled requires and derives scoped package names", () => {
    const standalone = createStandalone();
    writeChunk(standalone, [TYPE_ALIAS, PRISMA_ALIAS, "node:fs", "@scope/plain"]);

    expect(collectHashedExternalRequires(standalone)).toEqual([
      PRISMA_ALIAS,
      TYPE_ALIAS,
    ]);
    expect(packageNameForAlias(TYPE_ALIAS)).toBe("typescript");
    expect(packageNameForAlias(PRISMA_ALIAS)).toBe("@prisma/client");
  });

  it("creates a missing alias from the standalone node_modules", () => {
    const standalone = createStandalone();
    writeChunk(standalone, [TYPE_ALIAS]);

    const result = materializeHashedExternals({
      standaloneDir: standalone,
      log: () => {},
    });

    const alias = aliasPath(standalone);
    expect(result.referenced).toEqual([TYPE_ALIAS]);
    expect(result.materialized).toEqual([TYPE_ALIAS]);
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(alias, "lib", "typescript.js"))).toBe(true);
    expect(collectHashedExternalRequires(standalone)).toEqual([TYPE_ALIAS]);
  });

  it("replaces a junction with real files without deleting the target", () => {
    const standalone = createStandalone();
    writeChunk(standalone, [TYPE_ALIAS]);
    const target = path.join(standalone, "node_modules", "typescript");
    const alias = aliasPath(standalone);
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);

    materializeHashedExternals({ standaloneDir: standalone, log: () => {} });

    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(alias, "package.json"))).toBe(true);
    expect(fs.existsSync(path.join(target, "lib", "typescript.js"))).toBe(true);
  });

  it("keeps a real alias in the top-level node_modules (prisma redirect)", () => {
    const standalone = createStandalone();
    writeChunk(standalone, [PRISMA_ALIAS]);
    const prismaDir = path.join(standalone, "node_modules", "@prisma", "client");
    fs.mkdirSync(prismaDir, { recursive: true });
    fs.writeFileSync(
      path.join(prismaDir, "package.json"),
      JSON.stringify({ name: "@prisma/client", main: "./index.js" }),
    );
    fs.writeFileSync(path.join(prismaDir, "index.js"), "module.exports = {};");
    const redirect = path.join(
      standalone,
      "node_modules",
      "@prisma",
      "client-2c3a283f134fdcb6",
    );
    fs.mkdirSync(redirect, { recursive: true });
    fs.writeFileSync(
      path.join(redirect, "package.json"),
      JSON.stringify({
        name: PRISMA_ALIAS,
        private: true,
        main: "../client/index.js",
      }),
    );

    const result = materializeHashedExternals({
      standaloneDir: standalone,
      log: () => {},
    });

    expect(result.materialized).toEqual([]);
    expect(fs.existsSync(redirect)).toBe(true);
  });

  it("stages junction aliases as real files for MakeAppx", () => {
    const standalone = createStandalone();
    writeChunk(standalone, [TYPE_ALIAS]);
    const alias = aliasPath(standalone);
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.symlinkSync(
      path.join(standalone, "node_modules", "typescript"),
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );

    const root = path.dirname(standalone);
    const appExe = path.join(root, "app.exe");
    const nodeExe = path.join(root, "node.exe");
    fs.writeFileSync(appExe, "app");
    fs.writeFileSync(nodeExe, "node");
    const staging = path.join(root, "staging");

    prepareStagingDirectory(staging, {
      appExe,
      nodeCandidates: [nodeExe],
      standalone,
    });

    const stagedAlias = path.join(
      staging,
      "_up_",
      ".next-build",
      "standalone",
      ".next-build",
      "node_modules",
      TYPE_ALIAS,
    );
    expect(fs.lstatSync(stagedAlias).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(stagedAlias, "lib", "typescript.js"))).toBe(
      true,
    );
  });

  it("is wired into the production build and MSIX staging", () => {
    const nextBuild = fs.readFileSync(
      path.join(rootDir, "scripts", "nextjs-build.mjs"),
      "utf8",
    );
    const packMsix = fs.readFileSync(
      path.join(rootDir, "scripts", "pack-msix.mjs"),
      "utf8",
    );

    expect(nextBuild).toContain("materializeHashedExternals(");
    expect(packMsix).toContain("materializeHashedExternals(");
    expect(packMsix).toContain("dereference: true");
  });

  it("refuses to ship a reparse point or a missing alias", () => {
    const standalone = createStandalone();
    writeChunk(standalone, [TYPE_ALIAS]);
    expect(() => assertHashedExternalsResolvable({ standaloneDir: standalone })).toThrow(
      /no alias directory/,
    );

    const alias = aliasPath(standalone);
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.symlinkSync(
      path.join(standalone, "node_modules", "typescript"),
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(() => assertHashedExternalsResolvable({ standaloneDir: standalone })).toThrow(
      /reparse point/,
    );
  });
});
