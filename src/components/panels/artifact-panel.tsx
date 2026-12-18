"use client";

import * as React from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Copy,
  Check,
  Sparkles,
  RefreshCw,
  Info,
  AlertCircle,
  AlertTriangle,
  ShieldAlert,
  Lightbulb,
  FileCode,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { apiGet } from "@/lib/api-client";
import { withInstanceTokenQuery } from "@/lib/instance-token";
import { useInstanceToken } from "@/hooks/use-instance-token";
import { CodeBlock } from "@/components/ide/code-block";
import { preprocessContent } from "@/components/ide/message-renderer";
import { useAppStore } from "@/stores/app-store";
import { useTranslation } from "@/hooks/use-translation";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

export interface ArtifactPanelProps {
  activeArtifactPath?: string;
}

function extractNodeText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return "";
}

function AlertBlockquote({ children }: { children: React.ReactNode }) {
  const text = extractNodeText(children);

  const match = text.match(/^\[\!(NOTE|IMPORTANT|WARNING|CAUTION|TIP)\]/i);
  if (match) {
    const alertType = match[1].toUpperCase();
    const config: Record<string, { border: string; icon: React.ElementType; title: string }> = {
      NOTE: { border: "border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-blue-300", icon: Info, title: "Note" },
      IMPORTANT: { border: "border-purple-500/40 bg-purple-500/10 text-purple-700 dark:text-purple-300", icon: AlertCircle, title: "Important" },
      WARNING: { border: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300", icon: AlertTriangle, title: "Warning" },
      CAUTION: { border: "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300", icon: ShieldAlert, title: "Caution" },
      TIP: { border: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400", icon: Lightbulb, title: "Tip" },
    };
    const current = config[alertType] ?? { border: "border-border bg-muted/30 text-foreground", icon: Info, title: "Note" };
    const Icon = current.icon;
    return (
      <div className={cn("my-3 rounded-lg border px-3.5 py-2.5 text-xs leading-relaxed max-w-full min-w-0 break-words [word-break:break-word]", current.border)}>
        <div className="flex items-center gap-1.5 font-semibold text-[11px] uppercase tracking-wide mb-1">
          <Icon className="size-3.5 shrink-0" />
          <span>{current.title}</span>
        </div>
        <div className="break-words [word-break:break-word] min-w-0">{children}</div>
      </div>
    );
  }

  return (
    <blockquote className="my-3 border-s-2 border-brand/40 ps-3 text-muted-foreground italic text-xs leading-relaxed break-words [word-break:break-word] min-w-0">
      {children}
    </blockquote>
  );
}

function ArtifactMarkdownImage(props: React.ComponentProps<"img">) {
  const instanceToken = useInstanceToken();
  const { src: rawSrc, alt, ...rest } = props;
  if (!rawSrc || typeof rawSrc !== "string") return null;
  const src: string = rawSrc;

  let resolvedSrc = src;
  if (src.startsWith("file:///")) {
    const cleanPath = src.replace(/^file:\/\/\//i, "");
    resolvedSrc = withInstanceTokenQuery(
      `/api/workspace/file?path=${encodeURIComponent(cleanPath)}&raw=true`,
      instanceToken,
    );
  } else if (src.startsWith("file://")) {
    const cleanPath = src.replace(/^file:\/\//i, "");
    resolvedSrc = withInstanceTokenQuery(
      `/api/workspace/file?path=${encodeURIComponent(cleanPath)}&raw=true`,
      instanceToken,
    );
  } else if (!src.startsWith("http://") && !src.startsWith("https://") && !src.startsWith("data:image/") && !src.startsWith("blob:")) {
    resolvedSrc = withInstanceTokenQuery(
      `/api/workspace/file?path=${encodeURIComponent(src)}&raw=true`,
      instanceToken,
    );
  }

  return (
    <figure className="my-4 flex flex-col items-center justify-center">
      <img
        src={resolvedSrc}
        alt={alt || "Artifact image"}
        className="max-w-full rounded-lg border bg-card shadow-xs object-contain max-h-[500px]"
        loading="lazy"
        decoding="async"
        {...rest}
      />
      {alt && (
        <figcaption className="mt-1.5 text-center text-[11px] text-muted-foreground italic font-mono">
          {alt}
        </figcaption>
      )}
    </figure>
  );
}

const artifactMarkdownComponents: Components = {
  code(props) {
    const { className, children, ...rest } = props;
    const text = String(children ?? "").replace(/\n$/, "");
    const match = /language-(\w+)/.exec(className || "");
    if (match) {
      return <CodeBlock language={match[1]} value={text} />;
    }
    if (text.includes("\n")) {
      return <CodeBlock language="text" value={text} />;
    }
    return (
      <code
        className="rounded bg-muted/80 px-1.5 py-0.5 font-mono text-[12px] text-foreground break-all"
        {...rest}
      >
        {children}
      </code>
    );
  },
  pre({ children }) {
    return <pre className="max-w-full overflow-x-auto my-2 rounded-md bg-muted/50 p-2 text-xs">{children}</pre>;
  },
  blockquote({ children }) {
    return <AlertBlockquote>{children}</AlertBlockquote>;
  },
  table({ children }) {
    return (
      <div className="my-3 overflow-x-auto rounded-md border max-w-full min-w-0">
        <table className="w-full text-xs min-w-max border-collapse">{children}</table>
      </div>
    );
  },
  thead({ children }) {
    return <thead className="bg-muted/50">{children}</thead>;
  },
  th({ children }) {
    return (
      <th className="border-b px-3 py-1.5 text-start font-semibold text-foreground">{children}</th>
    );
  },
  td({ children }) {
    return <td className="border-b px-3 py-1.5 text-foreground/90">{children}</td>;
  },
  h1({ children }) {
    return <h1 className="mt-4 mb-2 text-base font-bold tracking-tight text-foreground border-b pb-1 break-words [word-break:break-word] min-w-0">{children}</h1>;
  },
  h2({ children }) {
    return <h2 className="mt-4 mb-2 text-sm font-semibold tracking-tight text-foreground break-words [word-break:break-word] min-w-0">{children}</h2>;
  },
  h3({ children }) {
    return <h3 className="mt-3 mb-1.5 text-xs font-semibold text-foreground break-words [word-break:break-word] min-w-0">{children}</h3>;
  },
  p({ children }) {
    return <p className="my-2 leading-relaxed text-xs text-foreground/90 break-words [word-break:break-word] min-w-0">{children}</p>;
  },
  ul({ children }) {
    return <ul className="my-2 list-disc ps-5 space-y-1 text-xs break-words [word-break:break-word] min-w-0">{children}</ul>;
  },
  ol({ children }) {
    return <ol className="my-2 list-decimal ps-5 space-y-1 text-xs break-words [word-break:break-word] min-w-0">{children}</ol>;
  },
  li({ children }) {
    return <li className="leading-relaxed break-words [word-break:break-word] min-w-0">{children}</li>;
  },
  img: ArtifactMarkdownImage,
  hr() {
    return <hr className="my-4 border-border" />;
  },
};

const REMARK_PLUGINS = [remarkGfm];
const ARTIFACT_CACHE_MAX = 32;
const ARTIFACT_CACHE_FRESH_MS = 5000;

const ArtifactBody = React.memo(function ArtifactBody({
  viewMode,
  isHtmlOrSvg,
  previewSrcDoc,
  activeFileName,
  activePath,
  content,
  processedMarkdown,
}: {
  viewMode: "markdown" | "preview" | "code";
  isHtmlOrSvg: boolean;
  previewSrcDoc: string;
  activeFileName: string;
  activePath: string;
  content: string;
  processedMarkdown: string;
}) {
  if (viewMode === "preview" && isHtmlOrSvg) {
    return (
      <div className="flex-1 w-full h-full bg-white relative overflow-hidden">
        <iframe
          srcDoc={previewSrcDoc}
          title={activeFileName}
          className="w-full h-full border-0"
          sandbox="allow-scripts"
        />
      </div>
    );
  }
  if (viewMode === "code") {
    return (
      <div className="flex-1 min-h-0 p-3 overflow-y-auto">
        <CodeBlock
          language={activePath.split(".").pop() || "text"}
          value={content}
        />
      </div>
    );
  }
  return (
    <div className="flex-1 min-h-0 min-w-0 w-full overflow-y-auto overflow-x-hidden p-4 scroll-smooth">
      <article className="max-w-none text-xs leading-relaxed break-words [word-break:break-word] min-w-0 w-full">
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          components={artifactMarkdownComponents}
        >
          {processedMarkdown}
        </ReactMarkdown>
      </article>
    </div>
  );
});

export const ArtifactPanel = React.memo(function ArtifactPanel({ activeArtifactPath: propArtifactPath }: ArtifactPanelProps) {
  const { t } = useTranslation();
  const tRef = React.useRef(t);
  React.useEffect(() => {
    tRef.current = t;
  }, [t]);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const storeActivePath = useAppStore((s) => s.activeArtifactPath);
  const storeArtifacts = useAppStore((s) => s.artifactsList);
  const setActiveArtifactPath = useAppStore((s) => s.setActiveArtifactPath);
  const removeArtifact = useAppStore((s) => s.removeArtifact);
  const setRightPanelOpen = useAppStore((s) => s.setRightPanelOpen);

  const [content, setContent] = React.useState<string>("");
  const [loading, setLoading] = React.useState<boolean>(false);
  const [copied, setCopied] = React.useState<boolean>(false);
  const [refreshCount, setRefreshCount] = React.useState<number>(0);
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const cacheRef = React.useRef<Map<string, { content: string; fetchedAt: number }>>(new Map());
  const lastRefreshRef = React.useRef<number>(0);

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const displayTabs = React.useMemo(() => {
    const seenKeys = new Set<string>();
    const tabs: string[] = [];
    for (const p of storeArtifacts) {
      if (!p) continue;
      const key =
        p.replace(/^file:\/\/\//i, "").replace(/^file:\/\//i, "").replace(/\\/g, "/").split("/").pop()?.toLowerCase() || p;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        tabs.push(p);
      }
    }
    return tabs;
  }, [storeArtifacts]);

  const activePath = React.useMemo(() => {
    if (!activeConversationId || displayTabs.length === 0) return "";
    if (propArtifactPath && displayTabs.includes(propArtifactPath)) return propArtifactPath;
    if (storeActivePath && displayTabs.includes(storeActivePath)) return storeActivePath;
    return displayTabs[0] || "";
  }, [activeConversationId, displayTabs, propArtifactPath, storeActivePath]);

  const handleSelectTab = React.useCallback(
    (path: string) => {
      setActiveArtifactPath(path, activeConversationId || undefined);
    },
    [setActiveArtifactPath, activeConversationId]
  );

  const handleCloseTab = React.useCallback(
    (path: string, e: React.MouseEvent) => {
      e.stopPropagation();
      removeArtifact(path, activeConversationId || undefined);
      if (displayTabs.length <= 1) {
        setRightPanelOpen(false);
      }
    },
    [removeArtifact, activeConversationId, displayTabs.length, setRightPanelOpen]
  );

  React.useEffect(() => {
    if (!activePath || !activeConversationId) {
      setContent("");
      setLoading(false);
      return;
    }

    const cleanPath = activePath.startsWith("file://")
      ? (() => {
          try {
            return decodeURIComponent(new URL(activePath).pathname).replace(/^\/([A-Z]:)/i, "$1");
          } catch {
            return activePath.replace(/^file:\/\//i, "").replace(/^\/([A-Z]:)/i, "$1");
          }
        })()
      : activePath;

    const cacheKey = `${activeConversationId}:${cleanPath}`;
    const forceRefresh = refreshCount !== lastRefreshRef.current;
    lastRefreshRef.current = refreshCount;

    let hasCached = false;
    if (!forceRefresh) {
      const cached = cacheRef.current.get(cacheKey);
      if (cached !== undefined) {
        hasCached = true;
        // Refresh LRU order and paint immediately without waiting on network
        cacheRef.current.delete(cacheKey);
        cacheRef.current.set(cacheKey, cached);
        setContent(cached.content);
        setLoading(false);
        if (Date.now() - cached.fetchedAt < ARTIFACT_CACHE_FRESH_MS) {
          return;
        }
      }
    } else {
      cacheRef.current.delete(cacheKey);
    }

    const ac = new AbortController();
    if (!hasCached) setLoading(true);

    const run = async () => {
      try {
        const encodedPath = encodeURIComponent(cleanPath);
        const convParam = `&conversationId=${encodeURIComponent(activeConversationId)}`;
        const res = await apiGet<{ content?: string }>(
          `/api/workspace/file?path=${encodedPath}${convParam}`,
          { signal: ac.signal },
        );
        if (ac.signal.aborted) return;

        let nextContent: string;
        if (res?.content !== undefined) {
          nextContent = res.content;
        } else {
          const filename = cleanPath.replace(/\\/g, "/").split("/").pop() || cleanPath;
          if (filename !== cleanPath) {
            const fallbackRes = await apiGet<{ content?: string }>(
              `/api/workspace/file?path=${encodeURIComponent(filename)}${convParam}`,
              { signal: ac.signal },
            );
            if (ac.signal.aborted) return;
            nextContent = fallbackRes?.content ?? `# ${filename}\n\n${tRef.current("no_artifact_content") || "No content available."}`;
          } else {
            nextContent = `# ${filename}\n\n${tRef.current("no_artifact_content") || "No content available."}`;
          }
        }

        if (cacheRef.current.size >= ARTIFACT_CACHE_MAX) {
          const oldest = cacheRef.current.keys().next();
          if (!oldest.done) cacheRef.current.delete(oldest.value);
        }
        cacheRef.current.set(cacheKey, { content: nextContent, fetchedAt: Date.now() });
        setContent(nextContent);
      } catch {
        if (ac.signal.aborted || hasCached) return;
        const filename = activePath.replace(/\\/g, "/").split("/").pop() || tRef.current("artifact");
        setContent(`# ${filename}\n\n*${tRef.current("unable_to_load_artifact") || "Unable to load artifact content."}*`);
      } finally {
        if (!ac.signal.aborted) {
          setLoading(false);
        }
      }
    };

    void run();

    return () => {
      ac.abort();
    };
  }, [activePath, activeConversationId, refreshCount]);

  const handleCopy = async () => {
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      toast.success(t("artifact_copied"));
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 2000);
    } catch {
      toast.error(t("copy_failed"));
    }
  };

  const activeFileName = activePath ? activePath.replace(/\\/g, "/").split("/").pop() || t("artifact_canvas") : t("artifact_canvas");

  const [viewMode, setViewMode] = React.useState<"markdown" | "preview" | "code">("markdown");

  React.useEffect(() => {
    setViewMode("markdown");
  }, [activePath]);

  const isHtmlOrSvg = React.useMemo(() => {
    if (!activePath) return false;
    const lower = activePath.toLowerCase();
    if (lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".svg")) {
      return true;
    }
    return Boolean(
      content &&
        /^\s*(?:<!doctype\s+html\b|<html[\s>]|<svg[\s>]|<\?xml\b[\s\S]*<svg[\s>])/i.test(content),
    );
  }, [activePath, content]);

  const previewSrcDoc = React.useMemo(() => {
    if (viewMode !== "preview" || !isHtmlOrSvg || !content) return "";
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https: http:; font-src data: https:; form-action 'none'; base-uri 'none';">`;
    if (/<head[^>]*>/i.test(content)) {
      return content.replace(/<head[^>]*>/i, (match) => `${match}${cspMeta}`);
    }
    return `${cspMeta}${content}`;
  }, [viewMode, isHtmlOrSvg, content]);

  const processedMarkdown = React.useMemo(
    () => (viewMode === "markdown" && content ? preprocessContent(content) : ""),
    [viewMode, content],
  );

  return (
    <div className="flex h-full min-h-0 min-w-0 w-full flex-col bg-background overflow-hidden">
      {/* Panel Header */}
      <div className="flex h-9 shrink-0 items-center justify-between border-b px-3 bg-muted/20">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <Sparkles className="size-3.5 text-brand shrink-0" />
          <span className="font-semibold text-xs text-foreground truncate font-mono">
            {activeFileName}
          </span>
          {activePath && (
            <Badge variant="outline" className="h-4 text-[10px] font-mono border-brand/30 text-brand bg-brand/5 shrink-0">
              {t("artifact")}
            </Badge>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0 ms-2">
          {activePath && content && (
            <div className="flex items-center rounded-md border bg-background p-0.5 text-[11px] me-1">
              <button
                type="button"
                onClick={() => setViewMode("markdown")}
                className={cn("px-1.5 py-0.5 rounded text-[10px] font-medium transition-colors", viewMode === "markdown" ? "bg-brand text-brand-foreground" : "text-muted-foreground hover:text-foreground")}
                title={t("markdown_view")}
              >
                {t("view_docs")}
              </button>
              {isHtmlOrSvg && (
                <button
                  type="button"
                  onClick={() => setViewMode("preview")}
                  className={cn("px-1.5 py-0.5 rounded text-[10px] font-medium transition-colors", viewMode === "preview" ? "bg-brand text-brand-foreground" : "text-muted-foreground hover:text-foreground")}
                  title={t("live_preview")}
                >
                  {t("view_preview")}
                </button>
              )}
              <button
                type="button"
                onClick={() => setViewMode("code")}
                className={cn("px-1.5 py-0.5 rounded text-[10px] font-medium transition-colors", viewMode === "code" ? "bg-brand text-brand-foreground" : "text-muted-foreground hover:text-foreground")}
                title={t("raw_code_view")}
              >
                {t("view_code")}
              </button>
            </div>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="size-6"
            onClick={() => setRefreshCount((c) => c + 1)}
            disabled={loading || !activePath}
            title={t("refresh_artifact")}
            aria-label={t("refresh_artifact")}
          >
            <RefreshCw className={cn("size-3", loading && "animate-spin")} />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-6"
            onClick={handleCopy}
            disabled={!content || !activePath}
            title={t("copy_artifact")}
            aria-label={t("copy_artifact")}
          >
            {copied ? <Check className="size-3 text-brand" /> : <Copy className="size-3" />}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-6 text-muted-foreground hover:text-foreground hover:bg-destructive/10 hover:text-destructive transition-colors"
            onClick={(e) => handleCloseTab(activePath || displayTabs[0] || "", e)}
            title={t("close_artifact_canvas")}
            aria-label={t("close_artifact_canvas")}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Artifact File Selection Tabs */}
      {displayTabs.length > 1 && (
        <div className="flex items-center border-b px-2 py-1 gap-1 overflow-x-auto bg-card shrink-0">
          {displayTabs.map((path) => (
            <div
              key={path}
              className={cn(
                "group flex items-center gap-1.5 rounded px-2 py-0.5 text-[11px] font-mono shrink-0 transition-colors border cursor-pointer select-none",
                activePath === path
                  ? "bg-brand/10 border-brand/40 text-brand font-medium"
                  : "border-transparent text-muted-foreground hover:bg-accent/60"
              )}
              onClick={() => handleSelectTab(path)}
            >
              <FileCode className="size-3 shrink-0" />
              <span className="truncate max-w-[140px]">{path.split("/").pop()}</span>
              <button
                type="button"
                onClick={(e) => handleCloseTab(path, e)}
                className="rounded p-0.5 opacity-60 hover:opacity-100 hover:bg-muted text-muted-foreground hover:text-foreground transition-opacity ms-0.5"
                title={t("close_artifact_tab")}
              >
                <X className="size-2.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* View Content */}
      {activePath && content ? (
        <ArtifactBody
          viewMode={viewMode}
          isHtmlOrSvg={isHtmlOrSvg}
          previewSrcDoc={previewSrcDoc}
          activeFileName={activeFileName}
          activePath={activePath}
          content={content}
          processedMarkdown={processedMarkdown}
        />
      ) : (
        <div className="flex flex-col items-center justify-center flex-1 min-h-[300px] text-center p-8 space-y-3 my-auto">
          <div className="rounded-full bg-brand/10 p-3 text-brand border border-brand/20">
            <Sparkles className="size-6" />
          </div>
          <h3 className="text-sm font-semibold text-foreground">{t("no_artifacts_selected")}</h3>
          <p className="text-xs text-muted-foreground max-w-sm leading-relaxed">
            {t("no_artifacts_selected_desc")}
          </p>
        </div>
      )}
    </div>
  );
});

