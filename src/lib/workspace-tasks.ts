import { apiGet } from "@/lib/api-client";
import { fetchFile, fetchTree, type FileNode } from "@/components/workspace/types";

export type QuickTaskCategory =
  | "dev"
  | "build"
  | "test"
  | "lint"
  | "typecheck"
  | "run"
  | "format"
  | "custom";

export interface QuickTask {
  label: string;
  command: string;
  category?: QuickTaskCategory;
  toolchain?: string;
  custom?: boolean;
}

export interface WorkspaceTaskDiscoveryInput {
  filePaths: string[];
  readFile: (path: string) => Promise<string | null>;
  platform?: "win32" | "posix";
}

const NODE_SCRIPT_PRIORITY = [
  "dev",
  "start",
  "serve",
  "preview",
  "build",
  "test",
  "typecheck",
  "check-types",
  "check",
  "lint",
  "format",
];

const MAKE_SKIP_TARGETS = new Set([
  ".phony",
  ".default_goal",
  "default",
  "all",
  "clean",
  "help",
]);

const CUSTOM_TASKS_STORAGE_PREFIX = "hermos:terminal-tasks:";
const MAX_DETECTED_TASKS = 10;

/**
 * Ordered root manifest probes used ONLY as a compatibility fallback when the
 * workspace tree endpoint is unavailable (never probed blindly when tree is known).
 */
export const FALLBACK_MANIFEST_PROBES: readonly string[] = [
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "CMakeLists.txt",
  "Makefile",
  "composer.json",
  "Gemfile",
  "deno.json",
];

export function flattenWorkspaceFilePaths(nodes: FileNode[]): string[] {
  const out: string[] = [];
  const stack: FileNode[] = [];
  for (let i = nodes.length - 1; i >= 0; i--) {
    stack.push(nodes[i]);
  }
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "file") {
      out.push(node.path.replace(/\\/g, "/"));
    } else if (node.children?.length) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push(node.children[i]);
      }
    }
  }
  return out;
}

function classifyScriptCategory(name: string): QuickTaskCategory {
  const lower = name.toLowerCase();
  if (lower === "dev" || lower === "start" || lower === "serve" || lower === "preview") return "dev";
  if (lower.startsWith("build") || lower === "compile") return "build";
  if (lower.startsWith("test") || lower === "e2e" || lower === "unit") return "test";
  if (lower === "typecheck" || lower === "check-types" || lower === "tsc") return "typecheck";
  if (lower.startsWith("lint") || lower === "check") return "lint";
  if (lower.startsWith("format") || lower === "fmt") return "format";
  return "run";
}

function resolveNodeRunner(
  pathSet: Set<string>,
): { run: "pnpm run" | "yarn" | "bun run" | "npm run"; exec: string } {
  if (pathSet.has("pnpm-lock.yaml")) return { run: "pnpm run", exec: "pnpm exec" };
  if (pathSet.has("yarn.lock")) return { run: "yarn", exec: "yarn" };
  if (pathSet.has("bun.lockb") || pathSet.has("bun.lock")) return { run: "bun run", exec: "bunx" };
  return { run: "npm run", exec: "npx" };
}

function parseNodeScripts(
  raw: string,
  runner: "pnpm run" | "yarn" | "bun run" | "npm run",
): QuickTask[] {
  try {
    const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    if (!parsed?.scripts || typeof parsed.scripts !== "object") return [];
    const entries = Object.keys(parsed.scripts).filter((k) => {
      const val = parsed.scripts![k];
      if (typeof val !== "string") return false;
      const trimmed = val.trim();
      if (!trimmed) return false;
      // Ignore `npm init -y` dummy test placeholder
      if (k === "test" && trimmed.includes("no test specified")) return false;
      return true;
    });
    entries.sort((a, b) => {
      const ia = NODE_SCRIPT_PRIORITY.indexOf(a);
      const ib = NODE_SCRIPT_PRIORITY.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return 0;
    });
    return entries.slice(0, 6).map((key) => ({
      label: key,
      command: `${runner} ${key}`,
      category: classifyScriptCategory(key),
      toolchain: "node",
    }));
  } catch {
    return [];
  }
}

function parseJsonTasks(
  raw: string,
  prefix: string,
  toolchain: string,
  keyName: "tasks" | "scripts" = "tasks",
): QuickTask[] {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const map = parsed?.[keyName];
    if (!map || typeof map !== "object" || Array.isArray(map)) return [];
    const tasks: QuickTask[] = [];
    for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
      if (typeof v !== "string" && typeof v !== "object") continue;
      if (typeof v === "string" && !v.trim()) continue;
      tasks.push({
        label: k,
        command: `${prefix} ${k}`,
        category: classifyScriptCategory(k),
        toolchain,
      });
      if (tasks.length >= 4) break;
    }
    return tasks;
  } catch {
    return [];
  }
}

function parseMakefileTargets(raw: string): QuickTask[] {
  const tasks: QuickTask[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const match = /^([a-zA-Z0-9][a-zA-Z0-9_-]*)\s*:([^=]|$)/.exec(line);
    if (!match) continue;
    const target = match[1];
    if (MAKE_SKIP_TARGETS.has(target.toLowerCase()) || seen.has(target)) continue;
    seen.add(target);
    tasks.push({
      label: `make ${target}`,
      command: `make ${target}`,
      category: classifyScriptCategory(target),
      toolchain: "make",
    });
    if (tasks.length >= 4) break;
  }
  return tasks;
}

function addUniqueTask(tasks: QuickTask[], seenCommands: Set<string>, task: QuickTask): void {
  if (seenCommands.has(task.command)) return;
  seenCommands.add(task.command);
  tasks.push(task.custom ? { label: task.label, command: task.command, custom: true } : { label: task.label, command: task.command });
}

function isWindowsHint(explicit?: "win32" | "posix"): boolean {
  if (explicit) return explicit === "win32";
  if (typeof process !== "undefined" && process.platform === "win32") return true;
  if (typeof navigator !== "undefined") {
    const plat = (navigator as unknown as { platform?: string }).platform ?? "";
    return /Win/i.test(plat) || /Windows/i.test(navigator.userAgent ?? "");
  }
  return false;
}

function detectTasksForScope(
  normalizedPaths: string[],
  manifests: Map<string, string | null>,
  winHint: boolean,
): QuickTask[] {
  const pathByLower = new Map<string, string>();
  for (const norm of normalizedPaths) {
    const lower = norm.toLowerCase();
    if (!pathByLower.has(lower)) pathByLower.set(lower, norm);
  }
  const hasExact = (lowerPath: string) => pathByLower.has(lowerPath);
  const pathSet = new Set(pathByLower.keys());
  const getContent = (lowerPath: string): string | null => manifests.get(lowerPath) ?? null;

  const hasTests = normalizedPaths.some((norm) => {
    const lower = norm.toLowerCase();
    const base = lower.split("/").pop() ?? "";
    return (
      lower.startsWith("tests/") ||
      lower.startsWith("test/") ||
      /^test_.*\.py$/.test(base) ||
      /_test\.py$/.test(base)
    );
  });

  const tasks: QuickTask[] = [];
  const seenCommands = new Set<string>();

  // 1. Node / JS / TS
  const pkgRaw = getContent("package.json");
  if (pkgRaw) {
    const runner = resolveNodeRunner(pathSet);
    const nodeTasks = parseNodeScripts(pkgRaw, runner.run);
    for (const task of nodeTasks) {
      addUniqueTask(tasks, seenCommands, task);
    }
    const hasTypecheck = nodeTasks.some(
      (t) => classifyScriptCategory(t.label) === "typecheck" || t.label.toLowerCase().includes("tsc"),
    );
    if (hasExact("tsconfig.json") && !hasTypecheck) {
      addUniqueTask(tasks, seenCommands, {
        label: "typecheck",
        command: `${runner.exec} tsc --noEmit`,
        category: "typecheck",
        toolchain: "typescript",
      });
    }
  }

  // 2. Deno
  const denoRaw = getContent("deno.json") ?? getContent("deno.jsonc");
  if (denoRaw) {
    for (const task of parseJsonTasks(denoRaw, "deno task", "deno")) {
      addUniqueTask(tasks, seenCommands, task);
    }
    addUniqueTask(tasks, seenCommands, {
      label: "deno test",
      command: "deno test",
      category: "test",
      toolchain: "deno",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "deno lint",
      command: "deno lint",
      category: "lint",
      toolchain: "deno",
    });
  }

  // 3. Rust
  if (hasExact("cargo.toml")) {
    addUniqueTask(tasks, seenCommands, {
      label: "cargo check",
      command: "cargo check",
      category: "typecheck",
      toolchain: "rust",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "cargo test",
      command: "cargo test",
      category: "test",
      toolchain: "rust",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "cargo build",
      command: "cargo build",
      category: "build",
      toolchain: "rust",
    });
    if (hasExact("src/main.rs")) {
      addUniqueTask(tasks, seenCommands, {
        label: "cargo run",
        command: "cargo run",
        category: "dev",
        toolchain: "rust",
      });
    }
  }

  // 4. Go
  if (hasExact("go.mod")) {
    addUniqueTask(tasks, seenCommands, {
      label: "go test",
      command: "go test ./...",
      category: "test",
      toolchain: "go",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "go build",
      command: "go build ./...",
      category: "build",
      toolchain: "go",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "go vet",
      command: "go vet ./...",
      category: "lint",
      toolchain: "go",
    });
    if (hasExact("main.go")) {
      addUniqueTask(tasks, seenCommands, {
        label: "go run",
        command: "go run .",
        category: "dev",
        toolchain: "go",
      });
    }
  }

  // 5. Python (uv / poetry / Django / FastAPI / Streamlit / Flask / pytest / ruff / mypy / pyright)
  const pyRaw = getContent("pyproject.toml");
  const reqRaw = getContent("requirements.txt");
  const pipfileRaw = getContent("pipfile");
  const combinedPyDeps = `${pyRaw ?? ""}\n${reqRaw ?? ""}\n${pipfileRaw ?? ""}`.toLowerCase();
  const hasPythonProject =
    Boolean(pyRaw) ||
    Boolean(reqRaw) ||
    Boolean(pipfileRaw) ||
    hasExact("manage.py") ||
    hasExact("app.py") ||
    hasExact("main.py") ||
    hasExact("setup.py") ||
    normalizedPaths.some((p) => p.toLowerCase().endsWith(".py"));

  const pyPrefix =
    hasExact("uv.lock") || combinedPyDeps.includes("[tool.uv]")
      ? "uv run "
      : hasExact("poetry.lock") || combinedPyDeps.includes("[tool.poetry]")
        ? "poetry run "
        : "";

  let hasPythonWebServer = false;
  if (hasExact("manage.py")) {
    hasPythonWebServer = true;
    addUniqueTask(tasks, seenCommands, {
      label: "runserver",
      command: `${pyPrefix}python manage.py runserver`,
      category: "dev",
      toolchain: "python",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "django test",
      command: `${pyPrefix}python manage.py test`,
      category: "test",
      toolchain: "python",
    });
  } else if (combinedPyDeps.includes("uvicorn") || combinedPyDeps.includes("fastapi")) {
    if (hasExact("main.py")) {
      hasPythonWebServer = true;
      addUniqueTask(tasks, seenCommands, {
        label: "uvicorn",
        command: `${pyPrefix}uvicorn main:app --reload`,
        category: "dev",
        toolchain: "python",
      });
    } else if (hasExact("app.py")) {
      hasPythonWebServer = true;
      addUniqueTask(tasks, seenCommands, {
        label: "uvicorn",
        command: `${pyPrefix}uvicorn app:app --reload`,
        category: "dev",
        toolchain: "python",
      });
    }
  } else if (combinedPyDeps.includes("streamlit") && (hasExact("app.py") || hasExact("main.py"))) {
    hasPythonWebServer = true;
    const entry = hasExact("app.py") ? "app.py" : "main.py";
    addUniqueTask(tasks, seenCommands, {
      label: "streamlit",
      command: `${pyPrefix}streamlit run ${entry}`,
      category: "dev",
      toolchain: "python",
    });
  } else if (hasExact("app.py")) {
    hasPythonWebServer = combinedPyDeps.includes("flask") || combinedPyDeps.includes("aiohttp");
    addUniqueTask(tasks, seenCommands, {
      label: "run app.py",
      command: `${pyPrefix}python app.py`,
      category: "run",
      toolchain: "python",
    });
  } else if (hasExact("main.py")) {
    hasPythonWebServer = combinedPyDeps.includes("flask") || combinedPyDeps.includes("aiohttp");
    addUniqueTask(tasks, seenCommands, {
      label: "run main.py",
      command: `${pyPrefix}python main.py`,
      category: "run",
      toolchain: "python",
    });
  }

  if (hasPythonProject && (pyRaw !== null || combinedPyDeps.includes("pytest") || hasTests)) {
    addUniqueTask(tasks, seenCommands, {
      label: "pytest",
      command: `${pyPrefix}pytest`,
      category: "test",
      toolchain: "python",
    });
  }
  if (combinedPyDeps.includes("ruff") || hasExact("ruff.toml") || hasExact(".ruff.toml")) {
    addUniqueTask(tasks, seenCommands, {
      label: "ruff",
      command: `${pyPrefix}ruff check .`,
      category: "lint",
      toolchain: "python",
    });
  }
  if (combinedPyDeps.includes("mypy") || hasExact("mypy.ini") || hasExact(".mypy.ini")) {
    addUniqueTask(tasks, seenCommands, {
      label: "mypy",
      command: `${pyPrefix}mypy .`,
      category: "typecheck",
      toolchain: "python",
    });
  }
  if (combinedPyDeps.includes("pyright") || hasExact("pyrightconfig.json")) {
    addUniqueTask(tasks, seenCommands, {
      label: "pyright",
      command: `${pyPrefix}pyright`,
      category: "typecheck",
      toolchain: "python",
    });
  }

  // 6. Java / Kotlin (Maven / Gradle)
  if (hasExact("pom.xml")) {
    const mvn =
      winHint && hasExact("mvnw.cmd")
        ? ".\\mvnw.cmd"
        : !winHint && hasExact("mvnw")
          ? "./mvnw"
          : "mvn";
    addUniqueTask(tasks, seenCommands, {
      label: "mvn test",
      command: `${mvn} test`,
      category: "test",
      toolchain: "java",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "mvn package",
      command: `${mvn} package -DskipTests`,
      category: "build",
      toolchain: "java",
    });
  }
  if (hasExact("build.gradle") || hasExact("build.gradle.kts")) {
    const gradle =
      winHint && hasExact("gradlew.bat")
        ? ".\\gradlew.bat"
        : !winHint && hasExact("gradlew")
          ? "./gradlew"
          : "gradle";
    addUniqueTask(tasks, seenCommands, {
      label: "gradle test",
      command: `${gradle} test`,
      category: "test",
      toolchain: "java",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "gradle build",
      command: `${gradle} build`,
      category: "build",
      toolchain: "java",
    });
  }

  // 7. C / C++ (CMake / Meson)
  if (hasExact("cmakelists.txt")) {
    addUniqueTask(tasks, seenCommands, {
      label: "cmake config",
      command: "cmake -B build",
      category: "build",
      toolchain: "cpp",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "cmake build",
      command: "cmake --build build",
      category: "build",
      toolchain: "cpp",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "ctest",
      command: "ctest --test-dir build --output-on-failure",
      category: "test",
      toolchain: "cpp",
    });
  }
  if (hasExact("meson.build")) {
    addUniqueTask(tasks, seenCommands, {
      label: "meson setup",
      command: "meson setup build",
      category: "build",
      toolchain: "cpp",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "meson compile",
      command: "meson compile -C build",
      category: "build",
      toolchain: "cpp",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "meson test",
      command: "meson test -C build",
      category: "test",
      toolchain: "cpp",
    });
  }

  // 8. Ruby
  const gemRaw = getContent("gemfile")?.toLowerCase() ?? "";
  let hasRubyWebServer = false;
  if (hasExact("gemfile") || hasExact("rakefile")) {
    if (hasExact("bin/rails") || hasExact("config/routes.rb")) {
      hasRubyWebServer = true;
      addUniqueTask(tasks, seenCommands, {
        label: "rails server",
        command: "bundle exec rails server",
        category: "dev",
        toolchain: "ruby",
      });
      addUniqueTask(tasks, seenCommands, {
        label: "rails test",
        command: "bundle exec rails test",
        category: "test",
        toolchain: "ruby",
      });
    } else if (
      gemRaw.includes("rspec") ||
      normalizedPaths.some((p) => p.toLowerCase().startsWith("spec/"))
    ) {
      addUniqueTask(tasks, seenCommands, {
        label: "rspec",
        command: "bundle exec rspec",
        category: "test",
        toolchain: "ruby",
      });
    } else if (hasExact("rakefile")) {
      addUniqueTask(tasks, seenCommands, {
        label: "rake test",
        command: hasExact("gemfile") ? "bundle exec rake test" : "rake test",
        category: "test",
        toolchain: "ruby",
      });
    }
    if (hasExact(".rubocop.yml") || gemRaw.includes("rubocop")) {
      addUniqueTask(tasks, seenCommands, {
        label: "rubocop",
        command: "bundle exec rubocop",
        category: "lint",
        toolchain: "ruby",
      });
    }
  }

  // 9. PHP (Laravel / Composer / PHPUnit)
  let hasPhpWebServer = false;
  if (hasExact("artisan")) {
    hasPhpWebServer = true;
    addUniqueTask(tasks, seenCommands, {
      label: "artisan serve",
      command: "php artisan serve",
      category: "dev",
      toolchain: "php",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "artisan test",
      command: "php artisan test",
      category: "test",
      toolchain: "php",
    });
  }
  const composerRaw = getContent("composer.json");
  if (composerRaw) {
    for (const task of parseJsonTasks(composerRaw, "composer", "php", "scripts")) {
      addUniqueTask(tasks, seenCommands, task);
    }
  }
  if (
    (hasExact("phpunit.xml") || hasExact("phpunit.xml.dist")) &&
    !tasks.some((t) => (t.command.startsWith("composer ") || t.command.startsWith("php artisan")) && classifyScriptCategory(t.label) === "test")
  ) {
    addUniqueTask(tasks, seenCommands, {
      label: "phpunit",
      command: "vendor/bin/phpunit",
      category: "test",
      toolchain: "php",
    });
  }

  // 10. .NET (C# / F#)
  const hasDotnetProj = normalizedPaths.some((p) => /\.(cs|fs)proj$/i.test(p));
  const hasDotnetSln = normalizedPaths.some((p) => /\.sln$/i.test(p));
  if (hasDotnetProj || hasDotnetSln) {
    addUniqueTask(tasks, seenCommands, {
      label: "dotnet build",
      command: "dotnet build",
      category: "build",
      toolchain: "dotnet",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "dotnet test",
      command: "dotnet test",
      category: "test",
      toolchain: "dotnet",
    });
    if (hasDotnetProj) {
      addUniqueTask(tasks, seenCommands, {
        label: "dotnet run",
        command: "dotnet run",
        category: "dev",
        toolchain: "dotnet",
      });
    }
  }

  // 11. Dart/Flutter, Swift, Elixir
  const pubspecRaw = getContent("pubspec.yaml")?.toLowerCase() ?? null;
  if (pubspecRaw !== null) {
    const isFlutter = pubspecRaw.includes("flutter");
    const tool = isFlutter ? "flutter" : "dart";
    addUniqueTask(tasks, seenCommands, {
      label: `${tool} test`,
      command: `${tool} test`,
      category: "test",
      toolchain: tool,
    });
    addUniqueTask(tasks, seenCommands, {
      label: `${tool} analyze`,
      command: `${tool} analyze`,
      category: "lint",
      toolchain: tool,
    });
  }
  if (hasExact("package.swift")) {
    addUniqueTask(tasks, seenCommands, {
      label: "swift build",
      command: "swift build",
      category: "build",
      toolchain: "swift",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "swift test",
      command: "swift test",
      category: "test",
      toolchain: "swift",
    });
  }
  if (hasExact("mix.exs")) {
    addUniqueTask(tasks, seenCommands, {
      label: "mix compile",
      command: "mix compile",
      category: "build",
      toolchain: "elixir",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "mix test",
      command: "mix test",
      category: "test",
      toolchain: "elixir",
    });
  }

  // 12. Static HTML/CSS preview (only when no web server is already present)
  const hasNodeServe = tasks.some((t) => t.label === "dev" || t.label === "start");
  if (
    (hasExact("index.html") || hasExact("public/index.html")) &&
    !hasNodeServe &&
    !hasPythonWebServer &&
    !hasRubyWebServer &&
    !hasPhpWebServer
  ) {
    const dirFlag = hasExact("index.html") ? "" : " --directory public";
    addUniqueTask(tasks, seenCommands, {
      label: "serve html",
      command: `python -m http.server 8080${dirFlag}`,
      category: "dev",
      toolchain: "web",
    });
  }

  // 13. Makefile targets
  const makeRaw = getContent("makefile");
  if (makeRaw) {
    for (const task of parseMakefileTargets(makeRaw)) {
      addUniqueTask(tasks, seenCommands, task);
    }
  }

  return tasks;
}

const MANIFEST_FILES_TO_READ = [
  "package.json",
  "deno.json",
  "deno.jsonc",
  "pyproject.toml",
  "requirements.txt",
  "pipfile",
  "makefile",
  "gemfile",
  "composer.json",
  "pubspec.yaml",
];

/**
 * Inspects workspace manifest and entrypoint files cleanly without blind 404 probes,
 * supporting Node (npm/pnpm/yarn/bun), Deno, Python (uv/poetry/Django/FastAPI/pytest/ruff/mypy),
 * Rust, Go, Java/Kotlin (Maven/Gradle), C/C++ (CMake/Meson/Make), Ruby, PHP, .NET,
 * Dart/Flutter, Swift, Elixir, static HTML, and depth-1 monorepo subdirectories.
 */
export async function detectWorkspaceQuickTasks(
  input: WorkspaceTaskDiscoveryInput,
): Promise<QuickTask[]> {
  const normalizedPaths = input.filePaths.map((p) => p.replace(/\\/g, "/"));
  const pathByLower = new Map<string, string>();
  for (const norm of normalizedPaths) {
    const lower = norm.toLowerCase();
    if (!pathByLower.has(lower)) pathByLower.set(lower, norm);
  }

  const readManifests = async (prefix: string): Promise<Map<string, string | null>> => {
    const entries = await Promise.all(
      MANIFEST_FILES_TO_READ.map(async (lowerName) => {
        const key = prefix ? `${prefix.toLowerCase()}/${lowerName}` : lowerName;
        const exact = pathByLower.get(key);
        if (!exact) return [lowerName, null] as const;
        try {
          return [lowerName, await input.readFile(exact)] as const;
        } catch {
          return [lowerName, null] as const;
        }
      }),
    );
    return new Map(entries);
  };

  const winHint = isWindowsHint(input.platform);
  const rootManifests = await readManifests("");
  const rootTasks = detectTasksForScope(normalizedPaths, rootManifests, winHint);

  if (rootTasks.length > 0) {
    return rootTasks.slice(0, MAX_DETECTED_TASKS);
  }

  // Depth-1 monorepo fallback (e.g. frontend/package.json, backend/pyproject.toml)
  const subdirs = new Set<string>();
  for (const norm of normalizedPaths) {
    const slash = norm.indexOf("/");
    if (slash > 0) {
      subdirs.add(norm.slice(0, slash));
    }
  }
  if (subdirs.size === 0 || subdirs.size > 6) {
    return [];
  }

  const combined: QuickTask[] = [];
  const seenCommands = new Set<string>();
  for (const dir of Array.from(subdirs).sort()) {
    const dirPrefix = `${dir}/`;
    const scopedPaths = normalizedPaths
      .filter((p) => p.startsWith(dirPrefix))
      .map((p) => p.slice(dirPrefix.length));
    const subManifests = await readManifests(dir);
    const subTasks = detectTasksForScope(scopedPaths, subManifests, winHint);
    for (const t of subTasks.slice(0, 3)) {
      const scopedCommand = `cd ${dir}; ${t.command}`;
      addUniqueTask(combined, seenCommands, {
        ...t,
        label: `${dir}: ${t.label}`,
        command: scopedCommand,
      });
    }
    if (combined.length >= MAX_DETECTED_TASKS) break;
  }

  return combined.slice(0, MAX_DETECTED_TASKS);
}

/**
 * Shared client-side workspace task discovery: uses file tree + targeted manifest
 * reads first (zero blind 404 probes), falling back to server discovery or
 * ordered manifest probes when tree endpoint is mocked/unavailable.
 */
export async function discoverWorkspaceTasksViaApi(): Promise<QuickTask[]> {
  const treeRes = await fetchTree().catch(() => null);
  const prefetched = new Map<string, string>();
  let filePaths: string[];

  if (Array.isArray(treeRes?.tree)) {
    filePaths = flattenWorkspaceFilePaths(treeRes.tree);
  } else {
    // Try server-side discovery first if tree endpoint was unavailable
    const serverRes = await apiGet<{ quickTasks?: QuickTask[] }>("/api/workspace/commands", {
      query: { includeTasks: "1" },
    }).catch(() => null);
    if (Array.isArray(serverRes?.quickTasks)) {
      return serverRes.quickTasks;
    }

    // Compatibility fallback for mocked test environments
    filePaths = [];
    for (const probePath of FALLBACK_MANIFEST_PROBES) {
      const f = await fetchFile(probePath).catch(() => null);
      if (typeof f?.content === "string" && f.content.length > 0) {
        filePaths.push(probePath);
        prefetched.set(probePath, f.content);
        break;
      }
    }
  }

  return detectWorkspaceQuickTasks({
    filePaths,
    readFile: async (path) => {
      if (prefetched.has(path)) return prefetched.get(path) ?? null;
      try {
        const f = await fetchFile(path);
        return typeof f?.content === "string" ? f.content : null;
      } catch {
        return null;
      }
    },
  });
}

export function loadCustomQuickTasks(workspaceId: string | null | undefined): QuickTask[] {
  if (!workspaceId || typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(`${CUSTOM_TASKS_STORAGE_PREFIX}${workspaceId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is QuickTask =>
          Boolean(item) &&
          typeof item.label === "string" &&
          item.label.trim().length > 0 &&
          typeof item.command === "string" &&
          item.command.trim().length > 0,
      )
      .map((item) => ({
        label: item.label.trim().slice(0, 32),
        command: item.command.trim(),
        custom: true,
      }))
      .slice(0, 12);
  } catch {
    return [];
  }
}

export function saveCustomQuickTasks(
  workspaceId: string | null | undefined,
  tasks: QuickTask[],
): void {
  if (!workspaceId || typeof window === "undefined") return;
  try {
    const key = `${CUSTOM_TASKS_STORAGE_PREFIX}${workspaceId}`;
    const cleaned = tasks
      .filter((t) => t.custom && t.label.trim() && t.command.trim())
      .map((t) => ({
        label: t.label.trim().slice(0, 32),
        command: t.command.trim(),
        custom: true,
      }))
      .slice(0, 12);
    if (cleaned.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(cleaned));
    }
  } catch {
    // Ignore quota errors
  }
}
