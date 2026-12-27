import { NextResponse } from "next/server";
import { isIP } from "net";
import { timingSafeEqual } from "crypto";
import { db } from "@/lib/db";
import { safeJsonParse } from "@/lib/utils";
import { normalizeThinkingLevel } from "@/lib/reasoning";
import { isAgentRunning } from "@/lib/agent-abort";
import { tryDecryptJson, maskRecord, maskKey } from "@/lib/encryption";
import type {
  AgentPresetDTO,
  ConversationDTO,
  McpServerDTO,
  MessageDTO,
  PluginDTO,
  ProviderId,
  ProviderKeyDTO,
  ToolCall,
  UserDTO,
} from "@/lib/types";

const SYSTEM_USER_EMAIL = "system@hermos.local";

export async function getSystemUserId(): Promise<string> {
  const u = await db.user.findUnique({ where: { email: SYSTEM_USER_EMAIL } });
  if (u) return u.id;
  const created = await db.user.create({
    data: { email: SYSTEM_USER_EMAIL, name: "System", provider: "local", role: "system" },
  });
  return created.id;
}

export { SYSTEM_USER_EMAIL };

export function apiError(
  message: string,
  status = 400,
  extra?: Record<string, unknown>,
): NextResponse {
  return NextResponse.json({ error: message, ...extra }, { status });
}

export function unauthorized(): NextResponse {
  return NextResponse.json(
    { error: "Unauthorized", code: "UNAUTHORIZED" },
    { status: 401 },
  );
}

/**
 * Host / Origin policy (defense in depth for a local-first IDE served over
 * loopback HTTP that may be remotely exposed):
 *   - The PRIMARY control is the server binding itself (HOSTNAME=127.0.0.1 in
 *     the desktop shell and start-standalone.mjs); this policy is a second
 *     layer that rejects obviously wrong `Host` values.
 *   - SECURITY NOTE — Host header alone is INSUFFICIENT and trivially spoofable:
 *     `Host` is a client-supplied header. An attacker with TCP reachability to
 *     the listening socket (e.g. if the server were ever bound to 0.0.0.0 due
 *     to a misconfig, container default, or env override — `next dev` defaults
 *     to 0.0.0.0 unless `-H 127.0.0.1` is passed) can send `Host: localhost`
 *     and bypass a Host-only check while still reaching the privileged local
 *     API. That path is unauthenticated RCE because `requireUser()` unconditionally
 *     returns the local admin user (see session.ts) in desktop mode.
 *     Therefore this module ALSO enforces (a) at request time that the server
 *     is actually bound to loopback (HOSTNAME env) unless an explicit secret
 *     gate such as HERMOS_ALLOW_REMOTE or TRUST_PROXY is configured, and (b)
 *     where a trustworthy remote address is available (NextRequest.ip or
 *     TRUST_PROXY-gated X-Forwarded-For/X-Real-IP), verifies the remote IP
 *     itself is loopback. Host-only checks are retained as defense-in-depth
 *     but never as the sole gate.
 *   - `Host` header must be a loopback host: `127.0.0.1[:port]`,
 *     `localhost[:port]`, `[::1][:port]`, the Tauri WebView hosts
 *     (`tauri://localhost`, `tauri.localhost`) and any `.localhost` suffix.
 *     A missing `Host` header falls back to the URL host (Next.js synthesizes
 *     `req.url` from its own server context, so this is advisory, not a
 *     remote-attacker vector).
 *   - For mutating methods (POST/PUT/PATCH/DELETE), an `Origin`/`Referer` whose
 *     host is NOT loopback is refused 403. Desktop/local clients that send no
 *     Origin/Referer are accepted (warned once).
 *   - Returns an error message string, or null when the request passes.
 */

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

let warnedNoOrigin = false;

export function isLoopbackHost(rawHost: string | null | undefined): boolean {
  let h = (rawHost ?? "").trim().toLowerCase();
  if (!h) return false;
  if (
    h === "127.0.0.1" ||
    h === "localhost" ||
    h === "::1" ||
    h === "tauri://localhost" ||
    h === "tauri.localhost"
  ) {
    return true;
  }
  // Any RFC-6761 `.localhost` suffix is loopback-only by definition.
  if (h.endsWith(".localhost")) return true;
  const portMatch = /^(.+):\d+$/.exec(h);
  if (!portMatch) return false;
  h = portMatch[1];
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  return (
    h === "127.0.0.1" ||
    h === "localhost" ||
    h === "::1" ||
    h === "tauri://localhost" ||
    h === "tauri.localhost" ||
    h.endsWith(".localhost")
  );
}

export function isLoopbackUrlOrigin(value: string): boolean {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  const hostname = u.hostname.toLowerCase();
  if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1") {
    return true;
  }
  return hostname === "tauri.localhost" || hostname.endsWith(".localhost");
}

function extractUrlHost(url: string): string | null {
  try {
    const u = new URL(url);
    return u.host || null;
  } catch {
    return null;
  }
}

export function validateHostPolicy(req: Request): string | null {
  const host = req.headers.get("host");
  const urlHost = extractUrlHost(req.url);
  // Programmatic clients (tests, desktop shell, fetch) may omit the Host
  // header; the URL host is authoritative in that case. When both are
  // present they must both be loopback.
  const effective = host?.trim() ? host : urlHost;
  if (!effective) {
    return "Host header is required.";
  }
  if (!isLoopbackHost(effective)) {
    return "Host header is not allowed.";
  }
  if (host?.trim() && urlHost && !isLoopbackHost(urlHost)) {
    return "Host header is not allowed.";
  }
  if (MUTATING_METHODS.has(req.method.toUpperCase())) {
    const origin = req.headers.get("origin");
    const referer = req.headers.get("referer");
    if (origin && !isLoopbackUrlOrigin(origin)) {
      return "Origin is not allowed.";
    }
    if (referer && !isLoopbackUrlOrigin(referer)) {
      return "Referer is not allowed.";
    }
    if (!origin && !referer && !warnedNoOrigin) {
      warnedNoOrigin = true;
      console.warn(
        "[api:host-check] Mutating request without Origin/Referer — accepted (desktop/local client).",
      );
    }
  }
  return null;
}

function isLoopbackBind(hostname: string | undefined): boolean {
  if (!hostname) {
    return process.env.NODE_ENV !== "production";
  }
  const h = hostname.trim().toLowerCase();
  // HOSTNAME is typically bare (no port) but tolerate :port for robustness
  return isLoopbackHost(h);
}

function getTrustworthyRemoteIp(req: Request): string | null {
  const anyReq = req as unknown as { ip?: string };
  if (typeof anyReq.ip === "string" && anyReq.ip.trim()) return anyReq.ip.trim();
  if (process.env.TRUST_PROXY === "true") {
    const xff = req.headers.get("x-forwarded-for");
    if (xff && xff.trim()) {
      // Right-most hop: entries left of it were appended by earlier hops and
      // are fully client-forgeable (a direct peer can send any left-most value).
      const hops = xff.split(",").map((s) => s.trim()).filter(Boolean);
      const last = hops[hops.length - 1];
      if (last) return last;
    }
    const xri = req.headers.get("x-real-ip");
    if (xri && xri.trim()) return xri.trim();
  }
  return null;
}

/**
 * Expands an IPv4-mapped IPv6 tail to dotted-quad. Handles the dotted form
 * (`::ffff:127.0.0.1`), the compressed hex form (`::ffff:7f00:1`), the fully
 * expanded hex form (`0:0:0:0:0:ffff:7f00:0001`), and their mixed spellings.
 * Returns null when the tail is not a recognizable IPv4 mapping — an
 * IPv4-mapped address carries exactly two hex groups after `ffff:`.
 */
function expandMappedIpv4Tail(h: string): string | null {
  // Bare literals on purpose: the `(?:` group opener swallows one leading
  // colon, so `(?::ffff:)` would match `:ffff:` — the two plain literals are
  // the unambiguous form for the compressed (`::ffff:…`) and expanded
  // (`0:0:0:0:0:ffff:…`) IPv4-mapped spellings.
  const m = /^::ffff:(.+)$/.exec(h) ?? /^(?:0:)*ffff:(.+)$/.exec(h);
  if (!m) return null;
  const rest = m[1];
  if (isIP(rest) === 4) return rest;
  const groups = rest.split(":");
  if (groups.length !== 2 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const hi = parseInt(groups[0], 16);
  const lo = parseInt(groups[1], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Strict IP-level loopback check for peer addresses. Hostnames are rejected —
 * a peer address is an IP, and accepting names here would let DNS-controlled
 * values slip past the gate. IPv4-mapped IPv6 forms are normalized first.
 */
function isLoopbackRemoteIp(ip: string): boolean {
  let h = ip.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  // Strip a trailing :port from IPv4 only (IPv6 literals contain colons and
  // never arrive port-suffixed without brackets, already handled above).
  if (h.includes(".") && /:\d+$/.test(h)) h = h.slice(0, h.lastIndexOf(":"));
  if (isIP(h) === 4) return h.startsWith("127.");
  if (isIP(h) !== 6) return false;
  if (h === "::1") return true;
  const mapped = expandMappedIpv4Tail(h);
  return mapped !== null && mapped.startsWith("127.");
}

/**
 * Loopback bind, Host/Origin, and remote-IP policy gate without instance-token
 * authentication. Used by browser-native OAuth redirect callbacks that cannot
 * attach the desktop instance token header.
 */
export function enforceLoopbackNetworkGate(req: Request | null | undefined): NextResponse | null {
  if (!req) return null;
  // Runtime bind enforcement: HermOS IDE operates in local desktop single-user mode.
  // The server MUST be bound strictly to loopback (127.0.0.1). Binding to external
  // interfaces without authenticated multi-tenant session management is strictly disallowed.
  // NOTE: HERMOS_ALLOW_REMOTE is deliberately NOT honored here — the regression
  // suite (security-audit-remediation.test.ts) requires that a 0.0.0.0 bind is
  // refused even when that flag is set. Remote exposure requires an explicit
  // product-level multi-tenant auth design, not an env toggle.
  const bindHost = process.env.HOSTNAME?.trim();
  if (!bindHost) {
    // Fail closed in EVERY mode: an unset HOSTNAME means the bind cannot be
    // verified, and `next dev` defaults to 0.0.0.0. The fallback layers below
    // (Host header, peer IP) are spoofable or unavailable in the App Router,
    // so an unverifiable bind must refuse rather than expose terminal/file
    // routes to the LAN. Dev entry points (npm run dev, dev_start.*) set it.
    return apiError(
      "Server HOSTNAME is unset — refusing unauthenticated request. HermOS requires an explicit loopback binding (HOSTNAME=127.0.0.1; start via npm run dev or scripts/start-standalone.mjs).",
      403,
    );
  }
  if (!isLoopbackBind(bindHost)) {
    const isAllInterfaces = bindHost === "0.0.0.0" || bindHost === "::" || bindHost === "[::]" || bindHost === "0:0:0:0";
    const msg = isAllInterfaces
      ? "Server is bound to 0.0.0.0 (all interfaces) — refusing unauthenticated request. HermOS requires loopback binding (HOSTNAME=127.0.0.1)."
      : `Server is bound to non-loopback interface "${bindHost}" — refusing unauthenticated request. HermOS requires loopback binding (HOSTNAME=127.0.0.1).`;
    return apiError(msg, 403);
  }
  const reason = validateHostPolicy(req);
  if (reason) return apiError(reason, 403);
  // IP-level defense-in-depth: Host is client-controlled and spoofable, so where a
  // trustworthy remote IP is available (NextRequest.ip or trusted X-Forwarded-For /
  // X-Real-IP when TRUST_PROXY=true) verify the peer itself is loopback.
  const remoteIp = getTrustworthyRemoteIp(req);
  if (remoteIp && !isLoopbackRemoteIp(remoteIp)) {
    return apiError(`Remote address is not loopback (${remoteIp}) — requests must originate from the local machine.`, 403);
  }
  return null;
}

/** Returns a 403 NextResponse when the request violates the Host/Origin policy, else null. */
export function enforceLoopbackRequest(req: Request | null | undefined): NextResponse | null {
  if (!req) return null;
  const blocked = enforceLoopbackNetworkGate(req);
  if (blocked) return blocked;
  // Instance-token authentication: when the desktop shell generated a per-boot
  // token (HERMOS_INSTANCE_TOKEN), every request must echo it back. This closes
  // the cross-local-user gap — a different OS account can reach loopback but
  // cannot read the token (it lives only in the app process + its WebView), so
  // it can no longer drive /api/terminal/run or exfiltrate provider keys. The
  // token is unset in dev/standalone, where the loopback gate alone applies.
  // `/api/health` is NOT exempt: the Tauri boot probe sends the token header,
  // and the endpoint never echoes the token back.
  const expectedToken = process.env.HERMOS_INSTANCE_TOKEN?.trim();
  if (expectedToken) {
    const provided = instanceTokenFromRequest(req);
    if (!instanceTokenMatches(provided, expectedToken)) {
      return apiError(
        "Missing or invalid instance token — request rejected.",
        401,
        { code: "UNAUTHORIZED" },
      );
    }
  }
  return null;
}

/**
 * Extracts the instance token from a request: the `x-hermos-instance-token`
 * header first, falling back to the `hermosInstanceToken` query param ONLY on
 * GET/HEAD requests to the small set of endpoints that browser-native callers
 * hit (EventSource streams, `<img src>`, download links) where custom headers
 * are impossible. Regular API routes stay header-only so the secret does not
 * end up in URLs/logs needlessly.
 */
function instanceTokenFromRequest(req: Request): string {
  const header = req.headers.get("x-hermos-instance-token");
  if (header) return header;
  try {
    const url = new URL(req.url);
    if (!allowsQueryToken(req.method, url.pathname)) return "";
    return url.searchParams.get("hermosInstanceToken") ?? "";
  } catch {
    return "";
  }
}

/** GET/HEAD resource, download, and SSE endpoints that accept `?hermosInstanceToken=`. */
function allowsQueryToken(method: string, pathname: string): boolean {
  const m = (method || "GET").toUpperCase();
  if (m !== "GET" && m !== "HEAD") return false;
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return (
    path === "/api/events" ||
    path === "/api/workspace/watch" ||
    path === "/api/workspace/file" ||
    path === "/api/office/file" ||
    path === "/api/backup" ||
    path === "/api/agents/subagents/stream" ||
    path === "/api/agents/subagents/permissions/stream" ||
    path === "/api/todos/stream" ||
    /^\/api\/attachments\/[^/]+$/.test(path) ||
    /^\/api\/browser\/downloads\/[^/]+$/.test(path) ||
    /^\/api\/conversations\/[^/]+\/(?:export|artifacts)$/.test(path)
  );
}

/**
 * Constant-time comparison of the provided vs expected instance token.
 * Length is checked first (a length leak is acceptable — the token is a
 * 32-hex-char secret whose length is fixed), then the bytes are compared
 * without early exit so a local attacker cannot time-probe the prefix.
 */
function instanceTokenMatches(provided: string, expected: string): boolean {
  if (provided.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(provided, "utf8"), Buffer.from(expected, "utf8"));
  } catch {
    return false;
  }
}

/** Locate the Request/NextRequest among a route handler's variadic args. */
function findRequest(args: unknown[]): Request | null {
  for (const arg of args) {
    if (arg instanceof Request) return arg;
  }
  return null;
}

export function notFound(message = "Not found"): NextResponse {
  return NextResponse.json({ error: message, code: "NOT_FOUND" }, { status: 404 });
}

export function ok(data: unknown = { ok: true }, headers?: Record<string, string>): NextResponse {
  return headers ? NextResponse.json(data, { headers }) : NextResponse.json(data);
}

/** Wrap a handler that may throw "UNAUTHORIZED" and other errors. */
export function withErrorHandler<T extends unknown[]>(
  fn: (...args: T) => Promise<Response | NextResponse>,
): (...args: T) => Promise<Response | NextResponse> {
  return async (...args: T) => {
    try {
      // Host/Origin + bind + IP policy gate — enforced here so every route that
      // flows through this wrapper is covered (auth, providers, mcp, agents, …).
      // Includes runtime check that the server is actually bound to loopback
      // (HOSTNAME) and, where trustworthy, that the remote IP itself is loopback.
      // Fail closed: if we cannot locate the incoming Request among the handler
      // args, refuse the request rather than silently bypassing the loopback gate.
      const req = findRequest(args);
      if (!req) return apiError("Request unavailable", 403);
      const blocked = enforceLoopbackRequest(req);
      if (blocked) return blocked;
      return await fn(...args);
    } catch (e) {
      if (e instanceof Error && e.message === "UNAUTHORIZED") {
        return unauthorized();
      }
      const details = e instanceof Error ? e.message : "Internal server error";
      // Log server-side, return generic message to client
      console.error("[api:error]", details, e);
      return apiError("Internal server error", 500, { code: "INTERNAL" });
    }
  };
}

export function toMessageDTO(r: {
  id: string;
  role: string;
  content: string;
  thinking: string | null;
  toolCalls: string | null;
  toolCallId: string | null;
  model: string | null;
  provider: string | null;
  tokensIn: number;
  tokensOut: number;
  promptTokens?: number;
  cacheWrites?: number;
  cacheReads?: number;
  latencyMs: number;
  segments?: string | null;
  attachments?: string | null;
  createdAt: Date;
}): MessageDTO {
  const toolCalls = r.toolCalls ? safeJsonParse<ToolCall[]>(r.toolCalls) : undefined;
  const segments = r.segments ? safeJsonParse<any[]>(r.segments) : undefined;
  const attachments = r.attachments ? safeJsonParse<MessageDTO["attachments"]>(r.attachments) : undefined;
  return {
    id: r.id,
    role: (r.role as MessageDTO["role"]) || "user",
    content: r.content,
    thinking: r.thinking ?? undefined,
    toolCalls,
    toolCallId: r.toolCallId ?? undefined,
    model: r.model ?? undefined,
    provider: r.provider ?? undefined,
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    promptTokens: r.promptTokens,
    cacheWrites: r.cacheWrites,
    cacheReads: r.cacheReads,
    latencyMs: r.latencyMs,
    segments,
    attachments,
    createdAt: r.createdAt.toISOString(),
  };
}

export function toConversationDTO(c: {
  id: string;
  title: string;
  provider: string;
  model: string;
  systemPrompt: string | null;
  mode: string;
  pinned: boolean;
  workspaceId: string | null;
  createdAt: Date;
  updatedAt: Date;
  messages?: Array<Parameters<typeof toMessageDTO>[0]>;
  isAgentRunning?: boolean;
}): ConversationDTO {
  return {
    id: c.id,
    title: c.title,
    provider: c.provider as ProviderId,
    model: c.model,
    systemPrompt: c.systemPrompt,
    mode: c.mode as ConversationDTO["mode"],
    pinned: c.pinned,
    workspaceId: c.workspaceId,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    messages: c.messages?.map(toMessageDTO),
    isAgentRunning: c.isAgentRunning !== undefined ? c.isAgentRunning : isAgentRunning(c.id),
  };
}

export function toProviderKeyDTO(r: {
  provider: string;
  keyHint: string;
  baseUrl: string | null;
  models: string | null;
  isActive: boolean;
}): ProviderKeyDTO {
  let models: string[] | undefined;
  let modelsConfig: Array<{ id: string; enabled?: boolean; thinkingLevel?: string; contextWindow?: number; contextWindowSource?: "user" }> | undefined;
  if (r.models) {
    const parsed = safeJsonParse<unknown[]>(r.models);
    if (Array.isArray(parsed)) {
      models = parsed.map((m: any) => (typeof m === "string" ? m : m.id));
      modelsConfig = parsed.map((m: any) => {
        if (typeof m === "string") {
          return { id: m, enabled: true, thinkingLevel: "default" };
        }
        return {
          id: String(m.id),
          enabled: m.enabled !== false,
          thinkingLevel: normalizeThinkingLevel(m.thinkingLevel),
          contextWindow: typeof m.contextWindow === "number" && m.contextWindow > 0 ? m.contextWindow : undefined,
          contextWindowSource: m.contextWindowSource === "user" ? "user" : undefined,
        };
      });
    }
  }
  // keyHint column stores the raw last 4 chars of the API key; we expose
  // a masked form `••••<last4>` so users can identify which key is set
  // without the raw key ever leaving the server.
  const safeHint = r.keyHint ? `••••${r.keyHint.slice(-4)}` : undefined;
  return {
    provider: r.provider as ProviderId,
    hasKey: true,
    keyHint: safeHint,
    baseUrl: r.baseUrl ?? undefined,
    models,
    modelsConfig,
    isActive: r.isActive,
  };
}

export function toMcpServerDTO(r: {
  id: string;
  name: string;
  transport: string;
  command: string | null;
  args: string | null;
  env: string | null;
  url: string | null;
  headers: string | null;
  status: string;
  lastError: string | null;
  tools: string | null;
  createdAt: Date;
}): McpServerDTO {
  const args = r.args ? safeJsonParse<string[]>(r.args) : undefined;
  const rawEnv = r.env ? tryDecryptJson<Record<string, string>>(r.env) : undefined;
  const env = maskRecord(rawEnv);
  const rawHeaders = r.headers ? tryDecryptJson<Record<string, string>>(r.headers) : undefined;
  const headers = maskRecord(rawHeaders);
  const tools = r.tools ? safeJsonParse<McpServerDTO["tools"]>(r.tools) : undefined;
  return {
    id: r.id,
    name: r.name,
    transport: r.transport as McpServerDTO["transport"],
    command: r.command ?? undefined,
    args,
    env,
    url: r.url ?? undefined,
    headers,
    status: r.status as McpServerDTO["status"],
    lastError: r.lastError ?? undefined,
    tools,
    createdAt: r.createdAt.toISOString(),
  };
}

export function toPluginDTO(r: {
  id: string;
  name: string;
  description: string | null;
  type: string;
  version: string;
  source: string;
  enabled: boolean;
  manifest: string | null;
  config?: string | null;
  createdAt: Date;
}): PluginDTO {
  const manifest = r.manifest ? safeJsonParse<Record<string, unknown>>(r.manifest) : undefined;
  const rawConfigSchema = manifest?.configSchema;
  let configSchema: Record<string, unknown> | null = null;
  const secretKeys = new Set<string>();

  if (Array.isArray(rawConfigSchema)) {
    const map: Record<string, unknown> = {};
    for (const item of rawConfigSchema) {
      if (item && typeof item === "object" && typeof (item as { key?: unknown }).key === "string") {
        const field = item as { key: string; secret?: boolean };
        map[field.key] = item;
        if (field.secret === true || (field.secret !== false && /key|secret|token|password|auth/i.test(field.key))) {
          secretKeys.add(field.key);
        }
      }
    }
    configSchema = Object.keys(map).length > 0 ? map : null;
  } else if (rawConfigSchema && typeof rawConfigSchema === "object") {
    configSchema = rawConfigSchema as Record<string, unknown>;
    for (const [k, v] of Object.entries(configSchema)) {
      const entry = v && typeof v === "object" ? (v as { secret?: boolean }) : undefined;
      if (entry?.secret === true || (entry?.secret !== false && /key|secret|token|password|auth/i.test(k))) {
        secretKeys.add(k);
      }
    }
  }

  const rawConfig = r.config ? tryDecryptJson<Record<string, unknown>>(r.config) : undefined;
  let config: Record<string, unknown> | null = null;
  let hasSecrets = false;

  if (rawConfig && typeof rawConfig === "object") {
    const masked: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawConfig)) {
      const isSecret =
        secretKeys.has(k) || /key|secret|token|password|auth/i.test(k);
      if (isSecret && typeof v === "string" && v.length > 0) {
        hasSecrets = true;
        masked[k] = maskKey(v);
      } else {
        masked[k] = v;
      }
    }
    config = masked;
  }

  const instructions =
    typeof manifest?.instructions === "string" ? manifest.instructions : null;
  const sourceUrl =
    typeof manifest?.sourceUrl === "string" ? manifest.sourceUrl : null;
  const allowedTools = Array.isArray(manifest?.allowedTools)
    ? manifest.allowedTools.filter((v): v is string => typeof v === "string")
    : undefined;

  return {
    id: r.id,
    name: r.name,
    description: r.description ?? undefined,
    type: r.type as "plugin" | "skill",
    version: r.version,
    source: r.source,
    enabled: r.enabled,
    manifest,
    config,
    configSchema,
    hasSecrets,
    instructions,
    sourceUrl,
    allowedTools,
    createdAt: r.createdAt.toISOString(),
  };
}

export function toPresetDTO(r: {
  id: string;
  name: string;
  description: string | null;
  icon: string | null;
  systemPrompt: string;
  provider: string;
  model: string;
  tools: string | null;
  temperature: number;
  isBuiltin: boolean;
}): AgentPresetDTO {
  const tools = r.tools ? safeJsonParse<string[]>(r.tools) : undefined;
  return {
    id: r.id,
    name: r.name,
    description: r.description ?? undefined,
    icon: r.icon ?? undefined,
    systemPrompt: r.systemPrompt,
    provider: r.provider as ProviderId,
    model: r.model,
    tools,
    temperature: r.temperature,
    isBuiltin: r.isBuiltin,
  };
}

export async function audit(
  userId: string | null,
  action: string,
  details?: string,
  ip?: string,
): Promise<void> {
  try {
    await db.auditLog.create({
      data: { userId, action, details, ip },
    });
  } catch (e) {
    console.error("[audit] failed:", e);
  }
}

// Upper bound on request bodies parsed by parseJson: prevents a client from
// buffering an arbitrarily large body into heap before zod schemas run.
export const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * Reads the request body while enforcing the byte cap, so chunked requests
 * (no `content-length`) cannot bypass it.
 */
async function readBodyCapped(req: Request, maxBytes: number): Promise<string | null> {
  if (!req.body) return "";
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let total = 0;
  try {
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        console.warn(`[api:parseJson] request body too large (>${maxBytes} bytes)`);
        await reader.cancel().catch(() => {});
        return null;
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } catch (e) {
    console.warn("[api:parseJson] body read failed", e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * Reads a request body as bytes while enforcing a byte cap (for multipart
 * uploads, where the body must be replayed into `formData()` — reading via
 * `req.formData()` directly would buffer unbounded input first). Returns
 * null when the cap is exceeded or the body cannot be read.
 */
export async function readRequestBodyBytesCapped(
  req: Request,
  maxBytes: number,
): Promise<ArrayBuffer | null> {
  if (!req.body) return new ArrayBuffer(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const buf = Buffer.concat(chunks);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

/** Upper bound for provider-response bodies read by API routes (models/title/inline-edit). */
export const MAX_PROVIDER_RESPONSE_BYTES = 5 * 1024 * 1024;

/**
 * Reads a (possibly hostile/slow-drip) response body up to `maxBytes`, then
 * cancels the reader — avoids buffering unbounded payloads from
 * user-configured provider endpoints. Returns "" past the cap.
 */
export async function readResponseBodyCapped(resp: Response, maxBytes: number): Promise<string> {
  const len = Number(resp.headers?.get?.("content-length") ?? "0");
  if (Number.isFinite(len) && (len < 0 || len > maxBytes)) {
    await resp.body?.cancel().catch(() => {});
    return "";
  }
  if (!resp.body || typeof resp.body.getReader !== "function") {
    // Bodyless response-like (e.g. mocked fetch results): fall back to the
    // text/json surface, still length-capped.
    try {
      if (typeof resp.text === "function") {
        const t = await resp.text();
        return t.length > maxBytes ? t.slice(0, maxBytes) : t;
      }
      if (typeof resp.json === "function") {
        const t = JSON.stringify(await resp.json());
        return t.length > maxBytes ? t.slice(0, maxBytes) : t;
      }
    } catch {
      return "";
    }
    return "";
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const reader = resp.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    }
  } catch {
    return "";
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function parseJson<T = unknown>(req: Request): Promise<T | null> {
  const contentLength = req.headers.get("content-length");
  if (contentLength) {
    const len = Number(contentLength);
    if (!Number.isFinite(len) || len < 0 || len > MAX_REQUEST_BODY_BYTES) {
      console.warn(`[api:parseJson] request body too large: ${len} bytes`);
      return null;
    }
  }
  const text = await readBodyCapped(req, MAX_REQUEST_BODY_BYTES);
  if (!text) return null;
  const parsed = safeJsonParse<T>(text);
  if (parsed === undefined) {
    console.warn("[api:parseJson] malformed JSON body");
    return null;
  }
  return parsed ?? null;
}

