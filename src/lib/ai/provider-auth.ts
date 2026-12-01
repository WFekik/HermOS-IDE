import { db } from "@/lib/db";
import { decrypt } from "@/lib/encryption";
import { getProvider, PROVIDERS } from "@/lib/ai/providers";
import { resolveProviderBaseUrl } from "@/lib/ai/provider-payloads";
import {
  CopilotAuthError,
  exchangeCopilotToken,
  invalidateCopilotToken,
  parseCopilotStoredCredential,
} from "@/lib/ai/copilot-auth";
import type { ProviderId } from "@/lib/types";

export class ProviderAuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 401, code = "PROVIDER_AUTH_ERROR") {
    super(message);
    this.name = "ProviderAuthError";
    this.status = status;
    this.code = code;
  }
}

export interface StoredProviderKeyRow {
  id: string;
  provider: string;
  encryptedKey: string;
  baseUrl: string | null;
  models: string | null;
  isActive: boolean;
}

export interface ResolvedProviderAuth {
  provider: ProviderId;
  /** Token or API key ready for upstream Authorization / x-api-key headers ("" for keyless local servers). */
  apiKey: string;
  /** Resolved inference API base URL (for Copilot, dynamic `endpoints.api`). */
  baseUrl: string;
  /** Long-lived secret (e.g. Copilot OAuth token) kept server-side for cache invalidation only. */
  rawSecret?: string;
  enterpriseDomain?: string;
  expiresAt?: number;
  /** Persisted models JSON column from ProviderKey when a row exists. */
  modelsJson?: string | null;
  row: StoredProviderKeyRow | null;
  /** Force-refreshes ephemeral credentials (e.g. after upstream HTTP 401 on GitHub Copilot). */
  refreshAuth?: () => Promise<ResolvedProviderAuth | null>;
}

export interface ResolveProviderAuthOptions {
  /** Throw `ProviderAuthError` on missing/inactive/undecryptable keys instead of returning `null`. */
  throwOnError?: boolean;
  /** Bypass cached Copilot session token and exchange a fresh one. */
  forceRefresh?: boolean;
  /** Return `null` instead of throwing if Copilot token exchange fails. */
  suppressExchangeError?: boolean;
}

export async function resolveProviderAuthFromPlaintext(
  provider: ProviderId,
  rawSecret: string,
  storedBaseUrl?: string | null,
  options: Pick<ResolveProviderAuthOptions, "forceRefresh"> = {},
): Promise<{
  apiKey: string;
  baseUrl: string;
  rawSecret?: string;
  enterpriseDomain?: string;
  expiresAt?: number;
}> {
  if (provider === "github-copilot") {
    const { oauthToken, enterpriseDomain } = parseCopilotStoredCredential(rawSecret, storedBaseUrl);
    if (options.forceRefresh) {
      invalidateCopilotToken(oauthToken, enterpriseDomain);
    }
    try {
      const session = await exchangeCopilotToken(oauthToken, enterpriseDomain, {
        forceRefresh: options.forceRefresh,
      });
      return {
        apiKey: session.token,
        baseUrl: session.apiBaseUrl,
        rawSecret: oauthToken,
        enterpriseDomain,
        expiresAt: session.expiresAt,
      };
    } catch (err) {
      if (err instanceof CopilotAuthError) {
        throw new ProviderAuthError(err.message, err.status, err.code);
      }
      throw new ProviderAuthError(
        err instanceof Error ? err.message : "Failed to exchange GitHub Copilot token.",
        502,
        "COPILOT_EXCHANGE_FAILED",
      );
    }
  }

  return {
    apiKey: rawSecret,
    baseUrl: resolveProviderBaseUrl(provider, storedBaseUrl),
  };
}

/**
 * Resolves effective credentials and inference base URL for `(userId, provider)` across
 * BYOK, keyless local servers, custom OpenAI-compatible endpoints, and GitHub Copilot OAuth.
 */
export async function resolveProviderAuth(
  userId: string,
  provider: ProviderId,
  options: ResolveProviderAuthOptions = {},
): Promise<ResolvedProviderAuth | null> {
  const info = getProvider(provider) ?? PROVIDERS[provider];
  if (!info) {
    if (options.throwOnError) {
      throw new ProviderAuthError("Unknown provider.", 400, "UNKNOWN_PROVIDER");
    }
    return null;
  }

  const keyless = info.requiresKey === false;
  const row = (await db.providerKey.findUnique({
    where: { userId_provider: { userId, provider } },
  })) as StoredProviderKeyRow | null;
  const storedBaseUrl = resolveProviderBaseUrl(provider, row?.baseUrl);

  if (keyless) {
    if (!storedBaseUrl) {
      if (options.throwOnError) {
        throw new ProviderAuthError(`No base URL configured for ${info.name}.`, 400, "MISSING_BASE_URL");
      }
      return null;
    }
    return {
      provider,
      apiKey: "",
      baseUrl: storedBaseUrl,
      modelsJson: row?.models ?? null,
      row,
    };
  }

  if (!row || !row.isActive || !row.encryptedKey) {
    if (options.throwOnError) {
      throw new ProviderAuthError(`No API key saved for ${info.name}.`, 401, "NO_API_KEY");
    }
    return null;
  }

  let decrypted: string;
  try {
    decrypted = decrypt(row.encryptedKey);
  } catch {
    if (options.throwOnError) {
      throw new ProviderAuthError(
        `Saved credentials for ${info.name} could not be decrypted. Please reconnect or re-save.`,
        401,
        "KEY_DECRYPT_FAILED",
      );
    }
    return null;
  }

  if (provider === "github-copilot") {
    try {
      const resolved = await resolveProviderAuthFromPlaintext(provider, decrypted, row.baseUrl, {
        forceRefresh: options.forceRefresh,
      });
      return {
        provider,
        apiKey: resolved.apiKey,
        baseUrl: resolved.baseUrl,
        rawSecret: resolved.rawSecret,
        enterpriseDomain: resolved.enterpriseDomain,
        expiresAt: resolved.expiresAt,
        modelsJson: row.models,
        row,
        refreshAuth: () =>
          resolveProviderAuth(userId, provider, {
            ...options,
            forceRefresh: true,
          }),
      };
    } catch (err) {
      if (options.suppressExchangeError && !options.throwOnError) {
        return null;
      }
      throw err;
    }
  }

  return {
    provider,
    apiKey: decrypted,
    baseUrl: storedBaseUrl,
    modelsJson: row.models,
    row,
  };
}
