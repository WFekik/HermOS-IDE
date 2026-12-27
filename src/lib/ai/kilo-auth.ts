import { randomBytes } from "node:crypto";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";

export const KILO_DEVICE_AUTH_URL = "https://api.kilo.ai/api/device-auth/codes";
const KILO_REQUEST_TIMEOUT_MS = 15_000;
const KILO_CODE_RE = /^[A-Za-z0-9_-]{1,128}$/;
const KILO_USER_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;
const FLOW_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_PENDING_FLOWS = 100;

interface PendingKiloFlow {
  userId: string;
  code: string;
  expiresAt: number;
}

const g = globalThis as typeof globalThis & {
  __hermosKiloFlows?: Map<string, PendingKiloFlow>;
};

function getFlowStore(): Map<string, PendingKiloFlow> {
  if (!g.__hermosKiloFlows) {
    g.__hermosKiloFlows = new Map();
  }
  return g.__hermosKiloFlows;
}

function pruneExpired(now = Date.now()): void {
  const store = getFlowStore();
  for (const [key, flow] of store.entries()) {
    if (flow.expiresAt <= now) store.delete(key);
  }
  while (store.size >= MAX_PENDING_FLOWS) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
}

export class KiloAuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = "KILO_AUTH_ERROR") {
    super(message);
    this.name = "KiloAuthError";
    this.status = status;
    this.code = code;
  }
}

export interface KiloDeviceCodeStart {
  flowId: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
}

export type KiloDevicePollResult =
  | { status: "pending" }
  | { status: "expired" }
  | { status: "denied" }
  | { status: "error"; error: string }
  | { status: "authorized"; token: string; userEmail?: string };

function isSafeHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  try {
    return new URL(trimmed).protocol === "https:";
  } catch {
    return false;
  }
}

function parseUpstreamObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function displayUserCode(data: Record<string, unknown>, verificationUrl: string): string | null {
  if (typeof data.user_code === "string") {
    const explicit = data.user_code.trim();
    if (explicit && KILO_USER_CODE_RE.test(explicit)) return explicit;
  }
  const params = new URL(verificationUrl).searchParams.getAll("code");
  if (params.length !== 1) return null;
  const fromUrl = params[0]?.trim() ?? "";
  return fromUrl && KILO_USER_CODE_RE.test(fromUrl) ? fromUrl : null;
}

export async function startKiloDeviceFlow(userId: string): Promise<KiloDeviceCodeStart> {
  let resp: Response;
  try {
    resp = await fetchWithSsrf(KILO_DEVICE_AUTH_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(KILO_REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new KiloAuthError(
      err instanceof Error ? `Failed to contact Kilo Gateway: ${err.message}` : "Failed to contact Kilo Gateway.",
      502,
      "KILO_NETWORK_ERROR",
    );
  }

  if (!resp.ok) {
    throw new KiloAuthError(
      `Kilo device authorization returned HTTP ${resp.status}.`,
      resp.status >= 500 ? 502 : resp.status,
      "KILO_DEVICE_START_FAILED",
    );
  }

  let raw: unknown;
  try {
    raw = await resp.json();
  } catch {
    throw new KiloAuthError("Kilo returned invalid JSON for device authorization.", 502, "KILO_INVALID_RESPONSE");
  }
  const data = parseUpstreamObject(raw);
  if (!data) {
    throw new KiloAuthError("Kilo returned an incomplete device authorization response.", 502, "KILO_INVALID_RESPONSE");
  }

  const code = typeof data.code === "string" ? data.code.trim() : "";
  if (!code || !KILO_CODE_RE.test(code) || !isSafeHttpsUrl(data.verificationUrl)) {
    throw new KiloAuthError("Kilo returned an incomplete device authorization response.", 502, "KILO_INVALID_RESPONSE");
  }
  const verificationUrl = data.verificationUrl.trim();
  const userCode = displayUserCode(data, verificationUrl);
  if (!userCode) {
    throw new KiloAuthError("Kilo returned no display code for device authorization.", 502, "KILO_INVALID_RESPONSE");
  }

  const expiresIn =
    typeof data.expiresIn === "number" && Number.isFinite(data.expiresIn) && data.expiresIn > 0
      ? Math.min(Math.round(data.expiresIn), 3600)
      : 600;
  const interval =
    typeof data.interval === "number" && Number.isFinite(data.interval) && data.interval > 0
      ? Math.min(Math.max(Math.round(data.interval), 2), 60)
      : 3;

  pruneExpired();
  const flowId = randomBytes(24).toString("base64url");
  getFlowStore().set(flowId, {
    userId,
    code,
    expiresAt: Date.now() + expiresIn * 1000,
  });

  return {
    flowId,
    userCode,
    verificationUrl,
    expiresIn,
    interval,
  };
}

export async function pollKiloDeviceFlow(userId: string, rawFlowId: string): Promise<KiloDevicePollResult> {
  const flowId = rawFlowId.trim();
  if (!flowId || !FLOW_ID_RE.test(flowId)) {
    throw new KiloAuthError("Invalid Kilo authorization session.", 400, "KILO_INVALID_FLOW");
  }

  const store = getFlowStore();
  const flow = store.get(flowId);
  if (!flow || flow.expiresAt <= Date.now()) {
    store.delete(flowId);
    return { status: "expired" };
  }
  if (flow.userId !== userId) {
    return { status: "expired" };
  }

  let resp: Response;
  try {
    resp = await fetchWithSsrf(`${KILO_DEVICE_AUTH_URL}/${encodeURIComponent(flow.code)}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(KILO_REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new KiloAuthError(
      err instanceof Error ? `Failed to poll Kilo Gateway: ${err.message}` : "Failed to poll Kilo Gateway.",
      502,
      "KILO_NETWORK_ERROR",
    );
  }

  if (resp.status === 202) return { status: "pending" };
  if (resp.status === 403) {
    store.delete(flowId);
    return { status: "denied" };
  }
  if (resp.status === 410) {
    store.delete(flowId);
    return { status: "expired" };
  }
  if (!resp.ok) {
    if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
      store.delete(flowId);
    }
    return { status: "error", error: `Kilo authorization poll returned HTTP ${resp.status}.` };
  }

  let raw: unknown;
  try {
    raw = await resp.json();
  } catch {
    return { status: "error", error: "Kilo returned invalid JSON while polling." };
  }
  const data = parseUpstreamObject(raw);
  if (!data) {
    return { status: "error", error: "Kilo returned invalid JSON while polling." };
  }

  if (data.status === "pending") return { status: "pending" };
  if (data.status === "denied") {
    store.delete(flowId);
    return { status: "denied" };
  }
  if (data.status === "expired") {
    store.delete(flowId);
    return { status: "expired" };
  }

  const token = typeof data.token === "string" ? data.token.trim() : "";
  if (!token) {
    store.delete(flowId);
    return { status: "error", error: "Kilo authorized the request but returned no token." };
  }

  store.delete(flowId);
  return {
    status: "authorized",
    token,
    ...(typeof data.userEmail === "string" && data.userEmail.trim() ? { userEmail: data.userEmail.trim() } : {}),
  };
}

export function resetKiloAuthStateForTests(): void {
  getFlowStore().clear();
}
