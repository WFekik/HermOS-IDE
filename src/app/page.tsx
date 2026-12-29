"use client";

import * as React from "react";
import { IdeShell } from "@/components/ide/ide-shell";
import { ComputerMiniBar } from "@/components/ide/computer-mini-bar";
import { ErrorBoundary } from "@/components/ide/error-boundary";
import { useAppStore } from "@/stores/app-store";

/** Root entry point — boots directly into the IDE (or lightweight floating mini bar). */
export default function Home() {
  const hydrate = useAppStore((s) => s.hydrate);
  const [isMiniBar, setIsMiniBar] = React.useState(false);

  React.useEffect(() => {
    const mini = new URLSearchParams(window.location.search).get("mini") === "computer-bar";
    setIsMiniBar(mini);
    if (!mini) {
      void hydrate();
    } else {
      document.documentElement.style.background = "transparent";
      document.body.style.background = "transparent";
    }
  }, [hydrate]);

  if (isMiniBar) {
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
