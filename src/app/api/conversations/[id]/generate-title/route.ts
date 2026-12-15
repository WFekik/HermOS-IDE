import { NextRequest } from "next/server";
import { requireUser } from "@/lib/session";
import { withRateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { PROVIDERS, getProvider, DEFAULT_PROVIDER } from "@/lib/ai/providers";
import { resolveProviderAuth, type ResolvedProviderAuth } from "@/lib/ai/provider-auth";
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
} from "@/lib/ai/provider-payloads";
import { parseNonStreamingResponse } from "@/lib/ai/tool-call-parser";
import { fetchWithSsrf } from "@/lib/ai/ssrf-fetch";
import { cleanHeuristicTitle, isInstructionEchoTitle } from "@/lib/conversation-title";
import {
  withErrorHandler,
  notFound,
  ok,
  parseJson,
  readResponseBodyCapped,
  MAX_PROVIDER_RESPONSE_BYTES,
} from "@/app/api/_lib/helpers";

export const dynamic = "force-dynamic";

function cleanTitle(raw: string): string {
  let cleaned = (raw || "").trim();
  cleaned = cleaned.replace(/<think[\s\S]*?<\/think>/gi, "").trim();
  cleaned = cleaned.replace(/<think[\s\S]*$/gi, "").trim();
  // Echo detection must run BEFORE prefix stripping: reasoning like "The user
  // wants a short, high-level topic title..." would otherwise be stripped of
  // its prefix and laundered into a "title".
  if (isInstructionEchoTitle(cleaned)) return "";
  cleaned = cleaned.replace(/^#+\s*/, "");
  cleaned = cleaned.replace(/^\*+\s*|\s*\*+$/g, "");
  cleaned = cleaned.replace(/^[-*•]\s+/, "");
  cleaned = cleaned.replace(/^(the user wants|the user asks|conversation title|title|topic|subject)[:\s-]*/i, "");
  cleaned = cleaned.replace(/^["'`]+|["'`]+$/g, "").trim();
  cleaned = cleaned.replace(/[.?!]+$/, "").trim();

  if (!cleaned || isInstructionEchoTitle(cleaned) || cleaned.toLowerCase() === "new conversation") {
    return "";
  }
  return cleaned.length > 60 ? cleaned.slice(0, 60).replace(/\s+\S*$/, "") : cleaned;
}

const TITLE_PROMPT_BUDGET = 250;

async function generateTitle(
  baseUrl: string,
  apiKey: string,
  model: string,
  preview: string,
  providerId?: string,
  sessionId?: string,
  refreshAuth?: ResolvedProviderAuth["refreshAuth"],
): Promise<string> {
  const prompt = `Analyze the conversation excerpt below and generate a short, high-level topic title (3 to 5 words).
Rules:
- Capture the primary task or technical topic (e.g. "Docker Deployment Fix", "Next.js App Routing", "Local Models Auto-Compaction").
- Do NOT copy the user's initial sentence or words verbatim.
- Do NOT wrap in quotes, do NOT add trailing punctuation, and do NOT include any preamble or thought output.
- Output ONLY the 3 to 5 word title.

Conversation excerpt:
${preview}`;

  if (providerId === "anthropic") {
    const url = baseUrl.endsWith("/messages")
      ? baseUrl
      : `${baseUrl.replace(/\/+$/, "")}/messages`;
    const res = await fetchWithSsrf(url, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: TITLE_PROMPT_BUDGET,
        temperature: 0.3,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const text = await readResponseBodyCapped(res, MAX_PROVIDER_RESPONSE_BYTES);
      const err = new Error(`Anthropic title generation failed: ${res.status} ${text.slice(0, 200)}`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }
    const dataText = await readResponseBodyCapped(res, MAX_PROVIDER_RESPONSE_BYTES);
    let data: { content?: Array<{ type?: string; text?: string }> } | null = null;
    try {
      data = JSON.parse(dataText) as { content?: Array<{ type?: string; text?: string }> };
    } catch {
      data = null;
    }
    let raw = "";
    if (Array.isArray(data?.content)) {
      for (const block of data.content) {
        if (block.type === "text" && typeof block.text === "string") {
          raw += block.text;
        }
      }
    }
    return cleanTitle(raw);
  }

  const useResponses = isResponsesRequired(providerId, baseUrl, model);
  const { completionsUrl, responsesUrl } = resolveProviderUrls(baseUrl);
  const url = useResponses ? responsesUrl : completionsUrl;

  const messages = [{ role: "user", content: prompt }];

  const buildHeadersFor = (currentBaseUrl: string, currentKey: string) =>
    buildProviderHeaders({
      providerId,
      baseUrl: currentBaseUrl,
      apiKey: currentKey,
      sessionId,
      acceptStream: false,
      initiator: "agent",
    });

  let activeBaseUrl = baseUrl;
  let headers = buildHeadersFor(activeBaseUrl, apiKey);
  const freshHeaders = () => refreshRequestId({ ...headers });

  const body = useResponses
    ? buildResponsesRequestBody({
        model,
        messages,
        maxTokens: TITLE_PROMPT_BUDGET,
        temperature: 0.3,
        stream: false,
      })
    : {
        model,
        messages,
        max_tokens: TITLE_PROMPT_BUDGET,
        temperature: 0.3,
      };

  let res = await fetchWithSsrf(url, {
    method: "POST",
    headers: freshHeaders(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });

  if (res.status === 401 && refreshAuth) {
    const refreshed = await refreshAuth().catch(() => null);
    if (refreshed) {
      activeBaseUrl = refreshed.baseUrl;
      headers = buildHeadersFor(activeBaseUrl, refreshed.apiKey);
      const refreshedUrls = resolveProviderUrls(activeBaseUrl);
      const retryUrl = useResponses ? refreshedUrls.responsesUrl : refreshedUrls.completionsUrl;
      res = await fetchWithSsrf(retryUrl, {
        method: "POST",
        headers: freshHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
    }
  }

  if (await probeShouldFailoverProtocol(res, providerId, activeBaseUrl)) {
    if (!useResponses) {
      markResponsesRequired(activeBaseUrl, model);
      const fallbackUrl = resolveProviderUrls(activeBaseUrl).responsesUrl;
      const fallbackBody = buildResponsesRequestBody({
        model,
        messages,
        maxTokens: TITLE_PROMPT_BUDGET,
        temperature: 0.3,
        stream: false,
        providerId,
      });
      res = await fetchWithSsrf(fallbackUrl, {
        method: "POST",
        headers: freshHeaders(),
        body: JSON.stringify(fallbackBody),
        signal: AbortSignal.timeout(10000),
      });
    } else {
      clearResponsesRequired(activeBaseUrl, model);
      const fallbackUrl = resolveProviderUrls(activeBaseUrl).completionsUrl;
      res = await fetchWithSsrf(fallbackUrl, {
        method: "POST",
        headers: freshHeaders(),
        body: JSON.stringify({ model, messages, max_tokens: TITLE_PROMPT_BUDGET, temperature: 0.3 }),
        signal: AbortSignal.timeout(10000),
      });
    }
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(`Title generation failed: ${res.status} ${text.slice(0, 200)}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }

  const fullBody = await readResponseBodyCapped(res, MAX_PROVIDER_RESPONSE_BYTES);
  const parsed = parseNonStreamingResponse(fullBody);
  let raw = (parsed?.content ?? "").trim();
  if (!raw && parsed?.thinking) {
    raw = parsed.thinking.trim();
  }

  return cleanTitle(raw);
}

export const POST = withErrorHandler(
  async (req: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
    const user = await requireUser();
    const limited = await withRateLimit(req, `conv-gen-title:${user.id}`, { capacity: 20, refillPerSec: 20 / 60 });
    if (limited) return limited;
    const { id } = await params;

    const conv = await db.conversation.findUnique({ where: { id } });
    if (!conv || conv.userId !== user.id) return notFound("Conversation not found");

    const body = await parseJson<{ force?: boolean }>(req).catch(() => null);
    const force = body?.force === true;

    // An instruction-echo title (prompt/reasoning text stored as the name)
    // is treated as untitled so the next naming pass repairs it.
    const existingTitle = (conv.title || "").trim();
    if (
      !force &&
      existingTitle &&
      !isInstructionEchoTitle(existingTitle) &&
      existingTitle.toLowerCase() !== "new conversation"
    ) {
      return ok({ title: conv.title });
    }

    const messages = await db.message.findMany({
      where: { conversationId: id, role: { in: ["user", "assistant"] } },
      orderBy: { createdAt: "asc" },
      take: 8,
      select: { role: true, content: true },
    });

    const realMessages = messages.filter(
      (m) =>
        m.content &&
        !m.content.startsWith("<context_summary") &&
        !m.content.startsWith("<subagent_report"),
    );

    if (realMessages.length === 0) {
      return ok({ title: conv.title || "New conversation" });
    }

    const firstUserMsg = realMessages.find((m) => m.role === "user");
    const fallbackTitle = cleanHeuristicTitle(firstUserMsg?.content || "") || "New conversation";

    const preview = realMessages
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${(m.content || "(empty)").slice(0, 400)}`)
      .join("\n\n");

    const lastMsgWithModel = await db.message.findFirst({
      where: {
        conversationId: id,
        model: { not: null },
        provider: { not: null },
      },
      orderBy: { createdAt: "desc" },
      select: { provider: true, model: true },
    });

    let effectiveProvider = (lastMsgWithModel?.provider || conv.provider || "") as ProviderId;
    const knownEffective =
      effectiveProvider && effectiveProvider !== "free"
        ? (getProvider(effectiveProvider) ?? PROVIDERS[effectiveProvider])
        : undefined;
    if (!knownEffective) {
      const activeKey = await db.providerKey.findFirst({
        where: { userId: user.id, isActive: true },
        orderBy: { updatedAt: "desc" },
      });
      effectiveProvider = (activeKey?.provider || DEFAULT_PROVIDER) as ProviderId;
    }

    const auth = await resolveProviderAuth(user.id, effectiveProvider, {
      suppressExchangeError: true,
    }).catch((err) => {
      console.warn("[generate-title] Failed to resolve provider auth:", err instanceof Error ? err.message : err);
      return null;
    });

    const baseUrl = auth?.baseUrl ?? "";

    let effectiveModel = (lastMsgWithModel?.model || conv.model || "").trim();
    if (!effectiveModel || effectiveModel === "auto") {
      if (auth?.modelsJson) {
        try {
          const parsed = JSON.parse(auth.modelsJson);
          if (Array.isArray(parsed)) {
            const firstActive = parsed.find((m: any) => m && m.enabled !== false && typeof m.id === "string");
            if (firstActive?.id) effectiveModel = firstActive.id;
          }
        } catch {
          // ignore
        }
      }
    }
    if (!effectiveModel || effectiveModel === "auto") {
      const reg = getProvider(effectiveProvider) ?? PROVIDERS[effectiveProvider];
      if (reg?.models && reg.models.length > 0) {
        effectiveModel = reg.models[0].id;
      }
    }

    if (!auth || !effectiveModel || !baseUrl) {
      if (!conv.title || conv.title.trim().toLowerCase() === "new conversation") {
        await db.conversation.update({
          where: { id },
          data: {
            title: fallbackTitle,
            ...(effectiveProvider && conv.provider !== effectiveProvider ? { provider: effectiveProvider } : {}),
            ...(effectiveModel && conv.model !== effectiveModel ? { model: effectiveModel } : {}),
          },
        });
        return ok({ title: fallbackTitle });
      }
      return ok({ title: conv.title });
    }

    let title = "";
    try {
      title = await generateTitle(baseUrl, auth.apiKey, effectiveModel, preview, effectiveProvider, id, auth.refreshAuth);
    } catch (err) {
      console.warn("[generate-title] LLM generation failed, falling back:", err instanceof Error ? err.message : err);
    }

    if (!title) {
      title = fallbackTitle;
    }

    await db.conversation.update({
      where: { id },
      data: {
        title,
        ...(effectiveProvider && conv.provider !== effectiveProvider ? { provider: effectiveProvider } : {}),
        ...(effectiveModel && conv.model !== effectiveModel ? { model: effectiveModel } : {}),
      },
    });

    return ok({ title });
  },
);
