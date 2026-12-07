import { NextRequest } from "next/server";
import { getAppInfo, isNewerVersion, parseSemver } from "@/lib/version";
import { ok, apiError, enforceLoopbackRequest, withErrorHandler } from "@/app/api/_lib/helpers";
import { withRateLimit } from "@/lib/rate-limit";
import { MSSTORE_PRODUCT_ID, MSSTORE_URL } from "@/lib/store-links";

export const dynamic = "force-dynamic";

const STOREEDGE_PRODUCT_URL = `https://storeedgefd.dsx.mp.microsoft.com/v9.0/products/${MSSTORE_PRODUCT_ID}?market=US&locale=en-us`;
const DISPLAYCATALOG_PRODUCT_URL = `https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds=${MSSTORE_PRODUCT_ID}&market=US&languages=en-us&fieldsTemplate=Details`;

interface GitHubReleaseDTO {
  tag_name?: string;
  name?: string;
  body?: string;
  published_at?: string;
  html_url?: string;
}

interface ParsedStoreVersion {
  version: string;
  title?: string;
  releaseNotes?: string;
  publishedAt?: string;
}

function normalizeMsixVersion(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^v/i, "");
  const match = trimmed.match(/^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:[-+][0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const rev = match[4] !== undefined ? Number(match[4]) : 0;
  if ([major, minor, patch, rev].some((n) => !Number.isFinite(n))) return null;
  return rev > 0 ? `${major}.${minor}.${patch}.${rev}` : `${major}.${minor}.${patch}`;
}

function extractVersionFromMoniker(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const match = raw.match(/_(\d+\.\d+\.\d+(?:\.\d+)?)_/);
  return match ? normalizeMsixVersion(match[1]) : null;
}

function toFourPartTuple(v: string): [number, number, number, number] | null {
  const clean = v.trim().replace(/^v/i, "");
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 0];
}

function isNewerStoreVersion(currentVersion: string, candidateVersion: string): boolean {
  const cTuple = toFourPartTuple(currentVersion);
  const sTuple = toFourPartTuple(candidateVersion);
  if (cTuple && sTuple) {
    for (let i = 0; i < 4; i++) {
      if (sTuple[i] !== cTuple[i]) return sTuple[i] > cTuple[i];
    }
    return false;
  }
  const sNormalized = normalizeMsixVersion(candidateVersion);
  if (!sNormalized) return false;
  const sSemver = parseSemver(sNormalized.split(".").slice(0, 3).join("."));
  if (!sSemver) return false;
  return isNewerVersion(currentVersion, `${sSemver.major}.${sSemver.minor}.${sSemver.patch}`);
}

function isCompatibleArchitecture(pkg: Record<string, unknown>): boolean {
  const rawArch = pkg.Architecture ?? pkg.Architectures;
  if (!rawArch) return true;
  const arches = Array.isArray(rawArch) ? rawArch.map(String) : [String(rawArch)];
  if (arches.length === 0) return true;
  const targetPattern = process.arch === "arm64" ? /^(arm64|neutral)$/i : /^(x64|neutral)$/i;
  return arches.some((a) => targetPattern.test(a.trim()));
}

function tryParseJson(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* ignore malformed JSON string */
    }
  }
  return null;
}

function collectPackageVersions(node: unknown, out: string[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectPackageVersions(item, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (!isCompatibleArchitecture(obj)) return;

  for (const field of ["PackageVersion", "Version"]) {
    const v = normalizeMsixVersion(obj[field]);
    if (v) out.push(v);
  }
  for (const monikerField of ["PackageFullName", "PackageMoniker"]) {
    const v = extractVersionFromMoniker(obj[monikerField]);
    if (v) out.push(v);
  }

  const fulfillment = tryParseJson(obj.FulfillmentData);
  if (fulfillment) {
    collectPackageVersions(fulfillment, out);
  }

  for (const nestedKey of ["Packages", "Skus", "DisplaySkuAvailabilities", "Sku", "Properties"]) {
    if (obj[nestedKey] !== undefined) {
      collectPackageVersions(obj[nestedKey], out);
    }
  }
}

function extractMsStoreVersion(payload: unknown): ParsedStoreVersion | null {
  if (!payload || typeof payload !== "object") return null;
  const root = payload as Record<string, unknown>;
  const candidates: string[] = [];

  // StoreEdgeFD v9 shape (`Payload`) and DisplayCatalog v7 shape (`Products`)
  const productRoot =
    (root.Payload && typeof root.Payload === "object" ? (root.Payload as Record<string, unknown>) : null) ??
    (Array.isArray(root.Products) && root.Products[0] && typeof root.Products[0] === "object"
      ? (root.Products[0] as Record<string, unknown>)
      : null) ??
    root;

  collectPackageVersions(productRoot, candidates);
  if (candidates.length === 0) return null;

  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    if (isNewerStoreVersion(best, candidates[i])) {
      best = candidates[i];
    }
  }

  const localized =
    Array.isArray(productRoot.LocalizedProperties) &&
    productRoot.LocalizedProperties[0] &&
    typeof productRoot.LocalizedProperties[0] === "object"
      ? (productRoot.LocalizedProperties[0] as Record<string, unknown>)
      : null;

  const title =
    (typeof productRoot.Title === "string" && productRoot.Title) ||
    (typeof localized?.ProductTitle === "string" && localized.ProductTitle) ||
    undefined;
  const releaseNotes =
    (typeof productRoot.WhatsNew === "string" && productRoot.WhatsNew.trim()) ||
    (typeof productRoot.WhatIsNew === "string" && productRoot.WhatIsNew.trim()) ||
    (typeof productRoot.ReleaseNotes === "string" && productRoot.ReleaseNotes.trim()) ||
    (typeof localized?.WhatsNew === "string" && localized.WhatsNew.trim()) ||
    (typeof localized?.WhatIsNew === "string" && localized.WhatIsNew.trim()) ||
    (typeof localized?.ReleaseNotes === "string" && localized.ReleaseNotes.trim()) ||
    (typeof productRoot.ShortDescription === "string" && productRoot.ShortDescription.trim()) ||
    (typeof localized?.ShortDescription === "string" && localized.ShortDescription.trim()) ||
    undefined;
  const publishedAt =
    (typeof productRoot.LastModifiedDate === "string" && productRoot.LastModifiedDate) ||
    undefined;

  return { version: best, title, releaseNotes, publishedAt };
}

async function fetchStoreCatalogVersion(url: string): Promise<ParsedStoreVersion | null> {
  try {
    const res = await fetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "hermos-ide",
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    return extractMsStoreVersion(data);
  } catch {
    return null;
  }
}

/**
 * GET /api/version
 * Returns comprehensive HermOS version, channel, build metadata, and update status.
 * Rate-limited at 30 req/min/IP.
 */
export const GET = withErrorHandler(async (req: NextRequest) => {
  const blocked = enforceLoopbackRequest(req);
  if (blocked) return blocked;

  const limited = await withRateLimit(req, "version-check", {
    capacity: 30,
    refillPerSec: 30 / 60,
  });
  if (limited) return limited;

  const appInfo = getAppInfo();
  const checkRemote = req.nextUrl.searchParams.get("checkRemote") === "true";
  const source = req.nextUrl.searchParams.get("source");

  let updateInfo = null;

  if (checkRemote) {
    if (source === "msstore") {
      // Windows Store builds must only report updates published in Microsoft
      // Store — never fall back to GitHub Releases before Store certification.
      const storeInfo =
        (await fetchStoreCatalogVersion(STOREEDGE_PRODUCT_URL)) ??
        (await fetchStoreCatalogVersion(DISPLAYCATALOG_PRODUCT_URL));

      if (!storeInfo) {
        // An outage must never masquerade as "up-to-date": the client retries
        // 5xx and then surfaces a failed check with a Store fallback.
        return apiError("Microsoft Store catalog is unavailable.", 503, {
          code: "STORE_CATALOG_UNAVAILABLE",
        });
      }

      updateInfo = {
        latestVersion: storeInfo.version,
        hasUpdate: isNewerStoreVersion(appInfo.version, storeInfo.version),
        releaseName: storeInfo.title
          ? `${storeInfo.title} v${storeInfo.version}`
          : `v${storeInfo.version}`,
        releaseNotes: storeInfo.releaseNotes || "",
        publishedAt: storeInfo.publishedAt,
        releaseUrl: MSSTORE_URL,
        source: "msstore",
      };
    } else {
      try {
        const res = await fetch(`${appInfo.releasesApiUrl}/latest`, {
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "hermos-ide",
          },
          signal: AbortSignal.timeout(6000),
        });

        if (res.ok) {
          const release = (await res.json()) as GitHubReleaseDTO;
          const latestTag = release.tag_name || "";
          const cleanLatest = latestTag.replace(/^v/i, "");
          const hasUpdate = isNewerVersion(appInfo.version, cleanLatest);

          updateInfo = {
            latestVersion: cleanLatest,
            hasUpdate,
            releaseName: release.name || latestTag,
            releaseNotes: release.body || "",
            publishedAt: release.published_at,
            releaseUrl: release.html_url || `${appInfo.releasesUrl}/latest`,
          };
        }
      } catch {
        // Offline or release feed unreachable — return standard appInfo without blocking
      }
    }
  }

  return ok({
    ...appInfo,
    update: updateInfo,
  });
});
