import { db } from "@/lib/db";
import { audit } from "@/app/api/_lib/helpers";
import { clearBrowserUseSessionForUser } from "@/lib/ai/subagent-permissions";
import {
  DEFAULT_PERMISSIONS,
  PERMISSION_ACTIONS,
  ARCHITECT_DENIED_ACTIONS,
  evaluatePermission,
  evaluateOutsideWorkspaceCommand,
  isDurableAlwaysAllowAction,
  isReadOnlyAction,
  actionForTool,
  type PermissionAction,
  type PermissionMode,
  type PermissionRule,
  type PermissionsConfig,
} from "@/lib/permissions-core";

/**
 * Permissions engine gating agent actions (allow/ask/deny) stored per-user in the `__permissions__` plugin row.
 * Core classification logic is imported and re-exported from `@/lib/permissions-core`.
 */

export * from "@/lib/permissions-core";

export const PERMISSIONS_PLUGIN_NAME = "__permissions__";

/** Persisted config version — bump when the rule set semantics change. */
const CONFIG_VERSION = 4;

const LEGACY_BROWSER_ACTIONS: ReadonlySet<string> = new Set([
  "browser.read",
  "browser.open",
  "browser.click",
  "browser.type",
]);

const MODE_STRICTNESS: Record<PermissionMode, number> = {
  allow: 1,
  ask: 2,
  deny: 3,
};

function isValidMode(mode: unknown): mode is PermissionMode {
  return typeof mode === "string" && KNOWN_PERMISSION_MODES.has(mode as PermissionMode);
}

/**
 * Normalize a permissions config: clamps to known actions/modes, migrates legacy
 * granular browser rules (`browser.read`, `browser.open`, `browser.click`, `browser.type`)
 * into unified `"browser.use"` (keeping strictest explicit mode unless `"browser.use"` is
 * already set), and deduplicates by action (first wins).
 */
export function normalizePermissionsConfig(
  config: Partial<PermissionsConfig> | null | undefined,
): PermissionsConfig {
  const rawRules = Array.isArray(config?.rules) ? config.rules : [];

  let hasExplicitBrowserUse = false;
  let strictestLegacyBrowserMode: PermissionMode | null = null;
  for (const r of rawRules) {
    if (!r || typeof r !== "object") continue;
    const rawAction = (r as { action?: unknown }).action;
    const rawMode = (r as { mode?: unknown }).mode;
    if (!isValidMode(rawMode)) continue;
    if (rawAction === "browser.use") {
      hasExplicitBrowserUse = true;
    } else if (typeof rawAction === "string" && LEGACY_BROWSER_ACTIONS.has(rawAction)) {
      if (
        strictestLegacyBrowserMode === null ||
        MODE_STRICTNESS[rawMode] > MODE_STRICTNESS[strictestLegacyBrowserMode]
      ) {
        strictestLegacyBrowserMode = rawMode;
      }
    }
  }

  const seen = new Set<PermissionAction>();
  const rules: PermissionRule[] = [];
  for (const r of rawRules) {
    if (!r || typeof r !== "object") continue;
    const rawAction = (r as { action?: unknown }).action;
    const rawMode = (r as { mode?: unknown }).mode;
    if (!isValidMode(rawMode) || typeof rawAction !== "string") continue;

    if (LEGACY_BROWSER_ACTIONS.has(rawAction)) {
      if (!hasExplicitBrowserUse && strictestLegacyBrowserMode && !seen.has("browser.use")) {
        seen.add("browser.use");
        rules.push({ action: "browser.use", mode: strictestLegacyBrowserMode });
      }
      continue;
    }

    const action = rawAction as PermissionAction;
    if (!KNOWN_PERMISSION_ACTIONS.has(action)) continue;
    if (seen.has(action)) continue;
    seen.add(action);
    rules.push({ action, mode: rawMode });
  }
  return {
    rules,
    autoAllowReadonly: Boolean(config?.autoAllowReadonly),
  };
}

export const KNOWN_PERMISSION_ACTIONS: ReadonlySet<PermissionAction> = new Set(PERMISSION_ACTIONS);

export const KNOWN_PERMISSION_MODES: ReadonlySet<PermissionMode> = new Set<PermissionMode>([
  "allow",
  "deny",
  "ask",
]);

/**
 * Load user permissions config from DB with fallback to defaults and automatic v3 migration.
 */
export async function getPermissions(
  userId: string,
  opts?: { skipMigrationPersist?: boolean },
): Promise<PermissionsConfig> {
  try {
    const row = await db.plugin.findFirst({
      where: { userId, name: PERMISSIONS_PLUGIN_NAME },
    });
    if (!row || !row.config) return { ...DEFAULT_PERMISSIONS };
    const parsed = JSON.parse(row.config) as Partial<PermissionsConfig> & { v?: number };

    // Migration: configs older than CONFIG_VERSION may carry legacy defaults,
    // read-only "allow" rules that shadow autoAllowReadonly (v < 3), or granular
    // browser.* rules (v < 4). Preserve custom user rules by placing them before
    // defaults (normalizePermissionsConfig keeps the first occurrence).
    if (parsed.v !== CONFIG_VERSION) {
      const parsedVersion = typeof parsed.v === "number" ? parsed.v : 0;
      const autoAllowReadonly =
        parsed.autoAllowReadonly ?? DEFAULT_PERMISSIONS.autoAllowReadonly;
      const rawRules = Array.isArray(parsed.rules) ? parsed.rules : [];
      const userRules = rawRules
        .filter((r): r is PermissionRule => Boolean(r && typeof r === "object"))
        .map((r) => {
          // The outside-workspace rule was INERT before v3, so an "allow"
          // stored back then never had any effect — downgrade it to "ask".
          if (
            parsedVersion < 3 &&
            (r.action as string) === "command.outside_workspace" &&
            r.mode === "allow"
          ) {
            return { action: r.action, mode: "ask" as PermissionMode };
          }
          return r;
        })
        .filter((r) => {
          // Drop v<3 read-only "allow" rules that shadow the auto-allow switch,
          // and drop legacy v<4 browser.read "allow" rules so read-only browser
          // access never silently upgrades into full mutating browser.use: "allow".
          if (parsedVersion < 4 && (r.action as string) === "browser.read" && r.mode === "allow") {
            return false;
          }
          if (
            parsedVersion < 3 &&
            autoAllowReadonly &&
            r.mode === "allow" &&
            isReadOnlyAction(r.action)
          ) {
            return false;
          }
          return true;
        });
      const migratedUser = normalizePermissionsConfig({
        rules: userRules,
        autoAllowReadonly,
      });
      const normalized = normalizePermissionsConfig({
        rules: [...migratedUser.rules, ...DEFAULT_PERMISSIONS.rules],
        autoAllowReadonly,
      });
      // Persist the migrated config through the per-user write queue unless
      // the caller is already inside a write task that will persist the config.
      if (!opts?.skipMigrationPersist) {
        try {
          await enqueueUserWrite(userId, async () => {
            const current = await db.plugin.findFirst({
              where: { userId, name: PERMISSIONS_PLUGIN_NAME },
            });
            if (current?.config) {
              try {
                const cur = JSON.parse(current.config);
                if (cur?.v === CONFIG_VERSION) return;
              } catch {
                /* parse failed, continue */
              }
            }
            await db.plugin.update({
              where: { id: row.id },
              data: { config: JSON.stringify({ ...normalized, v: CONFIG_VERSION }) },
            });
          });
        } catch {
          /* ignore persist errors */
        }
      }
      return normalized;
    }

    return normalizePermissionsConfig({
      rules: parsed.rules ?? DEFAULT_PERMISSIONS.rules,
      autoAllowReadonly: parsed.autoAllowReadonly ?? DEFAULT_PERMISSIONS.autoAllowReadonly,
    });
  } catch {
    return { ...DEFAULT_PERMISSIONS };
  }
}

/**
 * Serialize read-modify-write permission updates per user. Concurrent
 * always_allow resolutions would otherwise race and drop each other's rules.
 */
const userWriteQueues = new Map<string, Promise<unknown>>();

function enqueueUserWrite<T>(userId: string, task: () => Promise<T>): Promise<T> {
  const previous = userWriteQueues.get(userId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  userWriteQueues.set(userId, next);
  const cleanup = () => {
    if (userWriteQueues.get(userId) === next) userWriteQueues.delete(userId);
  };
  void next.then(cleanup, cleanup);
  return next;
}

/** Persist a user's permissions config. Never throws — returns normalized config. */
export function setPermissions(
  userId: string,
  config: PermissionsConfig,
): Promise<PermissionsConfig> {
  return enqueueUserWrite(userId, async () => {
    const normalized = await persistPermissions(userId, config);
    // Invalidate ephemeral allow-once browser.use grants so switching browser.use
    // back to "ask" or "deny" in Settings takes effect immediately in open chats.
    clearBrowserUseSessionForUser(userId);
    return normalized;
  });
}

async function persistPermissions(
  userId: string,
  config: PermissionsConfig,
): Promise<PermissionsConfig> {
  const normalized = normalizePermissionsConfig(config);
  const json = JSON.stringify({ ...normalized, v: CONFIG_VERSION });
  await db.plugin.upsert({
    where: { userId_name: { userId, name: PERMISSIONS_PLUGIN_NAME } },
    update: { config: json, type: "plugin" },
    create: {
      userId,
      name: PERMISSIONS_PLUGIN_NAME,
      description: "Permissions config (auto-managed)",
      type: "plugin",
      source: "system",
      enabled: true,
      config: json,
    },
  });
  try {
    await audit(userId, "permissions_update", json.slice(0, 2000));
  } catch {
    /* ignore audit failures */
  }
  return normalized;
}

/** Atomically add or replace a single rule (dedupe by action). */
export function upsertPermissionRule(
  userId: string,
  action: PermissionAction,
  mode: PermissionMode,
): Promise<PermissionsConfig> {
  return enqueueUserWrite(userId, async () => {
    const config = await getPermissions(userId, { skipMigrationPersist: true });
    const rules = config.rules.filter((r) => r.action !== action);
    rules.push({ action, mode });
    return persistPermissions(userId, { ...config, rules });
  });
}

/**
 * Evaluate tool permission with optional mode override. Hard-denies mutation actions
 * in architect mode and supports pre-loaded configs for batch screening efficiency.
 *
 * `actionOverride` replaces the action derived from the tool name — used for
 * actions that are not bound to a single tool (e.g. a `run_command` that
 * escapes the workspace is classified as `command.outside_workspace`).
 */
export async function evaluateToolPermission(
  userId: string,
  toolName: string,
  mode?: "agent" | "chat" | "architect",
  config?: PermissionsConfig,
  actionOverride?: PermissionAction | null,
): Promise<PermissionMode> {
  const action = actionOverride ?? actionForTool(toolName);
  if (!action) {
    if (mode === "architect") return "deny";
    return "ask";
  }

  if (mode === "architect") {
    if (toolName === "create_artifact") {
      const resolved = config ?? (await getPermissions(userId));
      return evaluatePermission(resolved, "file.write");
    }
    if (ARCHITECT_DENIED_ACTIONS.has(action)) {
      return "deny";
    }
  }

  const resolved = config ?? (await getPermissions(userId));
  if (action === "command.outside_workspace") {
    return evaluateOutsideWorkspaceCommand(resolved);
  }
  return evaluatePermission(resolved, action);
}

/**
 * Apply an "always allow" decision to an in-memory permission snapshot.
 *
 * The executors use this so a later call of the same action skips the prompt
 * without depending on the database write of the pending-approval endpoint
 * having landed first.
 */
export function applyAlwaysAllowToConfig(
  config: PermissionsConfig,
  action: PermissionAction | null,
): PermissionsConfig {
  if (!isDurableAlwaysAllowAction(action)) return config;
  const rules = config.rules.filter((r) => r.action !== action);
  rules.push({ action, mode: "allow" });
  return { ...config, rules };
}
