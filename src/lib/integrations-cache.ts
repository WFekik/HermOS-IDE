/**
 * Global per-user integration revision counter for live hot-reload.
 * Anchored on `globalThis` so route handlers and long-running agent/subagent
 * loops share the exact same revision state across Next.js module reloads.
 */

const globalForIntegrations = globalThis as unknown as {
  __hermosIntegrationsVersions?: Map<string, number>;
};

function getVersionMap(): Map<string, number> {
  if (!globalForIntegrations.__hermosIntegrationsVersions) {
    globalForIntegrations.__hermosIntegrationsVersions = new Map<string, number>();
  }
  return globalForIntegrations.__hermosIntegrationsVersions;
}

/** Returns the current monotonic integration revision for `userId` (starts at 0). */
export function getIntegrationsVersion(userId: string): number {
  if (!userId) return 0;
  const map = getVersionMap();
  return (map.get(userId) ?? 0) + (map.get("*") ?? 0);
}

/**
 * Increments the integration revision for `userId` (or `"*"` for global/system changes)
 * and returns the updated version number.
 */
export function bumpIntegrationsVersion(userId = "*"): number {
  const map = getVersionMap();
  const key = userId || "*";
  const next = (map.get(key) ?? 0) + 1;
  map.set(key, next);
  return key === "*" ? next : getIntegrationsVersion(key);
}

/** Test-only reset helper. */
export function resetIntegrationsVersionsForTest(): void {
  getVersionMap().clear();
}
