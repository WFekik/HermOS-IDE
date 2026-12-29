import { describe, it, expect, vi, afterEach } from "vitest";
import type * as SsrfModule from "./ssrf";

vi.mock("dns/promises", () => ({
  lookup: vi.fn(async (host: string) => {
    if (host === "example.com" || host === "redirected.example.com") {
      return [{ address: "93.184.216.34", family: 4 }];
    }
    if (host === "internal.local") {
      return [{ address: "127.0.0.1", family: 4 }];
    }
    if (host === "mixed.local") {
      return [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ];
    }
    const code = host === "transient-dns.local" ? "EAI_AGAIN" : "ENOTFOUND";
    const err = new Error(code) as NodeJS.ErrnoException;
    err.code = code;
    throw err;
  }),
}));

async function loadSsrf(
  mode: "strict" | "default" | "lenient",
  opts: { desktop?: boolean; range?: [number, number] } = {},
): Promise<typeof SsrfModule> {
  vi.resetModules();
  const env = mode === "strict" ? "true" : mode === "lenient" ? "false" : "";
  vi.stubEnv("SSRF_BLOCK_PRIVATE", env);
  vi.stubEnv("HERMOS_DESKTOP", opts.desktop ? "true" : "");
  if (opts.range) {
    vi.stubEnv("HERMOS_DESKTOP_PORT_RANGE_START", String(opts.range[0]));
    vi.stubEnv("HERMOS_DESKTOP_PORT_RANGE_END", String(opts.range[1]));
  }
  return import("./ssrf");
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("parseIpv4Literal", () => {
  it("normalizes plain dotted quads", async () => {
    const m = await loadSsrf("lenient");
    expect(m.parseIpv4Literal("127.0.0.1")).toBe("127.0.0.1");
    expect(m.parseIpv4Literal("169.254.169.254")).toBe("169.254.169.254");
    expect(m.parseIpv4Literal("255.255.255.255")).toBe("255.255.255.255");
  });

  it("normalizes decimal / hex / octal single-number encodings", async () => {
    const m = await loadSsrf("lenient");
    expect(m.parseIpv4Literal("2130706433")).toBe("127.0.0.1");
    expect(m.parseIpv4Literal("0x7f000001")).toBe("127.0.0.1");
    expect(m.parseIpv4Literal("017700000001")).toBe("127.0.0.1");
  });

  it("normalizes short-dotted and per-part encoded forms", async () => {
    const m = await loadSsrf("lenient");
    expect(m.parseIpv4Literal("127.1")).toBe("127.0.0.1");
    expect(m.parseIpv4Literal("0177.0.0.1")).toBe("127.0.0.1");
    expect(m.parseIpv4Literal("0xa9fea9fe")).toBe("169.254.169.254");
    expect(m.parseIpv4Literal("127.0.0.1.")).toBe("127.0.0.1");
  });

  it("rejects non-IP hosts and malformed literals", async () => {
    const m = await loadSsrf("lenient");
    expect(m.parseIpv4Literal("example.com")).toBeNull();
    expect(m.parseIpv4Literal("999.1.1.1")).toBeNull();
    expect(m.parseIpv4Literal("1.2.3.4.5")).toBeNull();
    expect(m.parseIpv4Literal("1.2.3")).toBe("1.2.0.3");
  });
});

describe("classifyIpv6", () => {
  it("classifies loopback, unspecified, and mapped forms", async () => {
    const m = await loadSsrf("lenient");
    expect(m.classifyIpv6("::1")).toBe("loopback");
    expect(m.classifyIpv6("[0:0:0:0:0:0:0:1]")).toBe("loopback");
    expect(m.classifyIpv6("::")).toBe("unspecified");
    expect(m.classifyIpv6("::ffff:127.0.0.1")).toBe("loopback");
    expect(m.classifyIpv6("::ffff:7f00:1")).toBe("loopback");
    expect(m.classifyIpv6("0:0:0:0:0:ffff:169.254.169.254")).toBe("linklocal");
  });

  it("classifies link-local, ULA, and site-local prefixes", async () => {
    const m = await loadSsrf("lenient");
    expect(m.classifyIpv6("fe80::1")).toBe("linklocal");
    expect(m.classifyIpv6("fc00::1")).toBe("private");
    expect(m.classifyIpv6("fd12:3456::1")).toBe("private");
    expect(m.classifyIpv6("fec0::1")).toBe("private");
    expect(m.classifyIpv6("2606:4700::1")).toBe("public");
  });
});

describe("checkUrlHost — default mode (fail-closed, local-AI allowlist)", () => {
  it("always blocks link-local / cloud metadata targets", async () => {
    const m = await loadSsrf("default");
    expect(await m.checkUrlHost("http://169.254.169.254/latest/meta-data/iam/")).toMatch(/link-local|metadata/);
    expect(await m.checkUrlHost("http://169.254.169.253/")).toMatch(/link-local|metadata/);
    expect(await m.checkUrlHost("http://[fe80::1]/")).toMatch(/link-local|metadata/);
    expect(await m.checkUrlHost("http://[::ffff:169.254.169.254]/")).toMatch(/link-local|metadata/);
    expect(await m.checkUrlHost("http://169.254.169.254./")).toMatch(/link-local|metadata/);
    expect(await m.checkUrlHost("http://0xa9fea9fe/")).toMatch(/link-local|metadata/);
  });

  it("always blocks non-http(s) schemes", async () => {
    const m = await loadSsrf("default");
    expect(await m.checkUrlHost("file:///etc/passwd")).toMatch(/Only http\(s\)/);
    expect(await m.checkUrlHost("gopher://127.0.0.1:70/")).toMatch(/Only http\(s\)/);
    expect(await m.checkUrlHost("javascript://alert(1)")).toMatch(/Only http\(s\)/);
    expect(await m.checkUrlHost("ftp://169.254.169.254/")).toMatch(/Only http\(s\)/);
    expect(await m.checkUrlHost("data:text/html,x")).toMatch(/Only http\(s\)/);
    expect(await m.checkUrlHost("//169.254.169.254/")).toMatch(/Invalid URL/);
  });

  it("allows loopback dev hosts (localhost, *.localhost, 127.x, ::1 + mapped forms) and blocks 0.0.0.0 / ::", async () => {
    const m = await loadSsrf("default");
    expect(await m.checkUrlHost("http://127.0.0.1:3001/")).toBeNull();
    expect(await m.checkUrlHost("http://localhost/")).toBeNull();
    expect(await m.checkUrlHost("http://app.localhost:3001/")).toBeNull();
    expect(await m.checkUrlHost("http://localhost:11434/")).toBeNull();
    expect(await m.checkUrlHost("http://[::1]/")).toBeNull();
    expect(await m.checkUrlHost("http://[::1]:11434/")).toBeNull();
    expect(await m.checkUrlHost("http://[::ffff:127.0.0.1]/")).toBeNull();
    expect(await m.checkUrlHost("http://[::ffff:7f00:1]/")).toBeNull();
    expect(await m.checkUrlHost("http://127.0.0.1:4000/")).toBeNull();
    expect(await m.checkUrlHost("http://localhost:4200/")).toBeNull();
    expect(await m.checkUrlHost("http://localhost:4321/")).toBeNull();
    expect(await m.checkUrlHost("http://127.0.0.1:5174/")).toBeNull();
    expect(await m.checkUrlHost("http://localhost:6006/")).toBeNull();
    expect(await m.checkUrlHost("http://127.0.0.1:8888/v1")).toBeNull();
    expect(await m.checkUrlHost("http://localhost:9000/")).toBeNull();
    // Default HermOS port (3000) is blocked even when process.env.PORT is unset.
    expect(await m.checkUrlHost("http://127.0.0.1:3000/")).toMatch(/own port/);
    expect(await m.checkUrlHost("http://localhost:3000/api")).toMatch(/own port/);
    // Unspecified addresses are never valid targets.
    expect(await m.checkUrlHost("http://0.0.0.0/")).toMatch(/unspecified/);
    expect(await m.checkUrlHost("http://[::]/")).toMatch(/unspecified/);
    // The self-port refusal applies to public hostnames too: a name that
    // resolves to loopback only at connect time cannot reach our own API.
    expect(await m.checkUrlHost("http://example.com:3000/")).toMatch(/own port/);
    expect(await m.checkUrlHost("https://example.com:3000/x")).toMatch(/own port/);
  });

  it("allows all loopback ports except HermOS own PORT outside desktop mode", async () => {
    vi.stubEnv("PORT", "3009");
    const m = await loadSsrf("default");
    expect(await m.checkUrlHost("http://127.0.0.1:6379/")).toBeNull();
    expect(await m.checkUrlHost("http://localhost:22/")).toBeNull();
    expect(await m.checkUrlHost("http://127.0.0.1:5432/")).toBeNull();
    expect(await m.checkUrlHost("http://127.0.0.1:3306/")).toBeNull();
    expect(await m.checkUrlHost("http://127.0.0.1:3009/")).toMatch(/own port/);
    expect(await m.checkUrlHost("http://localhost:3009/api")).toMatch(/own port/);
    // Sibling dev ports (including 3000) remain reachable when PORT=3009
    expect(await m.checkUrlHost("http://127.0.0.1:3000/")).toBeNull();
    expect(await m.checkUrlHost("http://127.0.0.1:3001/")).toBeNull();
  });

  it("blocks the entire HermOS desktop port range (3001-3999) on loopback hosts in desktop mode", async () => {
    const m = await loadSsrf("default", { desktop: true });
    // Range boundaries and interior ports are all refused — the sidecar may
    // land on any of them, so a prompt-injected agent must not reach them.
    expect(await m.checkUrlHost("http://127.0.0.1:3001/")).toMatch(/desktop range/);
    expect(await m.checkUrlHost("http://localhost:3500/api")).toMatch(/desktop range/);
    expect(await m.checkUrlHost("http://127.0.0.1:3999/")).toMatch(/desktop range/);
    expect(await m.checkUrlHost("http://[::1]:3001/")).toMatch(/desktop range/);
    // Ports outside the range stay reachable (local-AI allowlist behavior);
    // the default self port (3000) keeps its dedicated refusal.
    expect(await m.checkUrlHost("http://127.0.0.1:6379/")).toBeNull();
    expect(await m.checkUrlHost("http://localhost:22/")).toBeNull();
    expect(await m.checkUrlHost("http://127.0.0.1:5432/")).toBeNull();
    expect(await m.checkUrlHost("http://127.0.0.1:4100/")).toBeNull();
    expect(await m.checkUrlHost("http://127.0.0.1:3000/")).toMatch(/own port/);
  });

  it("honors the desktop range published by the shell env", async () => {
    const m = await loadSsrf("default", { desktop: true, range: [5001, 5005] });
    expect(await m.checkUrlHost("http://127.0.0.1:5003/")).toMatch(/desktop range/);
    expect(await m.checkUrlHost("http://127.0.0.1:3001/")).toBeNull();
  });

  it("blocks RFC1918 and other loopback-adjacent ranges by default", async () => {
    const m = await loadSsrf("default");
    expect(await m.checkUrlHost("http://10.0.0.5/")).toMatch(/private\/internal/);
    expect(await m.checkUrlHost("http://192.168.1.1/")).toMatch(/private\/internal/);
    expect(await m.checkUrlHost("http://172.16.0.1/")).toMatch(/private\/internal/);
    expect(await m.checkUrlHost("http://[fc00::1]/")).toMatch(/private\/internal/);
    expect(await m.checkUrlHost("http://[::ffff:10.0.0.5]/")).toMatch(/private\/internal/);
  });

  it("catches encoded loopback literals and grants them allowlist access", async () => {
    const m = await loadSsrf("default");
    expect(await m.checkUrlHost("http://2130706433/")).toBeNull();
    expect(await m.checkUrlHost("http://0x7f000001/")).toBeNull();
    expect(await m.checkUrlHost("http://0177.0.0.1/")).toBeNull();
    expect(await m.checkUrlHost("http://127.1/")).toBeNull();
  });

  it("resolves hostnames via DNS; arbitrary names resolving to loopback stay blocked", async () => {
    const m = await loadSsrf("default");
    expect(await m.checkUrlHost("http://example.com/")).toBeNull();
    // `internal.local` resolves to 127.0.0.1 but is NOT an allowlisted name —
    // DNS-rebinding protection keeps it refused under the default policy.
    expect(await m.checkUrlHost("http://internal.local/")).toMatch(/private\/internal/);
  });
});

describe("checkUrlHost — lenient mode (SSRF_BLOCK_PRIVATE=false)", () => {
  it("allows loopback and RFC1918", async () => {
    const m = await loadSsrf("lenient", { desktop: true });
    // Lenient mode keeps its documented "private/loopback allowed" contract —
    // the desktop-range block only applies to the default/strict policies.
    expect(await m.checkUrlHost("http://127.0.0.1:3001/")).toBeNull();
    expect(await m.checkUrlHost("http://localhost/")).toBeNull();
    expect(await m.checkUrlHost("http://[::1]/")).toBeNull();
    expect(await m.checkUrlHost("http://10.0.0.5/")).toBeNull();
    expect(await m.checkUrlHost("http://192.168.1.1/")).toBeNull();
    expect(await m.checkUrlHost("http://172.16.0.1/")).toBeNull();
    expect(await m.checkUrlHost("http://internal.local/")).toBeNull();
  });

  it("catches encoded loopback literals", async () => {
    const m = await loadSsrf("lenient");
    expect(await m.checkUrlHost("http://2130706433/")).toBeNull();
    expect(await m.checkUrlHost("http://0x7f000001/")).toBeNull();
    expect(await m.checkUrlHost("http://0177.0.0.1/")).toBeNull();
    expect(await m.checkUrlHost("http://127.1/")).toBeNull();
    expect(await m.checkUrlHost("http://[::ffff:7f00:1]/")).toBeNull();
  });

  it("resolves hostnames via DNS", async () => {
    const m = await loadSsrf("lenient");
    expect(await m.checkUrlHost("http://example.com/")).toBeNull();
    expect(await m.checkUrlHost("http://internal.local/")).toBeNull();
  });
});

describe("checkUrlHost — strict mode (SSRF_BLOCK_PRIVATE=true)", () => {
  it("blocks RFC1918 but keeps the local-AI allowlist reachable", async () => {
    const m = await loadSsrf("strict");
    expect(await m.checkUrlHost("http://127.0.0.1:3001/")).toBeNull();
    expect(await m.checkUrlHost("http://localhost/")).toBeNull();
    expect(await m.checkUrlHost("http://[::1]/")).toBeNull();
    expect(await m.checkUrlHost("http://2130706433/")).toBeNull();
    expect(await m.checkUrlHost("http://10.0.0.5/")).toMatch(/private\/internal/);
    expect(await m.checkUrlHost("http://192.168.1.1/")).toMatch(/private\/internal/);
    expect(await m.checkUrlHost("http://172.31.0.1/")).toMatch(/private\/internal/);
    expect(await m.checkUrlHost("http://[fc00::1]/")).toMatch(/private\/internal/);
    expect(await m.checkUrlHost("http://internal.local/")).toMatch(/private\/internal/);
  });

  it("still blocks metadata and still allows public hosts", async () => {
    const m = await loadSsrf("strict");
    expect(await m.checkUrlHost("http://169.254.169.254/")).toMatch(/link-local|metadata/);
    expect(await m.checkUrlHost("http://[fe80::1]/")).toMatch(/link-local|metadata/);
    expect(await m.checkUrlHost("http://example.com/")).toBeNull();
    expect(await m.checkUrlHost("http://93.184.216.34/")).toBeNull();
  });

  it("blocks hostnames that resolve to any private address", async () => {
    const m = await loadSsrf("strict");
    expect(await m.checkUrlHost("http://mixed.local/")).toMatch(/private\/internal/);
  });

  it("blocks the desktop port range in strict desktop mode too", async () => {
    const m = await loadSsrf("strict", { desktop: true });
    expect(await m.checkUrlHost("http://127.0.0.1:3001/")).toMatch(/desktop range/);
    expect(await m.checkUrlHost("http://localhost:3999/")).toMatch(/desktop range/);
    expect(await m.checkUrlHost("http://127.0.0.1:6379/")).toBeNull();
  });
});

describe("assertUrlAllowed — resolver code propagation", () => {
  it("throws the resolver's own code so retries can tell NXDOMAIN from a resolver outage", async () => {
    const m = await loadSsrf("default");
    await expect(m.assertUrlAllowed("http://does-not-exist.example/")).rejects.toMatchObject({
      code: "ENOTFOUND",
    });
    await expect(m.assertUrlAllowed("http://transient-dns.local/")).rejects.toMatchObject({
      code: "EAI_AGAIN",
    });
    await expect(m.assertUrlAllowed("http://does-not-exist.example/")).rejects.toThrow(
      /DNS resolution failed/,
    );
  });

  it("throws a plain policy error (no resolver code) for blocked targets", async () => {
    const m = await loadSsrf("strict");
    const err = await m.assertUrlAllowed("http://10.0.0.5/").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/blocked by SSRF policy/);
    expect((err as { code?: string }).code).toBeUndefined();
  });
});

describe("fetchWithSsrf", () => {
  it("converts POST to GET on 301/302/303 redirects and strips auth across origins", async () => {
    const { fetchWithSsrf } = await import("@/lib/ai/ssrf-fetch");

    let callCount = 0;
    const capturedInits: RequestInit[] = [];

    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      callCount++;
      capturedInits.push(init ?? {});
      if (callCount === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://redirected.example.com/api" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    vi.stubGlobal("fetch", mockFetch);

    try {
      const resp = await fetchWithSsrf("https://example.com/api", {
        method: "POST",
        body: JSON.stringify({ data: 123 }),
        headers: {
          "authorization": "Bearer secret-token",
          "x-api-key": "secret-key",
          "content-type": "application/json",
        },
      });

      expect(resp.status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // Second hop should be converted to GET with no body
      expect(capturedInits[1].method).toBe("GET");
      expect(capturedInits[1].body).toBeUndefined();

      // Second hop is cross-origin -> auth headers stripped
      const secondHeaders = new Headers(capturedInits[1].headers);
      expect(secondHeaders.get("authorization")).toBeNull();
      expect(secondHeaders.get("x-api-key")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects when redirect limit is exceeded", async () => {
    const { fetchWithSsrf } = await import("@/lib/ai/ssrf-fetch");

    const mockFetch = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: "https://example.com/redirect" },
      });
    });

    vi.stubGlobal("fetch", mockFetch);

    try {
      await expect(
        fetchWithSsrf("https://example.com/start", { method: "GET" }),
      ).rejects.toThrow(/Exceeded maximum allowed redirects/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("propagates the caller AbortSignal to every redirect hop", async () => {
    const { fetchWithSsrf } = await import("@/lib/ai/ssrf-fetch");

    const capturedInits: RequestInit[] = [];
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      capturedInits.push(init ?? {});
      if (capturedInits.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://redirected.example.com/api" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    vi.stubGlobal("fetch", mockFetch);

    try {
      const controller = new AbortController();
      const resp = await fetchWithSsrf("https://example.com/api", {
        method: "GET",
        signal: controller.signal,
      });
      expect(resp.status).toBe(200);
      expect(capturedInits).toHaveLength(2);
      // The signal must survive the hop (spread via {...currentInit}) so a
      // mid-redirect abort cancels the downstream request under undici.
      expect(capturedInits[0].signal).toBe(controller.signal);
      expect(capturedInits[1].signal).toBe(controller.signal);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("throws a transient DNS resolution error on network drop without claiming SSRF block", async () => {
    const { assertUrlAllowed } = await import("./ssrf");
    await expect(assertUrlAllowed("https://unresolvable-drop.example.com/v1")).rejects.toThrow(
      /DNS resolution failed.*network may be offline/i,
    );
    try {
      await assertUrlAllowed("https://unresolvable-drop.example.com/v1");
    } catch (err: any) {
      expect(err.message).not.toMatch(/blocked by ssrf policy/i);
      expect(err.code).toBe("ENOTFOUND");
    }
  });

  it("still throws an SSRF policy error for HermOS own port or a private range", async () => {
    const { assertUrlAllowed } = await import("./ssrf");
    await expect(assertUrlAllowed("http://127.0.0.1:6379/")).resolves.toBeUndefined();
    await expect(assertUrlAllowed("http://169.254.169.254/")).rejects.toThrow(
      /URL blocked by SSRF policy/i,
    );
  });
});

describe("filterSsrfResolvedAddresses (getSsrfDispatcher lookup filter)", () => {
  it("strips trailing dots on hostname and restricts local-AI hosts to loopback only", async () => {
    const m = await loadSsrf("strict");
    const filtered = m.filterSsrfResolvedAddresses("localhost.", [
      { address: "127.0.0.1", family: 4 },
      { address: "::1", family: 6 },
      { address: "10.0.0.5", family: 4 },
      { address: "93.184.216.34", family: 4 },
      { address: "169.254.169.254", family: 4 },
      { address: "0.0.0.0", family: 4 },
    ]);
    expect(filtered).toEqual([
      { address: "127.0.0.1", family: 4 },
      { address: "::1", family: 6 },
    ]);
  });

  it("rejects DNS rebinding to loopback or private IPs for non-allowlisted hostnames", async () => {
    const m = await loadSsrf("strict");
    const filtered = m.filterSsrfResolvedAddresses("evil.example.com.", [
      { address: "127.0.0.1", family: 4 },
      { address: "192.168.1.1", family: 4 },
      { address: "93.184.216.34", family: 4 },
    ]);
    expect(filtered).toEqual([{ address: "93.184.216.34", family: 4 }]);
  });
});

describe("ssrfConnectLookup (dns.lookup contract)", () => {
  type LookupResult = {
    err: NodeJS.ErrnoException | null;
    address?: string | Array<{ address: string; family: number }>;
    family?: number;
  };

  function callLookup(
    m: typeof import("./ssrf"),
    hostname: string,
    options?: { all?: boolean; family?: number },
  ): Promise<LookupResult> {
    return new Promise((resolve) => {
      const done = (err: NodeJS.ErrnoException | null, address?: unknown, family?: number) =>
        resolve({ err, address: address as LookupResult["address"], family });
      if (options) m.ssrfConnectLookup(hostname, options, done);
      else m.ssrfConnectLookup(hostname, done);
    });
  }

  it("returns the addresses array when all:true", async () => {
    const m = await loadSsrf("strict");
    const res = await callLookup(m, "mixed.local", { all: true });
    expect(res.err).toBeNull();
    expect(res.address).toEqual([{ address: "93.184.216.34", family: 4 }]);
  });

  it("returns a single address/family pair by default", async () => {
    const m = await loadSsrf("strict");
    const res = await callLookup(m, "example.com");
    expect(res.err).toBeNull();
    expect(res.address).toBe("93.184.216.34");
    expect(res.family).toBe(4);
  });

  it("errors when every resolved address is filtered out", async () => {
    const m = await loadSsrf("strict");
    const res = await callLookup(m, "internal.local", { all: true });
    expect(res.err?.message).toContain("SSRF policy blocked all resolved addresses");
  });

  it("propagates DNS failures", async () => {
    const m = await loadSsrf("strict");
    const res = await callLookup(m, "nonexistent.local");
    expect(res.err?.code).toBe("ENOTFOUND");
  });

  it("honors options.family when requested", async () => {
    const m = await loadSsrf("strict");
    const v6 = await callLookup(m, "example.com", { family: 6 });
    expect(v6.err?.message).toContain("SSRF policy blocked all resolved addresses");
  });
});
