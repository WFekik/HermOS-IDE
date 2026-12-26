// Resilient GitHub Releases client used by scripts/release-to-github.mjs.
//
// Centralizes the failure modes that previously broke release publishing:
// - dead/expired PATs or exhausted rate limits (401/403): reported with the
//   exact credential name to rotate instead of raw API JSON;
// - transient network/5xx/429 faults: retried with exponential backoff;
// - release-creation and asset-upload races when several CI jobs publish to
//   the same release concurrently (422 already_exists): resolved by re-fetching
//   the release / deleting the conflicting asset and retrying.
import { backoffDelayMs } from "./download-retry.mjs";

const RETRYABLE_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const DEFAULT_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 2_000;
const DEFAULT_MAX_DELAY_MS = 30_000;
const GITHUB_API_VERSION = "2022-11-28";

/** True when Azure failed to substitute a pipeline variable, leaking "$(NAME)". */
export function isUnsetPipelineVariable(value) {
  return typeof value === "string" && /^\$\([^)]+\)$/.test(value.trim());
}

export class GitHubApiError extends Error {
  constructor({ method, url, status, body, headers, message }) {
    super(message ?? `${method} ${url} -> ${status}: ${String(body ?? "").slice(0, 500)}`);
    this.name = "GitHubApiError";
    this.method = method;
    this.url = url;
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

export function isRateLimitResponse(status, headers, body) {
  if (status === 429) return true;
  if (status !== 403) return false;
  const remaining = headers?.get?.("x-ratelimit-remaining");
  if (remaining === "0") return true;
  return /rate limit|abuse detection/i.test(String(body ?? ""));
}

/** Epoch milliseconds when the rate-limit window resets, or null if unknown. */
export function rateLimitResetMs(headers) {
  const retryAfter = headers?.get?.("retry-after");
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs)) return Date.now() + secs * 1000;
  }
  const reset = headers?.get?.("x-ratelimit-reset");
  if (reset) {
    const secs = Number(reset);
    if (Number.isFinite(secs)) return secs * 1000;
  }
  return null;
}

/**
 * Human diagnosis naming the exact pipeline variable to rotate. Returns null
 * for failures that are not credential-related.
 */
export function describeCredentialFailure(status, headers, body) {
  if (status === 401) {
    return (
      "GITHUB_TOKEN is invalid or has expired (401 Bad credentials). " +
      "Replace the GITHUB_TOKEN pipeline variable with a valid PAT that has " +
      "Contents: Read and write on this repository."
    );
  }
  if (isRateLimitResponse(status, headers, body)) {
    const resetAt = rateLimitResetMs(headers);
    const resetText = resetAt ? `; window resets at ${new Date(resetAt).toISOString()}` : "";
    return (
      `GITHUB_TOKEN rate limit exhausted (${status}${resetText}). ` +
      "Wait for the reset or replace the GITHUB_TOKEN pipeline variable with a " +
      "fresh PAT (higher/separate rate-limit bucket)."
    );
  }
  if (status === 403) {
    return (
      "GITHUB_TOKEN is authenticated but not authorized (403). It needs " +
      "Contents: Read and write on this repository — replace the GITHUB_TOKEN " +
      "pipeline variable with a PAT that has `repo` / Contents: Read and write."
    );
  }
  return null;
}

/**
 * Create a GitHub API client bound to `token`.
 *
 * `fetchImpl`, `sleep`, `now` and delay knobs are injectable for tests.
 */
export function createGitHubClient({
  token,
  apiBase = "https://api.github.com",
  uploadsBase = "https://uploads.github.com",
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
  attempts = DEFAULT_ATTEMPTS,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  now = () => Date.now(),
}) {
  const baseHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "User-Agent": "hermos-release",
  };

  function makeError(method, url, status, body, headers) {
    const credentialMessage = describeCredentialFailure(status, headers, body);
    return new GitHubApiError({
      method,
      url,
      status,
      body,
      headers,
      message: credentialMessage
        ? `${method} ${url} -> ${status}: ${credentialMessage} (${String(body ?? "").slice(0, 300)})`
        : undefined,
    });
  }

  function retryDelay(attempt, headers) {
    const resetAt = rateLimitResetMs(headers);
    if (resetAt) {
      const wait = resetAt - now();
      if (wait > 0) return Math.min(Math.max(wait, 1_000), maxDelayMs);
    }
    return backoffDelayMs(attempt, baseDelayMs, maxDelayMs);
  }

  /**
   * Low-level request with transient retry. Returns { status, headers, text, json }.
   * `allowStatuses` lets callers treat expected statuses (404, 422) as data
   * instead of throwing.
   */
  async function request(method, urlOrPath, options = {}) {
    const {
      body,
      contentType,
      headers: extraHeaders = {},
      allowStatuses = [],
      accept,
      timeoutMs,
    } = options;
    const url = /^https?:\/\//.test(urlOrPath) ? urlOrPath : `${apiBase}${urlOrPath}`;
    const headers = {
      ...baseHeaders,
      ...(contentType ? { "Content-Type": contentType } : {}),
      ...(accept ? { Accept: accept } : {}),
      ...extraHeaders,
    };
    const payload =
      body === undefined || body === null
        ? undefined
        : typeof body === "string" || Buffer.isBuffer(body)
          ? body
          : JSON.stringify(body);

    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let res;
      try {
        const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
        res = await fetchImpl(url, { method, headers, body: payload, signal });
      } catch (err) {
        lastError = new GitHubApiError({
          method,
          url,
          status: 0,
          body: String(err?.message ?? err),
          message: `${method} ${url} network error: ${err?.message ?? err}`,
        });
        if (attempt < attempts) {
          const delay = backoffDelayMs(attempt, baseDelayMs, maxDelayMs);
          log(`[github] ${method} ${url} network error (attempt ${attempt}/${attempts}), retrying in ${delay}ms`);
          await sleep(delay);
          continue;
        }
        throw lastError;
      }

      const text = await res.text();
      if (res.ok || allowStatuses.includes(res.status)) {
        let json = null;
        if (text) {
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
        }
        return { status: res.status, headers: res.headers, text, json };
      }

      const rateLimited = isRateLimitResponse(res.status, res.headers, text);
      const transient = RETRYABLE_HTTP_STATUS.has(res.status) || (rateLimited && res.status === 429);
      lastError = makeError(method, url, res.status, text, res.headers);
      if (transient && attempt < attempts) {
        const delay = retryDelay(attempt, res.headers);
        log(
          `[github] ${method} ${url} transient ${res.status} (attempt ${attempt}/${attempts}), retrying in ${delay}ms`,
        );
        await sleep(delay);
        continue;
      }
      throw lastError;
    }
    throw lastError;
  }

  async function json(method, path, options) {
    const res = await request(method, path, options);
    return res.json;
  }

  /**
   * Verify the token before any work: identity, repo access and write
   * permission. Throws GitHubApiError carrying the credential diagnosis.
   */
  async function preflight(repoSlug) {
    const userRes = await request("GET", "/user", { allowStatuses: [] });
    const login = userRes.json?.login ?? "<unknown>";
    const scopes = userRes.headers?.get?.("x-oauth-scopes");
    const info = { login, scopes: scopes ?? null, repo: repoSlug ?? null };

    if (repoSlug) {
      const repoRes = await request("GET", `/repos/${repoSlug}`, { allowStatuses: [] });
      const perms = repoRes.json?.permissions;
      if (perms && perms.push === false) {
        throw new GitHubApiError({
          method: "GET",
          url: `${apiBase}/repos/${repoSlug}`,
          status: 403,
          body: JSON.stringify(perms),
          message:
            `GITHUB_TOKEN (${login}) has no write access to ${repoSlug} (permissions.push=false). ` +
            "Replace the GITHUB_TOKEN pipeline variable with a PAT that has Contents: Read and write.",
        });
      }
      const scopesList = (scopes ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (scopes && scopesList.length > 0 && !scopesList.includes("repo")) {
        throw new GitHubApiError({
          method: "GET",
          url: `${apiBase}/repos/${repoSlug}`,
          status: 403,
          body: scopes,
          message:
            `GITHUB_TOKEN (${login}) classic PAT lacks the "repo" scope (scopes: ${scopes}). ` +
            "Replace the GITHUB_TOKEN pipeline variable with a PAT that has `repo` scope.",
        });
      }
      const remaining = repoRes.headers?.get?.("x-ratelimit-remaining");
      info.rateLimitRemaining = remaining ?? null;
    }
    return info;
  }

  async function getReleaseByTag(repo, tag) {
    const res = await request("GET", `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, {
      allowStatuses: [404],
    });
    return res.status === 404 ? null : res.json;
  }

  async function getRelease(repo, releaseId) {
    return json("GET", `/repos/${repo}/releases/${releaseId}`);
  }

  /**
   * Fetch or create the release for `tag`. Concurrent jobs all GET 404 and
   * POST create; the losers get 422 already_exists and re-fetch the winner.
   */
  async function ensureRelease(repo, { tag, name, body }) {
    const existing = await getReleaseByTag(repo, tag);
    if (existing?.id) return { release: existing, created: false };

    const res = await request("POST", `/repos/${repo}/releases`, {
      body: { tag_name: tag, name, body, draft: false, prerelease: false },
      contentType: "application/json",
      allowStatuses: [422],
    });
    if (res.status === 422) {
      const winner = await getReleaseByTag(repo, tag);
      if (winner?.id) {
        log(`[github] release ${tag} was created concurrently by another job; using it.`);
        return { release: winner, created: false };
      }
    }
    if (!res.json?.id) {
      throw new GitHubApiError({
        method: "POST",
        url: `${apiBase}/repos/${repo}/releases`,
        status: res.status,
        body: res.text,
        message: `Failed to create release ${tag}: ${res.status} ${res.text.slice(0, 500)}`,
      });
    }
    return { release: res.json, created: true };
  }

  async function patchRelease(repo, releaseId, patch) {
    return json("PATCH", `/repos/${repo}/releases/${releaseId}`, {
      body: patch,
      contentType: "application/json",
    });
  }

  /** Tolerates 404 — another job may have deleted the same stale asset. */
  async function deleteAsset(repo, assetId) {
    const res = await request("DELETE", `/repos/${repo}/releases/assets/${assetId}`, {
      allowStatuses: [404],
    });
    return res.status !== 404;
  }

  async function findAssetByName(repo, releaseId, name) {
    const release = await getRelease(repo, releaseId);
    const assets = release.assets || [];
    const normalizedDot = name.replace(/ /g, ".");
    const normalizedSpace = name.replace(/\./g, " ");
    return (
      assets.find((a) => a.name === name) ??
      assets.find((a) => a.name === normalizedDot) ??
      assets.find((a) => a.name === normalizedSpace) ??
      null
    );
  }

  /**
   * Replace (or create) an asset with `name`. Race-safe: if another job
   * created the asset between our delete and upload, GitHub answers 422
   * already_exists — we delete the conflicting asset and retry.
   */
  async function uploadAsset(repo, releaseId, name, data, contentType, { deleteExisting = true } = {}) {
    const uploadUrl = `${uploadsBase}/repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`;
    const payload = Buffer.isBuffer(data) || typeof data === "string" ? data : Buffer.from(data);

    for (let round = 1; round <= attempts; round += 1) {
      if (deleteExisting) {
        const existing = await findAssetByName(repo, releaseId, name);
        if (existing?.id) {
          const removed = await deleteAsset(repo, existing.id);
          if (removed) log(`[github] removed stale asset ${name}`);
        }
      }
      const res = await request("POST", uploadUrl, {
        body: payload,
        contentType,
        allowStatuses: [422],
      });
      if (res.status !== 422) return;
      // 422 already_exists: another job uploaded the same shared asset after
      // our delete. Re-check and retry; the next round deletes the winner.
      log(`[github] asset ${name} was uploaded concurrently (422), retrying replacement (round ${round}/${attempts})`);
      await sleep(backoffDelayMs(round, baseDelayMs, maxDelayMs));
    }
    throw new GitHubApiError({
      method: "POST",
      url: uploadUrl,
      status: 422,
      body: `Could not replace asset ${name} after ${attempts} rounds`,
      message: `Could not replace asset ${name} after ${attempts} rounds (concurrent publishers keep racing).`,
    });
  }

  /** Authenticated fetch of an asset download URL, with transient retry. */
  async function fetchAsset(url, { accept = "application/octet-stream", timeoutMs = 30_000 } = {}) {
    const res = await request("GET", url, { accept, timeoutMs });
    return res.text;
  }

  return {
    request,
    json,
    preflight,
    getReleaseByTag,
    getRelease,
    ensureRelease,
    patchRelease,
    deleteAsset,
    uploadAsset,
    fetchAsset,
  };
}
