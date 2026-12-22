// Shared helpers for provisioning and bundling Prisma query engines for the
// platforms a release targets (notably universal macOS arm64 + x86_64).

import { cpSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DARWIN_UNIVERSAL_PLATFORMS = ["darwin", "darwin-arm64"];

export function normalizePrismaEnginePlatform(platform) {
  return platform === "darwin-x86_64" ? "darwin" : platform;
}

/**
 * Prisma calls the x86_64 macOS target "darwin" and the arm64 target
 * "darwin-arm64". A universal macOS bundle needs both; expand "darwin" to the
 * full macOS target set so CI does not depend on the runner architecture.
 */
export function resolvePrismaEnginePlatforms(args) {
  const platforms = new Set();
  for (const raw of args) {
    if (!raw) continue;
    if (raw === "darwin") {
      for (const entry of DARWIN_UNIVERSAL_PLATFORMS) platforms.add(entry);
    } else {
      platforms.add(normalizePrismaEnginePlatform(raw));
    }
  }
  return [...platforms];
}

export function prismaQueryEngineNames(platform) {
  const normalizedPlatform = normalizePrismaEnginePlatform(platform);
  if (normalizedPlatform.startsWith("windows")) {
    return {
      normalizedPlatform,
      urlFileName: "query_engine.dll.node",
      localName: `query_engine-${normalizedPlatform}.dll.node`,
    };
  }
  if (normalizedPlatform.startsWith("darwin")) {
    return {
      normalizedPlatform,
      urlFileName: "libquery_engine.dylib.node",
      localName: `libquery_engine-${normalizedPlatform}.dylib.node`,
    };
  }
  return {
    normalizedPlatform,
    urlFileName: "libquery_engine.so.node",
    localName: `libquery_engine-${normalizedPlatform}.so.node`,
  };
}

export function isPrismaQueryEngineFile(name) {
  return /^(?:lib)?query_engine-/.test(name) && !/\.tmp\d*$/.test(name);
}

/**
 * Copy every query engine fetched into node_modules/@prisma/engines into the
 * generated client directory. Prisma Client searches `.prisma/client` at
 * runtime, not `@prisma/engines`, so cross-arch engines must land there too.
 */
export function syncPrismaEnginesIntoClient(enginesDir, clientDir) {
  if (!existsSync(enginesDir) || !existsSync(clientDir)) return [];
  const copied = [];
  for (const name of readdirSync(enginesDir)) {
    if (!isPrismaQueryEngineFile(name)) continue;
    const target = join(clientDir, name);
    if (existsSync(target)) continue;
    cpSync(join(enginesDir, name), target);
    copied.push(name);
  }
  return copied;
}
