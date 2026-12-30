"use client";

import { invoke } from "@tauri-apps/api/core";
import { apiGet, apiPost } from "@/lib/api-client";
import { isTauri } from "@/lib/tauri";
import type {
  ComputerAction,
  ComputerActionResult,
  ComputerCapabilities,
  ComputerFrame,
  ComputerSessionMode,
  ComputerSessionSnapshot,
  ComputerWindowInfo,
} from "@/lib/computer-use-types";

export type {
  ComputerAction,
  ComputerActionResult,
  ComputerCapabilities,
  ComputerFrame,
  ComputerSessionMode,
  ComputerSessionPhase,
  ComputerSessionSnapshot,
  ComputerUiElement,
  ComputerWindowInfo,
  ComputerCoordSpace,
  ScreenRect,
} from "@/lib/computer-use-types";

interface HostGetResponse {
  capabilities: ComputerCapabilities;
  session: ComputerSessionSnapshot;
  windows: ComputerWindowInfo[];
}

export async function getComputerCapabilities(): Promise<ComputerCapabilities | null> {
  if (isTauri()) {
    return invoke<ComputerCapabilities>("computer_get_capabilities");
  }
  const data = await apiGet<HostGetResponse>("/api/computer");
  return data.capabilities;
}

/**
 * Read the authoritative session state from the backend (`/api/computer`),
 * which is shared with agent `computer_observe` / `computer_action` tool calls
 * in both web and Tauri desktop modes.
 */
export async function getComputerSession(): Promise<ComputerSessionSnapshot | null> {
  const data = await apiGet<HostGetResponse>("/api/computer");
  return data.session;
}

export async function startComputerSession(
  mode: ComputerSessionMode,
): Promise<ComputerSessionSnapshot> {
  const data = await apiPost<{ session: ComputerSessionSnapshot }>("/api/computer", {
    op: "start",
    mode,
  });
  if (isTauri()) {
    void invoke("computer_start_session", { mode }).catch(() => {});
  }
  return data.session;
}

export async function pauseComputerSession(
  reason?: string,
): Promise<ComputerSessionSnapshot> {
  const data = await apiPost<{ session: ComputerSessionSnapshot }>("/api/computer", {
    op: "pause",
    reason,
  });
  if (isTauri()) {
    void invoke("computer_pause_session", { reason }).catch(() => {});
  }
  return data.session;
}

export async function stopComputerSession(): Promise<ComputerSessionSnapshot> {
  const data = await apiPost<{ session: ComputerSessionSnapshot }>("/api/computer", {
    op: "stop",
  });
  if (isTauri()) {
    void invoke("computer_stop_session").catch(() => {});
  }
  return data.session;
}

export async function listComputerWindows(): Promise<ComputerWindowInfo[]> {
  if (isTauri()) {
    return invoke<ComputerWindowInfo[]>("computer_list_windows");
  }
  const data = await apiGet<HostGetResponse>("/api/computer?windows=1");
  return data.windows ?? [];
}

export async function captureComputerFrame(maxWidth = 1024): Promise<ComputerFrame> {
  if (isTauri()) {
    return invoke<ComputerFrame>("computer_capture_frame", { maxWidth });
  }
  const data = await apiPost<{ frame: ComputerFrame }>("/api/computer", {
    op: "capture",
    maxWidth,
  });
  return data.frame;
}

export async function executeComputerAction(
  action: ComputerAction,
): Promise<ComputerActionResult> {
  if (isTauri()) {
    return invoke<ComputerActionResult>("computer_execute_action", { action });
  }
  return apiPost<ComputerActionResult>("/api/computer", {
    op: "action",
    action,
  });
}

export async function openComputerFloatingBar(): Promise<void> {
  if (isTauri()) {
    await invoke("computer_open_floating_bar");
    return;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("hermos:computer-floating-bar", { detail: { open: true } }));
  }
}

export async function resizeComputerFloatingBar(height: number, width?: number): Promise<void> {
  if (!isTauri()) return;
  const clampedHeight = Math.max(68, Math.min(460, Math.round(height)));
  const clampedWidth =
    width !== undefined ? Math.max(64, Math.min(440, Math.round(width))) : undefined;
  await invoke("computer_resize_floating_bar", {
    height: clampedHeight,
    ...(clampedWidth !== undefined ? { width: clampedWidth } : {}),
  }).catch(() => {});
}

export async function restoreComputerMainWindow(): Promise<void> {
  if (isTauri()) {
    await invoke("computer_restore_main");
    return;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("hermos:computer-floating-bar", { detail: { open: false } }));
  }
}

export async function sendComputerMiniPrompt(text: string): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) return;
  if (isTauri()) {
    await invoke("computer_send_mini_prompt", { text: trimmed });
    return;
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("hermos:computer-mini-prompt", { detail: { text: trimmed } }));
  }
}
