import { createHash, randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import { encrypt } from "@/lib/encryption";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";

export const OPENROUTER_AUTH_URL = "https://openrouter.ai/auth";
export const OPENROUTER_KEY_EXCHANGE_URL = "https://openrouter.ai/api/v1/auth/keys";

const FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_FLOWS = 100;
const EXCHANGE_TIMEOUT_MS = 15_000;
const STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;

interface PendingOpenRouterFlow {
  userId: string;
  codeVerifier: string;
  expiresAt: number;
  status: "pending" | "exchanging" | "authorized" | "error";
  error?: string;
}

const g = globalThis as typeof globalThis & {
  __hermosOpenRouterFlows?: Map<string, PendingOpenRouterFlow>;
};

function getFlowStore(): Map<string, PendingOpenRouterFlow> {
  if (!g.__hermosOpenRouterFlows) {
    g.__hermosOpenRouterFlows = new Map();
  }
  return g.__hermosOpenRouterFlows;
}

function pruneExpired(now = Date.now()): void {
  const store = getFlowStore();
  for (const [k, v] of store.entries()) {
    if (v.expiresAt <= now) store.delete(k);
  }
  while (store.size >= MAX_PENDING_FLOWS) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
}

export class OpenRouterAuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = "OPENROUTER_AUTH_ERROR") {
    super(message);
    this.name = "OpenRouterAuthError";
    this.status = status;
    this.code = code;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

/** Validates callback origin: allows HTTPS or loopback HTTP without credentials/path/query. */
export function normalizeCallbackOrigin(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new OpenRouterAuthError("Invalid callback origin.", 400, "INVALID_CALLBACK_ORIGIN");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new OpenRouterAuthError("Invalid callback origin.", 400, "INVALID_CALLBACK_ORIGIN");
  }
  if (parsed.pathname && parsed.pathname !== "/") {
    throw new OpenRouterAuthError("Invalid callback origin.", 400, "INVALID_CALLBACK_ORIGIN");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname))) {
    throw new OpenRouterAuthError(
      "OpenRouter callback origin must use HTTPS or localhost.",
      400,
      "INVALID_CALLBACK_ORIGIN",
    );
  }
  return parsed.origin;
}

/**
 * Accepts exact origin matches and loopback aliases (localhost / 127.0.0.1 / [::1])
 * on the same HTTP protocol and port so standalone Next.js / Tauri WebView host
 * normalization differences never block OAuth callbacks.
 */
export function isMatchingCallbackOrigin(requestedOrigin: string, serverOrigin: string): boolean {
  if (requestedOrigin === serverOrigin) return true;
  try {
    const reqUrl = new URL(requestedOrigin);
    const srvUrl = new URL(serverOrigin);
    if (reqUrl.protocol !== "http:" || srvUrl.protocol !== "http:") return false;
    if (!isLoopbackHostname(reqUrl.hostname) || !isLoopbackHostname(srvUrl.hostname)) return false;
    const reqPort = reqUrl.port || "80";
    const srvPort = srvUrl.port || "80";
    return reqPort === srvPort;
  } catch {
    return false;
  }
}

export function createOpenRouterAuthFlow(
  userId: string,
  callbackOrigin: string,
): { state: string; authUrl: string; expiresIn: number } {
  const origin = normalizeCallbackOrigin(callbackOrigin);
  pruneExpired();

  const state = randomBytes(24).toString("base64url");
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

  getFlowStore().set(state, {
    userId,
    codeVerifier,
    expiresAt: Date.now() + FLOW_TTL_MS,
    status: "pending",
  });

  const callbackUrl = `${origin}/api/providers/openrouter/callback?state=${encodeURIComponent(state)}`;
  const authUrl =
    `${OPENROUTER_AUTH_URL}?callback_url=${encodeURIComponent(callbackUrl)}` +
    `&code_challenge=${encodeURIComponent(codeChallenge)}` +
    `&code_challenge_method=S256`;

  return {
    state,
    authUrl,
    expiresIn: Math.floor(FLOW_TTL_MS / 1000),
  };
}

export async function completeOpenRouterCallback(
  state: string,
  code: string,
): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const cleanState = state.trim();
  const cleanCode = code.trim();
  if (!STATE_RE.test(cleanState) || !cleanCode || cleanCode.length > 1024) {
    return { ok: false, error: "Invalid OpenRouter authorization callback parameters." };
  }

  const store = getFlowStore();
  const flow = store.get(cleanState);
  if (!flow || flow.expiresAt <= Date.now()) {
    store.delete(cleanState);
    return { ok: false, error: "Authorization session expired. Please start sign-in again." };
  }
  if (flow.status !== "pending") {
    return { ok: false, error: "This authorization code has already been processed." };
  }

  // Flip synchronously before awaiting network I/O to block replay races.
  flow.status = "exchanging";

  const fail = (error: string): { ok: false; error: string } => {
    flow.status = "error";
    flow.error = error;
    flow.codeVerifier = "";
    return { ok: false, error };
  };

  let resp: Response;
  try {
    resp = await fetchWithSsrf(OPENROUTER_KEY_EXCHANGE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        code: cleanCode,
        code_verifier: flow.codeVerifier,
        code_challenge_method: "S256",
      }),
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
  } catch (err) {
    return fail(err instanceof Error ? err.message : "Failed to exchange OpenRouter authorization code.");
  }

  if (!resp.ok) {
    return fail(`OpenRouter rejected the authorization code (HTTP ${resp.status}).`);
  }

  let raw: unknown;
  try {
    raw = await resp.json();
  } catch {
    return fail("OpenRouter returned invalid JSON during key exchange.");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return fail("OpenRouter returned invalid JSON during key exchange.");
  }
  const data = raw as { key?: unknown };
  const apiKey = typeof data.key === "string" ? data.key.trim() : "";
  if (!apiKey) {
    return fail("OpenRouter did not return an API key.");
  }

  try {
    const encryptedKey = encrypt(apiKey);
    const keyHint = apiKey.length >= 8 ? apiKey.slice(-4) : "****";
    await db.providerKey.upsert({
      where: { userId_provider: { userId: flow.userId, provider: "openrouter" } },
      create: {
        userId: flow.userId,
        provider: "openrouter",
        encryptedKey,
        keyHint,
        baseUrl: null,
        models: null,
        isActive: true,
      },
      update: {
        encryptedKey,
        keyHint,
        isActive: true,
      },
    });
  } catch {
    return fail("Failed to save OpenRouter credentials. Please try again.");
  }

  flow.status = "authorized";
  flow.codeVerifier = "";
  return { ok: true, userId: flow.userId };
}

export function pollOpenRouterAuthFlow(
  userId: string,
  state: string,
): { status: "pending" | "authorized" | "expired" | "error"; error?: string } {
  const cleanState = state.trim();
  if (!STATE_RE.test(cleanState)) {
    return { status: "expired" };
  }
  const store = getFlowStore();
  const flow = store.get(cleanState);
  if (!flow || flow.expiresAt <= Date.now()) {
    store.delete(cleanState);
    return { status: "expired" };
  }
  // Bind state polling strictly to the initiating user.
  if (flow.userId !== userId) {
    return { status: "expired" };
  }
  if (flow.status === "authorized") {
    store.delete(cleanState);
    return { status: "authorized" };
  }
  if (flow.status === "error") {
    const err = flow.error;
    store.delete(cleanState);
    return { status: "error", error: err };
  }
  return { status: "pending" };
}

export function resetOpenRouterAuthStateForTests(): void {
  getFlowStore().clear();
}
