"use client";

import * as React from "react";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderInput,
  FolderOpen,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { withInstanceTokenQuery } from "@/lib/instance-token";
import { useInstanceToken } from "@/hooks/use-instance-token";
import {
  copyDownloadToWorkspace,
  openDownload,
  revealDownload,
  toErrorMessage,
  type BrowserDownloadItem,
} from "@/components/browser/types";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function joinDownloadPath(dir: string | undefined, fileName: string): string {
  if (!dir) return fileName;
  const sep = dir.includes("\\") ? "\\" : "/";
  const trimmed = dir.endsWith("/") || dir.endsWith("\\") ? dir.slice(0, -1) : dir;
  return `${trimmed}${sep}${fileName}`;
}

export interface BrowserDownloadsPopoverProps {
  downloads: BrowserDownloadItem[];
  downloadsDir?: string;
  sessionKey?: string;
  hasSession: boolean;
  isFetching?: boolean;
  onRefresh: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function BrowserDownloadsPopover({
  downloads,
  downloadsDir,
  sessionKey,
  hasSession,
  isFetching = false,
  onRefresh,
  open,
  onOpenChange,
}: BrowserDownloadsPopoverProps) {
  const instanceToken = useInstanceToken();
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopyText = async (text: string, key: string, successLabel: string) => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        throw new Error("Clipboard API unavailable.");
      }
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, 1800);
      toast.success(successLabel);
    } catch (err) {
      toast.error(toErrorMessage(err));
    }
  };

  const handleOpenFile = async (item: BrowserDownloadItem) => {
    const opKey = `open:${item.fileName}`;
    setBusyKey(opKey);
    try {
      await openDownload(item.fileName, sessionKey);
    } catch (err) {
      toast.error(toErrorMessage(err));
    } finally {
      setBusyKey((cur) => (cur === opKey ? null : cur));
    }
  };

  const handleReveal = async (fileName?: string) => {
    const opKey = fileName ? `reveal:${fileName}` : "reveal:__dir__";
    setBusyKey(opKey);
    try {
      await revealDownload(fileName, sessionKey);
    } catch (err) {
      toast.error(toErrorMessage(err));
    } finally {
      setBusyKey((cur) => (cur === opKey ? null : cur));
    }
  };

  const handleCopyToWorkspace = async (fileName: string) => {
    const opKey = `ws:${fileName}`;
    setBusyKey(opKey);
    try {
      const res = await copyDownloadToWorkspace(fileName, undefined, sessionKey);
      toast.success(`Saved to workspace: ${res.destPath ?? fileName}`);
    } catch (err) {
      toast.error(toErrorMessage(err));
    } finally {
      setBusyKey((cur) => (cur === opKey ? null : cur));
    }
  };

  const disabled = !hasSession && downloads.length === 0 && !downloadsDir;

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          className="relative size-7 rounded-full p-0"
          disabled={disabled}
          aria-label="Downloads"
          title="Downloads"
          data-testid="browser-downloads-trigger"
        >
          <Download className="size-3.5" />
          {downloads.length > 0 && (
            <span className="absolute -top-0.5 -end-0.5 flex size-3.5 items-center justify-center rounded-full bg-foreground text-[9px] font-mono text-background">
              {downloads.length > 9 ? "9+" : downloads.length}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0 overflow-hidden">
        <div className="flex items-center justify-between border-b px-3 py-2">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-medium">Downloads</span>
            {downloads.length > 0 && (
              <span className="rounded-full bg-muted px-1.5 py-px font-mono text-[10px] text-muted-foreground">
                {downloads.length}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {downloadsDir && (
              <Button
                size="sm"
                variant="ghost"
                className="h-6 gap-1 px-1.5 text-[10px]"
                onClick={() => void handleReveal(undefined)}
                disabled={busyKey === "reveal:__dir__"}
                aria-label="Open downloads folder"
                title="Open downloads folder"
              >
                <FolderOpen className="size-3" />
                Open folder
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="h-6 gap-1 px-1.5 text-[10px]"
              onClick={onRefresh}
              disabled={isFetching}
              aria-label="Refresh downloads"
            >
              <RefreshCw className={cn("size-2.5", isFetching && "animate-spin")} />
              Refresh
            </Button>
          </div>
        </div>

        {downloadsDir && (
          <div className="flex items-center justify-between gap-1.5 border-b bg-muted/35 px-3 py-1.5">
            <div className="min-w-0 flex-1">
              <p className="text-[10px] text-muted-foreground">Saved to OS Downloads</p>
              <p
                data-testid="browser-downloads-dir"
                className="truncate font-mono text-[10.5px] text-foreground/90"
                title={downloadsDir}
              >
                {downloadsDir}
              </p>
            </div>
            <button
              type="button"
              onClick={() =>
                void handleCopyText(
                  downloadsDir,
                  "dir",
                  `Copied folder path: ${downloadsDir}`,
                )
              }
              className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              aria-label="Copy downloads folder path"
              title="Copy folder path"
            >
              {copiedKey === "dir" ? (
                <Check className="size-3 text-emerald-500" />
              ) : (
                <Copy className="size-3" />
              )}
            </button>
          </div>
        )}

        <div className="p-2">
          {downloads.length === 0 ? (
            <div className="py-5 text-center">
              <p className="text-xs text-muted-foreground">
                No downloaded files yet.
              </p>
              {downloadsDir && (
                <p className="mt-1 px-2 text-[10px] text-muted-foreground/80">
                  Browser downloads save directly to your Downloads folder.
                </p>
              )}
            </div>
          ) : (
            <ul className="max-h-64 space-y-1.5 overflow-y-auto">
              {downloads.map((d) => {
                const fullPath = d.filePath || joinDownloadPath(downloadsDir, d.fileName);
                const dlHref = withInstanceTokenQuery(
                  sessionKey
                    ? `/api/browser/downloads/${encodeURIComponent(d.fileName)}?sessionKey=${encodeURIComponent(sessionKey)}`
                    : `/api/browser/downloads/${encodeURIComponent(d.fileName)}`,
                  instanceToken,
                );
                const isInProgress = d.state === "in_progress";
                const isFailed = d.state === "failed";
                return (
                  <li
                    key={`${d.fileName}:${d.modifiedAt}`}
                    className="rounded-md border border-border/70 bg-background/60 px-2.5 py-2 text-xs transition-colors hover:border-border"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p
                          className="truncate font-mono text-[11px] font-medium text-foreground"
                          title={fullPath}
                        >
                          {d.fileName}
                        </p>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-muted-foreground">
                          <span>{formatBytes(d.sizeBytes)}</span>
                          {isInProgress && (
                            <span className="inline-flex items-center gap-0.5 text-brand">
                              <Loader2 className="size-2.5 animate-spin" />
                              Downloading…
                            </span>
                          )}
                          {isFailed && (
                            <span className="text-destructive">Failed</span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="mt-1.5 flex items-center justify-between gap-1 border-t border-border/50 pt-1.5">
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleOpenFile(d)}
                          disabled={isInProgress || isFailed || busyKey === `open:${d.fileName}`}
                          className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[10.5px] font-medium text-foreground/90 transition-colors hover:bg-accent disabled:opacity-40"
                          aria-label={`Open ${d.fileName}`}
                          title="Open file"
                        >
                          <ExternalLink className="size-3" />
                          Open
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleReveal(d.fileName)}
                          disabled={busyKey === `reveal:${d.fileName}`}
                          className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
                          aria-label={`Open folder for ${d.fileName}`}
                          title="Open containing folder"
                        >
                          <FolderOpen className="size-3" />
                          Folder
                        </button>
                      </div>

                      <div className="flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() =>
                            void handleCopyText(
                              fullPath,
                              `file:${d.fileName}`,
                              `Copied path: ${fullPath}`,
                            )
                          }
                          className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          aria-label={`Copy path for ${d.fileName}`}
                          title={`Copy path (${fullPath})`}
                        >
                          {copiedKey === `file:${d.fileName}` ? (
                            <Check className="size-3 text-emerald-500" />
                          ) : (
                            <Copy className="size-3" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleCopyToWorkspace(d.fileName)}
                          disabled={busyKey === `ws:${d.fileName}`}
                          className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
                          aria-label={`Copy ${d.fileName} to workspace`}
                          title="Copy to workspace"
                        >
                          <FolderInput className="size-3" />
                        </button>
                        <a
                          href={dlHref}
                          download={d.fileName}
                          className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          aria-label={`Save ${d.fileName} via browser`}
                          title="Save via browser"
                        >
                          <Download className="size-3" />
                        </a>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
