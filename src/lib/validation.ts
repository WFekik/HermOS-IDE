import { z } from "zod";
import { THINKING_LEVEL_INPUTS, normalizeThinkingLevel } from "@/lib/reasoning";
import type { ThinkingLevelInput } from "@/lib/reasoning";
import { isValidRedactionRegex } from "@/lib/security-types";
import { SUPPORTED_LANGUAGE_CODES } from "@/lib/i18n";
import { isKeylessProvider } from "@/lib/ai/providers";
import { CONTEXT_PERCENT_BOUNDS } from "@/lib/ai/context-budget";

const PROVIDER_IDS = [
  "puter",
  "openrouter",
  "openai",
  "anthropic",
  "groq",
  "nvidia",
  "mistral",
  "together",
  "gemini",
  "zen",
  "zen-go",
  "ollama",
  "lmstudio",
  "github-copilot",
  "custom",
] as const;

const AGENT_MODES = ["agent", "chat", "architect"] as const;
const MCP_TRANSPORTS = ["stdio", "sse", "streamable-http"] as const;
const SHELLS = ["bash", "pwsh", "cmd", "zsh"] as const;

/**
 * Named custom providers use the `custom:<display name>` form everywhere in
 * the frontend (providers tab, model picker, conversation records) and in
 * getProvider() (`src/lib/ai/providers.ts`). The suffix allows letters,
 * numbers, spaces and `_. -` — but never a second colon (display code splits
 * on the first `:` for the label). The legacy `custom-<slug>` dash form is
 * still accepted for rows written by older builds.
 */
export const CUSTOM_PROVIDER_ID_RE = /^custom:[A-Za-z0-9 _.\-]{1,64}$/;
const LEGACY_CUSTOM_PROVIDER_ID_RE = /^custom-[a-z0-9-]{1,32}$/;

export const providerIdSchema = z.string().trim().min(1).max(100).refine(
  (val) =>
    (PROVIDER_IDS as readonly string[]).includes(val) ||
    CUSTOM_PROVIDER_ID_RE.test(val) ||
    LEGACY_CUSTOM_PROVIDER_ID_RE.test(val),
  { message: "Invalid provider ID" }
);
export const agentModeSchema = z.enum(AGENT_MODES);
export const mcpTransportSchema = z.enum(MCP_TRANSPORTS);
export const shellSchema = z.enum(SHELLS);

/** UI language code sent by the client — fallback only; the message text
 * decides the response language first (see detectPromptLanguage). */
export const uiLanguageSchema = z.string().trim().min(1).max(16).refine(
  (val) => (SUPPORTED_LANGUAGE_CODES as readonly string[]).includes(val),
  { message: "Invalid UI language" },
);

/**
 * Accepts canonical + legacy thinking levels and normalizes to canonical
 * (`disabled|default|enabled` map to `off|auto|auto`; unknown → `auto`).
 */
export const thinkingLevelSchema = z
  .enum(THINKING_LEVEL_INPUTS as unknown as [ThinkingLevelInput, ...ThinkingLevelInput[]])
  .transform(normalizeThinkingLevel);

const SAFE_STRING = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max);

const baseConversationFields = {
  title: z.string().trim().max(200).optional(),
  provider: providerIdSchema.optional(),
  model: z.string().trim().max(120).optional(),
  mode: agentModeSchema.optional(),
  systemPrompt: z.string().trim().max(20000).optional(),
  pinned: z.boolean().optional(),
} as const;

export const createConversationSchema = z.object({
  ...baseConversationFields,
  workspaceId: z.string().trim().min(1).max(64).optional(),
});

export const patchConversationSchema = z.object({
  ...baseConversationFields,
  workspaceId: z.string().trim().min(1).max(64).nullable().optional(),
});

export const chatRequestSchema = z.object({
  conversationId: z.string().trim().min(1).max(64),
  // Generous upper bound so users can paste large specs/logs. The
  // server-side truncateHistory call handles context overflow; we don't
  // hard-stop the conversation here.
  message: z.string().trim().max(200000),
  provider: providerIdSchema,
  model: z.string().trim().min(1).max(120),
  mode: agentModeSchema.optional(),
  systemPrompt: z.string().trim().max(20000).optional(),
  thinkingLevel: thinkingLevelSchema.optional(),
  mcpServerIds: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  enabledTools: z.array(z.string().trim().min(1).max(64)).max(40).optional(),
  capabilities: z.array(z.string().trim().min(1).max(64)).max(40).optional(),
  temperature: z.number().min(0).max(2).optional(),
  attachmentIds: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  editMessageId: z.string().trim().min(1).max(64).optional(),
  messageId: z.string().trim().min(1).max(64).optional(),
  maxIterations: z.number().int().min(1).max(100_000).optional(),
  autoWake: z.boolean().optional(),
  uiLanguage: uiLanguageSchema.optional(),
  contextConfig:   z.object({
    pruneProtectPercent: z
      .number()
      .int()
      .min(CONTEXT_PERCENT_BOUNDS.pruneProtectPercent.min)
      .max(CONTEXT_PERCENT_BOUNDS.pruneProtectPercent.max)
      .optional(),
    compactionBufferPercent: z
      .number()
      .int()
      .min(CONTEXT_PERCENT_BOUNDS.compactionBufferPercent.min)
      .max(CONTEXT_PERCENT_BOUNDS.compactionBufferPercent.max)
      .optional(),
    outputTokenCapPercent: z
      .number()
      .int()
      .min(CONTEXT_PERCENT_BOUNDS.outputTokenCapPercent.min)
      .max(CONTEXT_PERCENT_BOUNDS.outputTokenCapPercent.max)
      .optional(),
    tailTurns: z
      .number()
      .int()
      .min(CONTEXT_PERCENT_BOUNDS.tailTurns.min)
      .max(CONTEXT_PERCENT_BOUNDS.tailTurns.max)
      .optional(),
  }).optional(),
}).refine(
  (data) =>
    data.autoWake === true ||
    data.message.length >= 1 ||
    (data.attachmentIds && data.attachmentIds.length >= 1),
  { message: "Message is required when no attachments are provided", path: ["message"] },
).refine(
  (data) => noNulBytes(data.message),
  { message: "Message cannot contain NUL bytes", path: ["message"] },
);

/** Validation schema for queuing a user turn into an actively running agent loop. */
export const queueMessageSchema = z.object({
  conversationId: z.string().trim().min(1).max(64),
  message: z.string().trim().max(200000),
  // Required: the client appends the message locally with this id so the
  // persisted row dedupes cleanly on refresh and the executor can track it.
  messageId: z.string().trim().uuid(),
  attachmentIds: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
}).refine(
  (data) => data.message.length >= 1 || (data.attachmentIds && data.attachmentIds.length >= 1),
  { message: "Message is required when no attachments are provided", path: ["message"] },
).refine(
  (data) => noNulBytes(data.message),
  { message: "Message cannot contain NUL bytes", path: ["message"] },
);

/** Validation schema for security settings with regex syntax validation. */
export const securitySettingsSchema = z
  .object({
    autoScrubSecrets: z.boolean().optional(),
    customRedactionRegex: z.string().trim().max(2048).optional(),
  })
  .strict()
  .refine((d) => isValidRedactionRegex(d.customRedactionRegex), {
    message: "customRedactionRegex is not a valid regular expression",
    path: ["customRedactionRegex"],
  });

/** MIME allowlist for chat attachments (images, documents, and code files). */
export const ALLOWED_ATTACHMENT_TYPES: ReadonlySet<string> = new Set([
  // Images — all common raster + SVG.
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/svg+xml",
  "image/tiff",
  "image/x-icon",
  // Documents.
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/rtf",
  // Text & code.
  "text/plain",
  "text/markdown",
  "text/html",
  "text/css",
  "text/csv",
  "text/javascript",
  "text/typescript",
  "text/jsx",
  "text/tsx",
  "application/json",
  "application/xml",
  "application/x-yaml",
  "application/x-sh",
  "application/typescript",
  "application/javascript",
  // Data.
  "application/zip",
  "application/x-tar",
  "application/gzip",
  // Catch-all for unknown but small text-like files (the upload endpoint
  // sniffs the first bytes and re-classifies plain-text-looking blobs).
  "application/octet-stream",
]);

/** Hard ceiling on a single attachment. Enforced both client- and server-side. */
export const MAX_ATTACHMENT_BYTES = 50 * 1000 * 1000; // 50 MB

/** Max number of attachments on a single chat request. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 20;

export function noNulBytes(content: string): boolean {
  return !content.includes("\u0000");
}

/**
 * Single authoritative content-size check in UTF-8 bytes (matching
 * writeFileWs's internal cap). A plain `.max()` counts UTF-16 code units,
 * which disagrees with the byte cap on non-ASCII text — use this instead.
 */
export function byteCappedContent(maxBytes: number) {
  return z.string().refine((s) => Buffer.byteLength(s, "utf8") <= maxBytes, {
    message: "Content too large.",
  });
}

export function isAllowedAttachmentType(type: string): boolean {
  const lower = (type || "").toLowerCase().trim();
  if (!lower) return false;
  // Allow image/* and text/* families without enumerating every variant.
  if (lower.startsWith("image/")) return true;
  if (lower.startsWith("text/")) return true;
  return ALLOWED_ATTACHMENT_TYPES.has(lower);
}

/** Per-model config entry accepted by the provider-key save endpoint. */
export const providerModelEntrySchema = z.object({
  id: z.string().trim().min(1).max(200),
  enabled: z.boolean().optional(),
  thinkingLevel: thinkingLevelSchema.optional(),
  contextWindow: z.number().int().positive().optional(),
  serverContextWindow: z.number().int().positive().optional(),
});

export const saveKeySchema = z
  .object({
    provider: providerIdSchema,
    // Empty only for keyless providers (local model servers).
    apiKey: z.string().trim().max(4096),
    baseUrl: z.string().trim().url().max(2048).optional(),
    // Legacy `string[]` of ids, or per-model config objects.
    models: z
      .union([
        z.array(z.string().trim().min(1).max(200)).max(500),
        z.array(providerModelEntrySchema).max(500),
      ])
      .optional(),
  })
  .refine((data) => isKeylessProvider(data.provider) || data.apiKey.length > 0, {
    message: "API key required for this provider.",
    path: ["apiKey"],
  });

export const createMcpServerSchema = z
  .object({
    name: SAFE_STRING(120),
    transport: mcpTransportSchema,
    command: z.string().trim().max(500).optional(),
    args: z.array(z.string().trim().max(500)).max(50).optional(),
    env: z.record(z.string(), z.string().trim().max(500)).optional(),
    url: z.string().trim().url().max(2048).optional(),
    headers: z.record(z.string(), z.string().trim().max(2000)).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.transport === "stdio" && (!data.command || data.command.trim().length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["command"],
        message: "Command is required for stdio transport.",
      });
    }
    if (
      (data.transport === "sse" || data.transport === "streamable-http") &&
      (!data.url || data.url.trim().length === 0)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["url"],
        message: "URL is required for sse and streamable-http transports.",
      });
    }
  });

export const terminalSchema = z
  .object({
    command: z.string().trim().min(1).max(1000),
    shell: shellSchema,
    // NOTE: no `cwd` — commands always start at the workspace root and each
    // spawn is independent (bare `cd` is a no-op success). Strict so a stale
    // caller sending `cwd` fails loudly instead of assuming it is honored.
  })
  .strict();

export const createPluginSchema = z.object({
  name: SAFE_STRING(120),
  description: z.string().trim().max(2000).optional(),
  type: z.enum(["plugin", "skill"]).optional(),
  source: z.string().trim().max(500).optional(),
  manifest: z.record(z.string(), z.unknown()).optional(),
});

export const togglePluginSchema = z.object({
  enabled: z.boolean(),
});

export const idParamSchema = z.object({
  id: z.string().trim().min(1).max(64),
});

export const providerParamSchema = z.object({
  provider: providerIdSchema,
});

export const createPresetSchema = z.object({
  name: SAFE_STRING(120),
  description: z.string().trim().max(2000).optional(),
  systemPrompt: z.string().trim().min(1).max(20000),
  provider: providerIdSchema.optional(),
  model: z.string().trim().max(120).optional(),
  tools: z.array(z.string().trim().max(64)).max(40).optional(),
  temperature: z.number().min(0).max(2).optional(),
  icon: z.string().trim().max(64).optional(),
});

export const testProviderSchema = z.object({
  provider: providerIdSchema,
  apiKey: z.string().trim().max(4096).optional(),
  baseUrl: z.string().trim().url().max(2048).optional(),
});

export type CreateConversationInput = z.infer<typeof createConversationSchema>;
export type PatchConversationInput = z.infer<typeof patchConversationSchema>;
export type ChatInput = z.infer<typeof chatRequestSchema>;
export type SaveKeyInput = z.infer<typeof saveKeySchema>;
export type CreateMcpServerInput = z.infer<typeof createMcpServerSchema>;
export type TerminalInput = z.infer<typeof terminalSchema>;
export type CreatePluginInput = z.infer<typeof createPluginSchema>;
export type CreatePresetInput = z.infer<typeof createPresetSchema>;
export type TestProviderInput = z.infer<typeof testProviderSchema>;
