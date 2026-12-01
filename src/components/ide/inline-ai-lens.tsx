"use client";

import * as React from "react";
import { Wand2, Check, X, RotateCw, Loader2, Sparkles, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { DiffViewer } from "@/components/ide/diff-viewer";
import { apiPost } from "@/lib/api-client";
import { tOr } from "@/lib/i18n";
import { toast } from "sonner";
import { useTranslation } from "@/hooks/use-translation";

export interface InlineAiLensProps {
  path: string;
  selectedCode: string;
  fullContent?: string;
  startLine?: number;
  endLine?: number;
  onAccept: (newCode: string) => void;
  onClose: () => void;
}

export function InlineAiLens({
  path,
  selectedCode,
  fullContent,
  startLine,
  endLine,
  onAccept,
  onClose,
}: InlineAiLensProps) {
  const { t, language } = useTranslation();
  const [instruction, setInstruction] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [result, setResult] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!instruction.trim() || loading) return;

    setLoading(true);
    setError(null);
    try {
      const res = await apiPost<{ ok: boolean; modifiedCode?: string; error?: string }>(
        "/api/workspace/inline-edit",
        {
          path,
          instruction: instruction.trim(),
          code: selectedCode,
          fullContent,
          startLine,
          endLine,
        },
      );
      if (res.ok && typeof res.modifiedCode === "string") {
        setResult(res.modifiedCode);
      } else {
        const msg = res.error || "No modified code returned";
        setError(msg);
        toast.error(t("inline_edit_failed"), { description: msg });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Error generating edits";
      setError(msg);
      toast.error(t("inline_edit_failed"), {
        description: msg,
      });
    } finally {
      setLoading(false);
    }
  };

  const hasDiff = result !== null && result !== selectedCode;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && hasDiff && result !== null) {
      e.preventDefault();
      onAccept(result);
      onClose();
    }
  };

  return (
    <div
      onKeyDown={handleKeyDown}
      className="z-50 my-2 rounded-lg border bg-popover/95 p-3 shadow-xl backdrop-blur-md transition-all animate-in fade-in-50 zoom-in-95"
    >
      <div className="flex items-center justify-between gap-2 pb-2">
        <div className="flex items-center gap-1.5 font-medium text-xs text-brand">
          <Sparkles className="size-3.5" />
          <span>{t("inline_ai_lens")}</span>
          {startLine !== undefined && endLine !== undefined && (
            <Badge variant="outline" className="h-4 text-[10px] font-mono">
              L{startLine}-L{endLine}
            </Badge>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t("close")}
          className="size-5 rounded-sm hover:bg-accent"
          onClick={onClose}
        >
          <X className="size-3 text-muted-foreground" />
        </Button>
      </div>

      {result === null ? (
        <div className="space-y-2">
          <form onSubmit={handleSubmit} className="flex items-center gap-2">
            <Input
              autoFocus
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              placeholder={t("inline_ai_placeholder")}
              className="h-8 text-xs bg-background/80"
              disabled={loading}
            />
            <Button
              type="submit"
              size="sm"
              className="h-8 gap-1 bg-brand text-brand-foreground hover:bg-brand/90 text-xs px-3"
              disabled={!instruction.trim() || loading}
            >
              {loading ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <>
                  <Wand2 className="size-3" /> {t("edit")}
                </>
              )}
            </Button>
          </form>
          {error && (
            <div role="alert" className="flex items-center gap-1.5 text-[11px] text-destructive">
              <AlertCircle className="size-3.5 shrink-0" />
              <span className="truncate">{error}</span>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          {hasDiff ? (
            <DiffViewer
              path={path}
              oldContent={selectedCode}
              newContent={result}
              hideApply
              className="max-h-56 overflow-y-auto"
            />
          ) : (
            <div className="rounded border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground">
              {tOr("inline_ai_no_changes", "No changes suggested for the selected range.", language ?? "en")}
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 text-xs gap-1"
              onClick={() => {
                setResult(null);
                setError(null);
              }}
            >
              <RotateCw className="size-3" /> {t("retry")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 text-xs gap-1"
              onClick={onClose}
            >
              <X className="size-3" /> {t("reject")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!hasDiff}
              className="h-7 text-xs gap-1 bg-brand text-brand-foreground hover:bg-brand/90"
              onClick={() => {
                onAccept(result);
                onClose();
              }}
            >
              <Check className="size-3" /> {t("accept")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
