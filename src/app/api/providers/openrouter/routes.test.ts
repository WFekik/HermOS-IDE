import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  withRateLimit: vi.fn(),
  createOpenRouterAuthFlow: vi.fn(),
  completeOpenRouterCallback: vi.fn(),
  pollOpenRouterAuthFlow: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  requireUser: () => mocks.requireUser(),
}));

vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: (...args: unknown[]) => mocks.withRateLimit(...args),
  getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
}));

vi.mock("@/app/api/_lib/helpers", async () => {
  const actual = await vi.importActual<typeof import("@/app/api/_lib/helpers")>("@/app/api/_lib/helpers");
  return {
    ...actual,
    audit: (...args: unknown[]) => mocks.audit(...args),
  };
});

vi.mock("@/lib/ai/openrouter-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/ai/openrouter-auth")>("@/lib/ai/openrouter-auth");
  return {
    ...actual,
    createOpenRouterAuthFlow: (...args: unknown[]) => mocks.createOpenRouterAuthFlow(...args),
    completeOpenRouterCallback: (...args: unknown[]) => mocks.completeOpenRouterCallback(...args),
    pollOpenRouterAuthFlow: (...args: unknown[]) => mocks.pollOpenRouterAuthFlow(...args),
  };
});

import { POST as startPost } from "./start/route";
import { GET as callbackGet } from "./callback/route";
import { POST as pollPost } from "./poll/route";

describe("OpenRouter PKCE API routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({ id: "user-1", email: "dev@hermos.local" });
    mocks.withRateLimit.mockResolvedValue(null);
  });

  it("POST /start rejects callbackOrigin that mismatches req.nextUrl.origin", async () => {
    const req = new NextRequest("http://localhost:3000/api/providers/openrouter/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callbackOrigin: "https://attacker.example" }),
    });
    const res = await startPost(req);
    expect(res.status).toBe(400);
    expect(mocks.createOpenRouterAuthFlow).not.toHaveBeenCalled();
  });

  it("POST /start rejects loopback callbackOrigin on a different port", async () => {
    const req = new NextRequest("http://localhost:3001/api/providers/openrouter/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callbackOrigin: "http://127.0.0.1:9999" }),
    });
    const res = await startPost(req);
    expect(res.status).toBe(400);
    expect(mocks.createOpenRouterAuthFlow).not.toHaveBeenCalled();
  });

  it("POST /start accepts loopback alias on the same port (127.0.0.1 vs localhost)", async () => {
    mocks.createOpenRouterAuthFlow.mockReturnValue({
      state: "state_token_1234567890",
      authUrl: "https://openrouter.ai/auth?callback_url=http%3A%2F%2F127.0.0.1%3A3001",
      expiresIn: 600,
    });
    const req = new NextRequest("http://localhost:3001/api/providers/openrouter/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "127.0.0.1:3001" },
      body: JSON.stringify({ callbackOrigin: "http://127.0.0.1:3001" }),
    });
    const res = await startPost(req);
    expect(res.status).toBe(200);
    expect(mocks.createOpenRouterAuthFlow).toHaveBeenCalledWith("user-1", "http://127.0.0.1:3001");
  });

  it("POST /start rejects non-loopback origin even if Host header matches loopback", async () => {
    const req = new NextRequest("http://127.0.0.1:3001/api/providers/openrouter/start", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "127.0.0.1:3001" },
      body: JSON.stringify({ callbackOrigin: "https://evil.example" }),
    });
    const res = await startPost(req);
    expect(res.status).toBe(400);
    expect(mocks.createOpenRouterAuthFlow).not.toHaveBeenCalled();
  });

  it("POST /start initiates PKCE flow using server origin when origin matches", async () => {
    mocks.createOpenRouterAuthFlow.mockReturnValue({
      state: "state_token_1234567890",
      authUrl: "https://openrouter.ai/auth?callback_url=http%3A%2F%2Flocalhost%3A3000",
      expiresIn: 600,
    });
    const req = new NextRequest("http://localhost:3000/api/providers/openrouter/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callbackOrigin: "http://localhost:3000" }),
    });
    const res = await startPost(req);
    expect(res.status).toBe(200);
    expect(mocks.createOpenRouterAuthFlow).toHaveBeenCalledWith("user-1", "http://localhost:3000");
  });

  it("GET /callback enforces rate limiting, strict CSP, and XSS escaping", async () => {
    mocks.withRateLimit.mockResolvedValueOnce(new Response("Too Many Requests", { status: 429 }));
    const limitedReq = new NextRequest("http://localhost:3000/api/providers/openrouter/callback?state=s&code=c");
    expect((await callbackGet(limitedReq)).status).toBe(429);
    expect(mocks.withRateLimit).toHaveBeenCalledWith(
      limitedReq,
      "openrouter-callback",
      expect.any(Object),
    );

    mocks.completeOpenRouterCallback.mockResolvedValueOnce({
      ok: false,
      error: "<script>alert(1)</script>",
    });
    const errReq = new NextRequest("http://localhost:3000/api/providers/openrouter/callback?state=s&code=c");
    const errRes = await callbackGet(errReq);
    expect(errRes.status).toBe(400);
    expect(errRes.headers.get("Content-Security-Policy")).toBe("default-src 'none'; style-src 'unsafe-inline'");
    const body = await errRes.text();
    expect(body).not.toContain("<script>");
    expect(body).toContain("&lt;script&gt;");

    mocks.completeOpenRouterCallback.mockResolvedValueOnce({ ok: true, userId: "user-1" });
    const okReq = new NextRequest("http://localhost:3000/api/providers/openrouter/callback?state=s&code=c");
    const okRes = await callbackGet(okReq);
    expect(okRes.status).toBe(200);
    expect(mocks.audit).toHaveBeenCalledWith(
      "user-1",
      "provider_key_save",
      "provider=openrouter via=oauth_pkce",
      "127.0.0.1",
    );
  });

  it("GET /callback applies loopback gate without requiring the instance token", async () => {
    const previousToken = process.env.HERMOS_INSTANCE_TOKEN;
    process.env.HERMOS_INSTANCE_TOKEN = "callback-secret-token";
    try {
      mocks.completeOpenRouterCallback.mockResolvedValueOnce({ ok: true, userId: "user-1" });
      const okReq = new NextRequest("http://localhost:3000/api/providers/openrouter/callback?state=s&code=c");
      expect((await callbackGet(okReq)).status).toBe(200);

      const badHostReq = new NextRequest("http://localhost:3000/api/providers/openrouter/callback?state=s&code=c", {
        headers: { host: "evil.example" },
      });
      const badHostRes = await callbackGet(badHostReq);
      expect(badHostRes.status).toBe(403);
      expect(badHostRes.headers.get("Content-Security-Policy")).toBe("default-src 'none'; style-src 'unsafe-inline'");
      expect(mocks.completeOpenRouterCallback).toHaveBeenCalledTimes(1);
    } finally {
      if (previousToken === undefined) delete process.env.HERMOS_INSTANCE_TOKEN;
      else process.env.HERMOS_INSTANCE_TOKEN = previousToken;
    }
  });

  it("GET /callback rejects non-loopback forwarded clients when TRUST_PROXY is enabled", async () => {
    const previousTrustProxy = process.env.TRUST_PROXY;
    process.env.TRUST_PROXY = "true";
    try {
      const req = new NextRequest("http://localhost:3000/api/providers/openrouter/callback?state=s&code=c", {
        headers: { "x-forwarded-for": "203.0.113.9" },
      });
      const res = await callbackGet(req);
      expect(res.status).toBe(403);
      expect(mocks.completeOpenRouterCallback).not.toHaveBeenCalled();
    } finally {
      if (previousTrustProxy === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = previousTrustProxy;
    }
  });

  it("GET /callback returns controlled HTML 500 when callback completion throws", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mocks.completeOpenRouterCallback.mockRejectedValueOnce(new Error("boom"));
      const req = new NextRequest("http://localhost:3000/api/providers/openrouter/callback?state=s&code=c");
      const res = await callbackGet(req);
      expect(res.status).toBe(500);
      expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; style-src 'unsafe-inline'");
      const body = await res.text();
      expect(body).toContain("OpenRouter sign-in failed");
      expect(body).not.toContain("boom");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("POST /poll delegates user-bound state lookup", async () => {
    mocks.pollOpenRouterAuthFlow.mockReturnValue({ status: "authorized" });
    const req = new NextRequest("http://localhost:3000/api/providers/openrouter/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: "state_token_1234567890" }),
    });
    const res = await pollPost(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "authorized" });
    expect(mocks.pollOpenRouterAuthFlow).toHaveBeenCalledWith("user-1", "state_token_1234567890");
  });
});
