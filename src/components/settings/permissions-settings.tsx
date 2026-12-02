"use client";

import * as React from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Save,
  RotateCcw,
  Loader2,
  ShieldCheck,
  AlertTriangle,
  BookOpen,
  Check,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/hooks/use-translation";
import {
  permissionsKeys,
  PERMISSION_ACTIONS,
  DEFAULT_CONFIG,
  evaluatePermission,
  evaluateOutsideWorkspaceCommand,
  fetchPermissions,
  savePermissions,
  type PermissionAction,
  type PermissionMode,
  type PermissionsConfig,
} from "@/components/permissions/types";

/* ------------------------------------------------------------------ *
 * PermissionsSettings — rendered inside the Settings dialog as a
 * dedicated tab. Loads the current config from GET /api/permissions
 * and saves via PUT /api/permissions.
 * ------------------------------------------------------------------ */

export function PermissionsSettings() {
  return <PermissionsSettingsInner />;
}

function PermissionsSettingsInner() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: permissionsKeys.all,
    queryFn: fetchPermissions,
  });

  // Local working copy — initialized once the server config arrives.
  const [draft, setDraft] = React.useState<PermissionsConfig | null>(null);
  // Last-loaded config snapshot kept in state so the "dirty" comparison
  // can happen during render without reading a ref.
  const [lastLoaded, setLastLoaded] = React.useState<string | null>(null);
  const serializedQuery = query.data
    ? JSON.stringify(query.data.config)
    : null;

  React.useEffect(() => {
    if (!serializedQuery) return;
    setDraft(query.data!.config);
    setLastLoaded(serializedQuery);
  }, [serializedQuery, query.data]);

  const saveMut = useMutation({
    mutationFn: (cfg: PermissionsConfig) => savePermissions(cfg),
    onSuccess: (data) => {
      const serialized = JSON.stringify(data.config);
      setDraft(data.config);
      setLastLoaded(serialized);
      queryClient.setQueryData(permissionsKeys.all, data);
      toast.success(t("permissions_saved"));
      void queryClient.invalidateQueries({ queryKey: permissionsKeys.all });
    },
    onError: (e) => {
      toast.error(e instanceof Error ? e.message : t("failed_save_permissions"));
    },
  });

  const setRuleMode = (action: PermissionAction, mode: PermissionMode) => {
    setDraft((cur) => {
      if (!cur) return cur;
      const others = cur.rules.filter((r) => r.action !== action);
      return { ...cur, rules: [...others, { action, mode }] };
    });
  };

  const setAutoAllowReadonly = (v: boolean) => {
    setDraft((cur) => (cur ? { ...cur, autoAllowReadonly: v } : cur));
  };

  const handleSave = () => {
    if (!draft) return;
    void saveMut.mutate(draft);
  };

  const handleReset = () => {
    setDraft(DEFAULT_CONFIG);
    toast.info(t("reverted_default_config"));
  };

  if (query.isError && !draft) {
    return (
      <div className="max-w-3xl space-y-3">
        <Header />
        <div className="rounded-md border border-amber-400/40 bg-amber-50 dark:bg-amber-950/20 p-3 text-xs text-amber-700 dark:text-amber-300">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div>
              <p>
                {query.error instanceof Error
                  ? query.error.message
                  : t("failed_load_permissions")}
              </p>
              <Button
                size="sm"
                variant="outline"
                className="mt-2 h-7 text-xs"
                onClick={() => void query.refetch()}
              >
                {t("try_again")}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }
  if (query.isLoading || !draft) {
    return <PermissionsSkeleton />;
  }

  const dirty = !!draft && JSON.stringify(draft) !== lastLoaded;

  return (
    <div className="max-w-3xl space-y-5">
      <Header />

      <div className="space-y-2">
        <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t("action_rules")}
        </div>
        <div className="overflow-hidden rounded-md border">
          <table className="w-full text-xs">
            <thead className="bg-muted/40">
              <tr>
                <th className="px-3 py-2 text-start font-medium">{t("action_header")}</th>
                <th className="px-3 py-2 text-start font-medium">{t("description_header")}</th>
                <th className="px-3 py-2 text-end font-medium">{t("mode_header")}</th>
              </tr>
            </thead>
            <tbody>
              {PERMISSION_ACTIONS.map((def) => {
                // Display the EFFECTIVE mode, not the raw rule: the engine
                // resolves a missing rule through autoAllowReadonly and the
                // subagent defaults, so showing `rule?.mode ?? "ask"` would
                // display a mode the app does not actually apply. The
                // outside-workspace row additionally follows the
                // `command.run: deny` kill switch.
                const mode =
                  def.action === "command.outside_workspace"
                    ? evaluateOutsideWorkspaceCommand(draft)
                    : evaluatePermission(draft, def.action);
                return (
                  <tr
                    key={def.action}
                    className="border-t hover:bg-accent/30"
                  >
                    <td className="px-3 py-2 align-top">
                      <div className="flex items-center gap-1.5">
                        <code className="font-mono text-[11px] text-foreground">
                          {def.action}
                        </code>
                        {def.readonly && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Badge
                                variant="outline"
                                className="h-4 px-1 text-[9px] text-muted-foreground"
                              >
                                {t("read_only")}
                              </Badge>
                            </TooltipTrigger>
                            <TooltipContent side="top">
                              {t("readonly_auto_allow_tooltip")}
                            </TooltipContent>
                          </Tooltip>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2 align-top text-muted-foreground">
                      {(() => {
                        const slug = def.action.replace(/\./g, "_");
                        const labelKey = `perm_label_${slug}`;
                        const descKey = `perm_desc_${slug}`;
                        const labelVal = t(labelKey);
                        const descVal = t(descKey);
                        return (
                          <div className="space-y-0.5">
                            <div className="font-medium text-foreground">
                              {labelVal !== labelKey ? labelVal : def.label}
                            </div>
                            <div>{descVal !== descKey ? descVal : def.description}</div>
                          </div>
                        );
                      })()}
                    </td>
                    <td className="px-3 py-2 align-top">
                      <div className="flex justify-end">
                        <ModeToggle
                          value={mode}
                          onChange={(m) => setRuleMode(def.action, m)}
                        />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="rounded-md border p-3">
          <div className="flex items-start justify-between gap-3">
            <div>
              <Label
                htmlFor="auto-readonly"
                className="text-xs font-medium"
              >
                {t("auto_allow_readonly")}
              </Label>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {t("auto_allow_readonly_desc")}
              </p>
            </div>
            <Switch
              id="auto-readonly"
              checked={draft.autoAllowReadonly}
              onCheckedChange={setAutoAllowReadonly}
              aria-label={t("auto_allow_readonly")}
            />
          </div>
        </div>

      <div className="flex items-center gap-2">
        <Button
          size="sm"
          className="gap-1 bg-brand text-brand-foreground hover:bg-brand/90"
          onClick={handleSave}
          disabled={!dirty || saveMut.isPending}
        >
          {saveMut.isPending ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <Save className="size-3.5" />
          )}
          {t("save_changes")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="gap-1"
          onClick={handleReset}
          disabled={saveMut.isPending}
        >
          <RotateCcw className="size-3.5" />
          {t("reset_to_defaults")}
        </Button>
        {dirty && (
          <span className="text-[11px] text-amber-600 dark:text-amber-400">
            {t("unsaved_changes")}
          </span>
        )}
        {!dirty && lastLoaded && (
          <span className="inline-flex items-center gap-1 text-[11px] text-brand">
            <Check className="size-3" /> {t("in_sync_with_server")}
          </span>
        )}
      </div>
    </div>
  );
}

function Header() {
  const { t } = useTranslation();
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <ShieldCheck className="size-4 text-muted-foreground" />
        <h3 className="text-base font-semibold">{t("permissions_and_safety")}</h3>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("permissions_desc")}
      </p>
    </div>
  );
}

const ModeToggle = React.memo(function ModeToggle({
  value,
  onChange,
}: {
  value: PermissionMode;
  onChange: (m: PermissionMode) => void;
}) {
  const { t } = useTranslation();
  const modes: { value: PermissionMode; label: string; dotClass: string }[] = [
    { value: "allow", label: t("mode_allow"), dotClass: "bg-emerald-500" },
    { value: "ask", label: t("mode_ask"), dotClass: "bg-amber-500" },
    { value: "deny", label: t("mode_deny"), dotClass: "bg-destructive" },
  ];
  return (
    <div
      className="inline-flex rounded-md border bg-muted/50 p-0.5 gap-0.5"
      role="group"
      aria-label={t("permission_mode_aria")}
    >
      {modes.map((m) => {
        const active = value === m.value;
        return (
          <button
            key={m.value}
            type="button"
            onClick={() => onChange(m.value)}
            aria-pressed={active}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-sm px-2 py-1 text-[11px] transition-colors",
              active
                ? "bg-background text-foreground font-medium shadow-2xs"
                : "text-muted-foreground hover:text-foreground hover:bg-background/40",
            )}
          >
            <span
              className={cn(
                "size-1.5 rounded-full transition-opacity",
                m.dotClass,
                active ? "opacity-100" : "opacity-30",
              )}
              aria-hidden="true"
            />
            {m.label}
          </button>
        );
      })}
    </div>
  );
});

function PermissionsSkeleton() {
  return (
    <div className="max-w-3xl space-y-4">
      <Header />
      <Skeleton className="h-40 w-full" />
      <div className="grid gap-3 sm:grid-cols-2">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    </div>
  );
}
