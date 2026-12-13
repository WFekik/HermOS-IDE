import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { proxy, config } from "./proxy";

describe("proxy CSP", () => {
  it("mints a nonce CSP without unsafe-inline scripts", () => {
    const req = new NextRequest("http://127.0.0.1:3000/");
    const res = proxy(req);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
    const scriptSrc = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src")) ?? "";
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).toMatch(/'(wasm-)?unsafe-eval'/);
    // No HSTS over plain loopback HTTP.
    expect(res.headers.get("strict-transport-security")).toBeNull();
  });

  it("sets HSTS only for HTTPS requests, honoring X-Forwarded-Proto only behind a trusted proxy", () => {
    const untrusted = new NextRequest("http://127.0.0.1:3000/", {
      headers: { "x-forwarded-proto": "https" },
    });
    expect(proxy(untrusted).headers.get("strict-transport-security")).toBeNull();

    const prev = process.env.TRUST_PROXY;
    process.env.TRUST_PROXY = "true";
    try {
      const trusted = new NextRequest("http://127.0.0.1:3000/", {
        headers: { "x-forwarded-proto": "https" },
      });
      expect(proxy(trusted).headers.get("strict-transport-security")).toContain("max-age=");
    } finally {
      if (prev === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = prev;
    }
  });

  it("excludes API and static routes via matcher", () => {
    const matcher = (config as { matcher: Array<{ source: string }> }).matcher;
    expect(matcher[0].source).toContain("api");
    expect(matcher[0].source).toContain("_next/static");
  });
});
