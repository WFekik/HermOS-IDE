import { lookup as dnsLookup } from "dns/promises";
import type { LookupFunction } from "net";
import { isIP } from "net";
import { Agent } from "undici";

/**
 * Shared SSRF policy for outbound HTTP/browser requests. Blocks link-local metadata ranges,
 * non-http schemes, and private RFC1918/loopback ranges via IP literal and DNS resolution checks.
 *
 * POLICY (fail-closed by default):
 *   - `SSRF_BLOCK_PRIVATE` unset or "true"  → strict: RFC1918/loopback/link-local/unspecified
 *     ranges are BLOCKED, EXCEPT well-known loopback dev/local-AI hosts (`localhost`,
 *     `localhost.localdomain`, `*.localhost`, `127.0.0.0/8`, `::1`, and IPv4-mapped loopback
 *     forms like `[::ffff:127.0.0.1]`), excluding HermOS IDE's own listening port.
 *     Unspecified addresses (`0.0.0.0`, `::`) are always blocked. Other local hostnames
 *     (e.g. a LAN Ollama box) require `SSRF_BLOCK_PRIVATE=false`.
 *   - `SSRF_BLOCK_PRIVATE=false` → lenient: private/loopback allowed (local-first IDE default
 *     behavior), metadata/link-local/unspecified and HermOS's own listening port are still
 *     blocked.
 *   - Cloud metadata addresses (169.254.169.254 etc.) are ALWAYS rejected, including
 *     encoded/octal/hex/mapped-IPv6 tricks of the same ranges.
 *   - The allowlist matches the *configured* host string, never DNS resolution results, so a
 *     hostile domain resolving to 127.0.0.1 cannot inherit localhost privileges (DNS rebinding).
 */

const isStrictPolicy = (): boolean => process.env.SSRF_BLOCK_PRIVATE !== "false";

type HostClass = "public" | "loopback" | "private" | "linklocal" | "unspecified";

const LINKLOCAL_V4_RE = /^169\.254\./;
const LOOPBACK_V4_RE = /^127\./;
const UNSPECIFIED_V4_RE = /^0\./;
const PRIVATE_V4_RE = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

/**
 * Normalize an IPv4 literal — including single-number (decimal, 0x hex,
 * leading-zero octal) and short-dotted forms that OS resolvers and Chromium
 * accept — to a dotted quad, or null when the host is not a numeric IPv4
 * literal.
 */
export function parseIpv4Literal(host: string): string | null {
  let h = host.toLowerCase();
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (!h || h.length > 64) return null;
  const parts = h.split(".");
  if (parts.length > 4) return null;
  const nums: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!/^(?:0x)?[0-9a-f]+$/.test(p) || p.length > 12) return null;
    let v: number;
    if (/^0x/.test(p)) v = Number.parseInt(p.slice(2), 16);
    else if (p.length > 1 && p.startsWith("0")) v = Number.parseInt(p, 8);
    else v = Number.parseInt(p, 10);
    if (!Number.isFinite(v) || v < 0) return null;
    const max = i === parts.length - 1 ? 2 ** (8 * (5 - parts.length)) - 1 : 255;
    if (v > max) return null;
    nums.push(v);
  }
  const octets = nums.slice(0, -1);
  let last = nums[nums.length - 1];
  const lastOctets: number[] = [];
  for (let i = 4 - octets.length; i > 0; i--) {
    lastOctets.unshift(last & 255);
    last = Math.floor(last / 256);
  }
  return [...octets, ...lastOctets].join(".");
}

function hexGroupsToIpv4(s: string): string | null {
  const groups = s.split(":");
  if (groups.length < 1 || groups.length > 2) return null;
  let v = 0;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    v = v * 0x10000 + Number.parseInt(g, 16);
  }
  if (v > 0xffffffff) return null;
  return `${(v >>> 24) & 255}.${(v >>> 16) & 255}.${(v >>> 8) & 255}.${v & 255}`;
}

export function classifyIpv4(ip: string): HostClass {
  if (LINKLOCAL_V4_RE.test(ip)) return "linklocal";
  if (LOOPBACK_V4_RE.test(ip)) return "loopback";
  if (UNSPECIFIED_V4_RE.test(ip)) return "unspecified";
  if (PRIVATE_V4_RE.test(ip)) return "private";
  return "public";
}

export function classifyIpv6(host: string): HostClass {
  let h = host.toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h === "::" || h === "0:0:0:0:0:0:0:0") return "unspecified";
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return "loopback";
  const lastColon = h.lastIndexOf(":");
  const tail = lastColon >= 0 ? h.slice(lastColon + 1) : h;
  if (tail.includes(".")) {
    const v4 = parseIpv4Literal(tail);
    if (v4) return classifyIpv4(v4);
    return "public";
  }
  const mapped = /^(?:::ffff|0:0:0:0:0:ffff):(.+)$/.exec(h);
  if (mapped) {
    const v4 = hexGroupsToIpv4(mapped[1]);
    if (v4) return classifyIpv4(v4);
    return "public";
  }
  if (/^fe[89ab][0-9a-f]:/.test(h)) return "linklocal";
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return "private";
  if (/^fe[c-f][0-9a-f]:/.test(h)) return "private";
  return "public";
}

/** Error message for a host class under the active policy, or null when allowed. */
export function hostClassError(cls: HostClass): string | null {
  if (cls === "linklocal" || cls === "unspecified") {
    return "Requests to link-local, metadata, or unspecified addresses are not allowed.";
  }
  if (isStrictPolicy() && (cls === "loopback" || cls === "private")) {
    return "Requests to private/internal networks are not allowed (set SSRF_BLOCK_PRIVATE=false to allow).";
  }
  return null;
}

/**
 * Well-known loopback hosts the app and integrated browser legitimately target
 * (local dev servers, Ollama, LM Studio, llama.cpp, vLLM …). Matched against
 * the CONFIGURED host string, never DNS-resolved addresses, so external domains
 * resolving to 127.0.0.1 (DNS rebinding) never inherit loopback privileges.
 * Unspecified addresses (`0.0.0.0`, `::`) are deliberately excluded.
 */
const LOCAL_LOOPBACK_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "127.0.0.1",
  "::1",
]);

function normalizeHostInput(host: string): string {
  let h = host.toLowerCase();
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  return h;
}

export function getSelfListeningPort(): number {
  const raw = process.env.PORT;
  if (raw) {
    const p = Number(raw);
    if (Number.isInteger(p) && p >= 1 && p <= 65535) return p;
  }
  for (let i = 0; i < process.argv.length; i++) {
    const arg = process.argv[i];
    let val: string | undefined;
    if (arg === "-p" || arg === "--port") {
      val = process.argv[i + 1];
    } else if (arg.startsWith("--port=")) {
      val = arg.slice("--port=".length);
    }
    if (val) {
      const p = Number(val);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) return p;
    }
  }
  return 3000;
}

function isLocalAiHost(host: string): boolean {
  const h = normalizeHostInput(host);
  if (LOCAL_LOOPBACK_HOSTS.has(h) || h.endsWith(".localhost")) return true;
  if (isIP(h) === 4 && LOOPBACK_V4_RE.test(h)) return true;
  // IPv4-mapped loopback forms: [::ffff:127.0.0.1], 0:0:0:0:0:ffff:127.0.0.1,
  // ::ffff:7f00:1 (hex-group form).
  const mapped = /^(?:::ffff|0:0:0:0:0:ffff):(.+)$/.exec(h);
  if (!mapped) return false;
  const inner = mapped[1];
  const hexForm = hexGroupsToIpv4(inner);
  if (hexForm && classifyIpv4(hexForm) === "loopback") return true;
  const dotted = parseIpv4Literal(inner);
  return dotted !== null && classifyIpv4(dotted) === "loopback";
}

/** Fallback range matching src-tauri/src/server.rs PORT_RANGE_START/END. */
const DEFAULT_DESKTOP_PORT_RANGE_START = 3001;
const DEFAULT_DESKTOP_PORT_RANGE_END = 3999;

function parsePortEnv(raw: string | undefined, fallback: number): number {
  const p = Number(raw);
  return Number.isInteger(p) && p >= 1 && p <= 65535 ? p : fallback;
}

/**
 * HermOS desktop port range, published by the Tauri shell as
 * HERMOS_DESKTOP_PORT_RANGE_START/END (single source: server.rs). Only
 * enforced in desktop mode: in dev/standalone there is no bundled sidecar
 * hiding anywhere in that range, and local dev servers legitimately use it.
 */
function desktopPortRange(): { start: number; end: number } | null {
  if (process.env.HERMOS_DESKTOP !== "true") return null;
  const start = parsePortEnv(
    process.env.HERMOS_DESKTOP_PORT_RANGE_START,
    DEFAULT_DESKTOP_PORT_RANGE_START,
  );
  const end = parsePortEnv(process.env.HERMOS_DESKTOP_PORT_RANGE_END, DEFAULT_DESKTOP_PORT_RANGE_END);
  return start <= end ? { start, end } : { start: DEFAULT_DESKTOP_PORT_RANGE_START, end: DEFAULT_DESKTOP_PORT_RANGE_END };
}

/** Combined policy: allowlist first, then class-based policy. */
function policyErrorFor(host: string, cls: HostClass, port?: number): string | null {
  // HermOS's own listening port is never a valid fetch target — for ANY
  // hostname, not just local-AI ones. The port comes from the URL itself, so
  // checking it here (before DNS-class policy) cannot be bypassed by a name
  // that resolves to loopback only at connect time.
  if (port !== undefined && port === getSelfListeningPort()) {
    return `Requests to HermOS IDE's own port (${port}) are blocked.`;
  }
  if (isLocalAiHost(host)) {
    // Desktop-range block applies to the default/strict policies only;
    // lenient mode keeps its documented "private/loopback allowed" contract.
    const range = isStrictPolicy() ? desktopPortRange() : null;
    if (port !== undefined && range && port >= range.start && port <= range.end) {
      return `Requests to loopback ports ${range.start}-${range.end} (HermOS desktop range) are blocked.`;
    }
    return null;
  }
  return hostClassError(cls);
}

interface HostCheckResult {
  /** Refusal reason, or null when the target is allowed. */
  reason: string | null;
  /** Underlying resolver code when the refusal was a DNS failure. */
  dnsCode?: string;
}

/**
 * Validate a URL against the SSRF policy: scheme (http/https only), host
 * literals (incl. encoded IP forms), and DNS resolution of every record.
 */
async function checkUrlHostDetailed(urlStr: string): Promise<HostCheckResult> {
  let u: URL;
  try {
    u = new URL(urlStr);
  } catch {
    return { reason: "Invalid URL." };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { reason: "Only http(s) URLs are allowed." };
  }
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  let host = u.hostname.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (!host) return { reason: "Invalid URL host." };
  if (host === "localhost" || host === "localhost.localdomain" || host.endsWith(".localhost")) {
    return { reason: policyErrorFor(host, "loopback", port) };
  }
  const literal = parseIpv4Literal(host);
  if (literal) return { reason: policyErrorFor(literal, classifyIpv4(literal), port) };
  if (isIP(host) === 6) return { reason: policyErrorFor(host, classifyIpv6(host), port) };
  if (isIP(host) === 4) return { reason: policyErrorFor(host, classifyIpv4(host), port) };
  try {
    const addrs = await dnsLookup(host, { all: true, verbatim: true });
    for (const a of addrs) {
      const cls = a.family === 6 ? classifyIpv6(a.address) : classifyIpv4(a.address);
      // Deliberately pass the ORIGINAL hostname, not the resolved address:
      // the local-AI allowlist must only match what the user configured, so
      // an attacker-controlled domain resolving to 127.0.0.1 is still refused
      // under the strict policy (DNS-rebinding protection).
      const err = policyErrorFor(host, cls, port);
      if (err) return { reason: err };
    }
  } catch (dnsErr: unknown) {
    // Fail-closed on DNS failure: an unresolvable host cannot be verified as
    // public. Allowing it would let an attacker probe internal DNS or exploit
    // TOCTOU where check-time NXDOMAIN / timeout becomes a private IP at
    // fetch-time (DNS rebinding). The fetch would fail anyway, but failing closed
    // here prevents the outbound attempt and closes the rebinding window.
    // Post-fetch IP re-verification is also performed in provider-fetch.ts
    // (redirect re-check) and should be added to any http_fetch / browser
    // tool paths that can be guided by untrusted page content.
    const code = (dnsErr as { code?: string })?.code;
    const codeSuffix = code ? ` (${code})` : "";
    return {
      reason: `DNS resolution failed — host is unresolvable or network offline${codeSuffix}; refusing request.`,
      dnsCode: code,
    };
  }
  return { reason: null };
}

/**
 * Validate a URL against the SSRF policy: scheme (http/https only), host
 * literals (incl. encoded IP forms), and DNS resolution of every record.
 * Returns an error message when the target is refused, null when allowed.
 */
export async function checkUrlHost(urlStr: string): Promise<string | null> {
  return (await checkUrlHostDetailed(urlStr)).reason;
}

/** Throw when `urlStr` violates the SSRF policy; resolve when allowed. */
export async function assertUrlAllowed(urlStr: string): Promise<void> {
  const { reason, dnsCode } = await checkUrlHostDetailed(urlStr);
  if (reason) {
    if (reason.startsWith("DNS resolution failed")) {
      let host = urlStr;
      try {
        host = new URL(urlStr).hostname;
      } catch {
        /* ignore invalid URL parse */
      }
      const err = new Error(
        `DNS resolution failed for host "${host}": network may be offline or host is unresolvable.`,
      );
      // Preserve the resolver code so retry logic can tell a permanently bad
      // hostname (ENOTFOUND) from a transient resolver outage (EAI_AGAIN).
      (err as { code?: string }).code = dnsCode ?? "ENOTFOUND";
      throw err;
    }
    throw new Error(`URL blocked by SSRF policy: ${reason}`);
  }
}

let _ssrfDispatcher: Agent | null = null;

/**
 * Filter DNS lookup results for `hostname` according to the active SSRF policy.
 * Normalizes trailing dots and brackets on `hostname` so allowlist checks work
 * consistently for FQDN-suffixed hosts (e.g. `localhost.`), and restricts
 * allowlisted local-AI hosts to `"loopback"` addresses only.
 */
export function filterSsrfResolvedAddresses(
  hostname: string,
  addrs: Array<{ address: string; family: number }>,
): Array<{ address: string; family: number }> {
  const normHost = normalizeHostInput(hostname);
  const localHost = isLocalAiHost(normHost);
  return addrs.filter((a) => {
    const cls = a.family === 6 ? classifyIpv6(a.address) : classifyIpv4(a.address);
    if (localHost) {
      return cls === "loopback";
    }
    if (cls === "linklocal" || cls === "unspecified") return false;
    if (isStrictPolicy() && (cls === "loopback" || cls === "private")) {
      return false;
    }
    return policyErrorFor(normHost, cls) === null;
  });
}

type SsrfLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

/**
 * `dns.lookup`-compatible callback for the SSRF dispatcher: resolves via
 * dns/promises, filters every answer through the SSRF policy, and honors the
 * lookup contract — `all: true` callers (net/tls connect with
 * autoSelectFamily) get the addresses array, everyone else gets the first
 * filtered (address, family) pair.
 */
export function ssrfConnectLookup(
  hostname: string,
  options: { all?: boolean; family?: number } | SsrfLookupCallback,
  callback?: SsrfLookupCallback,
): void {
  const cb = (typeof options === "function" ? options : callback) as SsrfLookupCallback;
  const wantsAll = typeof options === "object" && options !== null && options.all === true;
  const wantedFamily =
    typeof options === "object" && options !== null && (options.family === 4 || options.family === 6)
      ? options.family
      : 0;
  dnsLookup(hostname, { all: true, verbatim: true })
    .then((addrs) => {
      const safeAddrs = filterSsrfResolvedAddresses(hostname, addrs);
      const matchingAddrs =
        wantedFamily === 0 ? safeAddrs : safeAddrs.filter((a) => a.family === wantedFamily);
      if (matchingAddrs.length === 0) {
        cb(new Error(`SSRF policy blocked all resolved addresses for host: ${hostname}`));
        return;
      }
      if (wantsAll) {
        cb(null, matchingAddrs);
      } else {
        cb(null, matchingAddrs[0].address, matchingAddrs[0].family);
      }
    })
    .catch((err) => {
      cb(err as NodeJS.ErrnoException);
    });
}

/**
 * Returns an undici Agent configured with a custom DNS lookup callback.
 * When undici connects to any hostname, it validates all resolved IP addresses
 * against the SSRF policy before opening the socket.
 *
 * This closes the DNS-rebinding TOCTOU window on connection establishment while
 * preserving the original URL, SNI for TLS certificate validation, and Host header.
 */
export function getSsrfDispatcher(): Agent {
  if (!_ssrfDispatcher) {
    _ssrfDispatcher = new Agent({
      connections: 64,
      keepAliveTimeout: 60_000,
      keepAliveMaxTimeout: 120_000,
      // Delegate header/body deadlines to per-provider JS timeouts so undici's
      // 300s default never prematurely kills queued cloud or local models.
      headersTimeout: 0,
      bodyTimeout: 0,
      connect: {
        // Signature matches dns.lookup's callback contract (all → array,
        // otherwise single address/family); cast because our options union
        // is wider than net's LookupFunction overloads.
        lookup: ssrfConnectLookup as LookupFunction,
      },
    });
  }
  return _ssrfDispatcher;
}