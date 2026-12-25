"use client";

import * as React from "react";
import { Loader2, RefreshCw, RotateCcw, Save } from "lucide-react";
import { PptxEditor, type PptxEditorRef } from "@pptx-editor.dev/react";
import "@pptx-editor.dev/react/styles.css";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { getInstanceToken, INSTANCE_TOKEN_HEADER } from "@/lib/instance-token";
import { useIsDarkMode } from "@/components/office/use-is-dark-mode";

interface PptxNativeEditorProps {
  docPath: string;
  workspaceId?: string | null;
  updatedAt?: number;
  refreshNonce?: number;
  onSaved: (nextUpdatedAt?: number) => void;
}

const PPTX_MIME =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";

function buildFileEndpoint(docPath: string, workspaceId?: string | null): string {
  const params = new URLSearchParams({ path: docPath });
  if (workspaceId) params.set("workspaceId", workspaceId);
  return `/api/office/file?${params.toString()}`;
}

export function PptxNativeEditor({
  docPath,
  workspaceId,
  updatedAt,
  refreshNonce = 0,
  onSaved,
}: PptxNativeEditorProps) {
  const isDark = useIsDarkMode();
  const deferredIsDark = React.useDeferredValue(isDark);
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const editorRef = React.useRef<PptxEditorRef | null>(null);
  const dirtyRef = React.useRef(false);
  const savingRef = React.useRef(false);
  const initializedRef = React.useRef(false);
  const baseUpdatedAtRef = React.useRef<number | undefined>(updatedAt);
  const lastRefreshNonceRef = React.useRef(refreshNonce);
  const loadAbortRef = React.useRef<AbortController | null>(null);

  const [bytes, setBytes] = React.useState<Uint8Array | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [dirty, setDirty] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [externalChanged, setExternalChanged] = React.useState(false);
  const [reloadNonce, setReloadNonce] = React.useState(0);

  const setDirtyState = React.useCallback((next: boolean) => {
    dirtyRef.current = next;
    setDirty(next);
  }, []);

  const loadDeck = React.useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;

    setLoading(true);
    setLoadError(null);
    initializedRef.current = false;
    try {
      const token = await getInstanceToken();
      if (controller.signal.aborted) return;
      const headers: Record<string, string> = {};
      if (token) headers[INSTANCE_TOKEN_HEADER] = token;
      const res = await fetch(buildFileEndpoint(docPath, workspaceId), {
        headers,
        cache: "no-store",
        credentials: "include",
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(text || `Failed to load presentation (${res.status})`);
      }
      const xUpdatedAt = res.headers.get("x-updated-at");
      const lm = res.headers.get("last-modified");
      const parsedHeaderMs = xUpdatedAt ? Number.parseInt(xUpdatedAt, 10) : NaN;
      if (Number.isFinite(parsedHeaderMs) && parsedHeaderMs > 0) {
        baseUpdatedAtRef.current = parsedHeaderMs;
      } else if (updatedAt !== undefined) {
        baseUpdatedAtRef.current = updatedAt;
      } else if (lm) {
        const ms = Date.parse(lm);
        if (Number.isFinite(ms)) baseUpdatedAtRef.current = ms;
      }
      const ab = await res.arrayBuffer();
      if (controller.signal.aborted) return;
      setBytes(new Uint8Array(ab));
      setDirtyState(false);
      setExternalChanged(false);
    } catch (err) {
      if (controller.signal.aborted) return;
      setLoadError(err instanceof Error ? err.message : "Failed to load .pptx presentation.");
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [docPath, workspaceId, updatedAt, setDirtyState]);

  React.useEffect(() => {
    void loadDeck();
    return () => {
      loadAbortRef.current?.abort();
    };
    // Only reload when target file changes or explicit reload is requested.
  }, [docPath, workspaceId, reloadNonce]);

  React.useEffect(() => {
    const nonceChanged = refreshNonce !== lastRefreshNonceRef.current;
    const mtimeChanged =
      updatedAt !== undefined &&
      baseUpdatedAtRef.current !== undefined &&
      updatedAt !== baseUpdatedAtRef.current;
    if (!nonceChanged && !mtimeChanged) return;
    lastRefreshNonceRef.current = refreshNonce;
    if (!mtimeChanged && updatedAt !== undefined && updatedAt === baseUpdatedAtRef.current) {
      return;
    }
    if (dirtyRef.current) {
      setExternalChanged(true);
    } else {
      if (updatedAt !== undefined) baseUpdatedAtRef.current = updatedAt;
      setReloadNonce((n) => n + 1);
    }
  }, [updatedAt, refreshNonce]);

  const handleSave = React.useCallback(async () => {
    const ref = editorRef.current;
    if (!ref || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const saved = ref.save();
      if (!saved) {
        toast.error("Nothing to save yet.");
        return;
      }
      const token = await getInstanceToken();
      const headers: Record<string, string> = {
        "Content-Type": PPTX_MIME,
      };
      if (token) headers[INSTANCE_TOKEN_HEADER] = token;
      if (baseUpdatedAtRef.current !== undefined) {
        headers["x-expected-updated-at"] = String(baseUpdatedAtRef.current);
      }
      const res = await fetch(buildFileEndpoint(docPath, workspaceId), {
        method: "PUT",
        headers,
        body: new Uint8Array(saved),
        credentials: "include",
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        updatedAt?: number;
      };
      if (res.status === 409) {
        setExternalChanged(true);
      }
      if (!res.ok || !data.ok) {
        toast.error(data.error || `Failed to save presentation (${res.status}).`);
        return;
      }
      baseUpdatedAtRef.current = data.updatedAt;
      setDirtyState(false);
      setExternalChanged(false);
      toast.success("Saved .pptx presentation to disk.");
      onSaved(data.updatedAt);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save presentation.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [docPath, workspaceId, onSaved, setDirtyState]);

  const handleChange = React.useCallback(() => {
    if (!initializedRef.current) {
      initializedRef.current = true;
      return;
    }
    if (!dirtyRef.current) {
      setDirtyState(true);
    }
  }, [setDirtyState]);

  const handleReady = React.useCallback(() => {
    initializedRef.current = true;
  }, []);

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        const activeEl = document.activeElement;
        if (
          activeEl &&
          activeEl !== document.body &&
          rootRef.current &&
          !rootRef.current.contains(activeEl)
        ) {
          return;
        }
        e.preventDefault();
        if (!savingRef.current) void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave]);

  return (
    <div ref={rootRef} className="flex-1 min-h-0 flex flex-col bg-background" data-testid="native-pptx-editor">
      <div className="min-h-8 shrink-0 border-b border-border bg-card px-2 py-1 flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-[11px] text-muted-foreground truncate min-w-0">
          {dirty ? "• Unsaved changes" : "Synced with file"}
        </span>
        <div className="flex items-center gap-1 shrink-0">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs gap-1"
            disabled={saving || loading}
            onClick={() => setReloadNonce((n) => n + 1)}
            title="Revert unsaved edits and reload from disk"
          >
            <RotateCcw className="size-3" />
            <span className="hidden sm:inline">Revert</span>
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            className="h-6 px-2.5 text-xs gap-1 bg-brand text-brand-foreground hover:opacity-90 border-0"
            disabled={saving || loading || !bytes}
            onClick={() => void handleSave()}
          >
            {saving ? <Loader2 className="size-3 animate-spin" /> : <Save className="size-3" />}
            Save
          </Button>
        </div>
      </div>

      {externalChanged && (
        <div className="px-3 py-1 border-b border-amber-500/30 bg-amber-500/10 flex items-center justify-between gap-2 text-xs text-amber-700 dark:text-amber-300 shrink-0">
          <span>This presentation changed on disk while you had unsaved edits.</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-[11px] gap-1"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            <RefreshCw className="size-3" />
            Reload latest
          </Button>
        </div>
      )}

      <div className="relative flex-1 min-h-0 overflow-hidden hermos-pptx-shell">
        {loading ? (
          <div className="flex-1 h-full flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading PowerPoint editor...
          </div>
        ) : loadError ? (
          <div className="p-6 text-xs text-destructive">{loadError}</div>
        ) : bytes ? (
          <PptxEditor
            key={`pptx:${docPath}:${reloadNonce}`}
            ref={editorRef}
            document={bytes}
            mode="edit"
            colorMode={deferredIsDark ? "dark" : "light"}
            onReady={handleReady}
            onChange={handleChange}
          />
        ) : null}
      </div>
    </div>
  );
}
