import { describe, it, expect, vi, afterEach } from "vitest";
import {
  detectWorkspaceQuickTasks,
  flattenWorkspaceFilePaths,
  loadCustomQuickTasks,
  saveCustomQuickTasks,
} from "./workspace-tasks";

describe("workspace-tasks discovery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("flattens nested tree files cleanly", () => {
    const paths = flattenWorkspaceFilePaths([
      {
        name: "src",
        path: "src",
        type: "dir",
        children: [{ name: "main.py", path: "src\\main.py", type: "file" }],
      },
      { name: "index.html", path: "index.html", type: "file" },
    ]);
    expect(paths).toEqual(["src/main.py", "index.html"]);
  });

  it("detects HTML + CSS + Python projects without probing package.json", async () => {
    const readFile = vi.fn(async (p: string) => {
      if (p === "requirements.txt") return "fastapi==0.115.0\nuvicorn==0.30.0\npytest\n";
      return null;
    });

    const tasks = await detectWorkspaceQuickTasks({
      filePaths: ["index.html", "styles.css", "main.py", "requirements.txt", "tests/test_api.py"],
      readFile,
    });

    expect(readFile).toHaveBeenCalledWith("requirements.txt");
    expect(readFile).not.toHaveBeenCalledWith("package.json");
    expect(tasks.map((t) => [t.label, t.command])).toEqual([
      ["uvicorn", "uvicorn main:app --reload"],
      ["pytest", "pytest"],
    ]);
  });

  it("adds static HTML preview command when index.html has no Node/Python server", async () => {
    const tasks = await detectWorkspaceQuickTasks({
      filePaths: ["index.html", "css/style.css", "scripts/helper.py", "tests/test_helper.py"],
      readFile: async () => null,
    });

    expect(tasks).toEqual([
      { label: "pytest", command: "pytest" },
      { label: "serve html", command: "python -m http.server 8080" },
    ]);
  });

  it("uses pnpm/yarn/bun lockfile runner when present and keeps Python tests on hybrid repos", async () => {
    const readFile = vi.fn(async (p: string) => {
      if (p === "package.json") {
        return JSON.stringify({
          scripts: { lint: "eslint .", dev: "next dev", build: "next build", test: "vitest run" },
        });
      }
      if (p === "pyproject.toml") {
        return "[tool.pytest.ini_options]\n[tool.ruff]\n";
      }
      return null;
    });

    const tasks = await detectWorkspaceQuickTasks({
      filePaths: ["package.json", "pnpm-lock.yaml", "pyproject.toml", "src/app.py"],
      readFile,
    });

    expect(tasks).toEqual([
      { label: "dev", command: "pnpm run dev" },
      { label: "build", command: "pnpm run build" },
      { label: "test", command: "pnpm run test" },
      { label: "lint", command: "pnpm run lint" },
      { label: "pytest", command: "pytest" },
      { label: "ruff", command: "ruff check ." },
    ]);
  });

  it("parses Django manage.py, Go, Rust, and Makefile targets", async () => {
    const readFile = vi.fn(async (p: string) => {
      if (p === "Makefile") {
        return ".PHONY: all deploy seed\nall: build\nbuild:\n\techo build\ndeploy:\n\t./deploy.sh\n";
      }
      return null;
    });

    const tasks = await detectWorkspaceQuickTasks({
      filePaths: ["manage.py", "Cargo.toml", "go.mod", "Makefile"],
      readFile,
    });

    expect(tasks.map((t) => t.command)).toContain("cargo check");
    expect(tasks.map((t) => t.command)).toContain("go test ./...");
    expect(tasks.map((t) => t.command)).toContain("python manage.py runserver");
    expect(tasks.map((t) => t.command)).toContain("make deploy");
  });

  it("persists per-workspace custom quick tasks in localStorage", () => {
    const storeMap = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storeMap.set(k, v);
        },
        removeItem: (k: string) => {
          storeMap.delete(k);
        },
      },
    });

    saveCustomQuickTasks("ws-1", [
      { label: "serve", command: "python -m http.server 3001", custom: true },
    ]);
    expect(loadCustomQuickTasks("ws-1")).toEqual([
      { label: "serve", command: "python -m http.server 3001", custom: true },
    ]);
    expect(loadCustomQuickTasks("ws-2")).toEqual([]);
  });
});
