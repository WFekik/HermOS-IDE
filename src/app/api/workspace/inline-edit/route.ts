import { NextRequest } from "next/server";
import { z } from "zod";
import path from "path";
import { requireUser } from "@/lib/session";
import { withRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import {
  parseJson,
  apiError,
  unauthorized,
  ok,
  withErrorHandler,
  readResponseBodyCapped,
  MAX_PROVIDER_RESPONSE_BYTES,
} from "@/app/api/_lib/helpers";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import { db } from "@/lib/db";
import { PROVIDERS, getProvider } from "@/lib/ai/providers";
import { ProviderAuthError, resolveProviderAuth } from "@/lib/ai/provider-auth";
import { parseModelsColumn } from "@/lib/provider-models";
import { noNulBytes, providerIdSchema } from "@/lib/validation";
import { MAX_FILE_BYTES } from "@/lib/workspace";
import type { ProviderId } from "@/lib/types";
import {
  buildProviderHeaders,
  refreshRequestId,
  isResponsesRequired,
  probeShouldFailoverProtocol,
  markResponsesRequired,
  clearResponsesRequired,
  buildResponsesRequestBody,
  resolveProviderUrls,
  describeProviderError,
  INLINE_EDIT_MAX_OUTPUT_TOKENS,
} from "@/lib/ai/provider-payloads";
import { parseNonStreamingResponse } from "@/lib/ai/tool-call-parser";

export const dynamic = "force-dynamic";

class InlineEditHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 502, code = "INLINE_EDIT_FAILED") {
    super(message);
    this.name = "InlineEditHttpError";
    this.status = status;
    this.code = code;
  }
}

const inlineEditSchema = z.object({
  path: z.string().trim().min(1).max(300).refine(noNulBytes, { message: "Invalid path." }),
  instruction: z.string().trim().min(1).max(2000),
  code: z.string().max(100_000),
  fullContent: z.string().max(MAX_FILE_BYTES).optional(),
  startLine: z.number().optional(),
  endLine: z.number().optional(),
  provider: providerIdSchema.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  conversationId: z.string().trim().min(1).max(64).optional(),
});

function getLanguageFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".ts": "TypeScript",
    ".tsx": "TypeScript React",
    ".js": "JavaScript",
    ".jsx": "JavaScript React",
    ".py": "Python",
    ".rs": "Rust",
    ".go": "Go",
    ".java": "Java",
    ".c": "C",
    ".cpp": "C++",
    ".cs": "C#",
    ".php": "PHP",
    ".rb": "Ruby",
    ".html": "HTML",
    ".css": "CSS",
    ".scss": "SCSS",
    ".json": "JSON",
    ".yaml": "YAML",
    ".yml": "YAML",
    ".md": "Markdown",
    ".sql": "SQL",
    ".sh": "Bash/Shell",
    ".bash": "Bash/Shell",
    ".zsh": "Zsh",
    ".ps1": "PowerShell",
    ".bat": "Batch",
    ".cmd": "Batch",
    ".dockerfile": "Dockerfile",
  };
  return map[ext] || (ext ? ext.replace(".", "") : "code");
}

function cleanCodeOutput(raw: string): string {
  let cleaned = raw.trim();
  const match = cleaned.match(/^```(?:[a-zA-Z0-9_#-]+)?\r?\n([\s\S]*?)\r?\n```$/);
  if (match) {
    cleaned = match[1];
  }
  return cleaned;
}

function firstEnabledModelId(modelsJson?: string | null): string | undefined {
  if (!modelsJson) return undefined;
  return parseModelsColumn(modelsJson).find((m) => m.enabled)?.id;
}

async function selectConfiguredTarget(
  userId: string,
  opts: { provider?: ProviderId; model?: string; conversationId?: string },
): Promise<{ provider: ProviderId; modelHint?: string }> {
  if (opts.provider) {
    return { provider: opts.provider, modelHint: opts.model };
  }

  if (opts.conversationId) {
    const conv = await db.conversation.findUnique({
      where: { id: opts.conversationId },
      select: { userId: true, provider: true, model: true },
    });
    if (conv && conv.userId === userId && conv.provider) {
      return {
        provider: conv.provider as ProviderId,
        modelHint: opts.model ?? conv.model,
      };
    }
  }

  const [activeKeys, recentConversations] = await Promise.all([
    db.providerKey.findMany({
      where: { userId, isActive: true },
      orderBy: { updatedAt: "desc" },
      select: { provider: true },
    }),
    db.conversation.findMany({
      where: { userId },
      orderBy: { updatedAt: "desc" },
      take: 5,
      select: { provider: true, model: true },
    }),
  ]);

  const activeSet = new Set(activeKeys.map((k) => k.provider));
  for (const conv of recentConversations) {
    if (!conv.provider) continue;
    const info = getProvider(conv.provider as ProviderId) ?? PROVIDERS[conv.provider as ProviderId];
    if (activeSet.has(conv.provider) || info?.requiresKey === false) {
      return {
        provider: conv.provider as ProviderId,
        modelHint: opts.model ?? conv.model,
      };
    }
  }

  if (activeKeys[0]?.provider) {
    return {
      provider: activeKeys[0].provider as ProviderId,
      modelHint: opts.model,
    };
  }

  throw new InlineEditHttpError(
    "No active AI provider configured. Connect a provider in Settings -> Providers.",
    400,
    "NO_PROVIDER",
  );
}

async function performAiInlineEdit(
  userId: string,
  filePath: string,
  instruction: string,
  code: string,
  opts: {
    fullContent?: string;
    startLine?: number;
    endLine?: number;
    provider?: ProviderId;
    model?: string;
    conversationId?: string;
  },
): Promise<string> {
  const target = await selectConfiguredTarget(userId, opts);
  const auth = await resolveProviderAuth(userId, target.provider, { throwOnError: true });
  if (!auth) {
    throw new InlineEditHttpError("Failed to resolve provider credentials.", 401, "NO_API_KEY");
  }

  const providerId = auth.provider;
  const info = getProvider(providerId) ?? PROVIDERS[providerId];
  const baseUrl = auth.baseUrl;
  if (!baseUrl) {
    throw new InlineEditHttpError(`No base URL configured for ${info?.name ?? providerId}.`, 400, "MISSING_BASE_URL");
  }

  const hinted = target.modelHint?.trim();
  const model =
    (hinted && hinted !== "auto" ? hinted : undefined) ||
    firstEnabledModelId(auth.modelsJson) ||
    info?.models?.[0]?.id;
  if (!model) {
    throw new InlineEditHttpError(
      `No enabled model configured for ${info?.name ?? providerId}. Fetch or enable a model in Settings -> Providers.`,
      400,
      "NO_MODEL",
    );
  }

  const lang = getLanguageFromPath(filePath);
  const systemPrompt = `You are an expert AI code editor. Modify the user's provided code snippet according to their instruction.
Rules:
- Output ONLY the replacement code snippet.
- Do NOT wrap your output in markdown code fences (\`\`\`).
- Do NOT include any explanations, preambles, or conversational commentary.
- Preserve existing style, indentation, and formatting.`;

  const { fullContent, startLine, endLine } = opts;
  const userPrompt = `File: ${filePath}
Language: ${lang}
${startLine && endLine ? `Lines: ${startLine}-${endLine}\n` : ""}${fullContent && fullContent !== code ? `Context snippet:\n${fullContent.slice(0, 1500)}\n\n` : ""}Instruction: ${instruction}

Target Code to Modify:
${code}`;

  if (providerId === "anthropic") {
    const url = `${baseUrl.replace(/\/+$/, "")}/messages`;
    // SSRF: user-editable baseUrl — fetchWithSsrf validates every redirect hop.
    const res = await fetchWithSsrf(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": auth.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
        max_tokens: INLINE_EDIT_MAX_OUTPUT_TOKENS,
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const errBody = await readResponseBodyCapped(res, MAX_PROVIDER_RESPONSE_BYTES);
      const detail = describeProviderError(res.status, errBody, providerId);
      throw new InlineEditHttpError(
        detail.message || `Anthropic inline edit failed (HTTP ${res.status}).`,
        res.status >= 400 && res.status < 500 ? res.status : 502,
        "UPSTREAM_ERROR",
      );
    }
    const data = JSON.parse(await readResponseBodyCapped(res, MAX_PROVIDER_RESPONSE_BYTES)) as {
      content?: Array<{ type: string; text?: string }>;
    };
    const text = data?.content?.find((c) => c.type === "text")?.text;
    if (text === undefined) {
      throw new InlineEditHttpError("Anthropic returned an empty inline edit response.", 502, "EMPTY_RESPONSE");
    }
    return cleanCodeOutput(text);
  }

  let activeBaseUrl = baseUrl;
  let activeApiKey = auth.apiKey;
  const useResponses = isResponsesRequired(providerId, activeBaseUrl, model);
  const { completionsUrl, responsesUrl } = resolveProviderUrls(activeBaseUrl);
  const url = useResponses ? responsesUrl : completionsUrl;

  const makeHeaders = (bUrl: string, key: string) =>
    buildProviderHeaders({
      providerId,
      baseUrl: bUrl,
      apiKey: key,
      sessionId: `inline-${userId}`,
      acceptStream: false,
      initiator: "agent",
    });

  let headers = makeHeaders(activeBaseUrl, activeApiKey);
  const freshHeaders = () => refreshRequestId({ ...headers });
  const buildBody = (responsesMode: boolean) =>
    responsesMode
      ? buildResponsesRequestBody({
          model,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          temperature: 0.2,
          maxTokens: INLINE_EDIT_MAX_OUTPUT_TOKENS,
          stream: false,
          providerId,
        })
      : {
          model,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          temperature: 0.2,
          max_tokens: INLINE_EDIT_MAX_OUTPUT_TOKENS,
        };

  let res = await fetchWithSsrf(url, {
    method: "POST",
    headers: freshHeaders(),
    body: JSON.stringify(buildBody(useResponses)),
    signal: AbortSignal.timeout(30_000),
  });

  if (res.status === 401 && auth.refreshAuth) {
    const refreshed = await auth.refreshAuth().catch(() => null);
    if (refreshed) {
      activeBaseUrl = refreshed.baseUrl;
      activeApiKey = refreshed.apiKey;
      headers = makeHeaders(activeBaseUrl, activeApiKey);
      const retryUrls = resolveProviderUrls(activeBaseUrl);
      res = await fetchWithSsrf(useResponses ? retryUrls.responsesUrl : retryUrls.completionsUrl, {
        method: "POST",
        headers: freshHeaders(),
        body: JSON.stringify(buildBody(useResponses)),
        signal: AbortSignal.timeout(30_000),
      });
    }
  }

  if (await probeShouldFailoverProtocol(res, providerId, activeBaseUrl)) {
    if (!useResponses) {
      markResponsesRequired(activeBaseUrl, model);
      const fallbackUrl = resolveProviderUrls(activeBaseUrl).responsesUrl;
      res = await fetchWithSsrf(fallbackUrl, {
        method: "POST",
        headers: freshHeaders(),
        body: JSON.stringify(buildBody(true)),
        signal: AbortSignal.timeout(30_000),
      });
    } else {
      clearResponsesRequired(activeBaseUrl, model);
      const fallbackUrl = resolveProviderUrls(activeBaseUrl).completionsUrl;
      res = await fetchWithSsrf(fallbackUrl, {
        method: "POST",
        headers: freshHeaders(),
        body: JSON.stringify(buildBody(false)),
        signal: AbortSignal.timeout(30_000),
      });
    }
  }

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    const detail = describeProviderError(res.status, errBody, providerId);
    throw new InlineEditHttpError(
      detail.message || `Inline edit provider request failed (HTTP ${res.status}).`,
      res.status >= 400 && res.status < 500 ? res.status : 502,
      "UPSTREAM_ERROR",
    );
  }

  const fullBody = await readResponseBodyCapped(res, MAX_PROVIDER_RESPONSE_BYTES);
  const parsed = parseNonStreamingResponse(fullBody);
  const text = parsed?.content;
  if (text === undefined) {
    throw new InlineEditHttpError("Provider returned an empty inline edit response.", 502, "EMPTY_RESPONSE");
  }
  return cleanCodeOutput(text);
}

export const POST = withErrorHandler(async (req: NextRequest): Promise<Response> => {
  let user;
  try {
    user = await requireUser();
  } catch {
    return unauthorized();
  }

  const limited = await withRateLimit(req, `inline-edit:${user.id}`, RATE_LIMITS.terminal);
  if (limited) return limited;

  const body = await parseJson<unknown>(req);
  const parsed = inlineEditSchema.safeParse(body);
  if (!parsed.success) {
    return apiError("Invalid inline-edit payload.", 400, {
      details: parsed.error.flatten(),
    });
  }

  const {
    path: filePath,
    instruction,
    code,
    fullContent,
    startLine,
    endLine,
    provider,
    model,
    conversationId,
  } = parsed.data;

  try {
    const modifiedCode = await performAiInlineEdit(user.id, filePath, instruction, code, {
      fullContent,
      startLine,
      endLine,
      provider: provider as ProviderId | undefined,
      model,
      conversationId,
    });

    return ok({
      ok: true,
      path: filePath,
      instruction,
      originalCode: code,
      modifiedCode,
      startLine,
      endLine,
    });
  } catch (e) {
    if (e instanceof InlineEditHttpError || e instanceof ProviderAuthError) {
      return apiError(e.message, e.status, { code: e.code });
    }
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
      return apiError("Inline edit request timed out.", 504, { code: "INLINE_EDIT_TIMEOUT" });
    }
    const msg = e instanceof Error ? e.message : "Inline edit generation failed.";
    console.error("[inline-edit] generation failed:", e);
    return apiError(msg, 502, { code: "INLINE_EDIT_FAILED" });
  }
});
