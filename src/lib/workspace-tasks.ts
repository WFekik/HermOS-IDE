import type { FileNode } from "@/components/workspace/types";

export interface QuickTask {
  label: string;
  command: string;
  custom?: boolean;
}

export interface WorkspaceTaskDiscoveryInput {
  filePaths: string[];
  readFile: (path: string) => Promise<string | null>;
}

const NODE_SCRIPT_PRIORITY = [
  "dev",
  "start",
  "build",
  "test",
  "typecheck",
  "lint",
  "check",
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

function resolveNodeRunner(pathSet: Set<string>): "pnpm run" | "yarn" | "bun run" | "npm run" {
  if (pathSet.has("pnpm-lock.yaml")) return "pnpm run";
  if (pathSet.has("yarn.lock")) return "yarn";
  if (pathSet.has("bun.lockb") || pathSet.has("bun.lock")) return "bun run";
  return "npm run";
}

function parseNodeScripts(
  raw: string,
  runner: "pnpm run" | "yarn" | "bun run" | "npm run",
): QuickTask[] {
  try {
    const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    if (!parsed?.scripts || typeof parsed.scripts !== "object") return [];
    const entries = Object.keys(parsed.scripts).filter(
      (k) => typeof parsed.scripts![k] === "string" && parsed.scripts![k].trim().length > 0,
    );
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
    }));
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
    tasks.push({ label: `make ${target}`, command: `make ${target}` });
    if (tasks.length >= 4) break;
  }
  return tasks;
}

function addUniqueTask(tasks: QuickTask[], seenCommands: Set<string>, task: QuickTask): void {
  if (seenCommands.has(task.command)) return;
  seenCommands.add(task.command);
  tasks.push(task);
}

/**
 * Inspects workspace manifest and entrypoint files cleanly without blind 404 probes,
 * supporting Node (npm/pnpm/yarn/bun), Python, HTML/CSS static sites, Rust, Go,
 * Makefiles, and multi-stack projects simultaneously.
 */
export async function detectWorkspaceQuickTasks(
  input: WorkspaceTaskDiscoveryInput,
): Promise<QuickTask[]> {
  const pathByLower = new Map<string, string>();
  for (const p of input.filePaths) {
    const norm = p.replace(/\\/g, "/");
    const lower = norm.toLowerCase();
    if (!pathByLower.has(lower)) pathByLower.set(lower, norm);
  }

  const hasExact = (lowerPath: string) => pathByLower.has(lowerPath);
  const pathSet = new Set(pathByLower.keys());

  const readIfPresent = async (lowerPath: string): Promise<string | null> => {
    const exact = pathByLower.get(lowerPath);
    if (!exact) return null;
    try {
      return await input.readFile(exact);
    } catch {
      return null;
    }
  };

  const hasTests = input.filePaths.some((p) => {
    const lower = p.replace(/\\/g, "/").toLowerCase();
    const base = lower.split("/").pop() ?? "";
    return (
      lower.startsWith("tests/") ||
      lower.startsWith("test/") ||
      /^test_.*\.py$/.test(base) ||
      /_test\.py$/.test(base)
    );
  });

  const [pkgRaw, pyRaw, reqRaw, makeRaw] = await Promise.all([
    readIfPresent("package.json"),
    readIfPresent("pyproject.toml"),
    readIfPresent("requirements.txt"),
    readIfPresent("makefile"),
  ]);

  const tasks: QuickTask[] = [];
  const seenCommands = new Set<string>();

  if (pkgRaw) {
    const runner = resolveNodeRunner(pathSet);
    for (const task of parseNodeScripts(pkgRaw, runner)) {
      addUniqueTask(tasks, seenCommands, task);
    }
  }

  if (hasExact("cargo.toml")) {
    addUniqueTask(tasks, seenCommands, { label: "cargo check", command: "cargo check" });
    addUniqueTask(tasks, seenCommands, { label: "cargo test", command: "cargo test" });
  }

  if (hasExact("go.mod")) {
    addUniqueTask(tasks, seenCommands, { label: "go test", command: "go test ./..." });
    addUniqueTask(tasks, seenCommands, { label: "go build", command: "go build ./..." });
  }

  // Python detection (independent of Node/Rust so hybrid projects work cleanly)
  const combinedPyDeps = `${pyRaw ?? ""}\n${reqRaw ?? ""}`.toLowerCase();
  const hasPythonProject =
    Boolean(pyRaw) ||
    Boolean(reqRaw) ||
    hasExact("manage.py") ||
    hasExact("app.py") ||
    hasExact("main.py") ||
    hasExact("setup.py") ||
    input.filePaths.some((p) => p.toLowerCase().endsWith(".py"));

  let hasPythonWebServer = false;
  if (hasExact("manage.py")) {
    hasPythonWebServer = true;
    addUniqueTask(tasks, seenCommands, {
      label: "runserver",
      command: "python manage.py runserver",
    });
    addUniqueTask(tasks, seenCommands, {
      label: "django test",
      command: "python manage.py test",
    });
  } else if (combinedPyDeps.includes("uvicorn") || combinedPyDeps.includes("fastapi")) {
    if (hasExact("main.py")) {
      hasPythonWebServer = true;
      addUniqueTask(tasks, seenCommands, {
        label: "uvicorn",
        command: "uvicorn main:app --reload",
      });
    } else if (hasExact("app.py")) {
      hasPythonWebServer = true;
      addUniqueTask(tasks, seenCommands, {
        label: "uvicorn",
        command: "uvicorn app:app --reload",
      });
    }
  } else if (hasExact("app.py")) {
    hasPythonWebServer = combinedPyDeps.includes("flask") || combinedPyDeps.includes("aiohttp");
    addUniqueTask(tasks, seenCommands, { label: "run app.py", command: "python app.py" });
  } else if (hasExact("main.py")) {
    hasPythonWebServer = combinedPyDeps.includes("flask") || combinedPyDeps.includes("aiohttp");
    addUniqueTask(tasks, seenCommands, { label: "run main.py", command: "python main.py" });
  }

  if (
    hasPythonProject &&
    (pyRaw !== null ||
      combinedPyDeps.includes("pytest") ||
      hasTests)
  ) {
    addUniqueTask(tasks, seenCommands, { label: "pytest", command: "pytest" });
  }
  if (combinedPyDeps.includes("ruff")) {
    addUniqueTask(tasks, seenCommands, { label: "ruff", command: "ruff check ." });
  }
  if (combinedPyDeps.includes("mypy")) {
    addUniqueTask(tasks, seenCommands, { label: "mypy", command: "mypy ." });
  }

  // Static HTML/CSS sites get a clean local HTTP preview unless already served by Node/Python
  const hasNodeServe = tasks.some((t) => t.label === "dev" || t.label === "start");
  if ((hasExact("index.html") || hasExact("public/index.html")) && !hasNodeServe && !hasPythonWebServer) {
    const dirFlag = hasExact("index.html") ? "" : " --directory public";
    addUniqueTask(tasks, seenCommands, {
      label: "serve html",
      command: `python -m http.server 8080${dirFlag}`,
    });
  }

  if (makeRaw) {
    for (const task of parseMakefileTargets(makeRaw)) {
      addUniqueTask(tasks, seenCommands, task);
    }
  }

  return tasks.slice(0, MAX_DETECTED_TASKS);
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
      .map((t) => ({ label: t.label.trim().slice(0, 32), command: t.command.trim(), custom: true }))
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
