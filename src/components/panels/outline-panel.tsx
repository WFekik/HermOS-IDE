"use client";

import * as React from "react";
import { SymbolOutline } from "@/components/workspace/symbol-outline";
import { useAppStore } from "@/stores/app-store";
import { useTranslation } from "@/hooks/use-translation";

export function OutlinePanel() {
  const { t } = useTranslation();
  const activeFileTab = useAppStore((s) => s.activeFileTab);
  const splitEditorOpen = useAppStore((s) => s.splitEditorOpen);
  const splitEditorFile = useAppStore((s) => s.splitEditorFile);
  const splitEditorActive = useAppStore((s) => s.splitEditorActive);
  const setRightPanelTab = useAppStore((s) => s.setRightPanelTab);

  const targetPath =
    splitEditorOpen && splitEditorActive === "right" && splitEditorFile
      ? splitEditorFile
      : activeFileTab;

  return (
    <div className="flex h-full flex-col bg-card">
      {!targetPath ? (
        <div className="flex h-full items-center justify-center p-6">
          <div className="text-center">
            <p className="text-xs font-medium">{t("no_file_open")}</p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              {t("open_file_outline_desc")}
            </p>
            <button
              type="button"
              onClick={() => setRightPanelTab("files")}
              className="mt-3 inline-flex items-center gap-1 rounded-md border border-border/60 bg-background px-2 py-1 text-[11px] text-foreground/90 transition-colors hover:bg-accent"
            >
              {t("go_to_files")}
            </button>
          </div>
        </div>
      ) : (
        <SymbolOutline path={targetPath} className="flex-1 min-h-0" />
      )}
    </div>
  );
}
