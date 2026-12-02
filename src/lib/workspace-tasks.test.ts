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

  it("detects Java/Kotlin (Maven & Gradle), C/C++ (CMake & Meson), .NET, Ruby, PHP, and Deno", async () => {
    const readFile = vi.fn(async (p: string) => {
      if (p === "composer.json") return JSON.stringify({ scripts: { lint: "phpstan analyse" } });
      if (p === "Gemfile") return 'source "https://rubygems.org"\ngem "rspec"\ngem "rubocop"\n';
      if (p === "deno.json") return JSON.stringify({ tasks: { dev: "deno run --watch main.ts" } });
      return null;
    });

    const javaTasks = await detectWorkspaceQuickTasks({
      filePaths: ["pom.xml", "mvnw", "mvnw.cmd"],
      readFile,
      platform: "posix",
    });
    expect(javaTasks.map((t) => t.command)).toEqual(["./mvnw test", "./mvnw package -DskipTests"]);

    const gradleWin = await detectWorkspaceQuickTasks({
      filePaths: ["build.gradle.kts", "gradlew.bat"],
      readFile,
      platform: "win32",
    });
    expect(gradleWin.map((t) => t.command)).toEqual([".\\gradlew.bat test", ".\\gradlew.bat build"]);

    const cppTasks = await detectWorkspaceQuickTasks({
      filePaths: ["CMakeLists.txt", "src/main.cpp"],
      readFile,
    });
    expect(cppTasks.map((t) => t.command)).toEqual([
      "cmake -B build",
      "cmake --build build",
      "ctest --test-dir build --output-on-failure",
    ]);

    const dotnetTasks = await detectWorkspaceQuickTasks({
      filePaths: ["App.csproj", "Program.cs"],
      readFile,
    });
    expect(dotnetTasks.map((t) => t.command)).toEqual([
      "dotnet build",
      "dotnet test",
      "dotnet run",
    ]);

    const phpRubyDeno = await detectWorkspaceQuickTasks({
      filePaths: ["artisan", "composer.json", "Gemfile", "deno.json"],
      readFile,
    });
    const cmds = phpRubyDeno.map((t) => t.command);
    expect(cmds).toContain("deno task dev");
    expect(cmds).toContain("bundle exec rspec");
    expect(cmds).toContain("bundle exec rubocop");
    expect(cmds).toContain("php artisan serve");
    expect(cmds).toContain("composer lint");
  });

  it("supports Python uv workspaces, filters dummy npm test scripts, detects monorepo subdirs, and returns [] for empty repos", async () => {
    const uvTasks = await detectWorkspaceQuickTasks({
      filePaths: ["uv.lock", "pyproject.toml", "main.py", "tests/test_app.py"],
      readFile: async (p) =>
        p === "pyproject.toml" ? '[project]\ndependencies = ["fastapi", "uvicorn", "ruff"]\n' : null,
    });
    expect(uvTasks.map((t) => t.command)).toEqual([
      "uv run uvicorn main:app --reload",
      "uv run pytest",
      "uv run ruff check .",
    ]);

    const tsTasks = await detectWorkspaceQuickTasks({
      filePaths: ["package.json", "tsconfig.json"],
      readFile: async (p) =>
        p === "package.json"
          ? JSON.stringify({
              scripts: { test: 'echo "Error: no test specified" && exit 1', build: "tsc" },
            })
          : null,
    });
    expect(tsTasks.map((t) => t.command)).toEqual(["npm run build", "npx tsc --noEmit"]);

    const monoTasks = await detectWorkspaceQuickTasks({
      filePaths: ["backend/Cargo.toml", "frontend/package.json"],
      readFile: async (p) =>
        p === "frontend/package.json"
          ? JSON.stringify({ scripts: { dev: "vite", test: "vitest run" } })
          : null,
    });
    expect(monoTasks.map((t) => t.command)).toContain("cd backend; cargo check");
    expect(monoTasks.map((t) => t.command)).toContain("cd frontend; npm run dev");

    const emptyTasks = await detectWorkspaceQuickTasks({
      filePaths: ["README.md", "notes.txt"],
      readFile: async () => null,
    });
    expect(emptyTasks).toEqual([]);
  });
});
