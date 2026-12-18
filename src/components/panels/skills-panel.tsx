"use client";

import * as React from "react";
import { motion } from "framer-motion";
import {
  Sparkles,
  Play,
  Loader2,
  Bot,
  Plus,
  Store,
  FileText,
  Trash2,
  Upload,
  Link2,
  FolderOpen,
  Search,
  ExternalLink,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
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
import { apiGet, apiPost, apiDelete, ApiRequestError } from "@/lib/api-client";
import { fetchWithInstanceToken } from "@/lib/instance-token";
import { toast } from "sonner";
import { useTranslation } from "@/hooks/use-translation";
import type { PluginDTO } from "@/lib/types";

interface SkillCatalogEntry {
  id: string;
  name: string;
  title: string;
  description: string;
  author: string;
  category: string;
  sourceUrl: string;
  rawUrl?: string;
  tags: string[];
  allowedTools: string[];
  skillMarkdown: string;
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

const STARTER_SKILL_MD = [
  "---",
  "name: custom-workflow",
  "description: Concise guidance applied automatically when the agent works on this domain.",
  "version: 1.0.0",
  "allowed-tools: read_file search_files",
  "---",
  "",
  "# Workflow Guidelines",
  "",
  "1. Inspect existing conventions before modifying files.",
  "2. Write focused unit tests for every behavioral change.",
].join("\n");

export function SkillsPanel() {
  const { t } = useTranslation();
  const skills = useAppStore((s) => s.skills);
  const toggle = useAppStore((s) => s.togglePlugin);
  const setComposerDraft = useAppStore((s) => s.setComposerDraft);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const refreshSkills = useAppStore((s) => s.refreshSkills);

  const [tab, setTab] = React.useState<"installed" | "store">("installed");
  const [query, setQuery] = React.useState("");
  const [importOpen, setImportOpen] = React.useState(false);

  // Instructions drawer/modal
  const [viewing, setViewing] = React.useState<PluginDTO | null>(null);
  const [viewContent, setViewContent] = React.useState<string>("");

  // Test tool runner & delete confirmation
  const [invoke, setInvoke] = React.useState<PluginDTO | null>(null);
  const [invokeToolName, setInvokeToolName] = React.useState<string>("");
  const [input, setInput] = React.useState("");
  const [running, setRunning] = React.useState(false);
  const [result, setResult] = React.useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<PluginDTO | null>(null);

  // Catalog state
  const [catalog, setCatalog] = React.useState<SkillCatalogEntry[]>([]);
  const [catalogQuery, setCatalogQuery] = React.useState("");
  const [loadingCatalog, setLoadingCatalog] = React.useState(false);
  const [catalogError, setCatalogError] = React.useState<string | null>(null);
  const [installingId, setInstallingId] = React.useState<string | null>(null);
  const catalogAbortRef = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    void refreshSkills();
  }, [refreshSkills]);

  const loadCatalog = React.useCallback(async () => {
    catalogAbortRef.current?.abort();
    const ac = new AbortController();
    catalogAbortRef.current = ac;
    setLoadingCatalog(true);
    setCatalogError(null);
    try {
      const qs = catalogQuery.trim()
        ? `?q=${encodeURIComponent(catalogQuery.trim())}`
        : "";
      const data = await apiGet<{ skills: SkillCatalogEntry[] }>(
        `/api/skills/catalog${qs}`,
        { signal: ac.signal },
      );
      if (ac.signal.aborted) return;
      setCatalog(data.skills);
    } catch (e) {
      if (ac.signal.aborted || (e instanceof Error && e.name === "AbortError")) {
        return;
      }
      const msg = e instanceof Error && e.message ? e.message : "Failed to load skills catalog";
      setCatalogError(msg);
      toast.error(msg);
    } finally {
      if (!ac.signal.aborted) {
        setLoadingCatalog(false);
      }
    }
  }, [catalogQuery]);

  React.useEffect(() => {
    if (tab !== "store") return;
    const handle = setTimeout(() => {
      void loadCatalog();
    }, 150);
    return () => {
      clearTimeout(handle);
      catalogAbortRef.current?.abort();
    };
  }, [tab, loadCatalog]);

  const installedNames = React.useMemo(
    () => new Set(skills.map((s) => s.name.toLowerCase())),
    [skills],
  );

  const filteredInstalled = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.description ?? "").toLowerCase().includes(q),
    );
  }, [skills, query]);

  const openInstructions = async (skill: PluginDTO) => {
    setViewing(skill);
    const localInstr =
      skill.instructions ||
      (typeof skill.manifest?.instructions === "string"
        ? skill.manifest.instructions
        : "");
    setViewContent(localInstr || "Loading...");
    try {
      const res = await apiGet<{ skill: { instructions?: string } }>(
        `/api/skills/${encodeURIComponent(skill.id)}`,
      );
      setViewContent(res.skill.instructions || localInstr || skill.description || "");
    } catch {
      if (!localInstr) setViewContent(skill.description || "No instructions available.");
    }
  };

  const runTest = async () => {
    if (!invoke) return;
    setResult(null);
    setRunning(true);
    try {
      let parsedArgs: Record<string, unknown> = {};
      if (input.trim()) {
        try {
          parsedArgs = JSON.parse(input) as Record<string, unknown>;
        } catch {
          parsedArgs = { context: input };
        }
      }
      const res = await apiPost<{ ok: boolean; result: unknown }>(
        `/api/plugins/${encodeURIComponent(invoke.id)}/test`,
        { toolName: invokeToolName || undefined, args: parsedArgs },
      );
      setResult(JSON.stringify(res.result, null, 2));
    } catch (e) {
      setResult(
        `${t("error")}: ${e instanceof ApiRequestError ? e.message : String(e)}`,
      );
    } finally {
      setRunning(false);
    }
  };

  const handleInstallCatalogEntry = async (entry: SkillCatalogEntry) => {
    setInstallingId(entry.id);
    try {
      if (entry.skillMarkdown) {
        await apiPost("/api/skills/import", {
          mode: "markdown",
          name: entry.name,
          content: entry.skillMarkdown,
          sourceUrl: entry.sourceUrl,
        });
      } else if (entry.rawUrl || entry.sourceUrl) {
        await apiPost("/api/skills/import", {
          mode: "url",
          name: entry.name,
          url: entry.rawUrl || entry.sourceUrl,
        });
      }
      await refreshSkills();
      toast.success(`Installed skill "${entry.name}"`);
      setTab("installed");
    } catch (e) {
      toast.error(e instanceof ApiRequestError ? e.message : "Failed to install skill");
    } finally {
      setInstallingId(null);
    }
  };

  const requestDeleteSkill = (skill: PluginDTO) => {
    if (skill.id.startsWith("workspace:") || skill.id.startsWith("user:")) {
      toast.info("Workspace disk skills are managed in .agents/skills/ or .hermos/skills/.");
      return;
    }
    setDeleteTarget(skill);
  };

  const confirmDeleteSkill = async (skill: PluginDTO) => {
    try {
      await apiDelete(`/api/skills/${encodeURIComponent(skill.id)}`);
      await refreshSkills();
      toast.success(`Removed skill "${skill.name}"`);
    } catch (e) {
      toast.error(e instanceof ApiRequestError ? e.message : "Failed to remove skill");
    }
  };

  const invokeTools = React.useMemo(
    () =>
      Array.isArray(invoke?.manifest?.tools)
        ? (invoke.manifest.tools as Array<{
            name: string;
            description?: string;
            inputSchema?: Record<string, unknown>;
          }>)
        : [],
    [invoke],
  );
  const activeInvokeTool =
    invokeTools.find((tool) => tool.name === invokeToolName) ?? invokeTools[0];

  return (
    <div className="flex h-full flex-col bg-card">
      <div className="flex items-center justify-between px-3 py-2 border-b">
        <div className="flex items-center gap-2 min-w-0">
          <Sparkles className="size-4 text-brand shrink-0" />
          <span className="text-sm font-medium truncate">
            {t("skills_and_custom_tools")}
          </span>
          <Badge variant="secondary" className="text-[10px]">
            {skills.length}
          </Badge>
        </div>
        <Button
          size="sm"
          variant="outline"
          className="h-7 gap-1 text-xs shrink-0"
          onClick={() => setImportOpen(true)}
        >
          <Plus className="size-3.5" /> Import
        </Button>
      </div>

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as "installed" | "store")}
        className="flex-1 flex flex-col min-h-0"
      >
        <div className="px-3 pt-2">
          <TabsList className="w-full h-8">
            <TabsTrigger value="installed" className="flex-1 text-xs">
              {t("installed")} ({skills.length})
            </TabsTrigger>
            <TabsTrigger value="store" className="flex-1 text-xs gap-1">
              <Store className="size-3" /> Skills Store
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="installed" className="flex-1 min-h-0 mt-0 flex flex-col">
          <div className="px-3 pt-2 pb-1">
            <div className="relative">
              <Search className="absolute start-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
              <Input
                placeholder="Filter installed skills..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-8 ps-8 text-xs"
              />
            </div>
          </div>

          <ScrollArea className="flex-1 min-h-0">
            <div className="p-3 grid grid-cols-1 gap-2">
              {filteredInstalled.length === 0 ? (
                <div className="rounded-lg border border-dashed p-6 text-center space-y-2">
                  <Sparkles className="size-7 text-muted-foreground/50 mx-auto" />
                  <div className="text-xs font-medium">No SKILL.md skills installed yet</div>
                  <p className="text-[11px] text-muted-foreground">
                    Install real skills from the Skills Store or import a SKILL.md from GitHub, URL, or your workspace.
                  </p>
                  <div className="flex justify-center gap-2 pt-1">
                    <Button size="sm" onClick={() => setTab("store")} className="h-7 text-xs gap-1">
                      <Store className="size-3" /> Browse Store
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => setImportOpen(true)} className="h-7 text-xs gap-1">
                      <Plus className="size-3" /> Import SKILL.md
                    </Button>
                  </div>
                </div>
              ) : (
                filteredInstalled.map((skill) => {
                  const enabled = skill.enabled;
                  const manifestTools = Array.isArray(skill.manifest?.tools)
                    ? (skill.manifest.tools as Array<{ name: string; description?: string }>)
                    : [];
                  const isWorkspaceDisk =
                    skill.id.startsWith("workspace:") || skill.id.startsWith("user:");

                  return (
                    <motion.div
                      key={skill.id}
                      layout
                      initial={{ opacity: 0, y: 4 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.15 }}
                      className="rounded-lg border bg-background p-3 flex flex-col gap-2"
                    >
                      <div className="flex items-start gap-2">
                        <div className="size-7 rounded-md bg-brand/10 flex items-center justify-center shrink-0">
                          <Sparkles className="size-3.5 text-brand" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-medium">{skill.name}</span>
                            <Badge
                              variant="outline"
                              className="text-[9px] h-3.5 text-brand border-brand/40"
                            >
                              v{skill.version}
                            </Badge>
                            <Badge variant="secondary" className="text-[9px] h-3.5">
                              {skill.source || "local"}
                            </Badge>
                          </div>
                          <div className="text-[11px] text-muted-foreground mt-0.5">
                            {skill.description || t("no_description")}
                          </div>
                        </div>
                        {!isWorkspaceDisk && (
                          <Switch
                            checked={enabled}
                            onCheckedChange={async (v) => {
                              await toggle(skill.id, v);
                              await refreshSkills();
                            }}
                            aria-label={t("toggle_skill", { name: skill.name })}
                          />
                        )}
                      </div>

                      {skill.allowedTools && skill.allowedTools.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {skill.allowedTools.map((toolName) => (
                            <Badge key={toolName} variant="outline" className="text-[9px] font-mono">
                              {toolName}
                            </Badge>
                          ))}
                        </div>
                      )}

                      <div className="flex items-center gap-1.5 pt-1 border-t">
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 text-[11px] gap-1 px-2"
                          onClick={() => void openInstructions(skill)}
                        >
                          <FileText className="size-3" /> Instructions
                        </Button>
                        {!isWorkspaceDisk && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 text-[11px] gap-1 px-2"
                            disabled={!enabled}
                            onClick={() => {
                              setInvoke(skill);
                              setInvokeToolName(manifestTools[0]?.name ?? "");
                              setInput('{\n  "context": "Apply this skill to the current task"\n}');
                              setResult(null);
                            }}
                          >
                            <Play className="size-3" /> {t("test")}
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 text-[11px] gap-1 px-2 ms-auto"
                          onClick={() => {
                            if (!activeConversationId) {
                              toast.error(t("open_conversation_first"));
                              return;
                            }
                            setComposerDraft(
                              t("use_skill_draft").replace("{name}", skill.name),
                            );
                            toast.success(
                              t("mentioned_skill_in_composer", { name: skill.name }),
                            );
                          }}
                        >
                          <Bot className="size-3" /> {t("mention_in_chat")}
                        </Button>
                        {!isWorkspaceDisk && (
                          <Button
                            size="icon"
                            variant="ghost"
                            className="h-7 w-7 hover:text-destructive shrink-0"
                            onClick={() => requestDeleteSkill(skill)}
                            aria-label={t("delete")}
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        )}
                      </div>
                    </motion.div>
                  );
                })
              )}
            </div>
          </ScrollArea>
        </TabsContent>

        <TabsContent value="store" className="flex-1 min-h-0 mt-0 flex flex-col">
          <div className="px-3 pt-2 pb-1">
            <div className="relative">
              <Search className="absolute start-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" />
              <Input
                placeholder="Search agentskills.io & GitHub skills..."
                value={catalogQuery}
                onChange={(e) => setCatalogQuery(e.target.value)}
                className="h-8 ps-8 text-xs"
              />
            </div>
          </div>

          <ScrollArea className="flex-1 min-h-0">
            <div className="p-3 space-y-2">
              {loadingCatalog && catalog.length === 0 ? (
                <div className="flex items-center justify-center py-8 text-xs text-muted-foreground gap-2">
                  <Loader2 className="size-4 animate-spin" /> Loading skills catalog...
                </div>
              ) : catalogError && catalog.length === 0 ? (
                <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-center space-y-2">
                  <div className="text-xs text-destructive">{catalogError}</div>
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
                  No matching skills found.
                </div>
              ) : (
                <>
                  {catalogError && (
                    <div className="rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 flex items-center justify-between gap-2 text-xs text-destructive">
                      <span className="truncate">{catalogError}</span>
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
                  const installed = installedNames.has(entry.name.toLowerCase());
                  const isBusy = installingId === entry.id;
                  const safeSourceUrl = safeHttpHref(entry.sourceUrl);
                  return (
                    <div
                      key={entry.id}
                      className="rounded-lg border bg-background p-2.5 space-y-1.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-medium">{entry.title}</span>
                            <Badge variant="outline" className="text-[9px] h-4">
                              {entry.category}
                            </Badge>
                          </div>
                          <p className="text-[11px] text-muted-foreground mt-0.5">
                            {entry.description}
                          </p>
                          <div className="flex items-center gap-1 mt-1 flex-wrap">
                            <span className="text-[10px] text-muted-foreground">
                              by {entry.author}
                            </span>
                            {entry.tags.slice(0, 3).map((tag) => (
                              <Badge key={tag} variant="secondary" className="text-[9px] h-3.5">
                                {tag}
                              </Badge>
                            ))}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {safeSourceUrl && (
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-7 w-7"
                              asChild
                              title="Open source"
                            >
                              <a href={safeSourceUrl} target="_blank" rel="noreferrer">
                                <ExternalLink className="size-3" />
                              </a>
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant={installed ? "secondary" : "default"}
                            className="h-7 text-[11px] px-2.5"
                            disabled={isBusy}
                            onClick={() => void handleInstallCatalogEntry(entry)}
                          >
                            {isBusy ? (
                              <Loader2 className="size-3 animate-spin" />
                            ) : installed ? (
                              "Reinstall"
                            ) : (
                              "Install"
                            )}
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

      {/* Instructions Viewer Dialog */}
      <Dialog open={viewing !== null} onOpenChange={(o) => !o && setViewing(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              <FileText className="size-4 text-brand" />
              SKILL.md — {viewing?.name}
            </DialogTitle>
            <DialogDescription className="text-xs">
              {viewing?.description}
            </DialogDescription>
          </DialogHeader>
          <ScrollArea className="max-h-[360px] rounded-md border bg-muted/20 p-3">
            <pre className="text-xs font-mono whitespace-pre-wrap break-words">
              {viewContent}
            </pre>
          </ScrollArea>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setViewing(null)}>
              {t("close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Run / Test Skill Dialog */}
      <Dialog open={invoke !== null} onOpenChange={(o) => !o && setInvoke(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm font-medium">
              <Sparkles className="size-4 text-brand" />
              Test Skill: {invoke?.name}
            </DialogTitle>
            <DialogDescription className="text-xs">
              Executes the active skill handler and returns its instructions or output.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            {invokeTools.length > 1 && (
              <div className="flex flex-wrap gap-1">
                {invokeTools.map((tool) => (
                  <Button
                    key={tool.name}
                    size="sm"
                    variant={invokeToolName === tool.name ? "default" : "outline"}
                    className="h-7 text-[11px] font-mono"
                    onClick={() => setInvokeToolName(tool.name)}
                  >
                    {tool.name}
                  </Button>
                ))}
              </div>
            )}
            {activeInvokeTool && (activeInvokeTool.description || activeInvokeTool.inputSchema) && (
              <div className="rounded-md border bg-muted/20 p-2 space-y-1.5 text-[11px]">
                {activeInvokeTool.description && (
                  <p className="text-muted-foreground">{activeInvokeTool.description}</p>
                )}
                {activeInvokeTool.inputSchema && (
                  <pre className="max-h-28 overflow-y-auto font-mono text-[10px] text-foreground/80 whitespace-pre-wrap">
                    {JSON.stringify(activeInvokeTool.inputSchema, null, 2)}
                  </pre>
                )}
              </div>
            )}
            <div className="text-[10px] font-semibold text-muted-foreground">
              {t("input_arguments_json")}
            </div>
            <Textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              className="min-h-[90px] text-xs font-mono"
            />
            {result && (
              <>
                <div className="text-[10px] font-semibold text-muted-foreground mt-2">
                  {t("output_result")}
                </div>
                <pre className="rounded-md border bg-muted/30 p-2.5 text-[11px] font-mono whitespace-pre-wrap max-h-52 overflow-y-auto">
                  {result}
                </pre>
              </>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setInvoke(null)}>
              {t("close")}
            </Button>
            <Button size="sm" onClick={runTest} disabled={running}>
              {running ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" /> {t("executing")}…
                </>
              ) : (
                <>
                  <Play className="size-3.5" /> {t("execute")}
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ImportSkillDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={async () => {
          await refreshSkills();
          setImportOpen(false);
          setTab("installed");
        }}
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
              This permanently removes the skill from HermOS.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => {
                if (!deleteTarget) return;
                const target = deleteTarget;
                setDeleteTarget(null);
                void confirmDeleteSkill(target);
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

function ImportSkillDialog({
  open,
  onOpenChange,
  onImported,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onImported: () => Promise<void>;
}) {
  const [mode, setMode] = React.useState<"markdown" | "url" | "upload">("markdown");
  const [name, setName] = React.useState("");
  const [content, setContent] = React.useState(STARTER_SKILL_MD);
  const [url, setUrl] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    if (open) {
      setMode("markdown");
      setName("");
      setContent(STARTER_SKILL_MD);
      setUrl("");
    }
  }, [open]);

  const submit = async () => {
    setSubmitting(true);
    try {
      if (mode === "markdown") {
        if (!content.trim()) {
          toast.error("Paste SKILL.md content first.");
          return;
        }
        await apiPost("/api/skills/import", {
          mode: "markdown",
          name: name.trim() || undefined,
          content,
        });
      } else if (mode === "url") {
        if (!url.trim()) {
          toast.error("Enter a GitHub or SKILL.md URL.");
          return;
        }
        await apiPost("/api/skills/import", {
          mode: "url",
          name: name.trim() || undefined,
          url: url.trim(),
        });
      }
      toast.success("Skill imported successfully.");
      await onImported();
    } catch (e) {
      toast.error(e instanceof ApiRequestError ? e.message : "Skill import failed");
    } finally {
      setSubmitting(false);
    }
  };

  const handleFileUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setSubmitting(true);
    try {
      if (files.length === 1) {
        const file = files[0];
        const form = new FormData();
        form.append("file", file);
        if (name.trim()) form.append("name", name.trim());
        const res = await fetchWithInstanceToken("/api/skills/import", {
          method: "POST",
          body: form,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || "Upload failed");
      } else {
        const bundleFiles = await Promise.all(
          Array.from(files).map(async (f) => ({
            path: f.webkitRelativePath || f.name,
            content: await f.text(),
          })),
        );
        await apiPost("/api/skills/import", {
          mode: "files",
          name: name.trim() || undefined,
          files: bundleFiles,
        });
      }
      toast.success("Skill imported from file.");
      await onImported();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "File import failed");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !submitting && onOpenChange(o)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-sm">Import SKILL.md Skill</DialogTitle>
          <DialogDescription className="text-xs">
            Install an agentskills.io SKILL.md from Markdown, GitHub URL, or local file/folder.
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={mode}
          onValueChange={(v) => setMode(v as "markdown" | "url" | "upload")}
        >
          <TabsList className="w-full h-8">
            <TabsTrigger value="markdown" className="flex-1 text-xs gap-1">
              <FileText className="size-3" /> Markdown
            </TabsTrigger>
            <TabsTrigger value="url" className="flex-1 text-xs gap-1">
              <Link2 className="size-3" /> GitHub / URL
            </TabsTrigger>
            <TabsTrigger value="upload" className="flex-1 text-xs gap-1">
              <Upload className="size-3" /> File / Folder
            </TabsTrigger>
          </TabsList>

          <div className="pt-3 space-y-3">
            <div className="grid gap-1.5">
              <Label htmlFor="skill-name-override" className="text-xs">
                Skill Slug Override (optional)
              </Label>
              <Input
                id="skill-name-override"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Uses frontmatter `name` by default"
                className="h-8 text-xs"
              />
            </div>

            <TabsContent value="markdown" className="mt-0 space-y-1.5">
              <Label htmlFor="skill-md-body" className="text-xs">
                SKILL.md Contents
              </Label>
              <Textarea
                id="skill-md-body"
                value={content}
                onChange={(e) => setContent(e.target.value)}
                className="min-h-[180px] text-xs font-mono"
              />
            </TabsContent>

            <TabsContent value="url" className="mt-0 space-y-1.5">
              <Label htmlFor="skill-url" className="text-xs">
                GitHub Repo / Blob URL or Raw SKILL.md / ZIP URL
              </Label>
              <Input
                id="skill-url"
                dir="ltr"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://github.com/anthropics/skills/tree/main/skills/webapp-testing"
                className="text-xs font-mono"
              />
            </TabsContent>

            <TabsContent value="upload" className="mt-0 space-y-3">
              <label className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed p-5 cursor-pointer hover:bg-muted/30 transition-colors">
                <Upload className="size-5 text-brand" />
                <span className="text-xs font-medium">Upload SKILL.md or .zip bundle</span>
                <span className="text-[10px] text-muted-foreground">
                  Select a single SKILL.md or packaged skill zip
                </span>
                <input
                  type="file"
                  accept=".md,.markdown,.zip"
                  className="hidden"
                  disabled={submitting}
                  onChange={(e) => void handleFileUpload(e.target.files)}
                />
              </label>

              <label className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed p-4 cursor-pointer hover:bg-muted/30 transition-colors">
                <FolderOpen className="size-4 text-muted-foreground" />
                <span className="text-xs font-medium">Or pick a local skill folder</span>
                <input
                  type="file"
                  className="hidden"
                  disabled={submitting}
                  {...({ webkitdirectory: "", directory: "" } as React.InputHTMLAttributes<HTMLInputElement>)}
                  onChange={(e) => void handleFileUpload(e.target.files)}
                />
              </label>
            </TabsContent>
          </div>
        </Tabs>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            Cancel
          </Button>
          {mode !== "upload" && (
            <Button onClick={submit} disabled={submitting}>
              {submitting ? (
                <>
                  <Loader2 className="size-4 animate-spin" /> Importing...
                </>
              ) : (
                "Import Skill"
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
