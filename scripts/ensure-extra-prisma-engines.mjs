// Downloads additional Prisma query engines into node_modules/@prisma/engines.
// The npm package ships only the BUILD machine's engine; a universal macOS
// bundle needs BOTH darwin-arm64 and darwin-x86_64, so requesting `darwin`
// ensures both slices. `scripts/nextjs-build.mjs` then copies every engine
// present into the standalone `@prisma/engines` and `.prisma/client` trees.
//
// Usage: node scripts/ensure-extra-prisma-engines.mjs <platform> [...platforms]
//   e.g. node scripts/ensure-extra-prisma-engines.mjs darwin
//   (`darwin-x86_64` maps to `darwin`; passing `darwin` ensures both macOS arches)
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { fetchWithRetry } from "./lib/download-retry.mjs";
import {
  prismaQueryEngineNames,
  resolvePrismaEnginePlatforms,
} from "./lib/prisma-engines.mjs";

const requested = process.argv.slice(2);
if (requested.length === 0) {
  console.error(
    "usage: node scripts/ensure-extra-prisma-engines.mjs <platform> [...platforms] (e.g. darwin)",
  );
  process.exit(2);
}

const enginesDir = fileURLToPath(
  new URL("../node_modules/@prisma/engines", import.meta.url),
);
const versionPkg = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../node_modules/@prisma/engines-version/package.json", import.meta.url)),
    "utf8",
  ),
);
const hash = versionPkg.prisma?.enginesVersion ?? versionPkg.enginesVersion;
if (typeof hash !== "string" || !hash) {
  console.error("[prisma-engines] could not read enginesVersion from @prisma/engines-version");
  process.exit(1);
}

// URL naming per @prisma/get-platform getNodeAPIName(platform, "url") and
// @prisma/fetch-engine getDownloadUrl: file name is arch-agnostic, platform
// goes in the PATH, extension is always .gz on the CDN.
const base =
  process.env.PRISMA_BINARIES_MIRROR ||
  process.env.PRISMA_ENGINES_MIRROR ||
  "https://binaries.prisma.sh";

for (const platform of resolvePrismaEnginePlatforms(requested)) {
  const { normalizedPlatform, urlFileName, localName } = prismaQueryEngineNames(platform);
  const target = join(enginesDir, localName);
  if (existsSync(target)) {
    console.log(`[prisma-engines] ${localName} already present`);
    continue;
  }

  const url = `${base}/all_commits/${hash}/${normalizedPlatform}/${urlFileName}.gz`;
  console.log(`[prisma-engines] downloading ${url}`);
  // Retried: a transient DNS/TLS fault on the agent must not fail the build.
  const resp = await fetchWithRetry(url, {
    label: localName,
    log: (message) => console.log(message),
  });
  const gzBuf = Buffer.from(await resp.arrayBuffer());
  const buf = gunzipSync(gzBuf);
  writeFileSync(target, buf);
  console.log(`[prisma-engines] saved ${localName} (${buf.length} bytes)`);
}
