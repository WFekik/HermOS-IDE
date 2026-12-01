import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchWithSsrf: vi.fn(),
  assertUrlAllowed: vi.fn(async () => undefined),
}));

vi.mock("@/lib/ai/ssrf-fetch", () => ({
  fetchWithSsrf: (...args: unknown[]) => mocks.fetchWithSsrf(...args),
}));

vi.mock("@/lib/ssrf", () => ({
  assertUrlAllowed: (...args: unknown[]) => mocks.assertUrlAllowed(...args),
}));

import {
  CopilotAuthError,
  DEFAULT_COPILOT_API_BASE_URL,
  GITHUB_COPILOT_CLIENT_ID,
  GITHUB_COPILOT_EDITOR_VERSION,
  GITHUB_COPILOT_PLUGIN_VERSION,
  GITHUB_COPILOT_USER_AGENT,
  clearCopilotTokenCache,
  exchangeCopilotToken,
  invalidateCopilotToken,
  normalizeEnterpriseDomain,
  parseCopilotStoredCredential,
  pollCopilotDeviceFlow,
  serializeCopilotSecret,
  startCopilotDeviceFlow,
} from "./copilot-auth";

describe("copilot-auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCopilotTokenCache();
    mocks.assertUrlAllowed.mockResolvedValue(undefined);
  });

  describe("normalizeEnterpriseDomain", () => {
    it("accepts blank or github.com as public GitHub (undefined)", () => {
      expect(normalizeEnterpriseDomain(undefined)).toBeUndefined();
      expect(normalizeEnterpriseDomain("")).toBeUndefined();
      expect(normalizeEnterpriseDomain("   ")).toBeUndefined();
      expect(normalizeEnterpriseDomain("github.com")).toBeUndefined();
      expect(normalizeEnterpriseDomain("https://github.com/")).toBeUndefined();
    });

    it("normalizes valid HTTPS GitHub Enterprise domains", () => {
      expect(normalizeEnterpriseDomain("company.ghe.com")).toBe("company.ghe.com");
      expect(normalizeEnterpriseDomain("https://GitHub.Acme-Corp.com/")).toBe("github.acme-corp.com");
    });

    it("rejects non-https schemes, paths, credentials, ports, IPs, and internal hosts", () => {
      const invalidInputs = [
        "http://company.ghe.com",
        "javascript:alert(1)",
        "company.ghe.com/api/v3",
        "company.ghe.com?foo=bar",
        "company.ghe.com#frag",
        "user:pass@company.ghe.com",
        "company.ghe.com:8443",
        "127.0.0.1",
        "169.254.169.254",
        "[::1]",
        "localhost",
        "auth.localhost",
        "ghe.local",
        "metadata.internal",
        "not_a_domain",
        "api.github.com",
        "api.individual.githubcopilot.com",
      ];
      for (const bad of invalidInputs) {
        expect(() => normalizeEnterpriseDomain(bad)).toThrow(CopilotAuthError);
      }
    });
  });

  describe("credential parsing & serialization", () => {
    it("parses JSON payload with oauthToken and optional enterpriseDomain", () => {
      const raw = serializeCopilotSecret("ghu_secret_123", "https://acme.ghe.com/");
      expect(parseCopilotStoredCredential(raw)).toEqual({
        oauthToken: "ghu_secret_123",
        enterpriseDomain: "acme.ghe.com",
      });
    });

    it("parses plain token string and falls back to enterprise storedBaseUrl when non-copilot", () => {
      expect(parseCopilotStoredCredential("ghu_plain_token")).toEqual({
        oauthToken: "ghu_plain_token",
        enterpriseDomain: undefined,
      });
      expect(parseCopilotStoredCredential("ghu_plain_token", "https://acme.ghe.com")).toEqual({
        oauthToken: "ghu_plain_token",
        enterpriseDomain: "acme.ghe.com",
      });
      expect(
        parseCopilotStoredCredential("ghu_plain_token", DEFAULT_COPILOT_API_BASE_URL),
      ).toEqual({
        oauthToken: "ghu_plain_token",
        enterpriseDomain: undefined,
      });
    });
  });

  describe("OAuth Device Flow", () => {
    it("starts device flow against github.com and enterprise host", async () => {
      mocks.fetchWithSsrf.mockResolvedValue({
        ok: true,
        json: async () => ({
          device_code: "dev_123",
          user_code: "ABCD-EFGH",
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 5,
        }),
      });

      const res = await startCopilotDeviceFlow({ enterpriseDomain: "https://acme.ghe.com" });
      expect(res).toEqual({
        deviceCode: "dev_123",
        userCode: "ABCD-EFGH",
        verificationUri: "https://github.com/login/device",
        expiresIn: 900,
        interval: 5,
        enterpriseDomain: "acme.ghe.com",
      });
      expect(mocks.fetchWithSsrf).toHaveBeenCalledWith(
        "https://acme.ghe.com/login/device/code",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ client_id: GITHUB_COPILOT_CLIENT_ID, scope: "read:user" }),
        }),
      );
    });

    it("normalizes pending, slow_down, expired, denied, and authorized poll states", async () => {
      mocks.fetchWithSsrf
        .mockResolvedValueOnce({ ok: true, json: async () => ({ error: "authorization_pending" }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ error: "slow_down", interval: 10 }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ error: "expired_token", error_description: "expired" }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ error: "access_denied", error_description: "denied" }) })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ access_token: "gho_abc", token_type: "bearer", scope: "read:user" }),
        });

      await expect(pollCopilotDeviceFlow({ deviceCode: "d1" })).resolves.toEqual({ status: "pending" });
      await expect(pollCopilotDeviceFlow({ deviceCode: "d1" })).resolves.toEqual({ status: "slow_down", interval: 10 });
      await expect(pollCopilotDeviceFlow({ deviceCode: "d1" })).resolves.toEqual({
        status: "expired",
        errorDescription: "expired",
      });
      await expect(pollCopilotDeviceFlow({ deviceCode: "d1" })).resolves.toEqual({
        status: "denied",
        errorDescription: "denied",
      });
      await expect(pollCopilotDeviceFlow({ deviceCode: "d1" })).resolves.toEqual({
        status: "authorized",
        oauthToken: "gho_abc",
        tokenType: "bearer",
        scope: "read:user",
      });
    });
  });

  describe("exchangeCopilotToken", () => {
    it("exchanges OAuth token, sends required headers, uses endpoints.api, caches & dedupes single-flight", async () => {
      const futureSec = Math.floor((Date.now() + 30 * 60_000) / 1000);
      mocks.fetchWithSsrf.mockResolvedValue({
        ok: true,
        json: async () => ({
          token: "tid=jwt_token_1",
          expires_at: futureSec,
          endpoints: { api: "https://api.enterprise.githubcopilot.com/" },
        }),
      });

      const [r1, r2] = await Promise.all([
        exchangeCopilotToken("ghu_test_1"),
        exchangeCopilotToken("ghu_test_1"),
      ]);
      expect(mocks.fetchWithSsrf).toHaveBeenCalledTimes(1);
      expect(mocks.fetchWithSsrf).toHaveBeenCalledWith(
        "https://api.github.com/copilot_internal/v2/token",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({
            Authorization: "token ghu_test_1",
            "Editor-Version": GITHUB_COPILOT_EDITOR_VERSION,
            "Editor-Plugin-Version": GITHUB_COPILOT_PLUGIN_VERSION,
            "User-Agent": GITHUB_COPILOT_USER_AGENT,
          }),
        }),
      );
      expect(r1.token).toBe("tid=jwt_token_1");
      expect(r1.apiBaseUrl).toBe("https://api.enterprise.githubcopilot.com");
      expect(r2).toEqual(r1);

      const r3 = await exchangeCopilotToken("ghu_test_1");
      expect(mocks.fetchWithSsrf).toHaveBeenCalledTimes(1);
      expect(r3.token).toBe("tid=jwt_token_1");
    });

    it("proactively refreshes tokens with <120s remaining and supports invalidateCopilotToken", async () => {
      const soonSec = Math.floor((Date.now() + 60_000) / 1000);
      const laterSec = Math.floor((Date.now() + 30 * 60_000) / 1000);
      mocks.fetchWithSsrf
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ token: "jwt_soon", expires_at: soonSec }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ token: "jwt_fresh", expires_at: laterSec }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ token: "jwt_after_401", expires_at: laterSec }),
        });

      const first = await exchangeCopilotToken("ghu_test_2");
      expect(first.apiBaseUrl).toBe(DEFAULT_COPILOT_API_BASE_URL);

      const second = await exchangeCopilotToken("ghu_test_2");
      expect(second.token).toBe("jwt_fresh");
      expect(mocks.fetchWithSsrf).toHaveBeenCalledTimes(2);

      invalidateCopilotToken("ghu_test_2");
      const third = await exchangeCopilotToken("ghu_test_2");
      expect(third.token).toBe("jwt_after_401");
      expect(mocks.fetchWithSsrf).toHaveBeenCalledTimes(3);
    });

    it("rejects unsafe endpoints.api returned by upstream", async () => {
      mocks.assertUrlAllowed.mockRejectedValueOnce(new Error("URL blocked by SSRF policy"));
      mocks.fetchWithSsrf.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          token: "jwt_bad",
          expires_at: Math.floor((Date.now() + 1800_000) / 1000),
          endpoints: { api: "https://169.254.169.254" },
        }),
      });
      await expect(exchangeCopilotToken("ghu_bad_endpoint")).rejects.toThrow(/SSRF/);
    });
  });
});
