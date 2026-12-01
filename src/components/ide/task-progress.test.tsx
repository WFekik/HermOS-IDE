// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TaskProgress } from "./task-progress";
import { useAppStore } from "@/stores/app-store";

afterEach(cleanup);

describe("TaskProgress", () => {
  beforeEach(() => {
    useAppStore.setState({
      language: "en",
      officeGenerating: true,
      officeLastType: "document",
      officeLastPath: "docs/spec.docx",
      subagents: [],
      checkpointCreating: false,
      rightPanelOpen: false,
    });
  });

  it("docks below TopBar clearing the collapsed right rail instead of overlapping Composer", () => {
    render(
      <TooltipProvider>
        <TaskProgress />
      </TooltipProvider>,
    );
    const status = screen.getByRole("status");
    expect(status.className).toContain("top-10");
    expect(status.className).toContain("end-14");
    expect(status.className).not.toContain("bottom-9");
  });

  it("aligns to end-3 when the right panel is open", () => {
    useAppStore.setState({ rightPanelOpen: true });
    render(
      <TooltipProvider>
        <TaskProgress />
      </TooltipProvider>,
    );
    const status = screen.getByRole("status");
    expect(status.className).toContain("end-3");
  });
});
