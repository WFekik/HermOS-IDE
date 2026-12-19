"use client";

import * as React from "react";
import { useAppStore } from "@/stores/app-store";
import { useTheme } from "@/components/theme/theme-provider";
import { applyThemeToDocument } from "@/lib/color-theme";
import { isRtlLanguage } from "@/lib/i18n";
import { isMacPlatform } from "@/lib/platform";
import { isTauri } from "@/lib/tauri";

export function AppearanceApplier() {
  const density = useAppStore((s) => s.density);
  const fontSize = useAppStore((s) => s.fontSize);
  const language = useAppStore((s) => s.language);
  const lightThemeConfig = useAppStore((s) => s.lightThemeConfig);
  const darkThemeConfig = useAppStore((s) => s.darkThemeConfig);
  const { resolvedTheme } = useTheme();

  React.useLayoutEffect(() => {
    if (!isTauri() || !isMacPlatform()) return;
    const root = document.documentElement;
    root.setAttribute("data-macos-desktop", "true");
    return () => {
      root.removeAttribute("data-macos-desktop");
    };
  }, []);

  // Apply language and text direction (RTL for Arabic)
  React.useEffect(() => {
    const root = document.documentElement;
    const isRtl = isRtlLanguage(language);
    root.setAttribute("lang", language);
    root.setAttribute("dir", isRtl ? "rtl" : "ltr");
    root.classList.toggle("rtl", isRtl);
  }, [language]);

  // Apply density & base font size (root font-size is the single source;
  // no --ide-font-size variable — nothing consumes it).
  React.useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("density-compact", density === "compact");
    root.style.fontSize = `${fontSize}px`;
    return () => {
      root.classList.remove("density-compact");
      root.style.fontSize = "";
    };
  }, [density, fontSize]);

  // Apply color customization and CSS variables dynamically.
  // No cleanup: applyThemeToDocument is idempotent (it overwrites or, for
  // the default preset, removes overrides itself). A remove-all cleanup
  // would force every commit through remove→re-add — two full style
  // recalculations plus a flash of unstyled defaults per change.
  React.useEffect(() => {
    const activeConfig = resolvedTheme === "dark" ? darkThemeConfig : lightThemeConfig;
    applyThemeToDocument(resolvedTheme, activeConfig);
  }, [resolvedTheme, lightThemeConfig, darkThemeConfig]);

  return null;
}
