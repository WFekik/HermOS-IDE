"use client";

import * as React from "react";
import {
  useQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Globe,
  ArrowLeft,
  ArrowRight,
  RotateCw,
  Camera,
  X,
  MousePointerClick,
  Keyboard,
  ChevronUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Loader2,
  AlertTriangle,
  ExternalLink,
  ListTree,
  ShieldCheck,
  Download,
  Terminal,
  Code2,
  Crosshair,
  MessageSquare,
  Cpu,
  Square,
  CheckCircle2,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { SnapshotView } from "@/components/browser/snapshot-view";
import { ScreenshotDialog } from "@/components/browser/screenshot-dialog";
import { BrowserDownloadsPopover } from "@/components/browser/downloads-popover";
import {
  browserKeys,
  openBrowser,
  setBrowserViewport,
  fetchSnapshot,
  fetchSession,
  clickElement,
  typeIntoElement,
  pressKey,
  scrollBrowser,
  goBackBrowser,
  goForwardBrowser,
  reloadBrowser,
  fetchScreenshot,
  fetchDownloads,
  revealDownload,
  fetchBrowserConsole,
  fetchBrowserRuntime,
  provisionBrowserRuntime,
  closeBrowser,
  startBrowserPicker,
  pollBrowserPicker,
  stopBrowserPicker,
  stopAgentBrowser,
  normalizeBrowserUrl,
  toErrorMessage,
  PRESSABLE_KEYS,
  type ScrollDirection,
  type SnapshotLine,
  type BrowserDownloadItem,
  type BrowserDownloadsResponse,
  type BrowserSession,
  type BrowserRuntimeStatus,
  type BrowserViewportConfig,
} from "@/components/browser/types";
import type { BrowserElementComment } from "@/lib/browser-picker";
import { subscribeBrowserEvents } from "@/lib/browser-client";
import { isTauri } from "@/lib/tauri";
import {
  bindNativeSession,
  closeNativeWebview,
  computeFittedNativeRect,
  computeFittedViewportDimensions,
  computeNativeBounds,
  computeNativeClipBounds,
  getNormalizedDevicePixelRatio,
  snapViewportForDpr,
  createNativeWebview,
  fetchNativeServerCapabilities,
  fetchNativeTargets,
  focusNativeWebview,
  getNativeCapabilities,
  nativeWebviewLabel,
  navigateNativeWebview,
  type NativeBounds,
  onNativeWebviewNav,
  onNativeWebviewPopup,
  pickNativeBindCandidates,
  setNativeWebviewBounds,
  syncNativeUrl,
  unbindNativeSession,
} from "@/lib/native-browser";
import { tOr } from "@/lib/i18n";
import { type BrowserTrustTier } from "@/lib/browser-trust";
import { useAppStore } from "@/stores/app-store";
import { useTranslation } from "@/hooks/use-translation";

/* ------------------------------------------------------------------ *
 * BrowserPanel — Unified real-time interactive browser viewport.
 *
 * Preferred renderer (Windows/Tauri): a native child webview glued to the
 * panel rect, with the agent attached to the same page over CDP — zero
 * encode/decode. Fallback (web mode, non-Windows, bind failure): live CDP
 * screencast frames painted imperatively via rAF at up to 60fps.
 * ------------------------------------------------------------------ */

export interface BrowserPanelProps {
  sessionKey?: string | null;
  initialUrl?: string | null;
}

export function BrowserPanel({ sessionKey, initialUrl }: BrowserPanelProps) {
  return <BrowserPanelInner sessionKey={sessionKey} initialUrl={initialUrl} />;
}

const QUICK_LINKS = [
  "google.com",
  "github.com",
  "developer.mozilla.org",
];

function matchesSessionScope(
  eventSessionKey: string | undefined,
  panelSessionKey?: string | null,
): boolean {
  const panelKey = panelSessionKey?.trim();
  if (!panelKey || panelKey === "default") {
    return !eventSessionKey || !eventSessionKey.includes(":");
  }
  if (!eventSessionKey) return false;
  return eventSessionKey === panelKey || eventSessionKey.endsWith(`:${panelKey}`);
}

type InspectorTab = "elements" | "console";

function safeHttpHref(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function BrowserPanelInner({ sessionKey, initialUrl }: BrowserPanelProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const normalizedSessionKey = sessionKey?.trim() || undefined;
  const sessionKeySet = React.useMemo(
    () => ({
      session: normalizedSessionKey
        ? browserKeys.sessionScoped(normalizedSessionKey)
        : browserKeys.session,
      snapshot: normalizedSessionKey
        ? browserKeys.snapshotScoped(normalizedSessionKey)
        : browserKeys.snapshot,
      downloads: normalizedSessionKey
        ? browserKeys.downloadsScoped(normalizedSessionKey)
        : browserKeys.downloads,
      console: normalizedSessionKey
        ? browserKeys.consoleScoped(normalizedSessionKey)
        : browserKeys.console,
      screenshot: normalizedSessionKey
        ? (["browser", "screenshot", normalizedSessionKey] as const)
        : (["browser", "screenshot"] as const),
    }),
    [normalizedSessionKey],
  );
  const browserActivity = useAppStore((s) => s.browserActivity);
  const browserAgentActive = useAppStore((s) => s.browserAgentActive);
  const browserAgentScopes = useAppStore((s) => s.browserAgentScopes);
  const setBrowserScopeActive = useAppStore((s) => s.setBrowserScopeActive);
  const openNewBrowserTab = useAppStore((s) => s.openNewBrowserTab);
  const browserActivityTrails = useAppStore((s) => s.browserActivityTrails);
  const lastBrowserActivityScope = useAppStore((s) => s.lastBrowserActivityScope);
  const activityScope =
    normalizedSessionKey ?? browserActivity.sessionKey ?? lastBrowserActivityScope;
  const activitySteps = activityScope ? browserActivityTrails[activityScope] ?? [] : [];
  const chatLayoutMode = useAppStore((s) => s.chatLayoutMode);
  const chatPeekOpen = useAppStore((s) => s.chatPeekOpen);
  const setChatPeekOpen = useAppStore((s) => s.setChatPeekOpen);
  const setBrowserActivity = useAppStore((s) => s.setBrowserActivity);
  const activityMatchesThisTab = matchesSessionScope(
    browserActivity.sessionKey ?? undefined,
    normalizedSessionKey,
  );
  const activeAgentBusy =
    (normalizedSessionKey ? Boolean(browserAgentScopes[normalizedSessionKey]) : false) ||
    (browserActivity.active && activityMatchesThisTab) ||
    (!normalizedSessionKey && browserAgentActive);
  const activeAgentBusyRef = React.useRef(activeAgentBusy);
  React.useEffect(() => {
    activeAgentBusyRef.current = activeAgentBusy;
  }, [activeAgentBusy]);

  // Core session & address bar state
  const [session, setSession] = React.useState<BrowserSession | null>(null);
  const [urlInput, setUrlInput] = React.useState(initialUrl ?? "");
  const [sseConnected, setSseConnected] = React.useState(false);

  // Live stream frame state (dimensions only trigger React render when changed; frames paint via rAF)
  const [actionError, setActionError] = React.useState<string | null>(null);

  // Native pane (Tauri child webview): when supported, the visible page is a
  // real WebView2 instead of the screencast canvas; the agent attaches to it
  // over CDP. Falls back to screencast whenever support/bind is unavailable.
  const [nativeSupported, setNativeSupported] = React.useState(false);
  const [nativeBound, setNativeBound] = React.useState(false);
  const nativeModeRef = React.useRef(false);
  const nativeCdpPortRef = React.useRef<number | null>(null);
  const [outerSize, setOuterSize] = React.useState<{ width: number; height: number } | null>(null);
  const outerSizeRef = React.useRef<{ width: number; height: number } | null>(null);
  const nativePlaceholderRef = React.useRef<HTMLDivElement | null>(null);
  const measuredViewportRef = React.useRef<{ width: number; height: number; deviceScaleFactor: number } | null>(null);
  const appliedViewportRef = React.useRef<string>("");
  const viewportSyncTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const nativeTargetIdRef = React.useRef<string | null>(null);
  const nativeLabelRef = React.useRef<string | null>(null);
  const lastNavigatedRef = React.useRef("");
  const nativeReadyRef = React.useRef(false);
  const nativeAliveRef = React.useRef(false);
  const nativeCloseTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const nativeCloseLabelRef = React.useRef<string | null>(null);
  const [nativeBindNonce, setNativeBindNonce] = React.useState(0);
  const nativeBoundsSyncRef = React.useRef<(() => void) | null>(null);
  const [downloadsOpen, setDownloadsOpen] = React.useState(false);
  const [activityOpen, setActivityOpen] = React.useState(false);

  const reportError = React.useCallback((e: unknown) => {
    const msg = toErrorMessage(e);
    setActionError(msg);
    toast.error(msg);
  }, []);

  const [pickerActive, setPickerActive] = React.useState(false);
  const [pickerBusy, setPickerBusy] = React.useState(false);
  const [commentTarget, setCommentTarget] = React.useState<SnapshotLine | null>(null);
  const [commentText, setCommentText] = React.useState("");
  const pickerSessionKeyRef = React.useRef<string | undefined>(normalizedSessionKey);
  React.useEffect(() => {
    pickerSessionKeyRef.current = normalizedSessionKey;
  }, [normalizedSessionKey]);
  const pickerUrlRef = React.useRef<string | null>(null);

  const dispatchElementComment = React.useCallback(
    (entry: BrowserElementComment) => {
      window.dispatchEvent(
        new CustomEvent<BrowserElementComment>("hermos:browser-element-comment", {
          detail: entry,
        }),
      );
      if (chatLayoutMode === "collapsed") {
        setChatPeekOpen(true);
      }
      toast.success(
        entry.mode === "send"
          ? "Sent browser element comment to agent."
          : "Added browser element comment to chat.",
      );
    },
    [chatLayoutMode, setChatPeekOpen],
  );

  const toggleElementPicker = React.useCallback(async () => {
    if (pickerBusy || !session || activeAgentBusy) return;
    setPickerBusy(true);
    setActionError(null);
    try {
      if (pickerActive) {
        setPickerActive(false);
        pickerUrlRef.current = null;
        await stopBrowserPicker(normalizedSessionKey).catch(() => {});
        return;
      }
      await startBrowserPicker(normalizedSessionKey);
      pickerUrlRef.current = session.url;
      setPickerActive(true);
      toast.success("Click any element in the page to comment (Esc to cancel).");
    } catch (e) {
      setPickerActive(false);
      pickerUrlRef.current = null;
      reportError(e);
    } finally {
      setPickerBusy(false);
    }
  }, [pickerBusy, pickerActive, session, activeAgentBusy, normalizedSessionKey, reportError]);

  const submitSnapshotComment = React.useCallback(
    (mode: "send" | "draft") => {
      const trimmed = commentText.trim();
      if (!commentTarget?.ref || !trimmed) return;
      const entry: BrowserElementComment = {
        id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        mode,
        element: {
          selector: commentTarget.ref,
          tag: commentTarget.role || "element",
          role: commentTarget.role,
          textSnippet: commentTarget.label || commentTarget.body,
          rect: { x: 0, y: 0, width: 0, height: 0 },
          url: safeHttpHref(session?.url) ?? "",
          title: session?.title ?? "",
        },
        comment: trimmed,
        createdAt: Date.now(),
      };
      setCommentTarget(null);
      setCommentText("");
      dispatchElementComment(entry);
    },
    [commentText, commentTarget, session?.url, session?.title, dispatchElementComment],
  );

  React.useEffect(() => {
    if (!pickerActive || !session || activeAgentBusy) return;
    let cancelled = false;
    let inFlight = false;
    let consecutiveFailures = 0;
    const poll = async () => {
      if (cancelled || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const res = await pollBrowserPicker(normalizedSessionKey);
        if (cancelled) return;
        consecutiveFailures = 0;
        if (res.submitted) {
          setPickerActive(false);
          pickerUrlRef.current = null;
          dispatchElementComment(res.submitted);
        } else if (res.cancelled || !res.active) {
          setPickerActive(false);
          pickerUrlRef.current = null;
        }
      } catch {
        consecutiveFailures += 1;
        if (!cancelled && consecutiveFailures >= 3) {
          setPickerActive(false);
          pickerUrlRef.current = null;
          void stopBrowserPicker(normalizedSessionKey).catch(() => {});
        }
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => void poll(), 450);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [pickerActive, session, activeAgentBusy, normalizedSessionKey, dispatchElementComment]);

  React.useEffect(() => {
    if (!pickerActive) return;
    const navigatedAway = pickerUrlRef.current !== null && session?.url !== pickerUrlRef.current;
    if (!session || activeAgentBusy || navigatedAway) {
      setPickerActive(false);
      pickerUrlRef.current = null;
      if (session && !navigatedAway) {
        void stopBrowserPicker(normalizedSessionKey).catch(() => {});
      }
    }
  }, [pickerActive, session, activeAgentBusy, normalizedSessionKey]);

  const pickerActiveRef = React.useRef(false);
  React.useEffect(() => {
    pickerActiveRef.current = pickerActive;
  }, [pickerActive]);

  React.useEffect(() => {
    return () => {
      if (pickerActiveRef.current) {
        void stopBrowserPicker(pickerSessionKeyRef.current).catch(() => {});
      }
    };
  }, []);

  // Inspector drawer (optional dev view — Elements & Console)
  const [inspectorOpen, setInspectorOpen] = React.useState(false);
  const [inspectorTab, setInspectorTab] = React.useState<InspectorTab>("elements");
  // Refs so the shared SSE subscription below doesn't churn on every inspector
  // toggle — resubscribing drops events in the gap and re-reconciles the
  // EventSource URL. The handler reads live values from these refs instead.
  const inspectorOpenRef = React.useRef(inspectorOpen);
  const inspectorTabRef = React.useRef(inspectorTab);
  React.useEffect(() => {
    inspectorOpenRef.current = inspectorOpen;
    inspectorTabRef.current = inspectorTab;
  }, [inspectorOpen, inspectorTab]);
  const [selectedRef, setSelectedRef] = React.useState<string | null>(null);
  const [busyRef, setBusyRef] = React.useState<string | null>(null);
  const [refDraft, setRefDraft] = React.useState("");
  const [textDraft, setTextDraft] = React.useState("");
  const [consoleFeed, setConsoleFeed] = React.useState<Array<{ id: number; line: string }>>([]);
  const consoleEntryIdRef = React.useRef(0);
  const [shotOpen, setShotOpen] = React.useState(false);
  const [liveDownloadsDir, setLiveDownloadsDir] = React.useState<string | undefined>(undefined);
  const [viewportFocused, setViewportFocused] = React.useState(false);

  const urlInputFocusedRef = React.useRef(false);
  const urlInputElRef = React.useRef<HTMLInputElement | null>(null);
  const viewportOuterRef = React.useRef<HTMLDivElement | null>(null);
  const viewportRef = React.useRef<HTMLDivElement | null>(null);
    const sessionIdRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    sessionIdRef.current = session?.id ?? null;
  }, [session?.id]);
  const sessionUrlRef = React.useRef<string>("");
  React.useEffect(() => {
    sessionUrlRef.current = session?.url ?? "";
  }, [session?.url]);
  const liveIdRef = React.useRef<string | null>(null);
  const liveSeqRef = React.useRef(0);
  const liveAppliedAtRef = React.useRef(0);
  const liveNullStreakRef = React.useRef(0);
  const autoOpenedInitialRef = React.useRef<string | null>(null);
  const prevPolledRef = React.useRef<BrowserSession | null>(null);
  const prevSessionKeyPropRef = React.useRef<string | undefined>(normalizedSessionKey);
  const urlInputRef = React.useRef(urlInput);
  React.useEffect(() => {
    urlInputRef.current = urlInput;
  }, [urlInput]);
  const lastConsoleEntryRef = React.useRef<{ source: "events" | "stream"; line: string; at: number } | null>(null);

  const appendConsoleEntry = React.useCallback((source: "events" | "stream", entry: unknown) => {
    const line = typeof entry === "string" ? entry : JSON.stringify(entry);
    const now = Date.now();
    const prev = lastConsoleEntryRef.current;
    if (prev && prev.source !== source && prev.line === line && now - prev.at < 1000) {
      return;
    }
    lastConsoleEntryRef.current = { source, line, at: now };
    // Stable ids: the feed is a shifting slice(-199) list, so index keys would
    // re-render/reposition every row on each new entry.
    setConsoleFeed((list) => [...list.slice(-199), { id: ++consoleEntryIdRef.current, line }]);
  }, []);

    // Reset all per-tab refs & state cleanly if normalizedSessionKey switches on a live instance
  React.useEffect(() => {
    if (prevSessionKeyPropRef.current === normalizedSessionKey) return;
    prevSessionKeyPropRef.current = normalizedSessionKey;
    liveIdRef.current = null;
    liveSeqRef.current = 0;
    liveAppliedAtRef.current = 0;
    liveNullStreakRef.current = 0;
    autoOpenedInitialRef.current = null;
    prevPolledRef.current = null;
    setSession(null);
    setActionError(null);
    setConsoleFeed([]);
    setSelectedRef(null);
    setBusyRef(null);
    setTextDraft("");
    setRefDraft("");
    setUrlInput(initialUrl ?? "");
    setLiveDownloadsDir(undefined);
    setViewportFocused(false);
    setDownloadsOpen(false);
    setActivityOpen(false);
    setPickerActive(false);
    pickerUrlRef.current = null;
    setCommentTarget(null);
    setCommentText("");
    setShotOpen(false);
    lastConsoleEntryRef.current = null;
  }, [normalizedSessionKey, initialUrl]);

  const sessionQuery = useQuery({
    queryKey: sessionKeySet.session,
    queryFn: ({ signal }) => fetchSession(signal, normalizedSessionKey),
    refetchInterval: activeAgentBusy && !sseConnected ? 4000 : false,
  });

  const snapshotQuery = useQuery({
    queryKey: sessionKeySet.snapshot,
    queryFn: ({ signal }) => fetchSnapshot(signal, normalizedSessionKey),
    enabled: !!session && inspectorOpen && inspectorTab === "elements",
    refetchInterval:
      !!session && inspectorOpen && inspectorTab === "elements" && activeAgentBusy && !sseConnected
        ? 2500
        : false,
  });

  const downloadsQuery = useQuery({
    queryKey: sessionKeySet.downloads,
    queryFn: ({ signal }) => fetchDownloads(signal, normalizedSessionKey),
    enabled: !!session,
  });

  const consoleQuery = useQuery({
    queryKey: sessionKeySet.console,
    queryFn: () => fetchBrowserConsole(false, normalizedSessionKey),
    enabled: !!session && inspectorOpen && inspectorTab === "console",
  });

  const runtimeQuery = useQuery({
    queryKey: browserKeys.runtime,
    queryFn: ({ signal }) => fetchBrowserRuntime(signal),
    staleTime: 30_000,
  });

  const provisionRuntimeMut = useMutation({
    mutationFn: () => provisionBrowserRuntime(),
    onSuccess: (res) => {
      queryClient.setQueryData(browserKeys.runtime, { status: res.status });
      if (res.ok && res.status?.ready) {
        toast.success("Integrated Chromium runtime is ready.");
      } else {
        toast.error(res.error || "Failed to provision integrated Chromium runtime.");
      }
    },
    onError: (e) => toast.error(toErrorMessage(e)),
  });

  const screenshotQuery = useQuery({
    queryKey: sessionKeySet.screenshot,
    queryFn: () => fetchScreenshot(normalizedSessionKey),
    enabled: false,
  });

  // Subscribe to shared /api/browser/events SSE (session sync, downloads, console)
  React.useEffect(() => {
    const unsub = subscribeBrowserEvents(
      (ev) => {
        if (ev.data && ev.data !== "update") {
          try {
            const payload = JSON.parse(ev.data) as {
              type?: string;
              sessionKey?: string;
              id?: string;
              url?: string;
              title?: string;
              trust?: BrowserTrustTier;
              seq?: number;
              closed?: boolean;
              downloadsDir?: string;
              file?: BrowserDownloadItem;
              entry?: unknown;
            };
            if (payload.type === "activity") {
              return;
            }
            if (!matchesSessionScope(payload.sessionKey, normalizedSessionKey)) {
              return;
            }
            if (payload.type === "download" && payload.file) {
              const file = payload.file;
              const dir = payload.downloadsDir;
              if (dir) setLiveDownloadsDir(dir);
              queryClient.setQueryData<BrowserDownloadsResponse>(sessionKeySet.downloads, (cur) => {
                const prevList = cur?.downloads ?? [];
                const filtered = prevList.filter((item) => item.fileName !== file.fileName);
                return {
                  downloadsDir: dir ?? cur?.downloadsDir,
                  downloads: [file, ...filtered],
                };
              });
              void queryClient.invalidateQueries({ queryKey: sessionKeySet.downloads });
              const targetHint = file.filePath || dir;
              toast.success(
                `Downloaded ${file.fileName}`,
                targetHint
                  ? {
                      description: `Saved to ${targetHint}`,
                      action: {
                        label: "Open folder",
                        onClick: () => {
                          void revealDownload(file.fileName, normalizedSessionKey).catch((err) =>
                            toast.error(toErrorMessage(err)),
                          );
                        },
                      },
                    }
                  : undefined,
              );
              return;
            }
            if (payload.type === "console" && payload.entry !== undefined) {
              appendConsoleEntry("events", payload.entry);
              return;
            }
            if (payload.closed) {
              liveIdRef.current = null;
              liveSeqRef.current = 0;
              setSession(null);
              if (!urlInputFocusedRef.current) setUrlInput("");
              void queryClient.invalidateQueries({ queryKey: sessionKeySet.session });
              return;
            }
            if (payload.url) {
              const seq = typeof payload.seq === "number" ? payload.seq : 0;
              const sameSession = !!payload.id && payload.id === liveIdRef.current;
              if (!sameSession || seq > liveSeqRef.current) {
                if (payload.id) liveIdRef.current = payload.id;
                liveSeqRef.current = sameSession ? Math.max(liveSeqRef.current, seq) : seq;
                liveAppliedAtRef.current = Date.now();
                liveNullStreakRef.current = 0;
                void queryClient.cancelQueries({ queryKey: sessionKeySet.session });
                const nextUrl = payload.url;
                const nextTitle = payload.title ?? "";
                const nextTrust = payload.trust ?? "public";
                setSession((cur) =>
                  cur
                    ? {
                        ...cur,
                        url: nextUrl,
                        title: payload.title ?? cur.title,
                        trust: payload.trust ?? cur.trust,
                        seq,
                      }
                    : payload.id
                      ? {
                          id: payload.id,
                          url: nextUrl,
                          title: nextTitle,
                          createdAt: Date.now(),
                          trust: nextTrust,
                          seq,
                        }
                      : cur,
                );
                if (!urlInputFocusedRef.current) setUrlInput(nextUrl);
              }
            }
          } catch {
            /* ignore malformed payload */
          }
        }
        void queryClient.invalidateQueries({ queryKey: sessionKeySet.session });
        if (inspectorOpenRef.current && inspectorTabRef.current === "elements") {
          void queryClient.invalidateQueries({ queryKey: sessionKeySet.snapshot });
        }
      },
      setSseConnected,
    );
    return unsub;
  }, [queryClient, normalizedSessionKey, sessionKeySet, appendConsoleEntry]);

  // Resolve native-pane support once (Tauri + WebView2 CDP room).
  React.useEffect(() => {
    let cancelled = false;
    void getNativeCapabilities().then((caps) => {
      if (cancelled || !caps?.supported) return;
      nativeModeRef.current = true;
      nativeCdpPortRef.current = caps.cdpPort ?? null;
      setNativeSupported(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const overlayOpen = downloadsOpen || activityOpen || shotOpen;
  React.useEffect(() => {
    nativeBoundsSyncRef.current?.();
  }, [overlayOpen, activeAgentBusy]);

  // Floating layers reach the pane through window-region holes cut at their
  // exact rect. Radix entry motion (zoom-in-95/fade-in-0) would paint them
  // scaled and translucent inside that hole — a delayed overlay ringed by
  // panel chrome — so overlays snap to their open geometry while a pane is
  // live. The CSS targets content roots only; spinners inside stay animated.
  React.useEffect(() => {
    if (!nativeBound) return;
    const root = document.documentElement;
    root.dataset.nativePane = "on";
    return () => {
      delete root.dataset.nativePane;
    };
  }, [nativeBound]);

  // The activity popover unmounts when steps clear without a toggle
  // callback; never let its open mirror strand the native pane hidden.
  React.useEffect(() => {
    if (activitySteps.length === 0) setActivityOpen(false);
  }, [activitySteps.length]);

  // Native lifecycle: snapshot targets -> create child webview -> bind the
  // new CDP target to this session so the agent drives the visible page.
  // Cleanup hides the webview; the deferred close separates tab-hide
  // (React.Activity, page state preserved) from real unmount.
  React.useEffect(() => {
    if (!nativeSupported) return;
    const scopeKey = normalizedSessionKey;
    const label = nativeWebviewLabel(scopeKey);
    nativeLabelRef.current = label;
    nativeAliveRef.current = true;
    if (nativeCloseTimerRef.current && nativeCloseLabelRef.current === label) {
      clearTimeout(nativeCloseTimerRef.current);
      nativeCloseTimerRef.current = null;
      nativeCloseLabelRef.current = null;
    }
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    let unlistenPopup: (() => void) | null = null;

    const teardown = (closeWebview: boolean) => {
      nativeReadyRef.current = false;
      setNativeBound(false);
      unlisten?.();
      unlisten = null;
      unlistenPopup?.();
      unlistenPopup = null;
      void setNativeWebviewBounds(label, { x: 0, y: 0, w: 0, h: 0, visible: false });
      if (closeWebview) {
        void closeNativeWebview(label);
        void unbindNativeSession(scopeKey, { keepalive: true });
      }
    };

    void (async () => {
      const [caps, before] = await Promise.all([
        fetchNativeServerCapabilities(scopeKey),
        fetchNativeTargets(scopeKey, nativeCdpPortRef.current),
      ]);
      if (!nativeCdpPortRef.current && caps?.cdpPort) {
        nativeCdpPortRef.current = caps.cdpPort;
      }
      if (cancelled) return;
      const rect = viewportOuterRef.current?.getBoundingClientRect();
      const startBounds = rect
        ? computeNativeBounds(rect, getNormalizedDevicePixelRatio(), false)
        : { x: 0, y: 0, w: 1, h: 1, visible: false as const };
      const startUrl =
        sessionUrlRef.current ||
        (urlInputRef.current?.trim() ? normalizeBrowserUrl(urlInputRef.current) : "about:blank");
      const createResult = await createNativeWebview(label, startUrl, startBounds);
      if (cancelled) return;
      if (!createResult) {
        nativeModeRef.current = false;
        setNativeSupported(false);
        toast.error(tOr("browser_native_failed", "Native browser unavailable."));
        return;
      }
      let bound = false;
      for (let attempt = 0; attempt < 24 && !cancelled && !bound; attempt++) {
        const after = await fetchNativeTargets(scopeKey, nativeCdpPortRef.current);
        if (cancelled) return;
        const candidates = pickNativeBindCandidates(before, after, {
          preferredTargetId: caps?.targetId ?? nativeTargetIdRef.current ?? null,
          preferredUrl: startUrl !== "about:blank" ? startUrl : null,
        });
        for (const candidate of candidates) {
          if (cancelled) return;
          if (await bindNativeSession(scopeKey, candidate.id, nativeCdpPortRef.current)) {
            nativeTargetIdRef.current = candidate.id;
            bound = true;
            break;
          }
        }
        if (!bound) await new Promise((r) => setTimeout(r, 50));
      }
      if (cancelled) return;
      if (!bound) {
        nativeModeRef.current = false;
        setNativeSupported(false);
        toast.error(tOr("browser_native_failed", "Native browser unavailable."));
        teardown(true);
        return;
      }
      nativeReadyRef.current = true;
      setNativeBound(true);
      let currentUrl = startUrl;
      unlisten = await onNativeWebviewNav((payload) => {
        if (payload.label !== label) return;
        const url = payload.url;
        if (!url || url === "about:blank") return;
        currentUrl = url;
        lastNavigatedRef.current = url;
        if (!urlInputFocusedRef.current && !activeAgentBusyRef.current) setUrlInput(url);
        // While the agent is actively driving this tab, let the authoritative
        // server session events own session.url so stale WebView2 redirects or
        // old-page commits cannot bounce the agent back to an old URL.
        if (activeAgentBusyRef.current) return;
        setSession((cur) => (cur && cur.url !== url ? { ...cur, url } : cur));
        void syncNativeUrl(scopeKey, url);
      });
      unlistenPopup = await onNativeWebviewPopup((payload) => {
        if (payload.label !== label) return;
        if (payload.url && !payload.url.startsWith("about:blank")) {
          openNewBrowserTab(payload.url);
        }
      });
      if (cancelled) {
        unlisten?.();
        unlistenPopup?.();
        return;
      }
      // Reconcile with the authoritative session URL once listening: a
      // pre-existing pane may show any page, and the session may have
      // arrived after the create-time snapshot.
      const sessionUrlNow = sessionUrlRef.current;
      if (sessionUrlNow && sessionUrlNow !== currentUrl) {
        lastNavigatedRef.current = sessionUrlNow;
        void navigateNativeWebview(label, sessionUrlNow);
      } else if (!createResult.created && startUrl !== "about:blank" && startUrl !== currentUrl) {
        lastNavigatedRef.current = startUrl;
        void navigateNativeWebview(label, startUrl);
      }
      nativeBoundsSyncRef.current?.();
    })();

    return () => {
      cancelled = true;
      nativeAliveRef.current = false;
      teardown(false);
      if (nativeCloseTimerRef.current) clearTimeout(nativeCloseTimerRef.current);
      nativeCloseLabelRef.current = label;
      nativeCloseTimerRef.current = setTimeout(() => {
        nativeCloseTimerRef.current = null;
        nativeCloseLabelRef.current = null;
        const superseded = nativeLabelRef.current !== label;
        const tabStillOpen = useAppStore
          .getState()
          .openDockTabs.some((t) => t.kind === "browser" && t.sessionKey === scopeKey);
        // Preserve the page across ordinary tab switches (same pane, tab
        // still open); close only when superseded by another session or
        // when its dock tab is gone (real close/unmount).
        if (superseded || !tabStillOpen) teardown(true);
      }, 120);
    };
  }, [nativeSupported, normalizedSessionKey, nativeBindNonce]);

  // Keep the child webview glued to the placeholder rect (physical pixels)
  // at full size; DOM overlays punch window-region holes (clips) so menus
  // and dialogs render above the intact page. Hidden only while collapsed
  // or sessionless.
  React.useEffect(() => {
    if (!nativeSupported) return;
    const outer = viewportOuterRef.current;
    if (!outer || typeof ResizeObserver === "undefined") return;
    let lastSig = "";
    let phObserved = false;
    // Bounds invokes are serialized: concurrent resize/region calls trash
    // the shared WebView2 surface (black pane). One in flight, latest queued.
    let boundsInFlight = false;
    let queuedBounds: { sig: string; bounds: NativeBounds } | null = null;
    let lastBoundsSentAt = 0;
    let resendTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    const sendBounds = (labelNow: string, next: NativeBounds): void => {
      boundsInFlight = true;
      lastBoundsSentAt = performance.now();
      void setNativeWebviewBounds(labelNow, next)
        .then((ok) => {
          if (!ok && nativeReadyRef.current) {
            // Pane died underneath us: drop to the unavailable state instead
            // of a permanently blank placeholder with suppressed retries.
            nativeReadyRef.current = false;
            setNativeBound(false);
            nativeModeRef.current = false;
            setNativeSupported(false);
            toast.error(tOr("browser_native_failed", "Native browser unavailable."));
          }
        })
        .finally(() => {
          boundsInFlight = false;
          // Effect torn down: never resurrect stale shows after cleanup
          // (teardown hides must win the visibility race deterministically).
          if (disposed) {
            queuedBounds = null;
            return;
          }
          if (queuedBounds && queuedBounds.sig === lastSig) {
            const queued = queuedBounds;
            queuedBounds = null;
            // Minimum 16ms between invokes: rapid resize/region sequences
            // are what black the shared WebView2 GPU process.
            const wait = Math.max(0, 16 - (performance.now() - lastBoundsSentAt));
            if (wait > 0) {
              boundsInFlight = true;
              resendTimer = setTimeout(() => sendBounds(labelNow, queued.bounds), wait);
            } else {
              sendBounds(labelNow, queued.bounds);
            }
          } else {
            queuedBounds = null;
          }
        });
    };
    const sync = () => {
      const label = nativeLabelRef.current;
      if (!label || !nativeReadyRef.current) return;
      const rect = outer.getBoundingClientRect();
      // Legacy fitted sizing: snap to a DPR-aligned device size and center
      // the fitted box in the outer rect — the exact box the old canvas
      // viewport occupied. Page DPR (normalized) is the conversion that
      // matches child rasterization; Tauri's window scaleFactor can differ
      // (e.g. 1.25 vs DPR 1.375) and misaligns the pane out of its box.
      const dpr = getNormalizedDevicePixelRatio();
      if (
        !outerSizeRef.current ||
        outerSizeRef.current.width !== rect.width ||
        outerSizeRef.current.height !== rect.height
      ) {
        outerSizeRef.current = { width: rect.width, height: rect.height };
        setOuterSize(outerSizeRef.current);
      }
      // The placeholder element itself carries the fitted size (old canvas
      // box), so its rect is the single source of truth for the HWND —
      // no second fitted computation that could drift from the DOM box.
      const phRect = nativePlaceholderRef.current?.getBoundingClientRect();
      if (!phObserved && nativePlaceholderRef.current) {
        phObserved = true;
        ro.observe(nativePlaceholderRef.current);
      }
      const fittedRect =
        phRect && phRect.width >= 2 && phRect.height >= 2
          ? phRect
          : computeFittedNativeRect(rect, dpr);
      // Any open DOM dialog/popover intersecting the fitted box would be
      // buried under the native HWND. The pane stays intact at full size;
      // each overlapping overlay becomes a window-region hole (clip) so the
      // menu/dialog paints and clicks above the page. Transient toasts and
      // full-viewport modal backdrops are excluded (the dialog content
      // itself is the real obstacle).
      const scaleFactor = window.devicePixelRatio || 1;
      // Tooltips report delayed-open/instant-open instead of open; without
      // them a hovered toolbar button's tip stays buried under the pane.
      const clips = [...document.querySelectorAll('[data-state="open"], [data-state$="-open"]')]
        .filter((el) => !el.closest("[data-sonner-toaster], [data-sonner-toast]"))
        .map((el) => el.getBoundingClientRect())
        .filter(
          (r) =>
            r.width > 0 &&
            r.height > 0 &&
            !(r.width >= window.innerWidth * 0.95 && r.height >= window.innerHeight * 0.95) &&
            r.left < fittedRect.left + fittedRect.width &&
            r.right > fittedRect.left &&
            r.top < fittedRect.top + fittedRect.height &&
            r.bottom > fittedRect.top,
        )
        .map((r) => computeNativeClipBounds(r, scaleFactor))
        .filter((c) => c.w > 0 && c.h > 0);
      const visible = Boolean(sessionIdRef.current);
      const interactive = !activeAgentBusyRef.current;
      // Physical conversion uses the true page DPR (1.375), not the
      // normalized snap DPR (1.38) — fitting is CSS-space, bounds are physical.
      const bounds = { ...computeNativeBounds(fittedRect, scaleFactor, visible), clips, interactive };
      // Legacy debounced viewport sync: keep the agent daemon's emulation
      // matched to the fitted size (a legacy session otherwise replays its
      // owned-launch 1280x800@2 emulation onto the native pane).
      const snapped = snapViewportForDpr(rect.width, rect.height, dpr);
      measuredViewportRef.current = snapped;
      const vpKey = `${snapped.width}x${snapped.height}x${snapped.deviceScaleFactor}`;
      if (appliedViewportRef.current !== vpKey) {
        if (viewportSyncTimerRef.current) clearTimeout(viewportSyncTimerRef.current);
        viewportSyncTimerRef.current = setTimeout(() => {
          appliedViewportRef.current = vpKey;
          void setBrowserViewport(snapped, normalizedSessionKey).catch(() => {
            if (appliedViewportRef.current === vpKey) appliedViewportRef.current = "";
          });
        }, 60);
      }
      const sig = `${bounds.x},${bounds.y},${bounds.w},${bounds.h},${bounds.visible},${bounds.interactive}:${JSON.stringify(bounds.clips)}`;
      if (sig === lastSig) return;
      lastSig = sig;
      // (Clips are stable for the overlay's lifetime; nothing to follow.)
      if (boundsInFlight) {
        queuedBounds = { sig, bounds };
        return;
      }
      sendBounds(label, bounds);
    };
    // rAF-coalesced: at most one bounds invoke per frame. Uncoalesced
    // resize storms from layout animation can crash the shared WebView2
    // GPU process (black window); sig-dedupe alone does not bound rate
    // while rects keep changing during drags/transitions.
    let raf: number | null = null;
    const schedule = () => {
      if (raf !== null) return;
      if (typeof requestAnimationFrame !== "function") {
        sync();
        return;
      }
      raf = requestAnimationFrame(() => {
        raf = null;
        sync();
      });
    };
    // Radix poppers measure first (wrapper parked fully off-viewport at
    // translate(0,-200%)) and place the layer only after an async
    // floating-ui commit whose timing varies by several frames, so a sync
    // at mount reads the unpositioned rect and the layer stays buried under
    // the pane. Re-sync per frame while any open layer is still parked
    // fully off-viewport; placement landing ends the loop (bounded).
    let settleGen = 0;
    const hasParkedOverlay = (): boolean => {
      for (const el of document.querySelectorAll('[data-state="open"], [data-state$="-open"]')) {
        const r = el.getBoundingClientRect();
        if (
          r.width > 0 &&
          r.height > 0 &&
          (r.bottom <= 0 || r.right <= 0 || r.top >= window.innerHeight || r.left >= window.innerWidth)
        ) {
          return true;
        }
      }
      return false;
    };
    const scheduleSettle = () => {
      if (typeof requestAnimationFrame !== "function") return;
      const gen = ++settleGen;
      const step = (attempt: number) => {
        requestAnimationFrame(() => {
          if (disposed || gen !== settleGen) return;
          sync();
          if (attempt < 12 && hasParkedOverlay()) step(attempt + 1);
        });
      };
      step(0);
    };
    // NOTE: do not sync synchronously from mutation callbacks — the shell
    // DOM mutates constantly (streaming chat), and uncoalesced bounds
    // invokes at mutation rate crash the shared WebView2 GPU process
    // (whole-window black). rAF coalescing bounds syncs to frame rate;
    // the 16ms minimum invoke interval below bounds the IPC rate itself.
    nativeBoundsSyncRef.current = schedule;
    const ro = new ResizeObserver(schedule);
    ro.observe(outer);
    const phEl = nativePlaceholderRef.current;
    if (phEl) {
      phObserved = true;
      ro.observe(phEl);
    }
    window.addEventListener("resize", schedule);
    // Failsafe resync: any completed click re-evaluates visibility, so a
    // missed overlay-close callback can never strand the pane hidden.
    window.addEventListener("pointerup", schedule);
    const dprMql =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
        : null;
    const onDprChange = () => schedule();
    dprMql?.addEventListener?.("change", onDprChange);
    // Shell dialogs/popovers outside this panel (Confirm Undo, palette,
    // settings) overlap the pane: watch for their open/close transitions
    // and resync clips immediately (hole punched above the intact page,
    // cleared on close).
    // Overlays mount as direct <body> children (portals) or flip
    // data-state. Detect just those so a hole is cut in the same tick the
    // overlay mounts, while generic DOM churn (streaming chat) stays on
    // the rAF-coalesced path.
    const isOverlayNode = (node: Node): boolean => {
      if (node.nodeType !== Node.ELEMENT_NODE) return false;
      const el = node as Element;
      if (el.matches('[data-state], [data-radix-popper-content-wrapper]')) {
        return true;
      }
      // Portals mount directly under <body>; on removal the node is already
      // detached (parent null). Scan only these roots so streaming chat DOM
      // churn never pays a subtree query.
      const isPortalRoot = el.parentNode === document.body || el.parentNode === null;
      return isPortalRoot && !!el.querySelector("[data-state]");
    };
    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver((mutations) => {
            for (const m of mutations) {
              if (m.type === "attributes") {
                if (m.attributeName === "style") {
                  // Radix poppers position layers by writing the wrapper's
                  // style after mount; the data-state sync above races that
                  // write and reads the unpositioned rect (off-viewport), so
                  // the hole is cut here, once placement lands. Direct sync
                  // (not rAF): these writes are rare, and rAF can stall when
                  // the shell window is unfocused. Generic style churn
                  // elsewhere stays on the coalesced path below.
                  const el = m.target as Element;
                  if (
                    el.nodeType === Node.ELEMENT_NODE &&
                    (el.matches("[data-radix-popper-content-wrapper]") ||
                      el.closest("[data-radix-popper-content-wrapper]") ||
                      el.matches('[data-testid="chat-peek-drawer"]'))
                  ) {
                    sync();
                    scheduleSettle();
                    return;
                  }
                  continue;
                }
                sync();
                return;
              }
              for (const n of m.addedNodes) {
                if (isOverlayNode(n)) {
                  sync();
                  scheduleSettle();
                  return;
                }
              }
              for (const n of m.removedNodes) {
                if (isOverlayNode(n)) {
                  sync();
                  return;
                }
              }
            }
            schedule();
          })
        : null;
    observer?.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state", "style"],
    });
    schedule();
    return () => {
      disposed = true;
      queuedBounds = null;
      if (resendTimer) clearTimeout(resendTimer);
      if (nativeBoundsSyncRef.current === schedule) nativeBoundsSyncRef.current = null;
      if (viewportSyncTimerRef.current) clearTimeout(viewportSyncTimerRef.current);
      if (raf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
      ro.disconnect();
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("pointerup", schedule);
      dprMql?.removeEventListener?.("change", onDprChange);
    };
  }, [nativeSupported, session?.id, normalizedSessionKey]);

  // Reconcile polled session truth
  const polledSession = sessionQuery.data?.session ?? null;
  const sessionFetchedAt = sessionQuery.dataUpdatedAt;
  React.useEffect(() => {
    const prev = prevPolledRef.current;
    prevPolledRef.current = polledSession;
    if (polledSession) {
      const seq = polledSession.seq ?? 0;
      const sameSession = !!liveIdRef.current && polledSession.id === liveIdRef.current;
      if (sameSession && liveSeqRef.current > 0 && seq <= liveSeqRef.current) {
        return;
      }
      liveIdRef.current = polledSession.id;
      liveSeqRef.current = sameSession ? Math.max(liveSeqRef.current, seq) : seq;
      liveNullStreakRef.current = 0;
      setSession(polledSession);
      if (!urlInputFocusedRef.current && !openMut.isPending && polledSession.url !== urlInputRef.current) {
        if (polledSession.url !== "about:blank" && !polledSession.url.startsWith("edge://")) {
          setUrlInput(polledSession.url);
        }
      }
    } else if (prev) {
      if (
        liveIdRef.current &&
        prev.id === liveIdRef.current &&
        sessionFetchedAt < liveAppliedAtRef.current &&
        liveNullStreakRef.current === 0
      ) {
        liveNullStreakRef.current = 1;
        return;
      }
      liveIdRef.current = null;
      liveSeqRef.current = 0;
      liveNullStreakRef.current = 0;
      setSession(null);
      setSelectedRef(null);
      setBusyRef(null);
      setTextDraft("");
      setRefDraft("");
      if (!urlInputFocusedRef.current) setUrlInput("");
      queryClient.setQueryData(sessionKeySet.snapshot, { snapshot: "" });
    }
  }, [polledSession, sessionFetchedAt, queryClient, sessionKeySet]);

    // Mutations
  const openMut = useMutation({
    mutationFn: (url: string) =>
      openBrowser(url, undefined, normalizedSessionKey ? { sessionKey: normalizedSessionKey } : undefined),
    onMutate: () => setActionError(null),
    onSuccess: (data) => {
      liveIdRef.current = data.session.id;
      liveSeqRef.current = data.session.seq ?? 0;
      liveAppliedAtRef.current = Date.now();
      liveNullStreakRef.current = 0;
      void queryClient.cancelQueries({ queryKey: sessionKeySet.session });
      setSession(data.session);
      setUrlInput(data.session.url);
      setConsoleFeed([]);
      lastConsoleEntryRef.current = null;
      setActionError(null);
      queryClient.setQueryData(sessionKeySet.snapshot, { snapshot: data.snapshot });
      // The server-side open may have landed in an owned Chromium when the
      // pane was still binding; always navigate the visible child too.
      if (nativeReadyRef.current && nativeLabelRef.current && data.session.url) {
        lastNavigatedRef.current = data.session.url;
        void navigateNativeWebview(nativeLabelRef.current, data.session.url);
      }
    },
    onError: reportError,
  });

  // Reconcile agent-driven navigations into the visible pane: if the
  // session URL changes while ready (agent open/click), navigate the
  // child once (nav events update lastNavigatedRef to suppress echoes).
  React.useEffect(() => {
    const url = session?.url;
    if (!url || url === "about:blank") return;
    if (!nativeBound || !nativeReadyRef.current) return;
    const label = nativeLabelRef.current;
    if (!label || lastNavigatedRef.current === url) return;
    lastNavigatedRef.current = url;
    void navigateNativeWebview(label, url);
  }, [session?.url, nativeBound]);

  // Auto-open initialUrl when launched from Dock Omnibox (New Tab + Enter URL/search)
  const { mutate: triggerOpenBrowser } = openMut;
  React.useEffect(() => {
    const trimmed = initialUrl?.trim();
    if (!trimmed || autoOpenedInitialRef.current === trimmed || sessionQuery.isLoading) {
      return;
    }
    const targetUrl = normalizeBrowserUrl(trimmed);
    if (session && session.url === targetUrl) {
      autoOpenedInitialRef.current = trimmed;
      return;
    }
    autoOpenedInitialRef.current = trimmed;
    setUrlInput(targetUrl);
    triggerOpenBrowser(targetUrl);
  }, [initialUrl, session, sessionQuery.isLoading, triggerOpenBrowser]);

  const focusViewportSoon = React.useCallback(() => {
    if (nativeModeRef.current && nativeReadyRef.current) {
      const label = nativeLabelRef.current;
      if (label) void focusNativeWebview(label);
    }
  }, []);

  const onNavSuccess = React.useCallback(
    (data: { snapshot: string }) => {
      setConsoleFeed([]);
      lastConsoleEntryRef.current = null;
      queryClient.setQueryData(sessionKeySet.snapshot, { snapshot: data.snapshot });
      void queryClient.invalidateQueries({ queryKey: sessionKeySet.session });
      focusViewportSoon();
    },
    [queryClient, sessionKeySet, focusViewportSoon],
  );

  const backMut = useMutation({
    mutationFn: () => goBackBrowser(normalizedSessionKey),
    onMutate: () => setActionError(null),
    onSuccess: onNavSuccess,
    onError: reportError,
  });

  const forwardMut = useMutation({
    mutationFn: () => goForwardBrowser(normalizedSessionKey),
    onMutate: () => setActionError(null),
    onSuccess: onNavSuccess,
    onError: reportError,
  });

  const reloadMut = useMutation({
    mutationFn: () => reloadBrowser(normalizedSessionKey),
    onMutate: () => setActionError(null),
    onSuccess: onNavSuccess,
    onError: reportError,
  });

  const closeMut = useMutation({
    mutationFn: () => closeBrowser(normalizedSessionKey),
    onMutate: () => setActionError(null),
    onSuccess: () => {
      // Server cleared the native binding; rebind the still-open pane on
      // the next open instead of driving an owned Chromium behind it.
      if (nativeModeRef.current) setNativeBindNonce((n) => n + 1);
      liveIdRef.current = null;
      liveSeqRef.current = 0;
      liveNullStreakRef.current = 0;
      setSession(null);
      setUrlInput("");
      setSelectedRef(null);
      setBusyRef(null);
      setTextDraft("");
      setRefDraft("");
      setConsoleFeed([]);
      setPickerActive(false);
      pickerUrlRef.current = null;
      setCommentTarget(null);
      setCommentText("");
      setActionError(null);
      queryClient.setQueryData(sessionKeySet.snapshot, { snapshot: "" });
      toast.success(t("browser_session_closed"));
    },
    onError: reportError,
  });

  const stopAgentMut = useMutation({
    mutationFn: (scopeKey: string) => stopAgentBrowser(scopeKey),
    onMutate: () => setActionError(null),
    onSuccess: (_data, scopeKey) => {
      setBrowserScopeActive(scopeKey, false);
      setBrowserActivity({ active: false });
    },
    onError: reportError,
  });

  const handleStopAgentBrowser = () => {
    const scopeKey = normalizedSessionKey ?? browserActivity.sessionKey ?? activityScope ?? null;
    if (!scopeKey) return;
    void stopAgentMut.mutate(scopeKey);
  };

  const clickMut = useMutation({
    mutationFn: (ref: string) => clickElement(ref, normalizedSessionKey),
    onMutate: (ref) => {
      setActionError(null);
      setBusyRef(ref);
    },
    onSuccess: (data) => {
      queryClient.setQueryData(sessionKeySet.snapshot, { snapshot: data.snapshot });
      setSelectedRef(null);
    },
    onError: reportError,
    onSettled: () => setBusyRef(null),
  });

  const typeMut = useMutation({
    mutationFn: ({ ref, text }: { ref: string; text: string }) =>
      typeIntoElement(ref, text, { sessionKey: normalizedSessionKey }),
    onMutate: (vars) => {
      setActionError(null);
      setBusyRef(vars.ref);
    },
    onSuccess: (data) => {
      queryClient.setQueryData(sessionKeySet.snapshot, { snapshot: data.snapshot });
      setTextDraft("");
      setSelectedRef(null);
    },
    onError: reportError,
    onSettled: () => setBusyRef(null),
  });

  const pressMut = useMutation({
    mutationFn: (key: string) => pressKey(key, normalizedSessionKey),
    onMutate: () => setActionError(null),
    onSuccess: (data, key) => {
      queryClient.setQueryData(sessionKeySet.snapshot, { snapshot: data.snapshot });
      toast.success(t("browser_pressed_key", { key }));
    },
    onError: reportError,
  });

  const scrollMut = useMutation({
    mutationFn: (dir: ScrollDirection) => scrollBrowser(dir, 400, normalizedSessionKey),
    onMutate: () => setActionError(null),
    onSuccess: (data) => {
      queryClient.setQueryData(sessionKeySet.snapshot, { snapshot: data.snapshot });
    },
    onError: reportError,
  });


  const handleGo = () => {
    if (activeAgentBusy) return;
    const url = normalizeBrowserUrl(urlInput);
    if (!url) {
      toast.error(t("browser_enter_url_error"));
      return;
    }
    urlInputElRef.current?.blur();
    focusViewportSoon();
    setUrlInput(url);
    void openMut.mutate(url);
  };

  const handleQuickLink = (host: string) => {
    if (activeAgentBusy) return;
    const normalized = normalizeBrowserUrl(host);
    focusViewportSoon();
    setUrlInput(normalized);
    void openMut.mutate(normalized);
  };

  const snapshot = (snapshotQuery.data?.snapshot as string | undefined) ?? "";
  const downloads = downloadsQuery.data?.downloads ?? [];
  const downloadsDir = downloadsQuery.data?.downloadsDir ?? liveDownloadsDir;
  const runtimeStatus = runtimeQuery.data?.status;
  const anyLoading =
    openMut.isPending ||
    backMut.isPending ||
    forwardMut.isPending ||
    reloadMut.isPending ||
    clickMut.isPending ||
    typeMut.isPending ||
    pressMut.isPending ||
    scrollMut.isPending ||
    provisionRuntimeMut.isPending;

  // Old fitted sizing for the native placeholder box (snapped device size
  // fitted into the measured outer box, centered by the flex parent).
  const nativeDprNorm = getNormalizedDevicePixelRatio();
  const nativeMeasured = snapViewportForDpr(
    outerSize?.width ?? 0,
    outerSize?.height ?? 0,
    nativeDprNorm,
  );
  const nativeFitted = computeFittedViewportDimensions(
    {
      deviceWidth: nativeMeasured.width,
      deviceHeight: nativeMeasured.height,
      pixelWidth: nativeMeasured.width * nativeDprNorm,
      pixelHeight: nativeMeasured.height * nativeDprNorm,
    },
    outerSize,
    nativeDprNorm,
  );

  return (
    <div
      className={cn(
        "flex h-full flex-col bg-card relative",
        activeAgentBusy && "ring-1 ring-inset ring-brand/40",
      )}
    >
      {/* Clean Antigravity-inspired browser navigation & omnibox chrome */}
      <div
        data-testid="browser-toolbar"
        className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-border/60 bg-background/95 px-2.5 py-1.5"
      >
        <div
          data-testid="browser-toolbar-nav"
          className="flex min-w-[260px] max-w-full flex-1 items-center gap-1 overflow-hidden"
        >
          <ToolbarIconButton
            label="Back"
            onClick={() => void backMut.mutate()}
            disabled={!session || backMut.isPending || activeAgentBusy}
          >
            <ArrowLeft className="size-3.5" />
          </ToolbarIconButton>
          <ToolbarIconButton
            label="Forward"
            onClick={() => void forwardMut.mutate()}
            disabled={!session || forwardMut.isPending || activeAgentBusy}
          >
            <ArrowRight className="size-3.5" />
          </ToolbarIconButton>
          <ToolbarIconButton
            label="Reload"
            onClick={() => void reloadMut.mutate()}
            disabled={!session || reloadMut.isPending || activeAgentBusy}
          >
            <RotateCw className={cn("size-3.5", reloadMut.isPending && "animate-spin")} />
          </ToolbarIconButton>

          <div
            className={cn(
              "relative flex min-w-[80px] flex-1 items-center rounded-full border border-border/70 bg-muted/40 transition-colors focus-within:border-foreground/30 focus-within:bg-background",
              activeAgentBusy && "cursor-not-allowed border-brand/35 bg-brand/5 opacity-80",
            )}
          >
            {session && (
              <div className="pointer-events-none flex items-center ps-2.5 shrink-0">
                <TrustBadge trust={session.trust} compact />
              </div>
            )}
            <Input
              ref={urlInputElRef}
              value={urlInput}
              disabled={activeAgentBusy}
              onChange={(e) => setUrlInput(e.target.value)}
              onFocus={() => {
                urlInputFocusedRef.current = true;
              }}
              onBlur={() => {
                urlInputFocusedRef.current = false;
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleGo();
                }
              }}
              placeholder={t("browser_url_placeholder")}
              className="h-7 w-full border-0 bg-transparent px-2.5 text-[12.5px] shadow-none focus-visible:ring-0"
              aria-label={t("browser_url")}
              spellCheck={false}
              autoComplete="off"
            />
            <button
              type="button"
              onClick={handleGo}
              disabled={openMut.isPending || activeAgentBusy}
              aria-label={t("browser_open")}
              className="me-1 inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
            >
              {openMut.isPending ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <ArrowRight className="size-3" />
              )}
            </button>
          </div>
        </div>

        {/* Right-aligned utility controls */}
        <div
          data-testid="browser-toolbar-actions"
          className="ms-auto flex shrink-0 items-center gap-0.5"
        >
          {safeHttpHref(session?.url) && (
            <Tooltip>
              <TooltipTrigger asChild>
                <a
                  href={safeHttpHref(session?.url)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex size-7 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                  aria-label={t("browser_open_new_tab")}
                >
                  <ExternalLink className="size-3.5" />
                </a>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t("browser_open_new_tab")}</TooltipContent>
            </Tooltip>
          )}

          {/* Downloads Popover */}
          <BrowserDownloadsPopover
            downloads={downloads}
            downloadsDir={downloadsDir}
            sessionKey={normalizedSessionKey}
            hasSession={Boolean(session)}
            isFetching={downloadsQuery.isFetching}
            onRefresh={() => void downloadsQuery.refetch()}
            open={downloadsOpen}
            onOpenChange={setDownloadsOpen}
          />

          {chatLayoutMode === "collapsed" && (
            <ToolbarIconButton
              label={chatPeekOpen ? "Hide Chat Peek" : "Peek Chat"}
              onClick={() => setChatPeekOpen(!chatPeekOpen)}
              active={chatPeekOpen}
            >
              <MessageSquare className="size-3.5" />
            </ToolbarIconButton>
          )}

          <ToolbarIconButton
            label={pickerActive ? "Cancel element selection" : "Select element & comment for agent"}
            onClick={() => void toggleElementPicker()}
            disabled={!session || activeAgentBusy || pickerBusy}
            active={pickerActive}
            className={cn(pickerActive && "bg-brand/15 text-brand hover:bg-brand/20")}
          >
            {pickerBusy ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Crosshair className="size-3.5" />
            )}
          </ToolbarIconButton>

          <ToolbarIconButton
            label={inspectorOpen ? "Hide Inspector" : "Show Elements & Console"}
            onClick={() => setInspectorOpen((v) => !v)}
            disabled={!session}
            active={inspectorOpen}
          >
            <Code2 className="size-3.5" />
          </ToolbarIconButton>

          <ToolbarIconButton
            label={t("browser_screenshot")}
            onClick={() => {
              setShotOpen(true);
              void screenshotQuery.refetch();
            }}
            disabled={!session}
          >
            <Camera className="size-3.5" />
          </ToolbarIconButton>

          {activitySteps.length > 0 && (
            <Popover open={activityOpen} onOpenChange={setActivityOpen}>
              <PopoverTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  className={cn(
                    "h-7 gap-1.5 rounded-full px-2 font-mono text-[10.5px] transition-colors",
                    activeAgentBusy
                      ? "bg-brand/10 text-brand hover:bg-brand/15"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  aria-label={t("browser_activity")}
                  title={t("browser_activity")}
                >
                  {activeAgentBusy ? (
                    <span className="relative flex size-2.5 items-center justify-center">
                      <span className="absolute inline-flex size-full animate-ping rounded-full bg-brand/60" />
                      <span className="relative inline-flex size-1.5 rounded-full bg-brand" />
                    </span>
                  ) : (
                    <Globe className="size-3.5" />
                  )}
                  <span className="tabular-nums">{activitySteps.length}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent
                align="end"
                collisionPadding={8}
                className="flex max-h-[min(62vh,26rem)] w-[23rem] flex-col overflow-hidden p-0 shadow-lg"
              >
                <div className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-muted/25 px-3 py-2">
                  {activeAgentBusy ? (
                    <Loader2 className="size-3.5 shrink-0 animate-spin text-brand" />
                  ) : (
                    <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500/80" />
                  )}
                  <span className="text-[11.5px] font-semibold tracking-tight">{t("browser_activity")}</span>
                  <span
                    className={cn(
                      "rounded-full px-1.5 py-px font-mono text-[9.5px] tabular-nums",
                      activeAgentBusy
                        ? "bg-brand/15 text-brand"
                        : "bg-muted text-muted-foreground",
                    )}
                  >
                    {activeAgentBusy ? "LIVE" : "DONE"}
                  </span>
                  <span className="ms-auto rounded-full bg-background/80 px-1.5 py-px font-mono text-[10px] tabular-nums text-muted-foreground border border-border/50">
                    {t("browser_steps_count", { count: activitySteps.length })}
                  </span>
                </div>
                <ol className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain p-1.5">
                  {activitySteps.map((step, i) => {
                    const isLast = i === activitySteps.length - 1;
                    const running = isLast && activeAgentBusy && !step.done;
                    return (
                      <li
                        key={step.id}
                        className={cn(
                          "relative flex gap-2.5 rounded-md border px-2 py-1.5 transition-colors",
                          running
                            ? "border-brand/25 bg-brand/5"
                            : "border-transparent hover:bg-muted/40",
                        )}
                      >
                        <span className="relative flex w-3.5 shrink-0 justify-center">
                          {!isLast && (
                            <span
                              aria-hidden="true"
                              className="absolute bottom-[-10px] top-4 w-px bg-border/70"
                            />
                          )}
                          {running ? (
                            <Loader2 className="mt-0.5 size-3 animate-spin text-brand" />
                          ) : step.done ? (
                            <CheckCircle2 className="mt-0.5 size-3 text-brand/75" />
                          ) : (
                            <span className="mt-1 size-2 rounded-full border border-muted-foreground/40" />
                          )}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-[9.5px] tabular-nums text-muted-foreground/50">
                              {String(i + 1).padStart(2, "0")}
                            </span>
                            <span
                              className={cn(
                                "text-[11px] font-medium leading-tight",
                                running ? "text-brand" : "text-foreground/85",
                              )}
                            >
                              {tOr(
                                `tool_${step.tool}`,
                                step.tool.replace(/^browser_/, "").replace(/_/g, " "),
                              )}
                            </span>
                            <span className="ms-auto shrink-0 font-mono text-[9.5px] tabular-nums text-muted-foreground/55">
                              {new Date(step.at).toLocaleTimeString([], {
                                hour: "2-digit",
                                minute: "2-digit",
                                second: "2-digit",
                              })}
                            </span>
                          </div>
                          {step.url && (
                            <span
                              className="mt-0.5 block truncate font-mono text-[10px] text-muted-foreground/85"
                              title={step.url}
                            >
                              {step.url}
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ol>
                {activeAgentBusy && (
                  <div className="shrink-0 border-t border-border/60 bg-muted/20 p-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 w-full justify-center gap-1.5 text-[11px] font-medium text-rose-500 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
                      onClick={handleStopAgentBrowser}
                      disabled={stopAgentMut.isPending}
                    >
                      {stopAgentMut.isPending ? (
                        <Loader2 className="size-3 animate-spin" />
                      ) : (
                        <Square className="size-3 fill-current" />
                      )}
                      {t("browser_stop_agent")}
                    </Button>
                  </div>
                )}
              </PopoverContent>
            </Popover>
          )}

          {activeAgentBusy && (
            <ToolbarIconButton
              label={t("browser_stop_agent")}
              onClick={handleStopAgentBrowser}
              disabled={stopAgentMut.isPending}
              className="text-rose-500 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
            >
              {stopAgentMut.isPending ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Square className="size-3.5 fill-current" />
              )}
            </ToolbarIconButton>
          )}

          <ToolbarIconButton
            label={t("browser_close_session")}
            onClick={() => void closeMut.mutate()}
            disabled={!session || closeMut.isPending || activeAgentBusy}
          >
            {closeMut.isPending ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <X className="size-3.5" />
            )}
          </ToolbarIconButton>
        </div>
      </div>

      {/* Loading bar */}
      {anyLoading && (
        <div
          className="h-0.5 w-full overflow-hidden bg-brand/15 shrink-0"
          role="status"
          aria-label={t("browser_action_in_progress")}
        >
          <div className="h-full w-1/3 bg-brand animate-[pulse_1.1s_ease-in-out_infinite] rounded-full" />
        </div>
      )}

      {/* Dismissible navigation / action error banner */}
      {actionError && (
        <div
          role="alert"
          data-testid="browser-error-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span className="truncate">{actionError}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionError(null)}
            aria-label="Dismiss browser error"
            className="shrink-0 rounded p-0.5 hover:bg-destructive/15"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {/* Main Live Interactive Viewport (edge-to-edge full bleed) */}
      <div className="relative min-h-0 flex-1 flex flex-col overflow-hidden bg-muted/15">
        <div
          ref={viewportOuterRef}
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden overscroll-contain p-0"
        >
          {!session ? (
            openMut.isPending ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="size-6 animate-spin text-brand" />
                <span>Launching live browser session…</span>
              </div>
            ) : (
              <div className="flex h-full w-full flex-col items-center justify-center">
                {sessionQuery.isError && (
                  <div
                    role="alert"
                    className="mb-3 flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-600 dark:text-amber-400"
                  >
                    <AlertTriangle className="size-3.5 shrink-0" />
                    <span>{toErrorMessage(sessionQuery.error)}</span>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-[10px]"
                      onClick={() => void sessionQuery.refetch()}
                    >
                      {t("retry")}
                    </Button>
                  </div>
                )}
                <EmptyState
                  onQuickLink={handleQuickLink}
                  runtime={runtimeStatus}
                  provisioning={provisionRuntimeMut.isPending}
                  onProvision={() => void provisionRuntimeMut.mutate()}
                />
              </div>
            )
          ) : nativeSupported ? (
            <div
              ref={nativePlaceholderRef}
              data-testid="browser-native-placeholder"
              aria-label={session.title || session.url}
              className={outerSize ? "relative shrink-0 overflow-hidden bg-card" : "absolute inset-0 bg-card"}
              style={outerSize ? { width: nativeFitted.width, height: nativeFitted.height } : undefined}
            >
              {!nativeBound && (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="size-5 animate-spin text-brand" />
                  <span>{tOr("browser_native_starting", "Starting native browser…")}</span>
                </div>
              )}
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <Globe className="size-8 text-muted-foreground" />
              <p className="max-w-sm text-xs text-muted-foreground">
                {tOr(
                  "browser_native_unavailable",
                  "The live browser pane is available in the desktop app on Windows. Open this page in your system browser instead.",
                )}
              </p>
              <div className="flex items-center gap-2">
                {(safeHttpHref(session.url) || safeHttpHref(urlInput)) && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const href = safeHttpHref(session.url) || safeHttpHref(urlInput);
                      if (href) window.open(href, "_blank", "noopener,noreferrer");
                    }}
                  >
                    <ExternalLink className="size-3.5" />
                    {tOr("browser_open_system", "Open in System Browser")}
                  </Button>
                )}
                {isTauri() && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      nativeModeRef.current = true;
                      setNativeSupported(true);
                      setNativeBindNonce((n) => n + 1);
                    }}
                  >
                    {tOr("browser_native_retry", "Retry Native Browser")}
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Collapsible Developer Inspector Drawer (Elements + Console) */}
        {session && inspectorOpen && (
          <div className="flex h-64 shrink-0 flex-col border-t bg-card">
            <div className="flex h-8 shrink-0 items-center justify-between border-b bg-muted/30 px-2">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setInspectorTab("elements")}
                  className={cn(
                    "inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                    inspectorTab === "elements"
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <ListTree className="size-3" />
                  Elements
                </button>
                <button
                  type="button"
                  onClick={() => setInspectorTab("console")}
                  className={cn(
                    "inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                    inspectorTab === "console"
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Terminal className="size-3" />
                  Console
                </button>
              </div>
              <div className="flex items-center gap-1">
                {inspectorTab === "console" && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-1.5 text-[10px]"
                    onClick={() => {
                      setConsoleFeed([]);
                      lastConsoleEntryRef.current = null;
                      void fetchBrowserConsole(true, normalizedSessionKey)
                        .then(() => queryClient.invalidateQueries({ queryKey: sessionKeySet.console }))
                        .catch(() => {});
                    }}
                  >
                    Clear
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-1.5 text-[10px]"
                  onClick={() => {
                    if (inspectorTab === "elements") {
                      void snapshotQuery.refetch();
                    } else {
                      setConsoleFeed([]);
                      lastConsoleEntryRef.current = null;
                      void consoleQuery.refetch();
                    }
                  }}
                >
                  Refresh
                </Button>
              </div>
            </div>

            {inspectorTab === "elements" ? (
              <>
                <ScrollArea className="min-h-0 flex-1">
                  <SnapshotView
                    snapshot={snapshot}
                    selectedRef={selectedRef}
                    onSelectRef={(ref) => {
                      setSelectedRef((cur) => (cur === ref ? null : ref));
                      if (ref) setRefDraft(ref);
                    }}
                    onQuickClick={(ref) => {
                      if (!activeAgentBusy) void clickMut.mutate(ref);
                    }}
                    onQuickType={(ref) => {
                      if (activeAgentBusy) return;
                      setSelectedRef(ref);
                      setRefDraft(ref);
                      setTextDraft("");
                    }}
                    onCommentRef={(line) => {
                      if (activeAgentBusy) return;
                      setCommentTarget(line);
                      setCommentText("");
                    }}
                    busyRef={busyRef}
                  />
                </ScrollArea>
                {commentTarget?.ref && (
                  <div className="flex shrink-0 items-center gap-1.5 border-t border-brand/30 bg-brand/5 px-2 py-1.5">
                    <span className="shrink-0 rounded bg-brand/15 px-1.5 py-0.5 font-mono text-[10px] text-brand">
                      {commentTarget.ref}
                    </span>
                    <Input
                      autoFocus
                      value={commentText}
                      onChange={(e) => setCommentText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          setCommentTarget(null);
                          setCommentText("");
                        } else if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          submitSnapshotComment("send");
                        }
                      }}
                      placeholder="Comment on this element for the agent…"
                      className="h-6 flex-1 text-[11px]"
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-[10px]"
                      disabled={!commentText.trim()}
                      onClick={() => submitSnapshotComment("draft")}
                    >
                      Add
                    </Button>
                    <Button
                      size="sm"
                      className="h-6 px-2 text-[10px]"
                      disabled={!commentText.trim()}
                      onClick={() => submitSnapshotComment("send")}
                    >
                      Send
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="size-6 p-0"
                      aria-label="Cancel element comment"
                      onClick={() => {
                        setCommentTarget(null);
                        setCommentText("");
                      }}
                    >
                      <X className="size-3" />
                    </Button>
                  </div>
                )}
                <div className="flex h-9 shrink-0 items-center gap-1 border-t px-2">
                  <Input
                    value={refDraft}
                    onChange={(e) => setRefDraft(e.target.value)}
                    disabled={activeAgentBusy}
                    placeholder="@e1 or #id"
                    className="h-6 w-24 font-mono text-[11px]"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <Input
                    value={textDraft}
                    onChange={(e) => setTextDraft(e.target.value)}
                    disabled={activeAgentBusy}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && refDraft.trim() && !activeAgentBusy) {
                        e.preventDefault();
                        void typeMut.mutate({ ref: refDraft.trim(), text: textDraft });
                      }
                    }}
                    placeholder={t("browser_type_text_placeholder")}
                    className="h-6 flex-1 font-mono text-[11px]"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 gap-1 px-2 text-[10px]"
                    onClick={() => refDraft.trim() && void clickMut.mutate(refDraft.trim())}
                    disabled={clickMut.isPending || !refDraft.trim() || activeAgentBusy}
                  >
                    <MousePointerClick className="size-3" />
                    {t("click")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 gap-1 px-2 text-[10px]"
                    onClick={() =>
                      refDraft.trim() &&
                      void typeMut.mutate({ ref: refDraft.trim(), text: textDraft })
                    }
                    disabled={typeMut.isPending || !refDraft.trim() || activeAgentBusy}
                  >
                    <Keyboard className="size-3" />
                    {t("type")}
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" disabled={activeAgentBusy}>
                        {t("browser_press")}
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuLabel>{t("browser_press_key")}</DropdownMenuLabel>
                      <DropdownMenuSeparator />
                      {PRESSABLE_KEYS.map((k) => (
                        <DropdownMenuItem
                          key={k.value}
                          onSelect={() => void pressMut.mutate(k.value)}
                        >
                          {k.label}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <div className="flex items-center overflow-hidden rounded border">
                    <ScrollBtn label={t("scroll_left")} onClick={() => void scrollMut.mutate("left")} disabled={activeAgentBusy}>
                      <ChevronLeft className="size-3" />
                    </ScrollBtn>
                    <ScrollBtn label={t("scroll_up")} onClick={() => void scrollMut.mutate("up")} disabled={activeAgentBusy}>
                      <ChevronUp className="size-3" />
                    </ScrollBtn>
                    <ScrollBtn label={t("scroll_down")} onClick={() => void scrollMut.mutate("down")} disabled={activeAgentBusy}>
                      <ChevronDown className="size-3" />
                    </ScrollBtn>
                    <ScrollBtn label={t("scroll_right")} onClick={() => void scrollMut.mutate("right")} disabled={activeAgentBusy}>
                      <ChevronRight className="size-3" />
                    </ScrollBtn>
                  </div>
                </div>
              </>
            ) : (
              <ScrollArea className="min-h-0 flex-1 p-2 font-mono text-[11px]">
                {consoleQuery.data?.errors && (
                  <pre className="mb-2 rounded border border-red-500/30 bg-red-500/10 p-1.5 text-red-500 whitespace-pre-wrap">
                    {consoleQuery.data.errors}
                  </pre>
                )}
                {consoleQuery.data?.console && (
                  <pre className="mb-2 whitespace-pre-wrap text-foreground/85">
                    {consoleQuery.data.console}
                  </pre>
                )}
                {consoleFeed.length > 0 && (
                  <div className="space-y-0.5 text-muted-foreground">
                    {consoleFeed.map((entry) => (
                      <div key={entry.id} className="truncate">
                        {entry.line}
                      </div>
                    ))}
                  </div>
                )}
                {!consoleQuery.data?.errors &&
                  !consoleQuery.data?.console &&
                  consoleFeed.length === 0 && (
                    <p className="py-6 text-center text-xs text-muted-foreground font-sans">
                      No console output recorded.
                    </p>
                  )}
              </ScrollArea>
            )}
          </div>
        )}
      </div>

      <ScreenshotDialog
        open={shotOpen}
        onOpenChange={setShotOpen}
        dataUrl={screenshotQuery.data?.dataUrl ?? null}
        loading={screenshotQuery.isFetching}
        error={screenshotQuery.isError ? toErrorMessage(screenshotQuery.error) : null}
        onRetry={() => void screenshotQuery.refetch()}
        onOpenInTab={() => {
          const dataUrl = screenshotQuery.data?.dataUrl;
          if (!dataUrl) return;
          setShotOpen(false);
          useAppStore.getState().openMediaDockTab({
            key: `screenshot-${session?.id ?? "browser"}-${Date.now()}`,
            src: dataUrl,
            title: `screenshot-${new Date().toISOString().slice(11, 19).replace(/:/g, "-")}.png`,
            mimeType: "image/png",
            scope: "conversation",
          });
        }}
      />
    </div>
  );
}

/* --------------------------- Sub-components ---------------------------- */

function TrustBadge({
  trust,
  compact = false,
}: {
  trust?: BrowserTrustTier;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const tier: BrowserTrustTier = trust ?? "public";
  const label =
    tier === "trusted-loopback"
      ? t("browser_trust_trusted_loopback")
      : tier === "local-network"
        ? t("browser_trust_local_network")
        : t("browser_trust_public");
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-px text-[10px] font-medium bg-background/80",
        tier === "trusted-loopback" && "border-emerald-500/40 text-emerald-600 dark:text-emerald-400",
        tier === "local-network" && "border-amber-500/40 text-amber-600 dark:text-amber-400",
        tier === "public" && "border-brand/40 text-brand",
      )}
      title={label}
    >
      <ShieldCheck className="size-2.5" />
      {!compact && label}
    </span>
  );
}

function ToolbarIconButton({
  label,
  onClick,
  disabled,
  active,
  className,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="sm"
          variant={active ? "secondary" : "ghost"}
          className={cn("size-7 rounded-full p-0", className)}
          onClick={onClick}
          disabled={disabled}
          aria-label={label}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

function ScrollBtn({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onClick}
          disabled={disabled}
          aria-label={label}
          className={cn(
            "flex size-6 items-center justify-center text-muted-foreground transition-colors",
            "hover:bg-accent hover:text-foreground",
            "disabled:opacity-50 disabled:hover:bg-transparent",
          )}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

function EmptyState({
  onQuickLink,
  runtime,
  provisioning,
  onProvision,
}: {
  onQuickLink: (host: string) => void;
  runtime?: BrowserRuntimeStatus;
  provisioning?: boolean;
  onProvision: () => void;
}) {
  const { t } = useTranslation();
  const runtimeLabel =
    runtime?.source === "managed"
      ? "Integrated Chromium"
      : runtime?.source === "system-edge"
        ? "Integrated Edge Chromium"
        : runtime?.source === "system-chromium"
          ? "System Chromium"
          : runtime?.source === "system-chrome"
            ? "System Chrome"
            : runtime?.source === "env"
              ? "Custom Chromium"
              : null;

  return (
    <div className="flex h-full flex-col items-center justify-center p-6 text-center">
      <Globe className="size-9 text-muted-foreground/40" />
      <p className="mt-2 text-sm font-medium">{t("browse_the_web")}</p>
      <p className="mt-1 text-xs text-muted-foreground">
        {t("browse_the_web_desc")}
      </p>
      <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
        {QUICK_LINKS.map((host) => (
          <Button
            key={host}
            size="sm"
            variant="outline"
            className="h-6 rounded-full px-2.5 text-[11px] font-normal text-muted-foreground hover:text-foreground"
            onClick={() => onQuickLink(host)}
          >
            {host}
          </Button>
        ))}
      </div>

      {runtime && !runtime.ready && (
        <div className="mt-5 max-w-xs rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-center">
          <p className="text-xs font-medium text-foreground">
            Integrated Chromium runtime required
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Download the managed headless Chromium binary once — no Google Chrome installation required.
          </p>
          {runtime.lastError && (
            <p className="mt-1 text-[10px] text-amber-600 dark:text-amber-400 break-words">
              {runtime.lastError}
            </p>
          )}
          <Button
            size="sm"
            className="mt-2.5 h-7 gap-1.5 bg-brand px-3 text-[11px] text-brand-foreground hover:bg-brand/90"
            onClick={onProvision}
            disabled={provisioning}
          >
            {provisioning ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <Download className="size-3" />
            )}
            {provisioning ? "Downloading Chromium…" : "Download Integrated Chromium"}
          </Button>
        </div>
      )}

      {runtime?.ready && runtimeLabel && (
        <div className="mt-4 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] text-muted-foreground">
          <Cpu className="size-3 text-emerald-500" />
          <span>{runtimeLabel} ready</span>
        </div>
      )}
    </div>
  );
}
