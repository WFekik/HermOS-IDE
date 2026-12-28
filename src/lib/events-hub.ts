"use client";

import type { Subagent, SubagentPartial } from "@/stores/app-store";
import {
  getCachedInstanceToken,
  getInstanceToken,
  hasInstanceTokenBridge,
  withInstanceTokenQuery,
} from "@/lib/instance-token";

export type HubChannel =
  | "browser"
  | "watch"
  | "subagentPermissions"
  | "subagents"
  | "todos";

export type HubEventPayloadHandler = (ev: MessageEvent<string>) => void;
export type HubStatusHandler = (connected: boolean) => void;

export interface SubagentHubListener {
  onSnapshot?: (subagents: Subagent[]) => void;
  onUpdate?: (subagents: Subagent[]) => void;
  onPartial?: (sessionId: string, partial: SubagentPartial | null) => void;
  onWake?: (payload: { delivered?: boolean }) => void;
  onStatus?: (connected: boolean) => void;
}

export interface TodoHubItem {
  id: string;
  content: string;
  status: string;
  priority: string;
}

export interface TodoHubListener {
  onSnapshot?: (todos: TodoHubItem[]) => void;
  onUpdate?: (todos: TodoHubItem[]) => void;
  onError?: () => void;
  onStatus?: (connected: boolean) => void;
}

const OPEN_WATCHDOG_MS = 8_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const MAX_CONVERSATION_IDS = 5;
const SWITCH_RECONCILE_DELAY_MS = 50;

interface HubState {
  source: EventSource | null;
  currentUrl: string | null;
  reconcileQueued: boolean;
  reconcileTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  watchdogTimer: ReturnType<typeof setTimeout> | null;
  backoffMs: number;
  lifecycleBound: boolean;
  /** Monotonic generation so a token await that resolves after a close/switch is dropped. */
  connectSeq: number;
  browserListeners: Map<HubEventPayloadHandler, number>;
  browserStatusListeners: Map<HubStatusHandler, number>;
  watchListeners: Map<HubEventPayloadHandler, number>;
  watchStatusListeners: Map<HubStatusHandler, number>;
  subagentPermissionListeners: Set<(ev: MessageEvent<string>) => void>;
  subagentListeners: Map<string, Set<SubagentHubListener>>;
  todoListeners: Map<string, Set<TodoHubListener>>;
}

const state: HubState = {
  source: null,
  currentUrl: null,
  reconcileQueued: false,
  reconcileTimer: null,
  reconnectTimer: null,
  watchdogTimer: null,
  backoffMs: RECONNECT_BASE_MS,
  lifecycleBound: false,
  connectSeq: 0,
  browserListeners: new Map(),
  browserStatusListeners: new Map(),
  watchListeners: new Map(),
  watchStatusListeners: new Map(),
  subagentPermissionListeners: new Set(),
  subagentListeners: new Map(),
  todoListeners: new Map(),
};

function clearTimers(): void {
  if (state.reconcileTimer) {
    clearTimeout(state.reconcileTimer);
    state.reconcileTimer = null;
  }
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.watchdogTimer) {
    clearTimeout(state.watchdogTimer);
    state.watchdogTimer = null;
  }
}

function ensureLifecycleListeners(): void {
  if (state.lifecycleBound || typeof window === "undefined") return;
  state.lifecycleBound = true;
  const wakeReconnect = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (isHubConnected() || !computeDesiredUrl()) return;
    if (state.source && state.source.readyState === EventSource.CONNECTING) return;
    state.backoffMs = RECONNECT_BASE_MS;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    reconcileNow();
  };
  if (typeof window.addEventListener === "function") {
    window.addEventListener("online", wakeReconnect);
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", wakeReconnect);
  }
}

function closeSource(): void {
  state.connectSeq += 1;
  if (!state.source) return;
  try {
    state.source.onopen = null;
    state.source.onerror = null;
    state.source.close();
  } catch {
    /* ignore */
  }
  state.source = null;
  state.currentUrl = null;
}

function computeDesiredUrl(): string | null {
  const channels: HubChannel[] = [];
  if (state.browserListeners.size > 0 || state.browserStatusListeners.size > 0) {
    channels.push("browser");
  }
  if (state.watchListeners.size > 0 || state.watchStatusListeners.size > 0) {
    channels.push("watch");
  }
  if (state.subagentPermissionListeners.size > 0) {
    channels.push("subagentPermissions");
  }
  if (state.subagentListeners.size > 0) {
    channels.push("subagents");
  }
  if (state.todoListeners.size > 0) {
    channels.push("todos");
  }
  if (channels.length === 0) return null;

  const convIds = new Set<string>();
  for (const id of state.subagentListeners.keys()) {
    convIds.add(id);
    if (convIds.size >= MAX_CONVERSATION_IDS) break;
  }
  if (convIds.size < MAX_CONVERSATION_IDS) {
    for (const id of state.todoListeners.keys()) {
      convIds.add(id);
      if (convIds.size >= MAX_CONVERSATION_IDS) break;
    }
  }

  const params = new URLSearchParams();
  params.set("channels", channels.join(","));
  if (convIds.size > 0) {
    params.set("conversationIds", [...convIds].join(","));
  }
  return `/api/events?${params.toString()}`;
}

function notifyAllStatus(connected: boolean): void {
  for (const cb of [...state.browserStatusListeners.keys()]) {
    try { cb(connected); } catch {}
  }
  for (const cb of [...state.watchStatusListeners.keys()]) {
    try { cb(connected); } catch {}
  }
  for (const set of state.subagentListeners.values()) {
    for (const sub of [...set]) {
      try { sub.onStatus?.(connected); } catch {}
    }
  }
  for (const set of state.todoListeners.values()) {
    for (const sub of [...set]) {
      if (!connected) {
        try { sub.onError?.(); } catch {}
      }
      try { sub.onStatus?.(connected); } catch {}
    }
  }
}

function scheduleReconnect(): void {
  if (state.reconnectTimer) return;
  if (!computeDesiredUrl()) return;
  const jitter = 0.8 + Math.random() * 0.4;
  const delay = Math.round(state.backoffMs * jitter);
  state.backoffMs = Math.min(state.backoffMs * 2, RECONNECT_MAX_MS);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    reconcileNow();
  }, delay);
}

function openEventSource(url: string): EventSource {
  try {
    return new EventSource(url, { withCredentials: true });
  } catch {
    return new EventSource(url);
  }
}

function connect(url: string): void {
  if (typeof window === "undefined" || typeof EventSource === "undefined") {
    return;
  }
  ensureLifecycleListeners();
  closeSource();
  clearTimers();

  const seq = state.connectSeq;
  const openWithToken = (token: string | null) => {
    if (state.connectSeq !== seq) return;
    // EventSource cannot set custom headers, so the desktop instance token
    // rides as a query param here. No-op outside desktop where no token exists.
    // `currentUrl` stores the raw desired URL so reconcile identity checks and
    // getActiveHubUrl() never echo the secret.
    const authedUrl = withInstanceTokenQuery(url, token);
    openEventSourceWith(authedUrl, url);
  };

  const cached = getCachedInstanceToken();
  if (cached || !hasInstanceTokenBridge()) {
    // Outside desktop, or token already resolved at boot: connect synchronously.
    openWithToken(cached);
    return;
  }
  // Desktop boot race: resolve the token before opening so the first stream
  // doesn't 401 and wait for the 8s watchdog to retry.
  void getInstanceToken().then(openWithToken);
}

function openEventSourceWith(authedUrl: string, rawUrl: string): void {
  let source: EventSource;
  try {
    source = openEventSource(authedUrl);
  } catch {
    notifyAllStatus(false);
    scheduleReconnect();
    return;
  }
  state.source = source;
  state.currentUrl = rawUrl;

  state.watchdogTimer = setTimeout(() => {
    state.watchdogTimer = null;
    if (state.source === source && source.readyState !== EventSource.OPEN) {
      closeSource();
      notifyAllStatus(false);
      scheduleReconnect();
    }
  }, OPEN_WATCHDOG_MS);

  source.onopen = () => {
    if (state.source !== source) return;
    state.backoffMs = RECONNECT_BASE_MS;
    if (state.watchdogTimer) {
      clearTimeout(state.watchdogTimer);
      state.watchdogTimer = null;
    }
    notifyAllStatus(true);
  };

  source.addEventListener("browser", (ev: MessageEvent<string>) => {
    for (const listener of [...state.browserListeners.keys()]) {
      try { listener(ev); } catch {}
    }
  });

  source.addEventListener("watch", (ev: MessageEvent<string>) => {
    for (const listener of [...state.watchListeners.keys()]) {
      try { listener(ev); } catch {}
    }
  });

  source.addEventListener("subagent_permission", (ev: MessageEvent<string>) => {
    for (const listener of [...state.subagentPermissionListeners]) {
      try { listener(ev); } catch {}
    }
  });

  source.addEventListener("subagents_snapshot", (ev: MessageEvent<string>) => {
    try {
      const parsed = JSON.parse(ev.data) as { conversationId?: string; subagents?: Subagent[] };
      if (!parsed.conversationId || !Array.isArray(parsed.subagents)) return;
      const set = state.subagentListeners.get(parsed.conversationId);
      if (!set) return;
      for (const sub of [...set]) {
        try { sub.onSnapshot?.(parsed.subagents); } catch {}
      }
    } catch {}
  });

  source.addEventListener("subagents_update", (ev: MessageEvent<string>) => {
    try {
      const parsed = JSON.parse(ev.data) as { conversationId?: string; subagents?: Subagent[] };
      if (!parsed.conversationId || !Array.isArray(parsed.subagents)) return;
      const set = state.subagentListeners.get(parsed.conversationId);
      if (!set) return;
      for (const sub of [...set]) {
        try { sub.onUpdate?.(parsed.subagents); } catch {}
      }
    } catch {}
  });

  source.addEventListener("subagents_partial", (ev: MessageEvent<string>) => {
    try {
      const parsed = JSON.parse(ev.data) as {
        conversationId?: string;
        sessionId?: string;
        partial?: SubagentPartial | null;
      };
      if (!parsed.conversationId || typeof parsed.sessionId !== "string" || !parsed.sessionId) return;
      const set = state.subagentListeners.get(parsed.conversationId);
      if (!set) return;
      for (const sub of [...set]) {
        try { sub.onPartial?.(parsed.sessionId, parsed.partial ?? null); } catch {}
      }
    } catch {}
  });

  source.addEventListener("subagents_wake", (ev: MessageEvent<string>) => {
    try {
      const parsed = JSON.parse(ev.data) as { conversationId?: string; delivered?: boolean };
      if (!parsed.conversationId) return;
      const set = state.subagentListeners.get(parsed.conversationId);
      if (!set) return;
      for (const sub of [...set]) {
        try { sub.onWake?.({ delivered: parsed.delivered ?? true }); } catch {}
      }
    } catch {}
  });

  source.addEventListener("todos_snapshot", (ev: MessageEvent<string>) => {
    try {
      const parsed = JSON.parse(ev.data) as { conversationId?: string; todos?: TodoHubItem[] };
      if (!parsed.conversationId || !Array.isArray(parsed.todos)) return;
      const set = state.todoListeners.get(parsed.conversationId);
      if (!set) return;
      for (const sub of [...set]) {
        try { sub.onSnapshot?.(parsed.todos); } catch {}
      }
    } catch {}
  });

  source.addEventListener("todos_update", (ev: MessageEvent<string>) => {
    try {
      const parsed = JSON.parse(ev.data) as { conversationId?: string; todos?: TodoHubItem[] };
      if (!parsed.conversationId || !Array.isArray(parsed.todos)) return;
      const set = state.todoListeners.get(parsed.conversationId);
      if (!set) return;
      for (const sub of [...set]) {
        try { sub.onUpdate?.(parsed.todos); } catch {}
      }
    } catch {}
  });

  source.onerror = () => {
    if (state.source !== source) return;
    clearTimers();
    closeSource();
    notifyAllStatus(false);
    scheduleReconnect();
  };
}

function reconcileNow(): void {
  const desired = computeDesiredUrl();
  if (!desired) {
    clearTimers();
    closeSource();
    state.backoffMs = RECONNECT_BASE_MS;
    return;
  }
  if (state.currentUrl === desired && (state.source || state.reconnectTimer)) {
    return;
  }
  state.backoffMs = RECONNECT_BASE_MS;
  connect(desired);
}

function scheduleReconcile(): void {
  if (state.reconcileQueued) return;
  state.reconcileQueued = true;
  queueMicrotask(() => {
    state.reconcileQueued = false;
    const desired = computeDesiredUrl();
    if (!desired || !state.source || state.currentUrl === desired) {
      if (state.reconcileTimer) {
        clearTimeout(state.reconcileTimer);
        state.reconcileTimer = null;
      }
      reconcileNow();
      return;
    }
    // Coalesce rapid channel/conversation switches while already connected so
    // we avoid tearing down and reopening the SSE stream multiple times.
    if (state.reconcileTimer) clearTimeout(state.reconcileTimer);
    state.reconcileTimer = setTimeout(() => {
      state.reconcileTimer = null;
      reconcileNow();
    }, SWITCH_RECONCILE_DELAY_MS);
  });
}

function addRef<K>(map: Map<K, number>, key: K): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function removeRef<K>(map: Map<K, number>, key: K): void {
  const count = map.get(key);
  if (!count) return;
  if (count === 1) map.delete(key);
  else map.set(key, count - 1);
}

export function isHubConnected(): boolean {
  return Boolean(state.source && typeof EventSource !== "undefined" && state.source.readyState === EventSource.OPEN);
}

export function getActiveHubUrl(): string | null {
  return state.currentUrl;
}

export function subscribeHubBrowser(
  onEvent: HubEventPayloadHandler,
  onStatus?: HubStatusHandler,
): () => void {
  addRef(state.browserListeners, onEvent);
  if (onStatus) addRef(state.browserStatusListeners, onStatus);
  if (isHubConnected()) onStatus?.(true);
  scheduleReconcile();

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    removeRef(state.browserListeners, onEvent);
    if (onStatus) removeRef(state.browserStatusListeners, onStatus);
    scheduleReconcile();
  };
}

export function subscribeHubWatch(
  onEvent: HubEventPayloadHandler,
  onStatus?: HubStatusHandler,
): () => void {
  addRef(state.watchListeners, onEvent);
  if (onStatus) addRef(state.watchStatusListeners, onStatus);
  if (isHubConnected()) onStatus?.(true);
  scheduleReconcile();

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    removeRef(state.watchListeners, onEvent);
    if (onStatus) removeRef(state.watchStatusListeners, onStatus);
    scheduleReconcile();
  };
}

export function subscribeHubSubagentPermissions(
  onEvent: (ev: MessageEvent<string>) => void,
): () => void {
  state.subagentPermissionListeners.add(onEvent);
  scheduleReconcile();

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    state.subagentPermissionListeners.delete(onEvent);
    scheduleReconcile();
  };
}

export function subscribeHubSubagents(
  conversationId: string,
  listener: SubagentHubListener,
): () => void {
  if (!conversationId) return () => {};
  let set = state.subagentListeners.get(conversationId);
  if (!set) {
    set = new Set();
    state.subagentListeners.set(conversationId, set);
  }
  set.add(listener);
  if (isHubConnected()) listener.onStatus?.(true);
  scheduleReconcile();

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    const current = state.subagentListeners.get(conversationId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      state.subagentListeners.delete(conversationId);
    }
    scheduleReconcile();
  };
}

export function subscribeHubTodos(
  conversationId: string,
  listener: TodoHubListener,
): () => void {
  if (!conversationId) return () => {};
  let set = state.todoListeners.get(conversationId);
  if (!set) {
    set = new Set();
    state.todoListeners.set(conversationId, set);
  }
  set.add(listener);
  if (isHubConnected()) listener.onStatus?.(true);
  scheduleReconcile();

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    const current = state.todoListeners.get(conversationId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      state.todoListeners.delete(conversationId);
    }
    scheduleReconcile();
  };
}
