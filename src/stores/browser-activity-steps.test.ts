import { describe, it, expect, beforeEach } from "vitest";
import { useAppStore } from "./app-store";

describe("recordBrowserActivityStep", () => {
  beforeEach(() => {
    useAppStore.setState({
      browserActivityTrails: {},
      browserActivityRunIds: {},
      lastBrowserActivityScope: null,
      browserAgentScopes: {},
    });
  });

  it("tracks active agent scopes independently", () => {
    const setScope = useAppStore.getState().setBrowserScopeActive;
    setScope("conv:1", true);
    setScope("sa:1", true);
    setScope("conv:1", false);
    expect(useAppStore.getState().browserAgentScopes).toEqual({ "sa:1": true });
  });

  it("keeps only the newest step running and marks earlier ones done", () => {
    const record = useAppStore.getState().recordBrowserActivityStep;
    record({ scopeKey: "conv:1", runId: "r1", tool: "browser_open", url: "http://a/", active: true });
    record({ scopeKey: "conv:1", runId: "r1", tool: "browser_click", url: "http://a/", active: true });

    let steps = useAppStore.getState().browserActivityTrails["conv:1"];
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({ tool: "browser_open", done: true });
    expect(steps[1]).toMatchObject({ tool: "browser_click", done: false });

    record({ scopeKey: "conv:1", runId: "r1", active: false });
    steps = useAppStore.getState().browserActivityTrails["conv:1"];
    expect(steps.every((s) => s.done)).toBe(true);
  });

  it("resets the trail when a new run starts for the same scope", () => {
    const record = useAppStore.getState().recordBrowserActivityStep;
    record({ scopeKey: "conv:1", runId: "r1", tool: "browser_open", active: true });
    record({ scopeKey: "conv:1", runId: "r2", tool: "browser_click", active: true });

    const steps = useAppStore.getState().browserActivityTrails["conv:1"];
    expect(steps).toHaveLength(1);
    expect(steps[0].tool).toBe("browser_click");
  });

  it("keeps concurrent scopes separate", () => {
    const record = useAppStore.getState().recordBrowserActivityStep;
    record({ scopeKey: "conv:1", runId: "r1", tool: "browser_open", active: true });
    record({ scopeKey: "sa:1", runId: "r2", tool: "browser_click", active: true });

    expect(useAppStore.getState().browserActivityTrails["conv:1"]).toHaveLength(1);
    expect(useAppStore.getState().browserActivityTrails["sa:1"]).toHaveLength(1);
    expect(useAppStore.getState().lastBrowserActivityScope).toBe("sa:1");
  });
});
