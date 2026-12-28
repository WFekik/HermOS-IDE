"use client";

import * as React from "react";
import { Download, Loader2, RotateCcw, ExternalLink, Power, Store } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useUpdateStore, shouldShowUpdateButton } from "@/stores/update-store";
import {
  checkForUpdates,
  getInstallChannel,
  isTauriDesktop,
  releaseTagUrl,
  startMicrosoftStoreUpdate,
  MSSTORE_UPDATE_FAILED_EVENT,
  MSSTORE_UPDATE_READY_EVENT,
  MSSTORE_URL,
  MSSTORE_UPDATES_URI,
  InstallBlockedError,
  type InstallChannel,
} from "@/lib/updater";
import { useTranslation } from "@/hooks/use-translation";

function formatMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function channelBadgeLabel(channel: InstallChannel): string | null {
  switch (channel) {
    case "msix":
      return "Microsoft Store";
    case "nsis":
      return "GitHub · NSIS";
    case "msi":
      return "GitHub · MSI";
    case "macos":
      return "GitHub · macOS";
    case "linux":
      return "GitHub · Linux";
    default:
      return null;
  }
}

/**
 * Persistent titlebar update affordance (sits with the window controls, like
 * a browser's download button). It NEVER auto-dismisses: once an update is
 * known it stays until the user updates, restarts, or explicitly defers
 * ("Not now") — downloading is always the user's choice.
 *
 * Uses Popover (not DropdownMenu) so interactive buttons, scrollable release
 * notes, Tab navigation, and Tooltip hover work without pointer/focus races.
 */
export function UpdateButton() {
  const { t } = useTranslation();
  const status = useUpdateStore((s) => s.status);
  const currentVersion = useUpdateStore((s) => s.currentVersion);
  const latestVersion = useUpdateStore((s) => s.latestVersion);
  const releaseName = useUpdateStore((s) => s.releaseName);
  const releaseNotes = useUpdateStore((s) => s.releaseNotes);
  const releaseUrl = useUpdateStore((s) => s.releaseUrl);
  const source = useUpdateStore((s) => s.source);
  const downloadedBytes = useUpdateStore((s) => s.downloadedBytes);
  const totalBytes = useUpdateStore((s) => s.totalBytes);
  const error = useUpdateStore((s) => s.error);
  const visible = useUpdateStore(shouldShowUpdateButton);
  const markAvailable = useUpdateStore((s) => s.markAvailable);
  const markDownloading = useUpdateStore((s) => s.markDownloading);
  const markInstalling = useUpdateStore((s) => s.markInstalling);
  const markReadyRestart = useUpdateStore((s) => s.markReadyRestart);
  const markFailed = useUpdateStore((s) => s.markFailed);
  const dismiss = useUpdateStore((s) => s.dismiss);
  const reset = useUpdateStore((s) => s.reset);

  const [menuOpen, setMenuOpen] = React.useState(false);
  const [tooltipOpen, setTooltipOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [launchError, setLaunchError] = React.useState<string | null>(null);
  const [channel, setChannel] = React.useState<InstallChannel>("unknown");
  // True only when the last failure was lock-blocked (InstallBlockedError).
  const [quitOffer, setQuitOffer] = React.useState(false);
  const tauriDesktop = isTauriDesktop();
  const isMsix = source === "msstore" || channel === "msix";

  const refreshChannel = React.useCallback(() => {
    if (!tauriDesktop) return () => {};
    let cancelled = false;
    getInstallChannel()
      .then((res) => {
        if (!cancelled) setChannel(res);
      })
      .catch(() => {
        if (!cancelled) setChannel("unknown");
      });
    return () => {
      cancelled = true;
    };
  }, [tauriDesktop]);

  React.useEffect(() => refreshChannel(), [refreshChannel]);
  React.useEffect(() => {
    if (!menuOpen) return;
    return refreshChannel();
  }, [menuOpen, refreshChannel]);
  React.useEffect(() => {
    if (!isMsix) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let unlistenReady: (() => void) | undefined;
    import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        const cleanupFailed = await listen<string>(MSSTORE_UPDATE_FAILED_EVENT, (event) => {
          if (useUpdateStore.getState().status !== "installing") return;
          setQuitOffer(false);
          markFailed(event.payload || t("update_failed"));
        });
        const cleanupReady = await listen(MSSTORE_UPDATE_READY_EVENT, () => {
          markReadyRestart();
        });
        if (disposed) {
          cleanupFailed();
          cleanupReady();
        } else {
          unlisten = cleanupFailed;
          unlistenReady = cleanupReady;
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
      unlistenReady?.();
    };
  }, [isMsix, markFailed, markReadyRestart, t]);

  const handleOpenChange = React.useCallback((nextOpen: boolean) => {
    setMenuOpen(nextOpen);
    if (nextOpen) {
      setTooltipOpen(false);
      setLaunchError(null);
    }
  }, []);

  const percent =
    totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : null;

  const tooltipText =
    status === "downloading"
      ? percent !== null
        ? t("update_downloading_progress", {
            version: latestVersion,
            percent,
            downloaded: formatMb(downloadedBytes),
            total: formatMb(totalBytes),
          })
        : t("update_downloading", { version: latestVersion })
      : status === "installing"
        ? isMsix
          ? t("update_msstore_started")
          : t("update_installing")
        : status === "ready-restart"
          ? t("update_ready_restart")
          : status === "failed"
            ? (error ?? t("update_failed"))
            : t("update_to_version", { version: latestVersion });

  const openExternalWithFeedback = React.useCallback(
    async (primaryUrl: string, fallbackUrl?: string, kind: "store" | "release" = "release") => {
      setLaunchError(null);
      let opened = false;
      try {
        const { openExternalUrl } = await import("@/lib/open-external");
        opened = await openExternalUrl(primaryUrl);
        if (!opened && fallbackUrl && fallbackUrl !== primaryUrl) {
          opened = await openExternalUrl(fallbackUrl);
        }
      } catch {
        opened = false;
      }

      if (!opened) {
        const target = fallbackUrl || primaryUrl;
        if (!target.toLowerCase().startsWith("ms-windows-store:")) {
          try {
            const win = window.open(target, "_blank", "noopener,noreferrer");
            if (win) opened = true;
          } catch {
            opened = false;
          }
        }
      }

      if (opened) {
        setMenuOpen(false);
        toast.info(
          kind === "store"
            ? t("update_opening_msstore")
            : t("update_opening_release"),
          { id: "app-update-open" },
        );
      } else {
        const errMsg =
          kind === "store"
            ? t("update_open_store_failed")
            : t("update_open_release_failed");
        toast.error(errMsg, { id: "app-update-open" });
        if (kind === "store") {
          setLaunchError(errMsg);
        } else {
          markFailed(errMsg);
        }
      }
    },
    [t, markFailed],
  );

  const manualUrl = React.useMemo(
    () => releaseUrl ?? (isMsix ? MSSTORE_URL : releaseTagUrl(latestVersion)),
    [releaseUrl, isMsix, latestVersion],
  );

  const inflightRef = React.useRef(false);
  const handleUpdateNow = React.useCallback(async () => {
    if (inflightRef.current || status === "downloading" || status === "installing") return;
    if (isMsix) {
      inflightRef.current = true;
      setBusy(true);
      setQuitOffer(false);
      setLaunchError(null);
      try {
        const started = await startMicrosoftStoreUpdate();
        if (started.status === "started") {
          setMenuOpen(false);
          markInstalling();
          toast.info(t("update_msstore_started"), {
            id: "app-update-open",
            duration: 12000,
          });
        } else if (started.status === "no-update") {
          setMenuOpen(false);
          toast.success(`${t("up_to_date")} (v${currentVersion}).`);
          reset();
        } else {
          await openExternalWithFeedback(MSSTORE_UPDATES_URI, MSSTORE_URL, "store");
        }
      } finally {
        inflightRef.current = false;
        setBusy(false);
      }
      return;
    }
    if (!isTauriDesktop()) {
      await openExternalWithFeedback(manualUrl, undefined, "release");
      return;
    }
    setMenuOpen(false);
    inflightRef.current = true;
    setBusy(true);
    setQuitOffer(false);
    try {
      const result = await checkForUpdates(true, {
        quiet: true,
        onProgress: (d, total) => markDownloading(d, total),
        onStage: (stage) => {
          if (stage === "installing") markInstalling();
        },
      });
      if (result.status === "downloaded") {
        markReadyRestart();
      } else if (result.status === "available") {
        markAvailable({
          currentVersion: result.currentVersion,
          latestVersion: result.latestVersion,
          releaseName: result.releaseName,
          releaseNotes: result.releaseNotes,
          releaseUrl: result.releaseUrl,
          source: result.source,
        });
      } else if (result.status === "error") {
        markFailed(result.message);
      } else {
        reset();
      }
    } catch (e) {
      setQuitOffer(e instanceof InstallBlockedError);
      markFailed(e instanceof Error ? e.message : String(e));
    } finally {
      inflightRef.current = false;
      setBusy(false);
    }
  }, [
    t,
    status,
    currentVersion,
    isMsix,
    manualUrl,
    openExternalWithFeedback,
    markAvailable,
    markDownloading,
    markInstalling,
    markReadyRestart,
    markFailed,
    reset,
  ]);

  const handleRestartNow = React.useCallback(() => {
    setMenuOpen(false);
    import("@tauri-apps/plugin-process")
      .then(({ relaunch }) => relaunch())
      .catch(() => {
        void openExternalWithFeedback(manualUrl, undefined, isMsix ? "store" : "release");
      });
  }, [manualUrl, openExternalWithFeedback, isMsix]);

  const handleQuitNow = React.useCallback(() => {
    setMenuOpen(false);
    import("@tauri-apps/plugin-process")
      .then(({ exit }) => exit(0))
      .catch(() => {
        /* capability missing — user quits via the OS */
      });
  }, []);

  if (!visible) return null;

  const hasVersion = latestVersion !== "";
  const inFlight = status === "downloading" || status === "installing" || busy;
  const Icon = inFlight
    ? Loader2
    : status === "failed" || status === "ready-restart"
      ? RotateCcw
      : Download;
  const badgeLabel = channelBadgeLabel(channel);

  return (
    <div
      data-tauri-drag-region="false"
      style={tauriDesktop ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties) : undefined}
      className="shrink-0"
    >
      <Popover open={menuOpen} onOpenChange={handleOpenChange}>
        <Tooltip open={tooltipOpen && !menuOpen} onOpenChange={setTooltipOpen}>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-8 relative inline-flex items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                aria-label={tooltipText}
                aria-expanded={menuOpen}
              >
                <Icon className={`size-3.5 ${inFlight ? "animate-spin" : ""}`} strokeWidth={1.8} />
                {(status === "available" || status === "ready-restart") && (
                  <span
                    aria-hidden
                    className={`absolute top-1.5 right-1.5 size-1.5 rounded-full ${
                      status === "ready-restart" ? "bg-brand" : "bg-emerald-500"
                    }`}
                  />
                )}
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>{tooltipText}</TooltipContent>
        </Tooltip>

        <PopoverContent align="end" className="w-80 p-0 shadow-lg" sideOffset={8}>
          <div className="px-3.5 pt-3.5 pb-2.5">
            <div className="flex items-start justify-between gap-2">
              <p className="text-sm font-semibold leading-tight">
                {hasVersion
                  ? t("update_to_version", { version: latestVersion })
                  : (error ?? t("update_failed"))}
              </p>
              {badgeLabel && (
                <span className="shrink-0 rounded-full border border-border/70 bg-muted/60 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {badgeLabel}
                </span>
              )}
            </div>
            {hasVersion && (
              <p className="text-xs text-muted-foreground mt-1 font-mono tabular-nums">
                {currentVersion ? `v${currentVersion} → v${latestVersion}` : releaseName}
              </p>
            )}
            {isMsix && hasVersion && (
              <p className="text-xs text-muted-foreground mt-1.5">
                {t("update_msstore_desc")}
              </p>
            )}
            {releaseNotes && (
              <p className="text-xs text-muted-foreground mt-2 max-h-28 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted/40 p-2 border border-border/50">
                {releaseNotes.slice(0, 600)}
              </p>
            )}
          </div>

          {status === "downloading" && (
            <div className="px-3.5 pb-2.5">
              <div
                className="h-1.5 w-full overflow-hidden rounded-full bg-secondary"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent ?? undefined}
                aria-label={t("update_downloading", { version: latestVersion })}
              >
                {percent !== null ? (
                  <div className="h-full bg-brand transition-[width]" style={{ width: `${percent}%` }} />
                ) : (
                  <div className="h-full w-1/3 animate-pulse bg-brand" />
                )}
              </div>
              <p className="text-xs text-muted-foreground mt-1.5 tabular-nums">
                {percent !== null
                  ? t("update_downloading_progress", {
                      version: latestVersion,
                      percent,
                      downloaded: formatMb(downloadedBytes),
                      total: formatMb(totalBytes),
                    })
                  : t("update_downloading", { version: latestVersion })}
              </p>
            </div>
          )}

          {status === "installing" && (
            <div className="px-3.5 pb-2.5 flex items-start gap-2">
              <Loader2 className="size-3.5 mt-0.5 shrink-0 animate-spin text-muted-foreground" />
              <p className="text-xs text-muted-foreground">
                {isMsix ? t("update_msstore_started") : t("update_installing")}
              </p>
            </div>
          )}

          {(status === "failed" || launchError) && (
            <div className="px-3.5 pb-2.5">
              <p className="text-xs text-destructive break-words rounded-md bg-destructive/10 px-2 py-1.5 border border-destructive/20">
                {launchError ?? error ?? t("update_failed")}
              </p>
            </div>
          )}

          {status === "ready-restart" && (
            <div className="px-3.5 pb-2.5">
              <p className="text-xs text-muted-foreground">{t("update_ready_restart_desc")}</p>
            </div>
          )}

          <Separator />

          <div className="flex flex-col gap-1 p-2">
            {(status === "available" || status === "failed") && (
              <Button
                type="button"
                size="sm"
                className="w-full justify-start gap-2"
                disabled={inFlight}
                onClick={() => void handleUpdateNow()}
              >
                {isMsix ? <Store className="size-3.5" /> : <Download className="size-3.5" />}
                {status === "failed"
                  ? t("update_retry_update")
                  : isMsix
                    ? t("update_in_msstore")
                    : t("update_now")}
              </Button>
            )}
            {((status === "failed" && quitOffer) ||
              (status === "installing" && isMsix)) &&
              tauriDesktop && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start gap-2"
                  onClick={handleQuitNow}
                >
                  <Power className="size-3.5" />
                  {t("update_quit_now")}
                </Button>
              )}
            {status === "ready-restart" && tauriDesktop && (
              <Button type="button" size="sm" className="w-full justify-start gap-2" onClick={handleRestartNow}>
                <RotateCcw className="size-3.5" />
                {t("update_restart_now")}
              </Button>
            )}
            {hasVersion && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start gap-2"
                onClick={() =>
                  void openExternalWithFeedback(
                    isMsix ? MSSTORE_URL : manualUrl,
                    undefined,
                    isMsix ? "store" : "release",
                  )
                }
              >
                <ExternalLink className="size-3.5" />
                {isMsix
                  ? t("update_view_in_browser")
                  : releaseUrl
                    ? t("update_view_release")
                    : t("update_install_manually")}
              </Button>
            )}
            {(status === "available" || status === "failed") && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start text-muted-foreground"
                onClick={() => {
                  setMenuOpen(false);
                  dismiss();
                }}
              >
                {t("update_not_now")}
              </Button>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
