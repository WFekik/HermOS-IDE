"use client";

import * as React from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  FileText,
  Folder,
  Sparkles,
  Plug,
  Bot,
  SlashSquare,
  Loader2,
  Hash,
  CornerDownLeft,
  GitBranch,
  Terminal,
  BookOpen,
  Gauge,
  Compass,
  MessageSquare,
  Cpu,
  Trash2,
  Minimize2,
  HelpCircle,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/app-store";
import { apiGet, ApiRequestError } from "@/lib/api-client";
import { useTranslation } from "@/hooks/use-translation";
import { getSkillDescription } from "@/lib/i18n";
import { AGENT_MODES } from "@/lib/agent-modes";
import type { LucideIcon } from "lucide-react";

export type MentionTriggerKind = "mention" | "command";

export interface MentionTrigger {
  kind: MentionTriggerKind;
  start: number;
  end: number;
  query: string;
}

interface MentionAutocompleteProps {
  trigger: MentionTrigger | null;
  onPick: (insertText: string) => void;
  onClose: () => void;
}

type SuggestionCategory =
  | "file"
  | "folder"
  | "context"
  | "skill"
  | "mcp"
  | "agent"
  | "model"
  | "command";

interface Suggestion {
  id: string;
  category: SuggestionCategory;
  label: string;
  description?: string;
  insertText: string;
  icon: LucideIcon;
}

interface FlatFile {
  path: string;
  name: string;
}

interface FlatFolder {
  path: string;
  name: string;
}

interface FileNodeShape {
  name: string;
  path: string;
  type: "file" | "dir";
  children?: FileNodeShape[];
}

function flattenTree(
  nodes: FileNodeShape[],
  files: FlatFile[] = [],
  folders: FlatFolder[] = [],
): { files: FlatFile[]; folders: FlatFolder[] } {
  for (const n of nodes) {
    if (n.type === "file") {
      files.push({ path: n.path, name: n.name });
    } else if (n.type === "dir") {
      folders.push({ path: n.path, name: n.name });
      if (n.children) flattenTree(n.children, files, folders);
    }
  }
  return { files, folders };
}

let treeCache: { files: FlatFile[]; folders: FlatFolder[] } | null = null;
let treeFetchInFlight: Promise<{ files: FlatFile[]; folders: FlatFolder[] }> | null = null;

async function fetchWorkspaceTree(): Promise<{ files: FlatFile[]; folders: FlatFolder[] }> {
  if (treeCache) return treeCache;
  if (treeFetchInFlight) return treeFetchInFlight;
  treeFetchInFlight = (async () => {
    try {
      const res = await apiGet<{ tree: FileNodeShape[] }>("/api/workspace/tree");
      const flattened = flattenTree(res?.tree ?? []);
      treeCache = flattened;
      return flattened;
    } finally {
      treeFetchInFlight = null;
    }
  })();
  return treeFetchInFlight;
}

const MODE_ICONS: Record<string, LucideIcon> = {
  agent: Bot,
  architect: Compass,
  chat: MessageSquare,
};

function getCommandSuggestions(t: (k: string) => string): Suggestion[] {
  return [
    {
      id: "cmd:compact",
      category: "command",
      label: "/compact",
      description: t("cmd_compact_desc"),
      insertText: "/compact ",
      icon: Minimize2,
    },
    {
      id: "cmd:git",
      category: "command",
      label: "/git",
      description: "Show live git branch, staged, modified, and untracked files.",
      insertText: "/git",
      icon: GitBranch,
    },
    {
      id: "cmd:context",
      category: "command",
      label: "/context",
      description: "Show active token usage, message count, and context budget.",
      insertText: "/context",
      icon: Gauge,
    },
    {
      id: "cmd:files",
      category: "command",
      label: "/files",
      description: "List files in the workspace root or a subdirectory.",
      insertText: "/files ",
      icon: Folder,
    },
    ...AGENT_MODES.map((m) => ({
      id: `cmd:mode:${m.value}`,
      category: "command" as const,
      label: `/mode ${m.value}`,
      description: m.description,
      insertText: `/mode ${m.value}`,
      icon: MODE_ICONS[m.value] ?? SlashSquare,
    })),
    {
      id: "cmd:clear",
      category: "command",
      label: "/clear",
      description: t("cmd_clear_desc"),
      insertText: "/clear",
      icon: Trash2,
    },
    {
      id: "cmd:help",
      category: "command",
      label: "/help",
      description: t("cmd_help_desc"),
      insertText: "/help",
      icon: HelpCircle,
    },
  ];
}

function getContextMentions(): Suggestion[] {
  return [
    {
      id: "ctx:git",
      category: "context",
      label: "@git",
      description: "Attach live git branch, staged, modified, and untracked files.",
      insertText: "@git ",
      icon: GitBranch,
    },
    {
      id: "ctx:terminal",
      category: "context",
      label: "@terminal",
      description: "Attach stdout/stderr from the currently running command.",
      insertText: "@terminal ",
      icon: Terminal,
    },
    {
      id: "ctx:rule",
      category: "context",
      label: "@rule",
      description: "Attach workspace rules (AGENTS.md / .agents/rules).",
      insertText: "@rule ",
      icon: BookOpen,
    },
  ];
}

const MAX_RESULTS = 50;
const DEBOUNCE_MS = 80;

export function MentionAutocomplete({
  trigger,
  onPick,
  onClose,
}: MentionAutocompleteProps) {
  const { t } = useTranslation();
  const [items, setItems] = React.useState<Suggestion[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [activeIdx, setActiveIdx] = React.useState(0);
  const listRef = React.useRef<HTMLUListElement | null>(null);

  const mcpServers = useAppStore((s) => s.mcpServers);
  const skills = useAppStore((s) => s.skills);
  const agentPresets = useAppStore((s) => s.agentPresets);
  const providers = useAppStore((s) => s.providers);
  const providerKeys = useAppStore((s) => s.providerKeys);

  React.useEffect(() => {
    setActiveIdx(0);
  }, [items]);

  React.useEffect(() => {
    if (listRef.current) {
      const activeEl = listRef.current.children[activeIdx] as HTMLElement | undefined;
      if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [activeIdx]);

  React.useEffect(() => {
    if (!trigger) {
      setItems([]);
      setLoading(false);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      if (trigger.kind === "command") {
        const q = trigger.query.trim().toLowerCase();
        const customPresets = agentPresets.filter((p) => !p.isBuiltin);
        const configuredProviderIds = new Set(providerKeys.map((k) => k.provider));

        const modelSuggestions: Suggestion[] = [];
        for (const p of providers) {
          if (p.requiresKey && !configuredProviderIds.has(p.id)) continue;
          for (const m of p.models.slice(0, 6)) {
            modelSuggestions.push({
              id: `model:${p.id}:${m.id}`,
              category: "model",
              label: `/model ${p.id}/${m.id}`,
              description: `${p.name} · ${m.name || m.id}`,
              insertText: `/model ${p.id}/${m.id}`,
              icon: Cpu,
            });
          }
        }
        if (modelSuggestions.length === 0) {
          modelSuggestions.push({
            id: "cmd:model",
            category: "model",
            label: "/model <provider>/<model>",
            description: t("cmd_switch_model"),
            insertText: "/model ",
            icon: Cpu,
          });
        }

        const customAgentSuggestions: Suggestion[] = customPresets.slice(0, 6).map((p) => ({
          id: `agent:${p.id}`,
          category: "agent",
          label: `/agent ${p.name}`,
          description: p.description?.slice(0, 60) || "Custom preset",
          insertText: `/agent ${p.name}`,
          icon: Bot,
        }));

        const all = [
          ...getCommandSuggestions(t),
          ...modelSuggestions,
          ...customAgentSuggestions,
        ];
        const filtered = q
          ? all.filter(
              (s) =>
                s.label.toLowerCase().includes(q) ||
                (s.description?.toLowerCase().includes(q) ?? false),
            )
          : all;
        if (!cancelled) {
          setItems(filtered.slice(0, MAX_RESULTS));
          setLoading(false);
        }
        return;
      }

      const raw = trigger.query;
      const colonIdx = raw.indexOf(":");
      let category: "file" | "folder" | "skill" | "mcp" | "agent" | null = null;
      let term = raw;
      if (colonIdx > 0 && colonIdx <= 6) {
        const prefix = raw.slice(0, colonIdx).toLowerCase();
        if (
          prefix === "file" ||
          prefix === "folder" ||
          prefix === "skill" ||
          prefix === "mcp" ||
          prefix === "agent"
        ) {
          category = prefix;
          term = raw.slice(colonIdx + 1);
        }
      }
      const q = term.toLowerCase();

      setLoading(true);
      const built: Suggestion[] = [];

      // Real live context mentions (@git, @terminal, @rule)
      if (!category) {
        for (const ctx of getContextMentions()) {
          if (
            !q ||
            ctx.label.toLowerCase().includes(q) ||
            (ctx.description?.toLowerCase().includes(q) ?? false)
          ) {
            built.push(ctx);
          }
        }
      }

      // Files & folders (lazy-loaded, cached).
      if (!category || category === "file" || category === "folder") {
        try {
          const { files, folders } = await fetchWorkspaceTree();
          if (cancelled) return;
          if (!category || category === "file") {
            const matched = q
              ? files.filter(
                  (f) => f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q),
                )
              : files;
            for (const f of matched.slice(0, category ? MAX_RESULTS : 15)) {
              const safePath = f.path.includes(" ") ? `"${f.path}"` : f.path;
              built.push({
                id: `file:${f.path}`,
                category: "file",
                label: f.path,
                description: f.name,
                insertText: `@file:${safePath} `,
                icon: FileText,
              });
            }
          }
          if (!category || category === "folder") {
            const matched = q
              ? folders.filter(
                  (d) => d.name.toLowerCase().includes(q) || d.path.toLowerCase().includes(q),
                )
              : folders;
            for (const d of matched.slice(0, category ? MAX_RESULTS : 8)) {
              const safePath = d.path.includes(" ") ? `"${d.path}"` : d.path;
              built.push({
                id: `folder:${d.path}`,
                category: "folder",
                label: `${d.path}/`,
                description: "Directory listing",
                insertText: `@folder:${safePath} `,
                icon: Folder,
              });
            }
          }
        } catch (e) {
          if (!(e instanceof ApiRequestError && (e.status === 401 || e.status === 404))) {
            // ignore unexpected errors while typing
          }
        }
      }

      // Skills.
      if (!category || category === "skill") {
        const matched = q ? skills.filter((s) => s.name.toLowerCase().includes(q)) : skills;
        for (const s of matched.slice(0, category ? MAX_RESULTS : 10)) {
          const safeName = s.name.includes(" ") ? `"${s.name}"` : s.name;
          built.push({
            id: `skill:${s.id}`,
            category: "skill",
            label: s.name,
            description:
              getSkillDescription(s.name, s.description)?.slice(0, 60) || t("skill_desc"),
            insertText: `@skill:${safeName} `,
            icon: Sparkles,
          });
        }
      }

      // MCP servers (connected first).
      if (!category || category === "mcp") {
        const sorted = [...mcpServers].sort((a, b) => {
          if (a.status === "connected" && b.status !== "connected") return -1;
          if (b.status === "connected" && a.status !== "connected") return 1;
          return a.name.localeCompare(b.name);
        });
        const matched = q ? sorted.filter((s) => s.name.toLowerCase().includes(q)) : sorted;
        for (const s of matched.slice(0, category ? MAX_RESULTS : 10)) {
          const toolCount = s.tools?.length ?? 0;
          const safeName = s.name.includes(" ") ? `"${s.name}"` : s.name;
          built.push({
            id: `mcp:${s.id}`,
            category: "mcp",
            label: s.name,
            description:
              s.status === "connected"
                ? t("mcp_tools_count", { count: toolCount })
                : `mcp · ${s.status}`,
            insertText: `@mcp:${safeName} `,
            icon: Plug,
          });
        }
      }

      // Custom user-created agent presets only (hide hardcoded builtin persona spam).
      if (category === "agent" || !category) {
        const customPresets = agentPresets.filter((p) => !p.isBuiltin);
        const matched = q
          ? customPresets.filter((p) => p.name.toLowerCase().includes(q))
          : customPresets;
        for (const p of matched.slice(0, category ? MAX_RESULTS : 5)) {
          const safeName = p.name.includes(" ") ? `"${p.name}"` : p.name;
          built.push({
            id: `agent:${p.id}`,
            category: "agent",
            label: p.name,
            description: p.description?.slice(0, 60) || "Custom preset",
            insertText: `@agent:${safeName} `,
            icon: Bot,
          });
        }
      }

      if (!cancelled) {
        setItems(built.slice(0, MAX_RESULTS));
        setLoading(false);
      }
    }, DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trigger, mcpServers, skills, agentPresets, providers, providerKeys, t]);

  React.useEffect(() => {
    if (!trigger) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIdx((i) => (items.length === 0 ? 0 : (i + 1) % items.length));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIdx((i) => (items.length === 0 ? 0 : (i - 1 + items.length) % items.length));
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        if (items.length === 0) return;
        e.preventDefault();
        const sel = items[activeIdx];
        if (sel) onPick(sel.insertText);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [trigger, items, activeIdx, onPick, onClose]);

  if (!trigger) return null;

  const heading =
    trigger.kind === "command"
      ? t("commands")
      : (() => {
          const colonIdx = trigger.query.indexOf(":");
          if (colonIdx > 0 && colonIdx <= 6) {
            const prefix = trigger.query.slice(0, colonIdx).toLowerCase();
            if (prefix === "file") return t("files");
            if (prefix === "folder") return "Folders";
            if (prefix === "skill") return t("skills");
            if (prefix === "mcp") return t("mcp_servers");
            if (prefix === "agent") return t("agents");
          }
          return t("mention");
        })();

  return (
    <AnimatePresence>
      {trigger && (
        <motion.div
          initial={{ opacity: 0, y: 6, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 6, scale: 0.98 }}
          transition={{ duration: 0.12, ease: "easeOut" }}
          className="absolute bottom-full start-0 end-0 z-30 mb-2 mx-auto max-w-2xl"
          role="listbox"
          aria-label={t("mention_suggestions")}
        >
          <div className="rounded-xl border border-border/80 bg-popover/95 backdrop-blur-md shadow-xl overflow-hidden max-h-[min(420px,80vh)] flex flex-col">
            <div className="flex items-center justify-between border-b border-border/60 px-3 py-1.5 shrink-0">
              <span className="text-[10px] font-mono uppercase tracking-wide text-muted-foreground">
                {heading}
              </span>
              {loading && <Loader2 className="size-3 animate-spin text-muted-foreground" />}
              {!loading && items.length > 0 && (
                <span className="text-[10px] text-muted-foreground font-mono">
                  {items.length} {items.length === 1 ? t("result") : t("results")}
                </span>
              )}
            </div>
            <div className="max-h-64 overflow-y-auto p-1">
              {items.length === 0 && !loading ? (
                <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                  {t("mention_no_matches")}{" "}
                  <span className="font-mono">@file:</span>,{" "}
                  <span className="font-mono">@folder:</span>,{" "}
                  <span className="font-mono">@git</span>,{" "}
                  <span className="font-mono">@terminal</span>,{" "}
                  <span className="font-mono">@rule</span>, {t("or")}{" "}
                  <span className="font-mono">@skill:</span>
                </div>
              ) : (
                <ul ref={listRef} className="space-y-0.5">
                  {items.map((s, i) => {
                    const Icon = s.icon;
                    const active = i === activeIdx;
                    return (
                      <li key={s.id} role="option" aria-selected={active}>
                        <button
                          type="button"
                          onMouseEnter={() => setActiveIdx(i)}
                          onClick={() => onPick(s.insertText)}
                          className={cn(
                            "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-start text-xs transition-colors",
                            active
                              ? "bg-accent text-foreground font-medium"
                              : "hover:bg-accent/60",
                          )}
                        >
                          <Icon
                            className={cn(
                              "size-3.5 shrink-0",
                              active ? "text-brand" : "text-muted-foreground",
                            )}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="font-mono truncate text-foreground">{s.label}</span>
                              <CategoryBadge category={s.category} />
                            </div>
                            {s.description && (
                              <div className="truncate text-[10px] text-muted-foreground">
                                {s.description}
                              </div>
                            )}
                          </div>
                          {active && (
                            <span className="flex items-center gap-0.5 text-[10px] text-muted-foreground font-mono shrink-0">
                              <CornerDownLeft className="size-2.5" />
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <div className="flex items-center justify-between border-t border-border/60 px-3 py-1 text-[10px] text-muted-foreground font-mono">
              <span className="flex items-center gap-2">
                <span>
                  <Hash className="inline size-2.5" /> ↑↓ {t("navigate")}
                </span>
                <span>↵ {t("select")}</span>
                <span>esc {t("dismiss")}</span>
              </span>
              <span className="hidden sm:inline">
                <span className="text-brand">@file:</span> ·{" "}
                <span className="text-brand">@folder:</span> ·{" "}
                <span className="text-brand">@git</span> ·{" "}
                <span className="text-brand">@terminal</span> ·{" "}
                <span className="text-brand">@skill:</span>
              </span>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function CategoryBadge({ category }: { category: SuggestionCategory }) {
  const { t } = useTranslation();
  const labels: Record<SuggestionCategory, string> = {
    file: t("file"),
    folder: "dir",
    context: "live",
    skill: t("skill"),
    mcp: t("mcp"),
    agent: t("agent"),
    model: "model",
    command: t("cmd"),
  };
  return (
    <span
      className={cn(
        "shrink-0 rounded px-1 py-px text-[9px] font-mono uppercase tracking-wide",
        category === "file" && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
        category === "folder" && "bg-sky-500/10 text-sky-700 dark:text-sky-400",
        category === "context" && "bg-brand/10 text-brand",
        category === "skill" && "bg-amber-500/10 text-amber-700 dark:text-amber-400",
        category === "mcp" && "bg-fuchsia-500/10 text-fuchsia-700 dark:text-fuchsia-400",
        category === "agent" && "bg-brand/10 text-brand",
        category === "model" && "bg-muted text-foreground/80",
        category === "command" && "bg-muted text-muted-foreground",
      )}
    >
      {labels[category]}
    </span>
  );
}

export function detectTrigger(value: string, cursor: number): MentionTrigger | null {
  if (cursor <= 0) return null;
  const before = value.slice(0, cursor);
  const atIdx = before.lastIndexOf("@");
  if (atIdx >= 0) {
    const isAtMessageStart = atIdx === 0 || value[atIdx - 1] === "\n";
    const isIsolated = atIdx === 0 || /[\s({[]/.test(value[atIdx - 1]) || isAtMessageStart;
    const segment = value.slice(atIdx + 1, cursor);
    if (isIsolated && /^[\w/.:-]*$/.test(segment) && !segment.includes("@") && segment.length <= 80) {
      return {
        kind: "mention",
        start: atIdx,
        end: cursor,
        query: segment,
      };
    }
  }

  const lineStart = before.lastIndexOf("\n") + 1;
  if (lineStart < cursor && value[lineStart] === "/") {
    const segment = value.slice(lineStart + 1, cursor);
    if (/^(?:[\w]*|(?:model|mode)\s+[\w/:.-]*)$/.test(segment) && segment.length <= 64) {
      return {
        kind: "command",
        start: lineStart,
        end: cursor,
        query: segment,
      };
    }
  }

  return null;
}
