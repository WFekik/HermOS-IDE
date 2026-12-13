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
  buildKeyboardInputPayload,
  getKeyboardModifiers,
  isBrowserFocusAddressBarShortcut,
  isComposingKeyEvent,
  isGlobalIdeShortcut,
  isPasteShortcut,
  type KeyboardEventLike,
} from "@/components/browser/keyboard";
import {
  computeFittedViewportDimensions,
  getNormalizedDevicePixelRatio,
  isCanvasOneToOne,
  isLoopbackClientHost,
  isLoopbackWsUrl,
  normalizeWheelDelta,
  projectClientPointToDevice,
  sanitizeRemoteCursor,
  snapViewportForDpr,
  type StreamFrameDims,
} from "@/components/browser/viewport";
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
  sendBrowserInput,
  closeBrowser,
  stopAgentBrowser,
  normalizeBrowserUrl,
  toErrorMessage,
  PRESSABLE_KEYS,
  type ScrollDirection,
  type BrowserDownloadItem,
  type BrowserDownloadsResponse,
  type BrowserSession,
  type BrowserRuntimeStatus,
  type BrowserViewportConfig,
} from "@/components/browser/types";
import { subscribeBrowserEvents } from "@/lib/browser-client";
import {
  bindNativeSession,
  closeNativeWebview,
  computeNativeBounds,
  createNativeWebview,
  fetchNativeServerCapabilities,
  fetchNativeTargets,
  focusNativeWebview,
  getNativeCapabilities,
  nativeWebviewLabel,
  navigateNativeWebview,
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

export type AgentCursorAction =
  | "move"
  | "click"
  | "type"
  | "scroll"
  | "press"
  | "hover"
  | "select"
  | "idle";

export interface AgentCursorState {
  action: AgentCursorAction;
  x: number;
  y: number;
  width?: number;
  height?: number;
  deltaX?: number;
  deltaY?: number;
  direction?: ScrollDirection;
  label?: string;
  ts: number;
}

export interface AgentCursorOverlayHandle {
  pushCursor: (cursor: AgentCursorState) => void;
  reset: () => void;
}

export function projectCursorToViewport(
  point: { x: number; y: number; width?: number; height?: number },
  deviceDims: { deviceWidth: number; deviceHeight: number },
  renderedDims: { width: number; height: number },
): { x: number; y: number; width?: number; height?: number } {
  const dw = Math.max(1, deviceDims.deviceWidth);
  const dh = Math.max(1, deviceDims.deviceHeight);
  const rw = Math.max(1, renderedDims.width);
  const rh = Math.max(1, renderedDims.height);
  const scaleX = rw / dw;
  const scaleY = rh / dh;
  const clampedX = Math.max(0, Math.min(dw, point.x));
  const clampedY = Math.max(0, Math.min(dh, point.y));
  return {
    x: Number((clampedX * scaleX).toFixed(1)),
    y: Number((clampedY * scaleY).toFixed(1)),
    ...(typeof point.width === "number"
      ? { width: Number((Math.max(0, point.width) * scaleX).toFixed(1)) }
      : {}),
    ...(typeof point.height === "number"
      ? { height: Number((Math.max(0, point.height) * scaleY).toFixed(1)) }
      : {}),
  };
}

export { computeFittedViewportDimensions };

export function BrowserPanel({ sessionKey, initialUrl }: BrowserPanelProps) {
  return <BrowserPanelInner sessionKey={sessionKey} initialUrl={initialUrl} />;
}

const QUICK_LINKS = [
  "google.com",
  "github.com",
  "developer.mozilla.org",
];

function canUseBitmapCanvas(): boolean {
  return typeof window !== "undefined" && typeof createImageBitmap === "function";
}

function sniffFrameMime(b64: string): "image/png" | "image/webp" | "image/jpeg" {
  if (b64.startsWith("iVBOR")) return "image/png";
  if (b64.startsWith("UklGR")) return "image/webp";
  return "image/jpeg";
}

function base64ToBlob(b64: string, mime: string): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

let sharedHeaderDecoder: TextDecoder | null = null;
function decodeBinaryFrameBuffer(buf: ArrayBuffer): {
  seq?: number;
  mime: string;
  deviceWidth: number;
  deviceHeight: number;
  blob: Blob;
} | null {
  if (buf.byteLength < 8) return null;
  const view = new DataView(buf);
  const headerLen = view.getUint32(0, false);
  if (headerLen <= 0 || 4 + headerLen > buf.byteLength) return null;
  if (!sharedHeaderDecoder && typeof TextDecoder !== "undefined") {
    sharedHeaderDecoder = new TextDecoder();
  }
  if (!sharedHeaderDecoder) return null;
  try {
    const headerBytes = new Uint8Array(buf, 4, headerLen);
    const header = JSON.parse(sharedHeaderDecoder.decode(headerBytes)) as {
      type?: string;
      seq?: number;
      mime?: string;
      metadata?: { deviceWidth?: number; deviceHeight?: number };
    };
    if (header.type !== "frame") return null;
    const mime =
      header.mime === "image/png" || header.mime === "image/webp" || header.mime === "image/jpeg"
        ? header.mime
        : "image/png";
    const imageBytes = new Uint8Array(buf, 4 + headerLen);
    return {
      seq: typeof header.seq === "number" ? header.seq : undefined,
      mime,
      deviceWidth: header.metadata?.deviceWidth || 1280,
      deviceHeight: header.metadata?.deviceHeight || 720,
      blob: new Blob([imageBytes], { type: mime }),
    };
  } catch {
    return null;
  }
}

function openStreamEventSource(url: string): EventSource {
  try {
    return new EventSource(url, { withCredentials: true });
  } catch {
    return new EventSource(url);
  }
}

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

function mapMouseButton(btn: number): "left" | "middle" | "right" | "none" {
  if (btn === 0) return "left";
  if (btn === 1) return "middle";
  if (btn === 2) return "right";
  return "none";
}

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

  // Core session & address bar state
  const [session, setSession] = React.useState<BrowserSession | null>(null);
  const [urlInput, setUrlInput] = React.useState(initialUrl ?? "");
  const [sseConnected, setSseConnected] = React.useState(false);

  // Live stream frame state (dimensions only trigger React render when changed; frames paint via rAF)
  const [frameDims, setFrameDims] = React.useState<StreamFrameDims | null>(null);
  const [outerSize, setOuterSize] = React.useState<{ width: number; height: number } | null>(null);
  const outerSizeRef = React.useRef<{ width: number; height: number } | null>(null);
  const [streamConnected, setStreamConnected] = React.useState(false);
  const [streamError, setStreamError] = React.useState<string | null>(null);
  const [streamRetryNonce, setStreamRetryNonce] = React.useState(0);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [remoteCursor, setRemoteCursor] = React.useState<string>("default");

  // Native pane (Tauri child webview): when supported, the visible page is a
  // real WebView2 instead of the screencast canvas; the agent attaches to it
  // over CDP. Falls back to screencast whenever support/bind is unavailable.
  const [nativeSupported, setNativeSupported] = React.useState(false);
  const [nativeBound, setNativeBound] = React.useState(false);
  const nativeModeRef = React.useRef(false);
  const nativeCdpPortRef = React.useRef<number | null>(null);
  const nativeTargetIdRef = React.useRef<string | null>(null);
  const nativeLabelRef = React.useRef<string | null>(null);
  const nativeReadyRef = React.useRef(false);
  const nativeAliveRef = React.useRef(false);
  const nativeCloseTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const nativeCloseLabelRef = React.useRef<string | null>(null);
  const [nativeBindNonce, setNativeBindNonce] = React.useState(0);
  const nativeBoundsSyncRef = React.useRef<(() => void) | null>(null);
  const overlayOpenRef = React.useRef(false);
  const [downloadsOpen, setDownloadsOpen] = React.useState(false);
  const [activityOpen, setActivityOpen] = React.useState(false);

  const reportError = React.useCallback((e: unknown) => {
    const msg = toErrorMessage(e);
    setActionError(msg);
    toast.error(msg);
  }, []);

  // Inspector drawer (optional dev view — Elements & Console)
  const [inspectorOpen, setInspectorOpen] = React.useState(false);
  const [inspectorTab, setInspectorTab] = React.useState<InspectorTab>("elements");
  const [selectedRef, setSelectedRef] = React.useState<string | null>(null);
  const [busyRef, setBusyRef] = React.useState<string | null>(null);
  const [refDraft, setRefDraft] = React.useState("");
  const [textDraft, setTextDraft] = React.useState("");
  const [consoleFeed, setConsoleFeed] = React.useState<string[]>([]);
  const [shotOpen, setShotOpen] = React.useState(false);
  const [liveDownloadsDir, setLiveDownloadsDir] = React.useState<string | undefined>(undefined);
  const [viewportFocused, setViewportFocused] = React.useState(false);

  const urlInputFocusedRef = React.useRef(false);
  const urlInputElRef = React.useRef<HTMLInputElement | null>(null);
  const viewportOuterRef = React.useRef<HTMLDivElement | null>(null);
  const viewportRef = React.useRef<HTMLDivElement | null>(null);
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const canvasCtxRef = React.useRef<CanvasRenderingContext2D | null>(null);
  const canvasCtxElRef = React.useRef<HTMLCanvasElement | null>(null);
  const lastImageRenderingRef = React.useRef<"pixelated" | "auto" | null>(null);
  const imgRef = React.useRef<HTMLImageElement | null>(null);
  const cursorOverlayRef = React.useRef<AgentCursorOverlayHandle | null>(null);
  const pendingCursorRef = React.useRef<AgentCursorState | null>(null);
  const streamWsRef = React.useRef<WebSocket | null>(null);
  const pendingBitmapRef = React.useRef<{
    bitmap: ImageBitmap;
    ticket: number;
    seq?: number;
    deviceWidth: number;
    deviceHeight: number;
  } | null>(null);
  // Latest queued bitmap frame awaiting decode; superseded frames are acked
  // without decoding so backlog never wastes main-thread/GPU decode work.
  const pendingDecodeRef = React.useRef<{
    blob: Blob;
    ticket: number;
    seq?: number;
    deviceWidth: number;
    deviceHeight: number;
    fallbackDataUrl?: () => string;
  } | null>(null);
  const decodeInFlightRef = React.useRef(false);
  const pumpDecodeRef = React.useRef<() => void>(() => {});
  const decodeTicketRef = React.useRef(0);
  const paintedTicketRef = React.useRef(0);
  const isComposingRef = React.useRef(false);
  const handledKeyEventsRef = React.useRef(new WeakSet<Event>());
  const handledPasteEventsRef = React.useRef(new WeakSet<Event>());
  const suppressedPasteKeyRef = React.useRef(false);
  const pasteFallbackPendingRef = React.useRef(false);
  const pasteFallbackTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightHttpInputRef = React.useRef<Promise<void> | null>(null);
  const frameSrcRef = React.useRef<string>("");
  const pendingFrameSrcRef = React.useRef<string | null>(null);
  const framePaintRafRef = React.useRef<number | null>(null);
  const frameDimsRef = React.useRef<StreamFrameDims | null>(null);
  const measuredViewportRef = React.useRef<BrowserViewportConfig | null>(null);
  const appliedViewportRef = React.useRef<string>("");
  const lastMouseMoveAtRef = React.useRef(0);
  const pendingMoveRef = React.useRef<{
    x: number;
    y: number;
    modifiers: number;
    buttons: number;
    button: "left" | "middle" | "right" | "none";
  } | null>(null);
  const moveRafRef = React.useRef<number | null>(null);
  const activeMouseButtonRef = React.useRef<number | null>(null);
  const windowDragCleanupRef = React.useRef<(() => void) | null>(null);
  const pendingWheelRef = React.useRef<{
    clientX: number;
    clientY: number;
    deltaX: number;
    deltaY: number;
    modifiers: number;
  } | null>(null);
  const wheelRafRef = React.useRef<number | null>(null);
  const lastWheelSentAtRef = React.useRef(0);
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
    setConsoleFeed((list) => [...list.slice(-199), line]);
  }, []);

  const clearFrameBuffers = React.useCallback(() => {
    decodeTicketRef.current += 1;
    paintedTicketRef.current = decodeTicketRef.current;
    if (pendingBitmapRef.current) {
      try {
        pendingBitmapRef.current.bitmap.close();
      } catch {
        /* ignore */
      }
      pendingBitmapRef.current = null;
    }
    pendingDecodeRef.current = null;
    frameDimsRef.current = null;
    frameSrcRef.current = "";
    pendingFrameSrcRef.current = null;
    if (framePaintRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(framePaintRafRef.current);
      framePaintRafRef.current = null;
    }
    if (canvasRef.current) {
      const ctx =
        canvasCtxElRef.current === canvasRef.current && canvasCtxRef.current
          ? canvasCtxRef.current
          : canvasRef.current.getContext("2d");
      ctx?.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height);
    }
    canvasCtxRef.current = null;
    canvasCtxElRef.current = null;
    lastImageRenderingRef.current = null;
    if (imgRef.current) {
      imgRef.current.removeAttribute("src");
    }
  }, []);

  // Reset all per-tab refs & state cleanly if normalizedSessionKey switches on a live instance
  React.useEffect(() => {
    if (prevSessionKeyPropRef.current === normalizedSessionKey) return;
    prevSessionKeyPropRef.current = normalizedSessionKey;
    liveIdRef.current = null;
    liveSeqRef.current = 0;
    liveAppliedAtRef.current = 0;
    liveNullStreakRef.current = 0;
    appliedViewportRef.current = "";
    autoOpenedInitialRef.current = null;
    prevPolledRef.current = null;
    pendingCursorRef.current = null;
    cursorOverlayRef.current?.reset();
    clearFrameBuffers();
    if (moveRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    if (wheelRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(wheelRafRef.current);
      wheelRafRef.current = null;
    }
    if (pasteFallbackTimerRef.current !== null) {
      clearTimeout(pasteFallbackTimerRef.current);
      pasteFallbackTimerRef.current = null;
    }
    windowDragCleanupRef.current?.();
    windowDragCleanupRef.current = null;
    activeMouseButtonRef.current = null;
    pendingMoveRef.current = null;
    pendingWheelRef.current = null;
    suppressedPasteKeyRef.current = false;
    pasteFallbackPendingRef.current = false;
    setSession(null);
    setFrameDims(null);
    setStreamConnected(false);
    setStreamError(null);
    setActionError(null);
    setRemoteCursor("default");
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
    setShotOpen(false);
    isComposingRef.current = false;
    lastConsoleEntryRef.current = null;
  }, [normalizedSessionKey, initialUrl, clearFrameBuffers]);

  const sendFrameAck = React.useCallback((seq?: number) => {
    if (seq !== undefined && streamWsRef.current?.readyState === WebSocket.OPEN) {
      try {
        streamWsRef.current.send(JSON.stringify({ type: "ack", seq }));
      } catch {
        /* ignore ack send failure */
      }
    }
  }, []);

  const paintBitmapPending = React.useCallback((fallbackTicket?: number) => {
    const canvas = canvasRef.current;
    const pending = pendingBitmapRef.current;
    if (!canvas || !pending) return false;
    pendingBitmapRef.current = null;
    if (canvas.width !== pending.bitmap.width) {
      canvas.width = pending.bitmap.width;
    }
    if (canvas.height !== pending.bitmap.height) {
      canvas.height = pending.bitmap.height;
    }
    const dpr = getNormalizedDevicePixelRatio();
    // Derive the CSS box from cached metrics instead of reading layout on every
    // painted frame — a forced sync layout at 144 Hz stalls scroll smoothness.
    const cssBox = computeFittedViewportDimensions(
      frameDimsRef.current ?? {
        deviceWidth: pending.deviceWidth,
        deviceHeight: pending.deviceHeight,
        pixelWidth: pending.bitmap.width,
        pixelHeight: pending.bitmap.height,
      },
      outerSizeRef.current,
      dpr,
    );
    const oneToOne = isCanvasOneToOne(pending.bitmap, cssBox, dpr);
    const nextRendering = oneToOne ? "pixelated" : "auto";
    if (lastImageRenderingRef.current !== nextRendering) {
      lastImageRenderingRef.current = nextRendering;
      canvas.style.imageRendering = nextRendering;
    }
    if (canvasCtxElRef.current !== canvas || !canvasCtxRef.current) {
      canvasCtxElRef.current = canvas;
      canvasCtxRef.current = canvas.getContext("2d", { alpha: false });
    }
    const ctx = canvasCtxRef.current;
    if (ctx) {
      ctx.imageSmoothingEnabled = !oneToOne;
      if (!oneToOne) {
        ctx.imageSmoothingQuality = "high";
      }
      ctx.drawImage(pending.bitmap, 0, 0);
    }
    const resolvedTicket = pending.ticket ?? fallbackTicket;
    if (resolvedTicket !== undefined) {
      paintedTicketRef.current = Math.max(paintedTicketRef.current, resolvedTicket);
    }
    try {
      pending.bitmap.close();
    } catch {
      /* ignore */
    }
    return true;
  }, []);

  const pumpBitmapDecode = React.useCallback(() => {
    if (decodeInFlightRef.current) return;
    const job = pendingDecodeRef.current;
    if (!job) return;
    pendingDecodeRef.current = null;
    decodeInFlightRef.current = true;
    const { blob, ticket, seq, deviceWidth, deviceHeight, fallbackDataUrl } = job;
    void createImageBitmap(blob)
      .then((bitmap) => {
        if (ticket < paintedTicketRef.current || ticket !== decodeTicketRef.current) {
          bitmap.close();
          // Still ack so the relay does not stall if a newer frame superseded this one.
          sendFrameAck(seq);
          return;
        }
        const latestDims = frameDimsRef.current;
        if (
          !latestDims ||
          latestDims.deviceWidth !== deviceWidth ||
          latestDims.deviceHeight !== deviceHeight ||
          latestDims.pixelWidth !== bitmap.width ||
          latestDims.pixelHeight !== bitmap.height
        ) {
          const nextDims: StreamFrameDims = {
            deviceWidth,
            deviceHeight,
            pixelWidth: bitmap.width,
            pixelHeight: bitmap.height,
          };
          frameDimsRef.current = nextDims;
          setFrameDims(nextDims);
        }
        if (pendingBitmapRef.current) {
          try {
            pendingBitmapRef.current.bitmap.close();
          } catch {
            /* ignore */
          }
        }
        pendingBitmapRef.current = { bitmap, ticket, seq, deviceWidth, deviceHeight };
        // Ack as soon as decode finishes so the next frame pipelines in parallel with VSync paint.
        sendFrameAck(seq);
        if (framePaintRafRef.current !== null) return;
        const flushCanvasPaint = () => {
          framePaintRafRef.current = null;
          // If <canvas> isn't mounted yet (first frame), useLayoutEffect([frameDims]) paints it.
          paintBitmapPending(ticket);
        };
        if (typeof requestAnimationFrame === "function") {
          framePaintRafRef.current = requestAnimationFrame(flushCanvasPaint);
        } else {
          flushCanvasPaint();
        }
      })
      .catch(() => {
        sendFrameAck(seq);
        if (ticket < paintedTicketRef.current) return;
        if (fallbackDataUrl && imgRef.current) {
          const nextSrc = fallbackDataUrl();
          frameSrcRef.current = nextSrc;
          pendingFrameSrcRef.current = nextSrc;
          if (imgRef.current.src !== nextSrc) {
            imgRef.current.src = nextSrc;
          }
          return;
        }
        // Bitmap-canvas mode has no <img> fallback: surface the failure
        // instead of silently painting nothing on a "connected" stream.
        if (fallbackDataUrl) {
          setStreamError("Live preview frame failed to decode.");
        }
      })
      .finally(() => {
        decodeInFlightRef.current = false;
        pumpDecodeRef.current();
      });
  }, [paintBitmapPending, sendFrameAck]);

  React.useEffect(() => {
    pumpDecodeRef.current = pumpBitmapDecode;
  }, [pumpBitmapDecode]);

  const scheduleBitmapBlobPaint = React.useCallback(
    (
      blob: Blob,
      deviceWidth: number,
      deviceHeight: number,
      seq?: number,
      fallbackDataUrl?: () => string,
    ) => {
      const curDims = frameDimsRef.current;
      if (!curDims || curDims.deviceWidth !== deviceWidth || curDims.deviceHeight !== deviceHeight) {
        const nextDims: StreamFrameDims = {
          deviceWidth,
          deviceHeight,
          ...(curDims?.pixelWidth ? { pixelWidth: curDims.pixelWidth } : {}),
          ...(curDims?.pixelHeight ? { pixelHeight: curDims.pixelHeight } : {}),
        };
        frameDimsRef.current = nextDims;
        setFrameDims(nextDims);
      }

      const ticket = ++decodeTicketRef.current;
      // A still-queued frame superseded before decode starts never decodes.
      const superseded = pendingDecodeRef.current;
      if (superseded && superseded.seq !== undefined) sendFrameAck(superseded.seq);
      pendingDecodeRef.current = { blob, ticket, seq, deviceWidth, deviceHeight, fallbackDataUrl };
      pumpDecodeRef.current();
    },
    [sendFrameAck],
  );

  const scheduleFramePaint = React.useCallback(
    (b64Data: string, deviceWidth: number, deviceHeight: number, seq?: number) => {
      const mime = sniffFrameMime(b64Data);
      if (canUseBitmapCanvas()) {
        scheduleBitmapBlobPaint(
          base64ToBlob(b64Data, mime),
          deviceWidth,
          deviceHeight,
          seq,
          () => `data:${mime};base64,${b64Data}`,
        );
        return;
      }

      const nextSrc = `data:${mime};base64,${b64Data}`;
      frameSrcRef.current = nextSrc;
      const curDims = frameDimsRef.current;
      if (!curDims || curDims.deviceWidth !== deviceWidth || curDims.deviceHeight !== deviceHeight) {
        const nextDims: StreamFrameDims = {
          deviceWidth,
          deviceHeight,
          ...(curDims?.pixelWidth ? { pixelWidth: curDims.pixelWidth } : {}),
          ...(curDims?.pixelHeight ? { pixelHeight: curDims.pixelHeight } : {}),
        };
        frameDimsRef.current = nextDims;
        setFrameDims(nextDims);
      }
      pendingFrameSrcRef.current = nextSrc;
      if (framePaintRafRef.current !== null) return;
      const flushPaint = () => {
        framePaintRafRef.current = null;
        const src = pendingFrameSrcRef.current;
        pendingFrameSrcRef.current = null;
        if (src && imgRef.current && imgRef.current.src !== src) {
          imgRef.current.src = src;
        }
      };
      if (typeof requestAnimationFrame === "function") {
        framePaintRafRef.current = requestAnimationFrame(flushPaint);
      } else {
        flushPaint();
      }
    },
    [scheduleBitmapBlobPaint],
  );

  React.useLayoutEffect(() => {
    if (pendingCursorRef.current && cursorOverlayRef.current) {
      cursorOverlayRef.current.pushCursor(pendingCursorRef.current);
      pendingCursorRef.current = null;
    }
    if (canUseBitmapCanvas()) {
      paintBitmapPending(decodeTicketRef.current);
      return;
    }
    if (frameDims && imgRef.current && frameSrcRef.current && imgRef.current.src !== frameSrcRef.current) {
      imgRef.current.src = frameSrcRef.current;
    }
  }, [frameDims, paintBitmapPending]);

  React.useEffect(() => {
    return () => {
      clearFrameBuffers();
      if (moveRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = null;
      }
      if (wheelRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = null;
      }
      if (pasteFallbackTimerRef.current !== null) {
        clearTimeout(pasteFallbackTimerRef.current);
      }
      windowDragCleanupRef.current?.();
    };
  }, [clearFrameBuffers]);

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
              action?: AgentCursorAction;
              x?: number;
              y?: number;
              width?: number;
              height?: number;
              deltaX?: number;
              deltaY?: number;
              direction?: ScrollDirection;
              label?: string;
              ts?: number;
            };
            if (payload.type === "activity") {
              return;
            }
            if (!matchesSessionScope(payload.sessionKey, normalizedSessionKey)) {
              return;
            }
            if (payload.type === "cursor" && payload.action && typeof payload.x === "number" && typeof payload.y === "number") {
              const nextCursor: AgentCursorState = {
                action: payload.action,
                x: payload.x,
                y: payload.y,
                width: payload.width,
                height: payload.height,
                deltaX: payload.deltaX,
                deltaY: payload.deltaY,
                direction: payload.direction,
                label: payload.label,
                ts: typeof payload.ts === "number" ? payload.ts : Date.now(),
              };
              if (cursorOverlayRef.current) {
                cursorOverlayRef.current.pushCursor(nextCursor);
              } else {
                pendingCursorRef.current = nextCursor;
              }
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
              frameDimsRef.current = null;
              frameSrcRef.current = "";
              pendingCursorRef.current = null;
              cursorOverlayRef.current?.reset();
              setSession(null);
              setFrameDims(null);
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
        if (inspectorOpen && inspectorTab === "elements") {
          void queryClient.invalidateQueries({ queryKey: sessionKeySet.snapshot });
        }
      },
      setSseConnected,
    );
    return unsub;
  }, [queryClient, inspectorOpen, inspectorTab, normalizedSessionKey, sessionKeySet, appendConsoleEntry]);

  // Connect to live CDP frame stream while a browser session is active.
  // Single transport per run: loopback clients use the direct binary
  // WebSocket (bounded reconnect); remote clients use EventSource SSE.
  React.useEffect(() => {
    if (nativeSupported) {
      clearFrameBuffers();
      setFrameDims(null);
      setStreamConnected(false);
      setStreamError(null);
      return;
    }
    setStreamConnected(false);
    setStreamError(null);
    if (!session?.id) {
      clearFrameBuffers();
      setFrameDims(null);
      setStreamConnected(false);
      setStreamError(null);
      setRemoteCursor("default");
      return;
    }

    let cancelled = false;
    let es: EventSource | null = null;
    let ws: WebSocket | null = null;
    let wsRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let wsRetryCount = 0;
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    // One transport per effect run, decided once: loopback clients use the
    // direct binary WebSocket (with bounded reconnect); remote clients use
    // SSE (which reconnects natively). No cross-fallback mid-stream.
    const useDirectWs = isLoopbackClientHost();

    const handleStreamPayload = (raw: string) => {
      try {
        const msg = JSON.parse(raw) as {
          type?: string;
          seq?: number;
          data?: string;
          metadata?: { deviceWidth?: number; deviceHeight?: number; deviceScaleFactor?: number };
          url?: string;
          streaming?: boolean;
          message?: string;
          entry?: unknown;
          cursor?: unknown;
          text?: string;
        };
        if (msg.type === "frame" && msg.data) {
          setStreamError(null);
          scheduleFramePaint(
            msg.data,
            msg.metadata?.deviceWidth || 1280,
            msg.metadata?.deviceHeight || 720,
            typeof msg.seq === "number" ? msg.seq : undefined,
          );
        } else if (msg.type === "url" && msg.url) {
          const nextUrl = msg.url;
          setSession((cur) => (cur ? { ...cur, url: nextUrl } : cur));
          if (!urlInputFocusedRef.current) setUrlInput(nextUrl);
        } else if (msg.type === "cursor_style") {
          setRemoteCursor(sanitizeRemoteCursor(msg.cursor));
        } else if (
          (msg.type === "clipboard_copy" || msg.type === "clipboard") &&
          typeof msg.text === "string" &&
          msg.text.length > 0
        ) {
          if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(msg.text).catch(() => {});
          }
        } else if (msg.type === "dialog") {
          appendConsoleEntry("stream", msg);
        } else if (msg.type === "console" && msg.entry !== undefined) {
          appendConsoleEntry("stream", msg.entry);
        } else if (msg.type === "error" && msg.message) {
          setStreamError(msg.message);
        }
      } catch {
        /* ignore */
      }
    };

    const closeEventSource = () => {
      if (es) {
        try {
          es.close();
        } catch {
          /* ignore */
        }
        es = null;
      }
    };

    const startEventSource = () => {
      if (cancelled || es) return;
      const streamUrl = normalizedSessionKey
        ? `/api/browser/stream?sessionKey=${encodeURIComponent(normalizedSessionKey)}`
        : "/api/browser/stream";
      try {
        es = openStreamEventSource(streamUrl);
        es.onopen = () => {
          setStreamConnected(true);
          setStreamError(null);
        };
        es.onmessage = (ev) => handleStreamPayload(ev.data);
        es.onerror = () => {
          setStreamConnected(false);
        };
      } catch {
        setStreamConnected(false);
        setStreamError("Live stream unavailable.");
      }
    };

    const scheduleWsReconnect = () => {
      if (cancelled || wsRetryTimer) return;
      if (wsRetryCount >= 3) {
        setStreamError("Live browser stream is unavailable.");
        return;
      }
      const delay = 3000 * 2 ** wsRetryCount;
      wsRetryCount += 1;
      wsRetryTimer = setTimeout(() => {
        wsRetryTimer = null;
        if (!cancelled && (!streamWsRef.current || streamWsRef.current.readyState !== WebSocket.OPEN)) {
          void startDirectWebSocket();
        }
      }, delay);
    };

    const startDirectWebSocket = async () => {
      try {
        const infoUrl = normalizedSessionKey
          ? `/api/browser/stream?mode=info&sessionKey=${encodeURIComponent(normalizedSessionKey)}`
          : "/api/browser/stream?mode=info";
        const res = await fetch(infoUrl, {
          signal: ac?.signal,
          credentials: "include",
          cache: "no-store",
        });
        if (cancelled) return;
        if (!res.ok) {
          if (res.status >= 500 || res.status === 404) {
            scheduleWsReconnect();
          } else {
            setStreamError(`Live stream unavailable (HTTP ${res.status}).`);
          }
          return;
        }
        const payload = (await res.json()) as { wsUrl?: string };
        const wsUrl = typeof payload?.wsUrl === "string" ? payload.wsUrl : null;
        if (!isLoopbackWsUrl(wsUrl)) {
          scheduleWsReconnect();
          return;
        }
        if (cancelled) return;
        let wsOpened = false;
        const socket = new WebSocket(wsUrl);
        if (canUseBitmapCanvas()) {
          socket.binaryType = "arraybuffer";
        }
        ws = socket;
        const connectTimeout = setTimeout(() => {
          if (!wsOpened && !cancelled) {
            try {
              socket.close();
            } catch {
              /* ignore */
            }
            scheduleWsReconnect();
          }
        }, 2500);
        socket.onopen = () => {
          clearTimeout(connectTimeout);
          if (cancelled) {
            socket.close();
            return;
          }
          wsOpened = true;
          wsRetryCount = 0;
          streamWsRef.current = socket;
          if (canUseBitmapCanvas()) {
            try {
              socket.send(JSON.stringify({ type: "config", binaryFrames: true }));
            } catch {
              /* ignore */
            }
          }
          setStreamConnected(true);
          setStreamError(null);
        };
        socket.onmessage = (ev) => {
          if (ev.data instanceof ArrayBuffer) {
            const decoded = decodeBinaryFrameBuffer(ev.data);
            if (!decoded) return;
            setStreamError(null);
            scheduleBitmapBlobPaint(
              decoded.blob,
              decoded.deviceWidth,
              decoded.deviceHeight,
              decoded.seq,
            );
            return;
          }
          if (typeof ev.data === "string") handleStreamPayload(ev.data);
        };
        socket.onerror = () => {
          clearTimeout(connectTimeout);
          if (streamWsRef.current === socket) streamWsRef.current = null;
          if (!cancelled) {
            scheduleWsReconnect();
          }
        };
        socket.onclose = () => {
          clearTimeout(connectTimeout);
          if (streamWsRef.current === socket) streamWsRef.current = null;
          if (!cancelled) {
            setStreamConnected(false);
            scheduleWsReconnect();
          }
        };
      } catch {
        if (!cancelled) {
          scheduleWsReconnect();
        }
      }
    };

    if (useDirectWs) {
      void startDirectWebSocket();
    } else {
      startEventSource();
    }

    return () => {
      cancelled = true;
      ac?.abort();
      if (wsRetryTimer) clearTimeout(wsRetryTimer);
      if (ws) {
        if (streamWsRef.current === ws) streamWsRef.current = null;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }
      closeEventSource();
    };
  }, [session?.id, normalizedSessionKey, streamRetryNonce, scheduleFramePaint, scheduleBitmapBlobPaint, appendConsoleEntry, clearFrameBuffers, nativeSupported]);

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
    overlayOpenRef.current = overlayOpen;
    nativeBoundsSyncRef.current?.();
  }, [overlayOpen]);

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
        ? computeNativeBounds(rect, window.devicePixelRatio || 1, false)
        : { x: 0, y: 0, w: 1, h: 1, visible: false as const };
      const startUrl =
        sessionUrlRef.current ||
        (urlInputRef.current?.trim() ? normalizeBrowserUrl(urlInputRef.current) : "about:blank");
      const createResult = await createNativeWebview(label, startUrl, startBounds);
      if (cancelled) return;
      if (!createResult) {
        nativeModeRef.current = false;
        setNativeSupported(false);
        toast.error(tOr("browser_native_failed", "Native browser unavailable — using live preview."));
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
        toast.error(tOr("browser_native_failed", "Native browser unavailable — using live preview."));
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
        if (!urlInputFocusedRef.current) setUrlInput(url);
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
        void navigateNativeWebview(label, sessionUrlNow);
      } else if (!createResult.created && startUrl !== "about:blank" && startUrl !== currentUrl) {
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

  // Keep the child webview glued to the placeholder rect (physical pixels),
  // hidden while the panel is collapsed, sessionless, or overlay-covered.
  React.useEffect(() => {
    if (!nativeSupported) return;
    const outer = viewportOuterRef.current;
    if (!outer || typeof ResizeObserver === "undefined") return;
    let lastSig = "";
    const sync = () => {
      const label = nativeLabelRef.current;
      if (!label || !nativeReadyRef.current) return;
      const rect = outer.getBoundingClientRect();
      const visible = Boolean(sessionIdRef.current) && !overlayOpenRef.current;
      const bounds = computeNativeBounds(rect, window.devicePixelRatio || 1, visible);
      const sig = `${bounds.x},${bounds.y},${bounds.w},${bounds.h},${bounds.visible}`;
      if (sig === lastSig) return;
      lastSig = sig;
      void setNativeWebviewBounds(label, bounds).then((ok) => {
        if (!ok && nativeReadyRef.current) {
          // Pane died underneath us: drop to screencast instead of a
          // permanently blank placeholder with suppressed retries.
          nativeReadyRef.current = false;
          setNativeBound(false);
          nativeModeRef.current = false;
          setNativeSupported(false);
          toast.error(
            tOr("browser_native_failed", "Native browser unavailable — using live preview."),
          );
        }
      });
    };
    // Direct sync (no rAF): the native view must track layout in the same
    // frame, not one frame late; sig-dedupe bounds the IPC rate.
    nativeBoundsSyncRef.current = sync;
    const ro = new ResizeObserver(sync);
    ro.observe(outer);
    window.addEventListener("resize", sync);
    const dprMql =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
        : null;
    const onDprChange = () => sync();
    dprMql?.addEventListener?.("change", onDprChange);
    sync();
    return () => {
      if (nativeBoundsSyncRef.current === sync) nativeBoundsSyncRef.current = null;
      ro.disconnect();
      window.removeEventListener("resize", sync);
      dprMql?.removeEventListener?.("change", onDprChange);
    };
  }, [nativeSupported, session?.id]);

  // Dynamic HiDPI viewport resize sync matching actual panel dimensions & DPR 1:1
  React.useEffect(() => {
    if (nativeSupported) return;
    const outer = viewportOuterRef.current;
    if (!outer || typeof ResizeObserver === "undefined") return;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let dprMql: MediaQueryList | null = null;

    const measureAndSync = () => {
      const outerRect = outer.getBoundingClientRect();
      const outerW = Math.floor(outerRect.width);
      const outerH = Math.floor(outerRect.height);
      setOuterSize((prev) => {
        const next =
          outerW <= 0 || outerH <= 0
            ? null
            : prev && prev.width === outerW && prev.height === outerH
              ? prev
              : { width: outerW, height: outerH };
        outerSizeRef.current = next;
        return next;
      });
      if (outerRect.width < 50 || outerRect.height < 50) return;
      const dpr = getNormalizedDevicePixelRatio();
      const snapped = snapViewportForDpr(outerRect.width, outerRect.height, dpr);
      const { width, height, deviceScaleFactor = 1 } = snapped;
      measuredViewportRef.current = snapped;
      if (!session?.id) return;
      const nextKey = `${width}x${height}x${deviceScaleFactor}`;
      if (appliedViewportRef.current === nextKey) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        appliedViewportRef.current = nextKey;
        void setBrowserViewport(snapped, normalizedSessionKey).catch(() => {
          if (appliedViewportRef.current === nextKey) {
            appliedViewportRef.current = "";
          }
        });
      }, 60);
    };

    const watchDpr = () => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
      dprMql?.removeEventListener?.("change", onDprChange);
      const dpr = window.devicePixelRatio || 1;
      dprMql = window.matchMedia(`(resolution: ${dpr}dppx)`);
      dprMql.addEventListener?.("change", onDprChange);
    };

    const onDprChange = () => {
      measureAndSync();
      watchDpr();
    };

    measureAndSync();
    watchDpr();
    const ro = new ResizeObserver(measureAndSync);
    ro.observe(outer);
    if (typeof window !== "undefined") {
      window.addEventListener("resize", measureAndSync);
    }
    return () => {
      ro.disconnect();
      dprMql?.removeEventListener?.("change", onDprChange);
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", measureAndSync);
      }
      if (debounceTimer) clearTimeout(debounceTimer);
    };
  }, [session?.id, normalizedSessionKey, nativeSupported]);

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
      frameDimsRef.current = null;
      frameSrcRef.current = "";
      pendingCursorRef.current = null;
      cursorOverlayRef.current?.reset();
      setSession(null);
      setFrameDims(null);
      setSelectedRef(null);
      setBusyRef(null);
      setTextDraft("");
      setRefDraft("");
      if (!urlInputFocusedRef.current) setUrlInput("");
      queryClient.setQueryData(sessionKeySet.snapshot, { snapshot: "" });
    }
  }, [polledSession, sessionFetchedAt, queryClient, sessionKeySet]);

  const projectCoords = React.useCallback((clientX: number, clientY: number) => {
    const frame = frameDimsRef.current;
    const w = frame?.deviceWidth || 1280;
    const h = frame?.deviceHeight || 720;
    const target = canvasRef.current ?? imgRef.current ?? viewportRef.current;
    if (!target) return { x: 0, y: 0 };
    return projectClientPointToDevice(
      clientX,
      clientY,
      target.getBoundingClientRect(),
      { deviceWidth: w, deviceHeight: h },
    );
  }, []);

  const dispatchLiveInput = React.useCallback(
    (payload: Parameters<typeof sendBrowserInput>[0]) => {
      const ws = streamWsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify(payload));
          return;
        } catch {
          /* fall through to HTTP */
        }
      }
      if (payload.type === "input_mouse") {
        void sendBrowserInput(payload, normalizedSessionKey).catch(() => {});
        return;
      }
      const prev = inFlightHttpInputRef.current;
      let nextPromise: Promise<void>;
      if (!prev) {
        // Dispatch immediately so idle keyboard inputs fire synchronously with zero queueing delay.
        nextPromise = sendBrowserInput(payload, normalizedSessionKey).catch(() => {});
      } else {
        nextPromise = prev
          .then(() => sendBrowserInput(payload, normalizedSessionKey))
          .catch(() => {});
      }
      inFlightHttpInputRef.current = nextPromise;
      void nextPromise.finally(() => {
        if (inFlightHttpInputRef.current === nextPromise) {
          inFlightHttpInputRef.current = null;
        }
      });
    },
    [normalizedSessionKey],
  );

  const hasLiveFrame = Boolean(frameDims);
  React.useEffect(() => {
    const el = viewportRef.current;
    if (!el || !session || !hasLiveFrame || activeAgentBusy) return;
    const flushWheel = () => {
      wheelRafRef.current = null;
      const next = pendingWheelRef.current;
      pendingWheelRef.current = null;
      if (!next) return;
      const { x, y } = projectCoords(next.clientX, next.clientY);
      lastWheelSentAtRef.current = performance.now();
      dispatchLiveInput({
        type: "input_mouse",
        eventType: "mouseWheel",
        x,
        y,
        deltaX: next.deltaX,
        deltaY: next.deltaY,
        modifiers: next.modifiers,
      });
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (activeAgentBusy) return;
      const pageH = frameDimsRef.current?.deviceHeight || 800;
      const norm = normalizeWheelDelta(e.deltaX, e.deltaY, e.deltaMode, pageH);
      const modifiers = getKeyboardModifiers(e);
      const now = performance.now();
      const hasPendingRaf = wheelRafRef.current !== null;
      const hasDirectWs = streamWsRef.current?.readyState === WebSocket.OPEN;
      // Dispatch the leading wheel event immediately when idle; coalesce any
      // intra-frame burst into a single rAF dispatch (no artificial 32ms cap on WS).
      const minGapMs = hasDirectWs ? 14 : 24;
      if (hasPendingRaf || now - lastWheelSentAtRef.current < minGapMs) {
        const prev = pendingWheelRef.current;
        pendingWheelRef.current = {
          clientX: e.clientX,
          clientY: e.clientY,
          deltaX: Number(((prev?.deltaX ?? 0) + norm.deltaX).toFixed(2)),
          deltaY: Number(((prev?.deltaY ?? 0) + norm.deltaY).toFixed(2)),
          modifiers,
        };
        if (!hasPendingRaf) {
          if (typeof requestAnimationFrame === "function") {
            wheelRafRef.current = requestAnimationFrame(flushWheel);
          } else {
            flushWheel();
          }
        }
        return;
      }
      lastWheelSentAtRef.current = now;
      const { x, y } = projectCoords(e.clientX, e.clientY);
      dispatchLiveInput({
        type: "input_mouse",
        eventType: "mouseWheel",
        x,
        y,
        deltaX: norm.deltaX,
        deltaY: norm.deltaY,
        modifiers,
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      if (wheelRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = null;
      }
      pendingWheelRef.current = null;
    };
  }, [activeAgentBusy, session, hasLiveFrame, projectCoords, dispatchLiveInput]);

  React.useEffect(() => {
    if (!activeAgentBusy) return;
    windowDragCleanupRef.current?.();
    windowDragCleanupRef.current = null;
    activeMouseButtonRef.current = null;
    pendingMoveRef.current = null;
    if (document.activeElement === viewportRef.current) {
      viewportRef.current?.blur();
    }
  }, [activeAgentBusy]);

  // Mutations
  const openMut = useMutation({
    mutationFn: (url: string) =>
      openBrowser(
        url,
        undefined,
        normalizedSessionKey || measuredViewportRef.current
          ? {
              ...(normalizedSessionKey ? { sessionKey: normalizedSessionKey } : {}),
              ...(measuredViewportRef.current ? { viewport: measuredViewportRef.current } : {}),
            }
          : undefined,
      ),
    onMutate: () => setActionError(null),
    onSuccess: (data) => {
      liveIdRef.current = data.session.id;
      liveSeqRef.current = data.session.seq ?? 0;
      liveAppliedAtRef.current = Date.now();
      liveNullStreakRef.current = 0;
      if (measuredViewportRef.current) {
        const { width, height, deviceScaleFactor = 1 } = measuredViewportRef.current;
        appliedViewportRef.current = `${width}x${height}x${deviceScaleFactor}`;
      }
      void queryClient.cancelQueries({ queryKey: sessionKeySet.session });
      setSession(data.session);
      setUrlInput(data.session.url);
      setConsoleFeed([]);
      lastConsoleEntryRef.current = null;
      setActionError(null);
      queryClient.setQueryData(sessionKeySet.snapshot, { snapshot: data.snapshot });
    },
    onError: reportError,
  });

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
    if (nativeModeRef.current) {
      if (!nativeReadyRef.current) return;
      const label = nativeLabelRef.current;
      if (label) void focusNativeWebview(label);
      return;
    }
    if (frameDimsRef.current && viewportRef.current) {
      shouldAutoFocusViewportRef.current = false;
      viewportRef.current.focus({ preventScroll: true });
      return;
    }
    shouldAutoFocusViewportRef.current = true;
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
      frameDimsRef.current = null;
      frameSrcRef.current = "";
      pendingCursorRef.current = null;
      cursorOverlayRef.current?.reset();
      setSession(null);
      setFrameDims(null);
      setUrlInput("");
      setSelectedRef(null);
      setBusyRef(null);
      setTextDraft("");
      setRefDraft("");
      setConsoleFeed([]);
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

  const shouldAutoFocusViewportRef = React.useRef(false);

  React.useEffect(() => {
    if (hasLiveFrame && shouldAutoFocusViewportRef.current && viewportRef.current) {
      shouldAutoFocusViewportRef.current = false;
      viewportRef.current.focus({ preventScroll: true });
    }
  }, [hasLiveFrame]);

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

  const flushPendingMouseMove = React.useCallback(() => {
    if (moveRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    const next = pendingMoveRef.current;
    pendingMoveRef.current = null;
    if (!next) return;
    lastMouseMoveAtRef.current = performance.now();
    dispatchLiveInput({
      type: "input_mouse",
      eventType: "mouseMoved",
      x: next.x,
      y: next.y,
      button: next.button,
      buttons: next.buttons,
      modifiers: next.modifiers,
    });
  }, [dispatchLiveInput]);

  const queueMouseMove = React.useCallback(
    (clientX: number, clientY: number, buttons: number, modifiers: number) => {
      if (!sessionIdRef.current) return;
      const { x, y } = projectCoords(clientX, clientY);
      const button: "left" | "middle" | "right" | "none" =
        buttons & 1 ? "left" : buttons & 2 ? "right" : buttons & 4 ? "middle" : "none";
      pendingMoveRef.current = { x, y, modifiers, buttons, button };
      if (moveRafRef.current !== null) return;
      const flushMove = () => {
        moveRafRef.current = null;
        const now = performance.now();
        const hasDirectWs = streamWsRef.current?.readyState === WebSocket.OPEN;
        if (!hasDirectWs && now - lastMouseMoveAtRef.current < 24) {
          if (pendingMoveRef.current && typeof requestAnimationFrame === "function") {
            moveRafRef.current = requestAnimationFrame(flushMove);
          }
          return;
        }
        const next = pendingMoveRef.current;
        pendingMoveRef.current = null;
        if (!next) return;
        lastMouseMoveAtRef.current = now;
        dispatchLiveInput({
          type: "input_mouse",
          eventType: "mouseMoved",
          x: next.x,
          y: next.y,
          button: next.button,
          buttons: next.buttons,
          modifiers: next.modifiers,
        });
      };
      if (typeof requestAnimationFrame === "function") {
        moveRafRef.current = requestAnimationFrame(flushMove);
      } else {
        flushMove();
      }
    },
    [projectCoords, dispatchLiveInput],
  );

  const handleViewportMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!session || activeAgentBusy || activeMouseButtonRef.current !== null) return;
    queueMouseMove(e.clientX, e.clientY, e.buttons ?? 0, getKeyboardModifiers(e));
  };

  const handleViewportMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!session || activeAgentBusy) return;
    viewportRef.current?.focus({ preventScroll: true });
    e.preventDefault();
    flushPendingMouseMove();
    const { x, y } = projectCoords(e.clientX, e.clientY);
    const button = mapMouseButton(e.button);
    const buttons = e.buttons ?? (e.button === 0 ? 1 : e.button === 2 ? 2 : e.button === 1 ? 4 : 0);
    activeMouseButtonRef.current = e.button;
    windowDragCleanupRef.current?.();
    if (typeof window !== "undefined") {
      const onWinMove = (ev: MouseEvent) => {
        queueMouseMove(ev.clientX, ev.clientY, ev.buttons || buttons, getKeyboardModifiers(ev));
      };
      const onWinUp = (ev: MouseEvent) => {
        if (activeMouseButtonRef.current === null) return;
        windowDragCleanupRef.current?.();
        windowDragCleanupRef.current = null;
        activeMouseButtonRef.current = null;
        flushPendingMouseMove();
        const upCoords = projectCoords(ev.clientX, ev.clientY);
        dispatchLiveInput({
          type: "input_mouse",
          eventType: "mouseReleased",
          x: upCoords.x,
          y: upCoords.y,
          button: mapMouseButton(ev.button),
          buttons: ev.buttons ?? 0,
          clickCount: ev.detail || 1,
          modifiers: getKeyboardModifiers(ev),
        });
      };
      window.addEventListener("mousemove", onWinMove, true);
      window.addEventListener("mouseup", onWinUp, true);
      windowDragCleanupRef.current = () => {
        window.removeEventListener("mousemove", onWinMove, true);
        window.removeEventListener("mouseup", onWinUp, true);
      };
    }
    dispatchLiveInput({
      type: "input_mouse",
      eventType: "mousePressed",
      x,
      y,
      button,
      buttons,
      clickCount: e.detail || 1,
      modifiers: getKeyboardModifiers(e),
    });
  };

  const handleViewportMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!session || activeAgentBusy) return;
    if (activeMouseButtonRef.current === null) return;
    windowDragCleanupRef.current?.();
    windowDragCleanupRef.current = null;
    activeMouseButtonRef.current = null;
    flushPendingMouseMove();
    const { x, y } = projectCoords(e.clientX, e.clientY);
    dispatchLiveInput({
      type: "input_mouse",
      eventType: "mouseReleased",
      x,
      y,
      button: mapMouseButton(e.button),
      buttons: e.buttons ?? 0,
      clickCount: e.detail || 1,
      modifiers: getKeyboardModifiers(e),
    });
  };

  const dispatchPasteText = React.useCallback(
    (text: string, rawEvent?: Event) => {
      if (activeAgentBusy || !sessionIdRef.current || !text) return;
      if (rawEvent) {
        if (handledPasteEventsRef.current.has(rawEvent)) return;
        handledPasteEventsRef.current.add(rawEvent);
      }
      if (pasteFallbackTimerRef.current !== null) {
        clearTimeout(pasteFallbackTimerRef.current);
        pasteFallbackTimerRef.current = null;
      }
      pasteFallbackPendingRef.current = false;
      dispatchLiveInput({ type: "insert_text", text });
    },
    [activeAgentBusy, dispatchLiveInput],
  );

  const forwardViewportKey = React.useCallback(
    (
      e: KeyboardEventLike & {
        preventDefault: () => void;
        stopPropagation: () => void;
        nativeEvent?: Event;
      },
      eventType: "keyDown" | "keyUp",
      rawEvent?: Event,
    ) => {
      if (activeAgentBusy || !sessionIdRef.current) return;
      const nativeEvt = rawEvent ?? e.nativeEvent;
      if (nativeEvt && handledKeyEventsRef.current.has(nativeEvt)) {
        return;
      }
      if (isComposingRef.current || isComposingKeyEvent(e)) {
        return;
      }
      if (eventType === "keyDown" && isBrowserFocusAddressBarShortcut(e)) {
        if (nativeEvt) handledKeyEventsRef.current.add(nativeEvt);
        e.preventDefault();
        e.stopPropagation();
        urlInputElRef.current?.focus();
        urlInputElRef.current?.select();
        return;
      }
      if (isGlobalIdeShortcut(e)) {
        return;
      }
      // Allow paste event to handle Cmd/Ctrl+V (and Shift+Insert) cleanly via insert_text,
      // falling back to navigator.clipboard.readText() if the host WebView suppresses paste on <div>.
      if (eventType === "keyDown" && isPasteShortcut(e)) {
        suppressedPasteKeyRef.current = true;
        pasteFallbackPendingRef.current = true;
        if (nativeEvt) handledKeyEventsRef.current.add(nativeEvt);
        if (pasteFallbackTimerRef.current !== null) {
          clearTimeout(pasteFallbackTimerRef.current);
        }
        if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
          pasteFallbackTimerRef.current = setTimeout(() => {
            pasteFallbackTimerRef.current = null;
            if (!pasteFallbackPendingRef.current || !sessionIdRef.current) return;
            pasteFallbackPendingRef.current = false;
            void navigator.clipboard
              .readText()
              .then((text) => {
                if (text && sessionIdRef.current) {
                  dispatchLiveInput({ type: "insert_text", text });
                }
              })
              .catch(() => {});
          }, 30);
        }
        return;
      }
      if (
        eventType === "keyUp" &&
        suppressedPasteKeyRef.current &&
        (e.key.toLowerCase() === "v" || e.key === "Insert")
      ) {
        suppressedPasteKeyRef.current = false;
        if (nativeEvt) handledKeyEventsRef.current.add(nativeEvt);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (eventType === "keyDown") {
        suppressedPasteKeyRef.current = false;
      }
      if (nativeEvt) {
        handledKeyEventsRef.current.add(nativeEvt);
      }
      e.preventDefault();
      e.stopPropagation();
      dispatchLiveInput(buildKeyboardInputPayload(e, eventType));
    },
    [activeAgentBusy, dispatchLiveInput],
  );

  // Capture-phase listener when the live viewport holds focus so Backspace,
  // Delete, Tab, Escape, Arrow keys, and Paste never leak to host IDE/WebView bindings.
  React.useEffect(() => {
    if (activeAgentBusy || !session?.id || !hasLiveFrame || typeof window === "undefined") return;
    const onCaptureKey = (e: KeyboardEvent) => {
      if (document.activeElement !== viewportRef.current) return;
      forwardViewportKey(e, e.type === "keydown" ? "keyDown" : "keyUp", e);
    };
    const onCapturePaste = (e: ClipboardEvent) => {
      if (document.activeElement !== viewportRef.current) return;
      const text = e.clipboardData?.getData("text");
      if (!text) return;
      e.preventDefault();
      e.stopPropagation();
      dispatchPasteText(text, e);
    };
    window.addEventListener("keydown", onCaptureKey, true);
    window.addEventListener("keyup", onCaptureKey, true);
    window.addEventListener("paste", onCapturePaste, true);
    return () => {
      window.removeEventListener("keydown", onCaptureKey, true);
      window.removeEventListener("keyup", onCaptureKey, true);
      window.removeEventListener("paste", onCapturePaste, true);
    };
  }, [activeAgentBusy, session?.id, hasLiveFrame, forwardViewportKey, dispatchPasteText]);

  const handleViewportKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    forwardViewportKey(e, "keyDown", e.nativeEvent);
  };

  const handleViewportKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    forwardViewportKey(e, "keyUp", e.nativeEvent);
  };

  const handleViewportCompositionStart = () => {
    if (activeAgentBusy) return;
    isComposingRef.current = true;
  };

  const handleViewportCompositionEnd = (e: React.CompositionEvent<HTMLDivElement>) => {
    isComposingRef.current = false;
    if (activeAgentBusy || !session || !e.data) return;
    dispatchLiveInput({ type: "insert_text", text: e.data });
  };

  const handleViewportPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (activeAgentBusy || !session) return;
    const text = e.clipboardData.getData("text");
    if (!text) return;
    e.preventDefault();
    e.stopPropagation();
    dispatchPasteText(text, e.nativeEvent);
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

          <div className="relative flex min-w-[80px] flex-1 items-center rounded-full border border-border/70 bg-muted/40 transition-colors focus-within:border-foreground/30 focus-within:bg-background">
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
            <Popover onOpenChange={setActivityOpen}>
              <PopoverTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  className={cn(
                    "h-7 gap-1 rounded-full px-2 font-mono text-[10.5px]",
                    browserActivity.active ? "text-brand" : "text-muted-foreground",
                  )}
                  aria-label={t("browser_activity")}
                  title={t("browser_activity")}
                >
                  {browserActivity.active ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Globe className="size-3.5" />
                  )}
                  <span>{activitySteps.length}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent
                align="end"
                collisionPadding={8}
                className="flex max-h-[min(60vh,24rem)] w-[22rem] flex-col overflow-hidden p-0"
              >
                <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2">
                  {browserActivity.active ? (
                    <Loader2 className="size-3.5 shrink-0 animate-spin text-brand" />
                  ) : (
                    <Globe className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="text-[11px] font-medium">{t("browser_activity")}</span>
                  <span className="ms-auto rounded-full bg-muted px-1.5 py-px font-mono text-[10px] text-muted-foreground">
                    {t("browser_steps_count", { count: activitySteps.length })}
                  </span>
                </div>
                <ol className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 py-1.5">
                    {activitySteps.map((step, i) => {
                      const isLast = i === activitySteps.length - 1;
                      const running = isLast && browserActivity.active && !step.done;
                      return (
                        <li key={step.id} className="relative flex gap-2.5 rounded px-1.5 py-1">
                          <span className="relative flex w-3 shrink-0 justify-center">
                            {!isLast && (
                              <span
                                aria-hidden="true"
                                className="absolute bottom-[-6px] top-3.5 w-px bg-border/70"
                              />
                            )}
                            {running ? (
                              <Loader2 className="mt-0.5 size-3 animate-spin text-brand" />
                            ) : step.done ? (
                              <CheckCircle2 className="mt-0.5 size-3 text-brand/70" />
                            ) : (
                              <span className="mt-1 size-2 rounded-full border border-muted-foreground/40" />
                            )}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-baseline gap-1.5">
                              <span
                                className={cn(
                                  "text-[11px] font-medium",
                                  running ? "text-brand" : "text-foreground/80",
                                )}
                              >
                                {tOr(
                                  `tool_${step.tool}`,
                                  step.tool.replace(/^browser_/, "").replace(/_/g, " "),
                                )}
                              </span>
                              <span className="ms-auto shrink-0 font-mono text-[9.5px] tabular-nums text-muted-foreground/50">
                                {new Date(step.at).toLocaleTimeString([], {
                                  hour: "2-digit",
                                  minute: "2-digit",
                                  second: "2-digit",
                                })}
                              </span>
                            </div>
                            {step.url && (
                              <span className="block truncate font-mono text-[10.5px] text-muted-foreground">
                                {step.url}
                              </span>
                            )}
                          </div>
                        </li>
                      );
                    })}
                </ol>
                {browserActivity.active && (
                  <div className="shrink-0 border-t border-border/60 p-1.5">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 w-full justify-center gap-1.5 text-[11px] text-rose-500 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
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
              data-testid="browser-native-placeholder"
              aria-label={session.title || session.url}
              className="absolute inset-0 bg-card"
            >
              {!nativeBound && (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="size-5 animate-spin text-brand" />
                  <span>{tOr("browser_native_starting", "Starting native browser…")}</span>
                </div>
              )}
            </div>
          ) : frameDims ? (() => {
            const dpr = getNormalizedDevicePixelRatio();
            const fittedViewport = computeFittedViewportDimensions(frameDims, outerSize, dpr);
            return (
              <div
                ref={viewportRef}
                tabIndex={0}
                onMouseMove={handleViewportMouseMove}
                onMouseDown={handleViewportMouseDown}
                onMouseUp={handleViewportMouseUp}
                onContextMenu={(e) => e.preventDefault()}
                onKeyDown={handleViewportKeyDown}
                onKeyUp={handleViewportKeyUp}
                onCompositionStart={handleViewportCompositionStart}
                onCompositionEnd={handleViewportCompositionEnd}
                onPaste={handleViewportPaste}
                onFocus={() => setViewportFocused(true)}
                onBlur={() => {
                  setViewportFocused(false);
                  isComposingRef.current = false;
                  windowDragCleanupRef.current?.();
                  windowDragCleanupRef.current = null;
                  activeMouseButtonRef.current = null;
                }}
                style={{
                  width: `${fittedViewport.width}px`,
                  height: `${fittedViewport.height}px`,
                  maxWidth: "100%",
                  maxHeight: "100%",
                  cursor: remoteCursor,
                  ...(outerSize ? {} : { aspectRatio: `${frameDims.deviceWidth} / ${frameDims.deviceHeight}` }),
                }}
                className={cn(
                  "relative overflow-hidden overscroll-contain bg-white select-none focus:outline-none transition-shadow duration-150",
                  viewportFocused && "ring-1 ring-inset ring-brand/30",
                )}
                aria-label={`Live browser viewport for ${session.url}`}
              >
                {canUseBitmapCanvas() ? (
                  <canvas
                    ref={canvasRef}
                    aria-label={session.title || session.url}
                    style={{ imageRendering: "auto" }}
                    className="block size-full object-contain pointer-events-none"
                  />
                ) : (
                  <img
                    ref={imgRef}
                    width={frameDims.deviceWidth}
                    height={frameDims.deviceHeight}
                    alt={session.title || session.url}
                    style={{ imageRendering: "auto" }}
                    className="block size-full object-contain pointer-events-none"
                    draggable={false}
                  />
                )}
                <AgentCursorOverlay
                  ref={cursorOverlayRef}
                  deviceDims={frameDims}
                  renderedDims={fittedViewport}
                />
                {activeAgentBusy && (
                  <div
                    data-testid="browser-agent-lock"
                    aria-hidden="true"
                    onMouseDown={(e) => e.preventDefault()}
                    onContextMenu={(e) => e.preventDefault()}
                    className="absolute inset-0 z-30 cursor-wait"
                  />
                )}
                {!streamConnected && (
                  <div
                    onMouseDown={(e) => e.stopPropagation()}
                    onMouseUp={(e) => e.stopPropagation()}
                    className="absolute bottom-2 end-2 flex items-center gap-1.5 rounded-full bg-background/90 px-2.5 py-0.5 text-[10px] text-muted-foreground border backdrop-blur-xs"
                  >
                    {streamError ? (
                      <>
                        <AlertTriangle className="size-2.5 text-amber-500" />
                        <span className="max-w-[180px] truncate">{streamError}</span>
                        <button
                          type="button"
                          onClick={() => {
                            setStreamError(null);
                            setStreamRetryNonce((n) => n + 1);
                          }}
                          className="font-medium text-foreground underline-offset-2 hover:underline"
                        >
                          {t("retry")}
                        </button>
                      </>
                    ) : (
                      <>
                        <Loader2 className="size-2.5 animate-spin" />
                        <span>Syncing live stream…</span>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })() : streamError ? (
            <div className="flex flex-col items-center justify-center gap-2 p-6 text-center">
              <AlertTriangle className="size-5 text-amber-500" />
              <p className="max-w-sm text-xs text-amber-600 dark:text-amber-400">
                {streamError}
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setStreamError(null);
                  setStreamRetryNonce((n) => n + 1);
                  void reloadMut.mutate();
                }}
              >
                {t("retry")}
              </Button>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-5 animate-spin text-brand" />
              <span>Connecting live preview…</span>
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
                    busyRef={busyRef}
                  />
                </ScrollArea>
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
                    {consoleFeed.map((line, i) => (
                      <div key={i} className="truncate">
                        {line}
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

const CURSOR_IDLE_HIDE_MS = 2800;
const CURSOR_RIPPLE_MS = 520;

interface AgentCursorOverlayProps {
  deviceDims: { deviceWidth: number; deviceHeight: number };
  renderedDims: { width: number; height: number };
  cursor?: AgentCursorState | null;
}

export const AgentCursorOverlay = React.memo(
  React.forwardRef<AgentCursorOverlayHandle, AgentCursorOverlayProps>(function AgentCursorOverlay(
    { deviceDims, renderedDims, cursor: controlledCursor },
    ref,
  ) {
    const [internalCursor, setInternalCursor] = React.useState<AgentCursorState | null>(null);
    const [visible, setVisible] = React.useState(false);
    const [rippleSeq, setRippleSeq] = React.useState(0);
    const [rippleActive, setRippleActive] = React.useState(false);
    const idleTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const rippleTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

    const clearTimers = React.useCallback(() => {
      if (idleTimerRef.current !== null) {
        clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      if (rippleTimerRef.current !== null) {
        clearTimeout(rippleTimerRef.current);
        rippleTimerRef.current = null;
      }
    }, []);

    const applyCursor = React.useCallback(
      (next: AgentCursorState | null) => {
        clearTimers();
        if (!next) {
          setInternalCursor(null);
          setVisible(false);
          setRippleActive(false);
          return;
        }
        setInternalCursor(next);
        if (next.action === "idle") {
          setVisible(false);
          setRippleActive(false);
          return;
        }
        setVisible(true);
        if (next.action === "click") {
          setRippleSeq((s) => s + 1);
          setRippleActive(true);
          rippleTimerRef.current = setTimeout(() => {
            rippleTimerRef.current = null;
            setRippleActive(false);
          }, CURSOR_RIPPLE_MS);
        } else {
          setRippleActive(false);
        }
        idleTimerRef.current = setTimeout(() => {
          idleTimerRef.current = null;
          setVisible(false);
        }, CURSOR_IDLE_HIDE_MS);
      },
      [clearTimers],
    );

    React.useImperativeHandle(
      ref,
      () => ({
        pushCursor: (next) => applyCursor(next),
        reset: () => applyCursor(null),
      }),
      [applyCursor],
    );

    React.useEffect(() => {
      if (controlledCursor !== undefined) {
        applyCursor(controlledCursor);
      }
    }, [controlledCursor, applyCursor]);

    React.useEffect(() => () => clearTimers(), [clearTimers]);

    const active = controlledCursor !== undefined ? controlledCursor : internalCursor;
    if (!active) return null;

    const projected = projectCursorToViewport(active, deviceDims, renderedDims);
    const flipLeft = projected.x > Math.max(160, renderedDims.width - 140);
    const flipTop = projected.y > Math.max(80, renderedDims.height - 44);
    const showBox =
      visible &&
      typeof projected.width === "number" &&
      typeof projected.height === "number" &&
      projected.width > 0 &&
      projected.height > 0 &&
      (active.action === "move" ||
        active.action === "click" ||
        active.action === "hover" ||
        active.action === "type" ||
        active.action === "select");

    const badgeText =
      active.action === "scroll"
        ? active.label || (active.direction ? `Scroll ${active.direction}` : "Scroll")
        : active.action === "type"
          ? active.label || "Typing"
          : active.action === "press"
            ? active.label || "Key"
            : active.action === "hover"
              ? active.label || "Hover"
              : active.action === "select"
                ? active.label || "Select"
                : active.action === "click"
                  ? active.label || "Click"
                  : active.label;

    const ScrollDirIcon =
      active.action === "scroll"
        ? active.direction === "up"
          ? ChevronUp
          : active.direction === "left"
            ? ChevronLeft
            : active.direction === "right"
              ? ChevronRight
              : ChevronDown
        : null;

    return (
      <div
        data-testid="agent-cursor-overlay"
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-0 z-20 overflow-hidden transition-opacity duration-200",
          visible ? "opacity-100" : "opacity-0",
        )}
      >
        {showBox && (
          <div
            data-testid="agent-cursor-target-box"
            style={{
              width: `${projected.width}px`,
              height: `${projected.height}px`,
              transform: `translate3d(${Math.max(0, projected.x - projected.width! / 2)}px, ${Math.max(0, projected.y - projected.height! / 2)}px, 0)`,
              transition:
                "transform 140ms cubic-bezier(0.22, 1, 0.36, 1), width 140ms ease-out, height 140ms ease-out, opacity 180ms ease-out",
              willChange: "transform, opacity",
            }}
            className="absolute left-0 top-0 rounded-md border border-brand/55 bg-brand/10"
          />
        )}

        {rippleActive && rippleSeq > 0 && (
          <div
            key={rippleSeq}
            data-testid="agent-cursor-ripple"
            style={{
              transform: `translate3d(${projected.x}px, ${projected.y}px, 0)`,
            }}
            className="absolute left-0 top-0"
          >
            <span className="block size-7 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-brand/85 bg-brand/20 animate-ping" />
          </div>
        )}

        <div
          data-testid="agent-cursor-pointer"
          style={{
            transform: `translate3d(${projected.x}px, ${projected.y}px, 0)`,
            transition: "transform 140ms cubic-bezier(0.22, 1, 0.36, 1)",
            willChange: "transform",
          }}
          className="absolute left-0 top-0"
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 20 20"
            fill="none"
            className={cn(
              "drop-shadow-[0_1px_3px_rgba(0,0,0,0.45)] transition-transform duration-100",
              active.action === "click" && rippleActive && "scale-90",
            )}
          >
            <path
              d="M3.2 2.2L16.4 9.1L10.3 11.1L7.8 17.1L3.2 2.2Z"
              className="fill-brand stroke-white"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          </svg>

          {badgeText && (
            <div
              data-testid="agent-cursor-badge"
              className={cn(
                "absolute flex items-center gap-1 whitespace-nowrap rounded-full border border-brand/40 bg-background/90 px-2 py-0.5 text-[10px] font-medium text-foreground shadow-sm backdrop-blur-xs",
                flipLeft ? "right-2" : "left-4",
                flipTop ? "bottom-4" : "top-4",
              )}
            >
              {ScrollDirIcon && <ScrollDirIcon className="size-3 text-brand shrink-0" />}
              {active.action === "type" && <Keyboard className="size-2.5 text-brand shrink-0" />}
              <span className="max-w-[120px] truncate">{badgeText}</span>
            </div>
          )}
        </div>
      </div>
    );
  }),
);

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
