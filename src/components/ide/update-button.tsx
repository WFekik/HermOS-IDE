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
  isTauriDesktop,
  isStoreDistributed,
  isMsixPackage,
  releaseTagUrl,
  startMicrosoftStoreUpdate,
  MSSTORE_UPDATE_FAILED_EVENT,
  MSSTORE_UPDATE_READY_EVENT,
  MSSTORE_URL,
  MSSTORE_PDP_URI,
  MSSTORE_UPDATES_URI,
  InstallBlockedError,
} from "@/lib/updater";
import { useTranslation } from "@/hooks/use-translation";

function formatMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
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
  const [msixInstalled, setMsixInstalled] = React.useState<boolean | null>(null);
  // True only when the last failure was lock-blocked (InstallBlockedError):
  // quitting helps there (quit fully, then retry/manual-install), but not
  // for signature/download failures — so the Quit button must not ride on
  // the generic `failed` status. Reset on every new attempt.
  const [quitOffer, setQuitOffer] = React.useState(false);
  // Single desktop detector (same one the installer flow branches on) —
  // styling and flow must never disagree about the environment.
  const tauriDesktop = isTauriDesktop();
  const storeDistributed = isStoreDistributed();

  const refreshMsixDetection = React.useCallback(() => {
    if (!storeDistributed) return () => {};
    let cancelled = false;
    isMsixPackage()
      .then((res) => {
        if (!cancelled) setMsixInstalled(res);
      })
      .catch(() => {
        // Unknown, not legacy: a failed probe (old backend, IPC hiccup) must
        // never make a Store build advertise a migration it doesn't need.
        if (!cancelled) setMsixInstalled(null);
      });
    return () => {
      cancelled = true;
    };
  }, [storeDistributed]);

  React.useEffect(() => refreshMsixDetection(), [refreshMsixDetection]);
  React.useEffect(() => {
    if (!menuOpen) return;
    return refreshMsixDetection();
  }, [menuOpen, refreshMsixDetection]);
  React.useEffect(() => {
    if (!storeDistributed) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let unlistenReady: (() => void) | undefined;
    // The Store operation outlives its start command; surface later failures
    // so the titlebar offers a retry instead of spinning until relaunch, and
    // flip to the restart action once the package is staged.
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
  }, [storeDistributed, markFailed, markReadyRestart, t]);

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
        ? storeDistributed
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
          // Keep the Store popup in "available" state with inline guidance so
          // the browser fallback link stays directly clickable.
          setLaunchError(errMsg);
        } else {
          markFailed(errMsg);
        }
      }
    },
    [t, markFailed],
  );

  const manualUrl = React.useMemo(
    () => releaseUrl ?? (storeDistributed ? MSSTORE_URL : releaseTagUrl(latestVersion)),
    [releaseUrl, storeDistributed, latestVersion],
  );

  // Ref-based in-flight lock: `busy` state only flips after re-render, so
  // two clicks in the same tick would both pass a state guard and start two
  // concurrent update.install() flows racing for file locks.
  const inflightRef = React.useRef(false);
  const handleUpdateNow = React.useCallback(async () => {
    if (inflightRef.current || status === "downloading" || status === "installing") return;
    // Store-distributed Windows builds hand the update to Microsoft Store.
    // StoreContext updates the installed package; opening the product page
    // alone only shows "Installed" and cannot apply an update.
    if (storeDistributed) {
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
        } else {
          const target =
            started.status === "not-packaged" ? MSSTORE_PDP_URI : MSSTORE_UPDATES_URI;
          await openExternalWithFeedback(target, MSSTORE_URL, "store");
        }
      } finally {
        inflightRef.current = false;
        setBusy(false);
      }
      return;
    }
    // Web/dev builds have no in-app installer — open the release page.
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
        // macOS/Linux lands here and either relaunched already or needs restart prompt.
        markReadyRestart();
      } else if (result.status === "available") {
        // Native check blipped but the remote confirms an update exists —
        // keep the button on the CONFIRMED version, never vanish silently.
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
        // Genuinely up-to-date race — nothing to show.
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
    storeDistributed,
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
        void openExternalWithFeedback(manualUrl, undefined, storeDistributed ? "store" : "release");
      });
  }, [manualUrl, openExternalWithFeedback, storeDistributed]);

  const handleQuitNow = React.useCallback(() => {
    setMenuOpen(false);
    import("@tauri-apps/plugin-process")
      .then(({ exit }) => exit(0))
      .catch(() => {
        /* capability missing — user quits via the OS */
      });
  }, []);

  if (!visible) return null;

  // Defensive: a version-less state must never render "Update to v" or a
  // ".../tag/v" garbage link — degrade to the error text and hide version actions.
  const hasVersion = latestVersion !== "";
  const inFlight = status === "downloading" || status === "installing" || busy;
  const Icon = inFlight
    ? Loader2
    : status === "failed" || status === "ready-restart"
      ? RotateCcw
      : Download;

  const storePrimaryLabel =
    msixInstalled === false
      ? t("update_migrate_msstore")
      : t("update_in_msstore");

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
                {status === "available" && (
                  <span
                    aria-hidden
                    className="absolute top-1 right-1 size-1.5 rounded-full bg-emerald-500"
                  />
                )}
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>{tooltipText}</TooltipContent>
        </Tooltip>

        <PopoverContent align="end" className="w-80 p-0" sideOffset={8}>
          <div className="px-3 pt-3 pb-2">
            <p className="text-sm font-semibold">
              {hasVersion
                ? t("update_to_version", { version: latestVersion })
                : (error ?? t("update_failed"))}
            </p>
            {hasVersion && (
              <p className="text-xs text-muted-foreground mt-0.5">
                {releaseName || `v${currentVersion} → v${latestVersion}`}
              </p>
            )}
            {storeDistributed && hasVersion && (
              <p className="text-xs text-muted-foreground mt-1.5">
                {msixInstalled === false
                  ? t("update_migrate_msstore_desc")
                  : t("update_msstore_desc")}
              </p>
            )}
            {releaseNotes && (
              <p className="text-xs text-muted-foreground mt-2 max-h-24 overflow-y-auto whitespace-pre-wrap break-words">
                {releaseNotes.slice(0, 600)}
              </p>
            )}
          </div>

          {status === "downloading" && (
            <div className="px-3 pb-2">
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
            <div className="px-3 pb-2 flex items-start gap-2">
              <Loader2 className="size-3.5 mt-0.5 shrink-0 animate-spin text-muted-foreground" />
              <p className="text-xs text-muted-foreground">
                {storeDistributed ? t("update_msstore_started") : t("update_installing")}
              </p>
            </div>
          )}

          {(status === "failed" || launchError) && (
            <div className="px-3 pb-2">
              <p className="text-xs text-destructive break-words">
                {launchError ?? error ?? t("update_failed")}
              </p>
            </div>
          )}

          {status === "ready-restart" && (
            <div className="px-3 pb-2">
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
                {storeDistributed ? <Store className="size-3.5" /> : <Download className="size-3.5" />}
                {status === "failed"
                  ? t("update_retry_update")
                  : storeDistributed
                    ? storePrimaryLabel
                    : t("update_now")}
              </Button>
            )}
            {((status === "failed" && quitOffer) ||
              (status === "installing" && storeDistributed)) &&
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
                    storeDistributed ? MSSTORE_URL : manualUrl,
                    undefined,
                    storeDistributed ? "store" : "release",
                  )
                }
              >
                <ExternalLink className="size-3.5" />
                {storeDistributed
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
