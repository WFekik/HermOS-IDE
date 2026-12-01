// @vitest-environment jsdom
import * as React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { GitPanel } from "./git-panel";
import { useAppStore } from "@/stores/app-store";
import { apiGet, apiPost } from "@/lib/api-client";

vi.mock("@/lib/api-client", () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
  ApiRequestError: class ApiRequestError extends Error {
    status: number;
    constructor(message: string, _code?: string, status = 500) {
      super(message);
      this.status = status;
    }
  },
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@/hooks/use-translation", () => ({
  useTranslation: () => ({
    language: "en",
    t: (key: string, params?: Record<string, unknown>) => {
      if (params?.count !== undefined) return `${key}:${params.count}`;
      return key;
    },
  }),
}));

vi.mock("@/components/ide/git-diff-view", () => ({
  GitDiffView: ({ diff }: { diff: string }) => <div data-testid="git-diff-view">{diff}</div>,
}));

function mockDefaultApiGet(diffOverride?: (url: string) => unknown) {
  vi.mocked(apiGet).mockImplementation(async (url: string) => {
    if (url.startsWith("/api/git/log")) {
      return { isRepo: true, log: [] };
    }
    if (url.startsWith("/api/git/branches")) {
      return { isRepo: true, branches: [] };
    }
    if (url.startsWith("/api/git/worktree")) {
      return { isRepo: true, worktrees: [] };
    }
    if (diffOverride) {
      return diffOverride(url);
    }
    return { isRepo: true, diff: { files: [] } };
  });
}

describe("GitPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiPost).mockResolvedValue({ ok: true });
    mockDefaultApiGet();
    useAppStore.setState({
      gitStatus: {
        branch: "main",
        ahead: 0,
        behind: 0,
        isRepo: true,
        clean: false,
        staged: [],
        modified: [
          { path: "src/app/api/_lib/helpers.ts", status: "M" },
          { path: "src/app/api/conversations/route.ts", status: "M" },
        ],
        untracked: [{ path: "new-file.ts", status: "?" }],
        commits: [],
        branches: [],
        worktrees: [],
      } as any,
      gitStatusLoading: false,
      gitStatusError: null,
      rightPanelTab: "git",
      refreshGitStatus: vi.fn().mockResolvedValue(undefined),
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("opens diff dialog for a specific file when clicking a modified file row instead of switching tabs", async () => {
    mockDefaultApiGet(() => ({
      isRepo: true,
      diff: {
        files: [
          {
            path: "src/app/api/_lib/helpers.ts",
            patch: "diff --git a/src/app/api/_lib/helpers.ts b/src/app/api/_lib/helpers.ts\n+added line",
          },
        ],
      },
    }));

    render(<GitPanel />);

    const fileButton = screen.getByRole("button", { name: /^src\/app\/api\/_lib\/helpers\.ts/i });
    fireEvent.click(fileButton);

    await waitFor(() => {
      expect(apiGet).toHaveBeenCalledWith(
        expect.stringContaining("/api/git/diff?path=src%2Fapp%2Fapi%2F_lib%2Fhelpers.ts"),
      );
    });

    expect(useAppStore.getState().rightPanelTab).toBe("git");
    expect(await screen.findByTestId("git-diff-view")).toBeDefined();
    expect(screen.getByText(/diff --git a\/src\/app\/api\/_lib\/helpers\.ts/)).toBeDefined();
  });

  it("opens full diff when 'View diff' button is clicked", async () => {
    mockDefaultApiGet(() => ({
      isRepo: true,
      diff: {
        files: [
          { path: "file1.ts", patch: "diff1" },
          { path: "file2.ts", patch: "diff2" },
        ],
      },
    }));

    render(<GitPanel />);

    const viewDiffBtn = screen.getByRole("button", { name: /view_full_diff/i });
    fireEvent.click(viewDiffBtn);

    await waitFor(() => {
      expect(apiGet).toHaveBeenCalledWith("/api/git/diff");
    });

    expect(await screen.findByTestId("git-diff-view")).toBeDefined();
    expect(screen.getByText(/diff1[\s\S]*diff2/)).toBeDefined();
  });

  it("allows switching back to full diff from single file diff view", async () => {
    mockDefaultApiGet((url) => {
      if (url.includes("path=")) {
        return {
          isRepo: true,
          diff: { files: [{ path: "single.ts", patch: "patch-single" }] },
        };
      }
      return {
        isRepo: true,
        diff: { files: [{ path: "all.ts", patch: "patch-all" }] },
      };
    });

    render(<GitPanel />);

    const fileButton = screen.getByRole("button", { name: /^src\/app\/api\/_lib\/helpers\.ts/i });
    fireEvent.click(fileButton);

    expect(await screen.findByText("patch-single")).toBeDefined();

    const viewFullBtn = screen.getByText(/view_full_diff/i);
    fireEvent.click(viewFullBtn);

    await waitFor(() => {
      expect(apiGet).toHaveBeenCalledWith("/api/git/diff");
    });
    expect(await screen.findByText("patch-all")).toBeDefined();
  });

  it("stages and unstages individual files and commits staged changes", async () => {
    useAppStore.setState({
      gitStatus: {
        branch: "main",
        ahead: 0,
        behind: 0,
        isRepo: true,
        clean: false,
        staged: [{ path: "staged.ts", status: "M" }],
        modified: [{ path: "src/app/api/_lib/helpers.ts", status: "M" }],
        untracked: [],
        commits: [],
        branches: [],
        worktrees: [],
      } as any,
    });

    render(<GitPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Stage src/app/api/_lib/helpers.ts" }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith("/api/git/stage", {
        paths: ["src/app/api/_lib/helpers.ts"],
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Unstage staged.ts" }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith("/api/git/unstage", {
        paths: ["staged.ts"],
      });
    });

    const msgInput = screen.getByPlaceholderText(/commit message/i);
    fireEvent.change(msgInput, { target: { value: "feat: wire git controls" } });
    fireEvent.click(screen.getByRole("button", { name: "Commit" }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith("/api/git/commit", {
        message: "feat: wire git controls",
        amend: false,
      });
    });
  });

  it("confirms discard before calling /api/git/discard", async () => {
    render(<GitPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Discard src/app/api/_lib/helpers.ts" }));
    expect(await screen.findByText("Discard changes?")).toBeDefined();
    expect(apiPost).not.toHaveBeenCalledWith("/api/git/discard", expect.anything());

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(apiPost).toHaveBeenCalledWith("/api/git/discard", {
        paths: ["src/app/api/_lib/helpers.ts"],
      });
    });
  });

  it("surfaces git metadata fetch errors instead of swallowing them", async () => {
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/git/log")) {
        throw new Error("git log unavailable");
      }
      return { isRepo: true, branches: [], worktrees: [] };
    });

    render(<GitPanel />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("git log unavailable");
  });
});
