import { toast } from 'sonner';
import { getAppVersion, isNewerVersion } from '@/lib/version';
import { fetchWithInstanceToken } from '@/lib/instance-token';
import {
  t as translate,
  SUPPORTED_LANGUAGE_CODES,
  LANGUAGE_STORAGE_KEY,
  type SupportedLanguage,
} from '@/lib/i18n';
import {
  MSSTORE_PDP_URI,
  MSSTORE_UPDATES_URI,
  MSSTORE_URL,
} from '@/lib/store-links';

/** Synchronous translator for this non-React module (toasts). Reads the
 * stored UI language; unknown/missing locale chunks fall back to English
 * per-key inside `t()`, so this never throws and never blocks. */
function tx(key: string, params?: Record<string, string | number>): string {
  let lang: SupportedLanguage = "en";
  try {
    const raw =
      typeof window !== "undefined" ? window.localStorage.getItem(LANGUAGE_STORAGE_KEY) : null;
    if (raw && (SUPPORTED_LANGUAGE_CODES as readonly string[]).includes(raw)) {
      lang = raw as SupportedLanguage;
    }
  } catch {
    /* storage unavailable — English fallback */
  }
  try {
    return translate(key, lang, params);
  } catch {
    return key;
  }
}

/** Progress/stage hooks for the persistent titlebar update button. When
 * `quiet` is true the updater stays silent (no toasts) and the caller owns
 * all UI via the callbacks + update-store. Defaults preserve the legacy
 * toast behavior for the settings-dialog manual path. */
export interface UpdateProgressOpts {
  quiet?: boolean;
  onProgress?: (downloadedBytes: number, totalBytes: number) => void;
  onStage?: (stage: "downloading" | "installing") => void;
}

/**
 * Typed result of an update check so the UI can surface findings cleanly.
 */
export type UpdateCheckResult =
  | { status: 'up-to-date'; currentVersion: string }
  | {
      status: 'available';
      currentVersion: string;
      latestVersion: string;
      releaseName?: string;
      releaseNotes?: string;
      releaseUrl?: string;
      source?: 'github' | 'msstore';
    }
  | { status: 'downloaded'; version: string }
  | { status: 'error'; message: string };

export function isTauriDesktop(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const RELEASE_REPO = "https://github.com/WFekik/HermOS-IDE";

/** Windows is distributed exclusively through the Microsoft Store; updates are
 * delivered by the Store client, not the Tauri updater (no Windows updater
 * artifacts are published anymore). Also the migration target for legacy
 * NSIS/MSI installs. */
export { MSSTORE_PDP_URI, MSSTORE_UPDATES_URI, MSSTORE_URL };

export type InstallChannel = "msix" | "nsis" | "msi" | "macos" | "linux" | "unknown";

const INSTALL_CHANNELS: ReadonlySet<string> = new Set([
  "msix",
  "nsis",
  "msi",
  "macos",
  "linux",
  "unknown",
]);

let cachedInstallChannel: InstallChannel | null = null;

/** Test-only helper to clear the cached install channel between test cases. */
export function __resetInstallChannelCacheForTests(): void {
  cachedInstallChannel = null;
}

/** True when running as a Windows desktop app where MSIX *could* be installed.
 * Prefer `getInstallChannel()` for routing updates so NSIS/MSI stay strictly on
 * GitHub Releases and only MSIX routes to the Microsoft Store. */
export function isStoreDistributed(): boolean {
  return (
    isTauriDesktop() &&
    typeof navigator !== "undefined" &&
    /windows/i.test(navigator.userAgent)
  );
}

/** True when the Windows desktop app is running with MSIX package identity
 * (Microsoft Store install), false for unpackaged NSIS/MSI installs, and null
 * when the probe failed (old backend, IPC hiccup). */
export async function isMsixPackage(): Promise<boolean | null> {
  if (!isStoreDistributed()) return false;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const res = await invoke<unknown>("is_msix_package");
    return typeof res === "boolean" ? res : null;
  } catch {
    return null;
  }
}

/** Resolves the exact distribution channel of this desktop build:
 * - `"msix"`: Microsoft Store package (updates strictly via Store)
 * - `"nsis"` / `"msi"`: Windows direct installers (updates strictly via GitHub Releases)
 * - `"macos"` / `"linux"`: direct desktop bundles (updates strictly via GitHub Releases)
 * - `"unknown"`: web/dev or inconclusive IPC probe (fails safe). */
export async function getInstallChannel(): Promise<InstallChannel> {
  if (!isTauriDesktop()) return "unknown";
  if (cachedInstallChannel && cachedInstallChannel !== "unknown") {
    return cachedInstallChannel;
  }
  if (!isStoreDistributed()) {
    const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
    const inferred: InstallChannel = /mac/i.test(ua) ? "macos" : /linux/i.test(ua) ? "linux" : "unknown";
    if (inferred !== "unknown") cachedInstallChannel = inferred;
    return inferred;
  }
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const raw = await invoke<unknown>("get_install_channel");
    if (typeof raw === "string" && INSTALL_CHANNELS.has(raw)) {
      const channel = raw as InstallChannel;
      if (channel !== "unknown") cachedInstallChannel = channel;
      return channel;
    }
  } catch {
    /* Older backend without get_install_channel — fall back to is_msix_package */
  }
  const msix = await isMsixPackage();
  if (msix === true) {
    cachedInstallChannel = "msix";
    return "msix";
  }
  return "unknown";
}

export type StoreCheckStatus = "available" | "up-to-date" | "not-packaged" | "unavailable";

export interface StoreCheckResult {
  status: StoreCheckStatus;
  version?: string;
  mandatory?: boolean;
  message?: string;
}

const STORE_CHECK_STATUSES: ReadonlySet<string> = new Set([
  "available",
  "up-to-date",
  "not-packaged",
  "unavailable",
]);

function parseStoreCheckResult(value: unknown): StoreCheckResult | null {
  if (!value || typeof value !== "object") return null;
  const record = value as {
    status?: unknown;
    version?: unknown;
    mandatory?: unknown;
    message?: unknown;
  };
  if (typeof record.status !== "string" || !STORE_CHECK_STATUSES.has(record.status)) {
    return null;
  }
  return {
    status: record.status as StoreCheckStatus,
    version: typeof record.version === "string" ? record.version : undefined,
    mandatory: typeof record.mandatory === "boolean" ? record.mandatory : undefined,
    message: typeof record.message === "string" ? record.message : undefined,
  };
}

/** Query the official `Windows.Services.Store.StoreContext` API on MSIX builds. */
export async function checkMicrosoftStoreUpdateNative(): Promise<StoreCheckResult> {
  if (!isStoreDistributed()) return { status: "not-packaged" };
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const raw = await withTimeout(invoke<unknown>("check_msstore_update"), 18000);
    return parseStoreCheckResult(raw) ?? { status: "unavailable", message: "Malformed Store check response" };
  } catch (error) {
    return {
      status: "unavailable",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export const MSSTORE_UPDATE_FAILED_EVENT = "msstore-update-failed";
/** Emitted once the Store finished downloading/staging the package: the only
 * remaining action is restarting the app. */
export const MSSTORE_UPDATE_READY_EVENT = "msstore-update-ready";

export type StoreUpdateStartStatus =
  | "started"
  | "no-update"
  | "not-packaged"
  | "unavailable";

export interface StoreUpdateStartResult {
  status: StoreUpdateStartStatus;
  message?: string;
}

const STORE_UPDATE_STATUSES: ReadonlySet<string> = new Set([
  "started",
  "no-update",
  "not-packaged",
  "unavailable",
]);

function parseStoreUpdateResult(value: unknown): StoreUpdateStartResult | null {
  if (!value || typeof value !== "object") return null;
  const record = value as { status?: unknown; message?: unknown };
  if (typeof record.status !== "string" || !STORE_UPDATE_STATUSES.has(record.status)) {
    return null;
  }
  return {
    status: record.status as StoreUpdateStartStatus,
    message: typeof record.message === "string" ? record.message : undefined,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Microsoft Store request timed out")),
      timeoutMs,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Ask the packaged app to hand the update to Microsoft Store. StoreContext
 * performs a real update check and queues download/install, instead of only
 * opening a product page that says "Installed". Transient failures are
 * retried; `unavailable` lets the caller fall back to the Store updates page.
 */
export async function startMicrosoftStoreUpdate(): Promise<StoreUpdateStartResult> {
  if (!isStoreDistributed()) return { status: "not-packaged" };

  const MAX_ATTEMPTS = 3;
  let lastMessage = "";
  let invoke: typeof import("@tauri-apps/api/core").invoke;
  try {
    ({ invoke } = await import("@tauri-apps/api/core"));
  } catch (error) {
    return {
      status: "unavailable",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const raw = await withTimeout(invoke<unknown>("start_msstore_update"), 24000);
      const result = parseStoreUpdateResult(raw);
      if (result && (result.status !== "unavailable" || attempt === MAX_ATTEMPTS)) {
        return result;
      }
      lastMessage = result?.message ?? "Malformed Microsoft Store update response";
    } catch (error) {
      lastMessage = error instanceof Error ? error.message : String(error);
    }
    if (attempt < MAX_ATTEMPTS) await sleep(600 * attempt);
  }

  return { status: "unavailable", message: lastMessage || undefined };
}

/** Open the Microsoft Store via the native ms-windows-store:// protocol first,
 * falling back to the HTTPS web listing if unavailable. `updates` targets the
 * Downloads & updates page, which immediately re-checks installed apps. */
export async function openMicrosoftStorePage(
  target: "product" | "updates" = "product",
): Promise<boolean> {
  const nativeUri = target === "updates" ? MSSTORE_UPDATES_URI : MSSTORE_PDP_URI;
  try {
    const { openExternalUrl } = await import("@/lib/open-external");
    if (await openExternalUrl(nativeUri)) return true;
    return await openExternalUrl(MSSTORE_URL);
  } catch {
    return false;
  }
}

/** Manual-install fallback URL for a given version (used when auto-install can't finish). */
export function releaseTagUrl(version: string): string {
  const v = String(version || "").trim().replace(/^v/, "");
  return `${RELEASE_REPO}/releases/tag/v${v}`;
}

function openReleaseTag(version: string): void {
  const url = releaseTagUrl(version);
  import("@/lib/open-external").then(({ openExternalUrl }) => {
    void openExternalUrl(url);
  }).catch(() => {
    window.open(url, "_blank", "noopener");
  });
}

const PENDING_UPDATE_KEY = "hermos:pending-update";

export interface PendingUpdate {
  from: string;
  to: string;
  at: number;
}

/**
 * Persist an update across the install step. On Windows the updater plugin
 * terminates the process to run the installer, so code after `install()`
 * never runs there — this record is the only way to know on next boot
 * whether the install actually applied (verify-on-launch pattern).
 */
export function recordPendingUpdate(from: string, to: string): void {
  try {
    localStorage.setItem(PENDING_UPDATE_KEY, JSON.stringify({ from, to, at: Date.now() }));
  } catch {
    /* storage unavailable — boot check simply won't fire */
  }
}

export function readPendingUpdate(): PendingUpdate | null {
  try {
    const raw = localStorage.getItem(PENDING_UPDATE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<PendingUpdate>;
    if (typeof p.from === "string" && typeof p.to === "string" && p.from !== p.to) {
      return { from: p.from, to: p.to, at: typeof p.at === "number" ? p.at : 0 };
    }
  } catch {
    /* corrupted record — treat as none */
  }
  return null;
}

export function clearPendingUpdate(): void {
  try {
    localStorage.removeItem(PENDING_UPDATE_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Boot check: call once at startup. Returns the pending record when an update
 * was staged but we are STILL on the old version (install did not apply).
 * Clears the record once the new version is running. Returns null otherwise.
 */
export function consumeStaleUpdate(): PendingUpdate | null {
  const pending = readPendingUpdate();
  if (!pending) return null;
  let current = "";
  try {
    current = getAppVersion();
  } catch {
    return null;
  }
  const cleanCurrent = String(current || "").trim().replace(/^v/i, "");
  const cleanTo = String(pending.to || "").trim().replace(/^v/i, "");
  const cleanFrom = String(pending.from || "").trim().replace(/^v/i, "");

  if (cleanCurrent === cleanTo || isNewerVersion(cleanTo, cleanCurrent)) {
    clearPendingUpdate();
    return null;
  }
  if (cleanCurrent === cleanFrom) return pending;
  // Unknown version (dev/rollback) — drop the stale record.
  clearPendingUpdate();
  return null;
}

/** Best-effort stop of our own Node sidecar so the installer can replace install-dir files.
 *
 * The Rust side (`stop_node_sidecar`) now kills the process tree AND waits up
 * to ~5s for the OS to release file locks + CWD before returning. We still
 * sleep an extra beat here because on Windows the `_up_` staging move races
 * the last handle close — without it `install()` intermittently fails with
 * an `_up` / "file in use" lock error mid-update.
 */
async function stopSidecarForUpdate(): Promise<void> {
  if (!isTauriDesktop()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    // Retry the invoke itself: the WebView bridge can drop the first call
    // while the backend is busy serving the download.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await invoke("stop_node_sidecar");
        break;
      } catch (e) {
        if (attempt === 2) throw e;
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  } catch (e) {
    console.warn("[updater] stop_node_sidecar failed (continuing anyway):", e);
  }
  // Give Windows time to drop the install-dir locks (open server.js handles
  // + process CWD) before the installer moves `_up_` into place.
  await new Promise((r) => setTimeout(r, 2200));
}

/**
 * Marker for "the installer would be blocked by locked files": the probe
 * site already toasted quit-first guidance (or the quiet caller owns the UI
 * via e.message), so generic failure handlers must not pile a second
 * "install failed" toast on top. Thrown BEFORE install() ever spawns NSIS.
 */
export class InstallBlockedError extends Error {
  readonly files: string[];
  constructor(message: string, files: string[]) {
    super(message);
    this.name = "InstallBlockedError";
    this.files = files;
  }
}

/** Best-effort full quit so the user can run the installer over a clean
 * tree. Needs the `process:allow-exit` capability; without it the user
 * quits via the OS and nothing here throws. */
function quitAppNow(): void {
  import("@tauri-apps/plugin-process")
    .then(({ exit }) => exit(0))
    .catch(() => {
      /* capability missing — user quits via the OS */
    });
}

/**
 * Ask the backend which install-dir files NSIS must replace are still
 * locked for writing (running node.exe, memory-mapped *.node modules).
 * Re-probes up to 3x: a transient holder (AV scan, indexer) can clear in a
 * second, so only a lock that survives every attempt blocks the install.
 * Returns the locked paths, or null when the probe itself is unavailable
 * (non-Windows, old backend) — null means "unknown, proceed exactly like
 * before the probe existed"; the install retries stay the backstop. A
 * non-array payload (e.g. a boolean from a mocked bridge) is also null.
 */
async function checkInstallLocks(): Promise<string[] | null> {
  if (!isTauriDesktop()) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const locked = await invoke<unknown>("check_install_locks");
      if (!Array.isArray(locked)) return null;
      if (locked.length === 0 || attempt === 2) return locked.map(String);
    } catch (e) {
      console.warn("[updater] check_install_locks unavailable, proceeding:", e);
      return null;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  // Satisfies the compiler; every loop path above already returned.
  return null;
}

/**
 * Exported for unit tests (updater.test.ts). Classifies installer failures
 * caused by Windows file locks so installWithRetries knows what is worth
 * retrying. Matching rules, all deliberate:
 * - `_up_` / `_up` + word boundary: the NSIS staging dir (NOT bare "my_uploads").
 * - Whole-word lock/locked/locks/locking: "blocked", "clock" and "unlock"
 *   have no leading word boundary before "lock", so they never match.
 * - `remove` alone is intentionally NOT a match — it must co-occur with
 *   `directory`, otherwise every rm-style error would retry.
 * - `opening file for writing`: the NSIS "Error opening file for writing:
 *   <path>" dialog shown when the sidecar (node.exe) or a loaded native
 *   module (*.node, e.g. the prisma engine) is still alive at install time.
 *   Narrowly the NSIS phrasing — a bare "failed to write file" (disk full
 *   etc.) is definitive, not a lock, and must not retry or retain pending.
 */
export function isFileLockError(e: unknown): boolean {
  const msg = (e instanceof Error ? e.message : String(e)).toLowerCase();
  return (
    msg.includes("_up_") ||
    /_up\b/.test(msg) ||
    msg.includes("ebusy") ||
    msg.includes("eperm") ||
    /\block(?:ed|s|ing)?\b/.test(msg) ||
    msg.includes("in use") ||
    msg.includes("being used") ||
    msg.includes("access is denied") ||
    msg.includes("os error 5") ||
    msg.includes("opening file for writing") ||
    (msg.includes("remove") && msg.includes("directory"))
  );
}

/**
 * Install with retries across the file-lock window. Each retry re-stops the
 * sidecar and backs off, so a transient `_up` lock never strands the user
 * on the old version. There is no Rust watchdog that respawns Node, so the
 * re-stop is purely defensive (covers a user manually relaunching the
 * backend between attempts).
 *
 * Exported for unit tests with an injectable `stopSidecar` (defaults to the
 * real stopSidecarForUpdate in production).
 */
export async function installWithRetries(
  install: () => Promise<void>,
  onAttempt: (attempt: number) => void,
  stopSidecar: () => Promise<void> = stopSidecarForUpdate,
  opts: Pick<UpdateProgressOpts, "quiet"> = {},
): Promise<void> {
  const MAX_ATTEMPTS = 4;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    onAttempt(attempt);
    try {
      await install();
      return;
    } catch (e) {
      lastError = e;
      if (!isFileLockError(e) || attempt === MAX_ATTEMPTS) throw e;
      console.warn(
        `[updater] install attempt ${attempt}/${MAX_ATTEMPTS} hit a file lock, retrying:`,
        e,
      );
      if (!opts.quiet) {
        toast.loading(
          tx("update_retry_wait", { attempt, max: MAX_ATTEMPTS }),
          { id: "app-update-progress" },
        );
      }
      // Re-stop (defensive — see doc comment) before the next attempt.
      await stopSidecar();
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw lastError;
}

/**
 * Checks for updates across desktop and web environments.
 * In desktop mode: checks Tauri updater plugin and installs update if confirmed.
 * In web/dev mode: checks /api/version?checkRemote=true to notify of newer releases.
 *
 * `opts.quiet` suppresses all toasts (the persistent titlebar button owns
 * the UI instead); `onProgress`/`onStage` report download/install movement.
 * All user-visible strings go through `tx()` — never hardcoded English.
 */
export async function checkForUpdates(
  autoInstall = false,
  opts: UpdateProgressOpts = {},
): Promise<UpdateCheckResult> {
  const currentVersion = getAppVersion();

  // Shared /api/version?checkRemote=true plumbing (GitHub API backed, 6s
  // timeout). One signal builder + one payload parser; the two callers keep
  // their own error semantics (fallback: null on anything; web path:
  // up-to-date on !ok, error status on throw).
  const versionCheckSignal = (): AbortSignal | undefined =>
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(6000)
      : undefined;
  const parseVersionPayload = (data: {
    version?: string;
    update?: {
      hasUpdate: boolean;
      latestVersion: string;
      releaseName?: string;
      releaseNotes?: string;
      releaseUrl?: string;
      source?: "github" | "msstore";
    };
  }): UpdateCheckResult | null => {
    if (data?.update?.hasUpdate) {
      return {
        status: "available",
        currentVersion: data.version || currentVersion,
        latestVersion: data.update.latestVersion,
        releaseName: data.update.releaseName,
        releaseNotes: data.update.releaseNotes,
        releaseUrl: data.update.releaseUrl,
        source: data.update.source,
      };
    }
    return { status: "up-to-date", currentVersion: data?.version || currentVersion };
  };
  const queryRemoteFallback = async (source?: "msstore"): Promise<UpdateCheckResult | null> => {
    const endpoint =
      source === "msstore"
        ? "/api/version?checkRemote=true&source=msstore"
        : "/api/version?checkRemote=true";
    const MAX_ATTEMPTS = 3;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        // Must attach x-hermos-instance-token on desktop builds or
        // enforceLoopbackRequest rejects /api/version with HTTP 401.
        const res = await fetchWithInstanceToken(endpoint, {
          signal: versionCheckSignal(),
        });
        if (res.ok) return parseVersionPayload(await res.json());
        // 4xx is a definitive answer for GitHub. A rejected Store request
        // cannot be read as "up-to-date", so it keeps retrying and ends as
        // an error the UI can act on.
        if (res.status < 500 && source !== "msstore") return null;
      } catch {
        // Network/timeout — retry with a short backoff.
      }
      if (attempt < MAX_ATTEMPTS) await sleep(500 * attempt);
    }
    return source === "msstore"
      ? { status: "error", message: tx("update_store_check_failed") }
      : null;
  };

  if (isStoreDistributed()) {
    const channel = await getInstallChannel();
    const isMsix = channel === "msix";
    if (isMsix) {
      // MSIX (Microsoft Store) builds update STRICTLY via Microsoft Store.
      // Prefer the authoritative StoreContext API; fall back to the
      // authenticated Store catalog proxy only when StoreContext is unavailable.
      const native = await checkMicrosoftStoreUpdateNative();
      let remote: UpdateCheckResult | null = null;
      if (native.status === "up-to-date") {
        return { status: "up-to-date", currentVersion };
      }
      if (native.status === "available") {
        let latestVersion = native.version?.replace(/^v/i, "") || "";
        let releaseName: string | undefined;
        let releaseNotes: string | undefined;
        if (!latestVersion) {
          const catalog = await queryRemoteFallback("msstore");
          if (catalog?.status === "available") {
            latestVersion = catalog.latestVersion;
            releaseName = catalog.releaseName;
            releaseNotes = catalog.releaseNotes;
          }
        }
        remote = {
          status: "available",
          currentVersion,
          latestVersion: latestVersion || currentVersion,
          releaseName,
          releaseNotes,
          releaseUrl: MSSTORE_URL,
          source: "msstore",
        };
      } else if (native.status === "unavailable") {
        remote = await queryRemoteFallback("msstore");
      }

      if (remote?.status === "available") {
        if (autoInstall) {
          const started = await startMicrosoftStoreUpdate();
          if (started.status === "unavailable") {
            await openMicrosoftStorePage("updates");
          }
        }
        return { ...remote, releaseUrl: MSSTORE_URL, source: "msstore" };
      }
      if (native.status !== "not-packaged") {
        return remote ?? { status: "up-to-date", currentVersion };
      }
    }
    // Non-MSIX Windows installs (NSIS, MSI, unpackaged dev) fall through to
    // the GitHub Releases updater pipeline below so every edition stays
    // strictly isolated to its own update source.
  }

  if (isTauriDesktop()) {
    // CHECK PHASE (own try/catch): check/import/timeout failures degrade to
    // the GitHub-API fallback or an error status — they never throw.
    // DOWNLOAD + INSTALL below run OUTSIDE this try on purpose: their
    // failures must propagate to the caller (button failure state / retry),
    // never be downgraded into a misleading "up-to-date" by the fallback.
    let update: Awaited<ReturnType<typeof import("@tauri-apps/plugin-updater").check>> | null;
    try {
      const { check } = await import("@tauri-apps/plugin-updater");

      // Wrap Tauri check() in a strict 5-second timeout so it never hangs indefinitely
      const checkPromise = check();
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutTimer = setTimeout(() => reject(new Error("Tauri updater check timed out")), 5000);
      });

      try {
        update = await Promise.race([checkPromise, timeoutPromise]);
      } finally {
        // Don't leave a pending 5s timer behind when check() wins the race.
        clearTimeout(timeoutTimer);
      }
    } catch (error) {
      if (!opts.quiet) toast.dismiss("app-update-progress");
      console.info("[updater] Tauri native check failed/timed out, trying GitHub API fallback:", error);
      const fallback = await queryRemoteFallback();
      if (fallback) return fallback;

      const message = error instanceof Error ? error.message : String(error);
      return { status: "error", message };
    }

    if (!update) {
      // Double check against remote GitHub API in case manifest format differs
      const remote = await queryRemoteFallback();
      return remote ?? { status: "up-to-date", currentVersion };
    }

    if (!autoInstall) {
      return {
        status: "available",
        currentVersion,
        latestVersion: update.version,
        releaseNotes: update.body || "",
        source: "github",
      };
    }

    let downloadedBytes = 0;
    let totalBytes = 0;

    // NOTE: split download/install on purpose. The UI (and these toasts) is
    // served by our own Node sidecar, which holds locks on install-dir
    // files — NSIS cannot replace a running executable, so the sidecar must
    // die after the download and before install().
    try {
      await update.download((event: { event: string; data?: { contentLength?: number; chunkLength?: number } }) => {
        switch (event.event) {
          case "Started":
            totalBytes = event.data?.contentLength || 0;
            opts.onStage?.("downloading");
            opts.onProgress?.(0, totalBytes);
            if (!opts.quiet) {
              // A new attempt supersedes any pinned failure toast from a
              // previous try (blocked/install-failed share this id).
              toast.dismiss("app-update-failed");
              toast.loading(tx("update_downloading", { version: update.version }), {
                id: "app-update-progress",
              });
            }
            break;
          case "Progress":
            downloadedBytes += event.data?.chunkLength || 0;
            opts.onProgress?.(downloadedBytes, totalBytes);
            if (!opts.quiet && totalBytes > 0) {
              const percent = Math.round((downloadedBytes / totalBytes) * 100);
              const mb = (downloadedBytes / (1024 * 1024)).toFixed(1);
              const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
              toast.loading(
                tx("update_downloading_progress", {
                  version: update.version,
                  percent,
                  downloaded: mb,
                  total: totalMb,
                }),
                { id: "app-update-progress" },
              );
            }
            break;
          case "Finished":
            if (!opts.quiet) {
              toast.loading(tx("update_download_complete"), {
                id: "app-update-progress",
              });
            }
            break;
        }
      });
    } catch (downloadError) {
      // Never leave an indefinite loading spinner, and never strand the
      // user — pin a manual fallback so a failed auto-install is always
      // recoverable in one click. Quiet (titlebar-button) callers render
      // their own failure state instead.
      if (!opts.quiet) {
        toast.dismiss("app-update-progress");
        toast.error(tx("update_download_failed"), {
          id: "app-update-failed",
          duration: 60000,
          description: tx("update_download_failed_desc"),
          action: {
            label: tx("update_install_manually"),
            onClick: () => openReleaseTag(update.version),
          },
        });
      }
      throw downloadError;
    }

    // Point of no return on Windows: install() spawns the installer and the
    // process self-terminates, so NOTHING below runs there. Record first so
    // the next boot can verify the install actually applied.
    recordPendingUpdate(currentVersion, update.version);
    await stopSidecarForUpdate();
    const stillLocked = await checkInstallLocks();
    if (stillLocked && stillLocked.length > 0) {
      // Locks survived the kill (orphan Node, a second app instance, an AV
      // handle…). Running install() now would drive straight into NSIS
      // "Error opening file for writing" dialogs with Abort/Retry/Ignore —
      // the exact dead end in the community reports. Abort BEFORE the
      // installer spawns: undo the pending record (nothing was staged by
      // us) and hand the user the actual fix — quit fully, then retry.
      // No uninstall is ever needed; the NSIS installer upgrades in place
      // over a clean (fully-quit) tree.
      clearPendingUpdate();
      const files = stillLocked
        .map((p) => p.split(/[/\\]/).pop() || p)
        .slice(0, 5)
        .join(", ");
      const blockedMessage = tx("update_blocked_by_lock_desc", { files });
      if (!opts.quiet) {
        toast.dismiss("app-update-progress");
        toast.error(tx("update_blocked_by_lock"), {
          id: "app-update-failed",
          duration: Infinity,
          description: blockedMessage,
          action: { label: tx("update_quit_now"), onClick: () => quitAppNow() },
          cancel: {
            label: tx("update_install_manually"),
            onClick: () => openReleaseTag(update.version),
          },
        });
      }
      throw new InstallBlockedError(blockedMessage, stillLocked);
    }
    opts.onStage?.("installing");
    if (!opts.quiet) {
      toast.loading(tx("update_installing"), {
        id: "app-update-progress",
      });
    }

    try {
      await installWithRetries(
        () => update.install(),
        (attempt) => {
          if (attempt > 1 && !opts.quiet) {
            toast.loading(
              tx("update_retry_wait", { attempt, max: 4 }),
              { id: "app-update-progress" },
            );
          }
        },
        stopSidecarForUpdate,
        { quiet: opts.quiet },
      );
    } catch (installError) {
      // Definitive (non-lock) failures will fail identically on every
      // retry AND every reboot — drop the pending record so the next boot
      // doesn't re-nag with a stale "didn't apply" notice for an update
      // that can never apply this way. Lock-exhaustion keeps the record:
      // a reboot may genuinely release the files. Either way the next
      // auto-check re-reports `available` fresh when appropriate.
      if (!isFileLockError(installError)) clearPendingUpdate();
      if (!opts.quiet) {
        toast.dismiss("app-update-progress");
        toast.error(tx("update_install_failed"), {
          id: "app-update-failed",
          duration: 60000,
          description: tx("update_install_failed_desc"),
          action: {
            label: tx("update_install_manually"),
            onClick: () => openReleaseTag(update.version),
          },
        });
      }
      throw installError;
    }

    // macOS/Linux path only — on Windows the process is already gone here.
    // The installer runs as part of downloadAndInstall; relaunch only moves
    // us into the new version. If relaunch throws, the previous code fell
    // into the outer catch which surfaced NOTHING visible — the app just sat
    // on the old version. Pin a restart prompt instead.
    // The progress toast has served its purpose either way — dismiss it so
    // a stale "Installing…" spinner never survives a successful install.
    // Quiet callers render the restart state in the titlebar button instead.
    // (Gated: the id is shared across flows, so a quiet flow must not kill
    // a concurrent non-quiet flow's spinner.)
    if (!opts.quiet) {
      toast.dismiss("app-update-progress");
      // Success clears any stale Infinity failure toast (blocked/failed) so
      // it cannot linger over the new version.
      toast.dismiss("app-update-failed");
    }
    try {
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (relaunchError) {
      console.warn("[updater] relaunch failed after staged update:", relaunchError);
      if (!opts.quiet) {
        toast.warning(tx("update_ready_restart"), {
          id: "app-update-restart",
          duration: Infinity,
          description: tx("update_ready_restart_desc"),
          action: {
            label: tx("update_restart_now"),
            onClick: () => {
              import("@tauri-apps/plugin-process").then(({ relaunch }) => relaunch()).catch(() => {
                openReleaseTag(update.version);
              });
            },
          },
        });
      }
    }
    return { status: "downloaded", version: update.version };
  }

  // Web / Server / Dev environment check via /api/version.
  try {
    const res = await fetchWithInstanceToken("/api/version?checkRemote=true", {
      signal: versionCheckSignal(),
    });
    if (!res.ok) {
      return { status: 'up-to-date', currentVersion };
    }
    return (
      parseVersionPayload(await res.json()) ?? { status: 'up-to-date', currentVersion }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'error', message };
  }
}