"use client";

import { subscribeHubBrowser } from "@/lib/events-hub";

export type BrowserEventHandler = (evt: MessageEvent<string>) => void;
export type BrowserConnectionStatusHandler = (connected: boolean) => void;

/**
 * Subscribe to browser session, download, cursor, activity, and console events
 * over the shared multiplexed `/api/events` SSE hub.
 */
export function subscribeBrowserEvents(
  onEvent: BrowserEventHandler,
  onStatus?: BrowserConnectionStatusHandler,
): () => void {
  return subscribeHubBrowser(onEvent, onStatus);
}
