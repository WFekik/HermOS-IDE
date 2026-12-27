"use client";

import * as React from "react";
import {
  ExternalLink,
  Save,
  Trash2,
  Loader2,
  CheckCircle2,
  XCircle,
  RefreshCw,
  Search,
  Sparkles,
  Plug,
  Copy,
  Check,
  KeyRound,
  ChevronDown,
  WifiOff,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAppStore } from "@/stores/app-store";
import { useTranslation } from "@/hooks/use-translation";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { isLocalEndpointUrl, isLocalProvider } from "@/lib/ai/providers";
import type { ProviderId, ProviderInfo, ProviderKeyDTO, SaveKeyRequest } from "@/lib/types";
import { ProviderModels } from "@/components/settings/provider-models";
import { ProviderLogo } from "@/components/brand/provider-logo";

/**
 * Providers (BYOK) settings tab — the heaviest tab in the settings dialog
 * (per-provider key forms, model lists and the custom-provider form). Kept
 * in its own module so the dialog can code-split it behind a Suspense
 * skeleton (see SettingsDialog in settings-dialog.tsx).
 */
/**
 * Fetch a provider's live model list (`GET {baseUrl}/models` via
 * POST /api/providers/models) and persist it onto the key row, then refresh
 * the store so the chat model picker shows the models immediately. Shared by
 * the per-card save flow and the add-custom flow — a saved provider with no
 * models is invisible-but-unusable in the picker.
 * Returns the number of models stored (0 when the endpoint returned none).
 */
async function fetchAndPersistModels(
  providerId: ProviderId,
  providerName: string,
  t: (key: string, params?: Record<string, string | number>) => string,
  localUrl?: string,
): Promise<number> {
  const refreshCatalog = async () => {
    await useAppStore.getState().refreshProviderKeys();
    await useAppStore.getState().refreshProviders();
  };
  const loadId = toast.loading(t("auto_fetching_models", { provider: providerName }));
  try {
    const { apiPost, apiPatch } = await import("@/lib/api-client");
    const res = await apiPost<{
      ok?: boolean;
      error?: string;
      models?: Array<{ id: string; name?: string; contextWindow?: number }>;
      keptStale?: boolean;
    }>("/api/providers/models", { provider: providerId });
    if (res?.ok === false) {
      if (localUrl) {
        toast.info(t("local_server_unreachable", { url: localUrl }), { id: loadId });
      } else {
        toast.dismiss(loadId);
      }
      await refreshCatalog();
      return 0;
    }
    if (res?.keptStale) {
      // Endpoint silent: server kept the stored config (did NOT wipe it).
      // Just sync the store so the picker reflects known data; never PATCH
      // the echoed list back (that would reset enabled/thinking overrides).
      toast.dismiss(loadId);
      await refreshCatalog();
      return res.models?.length ?? 0;
    }
    if (res && res.models && res.models.length > 0) {
      const modelsToSave = res.models.map((m) => ({
        id: m.id,
        enabled: true,
        thinkingLevel: "default",
        contextWindow: m.contextWindow,
      }));
      await apiPatch(`/api/providers/keys/${encodeURIComponent(providerId)}`, {
        models: modelsToSave,
      });
      await refreshCatalog();
      toast.success(t("models_loaded_count", { count: res.models.length }), { id: loadId });
      return res.models.length;
    }
    toast.dismiss(loadId);
    await refreshCatalog();
    return 0;
  } catch {
    if (localUrl) {
      toast.info(t("local_server_unreachable", { url: localUrl }), { id: loadId });
    } else {
      toast.dismiss(loadId);
    }
    await refreshCatalog();
    return 0;
  }
}

export function ProvidersTab() {
  const { t } = useTranslation();
  const providers = useAppStore((s) => s.providers);
  const providerKeys = useAppStore((s) => s.providerKeys);
  const saveKey = useAppStore((s) => s.saveProviderKey);

  const [addCustomOpen, setAddCustomOpen] = React.useState(false);
  const [customName, setCustomName] = React.useState("");
  const [customUrl, setCustomUrl] = React.useState("");
  const [customKey, setCustomKey] = React.useState("");
  const [adding, setAdding] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState("");
  const [filterCategory, setFilterCategory] = React.useState<"all" | "configured" | "free" | "custom">("all");
  const [isOnline, setIsOnline] = React.useState(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true,
  );

  React.useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const allProviders = React.useMemo(() => {
    const list: ProviderInfo[] = [...providers];
    for (const pk of providerKeys) {
      if (pk.provider.startsWith("custom") && !list.some((p) => p.id === pk.provider)) {
        const name = pk.provider.includes(":")
          ? pk.provider.split(":")[1]
          : pk.provider === "custom"
          ? "Custom OpenAI-compatible"
          : pk.provider;
        list.push({
          id: pk.provider as ProviderId,
          name: name,
          description: `Custom OpenAI-compatible endpoint (${pk.baseUrl || "Custom URL"})`,
          requiresKey: true,
          baseUrl: pk.baseUrl || "",
          supportsVision: true,
          models: [],
        });
      }
    }
    return list;
  }, [providers, providerKeys]);

  const handleAddCustom = async () => {
    // Collapse whitespace runs: the id is `custom:<name>` and display code
    // splits on ":" — inner multi-spaces would look broken in the picker.
    const cleanName = customName.trim().replace(/\s+/g, " ");
    const cleanUrl = customUrl.trim();
    const cleanKey = customKey.trim() || "not-needed";
    if (!cleanName) {
      toast.error(t("provider_name_required"));
      return;
    }
    if (!cleanUrl) {
      toast.error(t("base_url_required"));
      return;
    }

    setAdding(true);
    const providerId = `custom:${cleanName}` as ProviderId;
    try {
      await saveKey({
        provider: providerId,
        apiKey: cleanKey,
        baseUrl: cleanUrl,
      });
      toast.success(t("custom_provider_added", { name: cleanName }));
      setCustomName("");
      setCustomUrl("");
      setCustomKey("");
      setAddCustomOpen(false);
      // A custom endpoint with no models can't be picked in the chat
      // panel — pull its OpenAI-compatible model list now (same as the
      // per-card save flow). Failure keeps the provider; models can be
      // added manually in its card.
      await fetchAndPersistModels(
        providerId,
        cleanName,
        t,
        isLocalEndpointUrl(cleanUrl) ? cleanUrl : undefined,
      );
    } catch (e: any) {
      toast.error(e?.message || t("custom_provider_failed"));
    } finally {
      setAdding(false);
    }
  };

  const keyByProvider = React.useMemo(
    () => new Map(providerKeys.map((k) => [k.provider, k] as const)),
    [providerKeys],
  );

  const counts = React.useMemo(() => {
    const configured = allProviders.filter((p) => keyByProvider.get(p.id)?.hasKey).length;
    const free = allProviders.filter((p) => p.free).length;
    const custom = allProviders.filter((p) => p.id.startsWith("custom")).length;
    return { all: allProviders.length, configured, free, custom };
  }, [allProviders, keyByProvider]);

  const filteredProviders = React.useMemo(() => {
    let list = [...allProviders].sort((a, b) => {
      if (a.free !== b.free) return a.free ? -1 : 1;
      const ak = keyByProvider.get(a.id)?.hasKey ? 1 : 0;
      const bk = keyByProvider.get(b.id)?.hasKey ? 1 : 0;
      return bk - ak;
    });

    if (filterCategory === "configured") {
      list = list.filter((p) => keyByProvider.get(p.id)?.hasKey);
    } else if (filterCategory === "free") {
      list = list.filter((p) => p.free);
    } else if (filterCategory === "custom") {
      list = list.filter((p) => p.id.startsWith("custom"));
    }

    const q = searchQuery.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.id.toLowerCase().includes(q) ||
          (p.description && p.description.toLowerCase().includes(q)),
      );
    }

    return list;
  }, [allProviders, keyByProvider, filterCategory, searchQuery]);

  return (
    <div className="space-y-4 max-w-3xl">
      {/* pe-10: clears room for the floating dialog X (absolute top-4
          end-4) so the action button never slides underneath it. */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pe-10">
        <div>
          <h3 className="text-base font-semibold">{t("providers_byok")}</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            {t("providers_byok_desc")}
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          className="h-8 gap-1.5 text-xs shrink-0"
          onClick={() => setAddCustomOpen(true)}
        >
          <Save className="size-3.5" />
          {t("add_custom_provider")}
        </Button>
      </div>

      {/* Search & Filter Bar */}
      {!isOnline && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-amber-400/40 bg-amber-50/70 dark:bg-amber-950/20 px-3 py-2 text-xs text-amber-800 dark:text-amber-300"
        >
          <WifiOff className="size-3.5 shrink-0" />
          <span>{t("offline_mode_banner")}</span>
        </div>
      )}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
        <div className="relative flex-1">
          <Search className="size-3.5 text-muted-foreground absolute start-2.5 top-1/2 -translate-y-1/2" />
          <Input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t("search_providers_placeholder")}
            className="h-8 ps-8 text-xs bg-muted/30"
          />
        </div>
        <div className="flex items-center gap-1 overflow-x-auto pb-1 sm:pb-0">
          {(
            [
              { id: "all", label: t("filter_all"), count: counts.all },
              { id: "configured", label: t("filter_connected"), count: counts.configured },
              { id: "free", label: t("filter_free_tier"), count: counts.free },
              { id: "custom", label: t("filter_custom"), count: counts.custom },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilterCategory(tab.id)}
              className={cn(
                "px-2.5 py-1 rounded-md text-xs font-medium transition-colors shrink-0 flex items-center gap-1.5 border",
                filterCategory === tab.id
                  ? "bg-accent text-accent-foreground border-border shadow-2xs"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground border-transparent",
              )}
            >
              <span>{tab.label}</span>
              <span className="text-[10px] opacity-70 font-mono">(<bdi>{tab.count}</bdi>)</span>
            </button>
          ))}
        </div>
      </div>

      {addCustomOpen && (
        <div className="rounded-lg border bg-card/50 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-foreground">{t("add_openai_provider")}</h4>
            <Button size="icon" variant="ghost" className="size-6 text-muted-foreground" onClick={() => setAddCustomOpen(false)}>
              <XCircle className="size-4" />
            </Button>
          </div>
          <div className="grid sm:grid-cols-2 gap-2.5">
            <div className="grid gap-1">
              <Label htmlFor="custom-provider-name" className="text-xs">{t("provider_name")}</Label>
              <Input
                id="custom-provider-name"
                placeholder={t("custom_provider_name_hint")}
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                className="h-8 text-xs"
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="custom-provider-url" className="text-xs">{t("base_url")}</Label>
              <Input
                id="custom-provider-url"
                placeholder={t("custom_provider_url_hint")}
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                className="h-8 text-xs font-mono"
              />
            </div>
          </div>
          <div className="grid gap-1">
            <Label htmlFor="custom-provider-key" className="text-xs">{t("api_key_optional")}</Label>
            <Input
              id="custom-provider-key"
              type="password"
              placeholder={t("custom_provider_key_hint")}
              value={customKey}
              onChange={(e) => setCustomKey(e.target.value)}
              className="h-8 text-xs font-mono"
            />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setAddCustomOpen(false)}>
              {t("cancel")}
            </Button>
            <Button size="sm" variant="default" className="h-7 text-xs gap-1" onClick={handleAddCustom} disabled={adding}>
              {adding ? <Loader2 className="size-3 animate-spin" /> : <Save className="size-3" />}
              {t("save_provider")}
            </Button>
          </div>
        </div>
      )}

      {filteredProviders.length === 0 ? (
        <div className="rounded-xl border border-dashed p-8 text-center space-y-2">
          <p className="text-xs text-muted-foreground">{t("no_providers_found")} &ldquo;{searchQuery}&rdquo;</p>
          <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => { setSearchQuery(""); setFilterCategory("all"); }}>
            {t("reset_filters")}
          </Button>
        </div>
      ) : (
        <div className="grid gap-2.5">
          {filteredProviders.map((p) => (
            <ProviderCard key={p.id} provider={p} keyInfo={keyByProvider.get(p.id)} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Shared connect-state controls for a provider card: reachability test and
 * disconnect. Used by the Puter, keyed and keyless branches so all three
 * behave identically.
 */
function ProviderActions({
  provider,
  connected,
  removeSuccessMessage,
  showTest = true,
}: {
  provider: ProviderInfo;
  connected: boolean;
  removeSuccessMessage: string;
  showTest?: boolean;
}) {
  const { t } = useTranslation();
  const remove = useAppStore((s) => s.removeProviderKey);
  const test = useAppStore((s) => s.testProviderKey);
  const [testing, setTesting] = React.useState(false);
  const [removing, setRemoving] = React.useState(false);
  const [testResult, setTestResult] = React.useState<{ ok: boolean; latencyMs?: number; error?: string } | null>(null);

  const testKey = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const r = await test(provider.id);
      setTestResult(r);
      if (r.ok) {
        toast.success(t("provider_reachable", { name: provider.name, latency: r.latencyMs ?? "?" }));
      } else {
        toast.error(t("provider_test_failed", { error: r.error ?? t("unknown_error") }));
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : t("unknown_error");
      setTestResult({ ok: false, error: msg });
      toast.error(t("provider_test_failed", { error: msg }));
    } finally {
      setTesting(false);
    }
  };

  const removeKey = async () => {
    if (removing) return;
    setRemoving(true);
    try {
      await remove(provider.id);
      toast.success(removeSuccessMessage);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("provider_key_remove_failed"));
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {connected && (
        <Badge variant="outline" className="text-[11px] gap-1.5">
          <CheckCircle2 className="size-3" /> {t("filter_connected")}
        </Badge>
      )}
      {showTest && (
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={testKey} disabled={testing || !connected}>
          {testing ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
          {t("test_connection")}
        </Button>
      )}
      {connected && (
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs hover:text-destructive"
          disabled={removing}
          onClick={removeKey}
        >
          {removing ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
          {t("remove_key")}
        </Button>
      )}
      {testResult && (
        <span
          className={cn(
            "text-[11px] inline-flex items-center gap-1 max-w-full truncate",
            testResult.ok ? "text-brand" : "text-destructive",
          )}
          title={testResult.error}
        >
          {testResult.ok ? <CheckCircle2 className="size-3 shrink-0" /> : <XCircle className="size-3 shrink-0" />}
          <span className="truncate">
            {testResult.ok
              ? t("provider_test_ok", { latency: testResult.latencyMs ?? "?" })
              : testResult.error || t("provider_test_failed_short")}
          </span>
        </span>
      )}
    </div>
  );
}

export function isSafeVerificationUri(uri: unknown): uri is string {
  if (typeof uri !== "string") return false;
  const trimmed = uri.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    // Reject embedded credentials (user:pass@host) — never navigate to a URL
    // that leaks auth material in the URI itself.
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

function CopilotAuthPanel({
  provider,
  keyInfo,
  apiKey,
  setApiKey,
  baseUrl,
  setBaseUrl,
  saving,
  onSaveToken,
}: {
  provider: ProviderInfo;
  keyInfo?: ProviderKeyDTO;
  apiKey: string;
  setApiKey: React.Dispatch<React.SetStateAction<string>>;
  baseUrl: string;
  setBaseUrl: React.Dispatch<React.SetStateAction<string>>;
  saving: boolean;
  onSaveToken: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [enterpriseOpen, setEnterpriseOpen] = React.useState(false);
  const [tokenFallbackOpen, setTokenFallbackOpen] = React.useState(false);
  const [enterpriseDomain, setEnterpriseDomain] = React.useState("");
  const [starting, setStarting] = React.useState(false);
  const [copiedCode, setCopiedCode] = React.useState(false);
  const [flowError, setFlowError] = React.useState<string | null>(null);
  const [deviceFlow, setDeviceFlow] = React.useState<{
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    intervalSec: number;
    expiresAtMs: number;
    enterpriseDomain?: string;
  } | null>(null);

  const startDeviceFlow = async () => {
    setStarting(true);
    setFlowError(null);
    setCopiedCode(false);
    try {
      const { apiPost } = await import("@/lib/api-client");
      const domain = enterpriseDomain.trim() || undefined;
      const res = await apiPost<{
        deviceCode: string;
        userCode: string;
        verificationUri: string;
        expiresIn: number;
        interval: number;
        enterpriseDomain?: string;
      }>("/api/providers/copilot/device", domain ? { enterpriseDomain: domain } : {});
      setDeviceFlow({
        deviceCode: res.deviceCode,
        userCode: res.userCode,
        verificationUri: res.verificationUri,
        intervalSec: Math.max(2, res.interval || 5),
        expiresAtMs: Date.now() + (res.expiresIn || 900) * 1000,
        enterpriseDomain: res.enterpriseDomain,
      });
    } catch (e) {
      setFlowError(e instanceof Error ? e.message : t("copilot_signin_start_failed"));
    } finally {
      setStarting(false);
    }
  };

  const tRef = React.useRef(t);
  React.useEffect(() => {
    tRef.current = t;
  }, [t]);
  const copyTimerRef = React.useRef<number | undefined>(undefined);

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const copyUserCode = async () => {
    if (!deviceFlow?.userCode) return;
    try {
      await navigator.clipboard.writeText(deviceFlow.userCode);
      setCopiedCode(true);
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      toast.error(t("copy_failed"));
    }
  };

  React.useEffect(() => {
    if (!deviceFlow) return;
    let cancelled = false;
    let timerId: number | undefined;
    let currentInterval = deviceFlow.intervalSec;
    let currentDelay = currentInterval;

    const scheduleNext = (delaySec: number) => {
      if (cancelled) return;
      timerId = window.setTimeout(runPoll, delaySec * 1000);
    };

    const runPoll = async () => {
      if (cancelled) return;
      if (Date.now() >= deviceFlow.expiresAtMs) {
        setDeviceFlow(null);
        setFlowError(tRef.current("copilot_device_code_expired"));
        return;
      }
      try {
        const { apiPost } = await import("@/lib/api-client");
        const res = await apiPost<{
          status: "pending" | "slow_down" | "expired" | "denied" | "error" | "authorized";
          interval?: number;
          error?: string;
          errorDescription?: string;
        }>("/api/providers/copilot/poll", {
          deviceCode: deviceFlow.deviceCode,
          ...(deviceFlow.enterpriseDomain ? { enterpriseDomain: deviceFlow.enterpriseDomain } : {}),
        });
        if (cancelled) return;
        currentDelay = currentInterval;

        if (res.status === "authorized") {
          setDeviceFlow(null);
          setFlowError(null);
          toast.success(tRef.current("provider_key_saved", { name: provider.name }));
          await fetchAndPersistModels(provider.id, provider.name, tRef.current);
          return;
        }
        if (res.status === "slow_down") {
          currentInterval = Math.max(currentInterval + 5, res.interval ?? 10);
          currentDelay = currentInterval;
          scheduleNext(currentInterval);
          return;
        }
        if (res.status === "pending") {
          scheduleNext(currentInterval);
          return;
        }
        setDeviceFlow(null);
        const msg =
          res.status === "expired"
            ? tRef.current("copilot_auth_code_expired")
            : res.status === "denied"
              ? tRef.current("copilot_auth_denied")
              : res.errorDescription || res.error || tRef.current("copilot_auth_failed");
        setFlowError(msg);
      } catch {
        if (cancelled) return;
        currentDelay = Math.min(Math.max(currentDelay * 2, currentInterval), 60);
        scheduleNext(currentDelay);
      }
    };

    scheduleNext(currentInterval);
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [deviceFlow, provider.id, provider.name]);

  if (keyInfo?.hasKey) {
    return (
      <div className="mt-3 grid gap-2">
        <ProviderActions
          provider={provider}
          connected
          removeSuccessMessage={t("provider_key_removed", { name: provider.name })}
        />
        <ProviderModels key="connected" provider={provider.id} keyInfo={keyInfo} />
      </div>
    );
  }

  const safeVerificationUri = deviceFlow && isSafeVerificationUri(deviceFlow.verificationUri)
    ? deviceFlow.verificationUri.trim()
    : null;

  return (
    <div className="mt-3 grid gap-2.5">
      {!deviceFlow ? (
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="default"
              className="h-8 gap-1.5 text-xs"
              onClick={startDeviceFlow}
              disabled={starting}
            >
              {starting ? <Loader2 className="size-3.5 animate-spin" /> : <Plug className="size-3.5" />}
              {t("copilot_sign_in_github")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 text-xs text-muted-foreground gap-1"
              aria-expanded={enterpriseOpen}
              aria-controls="copilot-enterprise-domain-section"
              onClick={() => setEnterpriseOpen((v) => !v)}
            >
              {t("copilot_enterprise_domain")}
              <ChevronDown className={cn("size-3 transition-transform", enterpriseOpen && "rotate-180")} />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 text-xs text-muted-foreground gap-1"
              aria-expanded={tokenFallbackOpen}
              aria-controls={`copilot-token-fallback-${provider.id}-section`}
              onClick={() => setTokenFallbackOpen((v) => !v)}
            >
              <KeyRound className="size-3" />
              {t("copilot_use_token_instead")}
            </Button>
          </div>

          {enterpriseOpen && (
            <div id="copilot-enterprise-domain-section" className="grid gap-1">
              <Label htmlFor="copilot-enterprise-domain" className="text-[11px]">
                {t("copilot_enterprise_domain_label")}
              </Label>
              <Input
                id="copilot-enterprise-domain"
                value={enterpriseDomain}
                onChange={(e) => setEnterpriseDomain(e.target.value)}
                placeholder="company.ghe.com"
                className="h-8 text-xs font-mono"
              />
            </div>
          )}

          {flowError && (
            <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive flex items-center justify-between gap-2">
              <span>{flowError}</span>
              <Button size="sm" variant="outline" className="h-6 text-[11px] shrink-0" onClick={startDeviceFlow} disabled={starting}>
                {t("retry")}
              </Button>
            </div>
          )}

          {tokenFallbackOpen && (
            <div id={`copilot-token-fallback-${provider.id}-section`} className="rounded-lg border bg-muted/20 p-2.5 grid gap-2">
              <div className="grid gap-1">
                <Label htmlFor={`key-${provider.id}`} className="text-[11px]">
                  {t("copilot_token_label")}
                </Label>
                <div className="flex gap-1.5">
                  <Input
                    id={`key-${provider.id}`}
                    type="password"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder="ghu_... or github_pat_..."
                    className="h-8 text-xs font-mono flex-1"
                  />
                  <Button size="sm" className="h-8 bg-brand text-white hover:bg-brand/90" onClick={onSaveToken} disabled={saving}>
                    {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                    {t("save")}
                  </Button>
                </div>
              </div>
              <div className="grid gap-1">
                <Label htmlFor={`base-${provider.id}`} className="text-[11px]">
                  {t("copilot_enterprise_host_label")}
                </Label>
                <Input
                  id={`base-${provider.id}`}
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://company.ghe.com"
                  className="h-8 text-xs font-mono"
                />
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-lg border border-brand/40 bg-brand/[0.03] p-3 grid gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium">{t("copilot_enter_code_prompt")}</span>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 text-[11px] text-muted-foreground"
              onClick={() => setDeviceFlow(null)}
            >
              {t("cancel")}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <code className="rounded-md border bg-background px-3 py-1.5 font-mono text-sm font-semibold tracking-widest select-all">
              {deviceFlow.userCode}
            </code>
            <Button type="button" size="sm" variant="outline" className="h-8 text-xs gap-1.5" onClick={copyUserCode}>
              {copiedCode ? <Check className="size-3.5 text-brand" /> : <Copy className="size-3.5" />}
              {copiedCode ? t("copied") : t("copy")}
            </Button>
            {safeVerificationUri && (
              <a
                href={safeVerificationUri}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-white hover:bg-brand/90"
              >
                {t("copilot_open_github")} <ExternalLink className="size-3" />
              </a>
            )}
          </div>
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Loader2 className="size-3 animate-spin" />
            <span>{t("copilot_waiting_auth", { uri: safeVerificationUri ?? deviceFlow.verificationUri })}</span>
          </div>
        </div>
      )}
    </div>
  );
}

function KiloAuthPanel({
  provider,
  keyInfo,
  apiKey,
  setApiKey,
  saving,
  onSaveToken,
}: {
  provider: ProviderInfo;
  keyInfo?: ProviderKeyDTO;
  apiKey: string;
  setApiKey: React.Dispatch<React.SetStateAction<string>>;
  saving: boolean;
  onSaveToken: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [tokenFallbackOpen, setTokenFallbackOpen] = React.useState(false);
  const [starting, setStarting] = React.useState(false);
  const [copiedCode, setCopiedCode] = React.useState(false);
  const [flowError, setFlowError] = React.useState<string | null>(null);
  const [deviceFlow, setDeviceFlow] = React.useState<{
    flowId: string;
    userCode: string;
    verificationUrl: string;
    intervalSec: number;
    expiresAtMs: number;
  } | null>(null);

  const tRef = React.useRef(t);
  React.useEffect(() => {
    tRef.current = t;
  }, [t]);
  const copyTimerRef = React.useRef<number | undefined>(undefined);

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const startDeviceFlow = async () => {
    setStarting(true);
    setFlowError(null);
    setCopiedCode(false);
    try {
      const { apiPost } = await import("@/lib/api-client");
      const res = await apiPost<{
        flowId: string;
        userCode: string;
        verificationUrl: string;
        expiresIn: number;
        interval: number;
      }>("/api/providers/kilo/device", {});
      setDeviceFlow({
        flowId: res.flowId,
        userCode: res.userCode,
        verificationUrl: res.verificationUrl,
        intervalSec: Math.max(2, res.interval || 3),
        expiresAtMs: Date.now() + (res.expiresIn || 600) * 1000,
      });
    } catch (e) {
      setFlowError(e instanceof Error ? e.message : t("kilo_signin_start_failed"));
    } finally {
      setStarting(false);
    }
  };

  const copyCode = async () => {
    if (!deviceFlow?.userCode) return;
    try {
      await navigator.clipboard.writeText(deviceFlow.userCode);
      setCopiedCode(true);
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      toast.error(t("copy_failed"));
    }
  };

  React.useEffect(() => {
    if (!deviceFlow) return;
    let cancelled = false;
    let timerId: number | undefined;
    let currentDelay = deviceFlow.intervalSec;

    const scheduleNext = (delaySec: number) => {
      if (cancelled) return;
      timerId = window.setTimeout(runPoll, delaySec * 1000);
    };

    const runPoll = async () => {
      if (cancelled) return;
      if (Date.now() >= deviceFlow.expiresAtMs) {
        setDeviceFlow(null);
        setFlowError(tRef.current("kilo_code_expired"));
        return;
      }
      try {
        const { apiPost } = await import("@/lib/api-client");
        const res = await apiPost<{
          status: "pending" | "expired" | "denied" | "error" | "authorized";
          error?: string;
        }>("/api/providers/kilo/poll", { flowId: deviceFlow.flowId });
        if (cancelled) return;
        currentDelay = deviceFlow.intervalSec;

        if (res.status === "authorized") {
          setDeviceFlow(null);
          setFlowError(null);
          toast.success(tRef.current("provider_key_saved", { name: provider.name }));
          await fetchAndPersistModels(provider.id, provider.name, tRef.current);
          return;
        }
        if (res.status === "pending") {
          scheduleNext(deviceFlow.intervalSec);
          return;
        }
        setDeviceFlow(null);
        setFlowError(
          res.status === "expired"
            ? tRef.current("kilo_code_expired")
            : res.status === "denied"
              ? tRef.current("kilo_auth_denied")
              : res.error || tRef.current("kilo_auth_failed"),
        );
      } catch {
        if (cancelled) return;
        currentDelay = Math.min(Math.max(currentDelay * 2, deviceFlow.intervalSec), 60);
        scheduleNext(currentDelay);
      }
    };

    scheduleNext(deviceFlow.intervalSec);
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [deviceFlow, provider.id, provider.name]);

  if (keyInfo?.hasKey) {
    return (
      <div className="mt-3 grid gap-2">
        <ProviderActions
          provider={provider}
          connected
          removeSuccessMessage={t("provider_key_removed", { name: provider.name })}
        />
        <ProviderModels key="connected" provider={provider.id} keyInfo={keyInfo} />
      </div>
    );
  }

  const safeVerificationUri =
    deviceFlow && isSafeVerificationUri(deviceFlow.verificationUrl)
      ? deviceFlow.verificationUrl.trim()
      : null;

  return (
    <div className="mt-3 grid gap-2.5">
      {!deviceFlow ? (
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="default"
              className="h-8 gap-1.5 text-xs"
              onClick={startDeviceFlow}
              disabled={starting}
            >
              {starting ? <Loader2 className="size-3.5 animate-spin" /> : <Plug className="size-3.5" />}
              {t("kilo_sign_in")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 text-xs text-muted-foreground gap-1"
              aria-expanded={tokenFallbackOpen}
              aria-controls={`kilo-token-fallback-${provider.id}-section`}
              onClick={() => setTokenFallbackOpen((v) => !v)}
            >
              <KeyRound className="size-3" />
              {t("oauth_use_api_key_instead")}
            </Button>
          </div>

          {flowError && (
            <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive flex items-center justify-between gap-2">
              <span>{flowError}</span>
              <Button size="sm" variant="outline" className="h-6 text-[11px] shrink-0" onClick={startDeviceFlow} disabled={starting}>
                {t("retry")}
              </Button>
            </div>
          )}

          {tokenFallbackOpen && (
            <div id={`kilo-token-fallback-${provider.id}-section`} className="rounded-lg border bg-muted/20 p-2.5 grid gap-1">
              <Label htmlFor={`key-${provider.id}`} className="text-[11px]">
                {t("api_key_required")}
              </Label>
              <div className="flex gap-1.5">
                <Input
                  id={`key-${provider.id}`}
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={t("paste_api_key")}
                  className="h-8 text-xs font-mono flex-1"
                />
                <Button size="sm" className="h-8 bg-brand text-white hover:bg-brand/90" onClick={onSaveToken} disabled={saving}>
                  {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                  {t("save")}
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-lg border border-brand/40 bg-brand/[0.03] p-3 grid gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium">{t("kilo_enter_code_prompt")}</span>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 text-[11px] text-muted-foreground"
              onClick={() => setDeviceFlow(null)}
            >
              {t("cancel")}
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <code className="rounded-md border bg-background px-3 py-1.5 font-mono text-sm font-semibold tracking-widest select-all">
              {deviceFlow.userCode}
            </code>
            <Button type="button" size="sm" variant="outline" className="h-8 text-xs gap-1.5" onClick={copyCode}>
              {copiedCode ? <Check className="size-3.5 text-brand" /> : <Copy className="size-3.5" />}
              {copiedCode ? t("copied") : t("copy")}
            </Button>
            {safeVerificationUri && (
              <a
                href={safeVerificationUri}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-white hover:bg-brand/90"
              >
                {t("kilo_open")} <ExternalLink className="size-3" />
              </a>
            )}
          </div>
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Loader2 className="size-3 animate-spin" />
            <span>{t("kilo_waiting_auth")}</span>
          </div>
        </div>
      )}
    </div>
  );
}

function OpenRouterAuthPanel({
  provider,
  keyInfo,
  apiKey,
  setApiKey,
  saving,
  onSaveToken,
}: {
  provider: ProviderInfo;
  keyInfo?: ProviderKeyDTO;
  apiKey: string;
  setApiKey: React.Dispatch<React.SetStateAction<string>>;
  saving: boolean;
  onSaveToken: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [tokenFallbackOpen, setTokenFallbackOpen] = React.useState(false);
  const [starting, setStarting] = React.useState(false);
  const [flowError, setFlowError] = React.useState<string | null>(null);
  const [popupBlocked, setPopupBlocked] = React.useState(false);
  const [pkceFlow, setPkceFlow] = React.useState<{
    state: string;
    authUrl: string;
    expiresAtMs: number;
  } | null>(null);

  const tRef = React.useRef(t);
  React.useEffect(() => {
    tRef.current = t;
  }, [t]);

  const startPkceFlow = async () => {
    setStarting(true);
    setFlowError(null);
    setPopupBlocked(false);
    try {
      const { apiPost } = await import("@/lib/api-client");
      const origin = typeof window !== "undefined" ? window.location.origin : undefined;
      const res = await apiPost<{
        state: string;
        authUrl: string;
        expiresIn: number;
      }>("/api/providers/openrouter/start", origin ? { callbackOrigin: origin } : {});
      if (!isSafeVerificationUri(res.authUrl)) {
        throw new Error(t("openrouter_invalid_auth_url"));
      }
      setPkceFlow({
        state: res.state,
        authUrl: res.authUrl,
        expiresAtMs: Date.now() + (res.expiresIn || 600) * 1000,
      });
      if (typeof window !== "undefined") {
        const popup = window.open(res.authUrl, "_blank", "noopener,noreferrer");
        setPopupBlocked(popup === null);
      }
    } catch (e) {
      setFlowError(e instanceof Error ? e.message : t("openrouter_signin_start_failed"));
    } finally {
      setStarting(false);
    }
  };

  React.useEffect(() => {
    if (!pkceFlow) return;
    let cancelled = false;
    let timerId: number | undefined;
    let currentDelay = 2;

    const scheduleNext = (delaySec: number) => {
      if (cancelled) return;
      timerId = window.setTimeout(runPoll, delaySec * 1000);
    };

    const runPoll = async () => {
      if (cancelled) return;
      if (Date.now() >= pkceFlow.expiresAtMs) {
        setPkceFlow(null);
        setFlowError(tRef.current("openrouter_code_expired"));
        return;
      }
      try {
        const { apiPost } = await import("@/lib/api-client");
        const res = await apiPost<{
          status: "pending" | "authorized" | "expired" | "error";
          error?: string;
        }>("/api/providers/openrouter/poll", { state: pkceFlow.state });
        if (cancelled) return;
        currentDelay = 2;

        if (res.status === "authorized") {
          setPkceFlow(null);
          setFlowError(null);
          toast.success(tRef.current("provider_key_saved", { name: provider.name }));
          await fetchAndPersistModels(provider.id, provider.name, tRef.current);
          return;
        }
        if (res.status === "pending") {
          scheduleNext(2);
          return;
        }
        setPkceFlow(null);
        setFlowError(
          res.status === "expired"
            ? tRef.current("openrouter_code_expired")
            : res.error || tRef.current("openrouter_auth_failed"),
        );
      } catch {
        if (cancelled) return;
        currentDelay = Math.min(Math.max(currentDelay * 2, 2), 60);
        scheduleNext(currentDelay);
      }
    };

    scheduleNext(2);
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [pkceFlow, provider.id, provider.name]);

  if (keyInfo?.hasKey) {
    return (
      <div className="mt-3 grid gap-2">
        <ProviderActions
          provider={provider}
          connected
          removeSuccessMessage={t("provider_key_removed", { name: provider.name })}
        />
        <ProviderModels key="connected" provider={provider.id} keyInfo={keyInfo} />
      </div>
    );
  }

  return (
    <div className="mt-3 grid gap-2.5">
      {!pkceFlow ? (
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="default"
              className="h-8 gap-1.5 text-xs"
              onClick={startPkceFlow}
              disabled={starting}
            >
              {starting ? <Loader2 className="size-3.5 animate-spin" /> : <Plug className="size-3.5" />}
              {t("openrouter_sign_in")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-8 text-xs text-muted-foreground gap-1"
              aria-expanded={tokenFallbackOpen}
              aria-controls={`openrouter-token-fallback-${provider.id}-section`}
              onClick={() => setTokenFallbackOpen((v) => !v)}
            >
              <KeyRound className="size-3" />
              {t("oauth_use_api_key_instead")}
            </Button>
          </div>

          {flowError && (
            <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive flex items-center justify-between gap-2">
              <span>{flowError}</span>
              <Button size="sm" variant="outline" className="h-6 text-[11px] shrink-0" onClick={startPkceFlow} disabled={starting}>
                {t("retry")}
              </Button>
            </div>
          )}

          {tokenFallbackOpen && (
            <div id={`openrouter-token-fallback-${provider.id}-section`} className="rounded-lg border bg-muted/20 p-2.5 grid gap-1">
              <Label htmlFor={`key-${provider.id}`} className="text-[11px]">
                {t("api_key_required")}
              </Label>
              <div className="flex gap-1.5">
                <Input
                  id={`key-${provider.id}`}
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={t("paste_api_key")}
                  className="h-8 text-xs font-mono flex-1"
                />
                <Button size="sm" className="h-8 bg-brand text-white hover:bg-brand/90" onClick={onSaveToken} disabled={saving}>
                  {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                  {t("save")}
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-lg border border-brand/40 bg-brand/[0.03] p-3 grid gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium inline-flex items-center gap-1.5">
              <Loader2 className="size-3.5 animate-spin" />
              {t("openrouter_complete_in_browser")}
            </span>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 text-[11px] text-muted-foreground"
              onClick={() => setPkceFlow(null)}
            >
              {t("cancel")}
            </Button>
          </div>
          {popupBlocked && (
            <p className="text-[11px] text-muted-foreground">{t("openrouter_popup_blocked")}</p>
          )}
          {isSafeVerificationUri(pkceFlow.authUrl) && (
            <a
              href={pkceFlow.authUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex w-fit items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-white hover:bg-brand/90"
            >
              {t("openrouter_reopen")} <ExternalLink className="size-3" />
            </a>
          )}
        </div>
      )}
    </div>
  );
}

const ProviderCard = React.memo(function ProviderCard({ provider, keyInfo }: { provider: ProviderInfo; keyInfo?: ProviderKeyDTO }) {
  const { t } = useTranslation();
  const save = useAppStore((s) => s.saveProviderKey);

  const [apiKey, setApiKey] = React.useState("");
  // Empty means "use the provider's registry endpoint"; only an explicit
  // override is persisted, so endpoint migrations reach existing installs.
  const [baseUrl, setBaseUrl] = React.useState(keyInfo?.baseUrl ?? "");
  const [saving, setSaving] = React.useState(false);

  const effectiveBaseUrl = baseUrl.trim() || keyInfo?.baseUrl || provider.baseUrl || "";
  const isLocal = isLocalProvider(provider.id, effectiveBaseUrl);

  const saveKey = async () => {
    const trimmedKey = apiKey.trim();
    if (!trimmedKey && !isLocal) {
      toast.error(t("enter_api_key"));
      return;
    }
    setSaving(true);
    try {
      const trimmedBase = baseUrl.trim();
      const normalizedBaseUrl =
        provider.id === "github-copilot" && trimmedBase && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmedBase)
          ? `https://${trimmedBase}`
          : trimmedBase;
      const req: SaveKeyRequest = {
        provider: provider.id,
        apiKey: trimmedKey || "not-needed",
        baseUrl: normalizedBaseUrl || undefined,
      };
      await save(req);
      toast.success(t("provider_key_saved", { name: provider.name }));
      setApiKey("");

      // Automatically fetch models from the provider and save them so they are synced
      await fetchAndPersistModels(
        provider.id,
        provider.name,
        t,
        isLocal ? effectiveBaseUrl : undefined,
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("provider_key_save_failed"));
    } finally {
      setSaving(false);
    }
  };

  // Keyless local model servers take no credential: connecting stores an empty
  // key (plus an optional endpoint override) and pulls the live model list.
  const connectKeyless = async () => {
    setSaving(true);
    try {
      const targetUrl = baseUrl.trim() || provider.baseUrl || undefined;
      await save({ provider: provider.id, apiKey: "", baseUrl: baseUrl.trim() || undefined });
      toast.success(t("provider_key_saved", { name: provider.name }));
      await fetchAndPersistModels(
        provider.id,
        provider.name,
        t,
        isLocal ? targetUrl : undefined,
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("provider_key_save_failed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-lg border bg-card/40 p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <ProviderLogo providerId={provider.id} size={18} />
            <span className="text-sm font-medium">{provider.name}</span>
            {keyInfo?.hasKey ? (
              <Badge variant="secondary" className="text-[10px] h-4 gap-1 font-normal">
                <CheckCircle2 className="size-2.5 text-emerald-600 dark:text-emerald-400" />
                {t("filter_connected")}
              </Badge>
            ) : provider.free && provider.requiresKey ? (
              <Badge variant="outline" className="text-[10px] h-4 text-muted-foreground font-normal">
                {t("token_required")}
              </Badge>
            ) : provider.free ? (
              <Badge variant="secondary" className="text-[10px] h-4 font-normal">
                {t("filter_free_tier")}
              </Badge>
            ) : null}
            {isLocal && (
              <Badge variant="outline" className="text-[10px] h-4 font-normal text-emerald-700 dark:text-emerald-400 border-emerald-500/30">
                {t("badge_local")}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground mt-1">{(() => { const k = `provider_desc_${provider.id}`; const v = t(k); return v !== k ? v : provider.description; })()}</p>
          {keyInfo?.keyHint && (
            <p className="text-[11px] font-mono text-muted-foreground mt-1">
              {t("key_hint_prefix", { hint: keyInfo.keyHint })}
            </p>
          )}
        </div>
        {provider.docsUrl && (
          <a
            href={provider.docsUrl}
            target="_blank"
            rel="noreferrer"
            className="text-[11px] text-brand hover:underline inline-flex items-center gap-1 shrink-0"
          >
            {t("docs")} <ExternalLink className="size-3" />
          </a>
        )}
      </div>

      {provider.id === "puter" ? (
        <div className="mt-3 grid gap-2">
          {keyInfo?.hasKey ? (
            <ProviderActions
              provider={provider}
              connected
              removeSuccessMessage={t("puter_disconnected")}
            />
          ) : (
            <div className="grid gap-2">
              <p className="text-[11px] text-muted-foreground">
                {/* Site labels (Account / Create token) intentionally stay in
                    English — they mirror puter.com's own UI labels. */}
                {t("puter_help_go")}{" "}
                <a href="https://puter.com/dashboard#account" target="_blank" rel="noreferrer" className="text-brand hover:underline">
                  puter.com/dashboard
                </a>{" "}
                {t("puter_help_then")}
              </p>
              <div className="flex gap-1.5">
                <Input
                  id={`key-${provider.id}`}
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={t("puter_token_placeholder")}
                  className="h-8 text-xs font-mono flex-1"
                />
                <Button size="sm" variant="secondary" className="h-8" onClick={saveKey} disabled={saving}>
                  {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                  {t("save")}
                </Button>
              </div>
            </div>
          )}
          <ProviderModels provider={provider.id} keyInfo={keyInfo} />
        </div>
      ) : provider.id === "github-copilot" ? (
        <CopilotAuthPanel
          provider={provider}
          keyInfo={keyInfo}
          apiKey={apiKey}
          setApiKey={setApiKey}
          baseUrl={baseUrl}
          setBaseUrl={setBaseUrl}
          saving={saving}
          onSaveToken={saveKey}
        />
      ) : provider.id === "kilo" ? (
        <KiloAuthPanel
          provider={provider}
          keyInfo={keyInfo}
          apiKey={apiKey}
          setApiKey={setApiKey}
          saving={saving}
          onSaveToken={saveKey}
        />
      ) : provider.id === "openrouter" ? (
        <OpenRouterAuthPanel
          provider={provider}
          keyInfo={keyInfo}
          apiKey={apiKey}
          setApiKey={setApiKey}
          saving={saving}
          onSaveToken={saveKey}
        />
      ) : !provider.requiresKey ? (
        <div className="mt-3 grid gap-2">
          <div className="flex items-end gap-1.5">
            <div className="grid gap-1 flex-1">
              <Label htmlFor={`base-${provider.id}`} className="text-[11px]">
                {t("base_url")}
              </Label>
              <Input
                id={`base-${provider.id}`}
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder={provider.baseUrl ?? "http://localhost:11434/v1"}
                className="h-8 text-xs font-mono"
              />
            </div>
            <Button size="sm" variant="secondary" className="h-8" onClick={connectKeyless} disabled={saving}>
              {saving ? <Loader2 className="size-3.5 animate-spin" /> : keyInfo?.hasKey ? <Save className="size-3.5" /> : <Plug className="size-3.5" />}
              {keyInfo?.hasKey ? t("save") : t("connect")}
            </Button>
          </div>
          {keyInfo?.hasKey && (
            <>
              <ProviderActions
                provider={provider}
                connected
                removeSuccessMessage={t("provider_key_removed", { name: provider.name })}
              />
              <ProviderModels provider={provider.id} keyInfo={keyInfo} />
            </>
          )}
        </div>
      ) : (
        <div className="mt-3 grid gap-2">
          <div className="grid gap-1">
            <Label htmlFor={`key-${provider.id}`} className="text-[11px]">
              {isLocal ? t("api_key_optional") : t("api_key_required")}
            </Label>
            <div className="flex gap-1.5">
              <Input
                id={`key-${provider.id}`}
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={
                  keyInfo?.hasKey
                    ? `•••••••• (${t("saved")})`
                    : isLocal
                      ? t("local_key_not_needed")
                      : t("paste_api_key")
                }
                className="h-8 text-xs font-mono"
              />
              <Button size="sm" variant="secondary" className="h-8" onClick={saveKey} disabled={saving}>
                {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                {t("save")}
              </Button>
            </div>
          </div>
          {(provider.id.startsWith("custom") || !provider.baseUrl) && (
            <div className="grid gap-1">
              <Label htmlFor={`base-${provider.id}`} className="text-[11px]">
                {t("base_url")}
              </Label>
              <Input
                id={`base-${provider.id}`}
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder={provider.baseUrl ?? "https://api.example.com/v1"}
                className="h-8 text-xs font-mono"
              />
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <ProviderActions
              provider={provider}
              connected={!!keyInfo?.hasKey}
              removeSuccessMessage={t("provider_key_removed", { name: provider.name })}
            />
          </div>
          <ProviderModels provider={provider.id} keyInfo={keyInfo} />
        </div>
      )}
    </div>
  );
});