"use client";

import { useSyncExternalStore } from "react";
import {
  getCachedInstanceToken,
  subscribeInstanceToken,
} from "@/lib/instance-token";

const getServerToken = () => null;

/**
 * Reactive view of the cached desktop instance token. Components that render
 * browser-native `/api/` URLs re-render once the boot IPC resolves so a
 * first-paint link or `<img>` cannot stay permanently tokenless.
 */
export function useInstanceToken(): string | null {
  return useSyncExternalStore(
    subscribeInstanceToken,
    getCachedInstanceToken,
    getServerToken,
  );
}
