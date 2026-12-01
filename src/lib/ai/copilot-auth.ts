import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import { assertUrlAllowed } from "@/lib/ssrf";

export const GITHUB_COPILOT_CLIENT_ID = "Iv1.b507a08c87ecfe98";
export const GITHUB_COPILOT_EDITOR_VERSION = "vscode/1.99.0";
export const GITHUB_COPILOT_PLUGIN_VERSION = "copilot-chat/0.26.0";
export const GITHUB_COPILOT_INTEGRATION_ID = "vscode-chat";
export const GITHUB_COPILOT_USER_AGENT = "GitHubCopilotChat/0.26.0";
export const DEFAULT_COPILOT_API_BASE_URL = "https://api.individual.githubcopilot.com";

const COPILOT_PROACTIVE_REFRESH_MS = 120_000;
const COPILOT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_TOKEN_CACHE_ENTRIES = 100;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export class CopilotAuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = "COPILOT_AUTH_ERROR") {
    super(message);
    this.name = "CopilotAuthError";
    this.status = status;
    this.code = code;
  }
}

export interface CopilotDeviceCodeStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
  enterpriseDomain?: string;
}

export type CopilotDevicePollResult =
  | { status: "pending" }
  | { status: "slow_down"; interval?: number }
  | { status: "expired"; errorDescription?: string }
  | { status: "denied"; errorDescription?: string }
  | { status: "error"; error: string; errorDescription?: string }
  | { status: "authorized"; oauthToken: string; tokenType?: string; scope?: string };

export interface CopilotTokenResult {
  token: string;
  /** Epoch milliseconds when the Copilot session token expires. */
  expiresAt: number;
  apiBaseUrl: string;
}

export interface ParsedCopilotCredential {
  oauthToken: string;
  enterpriseDomain?: string;
}

interface CachedCopilotToken {
  tokenHash: string;
  result: CopilotTokenResult;
}

const g = globalThis as typeof globalThis & {
  __hermosCopilotTokenCache?: Map<string, CachedCopilotToken>;
  __hermosCopilotTokenInFlight?: Map<string, Promise<CopilotTokenResult>>;
};

function getTokenCache(): Map<string, CachedCopilotToken> {
  if (!g.__hermosCopilotTokenCache) {
    g.__hermosCopilotTokenCache = new Map();
  }
  return g.__hermosCopilotTokenCache;
}

function getInFlightCache(): Map<string, Promise<CopilotTokenResult>> {
  if (!g.__hermosCopilotTokenInFlight) {
    g.__hermosCopilotTokenInFlight = new Map();
  }
  return g.__hermosCopilotTokenInFlight;
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function cacheKeyFor(oauthToken: string, enterpriseDomain?: string): { cacheKey: string; tokenHash: string } {
  const tokenHash = hashSecret(oauthToken);
  return {
    tokenHash,
    cacheKey: `${tokenHash}:${enterpriseDomain ?? "github.com"}`,
  };
}

/** Strict host validation for GitHub Enterprise domains; rejects arbitrary URL injection and internal hosts. */
export function normalizeEnterpriseDomain(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (/[\s\u0000\\/?#@]/.test(trimmed.replace(/^https?:\/\//i, "").replace(/\/+$/, ""))) {
    throw new CopilotAuthError("Invalid GitHub Enterprise domain.", 400, "INVALID_ENTERPRISE_DOMAIN");
  }

  let candidate = trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    if (!/^https:\/\//i.test(candidate)) {
      throw new CopilotAuthError("GitHub Enterprise domain must use HTTPS.", 400, "INVALID_ENTERPRISE_DOMAIN");
    }
  } else {
    candidate = `https://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new CopilotAuthError("Invalid GitHub Enterprise domain.", 400, "INVALID_ENTERPRISE_DOMAIN");
  }

  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) {
    throw new CopilotAuthError("Invalid GitHub Enterprise domain.", 400, "INVALID_ENTERPRISE_DOMAIN");
  }
  if (parsed.pathname && parsed.pathname !== "/") {
    throw new CopilotAuthError("GitHub Enterprise domain must not include a path.", 400, "INVALID_ENTERPRISE_DOMAIN");
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (
    !host ||
    host.length > 253 ||
    isIP(host) !== 0 ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    !DOMAIN_LABEL_RE.test(host)
  ) {
    throw new CopilotAuthError("Invalid GitHub Enterprise domain.", 400, "INVALID_ENTERPRISE_DOMAIN");
  }

  if (host === "github.com") return undefined;
  if (host === "api.github.com" || host.endsWith(".githubcopilot.com")) {
    throw new CopilotAuthError("Provide the base GitHub domain (e.g. company.ghe.com), not an API host.", 400, "INVALID_ENTERPRISE_DOMAIN");
  }

  return host;
}

/** True when a providerId or host targets GitHub Copilot inference endpoints. */
export function isCopilotHost(baseUrl?: string | null): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return (
      host === "api.githubcopilot.com" ||
      host.endsWith(".githubcopilot.com") ||
      host.startsWith("copilot-api.")
    );
  } catch {
    return false;
  }
}

export function serializeCopilotSecret(oauthToken: string, enterpriseDomain?: string): string {
  const token = oauthToken.trim();
  const domain = normalizeEnterpriseDomain(enterpriseDomain);
  return domain ? JSON.stringify({ oauthToken: token, enterpriseDomain: domain }) : token;
}

/** Parses encrypted `ProviderKey.encryptedKey` storing either JSON `{ oauthToken, enterpriseDomain? }` or a plain token. */
export function parseCopilotStoredCredential(
  rawSecret: string,
  storedBaseUrl?: string | null,
): ParsedCopilotCredential {
  const trimmed = rawSecret.trim();
  if (!trimmed) {
    throw new CopilotAuthError("Missing GitHub Copilot credential.", 401, "COPILOT_MISSING_TOKEN");
  }

  let oauthToken = trimmed;
  let jsonDomain: string | undefined;

  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new CopilotAuthError("Corrupted GitHub Copilot credential payload.", 400, "COPILOT_INVALID_SECRET");
    }
    if (!parsed || typeof parsed !== "object") {
      throw new CopilotAuthError("Invalid GitHub Copilot credential payload.", 400, "COPILOT_INVALID_SECRET");
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.oauthToken !== "string" || !record.oauthToken.trim()) {
      throw new CopilotAuthError("Missing oauthToken in Copilot credential.", 401, "COPILOT_MISSING_TOKEN");
    }
    oauthToken = record.oauthToken.trim();
    if (typeof record.enterpriseDomain === "string" && record.enterpriseDomain.trim()) {
      jsonDomain = normalizeEnterpriseDomain(record.enterpriseDomain);
    }
  }

  let baseUrlDomain: string | undefined;
  if (!jsonDomain && storedBaseUrl && !isCopilotHost(storedBaseUrl)) {
    try {
      baseUrlDomain = normalizeEnterpriseDomain(storedBaseUrl);
    } catch {
      // Ignore non-enterprise base URL overrides; token exchange falls back to standard endpoints.
    }
  }

  return {
    oauthToken,
    enterpriseDomain: jsonDomain ?? baseUrlDomain,
  };
}

function getAuthHost(enterpriseDomain?: string): string {
  return enterpriseDomain ?? "github.com";
}

function getApiHost(enterpriseDomain?: string): string {
  return enterpriseDomain ? `api.${enterpriseDomain}` : "api.github.com";
}

function defaultInferenceBaseUrl(enterpriseDomain?: string): string {
  return enterpriseDomain ? `https://copilot-api.${enterpriseDomain}` : DEFAULT_COPILOT_API_BASE_URL;
}

async function validateCopilotApiBaseUrl(rawUrl: unknown, enterpriseDomain?: string): Promise<string> {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return defaultInferenceBaseUrl(enterpriseDomain);
  }
  const normalized = rawUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new CopilotAuthError("Copilot token response returned an invalid API endpoint URL.", 502, "COPILOT_INVALID_ENDPOINT");
  }
  if (parsed.protocol !== "https:") {
    throw new CopilotAuthError("Copilot API endpoint must use HTTPS.", 502, "COPILOT_INVALID_ENDPOINT");
  }
  await assertUrlAllowed(normalized);
  return normalized;
}

export async function startCopilotDeviceFlow(opts: { enterpriseDomain?: string } = {}): Promise<CopilotDeviceCodeStart> {
  const enterpriseDomain = normalizeEnterpriseDomain(opts.enterpriseDomain);
  const url = `https://${getAuthHost(enterpriseDomain)}/login/device/code`;

  const resp = await fetchWithSsrf(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": GITHUB_COPILOT_USER_AGENT,
    },
    body: JSON.stringify({
      client_id: GITHUB_COPILOT_CLIENT_ID,
      scope: "read:user",
    }),
    signal: AbortSignal.timeout(COPILOT_REQUEST_TIMEOUT_MS),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new CopilotAuthError(
      `GitHub device authorization failed (HTTP ${resp.status})${body ? `: ${body.slice(0, 160)}` : ""}`,
      resp.status >= 400 && resp.status < 500 ? resp.status : 502,
      "COPILOT_DEVICE_START_FAILED",
    );
  }

  const json = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
  if (
    !json ||
    typeof json.device_code !== "string" ||
    typeof json.user_code !== "string" ||
    typeof json.verification_uri !== "string"
  ) {
    throw new CopilotAuthError("Unexpected response from GitHub device authorization endpoint.", 502, "COPILOT_DEVICE_START_FAILED");
  }

  return {
    deviceCode: json.device_code,
    userCode: json.user_code,
    verificationUri: json.verification_uri,
    expiresIn: typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 900,
    interval: typeof json.interval === "number" && json.interval > 0 ? json.interval : 5,
    ...(enterpriseDomain ? { enterpriseDomain } : {}),
  };
}

export async function pollCopilotDeviceFlow(opts: {
  deviceCode: string;
  enterpriseDomain?: string;
}): Promise<CopilotDevicePollResult> {
  const deviceCode = opts.deviceCode.trim();
  if (!deviceCode) {
    throw new CopilotAuthError("deviceCode is required.", 400, "INVALID_DEVICE_CODE");
  }
  const enterpriseDomain = normalizeEnterpriseDomain(opts.enterpriseDomain);
  const url = `https://${getAuthHost(enterpriseDomain)}/login/oauth/access_token`;

  const resp = await fetchWithSsrf(url, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": GITHUB_COPILOT_USER_AGENT,
    },
    body: JSON.stringify({
      client_id: GITHUB_COPILOT_CLIENT_ID,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }),
    signal: AbortSignal.timeout(COPILOT_REQUEST_TIMEOUT_MS),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new CopilotAuthError(
      `GitHub token poll failed (HTTP ${resp.status})${body ? `: ${body.slice(0, 160)}` : ""}`,
      resp.status >= 400 && resp.status < 500 ? resp.status : 502,
      "COPILOT_POLL_FAILED",
    );
  }

  const json = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
  if (!json) {
    throw new CopilotAuthError("Invalid JSON response from GitHub OAuth endpoint.", 502, "COPILOT_POLL_FAILED");
  }

  if (typeof json.access_token === "string" && json.access_token.trim()) {
    return {
      status: "authorized",
      oauthToken: json.access_token.trim(),
      tokenType: typeof json.token_type === "string" ? json.token_type : undefined,
      scope: typeof json.scope === "string" ? json.scope : undefined,
    };
  }

  const errCode = typeof json.error === "string" ? json.error : "unknown_error";
  const errDesc = typeof json.error_description === "string" ? json.error_description : undefined;

  if (errCode === "authorization_pending") return { status: "pending" };
  if (errCode === "slow_down") {
    return {
      status: "slow_down",
      interval: typeof json.interval === "number" && json.interval > 0 ? json.interval : undefined,
    };
  }
  if (errCode === "expired_token") return { status: "expired", errorDescription: errDesc };
  if (errCode === "access_denied") return { status: "denied", errorDescription: errDesc };

  return { status: "error", error: errCode, errorDescription: errDesc };
}

function normalizeExpiresAtMs(rawExpiresAt: unknown, rawRefreshIn: unknown): number {
  if (typeof rawExpiresAt === "number" && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0) {
    return rawExpiresAt < 1e12 ? rawExpiresAt * 1000 : rawExpiresAt;
  }
  if (typeof rawRefreshIn === "number" && Number.isFinite(rawRefreshIn) && rawRefreshIn > 0) {
    return Date.now() + rawRefreshIn * 1000;
  }
  return Date.now() + 25 * 60_000;
}

export function invalidateCopilotToken(oauthToken: string, enterpriseDomain?: string): void {
  const token = oauthToken.trim();
  if (!token) return;
  const cache = getTokenCache();
  const tokenHash = hashSecret(token);
  if (enterpriseDomain !== undefined) {
    const normalized = normalizeEnterpriseDomain(enterpriseDomain);
    cache.delete(`${tokenHash}:${normalized ?? "github.com"}`);
    return;
  }
  for (const [key, entry] of cache) {
    if (entry.tokenHash === tokenHash) {
      cache.delete(key);
    }
  }
}

export function clearCopilotTokenCache(): void {
  getTokenCache().clear();
  getInFlightCache().clear();
}

function setCachedToken(cacheKey: string, tokenHash: string, result: CopilotTokenResult): void {
  const cache = getTokenCache();
  if (cache.size >= MAX_TOKEN_CACHE_ENTRIES && !cache.has(cacheKey)) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(cacheKey, { tokenHash, result });
}

/**
 * Exchanges a long-lived GitHub OAuth / PAT token for a short-lived Copilot session JWT,
 * caching on `globalThis` with single-flight dedup and proactive refresh (<120s remaining).
 */
export async function exchangeCopilotToken(
  oauthToken: string,
  enterpriseDomain?: string,
  opts: { forceRefresh?: boolean } = {},
): Promise<CopilotTokenResult> {
  const token = oauthToken.trim();
  if (!token) {
    throw new CopilotAuthError("GitHub Copilot OAuth token is empty.", 401, "COPILOT_MISSING_TOKEN");
  }
  const domain = normalizeEnterpriseDomain(enterpriseDomain);
  const { cacheKey, tokenHash } = cacheKeyFor(token, domain);
  const cache = getTokenCache();

  if (!opts.forceRefresh) {
    const existing = cache.get(cacheKey);
    if (existing && existing.result.expiresAt - Date.now() > COPILOT_PROACTIVE_REFRESH_MS) {
      return existing.result;
    }
  } else {
    cache.delete(cacheKey);
  }

  const inFlight = getInFlightCache();
  const pending = inFlight.get(cacheKey);
  if (pending) return pending;

  const work = (async (): Promise<CopilotTokenResult> => {
    const url = `https://${getApiHost(domain)}/copilot_internal/v2/token`;
    const resp = await fetchWithSsrf(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `token ${token}`,
        "Editor-Version": GITHUB_COPILOT_EDITOR_VERSION,
        "Editor-Plugin-Version": GITHUB_COPILOT_PLUGIN_VERSION,
        "User-Agent": GITHUB_COPILOT_USER_AGENT,
      },
      signal: AbortSignal.timeout(COPILOT_REQUEST_TIMEOUT_MS),
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      if (resp.status === 401) {
        throw new CopilotAuthError(
          "GitHub token was rejected or expired. Re-authenticate GitHub Copilot in Settings -> Providers.",
          401,
          "COPILOT_TOKEN_UNAUTHORIZED",
        );
      }
      if (resp.status === 403 || resp.status === 404) {
        throw new CopilotAuthError(
          `GitHub Copilot access is unavailable for this account (HTTP ${resp.status}). Verify an active Copilot subscription.`,
          403,
          "COPILOT_NO_SUBSCRIPTION",
        );
      }
      throw new CopilotAuthError(
        `Copilot token exchange failed (HTTP ${resp.status})${text ? `: ${text.slice(0, 160)}` : ""}`,
        resp.status >= 400 && resp.status < 500 ? resp.status : 502,
        "COPILOT_EXCHANGE_FAILED",
      );
    }

    const json = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    if (!json || typeof json.token !== "string" || !json.token.trim()) {
      throw new CopilotAuthError("Copilot token endpoint returned no bearer token.", 502, "COPILOT_EXCHANGE_FAILED");
    }

    const endpoints =
      json.endpoints && typeof json.endpoints === "object"
        ? (json.endpoints as Record<string, unknown>)
        : undefined;
    const apiBaseUrl = await validateCopilotApiBaseUrl(endpoints?.api, domain);
    const result: CopilotTokenResult = {
      token: json.token.trim(),
      expiresAt: normalizeExpiresAtMs(json.expires_at, json.refresh_in),
      apiBaseUrl,
    };

    setCachedToken(cacheKey, tokenHash, result);
    return result;
  })().finally(() => {
    inFlight.delete(cacheKey);
  });

  inFlight.set(cacheKey, work);
  return work;
}
