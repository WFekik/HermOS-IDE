import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isPrismaQueryEngineFile,
  prismaQueryEngineNames,
  resolvePrismaEnginePlatforms,
  syncPrismaEnginesIntoClient,
} from "../../scripts/lib/prisma-engines.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

describe("Prisma engine provisioning for macOS universal builds", () => {
  it("expands darwin to both x86_64 and arm64 targets", () => {
    expect(resolvePrismaEnginePlatforms(["darwin"])).toEqual([
      "darwin",
      "darwin-arm64",
    ]);
    expect(resolvePrismaEnginePlatforms(["darwin", "darwin-arm64"])).toEqual([
      "darwin",
      "darwin-arm64",
    ]);
    expect(resolvePrismaEnginePlatforms(["darwin-x86_64"])).toEqual(["darwin"]);
    expect(resolvePrismaEnginePlatforms(["darwin-arm64"])).toEqual(["darwin-arm64"]);
  });

  it("maps Prisma platform names to CDN and local engine filenames", () => {
    expect(prismaQueryEngineNames("darwin")).toEqual({
      normalizedPlatform: "darwin",
      urlFileName: "libquery_engine.dylib.node",
      localName: "libquery_engine-darwin.dylib.node",
    });
    expect(prismaQueryEngineNames("darwin-arm64")).toEqual({
      normalizedPlatform: "darwin-arm64",
      urlFileName: "libquery_engine.dylib.node",
      localName: "libquery_engine-darwin-arm64.dylib.node",
    });
    expect(prismaQueryEngineNames("windows")).toEqual({
      normalizedPlatform: "windows",
      urlFileName: "query_engine.dll.node",
      localName: "query_engine-windows.dll.node",
    });
    expect(prismaQueryEngineNames("debian-openssl-3.0.x")).toEqual({
      normalizedPlatform: "debian-openssl-3.0.x",
      urlFileName: "libquery_engine.so.node",
      localName: "libquery_engine-debian-openssl-3.0.x.so.node",
    });
  });

  it("recognizes query engine files and ignores schema engines/temp files", () => {
    expect(isPrismaQueryEngineFile("libquery_engine-darwin-arm64.dylib.node")).toBe(true);
    expect(isPrismaQueryEngineFile("query_engine-windows.dll.node")).toBe(true);
    expect(isPrismaQueryEngineFile("schema-engine-darwin")).toBe(false);
    expect(isPrismaQueryEngineFile("libquery_engine-darwin.dylib.node.tmp123")).toBe(false);
  });

  it("syncs cross-arch engines into .prisma/client without overwriting host engine", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hermos-prisma-engines-"));
    try {
      const enginesDir = path.join(tmp, "engines");
      const clientDir = path.join(tmp, ".prisma", "client");
      fs.mkdirSync(enginesDir, { recursive: true });
      fs.mkdirSync(clientDir, { recursive: true });

      fs.writeFileSync(path.join(enginesDir, "libquery_engine-darwin.dylib.node"), "x64");
      fs.writeFileSync(path.join(enginesDir, "libquery_engine-darwin-arm64.dylib.node"), "arm64");
      fs.writeFileSync(path.join(enginesDir, "schema-engine-darwin"), "ignored");
      fs.writeFileSync(path.join(enginesDir, "libquery_engine-darwin.tmp1"), "ignored");
      fs.writeFileSync(path.join(clientDir, "libquery_engine-darwin.dylib.node"), "host");

      const copied = syncPrismaEnginesIntoClient(enginesDir, clientDir);
      expect(copied).toEqual(["libquery_engine-darwin-arm64.dylib.node"]);
      expect(
        fs.readFileSync(path.join(clientDir, "libquery_engine-darwin-arm64.dylib.node"), "utf8"),
      ).toBe("arm64");
      expect(
        fs.readFileSync(path.join(clientDir, "libquery_engine-darwin.dylib.node"), "utf8"),
      ).toBe("host");
      expect(fs.existsSync(path.join(clientDir, "schema-engine-darwin"))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("wires the provisioning and standalone build scripts to the helpers", () => {
    const ensureScript = fs.readFileSync(
      path.join(rootDir, "scripts", "ensure-extra-prisma-engines.mjs"),
      "utf8",
    );
    expect(ensureScript).toContain("resolvePrismaEnginePlatforms(requested)");

    const nextBuildScript = fs.readFileSync(
      path.join(rootDir, "scripts", "nextjs-build.mjs"),
      "utf8",
    );
    expect(nextBuildScript).toContain("syncPrismaEnginesIntoClient(enginesFrom, generatedTo)");
  });
});
