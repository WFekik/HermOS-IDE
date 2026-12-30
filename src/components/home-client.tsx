"use client";

import * as React from "react";
import { IdeShell } from "@/components/ide/ide-shell";
import { ComputerMiniBar } from "@/components/ide/computer-mini-bar";
import { ErrorBoundary } from "@/components/ide/error-boundary";
import { useAppStore } from "@/stores/app-store";

export function HomeClient({ initialMiniBar }: { initialMiniBar: boolean }) {
  const hydrate = useAppStore((s) => s.hydrate);

  React.useEffect(() => {
    if (!initialMiniBar) {
      void hydrate();
    } else {
      document.documentElement.setAttribute("data-mini-bar", "true");
      document.documentElement.style.background = "transparent";
      document.body.style.background = "transparent";
    }
  }, [initialMiniBar, hydrate]);

  if (initialMiniBar) {
    return (
      <ErrorBoundary fallbackTitle="Computer bar encountered an error">
        <ComputerMiniBar standalone />
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary fallbackTitle="HermOS IDE encountered an unexpected error">
      <IdeShell />
    </ErrorBoundary>
  );
}
