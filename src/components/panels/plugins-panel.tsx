"use client";

import * as React from "react";
import { motion } from "framer-motion";
import {
  Puzzle,
  Plus,
  Trash2,
  Search,
  Store,
  KeyRound,
  Play,
  Loader2,
  Upload,
  Link2,
  FileCode2,
  ShieldAlert,
  ExternalLink,
  Activity,
} from "lucide-react";
import { IntegrationLogo } from "@/components/brand/integration-logo";
import { IntegrationContentRenderer } from "@/components/brand/integration-content";
import { IntegrationActivityFeed } from "@/components/panels/integration-activity-feed";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useAppStore } from "@/stores/app-store";
import { useTranslation } from "@/hooks/use-translation";
import { apiGet, apiPost, ApiRequestError } from "@/lib/api-client";
import { fetchWithInstanceToken } from "@/lib/instance-token";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import type { PluginDTO, IntegrationActivityEntry } from "@/lib/types";

function resolvePluginHomepage(plugin: PluginDTO): string | undefined {
  if (plugin.sourceUrl) return plugin.sourceUrl;
  const manifestHomepage = plugin.manifest?.homepage;
  return typeof manifestHomepage === "string" ? manifestHomepage : undefined;
}

const MODAL_CONTENT_CLASS = "max-h-[85vh] flex flex-col gap-0 p-0 overflow-hidden";
const MODAL_HEADER_CLASS = "shrink-0 border-b px-6 pt-5 pb-3 pe-10";
const MODAL_BODY_CLASS = "min-h-0 flex-1 overflow-y-auto px-6 py-4";
const MODAL_FOOTER_CLASS = "shrink-0 border-t px-6 py-4";

interface PluginConfigField {
  key: string;
  label?: string;
  description?: string;
  secret?: boolean;
  required?: boolean;
  default?: string;
}

interface PluginCatalogEntry {
  id: string;
  title: string;
  category: string;
  author: string;
  tags: string[];
  manifest: {
    name: string;
    version: string;
    description?: string;
    type: "plugin" | "skill";
    homepage?: string;
    configSchema?: PluginConfigField[];
    tools: Array<{
      name: string;
      description?: string;
      handler: string;
      endpoint?: string;
      command?: string;
      inputSchema?: Record<string, unknown>;
    }>;
  };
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

const STARTER_MANIFEST = JSON.stringify(
  {
    name: "custom-webhook",
    version: "1.0.0",
    description: "Send JSON payloads to an external HTTPS webhook.",
    type: "plugin",
    configSchema: [
      {
        key: "WEBHOOK_URL",
        label: "Webhook Endpoint",
        secret: true,
        required: true,
      },
    ],
    tools: [
      {
        name: "send_webhook",
        description: "Post a JSON event to WEBHOOK_URL",
        handler: "api",
        endpoint: "${WEBHOOK_URL}",
        method: "POST",
        inputSchema: {
          type: "object",
          properties: {
            message: { type: "string" },
          },
          required: ["message"],
        },
      },
    ],
  },
  null,
  2,
);

export function PluginsPanel() {
  const { t } = useTranslation();
  const plugins = useAppStore((s) => s.plugins);
  const refreshPlugins = useAppStore((s) => s.refreshPlugins);
  const toggle = useAppStore((s) => s.togglePlugin);
  const remove = useAppStore((s) => s.deletePlugin);
  const configurePlugin = useAppStore((s) => s.configurePlugin);
  const integrationActivity = useAppStore((s) => s.integrationActivity);
  const recordIntegrationActivity = useAppStore((s) => s.recordIntegrationActivity);

  const pluginRuns = React.useMemo(
    () => integrationActivity.filter((item) => item.kind === "plugin"),
    [integrationActivity],
  );
  const runningPluginCount = React.useMemo(
    () => pluginRuns.filter((item) => item.status === "running").length,
    [pluginRuns],
  );
  const latestRunningPluginId =
    runningPluginCount > 0
      ? pluginRuns.find((i) => i.status === "running" && i.source !== "manual")?.id
      : undefined;

  const [tab, setTab] = React.useState<"installed" | "store" | "activity">("installed");
  const lastSeenRunIdRef = React.useRef<string | undefined>(undefined);

  React.useEffect(() => {
    if (latestRunningPluginId && latestRunningPluginId !== lastSeenRunIdRef.current) {
      lastSeenRunIdRef.current = latestRunningPluginId;
      setTab("activity");
    }
  }, [latestRunningPluginId]);
  const [query, setQuery] = React.useState("");
  const [installOpen, setInstallOpen] = React.useState(false);

  // Config, test & delete dialogs
  const [configTarget, setConfigTarget] = React.useState<PluginDTO | null>(null);
  const [testTarget, setTestTarget] = React.useState<PluginDTO | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<PluginDTO | null>(null);

  // Store state
  const [catalog, setCatalog] = React.useState<PluginCatalogEntry[]>([]);
  const [storeQuery, setStoreQuery] = React.useState("");
  const [loadingStore, setLoadingStore] = React.useState(false);
  const [storeError, setStoreError] = React.useState<string | null>(null);
  const [storeInstallEntry, setStoreInstallEntry] =
    React.useState<PluginCatalogEntry | null>(null);
  const storeAbortRef = React.useRef<AbortController | null>(null);

  const installedNames = React.useMemo(
    () => new Set(plugins.map((p) => p.name.toLowerCase())),
    [plugins],
  );

  const loadCatalog = React.useCallback(async () => {
    storeAbortRef.current?.abort();
    const ac = new AbortController();
    storeAbortRef.current = ac;
    setLoadingStore(true);
    setStoreError(null);
    try {
      const qs = storeQuery.trim()
        ? `?q=${encodeURIComponent(storeQuery.trim())}`
        : "";
      const data = await apiGet<{ plugins: PluginCatalogEntry[] }>(
        `/api/plugins/catalog${qs}`,
        { signal: ac.signal },
      );
      if (ac.signal.aborted) return;
      setCatalog(data.plugins);
    } catch (e) {
      if (ac.signal.aborted || (e instanceof Error && e.name === "AbortError")) {
        return;
      }
      const msg = e instanceof Error && e.message ? e.message : "Failed to load plugins catalog";
      setStoreError(msg);
      toast.error(msg);
    } finally {
      if (!ac.signal.aborted) {
        setLoadingStore(false);
      }
    }
  }, [storeQuery]);

  React.useEffect(() => {
    if (tab !== "store") return;
    const handle = setTimeout(() => {
      void loadCatalog();
    }, 150);
    return () => {
      clearTimeout(handle);
      storeAbortRef.current?.abort();
    };
  }, [tab, loadCatalog]);

  const filtered = React.useMemo(() => {
    if (!query.trim()) return plugins;
    const q = query.toLowerCase();
    return plugins.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.description?.toLowerCase().includes(q),
    );
  }, [plugins, query]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-3 py-2 border-b">
        <div className="flex items-center gap-2">
          <Puzzle className="size-4 text-brand" />
          <span className="text-sm font-medium">{t("plugins")}</span>
          <Badge variant="secondary" className="text-[10px]">
            {plugins.length}
          </Badge>
        </div>
        <Button
          size="sm"
          variant="outline"
          className="h-7 gap-1 text-xs"
          onClick={() => setInstallOpen(true)}
        >
          <Plus className="size-3.5" /> Install
        </Button>
      </div>

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as "installed" | "store" | "activity")}
        className="flex-1 flex flex-col min-h-0"
      >
        <div className="px-3 pt-2">
          <TabsList className="w-full h-8">
            <TabsTrigger value="installed" className="flex-1 text-xs">
              {t("installed")} ({plugins.length})
            </TabsTrigger>
            <TabsTrigger value="activity" className="flex-1 text-xs gap-1">
              <Activity className={cn("size-3", runningPluginCount > 0 && "text-brand animate-pulse")} />
              Live
              {pluginRuns.length > 0 && (
                <span className="font-mono text-[10px] opacity-80">({pluginRuns.length})</span>
              )}
              {runningPluginCount > 0 && (
                <span className="size-1.5 rounded-full bg-brand animate-pulse shrink-0" aria-hidden />
              )}
            </TabsTrigger>
            <TabsTrigger value="store" className="flex-1 text-xs gap-1">
              <Store className="size-3" /> Plugins Store
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="activity" className="flex-1 min-h-0 mt-0">
          <IntegrationActivityFeed kind="plugin" />
        </TabsContent>

        <TabsContent value="installed" className="flex-1 min-h-0 mt-0 flex flex-col">
          <div className="px-3 pt-2 pb-1">
            <div className="relative">
              <Search className="absolute start-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
              <Input
                placeholder={t("search_plugins_placeholder")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-8 ps-8 text-xs"
              />
            </div>
          </div>

          <ScrollArea className="flex-1 min-h-0">
            <div className="p-3 space-y-2">
              {filtered.length === 0 ? (
                <div className="rounded-lg border border-dashed p-5 text-center space-y-2">
                  <Puzzle className="size-7 text-muted-foreground/50 mx-auto" />
                  <div className="text-xs font-medium">
                    {query ? t("no_matches") : t("no_plugins_installed")}
                  </div>
                  {!query && (
                    <div className="flex justify-center gap-2 pt-1">
                      <Button
                        size="sm"
                        className="h-7 text-xs gap-1"
                        onClick={() => setTab("store")}
                      >
                        <Store className="size-3" /> Browse Store
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs gap-1"
                        onClick={() => setInstallOpen(true)}
                      >
                        <Plus className="size-3" /> Install Manifest
                      </Button>
                    </div>
                  )}
                </div>
              ) : (
                filtered.map((p) => (
                  <PluginRow
                    key={p.id}
                    plugin={p}
                    onToggle={async (v) => {
                      await toggle(p.id, v);
                      await refreshPlugins();
                    }}
                    onConfigure={() => setConfigTarget(p)}
                    onTest={() => setTestTarget(p)}
                    onDelete={() => setDeleteTarget(p)}
                  />
                ))
              )}
            </div>
          </ScrollArea>
        </TabsContent>

        <TabsContent value="store" className="flex-1 min-h-0 mt-0 flex flex-col">
          <div className="px-3 pt-2 pb-1">
            <div className="relative">
              <Search className="absolute start-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
              <Input
                placeholder="Search verified plugin manifests..."
                value={storeQuery}
                onChange={(e) => setStoreQuery(e.target.value)}
                className="h-8 ps-8 text-xs"
              />
            </div>
          </div>

          <ScrollArea className="flex-1 min-h-0">
            <div className="p-3 space-y-2">
              {loadingStore && catalog.length === 0 ? (
                <div className="flex items-center justify-center py-8 text-xs text-muted-foreground gap-2">
                  <Loader2 className="size-4 animate-spin" /> Loading plugins catalog...
                </div>
              ) : storeError && catalog.length === 0 ? (
                <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-center space-y-2">
                  <div className="text-xs text-destructive">{storeError}</div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={() => void loadCatalog()}
                  >
                    {t("retry")}
                  </Button>
                </div>
              ) : catalog.length === 0 ? (
                <div className="rounded-lg border border-dashed p-6 text-center text-xs text-muted-foreground">
                  No matching plugins found.
                </div>
              ) : (
                <>
                  {storeError && (
                    <div className="rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 flex items-center justify-between gap-2 text-xs text-destructive">
                      <span className="truncate">{storeError}</span>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => void loadCatalog()}
                      >
                        {t("retry")}
                      </Button>
                    </div>
                  )}
                  {catalog.map((entry) => {
                  const installed = installedNames.has(
                    entry.manifest.name.toLowerCase(),
                  );
                  const hasScript = entry.manifest.tools.some(
                    (tool) => tool.handler === "script",
                  );
                  const safeHomepage = safeHttpHref(entry.manifest.homepage);
                  return (
                    <div
                      key={entry.id}
                      className="rounded-lg border bg-background p-2.5 space-y-1.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex size-8 items-center justify-center rounded-lg border bg-muted/30 shrink-0 mt-0.5">
                          <IntegrationLogo
                            id={entry.id}
                            name={entry.manifest.name}
                            title={entry.title}
                            homepage={entry.manifest.homepage}
                            tags={entry.tags}
                            kind="plugin"
                            size={18}
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-medium">{entry.title}</span>
                            <Badge variant="outline" className="text-[9px] h-4 font-mono">
                              v{entry.manifest.version}
                            </Badge>
                            {hasScript && (
                              <Badge
                                variant="outline"
                                className="text-[9px] h-4 gap-0.5 text-amber-500 border-amber-500/40"
                              >
                                <ShieldAlert className="size-2.5" /> Local Script
                              </Badge>
                            )}
                          </div>
                          <p className="text-[11px] text-muted-foreground mt-0.5">
                            {entry.manifest.description}
                          </p>
                          <div className="flex items-center gap-1.5 mt-1 flex-wrap text-[10px] text-muted-foreground">
                            <span>{entry.manifest.tools.length} tool(s)</span>
                            {(entry.manifest.configSchema?.length ?? 0) > 0 && (
                              <span className="inline-flex items-center gap-0.5 text-amber-500">
                                <KeyRound className="size-2.5" /> Requires config
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {safeHomepage && (
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-7 w-7"
                              asChild
                            >
                              <a
                                href={safeHomepage}
                                target="_blank"
                                rel="noreferrer"
                              >
                                <ExternalLink className="size-3" />
                              </a>
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant={installed ? "secondary" : "default"}
                            className="h-7 text-[11px] px-2.5"
                            onClick={() => setStoreInstallEntry(entry)}
                          >
                            {installed ? "Reinstall" : "Install"}
                          </Button>
                        </div>
                      </div>
                    </div>
                  );
                })}
                </>
              )}
            </div>
          </ScrollArea>
        </TabsContent>
      </Tabs>

      <InstallPluginDialog
        open={installOpen}
        onOpenChange={setInstallOpen}
        onInstalled={async () => {
          await refreshPlugins();
          setInstallOpen(false);
          setTab("installed");
        }}
      />

      <StoreInstallDialog
        entry={storeInstallEntry}
        onClose={() => setStoreInstallEntry(null)}
        onInstalled={async () => {
          await refreshPlugins();
          setStoreInstallEntry(null);
          setTab("installed");
        }}
      />

      <PluginConfigDialog
        plugin={configTarget}
        onClose={() => setConfigTarget(null)}
        onSave={async (id, config) => {
          const updated = await configurePlugin(id, config);
          if (updated) {
            toast.success(`Saved encrypted config for ${updated.name}`);
            await refreshPlugins();
            setConfigTarget(null);
          }
        }}
      />

      <PluginTestDialog
        plugin={testTarget}
        onClose={() => setTestTarget(null)}
        onRecord={recordIntegrationActivity}
      />

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("delete")} {deleteTarget?.name}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This removes the plugin and its encrypted configuration from HermOS.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={async () => {
                if (!deleteTarget) return;
                const target = deleteTarget;
                setDeleteTarget(null);
                const ok = await remove(target.id);
                if (ok) {
                  toast.success(t("plugin_removed").replace("{name}", target.name));
                }
              }}
            >
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function PluginRow({
  plugin,
  onToggle,
  onConfigure,
  onTest,
  onDelete,
}: {
  plugin: PluginDTO;
  onToggle: (v: boolean) => void;
  onConfigure: () => void;
  onTest: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const toolCount = Array.isArray(plugin.manifest?.tools)
    ? plugin.manifest.tools.length
    : 0;

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={{ duration: 0.15 }}
      className="rounded-lg border bg-background p-2.5 space-y-2"
    >
      <div className="flex items-start gap-2">
        <div className="relative flex size-7 items-center justify-center rounded-md border bg-muted/30 shrink-0 mt-0.5">
          <IntegrationLogo
            name={plugin.name}
            homepage={resolvePluginHomepage(plugin)}
            kind="plugin"
            size={16}
          />
          <span
            className={cn(
              "absolute -bottom-0.5 -end-0.5 size-2 rounded-full ring-2 ring-background",
              plugin.enabled ? "bg-emerald-500" : "bg-muted-foreground/40",
            )}
          />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-xs font-medium truncate">{plugin.name}</span>
            <Badge variant="outline" className="text-[9px] h-3.5">
              {plugin.type}
            </Badge>
            <span className="text-[10px] text-muted-foreground font-mono">
              v{plugin.version}
            </span>
            {plugin.hasSecrets && (
              <Badge variant="secondary" className="text-[9px] h-3.5 gap-0.5">
                <KeyRound className="size-2.5 text-brand" /> Configured
              </Badge>
            )}
          </div>
          <div className="truncate text-[10px] text-muted-foreground mt-0.5">
            {plugin.description || plugin.source}
          </div>
        </div>
        <Switch
          checked={plugin.enabled}
          onCheckedChange={onToggle}
          aria-label={t("toggle_plugin").replace("{name}", plugin.name)}
        />
      </div>

      <div className="flex items-center gap-1.5 pt-1 border-t">
        <Button
          size="sm"
          variant="ghost"
          className="h-6 text-[11px] gap-1 px-2"
          onClick={onConfigure}
        >
          <KeyRound className="size-3" /> Config
        </Button>
        {toolCount > 0 && (
          <Button
            size="sm"
            variant="ghost"
            className="h-6 text-[11px] gap-1 px-2"
            disabled={!plugin.enabled}
            onClick={onTest}
          >
            <Play className="size-3" /> Test ({toolCount})
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="h-6 w-6 p-0 ms-auto hover:text-destructive"
          onClick={onDelete}
          aria-label={t("remove")}
        >
          <Trash2 className="size-3" />
        </Button>
      </div>
    </motion.div>
  );
}

function StoreInstallDialog({
  entry,
  onClose,
  onInstalled,
}: {
  entry: PluginCatalogEntry | null;
  onClose: () => void;
  onInstalled: () => Promise<void>;
}) {
  const [values, setValues] = React.useState<Record<string, string>>({});
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    if (!entry) return;
    const init: Record<string, string> = {};
    for (const f of entry.manifest.configSchema ?? []) {
      init[f.key] = f.default ?? "";
    }
    setValues(init);
  }, [entry]);

  if (!entry) return null;

  const submit = async () => {
    for (const f of entry.manifest.configSchema ?? []) {
      if (f.required && !(values[f.key] ?? "").trim()) {
        toast.error(`${f.label || f.key} is required.`);
        return;
      }
    }
    setSubmitting(true);
    try {
      const config: Record<string, string> = {};
      for (const [k, v] of Object.entries(values)) {
        if (v.trim()) config[k] = v.trim();
      }
      await apiPost("/api/plugins/install", {
        mode: "manifest",
        manifest: entry.manifest,
        source: "store",
        sourceUrl: entry.manifest.homepage,
        config: Object.keys(config).length > 0 ? config : undefined,
      });
      toast.success(`Installed plugin "${entry.manifest.name}"`);
      await onInstalled();
    } catch (e) {
      toast.error(e instanceof ApiRequestError ? e.message : "Install failed");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={entry !== null} onOpenChange={(o) => !submitting && !o && onClose()}>
      <DialogContent className={cn("sm:max-w-md", MODAL_CONTENT_CLASS)}>
        <DialogHeader className={MODAL_HEADER_CLASS}>
          <DialogTitle className="text-sm flex items-center gap-2">
            <IntegrationLogo
              id={entry.id}
              name={entry.manifest.name}
              title={entry.title}
              homepage={entry.manifest.homepage}
              tags={entry.tags}
              kind="plugin"
              size={18}
            />
            <span>{entry.title}</span>
          </DialogTitle>
          <DialogDescription className="text-xs">
            {entry.manifest.description}
          </DialogDescription>
        </DialogHeader>
        <div className={cn(MODAL_BODY_CLASS, "space-y-3")}>
          {(entry.manifest.configSchema ?? []).map((f) => (
            <div key={f.key} className="grid gap-1">
              <Label htmlFor={`cfg-${f.key}`} className="text-xs font-mono">
                {f.label || f.key}
                {f.required && <span className="text-destructive ms-0.5">*</span>}
              </Label>
              <Input
                id={`cfg-${f.key}`}
                type={f.secret ? "password" : "text"}
                dir="ltr"
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                value={values[f.key] ?? ""}
                onChange={(e) =>
                  setValues((prev) => ({ ...prev, [f.key]: e.target.value }))
                }
                placeholder={f.description || f.key}
                className="font-mono text-xs"
              />
            </div>
          ))}
          {(!entry.manifest.configSchema || entry.manifest.configSchema.length === 0) && (
            <p className="text-xs text-muted-foreground">
              Exposes {entry.manifest.tools.length} tool(s). All credentials and subprocesses remain sandboxed.
            </p>
          )}
        </div>
        <DialogFooter className={MODAL_FOOTER_CLASS}>
          <Button variant="outline" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={submitting}>
            {submitting ? (
              <>
                <Loader2 className="size-4 animate-spin" /> Installing...
              </>
            ) : (
              "Install Plugin"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PluginConfigDialog({
  plugin,
  onClose,
  onSave,
}: {
  plugin: PluginDTO | null;
  onClose: () => void;
  onSave: (id: string, config: Record<string, unknown>) => Promise<void>;
}) {
  const [entries, setEntries] = React.useState<Array<{ key: string; value: string; secret: boolean }>>([]);
  const [newKey, setNewKey] = React.useState("");
  const [newVal, setNewVal] = React.useState("");
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    if (!plugin) return;
    const rows: Array<{ key: string; value: string; secret: boolean }> = [];
    const seen = new Set<string>();
    const schema = plugin.configSchema ?? {};
    for (const [k, rawMeta] of Object.entries(schema)) {
      const meta: Partial<PluginConfigField> =
        rawMeta && typeof rawMeta === "object" ? (rawMeta as PluginConfigField) : {};
      const existingVal =
        plugin.config && typeof plugin.config[k] === "string"
          ? String(plugin.config[k])
          : "";
      rows.push({ key: k, value: existingVal, secret: Boolean(meta.secret) });
      seen.add(k);
    }
    if (plugin.config) {
      for (const [k, v] of Object.entries(plugin.config)) {
        if (seen.has(k)) continue;
        rows.push({
          key: k,
          value: typeof v === "string" ? v : JSON.stringify(v),
          secret: /key|secret|token|password|auth/i.test(k),
        });
      }
    }
    setEntries(rows);
    setNewKey("");
    setNewVal("");
  }, [plugin]);

  if (!plugin) return null;

  const submit = async () => {
    setSaving(true);
    try {
      const payload: Record<string, string> = {};
      for (const item of entries) {
        if (item.key.trim()) payload[item.key.trim()] = item.value;
      }
      if (newKey.trim()) {
        payload[newKey.trim()] = newVal;
      }
      await onSave(plugin.id, payload);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={plugin !== null} onOpenChange={(o) => !saving && !o && onClose()}>
      <DialogContent className={cn("sm:max-w-md", MODAL_CONTENT_CLASS)}>
        <DialogHeader className={MODAL_HEADER_CLASS}>
          <DialogTitle className="text-sm">Configure {plugin.name}</DialogTitle>
          <DialogDescription className="text-xs">
            Secrets are AES-256-GCM encrypted at rest. Masked values (••••) remain unchanged unless replaced.
          </DialogDescription>
        </DialogHeader>
        <div className={cn(MODAL_BODY_CLASS, "space-y-3")}>
          {entries.map((entry, idx) => (
            <div key={entry.key} className="grid gap-1">
              <Label className="text-xs font-mono">{entry.key}</Label>
              <Input
                type={entry.secret && !entry.value.startsWith("••••") ? "password" : "text"}
                dir="ltr"
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                value={entry.value}
                onChange={(e) => {
                  const val = e.target.value;
                  setEntries((prev) =>
                    prev.map((row, i) => (i === idx ? { ...row, value: val } : row)),
                  );
                }}
                className="font-mono text-xs"
              />
            </div>
          ))}
          <div className="grid grid-cols-2 gap-2 pt-2 border-t">
            <Input
              placeholder="NEW_KEY"
              dir="ltr"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              value={newKey}
              onChange={(e) => setNewKey(e.target.value)}
              className="font-mono text-xs"
            />
            <Input
              placeholder="Value"
              type="password"
              dir="ltr"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              value={newVal}
              onChange={(e) => setNewVal(e.target.value)}
              className="font-mono text-xs"
            />
          </div>
        </div>
        <DialogFooter className={MODAL_FOOTER_CLASS}>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={saving}>
            {saving ? <Loader2 className="size-4 animate-spin" /> : "Save Config"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PluginTestDialog({
  plugin,
  onClose,
  onRecord,
}: {
  plugin: PluginDTO | null;
  onClose: () => void;
  onRecord: (entry: IntegrationActivityEntry) => void;
}) {
  const tools = React.useMemo(
    () =>
      Array.isArray(plugin?.manifest?.tools)
        ? (plugin.manifest.tools as Array<{
            name: string;
            description?: string;
            inputSchema?: Record<string, unknown>;
          }>)
        : [],
    [plugin],
  );
  const [selectedTool, setSelectedTool] = React.useState("");
  const [argsJson, setArgsJson] = React.useState("{}");
  const [running, setRunning] = React.useState(false);
  const [output, setOutput] = React.useState<unknown>(undefined);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (plugin) {
      setSelectedTool(tools[0]?.name ?? "");
      setArgsJson("{}");
      setOutput(undefined);
      setErrorMsg(null);
    }
  }, [plugin, tools]);

  if (!plugin) return null;

  const activeTool = tools.find((tool) => tool.name === selectedTool) ?? tools[0];

  const run = async () => {
    let parsed: Record<string, unknown>;
    try {
      const raw = argsJson.trim() ? JSON.parse(argsJson) : {};
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        setErrorMsg("Arguments must be a JSON object.");
        return;
      }
      parsed = raw as Record<string, unknown>;
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : "Invalid JSON arguments.");
      return;
    }
    setRunning(true);
    setOutput(undefined);
    setErrorMsg(null);
    const toolLabel = selectedTool || activeTool?.name || "default";
    const callId = `manual:plugin:${plugin.id}:${toolLabel}:${Date.now()}`;
    const startedAt = Date.now();
    onRecord({
      id: callId,
      kind: "plugin",
      name: plugin.name,
      tool: toolLabel,
      status: "running",
      args: parsed,
      source: "manual",
      startedAt,
    });
    try {
      const res = await apiPost<{ ok: boolean; result: unknown }>(
        `/api/plugins/${encodeURIComponent(plugin.id)}/test`,
        { toolName: selectedTool || undefined, args: parsed },
      );
      const finishedAt = Date.now();
      setOutput(res.result);
      onRecord({
        id: callId,
        kind: "plugin",
        name: plugin.name,
        tool: toolLabel,
        status: "done",
        args: parsed,
        result: res.result,
        durationMs: finishedAt - startedAt,
        source: "manual",
        startedAt,
        finishedAt,
      });
    } catch (e) {
      const finishedAt = Date.now();
      const msg = e instanceof Error ? e.message : String(e);
      setErrorMsg(msg);
      onRecord({
        id: callId,
        kind: "plugin",
        name: plugin.name,
        tool: toolLabel,
        status: "error",
        args: parsed,
        error: msg,
        durationMs: finishedAt - startedAt,
        source: "manual",
        startedAt,
        finishedAt,
      });
    } finally {
      setRunning(false);
    }
  };

  return (
    <Dialog open={plugin !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className={cn("sm:max-w-md", MODAL_CONTENT_CLASS)}>
        <DialogHeader className={MODAL_HEADER_CLASS}>
          <DialogTitle className="text-sm flex items-center gap-2">
            <IntegrationLogo
              name={plugin.name}
              homepage={resolvePluginHomepage(plugin)}
              kind="plugin"
              size={18}
            />
            <span>Test Plugin: {plugin.name}</span>
          </DialogTitle>
          <DialogDescription className="text-xs">
            Invoke a tool exposed by this plugin using its active encrypted config.
          </DialogDescription>
        </DialogHeader>
        <div className={cn(MODAL_BODY_CLASS, "space-y-3")}>
          {tools.length > 1 && (
            <div className="flex flex-wrap gap-1">
              {tools.map((tool) => (
                <Button
                  key={tool.name}
                  size="sm"
                  variant={selectedTool === tool.name ? "default" : "outline"}
                  className="h-7 text-[11px] font-mono"
                  onClick={() => {
                    setSelectedTool(tool.name);
                    setErrorMsg(null);
                  }}
                >
                  {tool.name}
                </Button>
              ))}
            </div>
          )}
          {activeTool && (activeTool.description || activeTool.inputSchema) && (
            <div className="rounded-md border bg-muted/20 p-2 space-y-1.5 text-[11px]">
              {activeTool.description && (
                <p className="text-muted-foreground">{activeTool.description}</p>
              )}
              {activeTool.inputSchema && (
                <pre className="max-h-28 overflow-y-auto font-mono text-[10px] text-foreground/80 whitespace-pre-wrap">
                  {JSON.stringify(activeTool.inputSchema, null, 2)}
                </pre>
              )}
            </div>
          )}
          <div className="grid gap-1">
            <Label className="text-xs">Arguments (JSON)</Label>
            <Textarea
              dir="ltr"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              autoComplete="off"
              value={argsJson}
              onChange={(e) => setArgsJson(e.target.value)}
              className="field-sizing-fixed min-h-[96px] max-h-48 resize-y overflow-y-auto text-xs font-mono"
            />
          </div>
          {(output !== undefined || errorMsg) && (
            <IntegrationContentRenderer
              value={output}
              error={errorMsg ?? undefined}
              maxHeightClass="max-h-48"
            />
          )}
        </div>
        <DialogFooter className={MODAL_FOOTER_CLASS}>
          <Button variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
          <Button size="sm" onClick={run} disabled={running}>
            {running ? (
              <>
                <Loader2 className="size-3.5 animate-spin" /> Running...
              </>
            ) : (
              <>
                <Play className="size-3.5" /> Execute
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function parseManifestObject(raw: string): {
  parsed: Record<string, unknown> | null;
  error: string | null;
} {
  if (!raw.trim()) {
    return { parsed: null, error: "Manifest JSON cannot be empty." };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { parsed: null, error: "Manifest must be a JSON object." };
    }
    return { parsed: parsed as Record<string, unknown>, error: null };
  } catch (err) {
    return {
      parsed: null,
      error: err instanceof Error ? err.message : "Invalid JSON syntax",
    };
  }
}

function InstallPluginDialog({
  open,
  onOpenChange,
  onInstalled,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onInstalled: () => Promise<void>;
}) {
  const [mode, setMode] = React.useState<"url" | "upload" | "manifest">("url");
  const [url, setUrl] = React.useState("");
  const [sha256, setSha256] = React.useState("");
  const [manifestJson, setManifestJson] = React.useState(STARTER_MANIFEST);
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    if (open) {
      setMode("url");
      setUrl("");
      setSha256("");
      setManifestJson(STARTER_MANIFEST);
    }
  }, [open]);

  const manifestValidation = React.useMemo(
    () => (mode === "manifest" ? parseManifestObject(manifestJson) : { parsed: null, error: null }),
    [mode, manifestJson],
  );

  const formatManifestJson = () => {
    const { parsed, error } = parseManifestObject(manifestJson);
    if (error || !parsed) {
      toast.error(error ?? "Invalid JSON syntax");
      return;
    }
    setManifestJson(JSON.stringify(parsed, null, 2));
  };

  const submit = async () => {
    setSubmitting(true);
    try {
      if (mode === "url") {
        if (!url.trim()) {
          toast.error("Enter a GitHub URL, npm:<package>, or manifest URL.");
          return;
        }
        await apiPost("/api/plugins/install", {
          mode: "url",
          url: url.trim(),
          expectedSha256: sha256.trim() || undefined,
        });
      } else if (mode === "manifest") {
        if (manifestValidation.error || !manifestValidation.parsed) {
          toast.error(manifestValidation.error ?? "Invalid JSON syntax");
          return;
        }
        await apiPost("/api/plugins/install", {
          mode: "manifest",
          manifest: manifestValidation.parsed,
          source: "custom-json",
        });
      }
      toast.success("Plugin installed successfully.");
      await onInstalled();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Plugin installation failed");
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpload = async (file: File | undefined) => {
    if (!file) return;
    setSubmitting(true);
    try {
      const form = new FormData();
      form.append("file", file);
      if (sha256.trim()) form.append("expectedSha256", sha256.trim());
      const res = await fetchWithInstanceToken("/api/plugins/install", {
        method: "POST",
        body: form,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Upload install failed");
      toast.success(`Installed plugin "${data.plugin.name}"`);
      await onInstalled();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Plugin upload failed");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !submitting && onOpenChange(o)}>
      <DialogContent className={cn("sm:max-w-xl", MODAL_CONTENT_CLASS)}>
        <DialogHeader className={MODAL_HEADER_CLASS}>
          <DialogTitle className="text-sm">Install HermOS Plugin</DialogTitle>
          <DialogDescription className="text-xs">
            Install a plugin bundle from GitHub, npm, a ZIP/JSON upload, or a hermos-plugin.json manifest.
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={mode}
          onValueChange={(v) => setMode(v as "url" | "upload" | "manifest")}
          className="flex min-h-0 flex-1 flex-col gap-0"
        >
          <div className="shrink-0 border-b bg-muted/20 px-6 py-3">
            <TabsList className="w-full h-8">
              <TabsTrigger value="url" className="flex-1 text-xs gap-1">
                <Link2 className="size-3" /> GitHub / npm / URL
              </TabsTrigger>
              <TabsTrigger value="upload" className="flex-1 text-xs gap-1">
                <Upload className="size-3" /> ZIP / JSON File
              </TabsTrigger>
              <TabsTrigger value="manifest" className="flex-1 text-xs gap-1">
                <FileCode2 className="size-3" /> Manifest JSON
              </TabsTrigger>
            </TabsList>
          </div>

          <div className={cn(MODAL_BODY_CLASS, "space-y-3")}>
            <TabsContent value="url" className="mt-0 space-y-2.5">
              <div className="grid gap-1">
                <Label htmlFor="plug-url" className="text-xs">
                  Plugin Source
                </Label>
                <Input
                  id="plug-url"
                  dir="ltr"
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://github.com/owner/repo or npm:@scope/hermos-plugin"
                  className="font-mono text-xs"
                />
              </div>
              <div className="grid gap-1">
                <Label htmlFor="plug-sha" className="text-xs">
                  Expected SHA-256 (optional)
                </Label>
                <Input
                  id="plug-sha"
                  dir="ltr"
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  value={sha256}
                  onChange={(e) => setSha256(e.target.value)}
                  placeholder="64-char hex checksum"
                  className="font-mono text-xs"
                />
              </div>
            </TabsContent>

            <TabsContent value="upload" className="mt-0 space-y-2.5">
              <label className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed p-6 cursor-pointer hover:bg-muted/30 transition-colors">
                <Upload className="size-5 text-brand" />
                <span className="text-xs font-medium">
                  Select .zip bundle or hermos-plugin.json
                </span>
                <input
                  type="file"
                  accept=".zip,.json"
                  className="hidden"
                  disabled={submitting}
                  onChange={(e) => void handleUpload(e.target.files?.[0])}
                />
              </label>
            </TabsContent>

            <TabsContent value="manifest" className="mt-0 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="plug-manifest-json" className="text-xs">
                  hermos-plugin.json
                </Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11px]"
                  onClick={formatManifestJson}
                  disabled={submitting || Boolean(manifestValidation.error)}
                >
                  Format JSON
                </Button>
              </div>
              <Textarea
                id="plug-manifest-json"
                dir="ltr"
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                autoComplete="off"
                wrap="off"
                aria-invalid={Boolean(manifestValidation.error)}
                value={manifestJson}
                onChange={(e) => setManifestJson(e.target.value)}
                className="field-sizing-fixed h-64 min-h-[160px] max-h-[42vh] w-full resize-y overflow-auto whitespace-pre text-xs font-mono leading-relaxed"
              />
              {manifestValidation.error && (
                <p role="alert" className="text-[11px] text-destructive">
                  {manifestValidation.error}
                </p>
              )}
            </TabsContent>
          </div>
        </Tabs>

        <DialogFooter className={MODAL_FOOTER_CLASS}>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            Cancel
          </Button>
          {mode !== "upload" && (
            <Button
              onClick={submit}
              disabled={submitting || (mode === "manifest" && Boolean(manifestValidation.error))}
            >
              {submitting ? (
                <>
                  <Loader2 className="size-4 animate-spin" /> Installing...
                </>
              ) : (
                "Install Plugin"
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
