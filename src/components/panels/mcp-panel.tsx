"use client";

import * as React from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Plus,
  Plug,
  Trash2,
  ChevronDown,
  Loader2,
  Server,
  Store,
  Search,
  RefreshCw,
  Pencil,
  ShieldCheck,
  KeyRound,
  ExternalLink,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { useAppStore } from "@/stores/app-store";
import { apiGet, ApiRequestError } from "@/lib/api-client";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/hooks/use-translation";
import type { McpServerDTO, McpTransport, CreateMcpServerRequest } from "@/lib/types";

interface McpRegistryEnvVar {
  name: string;
  description?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  default?: string;
}

interface McpRegistryServerEntry {
  id: string;
  name: string;
  title: string;
  description: string;
  version: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  envVars: McpRegistryEnvVar[];
  repositoryUrl?: string;
  packageName?: string;
  official?: boolean;
}

interface RegistryResponse {
  servers: McpRegistryServerEntry[];
  nextCursor: string | null;
  source: "registry" | "cache" | "fallback";
  warning?: string;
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

export function McpPanel() {
  const { t } = useTranslation();
  const servers = useAppStore((s) => s.mcpServers);
  const create = useAppStore((s) => s.createMcpServer);
  const update = useAppStore((s) => s.updateMcpServer);
  const connect = useAppStore((s) => s.connectMcpServer);
  const disconnect = useAppStore((s) => s.disconnectMcpServer);
  const remove = useAppStore((s) => s.deleteMcpServer);

  const [tab, setTab] = React.useState<"installed" | "discover">("installed");
  const [addOpen, setAddOpen] = React.useState(false);
  const [editTarget, setEditTarget] = React.useState<McpServerDTO | null>(null);
  const [configureEntry, setConfigureEntry] = React.useState<McpRegistryServerEntry | null>(null);
  const [deleteId, setDeleteId] = React.useState<string | null>(null);
  const [busyIds, setBusyIds] = React.useState<Record<string, boolean>>({});

  // Discover store state
  const [storeQuery, setStoreQuery] = React.useState("");
  const [storeTransport, setStoreTransport] = React.useState<string>("all");
  const [storeServers, setStoreServers] = React.useState<McpRegistryServerEntry[]>([]);
  const [storeSource, setStoreSource] = React.useState<string>("registry");
  const [storeWarning, setStoreWarning] = React.useState<string | null>(null);
  const [nextCursor, setNextCursor] = React.useState<string | null>(null);
  const [loadingStore, setLoadingStore] = React.useState(false);

  const existingNames = React.useMemo(
    () => new Set(servers.map((s) => s.name.trim().toLowerCase())),
    [servers],
  );

  const fetchRegistry = React.useCallback(
    async (opts?: { cursor?: string; append?: boolean; refresh?: boolean }) => {
      setLoadingStore(true);
      try {
        const params = new URLSearchParams();
        if (storeQuery.trim()) params.set("q", storeQuery.trim());
        if (storeTransport !== "all") params.set("transport", storeTransport);
        if (opts?.cursor) params.set("cursor", opts.cursor);
        if (opts?.refresh) params.set("refresh", "1");

        const data = await apiGet<RegistryResponse>(
          `/api/mcp/registry?${params.toString()}`,
        );
        setStoreServers((prev) =>
          opts?.append ? [...prev, ...data.servers] : data.servers,
        );
        setNextCursor(data.nextCursor);
        setStoreSource(data.source);
        setStoreWarning(data.warning ?? null);
      } catch (e) {
        const msg = e instanceof ApiRequestError ? e.message : "Failed to load MCP registry";
        toast.error(msg);
      } finally {
        setLoadingStore(false);
      }
    },
    [storeQuery, storeTransport],
  );

  React.useEffect(() => {
    if (tab !== "discover") return;
    const handle = setTimeout(() => {
      void fetchRegistry();
    }, 200);
    return () => clearTimeout(handle);
  }, [tab, fetchRegistry]);

  const handleConnect = async (server: McpServerDTO) => {
    setBusyIds((m) => ({ ...m, [server.id]: true }));
    try {
      const ok = await connect(server.id);
      if (ok) {
        toast.success(t("server_connected", { name: server.name }));
      }
    } finally {
      setBusyIds((m) => ({ ...m, [server.id]: false }));
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-3 py-2 border-b">
        <div className="flex items-center gap-2 min-w-0">
          <Plug className="size-4 text-brand shrink-0" />
          <span className="text-sm font-medium truncate">
            <bdi>{t("mcp_servers")}</bdi>
          </span>
          <Badge variant="secondary" className="text-[10px] font-mono shrink-0">
            {servers.length}
          </Badge>
        </div>
        <Button
          size="sm"
          variant="outline"
          className="h-7 gap-1 text-xs shrink-0"
          onClick={() => setAddOpen(true)}
        >
          <Plus className="size-3.5" /> {t("add")}
        </Button>
      </div>

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as "installed" | "discover")}
        className="flex-1 flex flex-col min-h-0"
      >
        <div className="px-3 pt-2">
          <TabsList className="w-full h-8">
            <TabsTrigger value="installed" className="flex-1 text-xs">
              {t("installed")} ({servers.length})
            </TabsTrigger>
            <TabsTrigger value="discover" className="flex-1 text-xs gap-1">
              <Store className="size-3" /> Discover Store
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="installed" className="flex-1 min-h-0 mt-0">
          <ScrollArea className="h-full">
            <div className="p-3 space-y-2">
              {servers.length === 0 ? (
                <EmptyMcp
                  onAdd={() => setAddOpen(true)}
                  onBrowse={() => setTab("discover")}
                />
              ) : (
                <AnimatePresence initial={false}>
                  {servers.map((s) => (
                    <ServerRow
                      key={s.id}
                      server={s}
                      busy={Boolean(busyIds[s.id])}
                      onConnect={() => handleConnect(s)}
                      onDisconnect={() => disconnect(s.id)}
                      onEdit={() => setEditTarget(s)}
                      onDelete={() => setDeleteId(s.id)}
                    />
                  ))}
                </AnimatePresence>
              )}
            </div>
          </ScrollArea>
        </TabsContent>

        <TabsContent value="discover" className="flex-1 min-h-0 mt-0 flex flex-col">
          <div className="px-3 pt-2 pb-2 space-y-2 border-b">
            <div className="flex items-center gap-1.5">
              <div className="relative flex-1">
                <Search className="absolute start-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
                <Input
                  placeholder="Search official MCP Registry..."
                  value={storeQuery}
                  onChange={(e) => setStoreQuery(e.target.value)}
                  className="h-8 ps-8 text-xs"
                />
              </div>
              <Select value={storeTransport} onValueChange={setStoreTransport}>
                <SelectTrigger className="h-8 w-[124px] text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All transports</SelectItem>
                  <SelectItem value="stdio">stdio</SelectItem>
                  <SelectItem value="streamable-http">streamable-http</SelectItem>
                  <SelectItem value="sse">sse</SelectItem>
                </SelectContent>
              </Select>
              <Button
                size="icon"
                variant="outline"
                className="h-8 w-8 shrink-0"
                onClick={() => void fetchRegistry({ refresh: true })}
                disabled={loadingStore}
                title="Refresh registry"
              >
                <RefreshCw className={cn("size-3.5", loadingStore && "animate-spin")} />
              </Button>
            </div>
            <div className="flex items-center justify-between text-[10px] text-muted-foreground">
              <span>
                Source:{" "}
                <strong className="font-medium text-foreground">
                  {storeSource === "fallback"
                    ? "Curated Offline Packages"
                    : "registry.modelcontextprotocol.io"}
                </strong>
              </span>
              {storeWarning && (
                <span className="text-amber-500 truncate max-w-[60%]" title={storeWarning}>
                  Offline mode
                </span>
              )}
            </div>
          </div>

          <ScrollArea className="flex-1 min-h-0">
            <div className="p-3 space-y-2">
              {loadingStore && storeServers.length === 0 ? (
                <div className="flex items-center justify-center py-8 text-xs text-muted-foreground gap-2">
                  <Loader2 className="size-4 animate-spin" /> Loading MCP Registry...
                </div>
              ) : storeServers.length === 0 ? (
                <div className="rounded-lg border border-dashed p-6 text-center text-xs text-muted-foreground">
                  No matching MCP servers found. Try a broader search or add a custom server.
                </div>
              ) : (
                <>
                  {storeServers.map((entry) => {
                    const alreadyExists = existingNames.has(entry.name.trim().toLowerCase());
                    const secretCount = entry.envVars.filter((v) => v.isRequired || v.isSecret).length;
                    return (
                      <div
                        key={entry.id}
                        className="rounded-lg border bg-background p-2.5 space-y-1.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 text-start">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-xs font-medium truncate">
                                <bdi>{entry.title}</bdi>
                              </span>
                              {entry.official && (
                                <Badge variant="secondary" className="text-[9px] h-4 gap-0.5">
                                  <ShieldCheck className="size-2.5 text-brand" /> Official
                                </Badge>
                              )}
                              <Badge variant="outline" className="text-[9px] h-4 font-mono">
                                {entry.transport}
                              </Badge>
                              {secretCount > 0 && (
                                <Badge variant="outline" className="text-[9px] h-4 gap-0.5 text-amber-500 border-amber-500/40">
                                  <KeyRound className="size-2.5" /> Config
                                </Badge>
                              )}
                            </div>
                            <p className="text-[11px] text-muted-foreground mt-0.5 line-clamp-2">
                              {entry.description || entry.packageName || entry.url}
                            </p>
                            {(entry.packageName || entry.url) && (
                              <div className="text-[10px] font-mono text-muted-foreground/80 truncate mt-1">
                                {entry.packageName || entry.url}
                              </div>
                            )}
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {safeHttpHref(entry.repositoryUrl) && (
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7"
                                asChild
                                title="View repository"
                              >
                                <a
                                  href={safeHttpHref(entry.repositoryUrl)}
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  <ExternalLink className="size-3" />
                                </a>
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant={alreadyExists ? "secondary" : "default"}
                              className="h-7 text-[11px] px-2.5"
                              onClick={() => setConfigureEntry(entry)}
                            >
                              {alreadyExists ? "Reconfigure" : "Configure"}
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  {nextCursor && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full h-8 text-xs"
                      disabled={loadingStore}
                      onClick={() =>
                        void fetchRegistry({ cursor: nextCursor, append: true })
                      }
                    >
                      {loadingStore ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        "Load more from Registry"
                      )}
                    </Button>
                  )}
                </>
              )}
            </div>
          </ScrollArea>
        </TabsContent>
      </Tabs>

      <ServerFormDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        title={t("add_mcp_server")}
        description={t("add_mcp_server_desc")}
        submitLabel={t("add_server")}
        onSubmit={async (req) => {
          const created = await create(req);
          if (created) {
            toast.success(t("server_added", { name: req.name }));
            const ok = await connect(created.id);
            if (ok) {
              toast.success(t("server_connected", { name: req.name }));
            }
            setAddOpen(false);
          }
        }}
      />

      <ServerFormDialog
        open={editTarget !== null}
        onOpenChange={(o) => !o && setEditTarget(null)}
        title={`Edit ${editTarget?.name ?? "MCP Server"}`}
        description="Update transport, command/URL, environment variables, or headers."
        submitLabel="Save & Reconnect"
        initialServer={editTarget ?? undefined}
        onSubmit={async (req) => {
          if (!editTarget) return;
          const updated = await update(editTarget.id, req);
          if (updated) {
            const ok = await connect(updated.id);
            if (ok) {
              toast.success(t("server_connected", { name: updated.name }));
            }
            setEditTarget(null);
          }
        }}
      />

      <ConfigureRegistryDialog
        entry={configureEntry}
        onClose={() => setConfigureEntry(null)}
        onInstall={async (req) => {
          const existing = servers.find(
            (s) => s.name.trim().toLowerCase() === req.name.trim().toLowerCase(),
          );
          const saved = existing ? await update(existing.id, req) : await create(req);
          if (saved) {
            if (!existing) {
              toast.success(t("server_added", { name: req.name }));
            }
            const ok = await connect(saved.id);
            if (ok) {
              toast.success(t("server_connected", { name: req.name }));
            }
            setConfigureEntry(null);
            setTab("installed");
          }
        }}
      />

      <AlertDialog open={deleteId !== null} onOpenChange={(o) => !o && setDeleteId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("remove_mcp_server_title")}</AlertDialogTitle>
            <AlertDialogDescription>{t("remove_mcp_server_desc")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={async () => {
                if (!deleteId) return;
                const ok = await remove(deleteId);
                setDeleteId(null);
                if (ok) {
                  toast.success(t("mcp_server_removed"));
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

function EmptyMcp({
  onAdd,
  onBrowse,
}: {
  onAdd: () => void;
  onBrowse: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="rounded-lg border border-dashed p-6 text-center">
      <Plug className="size-8 text-muted-foreground/50 mx-auto mb-2" />
      <div className="text-sm font-medium">{t("no_mcp_servers")}</div>
      <p className="mt-1 text-xs text-muted-foreground">{t("no_mcp_servers_desc")}</p>
      <div className="flex items-center justify-center gap-2 mt-3">
        <Button size="sm" variant="default" onClick={onBrowse} className="gap-1">
          <Store className="size-3.5" /> Browse MCP Store
        </Button>
        <Button size="sm" variant="outline" onClick={onAdd} className="gap-1">
          <Plus className="size-3.5" /> {t("add_server")}
        </Button>
      </div>
    </div>
  );
}

function ServerRow({
  server,
  busy,
  onConnect,
  onDisconnect,
  onEdit,
  onDelete,
}: {
  server: McpServerDTO;
  busy: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const status = server.status;
  const statusColor =
    status === "connected"
      ? "bg-brand"
      : status === "error"
        ? "bg-destructive"
        : "bg-muted-foreground/40";

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={{ duration: 0.15 }}
      className="rounded-lg border bg-background overflow-hidden"
    >
      <Collapsible>
        <div className="flex items-center gap-2 px-2.5 py-2">
          <span className={cn("size-2 rounded-full shrink-0", statusColor)} />
          <Server className="size-3.5 text-muted-foreground shrink-0" />
          <div className="flex-1 min-w-0 text-start">
            <div className="text-xs font-medium truncate">
              <bdi>{server.name}</bdi>
            </div>
            <div className="text-[10px] text-muted-foreground font-mono truncate flex items-center gap-1">
              <span>{server.transport}</span>
              <span>·</span>
              <bdi>{t("count_tools", { count: server.tools?.length ?? 0 })}</bdi>
            </div>
          </div>
          {status === "connected" ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-6 text-[11px]"
              disabled={busy}
              onClick={onDisconnect}
            >
              {t("disconnect")}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              className="h-6 text-[11px] gap-1"
              disabled={busy}
              onClick={onConnect}
            >
              {busy && <Loader2 className="size-3 animate-spin" />}
              {t("connect")}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="h-6 w-6 p-0"
            onClick={onEdit}
            aria-label="Edit"
            title="Edit configuration"
          >
            <Pencil className="size-3" />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-6 w-6 p-0 hover:text-destructive"
            onClick={onDelete}
            aria-label={t("delete")}
          >
            <Trash2 className="size-3" />
          </Button>
          <CollapsibleTrigger asChild>
            <Button size="sm" variant="ghost" className="h-6 w-6 p-0" aria-label={t("expand")}>
              <ChevronDown className="size-3" />
            </Button>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent>
          <div className="border-t bg-muted/20 px-2.5 py-2 text-xs space-y-1.5">
            {server.lastError && status === "error" && (
              <div className="rounded bg-destructive/10 text-destructive px-2 py-1 text-[11px] font-mono break-words">
                {server.lastError}
              </div>
            )}
            <div className="font-mono text-[10px] text-muted-foreground break-all">
              {server.transport === "stdio"
                ? `${server.command} ${(server.args ?? []).join(" ")}`
                : server.url}
            </div>
            {(server.tools?.length ?? 0) > 0 ? (
              <div className="space-y-1 pt-1">
                {server.tools!.map((tTool) => (
                  <div key={tTool.name} className="rounded border bg-background px-2 py-1">
                    <div className="font-mono text-[11px] text-foreground">{tTool.name}</div>
                    {tTool.description && (
                      <div className="text-[10px] text-muted-foreground mt-0.5">
                        {tTool.description}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-[11px] text-muted-foreground italic">
                {t("no_tools_registered")}
              </div>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </motion.div>
  );
}

function ConfigureRegistryDialog({
  entry,
  onClose,
  onInstall,
}: {
  entry: McpRegistryServerEntry | null;
  onClose: () => void;
  onInstall: (req: CreateMcpServerRequest) => Promise<void>;
}) {
  const [name, setName] = React.useState("");
  const [argsText, setArgsText] = React.useState("");
  const [urlText, setUrlText] = React.useState("");
  const [vars, setVars] = React.useState<Record<string, string>>({});
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    if (!entry) return;
    setName(entry.name);
    setArgsText((entry.args ?? []).join(" "));
    setUrlText(entry.url ?? "");
    const initial: Record<string, string> = {};
    for (const v of entry.envVars) {
      initial[v.name] = v.default ?? "";
    }
    setVars(initial);
  }, [entry]);

  if (!entry) return null;

  const submit = async () => {
    if (!name.trim()) {
      toast.error("Server name is required.");
      return;
    }
    for (const ev of entry.envVars) {
      if (ev.isRequired && !(vars[ev.name] ?? "").trim()) {
        toast.error(`${ev.name} is required.`);
        return;
      }
    }

    setSubmitting(true);
    try {
      const req: CreateMcpServerRequest = {
        name: name.trim(),
        transport: entry.transport,
      };
      if (entry.transport === "stdio") {
        req.command = entry.command || "npx";
        req.args = argsText
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map((arg) =>
            arg.replace(/\$\{([A-Z0-9_]+)\}/g, (match, key: string) =>
              vars[key]?.trim() ? vars[key].trim() : match,
            ),
          );
        const envObj: Record<string, string> = {};
        for (const [k, v] of Object.entries(vars)) {
          if (v.trim()) envObj[k] = v.trim();
        }
        if (Object.keys(envObj).length > 0) req.env = envObj;
      } else {
        req.url = urlText.trim();
        const headerObj: Record<string, string> = {};
        for (const [k, v] of Object.entries(vars)) {
          if (v.trim()) headerObj[k] = v.trim();
        }
        if (Object.keys(headerObj).length > 0) req.headers = headerObj;
      }
      await onInstall(req);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={entry !== null} onOpenChange={(o) => !submitting && !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-sm">{entry.title}</DialogTitle>
          <DialogDescription className="text-xs">
            Configure environment variables / credentials before connecting via{" "}
            <code className="font-mono">{entry.transport}</code>.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="grid gap-1.5 text-start">
            <Label htmlFor="reg-name">Server Name</Label>
            <Input
              id="reg-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="text-xs"
            />
          </div>

          {entry.transport === "stdio" ? (
            <div className="grid gap-1.5 text-start">
              <Label htmlFor="reg-args">
                Command (<code className="font-mono">{entry.command || "npx"}</code>) Arguments
              </Label>
              <Input
                id="reg-args"
                dir="ltr"
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
                className="font-mono text-xs"
              />
            </div>
          ) : (
            <div className="grid gap-1.5 text-start">
              <Label htmlFor="reg-url">Endpoint URL</Label>
              <Input
                id="reg-url"
                dir="ltr"
                value={urlText}
                onChange={(e) => setUrlText(e.target.value)}
                className="font-mono text-xs"
              />
            </div>
          )}

          {entry.envVars.length > 0 && (
            <div className="space-y-2.5 border-t pt-2">
              <div className="text-[11px] font-medium text-muted-foreground">
                {entry.transport === "stdio" ? "Environment Variables" : "Request Headers"}
              </div>
              {entry.envVars.map((ev) => (
                <div key={ev.name} className="grid gap-1 text-start">
                  <Label htmlFor={`ev-${ev.name}`} className="text-xs font-mono flex items-center gap-1">
                    {ev.name}
                    {ev.isRequired && <span className="text-destructive">*</span>}
                  </Label>
                  <Input
                    id={`ev-${ev.name}`}
                    type={ev.isSecret ? "password" : "text"}
                    dir="ltr"
                    value={vars[ev.name] ?? ""}
                    onChange={(e) =>
                      setVars((prev) => ({ ...prev, [ev.name]: e.target.value }))
                    }
                    placeholder={ev.description || ev.default || ev.name}
                    className="font-mono text-xs"
                  />
                </div>
              ))}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={submitting}>
            {submitting ? (
              <>
                <Loader2 className="size-4 animate-spin" /> Installing...
              </>
            ) : (
              "Install & Connect"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ServerFormDialog({
  open,
  onOpenChange,
  title,
  description,
  submitLabel,
  initialServer,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: string;
  description: string;
  submitLabel: string;
  initialServer?: McpServerDTO;
  onSubmit: (req: CreateMcpServerRequest) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [name, setName] = React.useState("");
  const [transport, setTransport] = React.useState<McpTransport>("stdio");
  const [command, setCommand] = React.useState("");
  const [args, setArgs] = React.useState("");
  const [env, setEnv] = React.useState("");
  const [url, setUrl] = React.useState("");
  const [headers, setHeaders] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    if (initialServer) {
      setName(initialServer.name);
      setTransport(initialServer.transport);
      setCommand(initialServer.command ?? "");
      setArgs((initialServer.args ?? []).join(" "));
      setEnv(
        initialServer.env
          ? Object.entries(initialServer.env)
              .map(([k, v]) => `${k}=${v}`)
              .join("\n")
          : "",
      );
      setUrl(initialServer.url ?? "");
      setHeaders(
        initialServer.headers
          ? Object.entries(initialServer.headers)
              .map(([k, v]) => `${k}: ${v}`)
              .join("\n")
          : "",
      );
    } else {
      setName("");
      setTransport("stdio");
      setCommand("");
      setArgs("");
      setEnv("");
      setUrl("");
      setHeaders("");
    }
  }, [open, initialServer]);

  const submit = async () => {
    if (!name.trim()) {
      toast.error(t("name_required"));
      return;
    }
    setSubmitting(true);
    const req: CreateMcpServerRequest = {
      name: name.trim(),
      transport,
    };
    if (transport === "stdio") {
      if (!command.trim()) {
        toast.error(t("command_required_stdio"));
        setSubmitting(false);
        return;
      }
      req.command = command.trim();
      req.args = args.trim() ? args.trim().split(/\s+/) : [];
      if (env.trim()) {
        const envObj: Record<string, string> = {};
        env
          .trim()
          .split("\n")
          .forEach((line) => {
            const i = line.indexOf("=");
            if (i > 0) envObj[line.slice(0, i).trim()] = line.slice(i + 1).trim();
          });
        if (Object.keys(envObj).length > 0) req.env = envObj;
      } else if (initialServer) {
        req.env = {};
      }
    } else {
      if (!url.trim()) {
        toast.error(t("url_required_http"));
        setSubmitting(false);
        return;
      }
      req.url = url.trim();
      if (headers.trim()) {
        const h: Record<string, string> = {};
        headers
          .trim()
          .split("\n")
          .forEach((line) => {
            const i = line.indexOf(":");
            if (i > 0) h[line.slice(0, i).trim()] = line.slice(i + 1).trim();
          });
        if (Object.keys(h).length > 0) req.headers = h;
      } else if (initialServer) {
        req.headers = {};
      }
    }
    try {
      await onSubmit(req);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !submitting && onOpenChange(o)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="grid gap-1.5 text-start">
            <Label htmlFor="mcp-name">{t("name_label")}</Label>
            <Input
              id="mcp-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="my-mcp-server"
              dir="auto"
            />
          </div>
          <div className="grid gap-1.5 text-start">
            <Label>{t("transport_label")}</Label>
            <Select value={transport} onValueChange={(v) => setTransport(v as McpTransport)}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="stdio">stdio</SelectItem>
                <SelectItem value="streamable-http">streamable-http</SelectItem>
                <SelectItem value="sse">sse</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {transport === "stdio" ? (
            <>
              <div className="grid gap-1.5 text-start">
                <Label htmlFor="mcp-command">{t("command")}</Label>
                <Input
                  id="mcp-command"
                  dir="ltr"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder="npx"
                  className="font-mono text-xs text-start"
                />
              </div>
              <div className="grid gap-1.5 text-start">
                <Label htmlFor="mcp-args">{t("args_label")}</Label>
                <Input
                  id="mcp-args"
                  dir="ltr"
                  value={args}
                  onChange={(e) => setArgs(e.target.value)}
                  placeholder="-y @modelcontextprotocol/server-filesystem ${WORKSPACE_DIR}"
                  className="font-mono text-xs text-start"
                />
              </div>
              <div className="grid gap-1.5 text-start">
                <Label htmlFor="mcp-env">{t("env_label")}</Label>
                <textarea
                  id="mcp-env"
                  dir="ltr"
                  value={env}
                  onChange={(e) => setEnv(e.target.value)}
                  placeholder={"API_KEY=abc123\nNODE_ENV=production"}
                  className="font-mono text-xs min-h-[60px] w-full rounded-md border border-input bg-transparent px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 text-start"
                />
              </div>
            </>
          ) : (
            <>
              <div className="grid gap-1.5 text-start">
                <Label htmlFor="mcp-url">{t("url_label")}</Label>
                <Input
                  id="mcp-url"
                  dir="ltr"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://example.com/mcp"
                  className="font-mono text-xs text-start"
                />
              </div>
              <div className="grid gap-1.5 text-start">
                <Label htmlFor="mcp-headers">{t("headers_label")}</Label>
                <textarea
                  id="mcp-headers"
                  dir="ltr"
                  value={headers}
                  onChange={(e) => setHeaders(e.target.value)}
                  placeholder={"Authorization: Bearer xyz"}
                  className="font-mono text-xs min-h-[60px] w-full rounded-md border border-input bg-transparent px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 text-start"
                />
              </div>
            </>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            {t("cancel")}
          </Button>
          <Button onClick={submit} disabled={submitting}>
            {submitting ? (
              <>
                <Loader2 className="size-4 animate-spin" /> {t("adding")}
              </>
            ) : (
              submitLabel
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
