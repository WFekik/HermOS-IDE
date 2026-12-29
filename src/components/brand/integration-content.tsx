"use client";

import * as React from "react";
import { Check, Copy, FileText, AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

const SAFE_IMAGE_MIME_RE = /^image\/(?:png|jpe?g|gif|webp|avif)$/i;
const SAFE_BASE64_RE = /^[A-Za-z0-9+/=\r\n]+$/;

interface McpContentBlock {
  type?: string;
  text?: unknown;
  data?: unknown;
  mimeType?: unknown;
  resource?: {
    uri?: unknown;
    mimeType?: unknown;
    text?: unknown;
  };
}

const MAX_PRETTY_JSON_CHARS = 200_000;

function tryFormatJsonString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_PRETTY_JSON_CHARS) return raw;
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

function formatFallback(value: unknown): string {
  if (typeof value === "string") return tryFormatJsonString(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function safeBase64ImageSrc(mimeType: unknown, data: unknown): string | null {
  if (typeof mimeType !== "string" || typeof data !== "string") return null;
  const cleanMime = mimeType.trim().toLowerCase();
  const cleanData = data.trim();
  if (!SAFE_IMAGE_MIME_RE.test(cleanMime)) return null;
  if (!cleanData || !SAFE_BASE64_RE.test(cleanData)) return null;
  return `data:${cleanMime};base64,${cleanData.replace(/\s+/g, "")}`;
}

function isMcpContentArray(value: unknown): value is McpContentBlock[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every(
    (item) =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as McpContentBlock).type === "string",
  );
}

/**
 * Safely renders MCP content blocks (`text`, `image`, `resource`) or arbitrary
 * plugin output with automatic JSON formatting and one-click copy.
 */
export function IntegrationContentRenderer({
  value,
  error,
  maxHeightClass = "max-h-60",
  compact = false,
}: {
  value?: unknown;
  error?: string;
  maxHeightClass?: string;
  compact?: boolean;
}) {
  const [copied, setCopied] = React.useState(false);

  const copyPayload = React.useMemo(() => {
    if (error) return error;
    if (value === undefined) return "";
    if (isMcpContentArray(value)) {
      const texts = value
        .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : null))
        .filter((s): s is string => s !== null);
      if (texts.length > 0) return texts.join("\n\n");
    }
    return formatFallback(value);
  }, [value, error]);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!copyPayload) return;
    try {
      await navigator.clipboard.writeText(copyPayload);
      setCopied(true);
      toast.success("Copied output");
      setTimeout(() => setCopied(false), 1400);
    } catch {
      toast.error("Copy failed");
    }
  };

  if (error) {
    return (
      <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
        <AlertCircle className="size-3.5 shrink-0 mt-0.5" />
        <pre className="min-w-0 flex-1 whitespace-pre-wrap break-words font-mono">{error}</pre>
      </div>
    );
  }

  if (value === undefined || value === null) {
    return (
      <div className="text-[11px] italic text-muted-foreground">No output returned.</div>
    );
  }

  const renderBlocks = (blocks: McpContentBlock[]) => (
    <div className="space-y-1.5">
      {blocks.map((block, idx) => {
        if (block.type === "image") {
          const src = safeBase64ImageSrc(block.mimeType, block.data);
          if (src) {
            return (
              <div
                key={idx}
                className="flex justify-center rounded-md border bg-muted/20 p-2 overflow-hidden"
              >
                <img
                  src={src}
                  alt="MCP tool image output"
                  className="max-h-60 max-w-full rounded object-contain"
                  loading="lazy"
                />
              </div>
            );
          }
        }
        if (block.type === "resource" && block.resource) {
          const uri = typeof block.resource.uri === "string" ? block.resource.uri : "resource";
          const mime =
            typeof block.resource.mimeType === "string" ? block.resource.mimeType : undefined;
          const text =
            typeof block.resource.text === "string"
              ? tryFormatJsonString(block.resource.text)
              : undefined;
          return (
            <div key={idx} className="rounded-md border bg-muted/25 overflow-hidden">
              <div className="flex items-center gap-1.5 border-b px-2 py-1 text-[10px] font-mono text-muted-foreground">
                <FileText className="size-3 shrink-0" />
                <span className="truncate">{uri}</span>
                {mime && <span className="ms-auto shrink-0 opacity-75">{mime}</span>}
              </div>
              {text && (
                <pre
                  className={cn(
                    "overflow-y-auto whitespace-pre-wrap break-words px-2 py-1.5 font-mono text-[11px] text-foreground/85",
                    maxHeightClass,
                  )}
                >
                  {text}
                </pre>
              )}
            </div>
          );
        }
        const text =
          block.type === "text" && typeof block.text === "string"
            ? tryFormatJsonString(block.text)
            : formatFallback(block);
        return (
          <pre
            key={idx}
            className={cn(
              "overflow-y-auto whitespace-pre-wrap break-words rounded-md border bg-black/5 dark:bg-black/30 px-2 py-1.5 font-mono text-[11px] text-foreground/85",
              maxHeightClass,
            )}
          >
            {text}
          </pre>
        );
      })}
    </div>
  );

  return (
    <div className="relative group/out">
      {!compact && copyPayload && (
        <button
          type="button"
          onClick={handleCopy}
          aria-label="Copy output"
          title="Copy output"
          className="absolute top-1.5 end-1.5 z-10 rounded p-1 bg-background/80 border text-muted-foreground hover:text-foreground opacity-0 group-hover/out:opacity-100 focus:opacity-100 transition-opacity"
        >
          {copied ? <Check className="size-3 text-brand" /> : <Copy className="size-3" />}
        </button>
      )}
      {isMcpContentArray(value) ? (
        renderBlocks(value)
      ) : (
        <pre
          className={cn(
            "overflow-y-auto whitespace-pre-wrap break-words rounded-md border bg-black/5 dark:bg-black/30 px-2.5 py-2 font-mono text-[11px] text-foreground/85",
            maxHeightClass,
          )}
        >
          {formatFallback(value)}
        </pre>
      )}
    </div>
  );
}
