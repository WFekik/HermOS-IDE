// Uploads all Tauri build artifacts (installers + updater latest.json + sigs)
// to a GitHub release for the given tag. Designed to run in CI (Azure Pipelines).
//
// Env:
//   GITHUB_TOKEN  - PAT with repo scope (set as a secret pipeline variable)
//   RELEASE_TAG   - e.g. v1.0.0 (Azure provides Build.SourceBranchName)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getReleaseBody } from "./release-notes.mjs";
import { createGitHubClient, isUnsetPipelineVariable } from "./lib/github-release-client.mjs";

const TOKEN = process.env.GITHUB_TOKEN;
const TAG = process.env.RELEASE_TAG;
const fullRepo = process.env.HERMOS_REPO || process.env.GITHUB_REPOSITORY || "WFekik/HermOS-IDE";
const [OWNER, REPO] = fullRepo.split("/");
const API = process.env.GITHUB_API_URL || "https://api.github.com";
const UPLOADS = process.env.GITHUB_UPLOADS_URL || "https://uploads.github.com";

if (!TOKEN || isUnsetPipelineVariable(TOKEN)) {
  console.error(
    "GITHUB_TOKEN is required. Set the GITHUB_TOKEN pipeline variable to a GitHub PAT with Contents: Read and write.",
  );
  process.exit(1);
}
if (!TAG) {
  console.error("RELEASE_TAG is required");
  process.exit(1);
}
if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(TAG)) {
  console.error(`Refusing to publish: RELEASE_TAG must look like vX.Y.Z (got ${JSON.stringify(TAG)}). Branch builds must not create releases.`);
  process.exit(1);
}
if (!OWNER || !REPO) {
  console.error(`Invalid repo ${JSON.stringify(fullRepo)} — expected OWNER/REPO.`);
  process.exit(1);
}

const github = createGitHubClient({ token: TOKEN, apiBase: API, uploadsBase: UPLOADS });
const identity = await github.preflight(fullRepo);
console.log(`[github] authenticated as ${identity.login} with write access to ${fullRepo}`);

async function getOrCreateRelease() {
  const { release, created } = await github.ensureRelease(fullRepo, {
    tag: TAG,
    name: `HermOS IDE ${TAG}`,
    body: getReleaseBody(TAG),
  });
  if (!created) {
    // Keep release body up to date with rich notes
    try {
      await github.patchRelease(fullRepo, release.id, {
        name: `HermOS IDE ${TAG}`,
        body: getReleaseBody(TAG),
      });
    } catch {
      /* best-effort body update */
    }
  }
  return release;
}

function collectBundleFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectBundleFiles(full, out);
    else out.push(full);
  }
  return out;
}

const MANIFEST_ONLY = process.argv.includes("--manifest-only");
const bundleDirs = [
  path.resolve("src-tauri/target/release/bundle"),
  path.resolve("src-tauri/target/universal-apple-darwin/release/bundle"),
];
const files = MANIFEST_ONLY ? [] : bundleDirs.flatMap((d) => collectBundleFiles(d));
if (!MANIFEST_ONLY && files.length === 0) {
  console.error(`No build artifacts found in ${bundleDirs.join(" or ")}`);
  process.exit(1);
}

const release = await getOrCreateRelease();

const uploadedFiles = [];
for (const file of files) {
  const name = path.basename(file);
  if (name.startsWith(".")) {
    console.log(`Skipping dotfile ${name}`);
    continue;
  }
  // Only upload final installers + updater artifacts, skip intermediate resources
  if (name === "HermOS.IDE.desktop" || name.endsWith(".desktop")) {
    console.log(`Skipping desktop file ${name}`);
    continue;
  }
  // Unsigned MSIX packages belong strictly to the Microsoft Store submission pipeline.
  if (name.toLowerCase().endsWith(".msix")) {
    console.log(`Skipping MSIX ${name} (published exclusively via Microsoft Store)`);
    continue;
  }
  const isRelevant =
    name.startsWith("HermOS") ||
    name === "latest.json" ||
    name.endsWith(".sig");
  if (!isRelevant) {
    console.log(`Skipping non-artifact ${name}`);
    continue;
  }
  const data = fs.readFileSync(file);
  await github.uploadAsset(fullRepo, release.id, name, data, "application/octet-stream");
  uploadedFiles.push(file);
  console.log(`Uploaded ${name} (${(data.length / 1024 / 1024).toFixed(2)} MB)`);
}

/**
 * First-download integrity: minisign .sig files cover auto-update, but a
 * fresh download needs hash verification against a tamper-evident manifest.
 * SHA256SUMS lists every uploaded bundle file (BSD-style `SHA256 (name) =
 * hex`); sbom.json is a direct-dependency manifest (npm + cargo, versions
 * pinned from lockfiles — not a full transitive SBOM, documented as such).
 */
async function uploadTextAsset(releaseId, name, content, contentType) {
  await github.uploadAsset(fullRepo, releaseId, name, Buffer.from(content, "utf-8"), contentType);
  console.log(`Uploaded ${name}`);
}

if (!MANIFEST_ONLY) {
  // Streamed hashing: bundle installers can exceed available RAM, so hash
  // chunk-by-chunk instead of readFileSync.
  const lines = [];
  const currentNames = new Set();
  for (const file of uploadedFiles) {
    const name = path.basename(file);
    if (name.startsWith(".")) continue;
    currentNames.add(name);
    const hash = await new Promise((resolve, reject) => {
      const h = crypto.createHash("sha256");
      const stream = fs.createReadStream(file);
      stream.on("data", (chunk) => h.update(chunk));
      stream.on("end", () => resolve(h.digest("hex")));
      stream.on("error", reject);
    });
    lines.push(`SHA256 (${name}) = ${hash}`);
  }
  // Merge with the existing manifest instead of replacing it: each platform
  // job runs this script against the same release, and a per-job replace
  // leaves the last job's manifest missing every other platform's files.
  // Only this job's own lines are swapped; other platforms' lines survive.
  const fresh = await github.getRelease(fullRepo, release.id);
  const existingSums = (fresh.assets || []).find((a) => a.name === "SHA256SUMS");
  if (existingSums?.id) {
    try {
      const prev = await github.fetchAsset(
        `${API}/repos/${OWNER}/${REPO}/releases/assets/${existingSums.id}`,
        { accept: "application/octet-stream", timeoutMs: 15_000 },
      );
      const prevLines = prev
        .split("\n")
        .filter((l) => l.trim().length > 0)
        .filter((l) => {
          const m = /^SHA256 \((.+)\) = /.exec(l);
          return !(m && currentNames.has(m[1]));
        });
      lines.push(...prevLines);
    } catch (e) {
      console.warn("Could not merge existing SHA256SUMS; publishing this job's lines only:", e.message);
    }
  }
  lines.sort();
  await uploadTextAsset(release.id, "SHA256SUMS", lines.join("\n") + "\n", "text/plain");
}

if (!MANIFEST_ONLY) {
  const sbom = { version: TAG, generatedAt: new Date().toISOString(), npm: {}, cargo: {} };
  try {
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf-8"));
    for (const scope of ["dependencies", "devDependencies"]) {
      for (const [dep, ver] of Object.entries(pkg[scope] ?? {})) {
        sbom.npm[`${scope}:${dep}`] = String(ver);
      }
    }
  } catch { /* manifest is best-effort */ }
  try {
    const lock = fs.readFileSync("src-tauri/Cargo.lock", "utf-8");
    for (const m of lock.matchAll(/\[\[package\]\]\r?\nname = "([^"]+)"\r?\nversion = "([^"]+)"/g)) {
      sbom.cargo[m[1]] = m[2];
    }
  } catch { /* manifest is best-effort */ }
  sbom.note = "Direct-dependency manifest (npm ranges from package.json, cargo pins from Cargo.lock). Not a full transitive CycloneDX SBOM — see THIRD-PARTY-NOTICE.md.";
  await uploadTextAsset(release.id, "sbom.json", JSON.stringify(sbom, null, 2) + "\n", "application/json");
}

/**
 * Map a Tauri bundle filename to its Tauri updater platform key(s).
 * Company-grade: arch-aware instead of assigning the same URL to both darwin
 * archs blindly. Universal binaries satisfy all darwin keys; arch-specific
 * bundles only satisfy their own arch.
 * Returns an array (empty = unrecognized, caller skips).
 */
function mapAssetToPlatforms(baseName) {
  const lower = baseName.toLowerCase();
  // Windows direct installers (MSIX is Store-only and never appears here).
  // Keep NSIS and MSI strictly isolated under their own platform keys;
  // `windows-x86_64` falls back to NSIS for older clients without a suffix.
  if (lower.endsWith("-setup.exe") || lower.endsWith(".nsis.zip")) {
    return ["windows-x86_64-nsis", "windows-x86_64"];
  }
  if (lower.endsWith(".msi") || lower.endsWith(".msi.zip")) {
    return ["windows-x86_64-msi"];
  }
  // macOS — detect arch explicitly
  const isDarwin =
    lower.includes("darwin") ||
    lower.includes(".app.tar.gz") ||
    lower.includes(".dmg") ||
    lower.includes("macos");
  if (isDarwin) {
    const isArm =
      lower.includes("aarch64") || lower.includes("arm64") || lower.includes("apple-silicon");
    const isX64 =
      lower.includes("x86_64") || lower.includes("x64") || lower.includes("intel");
    const isUniversal = lower.includes("universal");
    if (isUniversal) return ["darwin-x86_64", "darwin-aarch64", "darwin-universal"];
    if (isArm && !isX64) return ["darwin-aarch64"];
    if (isX64 && !isArm) return ["darwin-x86_64"];
    // Ambiguous darwin asset (no arch marker): do NOT guess both archs with
    // possibly-wrong binary. Record as universal only if the bundle itself is
    // marked universal; otherwise prefer explicit arch assets when present.
    // Fallback: assign to universal key so updater still finds *something*,
    // but never overwrite an existing arch-specific entry with an ambiguous one.
    return ["darwin-universal"];
  }
  // Linux
  if (lower.endsWith(".deb") || lower.endsWith(".appimage") || lower.endsWith(".rpm")) {
    return ["linux-x86_64"];
  }
  return [];
}

/**
 * Construct and upload/update latest.json with all signed release platforms.
 * Company-grade hardening:
 * - Authenticated `.sig` fetch (avoids rate-limit / private-repo failures).
 * - Arch-aware darwin mapping (no last-wins clobbering of x64 vs arm64).
 * - `.rpm` support.
 * - Fails CI loudly when no platforms found (silent broken updater is worse
 *   than a failed release job).
 * - Delete-then-upload is inherently non-atomic in the GitHub API; minimize
 *   the window by preparing content first, and throw on upload failure so the
 *   missing manifest is visible instead of silently continuing.
 */
async function updateLatestJson(releaseId) {
  const cleanVersion = TAG.replace(/^v/i, "");
  const latest = {
    version: cleanVersion,
    notes: `HermOS IDE ${TAG} release`,
    pub_date: new Date().toISOString(),
    platforms: {},
  };

  const refreshed = await github.getRelease(fullRepo, releaseId);
  const assets = refreshed.assets || [];

  // Seed from the existing manifest so sequential/overlapping publisher jobs
  // MERGE instead of clobbering: each job only sees the .sig assets uploaded
  // before it fetched the release list, and a from-scratch rebuild would
  // silently drop the other platform's updater entry.
  const priorLatest = assets.find((a) => a.name === "latest.json");
  if (priorLatest) {
    try {
      const prior = JSON.parse(
        await github.fetchAsset(priorLatest.browser_download_url, {
          accept: "application/octet-stream",
          timeoutMs: 15_000,
        }),
      );
      if (prior && typeof prior === "object" && prior.platforms && typeof prior.platforms === "object") {
        latest.platforms = { ...prior.platforms };
      }
    } catch (e) {
      console.warn("Could not read existing latest.json; proceeding without merge:", e.message);
    }
  }

  // Platforms this job actually publishes. Scoped per run so a re-run can
  // refresh its own entries while other platforms' seeded entries survive.
  const published = new Set();

  for (const asset of assets) {
    if (!asset.name.endsWith(".sig")) continue;

    const baseName = asset.name.slice(0, -4);
    const binaryAsset = assets.find((a) => a.name === baseName);
    if (!binaryAsset) continue;

    try {
      const signature = (
        await github.fetchAsset(asset.browser_download_url, {
          accept: "application/octet-stream",
          timeoutMs: 15_000,
        })
      ).trim();
      if (!signature) {
        console.warn(`Skipping ${asset.name}: empty signature`);
        continue;
      }
      const downloadUrl = binaryAsset.browser_download_url;
      for (const platform of mapAssetToPlatforms(baseName)) {
        const entry = { signature, url: downloadUrl };
        if (platform === "darwin-universal") {
          // Never overwrite an arch-specific entry published by THIS job with
          // an ambiguous universal fallback. Seeded entries from a prior run
          // are not a signal: a re-run must be able to replace its stale sigs.
          if (published.has("darwin-x86_64") || published.has("darwin-aarch64")) continue;
          latest.platforms["darwin-x86_64"] = entry;
          latest.platforms["darwin-aarch64"] = entry;
          published.add("darwin-x86_64");
          published.add("darwin-aarch64");
          continue;
        }
        // First asset this job maps to a platform wins (e.g. one of
        // deb/rpm/AppImage for linux-x86_64) — but a seeded entry from a
        // prior run is always replaced, never kept over the fresh signature.
        if (published.has(platform)) continue;
        latest.platforms[platform] = entry;
        published.add(platform);
      }
    } catch (e) {
      console.warn(`Could not read signature for ${asset.name}:`, e.message);
    }
  }

  if (Object.keys(latest.platforms).length === 0) {
    throw new Error(
      "updateLatestJson: no signed platforms found — refusing to publish an empty updater manifest (would break auto-update).",
    );
  }

  const latestJsonContent = JSON.stringify(latest, null, 2);
  await github.uploadAsset(
    fullRepo,
    releaseId,
    "latest.json",
    Buffer.from(latestJsonContent, "utf-8"),
    "application/json",
  );
  console.log("[updater] Published auto-updater manifest latest.json to release!");
}

// Platform jobs pass HERMOS_SKIP_UPDATER_MANIFEST=1 so a single final
// `--manifest-only` job builds latest.json once all .sig assets are uploaded,
// eliminating cross-job merge races.
if (!MANIFEST_ONLY && process.env.HERMOS_SKIP_UPDATER_MANIFEST === "1") {
  console.log(
    "[updater] HERMOS_SKIP_UPDATER_MANIFEST=1 — skipping latest.json (published by publish_manifest job).",
  );
} else {
  await updateLatestJson(release.id);
}

console.log(`\nRelease ready: https://github.com/${OWNER}/${REPO}/releases/tag/${TAG}`);
