"use client";

import pkg from "../../../package.json";
import * as React from "react";
import {
  KeyRound,
  Palette,
  Bot,
  Plug,
  Puzzle,
  ShieldCheck,
  Info,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  Lock,
  UserCog,
  BarChart3,
  SlidersHorizontal,
  Sun,
  Moon,
  Monitor,
  Globe,
  Github,
  Search,
  X,
  Download,
  Database,
  Volume2,
  VolumeX,
  Play,
} from "lucide-react";
import { HermOSLogo } from "@/components/brand/hermos-logo";
import { LANGUAGES, tOr, type SupportedLanguage } from "@/lib/i18n";
import { useTranslation } from "@/hooks/use-translation";
import {
  type ConversationWidth,
  type ThemeColorConfig,
  type ColorPreset,
  LIGHT_PRESETS,
  DARK_PRESETS,
  isValidHex,
  normalizeHex,
  previewThemeColors,
} from "@/lib/color-theme";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { AGENT_MODES } from "@/lib/agent-modes";
import { useAppStore, DEFAULT_FONT_SIZE, FONT_SIZE_MIN, FONT_SIZE_MAX } from "@/stores/app-store";
import { PUBLIC_BUILTIN_TOOL_NAMES } from "@/components/ide/composer";
import { useTheme } from "@/components/theme/theme-provider";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import type { AgentMode, ProviderId } from "@/lib/types";
import { DEFAULT_CONTEXT_CONFIG, CONTEXT_PERCENT_BOUNDS } from "@/lib/ai/context-budget";
import { openExternalUrl } from "@/lib/open-external";
import { playSound, type SoundEventKind } from "@/lib/sounds";
import { fetchWithInstanceToken, withInstanceTokenQuery } from "@/lib/instance-token";
import { useInstanceToken } from "@/hooks/use-instance-token";

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  tab: string;
  onTabChange: (t: string) => void;
}

type SettingsTabDef = { value: string; label: string; icon: React.ElementType };

const TAB_GROUPS: { heading: string; items: SettingsTabDef[] }[] = [
  {
    heading: "General",
    items: [
      { value: "appearance", label: "Appearance", icon: Palette },
      { value: "providers", label: "Providers", icon: KeyRound },
      { value: "agent", label: "Agent", icon: Bot },
      { value: "context", label: "Context", icon: SlidersHorizontal },
    ],
  },
  {
    heading: "Extensions",
    items: [
      { value: "mcp", label: "MCP", icon: Plug },
      { value: "plugins", label: "Plugins", icon: Puzzle },
    ],
  },
  {
    heading: "Safety & Usage",
    items: [
      { value: "security", label: "Security", icon: ShieldCheck },
      { value: "permissions", label: "Permissions", icon: UserCog },
      { value: "usage", label: "Usage", icon: BarChart3 },
    ],
  },
  {
    heading: "System",
    items: [{ value: "about", label: "About", icon: Info }],
  },
];

const TABS: SettingsTabDef[] = TAB_GROUPS.flatMap((g) => g.items);

// The Providers tab is the heaviest tab (per-provider key forms, model
// lists, custom-provider form) — code-split it so the dialog shell paints
// instantly and the chunk streams in behind a skeleton. React.lazy caches
// the module, so after the first open (or the idle prefetch in ide-shell)
// subsequent opens are instant.
const ProvidersTab = React.lazy(() =>
  import("@/components/settings/tabs/providers-tab").then((m) => ({ default: m.ProvidersTab })),
);
const PermissionsSettings = React.lazy(() =>
  import("@/components/settings/permissions-settings").then((m) => ({ default: m.PermissionsSettings })),
);
const UsageSettings = React.lazy(() =>
  import("@/components/settings/usage-settings").then((m) => ({ default: m.UsageSettings })),
);

/** Skeleton shown while a lazy tab chunk loads. */
function TabSkeleton() {
  return (
    <div className="p-4 sm:p-6 space-y-4" aria-busy="true">
      <div className="flex items-start justify-between gap-2">
        <div className="space-y-1.5">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-3 w-72" />
        </div>
        <Skeleton className="h-8 w-40 rounded-md" />
      </div>
      <div className="grid gap-2.5">
        {[0, 1, 2, 3, 4].map((i) => (
          <Skeleton key={i} className="h-24 w-full rounded-xl" />
        ))}
      </div>
    </div>
  );
}

export function SettingsDialog({ open, onOpenChange, tab, onTabChange }: SettingsDialogProps) {
  const { t, language } = useTranslation();
  const switchTab = React.useCallback(
    (tabVal: string) => React.startTransition(() => onTabChange(tabVal)),
    [onTabChange],
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-5xl h-[85vh] p-0 flex overflow-hidden rounded-2xl border-border/80 shadow-2xl" showCloseButton closeLabel={t("close")}>
        <DialogTitle className="sr-only">{t("settings")}</DialogTitle>
        <aside className="w-48 sm:w-56 border-e border-border/70 bg-muted/25 p-3 hidden sm:flex flex-col shrink-0 overflow-y-auto">
          <div className="px-2.5 pb-2.5 pt-1 text-sm font-semibold tracking-tight text-foreground">
            {t("settings")}
          </div>
          <nav className="space-y-4">
            {TAB_GROUPS.map((group) => (
              <div key={group.heading} className="space-y-0.5">
                <div className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/75">
                  {group.heading}
                </div>
                {group.items.map((item) => {
                  const active = tab === item.value;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      aria-current={active ? "page" : undefined}
                      onClick={() => switchTab(item.value)}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-start text-xs transition-all",
                        active
                          ? "bg-background text-foreground font-medium shadow-2xs ring-1 ring-border/70"
                          : "text-muted-foreground hover:bg-background/60 hover:text-foreground",
                      )}
                    >
                      <item.icon className={cn("size-3.5 shrink-0", active && "text-brand")} />
                      <span className="truncate">{t(item.value)}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>
        </aside>
        <div className="flex-1 min-w-0 flex flex-col">
          {/* mobile tab select */}
          <div className="sm:hidden border-b px-3 py-2 overflow-x-auto">
            <div className="flex gap-1">
              {TABS.map((item) => (
                <Button
                  key={item.value}
                  variant={tab === item.value ? "default" : "outline"}
                  size="sm"
                  className="h-7 text-xs"
                  aria-current={tab === item.value ? "page" : undefined}
                  onClick={() => switchTab(item.value)}
                >
                  <item.icon className="size-3" />
                  {t(item.value)}
                </Button>
              ))}
            </div>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto">
            <React.Suspense fallback={<TabSkeleton />}>
              <div className="p-5 sm:p-6 min-w-0">
                {tab === "providers" && <ProvidersTab />}
                {tab === "appearance" && <AppearanceTab />}
                {tab === "agent" && <AgentTab />}
                {tab === "mcp" && <ExtensionsSummaryTab label={t("mcp_servers")} hint={t("mcp_redirect_hint")} tab="mcp" />}
                {tab === "plugins" && <ExtensionsSummaryTab label={t("plugins_skills")} hint={t("plugins_redirect_hint")} tab="plugins" />}
                {tab === "security" && <SecurityTab />}
                {tab === "permissions" && <PermissionsSettings />}
                {tab === "usage" && <UsageSettings />}
                {tab === "context" && <ContextTab />}
                {tab === "about" && <AboutTab />}
              </div>
            </React.Suspense>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ExtensionsSummaryTab({ label, hint, tab }: { label: string; hint: string; tab: "mcp" | "plugins" }) {
  const setRightPanelTab = useAppStore((s) => s.setRightPanelTab);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const plugins = useAppStore((s) => s.plugins);
  const { t, language } = useTranslation();

  const isMcp = tab === "mcp";
  const rows = isMcp
    ? mcpServers.map((s) => ({
        id: s.id,
        name: s.name,
        meta: `${s.transport} · ${s.tools?.length ?? 0} ${tOr("tools", "tools", language)}`,
        active: s.status === "connected",
        statusLabel: s.status,
      }))
    : plugins.map((p) => ({
        id: p.id,
        name: p.name,
        meta: `v${p.version} · ${p.source}`,
        active: p.enabled,
        statusLabel: p.enabled ? tOr("enabled", "enabled", language) : tOr("disabled", "disabled", language),
      }));

  return (
    <div className="max-w-3xl space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold">{label}</h3>
          <p className="text-xs text-muted-foreground mt-0.5">{hint}</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="h-8 text-xs shrink-0"
          onClick={() => {
            setRightPanelTab(tab);
            setSettingsOpen(false);
          }}
        >
          {t("open")} {label}
        </Button>
      </div>

      {rows.length === 0 ? (
        <div className="rounded-lg border border-dashed p-6 text-center text-xs text-muted-foreground">
          {isMcp
            ? tOr("mcp_none_configured", "No MCP servers configured yet. Open the MCP Servers panel to connect one.", language)
            : tOr("plugins_none_installed", "No plugins installed yet. Open Plugins & Skills to install or manage extensions.", language)}
        </div>
      ) : (
        <div className="rounded-lg border divide-y bg-card/40">
          {rows.map((row) => (
            <div key={row.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
              <div className="flex items-center gap-2.5 min-w-0">
                <span
                  className={cn(
                    "size-2 rounded-full shrink-0",
                    row.active ? "bg-emerald-500" : "bg-muted-foreground/40",
                  )}
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <div className="font-medium truncate">{row.name}</div>
                  <div className="text-[11px] text-muted-foreground truncate">{row.meta}</div>
                </div>
              </div>
              <Badge variant="outline" className="text-[10px] h-5 font-normal capitalize shrink-0">
                {row.statusLabel}
              </Badge>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}


/* ----------------------------- Appearance ----------------------------- */
function AppearanceTab() {
  const { theme, resolvedTheme, setTheme } = useTheme();
  const density = useAppStore((s) => s.density);
  const fontSize = useAppStore((s) => s.fontSize);
  const conversationWidth = useAppStore((s) => s.conversationWidth);
  const lightThemeConfig = useAppStore((s) => s.lightThemeConfig);
  const darkThemeConfig = useAppStore((s) => s.darkThemeConfig);
  const setDensity = useAppStore((s) => s.setDensity);
  const setFontSize = useAppStore((s) => s.setFontSize);
  const setConversationWidth = useAppStore((s) => s.setConversationWidth);
  const setLightThemeConfig = useAppStore((s) => s.setLightThemeConfig);
  const setDarkThemeConfig = useAppStore((s) => s.setDarkThemeConfig);
  const resetThemeConfig = useAppStore((s) => s.resetThemeConfig);
  const { t, language } = useTranslation();
  const setLanguage = useAppStore((s) => s.setLanguage);
  const [editingPalette, setEditingPalette] = React.useState<"light" | "dark">(
    () => (resolvedTheme === "light" ? "light" : "dark"),
  );

  React.useEffect(() => {
    if (theme === "light" || theme === "dark") {
      setEditingPalette(theme);
    }
  }, [theme]);

  return (
    <div className="space-y-6 max-w-3xl pb-4">
      {/* 1. Language */}
      <div className="space-y-3">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
          <Globe className="size-3.5" />
          {t("language")}
        </h4>
        <div className="flex items-center justify-between rounded-xl border bg-card/40 p-3">
          <div className="space-y-0.5">
            <Label className="text-sm font-medium">{t("language")}</Label>
            <p className="text-xs text-muted-foreground">{t("language_description")}</p>
          </div>
          <Select
            value={language}
            onValueChange={(val) => setLanguage(val as SupportedLanguage)}
          >
            <SelectTrigger className="w-[180px] h-8 text-xs">
              <SelectValue placeholder={t("select_language")} />
            </SelectTrigger>
            <SelectContent>
              {Object.values(LANGUAGES).map((l) => (
                <SelectItem key={l.code} value={l.code} className="text-xs">
                  <div className="flex items-center justify-between gap-2 w-full">
                    <span className="font-medium">{l.nativeName}</span>
                    <span className="text-[10px] text-muted-foreground">({l.name})</span>
                  </div>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <Separator />

      {/* 2. Conversation Width */}
      <div className="rounded-xl border border-border/70 bg-card/40 p-3.5">
        <div className="flex items-center justify-between gap-4">
          <div>
            <Label className="text-sm font-medium">{t("conversation_width")}</Label>
            <p className="text-xs text-muted-foreground mt-0.5">
              {t("conversation_width_desc")}
            </p>
          </div>
          <ToggleGroup
            type="single"
            value={conversationWidth}
            onValueChange={(v) => {
              if (v === "default" || v === "narrow" || v === "wide") {
                setConversationWidth(v);
              }
            }}
            variant="outline"
            size="sm"
            className="bg-card/50"
          >
            <ToggleGroupItem value="default" className="text-xs px-3">
              {t("default")}
            </ToggleGroupItem>
            <ToggleGroupItem value="narrow" className="text-xs px-3">
              {t("narrow")}
            </ToggleGroupItem>
            <ToggleGroupItem value="wide" className="text-xs px-3">
              {t("wide")}
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
      </div>

      {/* 3. Appearance / Theme */}
      <div className="space-y-3">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t("appearance")}
        </h4>
        <div className="flex items-center justify-between rounded-xl border bg-card/40 p-3">
          <div>
            <Label className="text-sm font-medium">{t("theme")}</Label>
            <p className="text-xs text-muted-foreground">{t("active_color_mode")}</p>
          </div>
          <div className="inline-flex rounded-lg border p-1 bg-muted/40 gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setTheme("system")}
              className={cn(
                "h-7 w-8 p-0 rounded-md transition-all text-muted-foreground",
                theme === "system" && "bg-background text-foreground shadow-xs font-medium"
              )}
              title={t("theme_system")}
            >
              <Monitor className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setTheme("light")}
              className={cn(
                "h-7 w-8 p-0 rounded-md transition-all text-muted-foreground",
                theme === "light" && "bg-background text-foreground shadow-xs font-medium"
              )}
              title={t("theme_light")}
            >
              <Sun className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setTheme("dark")}
              className={cn(
                "h-7 w-8 p-0 rounded-md transition-all text-muted-foreground",
                theme === "dark" && "bg-background text-foreground shadow-xs font-medium"
              )}
              title={t("theme_dark")}
            >
              <Moon className="size-4" />
            </Button>
          </div>
        </div>
      </div>

      {/* Palette Customization */}
      <div className="space-y-2.5">
        <div
          className="inline-flex rounded-md border bg-muted/40 p-0.5 gap-0.5"
          role="group"
          aria-label={t("theme_palette_editor")}
        >
          <button
            type="button"
            aria-pressed={editingPalette === "light"}
            onClick={() => setEditingPalette("light")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-sm px-2.5 py-1 text-xs transition-colors",
              editingPalette === "light"
                ? "bg-background text-foreground font-medium shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Sun className="size-3" /> {t("light_theme")}
          </button>
          <button
            type="button"
            aria-pressed={editingPalette === "dark"}
            onClick={() => setEditingPalette("dark")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-sm px-2.5 py-1 text-xs transition-colors",
              editingPalette === "dark"
                ? "bg-background text-foreground font-medium shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Moon className="size-3" /> {t("dark_theme")}
          </button>
        </div>

        {editingPalette === "light" ? (
          <ThemeSection
            mode="light"
            config={lightThemeConfig}
            presets={LIGHT_PRESETS}
            onChange={setLightThemeConfig}
            onReset={() => resetThemeConfig("light")}
          />
        ) : (
          <ThemeSection
            mode="dark"
            config={darkThemeConfig}
            presets={DARK_PRESETS}
            onChange={setDarkThemeConfig}
            onReset={() => resetThemeConfig("dark")}
          />
        )}
      </div>

      <Separator />

      {/* Density */}
      <DensityRow density={density} setDensity={setDensity} />

      <Separator />

      {/* Font Size */}
      <div className="rounded-xl border border-border/70 bg-card/40 p-3.5 space-y-2">
        <div className="flex items-center justify-between">
          <Label className="text-sm font-medium">{t("font_size")}</Label>
          <span className="text-[11px] font-mono tabular-nums text-muted-foreground">{t("default")}: {DEFAULT_FONT_SIZE}px</span>
        </div>
        <FontSizeSlider fontSize={fontSize} setFontSize={setFontSize} />
        <p className="text-[11px] text-muted-foreground">
          {t("font_size_desc")}
        </p>
      </div>
    </div>
  );
}

function ThemeSection({
  mode,
  config,
  presets,
  onChange,
  onReset,
}: {
  mode: "light" | "dark";
  config: ThemeColorConfig;
  presets: ColorPreset[];
  onChange: (patch: Partial<ThemeColorConfig>) => void;
  onReset: () => void;
}) {
  const { t, language } = useTranslation();
  const isLight = mode === "light";
  const title = isLight ? t("light_theme") : t("dark_theme");

  const handlePresetSelect = (presetId: string) => {
    const found = presets.find((p) => p.id === presetId);
    if (found) {
      onChange({
        preset: found.id,
        background: found.background,
        foreground: found.foreground,
        accent: found.accent,
      });
    }
  };

  const handleColorChange = (key: "background" | "foreground" | "accent", color: string) => {
    onChange({
      preset: "custom",
      [key]: color,
    });
  };

  return (
    <div className="rounded-xl border bg-card/40 p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h4 className="text-xs font-semibold tracking-wide text-foreground">{title}</h4>
        {config.preset === "custom" && (
          <Badge variant="secondary" className="text-[10px] h-4 font-normal">
            {t("custom")}
          </Badge>
        )}
      </div>

      <div className="flex items-center justify-between py-1">
        <Label className="text-xs text-foreground/80 font-normal">{t("preset")}</Label>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onReset}
            className="size-7 p-0 text-muted-foreground hover:text-foreground"
            title={t("reset_preset_defaults")}
          >
            <RotateCcw className="size-3.5" />
          </Button>
          <Select value={config.preset} onValueChange={handlePresetSelect}>
            <SelectTrigger className="h-7 w-40 text-xs">
              <SelectValue placeholder={t("select_preset")} />
            </SelectTrigger>
            <SelectContent>
              {presets.map((p) => (
                <SelectItem key={p.id} value={p.id} className="text-xs">
                  {p.name}
                </SelectItem>
              ))}
              {config.preset === "custom" && (
                <SelectItem value="custom" className="text-xs">
                  {t("custom")}
                </SelectItem>
              )}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="space-y-1.5 pt-1 border-t border-border/50">
        <ColorFieldRow
          mode={mode}
          colorKey="background"
          label={t("background")}
          value={config.background}
          onChange={(c) => handleColorChange("background", c)}
        />
        <ColorFieldRow
          mode={mode}
          colorKey="foreground"
          label={t("foreground")}
          value={config.foreground}
          onChange={(c) => handleColorChange("foreground", c)}
        />
        <ColorFieldRow
          mode={mode}
          colorKey="accent"
          label={t("accent")}
          value={config.accent}
          onChange={(c) => handleColorChange("accent", c)}
        />
      </div>
    </div>
  );
}

function ColorFieldRow({
  mode,
  colorKey,
  label,
  value,
  onChange,
}: {
  mode: "light" | "dark";
  colorKey: "background" | "foreground" | "accent";
  label: string;
  value: string;
  onChange: (val: string) => void;
}) {
  const { t } = useTranslation();
  const { resolvedTheme } = useTheme();
  const [draft, setDraft] = React.useState(value);
  const colorInputRef = React.useRef<HTMLInputElement | null>(null);
  // rAF + debounce refs: live drags must never hit the store per tick.
  // (number, not ReturnType<typeof setTimeout>: these are window timers.)
  const rafRef = React.useRef<number>(0);
  const commitTimerRef = React.useRef<number | undefined>(undefined);
  const latestRef = React.useRef(value);
  // Last previewed-but-uncommitted value. Powers the unmount FLUSH (commit,
  // don't discard) and the invalid-blur revert below.
  const pendingRef = React.useRef<string | null>(null);
  // Stable commit for unmount cleanup (avoids a stale onChange closure).
  // Assigned in an effect: writing refs during render trips react-hooks/refs.
  const onChangeRef = React.useRef(onChange);
  React.useEffect(() => {
    onChangeRef.current = onChange;
  });
  // Live DOM previews only make sense for the ACTIVE mode. Previewing the
  // inactive section's palette would flash the whole app to the wrong mode
  // and get reverted by the applier on commit — the swatch + hex field
  // still track locally, and the debounced commit lands normally.
  const isActiveMode = mode === resolvedTheme;

  React.useEffect(() => {
    setDraft(value);
    latestRef.current = value;
    // An external change (e.g. preset pick) wins over any in-flight drag:
    // drop the pending commit or it would overwrite the new value ~140ms
    // later and resurrect the drag.
    if (commitTimerRef.current !== undefined) {
      window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = undefined;
    }
    pendingRef.current = null;
    window.cancelAnimationFrame(rafRef.current);
  }, [value]);

  // Commit (don't discard) any pending drag value on unmount — dialog
  // closed or tab switched mid-drag. zustand sets are safe post-unmount;
  // the still-mounted applier applies the commit, healing the DOM.
  React.useEffect(() => {
    return () => {
      window.cancelAnimationFrame(rafRef.current);
      if (commitTimerRef.current !== undefined) {
        window.clearTimeout(commitTimerRef.current);
        commitTimerRef.current = undefined;
      }
      const pending = pendingRef.current;
      pendingRef.current = null;
      if (pending !== null && pending !== latestRef.current) {
        try {
          onChangeRef.current(pending);
        } catch {
          /* commit is best-effort on teardown */
        }
      }
    };
  }, []);

  /** Repaint the DOM from the committed store truth (undoes a preview). */
  const revertPreview = React.useCallback(() => {
    pendingRef.current = null;
    try {
      const state = useAppStore.getState();
      const active =
        resolvedTheme === "dark" ? state.darkThemeConfig : state.lightThemeConfig;
      previewThemeColors(resolvedTheme, active);
    } catch {
      /* revert is best-effort */
    }
  }, [resolvedTheme]);

  /**
   * Per-tick fast path for native-picker drags (60+/s): update the local
   * draft + paint straight to the DOM on the next animation frame. The
   * zustand set + localStorage persist + full-subscriber re-render + 27 CSS
   * var writes happen ONCE, debounced, when the drag pauses — that storm is
   * what made live switching hang.
   */
  const previewLive = React.useCallback(
    (next: string) => {
      pendingRef.current = next;
      if (isActiveMode) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = window.requestAnimationFrame(() => {
          try {
            const state = useAppStore.getState();
            const base = mode === "dark" ? state.darkThemeConfig : state.lightThemeConfig;
            previewThemeColors(mode, { ...base, preset: "custom", [colorKey]: next });
          } catch {
            /* preview is best-effort; the debounced commit still applies */
          }
        });
      }
      if (commitTimerRef.current !== undefined) window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = window.setTimeout(() => {
        commitTimerRef.current = undefined;
        pendingRef.current = null;
        // Skip no-op commits (drag ended where it started).
        if (next !== latestRef.current) onChange(next);
      }, 140);
    },
    [mode, colorKey, isActiveMode, onChange],
  );

  const handleHexChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    setDraft(raw);
    if (isValidHex(raw)) {
      previewLive(normalizeHex(raw));
    }
  };

  const handleNativePicker = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value.toUpperCase();
    setDraft(val);
    previewLive(val);
  };

  // Swatch + native input track the LOCAL draft (not the debounced store
  // value) so the picked color is visible mid-drag.
  const hexSafe = isValidHex(draft)
    ? normalizeHex(draft)
    : isValidHex(value)
      ? normalizeHex(value)
      : "#10B981";

  return (
    <div className="flex items-center justify-between py-0.5">
      <Label className="text-xs text-foreground/80 font-normal">{label}</Label>
      <div className="flex items-center gap-2">
        <div className="relative">
          <button
            type="button"
            onClick={() => colorInputRef.current?.click()}
            className="size-6 rounded-md border border-border/80 shadow-2xs hover:scale-105 active:scale-95 transition-transform cursor-pointer"
            style={{ backgroundColor: hexSafe }}
            title={`${t("pick_color")} (${label})`}
          />
          <input
            ref={colorInputRef}
            type="color"
            value={hexSafe}
            onChange={handleNativePicker}
            className="sr-only"
            tabIndex={-1}
          />
        </div>
        <Input
          value={draft}
          onChange={handleHexChange}
          onBlur={() => {
            // Cancel any pending drag commit AND any queued preview frame —
            // blur is authoritative, and a stale frame must not repaint a
            // preview after the revert below.
            if (commitTimerRef.current !== undefined) {
              window.clearTimeout(commitTimerRef.current);
              commitTimerRef.current = undefined;
            }
            window.cancelAnimationFrame(rafRef.current);
            pendingRef.current = null;
            if (isValidHex(draft)) {
              onChange(normalizeHex(draft));
            } else {
              // Invalid text: revert the DOM preview to the committed
              // store truth (otherwise the previewed-but-never-committed
              // color sticks with no heal path) and reset the field.
              revertPreview();
              setDraft(value);
            }
          }}
          placeholder="#000000"
          className="h-7 w-24 px-2 font-mono text-xs uppercase"
        />
      </div>
    </div>
  );
}

function DensityRow({ density, setDensity }: { density: "comfortable" | "compact"; setDensity: (d: "comfortable" | "compact") => void }) {
  const { t, language } = useTranslation();
  return (
    <div className="flex items-center justify-between">
      <div>
        <Label className="text-sm">{t("density")}</Label>
        <p className="text-[11px] text-muted-foreground">{t("density_desc")}</p>
      </div>
      <ToggleGroup
        type="single"
        value={density}
        onValueChange={(v) => {
          if (v === "comfortable" || v === "compact") setDensity(v);
        }}
        variant="outline"
        size="sm"
      >
        <ToggleGroupItem value="comfortable" className="text-xs px-3">
          {t("comfortable")}
        </ToggleGroupItem>
        <ToggleGroupItem value="compact" className="text-xs px-3">
          {t("compact")}
        </ToggleGroupItem>
      </ToggleGroup>
    </div>
  );
}

function FontSizeSlider({ fontSize, setFontSize }: { fontSize: number; setFontSize: (s: number) => void }) {
  const { t } = useTranslation();
  // Same drag-storm avoidance as ColorFieldRow: slider ticks paint straight
  // to the DOM (root font-size → instant preview, no re-render), while the
  // store set + localStorage persist debounce behind the drag.
  // (number, not ReturnType<typeof setTimeout>: this is a window timer.)
  const commitTimerRef = React.useRef<number | undefined>(undefined);
  const latestRef = React.useRef(fontSize);
  const pendingRef = React.useRef<number | null>(null);
  const setFontSizeRef = React.useRef(setFontSize);
  React.useEffect(() => {
    setFontSizeRef.current = setFontSize;
  });
  // Local thumb position: the store value lags behind the drag (debounced),
  // so the slider must track locally or the thumb freezes mid-drag.
  const [localSize, setLocalSize] = React.useState(fontSize);
  React.useEffect(() => {
    setLocalSize(fontSize);
    latestRef.current = fontSize;
    // Same external-wins rule as ColorFieldRow: drop in-flight drag state
    // when the store value moves underneath us (e.g. reset from elsewhere).
    if (commitTimerRef.current !== undefined) {
      window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = undefined;
    }
    pendingRef.current = null;
  }, [fontSize]);
  // Commit (don't discard) a pending drag value on unmount.
  React.useEffect(() => {
    return () => {
      if (commitTimerRef.current !== undefined) {
        window.clearTimeout(commitTimerRef.current);
        commitTimerRef.current = undefined;
      }
      const pending = pendingRef.current;
      pendingRef.current = null;
      if (pending !== null && pending !== latestRef.current) {
        try {
          setFontSizeRef.current(pending);
        } catch {
          /* commit is best-effort on teardown */
        }
      }
    };
  }, []);
  const handleSizeInput = React.useCallback(
    (next: number) => {
      setLocalSize(next);
      pendingRef.current = next;
      try {
        document.documentElement.style.fontSize = `${next}px`;
      } catch {
        /* preview is best-effort */
      }
      if (commitTimerRef.current !== undefined) window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = window.setTimeout(() => {
        commitTimerRef.current = undefined;
        pendingRef.current = null;
        if (next !== latestRef.current) setFontSize(next);
      }, 140);
    },
    [setFontSize],
  );
  const handleResetSize = React.useCallback(() => {
    // Clear any pending drag commit first, or it resurrects the drag value
    // ~140ms later and undoes the reset.
    if (commitTimerRef.current !== undefined) {
      window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = undefined;
    }
    pendingRef.current = null;
    setLocalSize(DEFAULT_FONT_SIZE);
    setFontSize(DEFAULT_FONT_SIZE);
  }, [setFontSize]);
  return (
    <div className="mt-2 flex items-center gap-3">
      <span className="text-[11px] font-mono text-muted-foreground">{FONT_SIZE_MIN}</span>
      <Slider min={FONT_SIZE_MIN} max={FONT_SIZE_MAX} step={1} value={[localSize]} onValueChange={(v) => handleSizeInput(v[0] ?? DEFAULT_FONT_SIZE)} className="flex-1" />
      <span className="text-[11px] font-mono text-muted-foreground">{FONT_SIZE_MAX}</span>
      <span className="text-xs font-mono w-8 text-end">{localSize}px</span>
      {fontSize !== DEFAULT_FONT_SIZE && (
        <Button
          variant="ghost"
          size="icon"
          className="size-6 text-muted-foreground hover:text-foreground shrink-0"
          onClick={handleResetSize}
          title={`${t("reset_to_default")} (${DEFAULT_FONT_SIZE}px)`}
        >
          <RotateCcw className="size-3" />
        </Button>
      )}
    </div>
  );
}

const ToolToggleRow = React.memo(function ToolToggleRow({
  id,
  name,
  source,
  badgeVariant,
  checked,
  onToggle,
}: {
  id: string;
  name: string;
  source: string;
  badgeVariant: "secondary" | "outline";
  checked: boolean;
  onToggle: (name: string, enable: boolean) => void;
}) {
  return (
    <Label
      htmlFor={`tool-${id}`}
      className="flex items-center gap-2 px-2.5 py-1.5 text-xs hover:bg-accent/40 cursor-pointer"
    >
      <Switch
        id={`tool-${id}`}
        checked={checked}
        onCheckedChange={(v) => onToggle(name, v)}
      />
      <span className="font-mono truncate">{name}</span>
      <Badge variant={badgeVariant} className="ms-auto text-[9px] h-4 shrink-0 font-normal">
        {source}
      </Badge>
    </Label>
  );
});

/* ----------------------------- Agent ----------------------------- */
function AgentTab() {
  const { t, language } = useTranslation();
  const selectedProvider = useAppStore((s) => s.selectedProvider);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const composerMode = useAppStore((s) => s.composerMode);
  const setComposerMode = useAppStore((s) => s.setComposerMode);
  const systemPrompt = useAppStore((s) => s.systemPrompt);
  const setSystemPrompt = useAppStore((s) => s.setSystemPrompt);
  const applyChatModelSelection = useAppStore((s) => s.applyChatModelSelection);
  const providers = useAppStore((s) => s.providers);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const plugins = useAppStore((s) => s.plugins);
  const enabledTools = useAppStore((s) => s.enabledTools);
  const setEnabledTools = useAppStore((s) => s.setEnabledTools);
  const soundSettings = useAppStore((s) => s.soundSettings);
  const setSoundSettings = useAppStore((s) => s.setSoundSettings);
  const [toolQuery, setToolQuery] = React.useState("");

  // Buffer system prompt typing locally so global store subscribers never re-render per keystroke.
  const [draftPrompt, setDraftPrompt] = React.useState(systemPrompt);
  const promptTimerRef = React.useRef<number | undefined>(undefined);
  const pendingPromptRef = React.useRef<string | null>(null);
  const latestStorePromptRef = React.useRef(systemPrompt);
  const setSystemPromptRef = React.useRef(setSystemPrompt);
  React.useEffect(() => {
    setSystemPromptRef.current = setSystemPrompt;
  });

  React.useEffect(() => {
    setDraftPrompt(systemPrompt);
    latestStorePromptRef.current = systemPrompt;
    if (promptTimerRef.current !== undefined) {
      window.clearTimeout(promptTimerRef.current);
      promptTimerRef.current = undefined;
    }
    pendingPromptRef.current = null;
  }, [systemPrompt]);

  const flushPrompt = React.useCallback((nextValue?: string) => {
    if (promptTimerRef.current !== undefined) {
      window.clearTimeout(promptTimerRef.current);
      promptTimerRef.current = undefined;
    }
    const target = nextValue ?? pendingPromptRef.current;
    pendingPromptRef.current = null;
    if (target !== null && target !== latestStorePromptRef.current) {
      latestStorePromptRef.current = target;
      setSystemPromptRef.current(target);
    }
  }, []);

  React.useEffect(() => {
    return () => {
      if (promptTimerRef.current !== undefined) {
        window.clearTimeout(promptTimerRef.current);
        promptTimerRef.current = undefined;
      }
      const pending = pendingPromptRef.current;
      pendingPromptRef.current = null;
      if (pending !== null && pending !== latestStorePromptRef.current) {
        try {
          setSystemPromptRef.current(pending);
        } catch {
          /* best-effort flush on unmount */
        }
      }
    };
  }, []);

  const handlePromptChange = React.useCallback((next: string) => {
    setDraftPrompt(next);
    pendingPromptRef.current = next;
    if (promptTimerRef.current !== undefined) {
      window.clearTimeout(promptTimerRef.current);
    }
    promptTimerRef.current = window.setTimeout(() => {
      promptTimerRef.current = undefined;
      pendingPromptRef.current = null;
      if (next !== latestStorePromptRef.current) {
        latestStorePromptRef.current = next;
        setSystemPromptRef.current(next);
      }
    }, 220);
  }, []);

  const categorizedTools = React.useMemo(() => {
    const builtin = PUBLIC_BUILTIN_TOOL_NAMES.map((name) => ({
      id: `builtin:${name}`,
      name,
      category: "builtin" as const,
      source: t("builtin"),
    }));
    const mcp = mcpServers.flatMap(
      (s) =>
        s.tools?.map((tool) => ({
          id: `mcp:${s.id}:${tool.name}`,
          name: tool.name,
          category: "mcp" as const,
          source: s.name,
        })) ?? [],
    );
    const plugin = plugins.flatMap((p) => {
      if (!p.enabled) return [];
      const manifest = p.manifest as { tools?: Array<{ name?: string }> } | undefined;
      if (!Array.isArray(manifest?.tools)) return [];
      return manifest.tools
        .filter((tool): tool is { name: string } => Boolean(tool?.name))
        .map((tool) => ({
          id: `plugin:${p.id}:${tool.name}`,
          name: tool.name,
          category: "plugin" as const,
          source: p.name,
        }));
    });
    return { builtin, mcp, plugin };
  }, [mcpServers, plugins, t]);

  // Empty enabledTools means "all built-in + active integration tools" (executor default).
  const isAllDefault = enabledTools.length === 0;
  const activeSet = React.useMemo(() => {
    if (isAllDefault) {
      return new Set<string>([
        ...PUBLIC_BUILTIN_TOOL_NAMES,
        ...categorizedTools.mcp.map((x) => x.name),
        ...categorizedTools.plugin.map((x) => x.name),
      ]);
    }
    return new Set<string>(enabledTools);
  }, [isAllDefault, enabledTools, categorizedTools]);

  const filteredToolGroups = React.useMemo(() => {
    const q = toolQuery.trim().toLowerCase();
    const match = (item: { name: string; source: string }) =>
      !q || item.name.toLowerCase().includes(q) || item.source.toLowerCase().includes(q);
    return [
      {
        heading: t("builtin"),
        items: categorizedTools.builtin.filter(match),
        badgeVariant: "secondary" as const,
      },
      {
        heading: t("mcp"),
        items: categorizedTools.mcp.filter(match),
        badgeVariant: "outline" as const,
      },
      {
        heading: t("plugins"),
        items: categorizedTools.plugin.filter(match),
        badgeVariant: "outline" as const,
      },
    ];
  }, [categorizedTools, toolQuery, t]);

  const activeSetRef = React.useRef(activeSet);
  React.useEffect(() => {
    activeSetRef.current = activeSet;
  });

  const toggleToolEnabled = React.useCallback(
    (toolName: string, enable: boolean) => {
      const next = new Set(activeSetRef.current);
      if (enable) next.add(toolName);
      else next.delete(toolName);
      setEnabledTools(Array.from(next));
    },
    [setEnabledTools],
  );

  const currentModels = React.useMemo(() => {
    return providers.find((p) => p.id === selectedProvider)?.models ?? [];
  }, [providers, selectedProvider]);

  return (
    <div className="space-y-5 max-w-3xl">
      <div>
        <h3 className="text-base font-semibold">{t("agent_configuration")}</h3>
        <p className="text-sm text-muted-foreground mt-0.5">
          {t("agent_config_desc")}
        </p>
      </div>

      <div className="grid sm:grid-cols-2 gap-3">
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("default_provider")}</Label>
          <Select
            value={selectedProvider}
            onValueChange={(v) => {
              const newProv = v as ProviderId;
              const provModels = providers.find((p) => p.id === newProv)?.models ?? [];
              const newModel = provModels.length > 0 ? provModels[0].id : selectedModel;
              void applyChatModelSelection(newProv, newModel);
            }}
          >
            <SelectTrigger className="w-full">
              <SelectValue placeholder={t("select_provider")} />
            </SelectTrigger>
            <SelectContent>
              {providers.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid gap-1.5">
          <Label className="text-xs">{t("default_model")}</Label>
          <Select
            value={selectedModel}
            onValueChange={(v) => void applyChatModelSelection(selectedProvider, v)}
          >
            <SelectTrigger className="w-full font-mono text-xs">
              <SelectValue placeholder={t("select_model")} />
            </SelectTrigger>
            <SelectContent>
              {currentModels.map((m) => (
                <SelectItem key={m.id} value={m.id} className="font-mono text-xs">
                  {m.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="grid gap-1.5">
        <Label className="text-xs">{t("default_mode")}</Label>
        <ToggleGroup
          type="single"
          value={composerMode}
          onValueChange={(v) => {
            if (v) setComposerMode(v as AgentMode);
          }}
          variant="outline"
          size="sm"
          className="w-fit"
        >
          {AGENT_MODES.map((m) => {
            const Icon = m.icon;
            return (
              <ToggleGroupItem
                key={m.value}
                value={m.value}
                className="text-xs gap-1.5 px-3 h-8"
              >
                <Icon className="size-3.5 text-muted-foreground" />
                {t(m.value) || m.label}
              </ToggleGroupItem>
            );
          })}
        </ToggleGroup>
      </div>

      <div className="grid gap-1.5">
        <div className="flex items-center justify-between">
          <Label htmlFor="sysprompt" className="text-xs">{t("system_prompt_instructions")}</Label>
          {draftPrompt.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 text-[11px] gap-1 text-muted-foreground hover:text-foreground"
              onClick={() => {
                if (promptTimerRef.current !== undefined) {
                  window.clearTimeout(promptTimerRef.current);
                  promptTimerRef.current = undefined;
                }
                pendingPromptRef.current = null;
                latestStorePromptRef.current = "";
                setDraftPrompt("");
                setSystemPrompt("");
                toast.success(tOr("system_prompt_cleared", "Custom instructions cleared", language));
              }}
            >
              <X className="size-3" /> {tOr("clear", "Clear", language)}
            </Button>
          )}
        </div>
        <Textarea
          id="sysprompt"
          value={draftPrompt}
          onChange={(e) => handlePromptChange(e.target.value)}
          onBlur={() => flushPrompt(draftPrompt)}
          placeholder={tOr(
            "system_prompt_placeholder",
            "Optional custom instructions appended across turns. Leave blank unless you want to enforce specific rules.",
            language,
          )}
          className="min-h-[110px] text-xs font-mono"
        />
      </div>

      <Separator />

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="space-y-0.5">
            <Label htmlFor="sound-notifications-toggle" className="text-sm font-medium flex items-center gap-1.5">
              {soundSettings.enabled ? (
                <Volume2 className="size-3.5 text-muted-foreground" />
              ) : (
                <VolumeX className="size-3.5 text-muted-foreground" />
              )}
              {t("sound_notifications")}
            </Label>
            <p className="text-xs text-muted-foreground">{t("sound_notifications_desc")}</p>
          </div>
          <Switch
            id="sound-notifications-toggle"
            checked={soundSettings.enabled}
            onCheckedChange={(checked) => setSoundSettings({ enabled: checked })}
          />
        </div>

        <div className={cn("rounded-xl border bg-card/40 divide-y", !soundSettings.enabled && "opacity-60")}>
          <div className="px-3.5 py-3 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <Label className="text-xs font-medium">{t("sound_volume")}</Label>
              <span className="font-mono text-[11px] text-muted-foreground">
                {Math.round(soundSettings.volume * 100)}%
              </span>
            </div>
            <Slider
              min={0}
              max={100}
              step={5}
              value={[Math.round(soundSettings.volume * 100)]}
              disabled={!soundSettings.enabled}
              onValueChange={(v) => setSoundSettings({ volume: (v[0] ?? 50) / 100 })}
            />
          </div>

          <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
            <div className="space-y-0.5">
              <Label htmlFor="sound-only-unfocused" className="text-xs font-medium">
                {t("sound_only_unfocused")}
              </Label>
              <p className="text-[11px] text-muted-foreground">{t("sound_only_unfocused_desc")}</p>
            </div>
            <Switch
              id="sound-only-unfocused"
              checked={soundSettings.onlyWhenUnfocused}
              disabled={!soundSettings.enabled}
              onCheckedChange={(checked) => setSoundSettings({ onlyWhenUnfocused: checked })}
            />
          </div>

          {(
            [
              {
                kind: "attention" as SoundEventKind,
                key: "attention" as const,
                label: t("sound_event_attention"),
                desc: t("sound_event_attention_desc"),
              },
              {
                kind: "done" as SoundEventKind,
                key: "done" as const,
                label: t("sound_event_done"),
                desc: t("sound_event_done_desc"),
              },
              {
                kind: "subagent_done" as SoundEventKind,
                key: "subagentDone" as const,
                label: t("sound_event_subagent_done"),
                desc: t("sound_event_subagent_done_desc"),
              },
              {
                kind: "error" as SoundEventKind,
                key: "error" as const,
                label: t("sound_event_error"),
                desc: t("sound_event_error_desc"),
              },
            ]
          ).map((row) => (
            <div key={row.kind} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <div className="space-y-0.5 min-w-0">
                <Label htmlFor={`sound-event-${row.kind}`} className="text-xs font-medium">
                  {row.label}
                </Label>
                <p className="text-[11px] text-muted-foreground">{row.desc}</p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 w-7 p-0 text-muted-foreground hover:text-foreground"
                  aria-label={`${t("sound_preview")} ${row.label}`}
                  title={t("sound_preview")}
                  onClick={() => playSound(row.kind, { settings: soundSettings, force: true })}
                >
                  <Play className="size-3.5" />
                </Button>
                <Switch
                  id={`sound-event-${row.kind}`}
                  checked={soundSettings.events[row.key]}
                  disabled={!soundSettings.enabled}
                  onCheckedChange={(checked) =>
                    setSoundSettings({ events: { [row.key]: checked } })
                  }
                />
              </div>
            </div>
          ))}
        </div>
      </div>

      <Separator />

      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label className="text-xs">{t("enabled_tools")}</Label>
          <div className="flex items-center gap-1.5 ms-auto">
            {!isAllDefault && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 text-[11px] gap-1"
                onClick={() => setEnabledTools([])}
              >
                <RotateCcw className="size-3" /> {t("reset_to_default")}
              </Button>
            )}
            <div className="relative">
              <Search className="size-3 text-muted-foreground absolute start-2 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                value={toolQuery}
                onChange={(e) => setToolQuery(e.target.value)}
                placeholder={tOr("filter_tools", "Filter tools...", language)}
                aria-label={tOr("filter_tools", "Filter tools", language)}
                className="h-7 w-44 ps-6.5 pe-6 text-xs"
              />
              {toolQuery && (
                <button
                  type="button"
                  onClick={() => setToolQuery("")}
                  aria-label={tOr("clear_filter", "Clear tool filter", language)}
                  className="absolute end-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="rounded-md border divide-y max-h-60 overflow-y-auto">
          {filteredToolGroups.every((group) => group.items.length === 0) ? (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">
              {t("no_tools_matching", { filter: toolQuery })}
            </div>
          ) : (
            filteredToolGroups.map((group) =>
              group.items.length === 0 ? null : (
                <div key={group.heading} className="divide-y">
                  <div className="bg-muted/40 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {group.heading} ({group.items.length})
                  </div>
                  {group.items.map((tItem) => (
                    <ToolToggleRow
                      key={tItem.id}
                      id={tItem.id}
                      name={tItem.name}
                      source={tItem.source}
                      badgeVariant={group.badgeVariant}
                      checked={activeSet.has(tItem.name)}
                      onToggle={toggleToolEnabled}
                    />
                  ))}
                </div>
              ),
            )
          )}
        </div>
      </div>
    </div>
  );
}

/* ----------------------------- Security & Privacy ----------------------------- */
function SecurityTab() {
  const { t, language } = useTranslation();
  const instanceToken = useInstanceToken();
  const sec = useAppStore((s) => s.securitySettings);
  const setSec = useAppStore((s) => s.setSecuritySettings);
  const [rotateOpen, setRotateOpen] = React.useState(false);

  const [draftRegex, setDraftRegex] = React.useState(sec.customRedactionRegex);
  const [regexError, setRegexError] = React.useState<string | null>(null);
  const regexTimerRef = React.useRef<number | undefined>(undefined);
  const latestRegexRef = React.useRef(sec.customRedactionRegex);
  const setSecRef = React.useRef(setSec);
  React.useEffect(() => {
    setSecRef.current = setSec;
  });

  React.useEffect(() => {
    setDraftRegex(sec.customRedactionRegex);
    latestRegexRef.current = sec.customRedactionRegex;
    setRegexError(null);
    if (regexTimerRef.current !== undefined) {
      window.clearTimeout(regexTimerRef.current);
      regexTimerRef.current = undefined;
    }
  }, [sec.customRedactionRegex]);

  const validateRegex = (pattern: string): string | null => {
    if (!pattern) return null;
    try {
      new RegExp(pattern);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : "Invalid regular expression";
    }
  };

  const commitRegex = React.useCallback((pattern: string) => {
    if (regexTimerRef.current !== undefined) {
      window.clearTimeout(regexTimerRef.current);
      regexTimerRef.current = undefined;
    }
    const err = validateRegex(pattern);
    setRegexError(err);
    if (!err && pattern !== latestRegexRef.current) {
      latestRegexRef.current = pattern;
      setSecRef.current({ customRedactionRegex: pattern });
    }
  }, []);

  React.useEffect(() => {
    return () => {
      if (regexTimerRef.current !== undefined) {
        window.clearTimeout(regexTimerRef.current);
        regexTimerRef.current = undefined;
      }
    };
  }, []);

  const handleRegexChange = React.useCallback((pattern: string) => {
    setDraftRegex(pattern);
    const err = validateRegex(pattern);
    setRegexError(err);
    if (regexTimerRef.current !== undefined) {
      window.clearTimeout(regexTimerRef.current);
    }
    if (!err) {
      regexTimerRef.current = window.setTimeout(() => {
        regexTimerRef.current = undefined;
        if (pattern !== latestRegexRef.current) {
          latestRegexRef.current = pattern;
          setSecRef.current({ customRedactionRegex: pattern });
        }
      }, 200);
    }
  }, []);

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h3 className="text-base font-semibold">{t("security_guardrails")}</h3>
        <p className="text-sm text-muted-foreground mt-0.5">
          {t("security_guardrails_desc")}
        </p>
      </div>

      {/* Pre-flight Secret & Credential Redaction */}
      <div className="rounded-lg border p-4 space-y-4 bg-card/40">
        <div className="flex items-center gap-2 border-b pb-2">
          <Lock className="size-4 text-muted-foreground" />
          <h4 className="text-xs font-semibold uppercase tracking-wider text-foreground">{t("secret_scrubbing_title")}</h4>
        </div>

        <div className="flex items-start justify-between gap-3">
          <div className="space-y-0.5">
            <Label className="text-xs font-medium cursor-pointer" htmlFor="autoScrubSecrets">
              {t("auto_scrub_title")}
            </Label>
            <p className="text-[11px] text-muted-foreground">
              {t("auto_scrub_desc")}
            </p>
          </div>
          <Switch
            id="autoScrubSecrets"
            checked={sec.autoScrubSecrets}
            onCheckedChange={(v) => {
              setSec({ autoScrubSecrets: v });
              toast.success(v ? t("secret_scrubbing_enabled") : t("secret_scrubbing_disabled"));
            }}
          />
        </div>

        <div className="grid gap-1.5 pt-1">
          <Label htmlFor="customRedactionRegex" className="text-xs">{t("custom_redaction_regex")}</Label>
          <Input
            id="customRedactionRegex"
            placeholder="e.g. COMPANY_TOKEN_[A-Z0-9]+"
            value={draftRegex}
            onChange={(e) => handleRegexChange(e.target.value)}
            onBlur={() => commitRegex(draftRegex)}
            aria-invalid={Boolean(regexError)}
            className="h-8 text-xs font-mono"
          />
          {regexError ? (
            <p className="text-[11px] text-destructive">
              {regexError}
            </p>
          ) : (
            <p className="text-[10px] text-muted-foreground">
              {t("custom_redaction_desc")}
            </p>
          )}
        </div>
      </div>

      {/* Destructive Action Safety & Encryption */}
      <div className="rounded-lg border p-4 space-y-4 bg-card/40">
        <div className="flex items-center gap-2 border-b pb-2">
          <ShieldCheck className="size-4 text-muted-foreground" />
          <h4 className="text-xs font-semibold uppercase tracking-wider text-foreground">{t("destructive_action_title")}</h4>
        </div>

        <div className="flex items-start justify-between gap-3">
          <div className="space-y-0.5">
            <div className="text-xs font-medium">{t("auto_checkpoint_title")}</div>
            <p className="text-[11px] text-muted-foreground">
              {t("auto_checkpoint_desc")}
            </p>
          </div>
          <Badge variant="outline" className="text-[11px] px-2 py-0.5">
            {t("always_on")}
          </Badge>
        </div>

        <div className="pt-2 border-t flex items-center justify-between">
          <div>
            <div className="text-xs font-medium">{t("master_key_encryption")}</div>
            <div className="text-[11px] text-muted-foreground">{t("master_key_encryption_desc")}</div>
          </div>
          <Button variant="outline" size="sm" className="h-7 text-xs gap-1" onClick={() => setRotateOpen((v) => !v)}>
            <RefreshCw className="size-3" /> {t("rotate_master_key")}
          </Button>
        </div>

        <div className="pt-2 border-t flex items-center justify-between">
          <div>
            <div className="text-xs font-medium flex items-center gap-1.5">
              <Database className="size-3.5 text-muted-foreground" /> {t("database_backup_title")}
            </div>
            <div className="text-[11px] text-muted-foreground">{t("database_backup_desc")}</div>
          </div>
          <Button variant="outline" size="sm" className="h-7 text-xs gap-1" asChild>
            <a href={withInstanceTokenQuery("/api/backup", instanceToken)} download>
              <Download className="size-3" /> {t("download_backup")}
            </a>
          </Button>
        </div>

        {rotateOpen && (
          <div className="rounded-md border bg-muted/30 p-3 text-xs space-y-1.5">
            <p className="font-medium text-foreground">{t("server_key_rotation_instructions")}</p>
            <p className="text-muted-foreground text-[11px]">
              {tOr(
                "encryption_key_rotation_note",
                "Set a 64-hex-character ENCRYPTION_KEY environment variable or replace .secret_key inside your HermOS data directory, then restart HermOS.",
                language,
              )}
            </p>
            <Button size="sm" variant="ghost" className="h-6 text-[11px]" onClick={() => setRotateOpen(false)}>
              {t("close")}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/* ----------------------------- About ----------------------------- */
interface ReleaseFeedItem {
  tag: string;
  name: string;
  publishedAt: string;
  notes: string;
  url: string;
}

let releaseFeedCache: { repo: string; at: number; items: ReleaseFeedItem[] } | null = null;
const RELEASE_FEED_TTL_MS = 5 * 60 * 1000;

async function fetchReleaseFeed(repoUrl: string, signal?: AbortSignal): Promise<ReleaseFeedItem[]> {
  const m = /github\.com\/([^/]+\/[^/]+)/.exec(repoUrl);
  const repo = m ? m[1].replace(/\/$/, "") : "WFekik/HermOS-IDE";
  const now = Date.now();
  if (releaseFeedCache && releaseFeedCache.repo === repo && now - releaseFeedCache.at < RELEASE_FEED_TTL_MS) {
    return releaseFeedCache.items;
  }
  const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=5`, {
    headers: { Accept: "application/vnd.github+json" },
    signal: signal ?? AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const err = new Error(`releases ${res.status}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }
  const json = (await res.json()) as Array<{
    tag_name?: unknown;
    name?: unknown;
    published_at?: unknown;
    body?: unknown;
    html_url?: unknown;
  }>;
  const items = (Array.isArray(json) ? json : []).slice(0, 3).map((r) => ({
    tag: typeof r.tag_name === "string" ? r.tag_name : "",
    name: typeof r.name === "string" && r.name ? r.name : typeof r.tag_name === "string" ? r.tag_name : "",
    publishedAt: typeof r.published_at === "string" ? r.published_at : "",
    notes: typeof r.body === "string" ? r.body.slice(0, 600) : "",
    url: typeof r.html_url === "string" ? r.html_url : "",
  }));
  releaseFeedCache = { repo, at: now, items };
  return items;
}

function AboutTab() {
  const { t, language } = useTranslation();
  const [checkingUpdate, setCheckingUpdate] = React.useState(false);
  const [storeDistributed, setStoreDistributed] = React.useState(false);
  const [appInfo, setAppInfo] = React.useState<{
    version: string;
    channel: string;
    buildHash: string;
    repoUrl: string;
  } | null>(null);

  React.useEffect(() => {
    void import("@/lib/updater").then(({ isStoreDistributed }) => {
      setStoreDistributed(isStoreDistributed());
    }).catch(() => {});
  }, []);

  React.useEffect(() => {
    // 6s timeout like the updater paths — a hung /api/version must not leave
    // the About tab on fallback values forever.
    fetchWithInstanceToken("/api/version", {
      signal:
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(6000)
          : undefined,
    })
      .then((r) => r.json())
      .then((data) => {
        if (data?.version) {
          setAppInfo({
            version: data.version,
            channel: data.channel || "stable",
            buildHash: data.buildHash || "local",
            repoUrl: data.repoUrl || "https://github.com/WFekik/HermOS-IDE",
          });
        }
      })
      .catch(() => {
        /* fallback to bundled pkg */
      });
  }, []);

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    try {
      const { checkForUpdates, isStoreDistributed, startMicrosoftStoreUpdate, openMicrosoftStorePage } = await import("@/lib/updater");
      const res = await checkForUpdates(false);
      if (res.status === "up-to-date") {
        toast.success(`${t("up_to_date")} (v${res.currentVersion}).`);
      } else if (res.status === "available") {
        const isStoreUpdate = res.source === "msstore" || isStoreDistributed();
        // Feed the persistent titlebar button (it stays until the user
        // acts) AND keep a short manual-check toast, since this check was
        // explicitly requested and the dialog may cover the titlebar.
        try {
          const { useUpdateStore } = await import("@/stores/update-store");
          useUpdateStore.getState().markAvailable({
            currentVersion: res.currentVersion,
            latestVersion: res.latestVersion,
            releaseName: res.releaseName,
            releaseNotes: res.releaseNotes,
            releaseUrl: res.releaseUrl,
            source: res.source,
          });
        } catch {
          // Store chunk failed to load (rare) — the toast below still
          // informs the user; the button just won't persist it.
        }
        toast.info(t("update_to_version", { version: res.latestVersion }), {
          id: "app-update-available-manual",
          duration: 10000,
          action: isStoreUpdate
            ? {
                label: t("update_in_msstore"),
                onClick: () => {
                  void (async () => {
                    const started = await startMicrosoftStoreUpdate();
                    if (started.status === "started") {
                      toast.info(t("update_msstore_started"), {
                        id: "app-update-open",
                        duration: 12000,
                      });
                      return;
                    }
                    await openMicrosoftStorePage(
                      started.status === "not-packaged" ? "product" : "updates",
                    );
                  })();
                },
              }
            : res.releaseUrl
              ? {
                  label: t("update_view_release"),
                  onClick: () => {
                    void openExternalUrl(res.releaseUrl!);
                  },
                }
              : {
                  label: t("update_now"),
                  onClick: () => {
                    // Desktop auto-install toasts internally and can throw;
                    // never leave an unhandled rejection from a click handler.
                    checkForUpdates(true).catch(() => {});
                  },
                },
        });
      } else if (res.status === "error") {
        toast.error(`${t("update_failed")}: ${res.message}`);
      }
    } catch {
      toast.error(t("update_failed"));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const displayVersion = appInfo?.version ?? (pkg as any).version ?? "1.0.0";
  const displayChannel = appInfo?.channel ?? "stable";
  const displayHash = appInfo?.buildHash ?? "local";
  const repoUrl = appInfo?.repoUrl ?? "https://github.com/WFekik/HermOS-IDE";

  const [feed, setFeed] = React.useState<ReleaseFeedItem[] | null>(null);
  const [feedError, setFeedError] = React.useState<"offline" | "rate-limited" | null>(null);
  React.useEffect(() => {
    setFeed(null);
    setFeedError(null);
    let cancelled = false;
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    fetchReleaseFeed(repoUrl, ctrl?.signal)
      .then((items) => {
        if (!cancelled) setFeed(items);
      })
      .catch((e) => {
        if (cancelled) return;
        const status = typeof (e as { status?: unknown })?.status === "number"
          ? (e as { status: number }).status
          : 0;
        setFeedError(status === 403 || status === 429 ? "rate-limited" : "offline");
      });
    return () => {
      cancelled = true;
      ctrl?.abort();
    };
  }, [repoUrl]);

  return (
    <div className="space-y-5 max-w-3xl">
      <div className="flex items-center gap-3.5 p-3.5 rounded-lg border bg-card/40">
        <HermOSLogo size={36} className="rounded-lg shadow-xs" />
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="text-base font-semibold tracking-tight text-foreground">HermOS IDE</h3>
            <span className="font-mono text-xs px-2 py-0.5 rounded-full bg-muted text-muted-foreground border">
              v{displayVersion}
            </span>
          </div>
          <p className="text-xs text-muted-foreground truncate">
            {t("about_hermos_desc")}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 text-xs">
        <div className="rounded-lg border p-2.5 space-y-1 bg-card/20">
          <span className="text-[11px] text-muted-foreground">{t("version")}</span>
          <div className="font-mono font-medium text-xs text-foreground">v{displayVersion}</div>
          {displayHash !== "local" ? (
            <div className="text-[10px] text-muted-foreground font-mono truncate">commit: {displayHash.slice(0, 7)}</div>
          ) : (
            <div className="text-[10px] text-muted-foreground font-mono">local-build</div>
          )}
        </div>
        <div className="rounded-lg border p-2.5 space-y-1 bg-card/20">
          <span className="text-[11px] text-muted-foreground">{t("license")}</span>
          <div className="font-mono font-medium text-xs text-foreground">MIT</div>
          <div className="text-[10px] text-muted-foreground">{t("open_source")}</div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          className="h-8 gap-1.5 text-xs font-normal"
          onClick={handleCheckUpdate}
          disabled={checkingUpdate}
        >
          <RefreshCw className={cn("size-3.5", checkingUpdate && "animate-spin")} />
          {checkingUpdate ? t("checking_updates") : t("check_for_updates")}
        </Button>
        {storeDistributed && (
          <Button
            size="sm"
            variant="outline"
            className="h-8 gap-1.5 text-xs font-normal"
            onClick={() => {
              void import("@/lib/updater").then(({ openMicrosoftStorePage }) => openMicrosoftStorePage());
            }}
          >
            <ExternalLink className="size-3.5" />
            <span>{t("microsoft_store")}</span>
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          className="h-8 gap-1.5 text-xs font-normal"
          asChild
        >
          <a
            href={repoUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            <Github className="size-3.5" />
            <span>GitHub</span>
          </a>
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-8 gap-1.5 text-xs font-normal"
          asChild
        >
          <a
            href={`${repoUrl}/releases`}
            target="_blank"
            rel="noopener noreferrer"
          >
            <ExternalLink className="size-3.5" />
            <span>{t("release_notes")}</span>
          </a>
        </Button>
      </div>

      <div className="space-y-2 pt-1">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("whats_new")}
          </h4>
        </div>
        {feed === null && !feedError && (
          <p className="text-xs text-muted-foreground">{t("loading_releases")}</p>
        )}
        {feedError && (
          <p className="text-xs text-muted-foreground">
            {feedError === "rate-limited" ? t("releases_rate_limited") : t("releases_unavailable")}
          </p>
        )}
        {feed !== null &&
          feed.map((r, i) => (
            <div key={`${r.tag || r.name || "release"}-${i}`} className="rounded-lg border p-3 space-y-1.5 bg-card/30">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-xs font-medium text-foreground">{r.tag || r.name}</span>
                {r.publishedAt && (
                  <span className="text-[10px] text-muted-foreground">
                    {new Date(r.publishedAt).toLocaleDateString()}
                  </span>
                )}
              </div>
              {r.name && r.name !== r.tag && (
                <div className="text-xs font-medium text-foreground">{r.name}</div>
              )}
              {r.notes && (
                <p className="text-[11px] text-muted-foreground whitespace-pre-wrap line-clamp-4 leading-relaxed">
                  {r.notes}
                </p>
              )}
              {r.url && (
                <a
                  href={r.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[11px] text-brand hover:underline inline-flex items-center gap-1 cursor-pointer pt-0.5"
                >
                  <ExternalLink className="size-3" /> {t("view_release")}
                </a>
              )}
            </div>
          ))}
      </div>
      <Separator />
      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
        <span>{t("about_built_with")}</span>
        <span className="text-[10px] font-mono">Local-first</span>
      </div>
    </div>
  );
}

/* ----------------------------- Context governance ----------------------------- */
function ContextTab() {
  const { t, language } = useTranslation();
  const cfg = useAppStore((s) => s.contextConfig);
  const setCfg = useAppStore((s) => s.setContextConfig);

  const [draftCfg, setDraftCfg] = React.useState(cfg);
  const timerRef = React.useRef<number | undefined>(undefined);
  const pendingRef = React.useRef<typeof cfg | null>(null);
  const setCfgRef = React.useRef(setCfg);
  React.useEffect(() => {
    setCfgRef.current = setCfg;
  });

  React.useEffect(() => {
    setDraftCfg(cfg);
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    pendingRef.current = null;
  }, [cfg]);

  React.useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
      const pending = pendingRef.current;
      pendingRef.current = null;
      if (pending) {
        try {
          setCfgRef.current(pending);
        } catch {
          /* best-effort flush on unmount */
        }
      }
    };
  }, []);

  const scheduleSliderCommit = React.useCallback((patch: Partial<typeof cfg>) => {
    setDraftCfg((prev) => {
      const next = { ...prev, ...patch };
      pendingRef.current = next;
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined;
        pendingRef.current = null;
        setCfgRef.current(next);
      }, 150);
      return next;
    });
  }, []);

  const commitSliderNow = React.useCallback((patch: Partial<typeof cfg>) => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    pendingRef.current = null;
    setDraftCfg((prev) => {
      const next = { ...prev, ...patch };
      setCfgRef.current(next);
      return next;
    });
  }, []);

  return (
    <div className="space-y-5 max-w-3xl">
      <div>
        <h3 className="text-base font-semibold">{t("context_governance")}</h3>
        <p className="text-sm text-muted-foreground mt-0.5">
          {t("context_governance_desc")}
        </p>
      </div>

      <div className="grid gap-4">
        <div className="grid gap-2.5 rounded-xl border border-border/70 bg-card/40 p-3.5">
          <div className="flex items-center justify-between">
            <Label className="text-xs font-medium">{t("protection_window")}</Label>
            <span className="text-xs font-mono tabular-nums text-foreground bg-muted/70 px-1.5 py-0.5 rounded">{draftCfg.pruneProtectPercent}%</span>
          </div>
          <p className="text-[11px] text-muted-foreground -mt-1">
            {t("protection_window_desc")}
          </p>
          <Slider
            min={CONTEXT_PERCENT_BOUNDS.pruneProtectPercent.min}
            max={CONTEXT_PERCENT_BOUNDS.pruneProtectPercent.max}
            step={1}
            value={[draftCfg.pruneProtectPercent]}
            onValueChange={(v) => scheduleSliderCommit({ pruneProtectPercent: v[0]! })}
            onValueCommit={(v) => commitSliderNow({ pruneProtectPercent: v[0]! })}
          />
          <div className="flex justify-between text-[10px] text-muted-foreground">
            <span>{CONTEXT_PERCENT_BOUNDS.pruneProtectPercent.min}%</span>
            <span>{DEFAULT_CONTEXT_CONFIG.pruneProtectPercent}% {t("default")}</span>
            <span>{CONTEXT_PERCENT_BOUNDS.pruneProtectPercent.max}%</span>
          </div>
        </div>

        <Separator />

        <div className="grid gap-2.5 rounded-xl border border-border/70 bg-card/40 p-3.5">
          <div className="flex items-center justify-between">
            <Label className="text-xs font-medium">{t("compaction_buffer")}</Label>
            <span className="text-xs font-mono tabular-nums text-foreground bg-muted/70 px-1.5 py-0.5 rounded">{draftCfg.compactionBufferPercent}%</span>
          </div>
          <p className="text-[11px] text-muted-foreground -mt-1">
            {t("compaction_buffer_desc")}
          </p>
          <Slider
            min={CONTEXT_PERCENT_BOUNDS.compactionBufferPercent.min}
            max={CONTEXT_PERCENT_BOUNDS.compactionBufferPercent.max}
            step={1}
            value={[draftCfg.compactionBufferPercent]}
            onValueChange={(v) => scheduleSliderCommit({ compactionBufferPercent: v[0]! })}
            onValueCommit={(v) => commitSliderNow({ compactionBufferPercent: v[0]! })}
          />
          <div className="flex justify-between text-[10px] text-muted-foreground">
            <span>{CONTEXT_PERCENT_BOUNDS.compactionBufferPercent.min}%</span>
            <span>{DEFAULT_CONTEXT_CONFIG.compactionBufferPercent}% {t("default")}</span>
            <span>{CONTEXT_PERCENT_BOUNDS.compactionBufferPercent.max}%</span>
          </div>
        </div>

        <div className="grid gap-2.5 rounded-xl border border-border/70 bg-card/40 p-3.5">
          <div className="flex items-center justify-between">
            <Label className="text-xs font-medium">{t("output_token_cap")}</Label>
            <span className="text-xs font-mono tabular-nums text-foreground bg-muted/70 px-1.5 py-0.5 rounded">{draftCfg.outputTokenCapPercent}%</span>
          </div>
          <p className="text-[11px] text-muted-foreground -mt-1">
            {t("output_token_cap_desc")}
          </p>
          <Slider
            min={CONTEXT_PERCENT_BOUNDS.outputTokenCapPercent.min}
            max={CONTEXT_PERCENT_BOUNDS.outputTokenCapPercent.max}
            step={1}
            value={[draftCfg.outputTokenCapPercent]}
            onValueChange={(v) => scheduleSliderCommit({ outputTokenCapPercent: v[0]! })}
            onValueCommit={(v) => commitSliderNow({ outputTokenCapPercent: v[0]! })}
          />
          <div className="flex justify-between text-[10px] text-muted-foreground">
            <span>{CONTEXT_PERCENT_BOUNDS.outputTokenCapPercent.min}%</span>
            <span>{DEFAULT_CONTEXT_CONFIG.outputTokenCapPercent}% {t("default")}</span>
            <span>{CONTEXT_PERCENT_BOUNDS.outputTokenCapPercent.max}%</span>
          </div>
        </div>

        <div className="grid gap-2.5 rounded-xl border border-border/70 bg-card/40 p-3.5">
          <div className="flex items-center justify-between">
            <Label className="text-xs font-medium">{t("tail_turns")}</Label>
            <span className="text-xs font-mono tabular-nums text-foreground bg-muted/70 px-1.5 py-0.5 rounded">{draftCfg.tailTurns}</span>
          </div>
          <p className="text-[11px] text-muted-foreground -mt-1">
            {t("tail_turns_desc")}
          </p>
          <Slider
            min={CONTEXT_PERCENT_BOUNDS.tailTurns.min}
            max={CONTEXT_PERCENT_BOUNDS.tailTurns.max}
            step={1}
            value={[draftCfg.tailTurns]}
            onValueChange={(v) => scheduleSliderCommit({ tailTurns: v[0]! })}
            onValueCommit={(v) => commitSliderNow({ tailTurns: v[0]! })}
          />
          <div className="flex justify-between text-[10px] text-muted-foreground">
            <span>{CONTEXT_PERCENT_BOUNDS.tailTurns.min}</span>
            <span>{DEFAULT_CONTEXT_CONFIG.tailTurns} {t("default")}</span>
            <span>{CONTEXT_PERCENT_BOUNDS.tailTurns.max}</span>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2 pt-2">
        <Button
          variant="outline"
          size="sm"
          className="h-8 text-xs gap-1"
          onClick={() => {
            if (timerRef.current !== undefined) {
              window.clearTimeout(timerRef.current);
              timerRef.current = undefined;
            }
            pendingRef.current = null;
            setDraftCfg({ ...DEFAULT_CONTEXT_CONFIG });
            setCfg({ ...DEFAULT_CONTEXT_CONFIG });
            toast.success(t("context_reset_success"));
          }}
        >
          <RotateCcw className="size-3" /> {t("reset_to_defaults")}
        </Button>
      </div>
    </div>
  );
}
