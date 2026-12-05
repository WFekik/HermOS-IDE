// Turbopack externalizes packages (serverExternalPackages + Next's defaults)
// under a mangled id such as `typescript-279735412610ef8d` and represents the
// id as a symlink/junction inside the standalone's `.next-build/node_modules`.
// Windows MSIX packing (MakeAppx and Store ingestion) does not preserve
// reparse points, so the installed bundle ends up requiring a module that is
// not there. Materializing every alias as real files makes the standalone
// portable across every packer and Node version.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const HASHED_REQUIRE_RE =
  /\brequire\(\s*["']((?:@[^/"']+\/)?[^/"'\\]+-[0-9a-f]{16})["']\s*\)/g;
const HASH_SUFFIX_RE = /-[0-9a-f]{16}$/;

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function* walkJsFiles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkJsFiles(full);
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      yield full;
    }
  }
}

export function collectHashedExternalRequires(standaloneDir) {
  standaloneDir = path.resolve(standaloneDir);
  const names = new Set();
  const serverDir = path.join(standaloneDir, ".next-build", "server");
  for (const file of walkJsFiles(serverDir)) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(HASHED_REQUIRE_RE)) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

export function packageNameForAlias(aliasName) {
  if (!HASH_SUFFIX_RE.test(aliasName)) {
    throw new Error(`[standalone] "${aliasName}" is not a hashed external alias`);
  }
  return aliasName.replace(HASH_SUFFIX_RE, "");
}

function aliasCandidates(standaloneDir, name) {
  return [
    path.join(standaloneDir, ".next-build", "node_modules", name),
    path.join(standaloneDir, "node_modules", name),
  ];
}

function listAliasReparsePoints(standaloneDir) {
  const root = path.join(standaloneDir, ".next-build", "node_modules");
  const found = [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    const stat = lstatOrNull(full);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      found.push(full);
      continue;
    }
    if (!entry.name.startsWith("@") || !stat.isDirectory()) continue;
    for (const inner of fs.readdirSync(full, { withFileTypes: true })) {
      const scoped = path.join(full, inner.name);
      if (lstatOrNull(scoped)?.isSymbolicLink()) found.push(scoped);
    }
  }
  return found;
}

function materializeAlias(target, source) {
  const staged = `${target}.__materialize`;
  fs.rmSync(staged, { recursive: true, force: true });
  fs.cpSync(source, staged, { recursive: true, dereference: true });
  const stat = lstatOrNull(target);
  if (stat?.isSymbolicLink()) {
    // unlinkSync removes the reparse point only; the target package survives.
    fs.unlinkSync(target);
  } else {
    fs.rmSync(target, { recursive: true, force: true });
  }
  fs.renameSync(staged, target);
}

export function assertHashedExternalsResolvable({ standaloneDir, names }) {
  standaloneDir = path.resolve(standaloneDir);
  const required = names ?? collectHashedExternalRequires(standaloneDir);
  const requireFromServer = createRequire(
    path.join(standaloneDir, ".next-build", "server", "resolve-probe.cjs"),
  );
  const problems = [];

  for (const name of required) {
    const candidates = aliasCandidates(standaloneDir, name);
    const present = candidates
      .map((candidate) => [candidate, lstatOrNull(candidate)])
      .filter(([, stat]) => stat !== null);

    if (present.length === 0) {
      problems.push(`${name}: no alias directory in the standalone`);
      continue;
    }
    const reparse = present.find(([, stat]) => stat.isSymbolicLink());
    if (reparse) {
      problems.push(
        `${name}: alias is a reparse point (${reparse[0]}); MSIX packing drops it`,
      );
      continue;
    }
    if (!fs.existsSync(path.join(present[0][0], "package.json"))) {
      problems.push(`${name}: missing package.json in ${present[0][0]}`);
      continue;
    }
    try {
      requireFromServer.resolve(name);
    } catch (error) {
      problems.push(
        `${name}: Node cannot resolve it from the server bundle (${error instanceof Error ? error.message : error})`,
      );
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `[standalone] unresolved hashed external modules:\n - ${problems.join("\n - ")}`,
    );
  }
  return required;
}

export function materializeHashedExternals({
  standaloneDir,
  repoNodeModules,
  log = console.log,
}) {
  standaloneDir = path.resolve(standaloneDir);
  repoNodeModules =
    repoNodeModules ?? path.resolve(standaloneDir, "..", "..", "node_modules");
  const referenced = collectHashedExternalRequires(standaloneDir);
  const materialized = [];

  for (const aliasPath of listAliasReparsePoints(standaloneDir)) {
    let source;
    try {
      source = fs.realpathSync(aliasPath);
    } catch (error) {
      throw new Error(
        `[standalone] broken external alias ${aliasPath}: ${error instanceof Error ? error.message : error}`,
      );
    }
    const name = path
      .relative(path.join(standaloneDir, ".next-build", "node_modules"), aliasPath)
      .split(path.sep)
      .join("/");
    materializeAlias(aliasPath, source);
    materialized.push(name);
    log(`[standalone] materialized external alias ${name}`);
  }

  for (const name of referenced) {
    const candidates = aliasCandidates(standaloneDir, name);
    if (
      candidates.some((candidate) => {
        const stat = lstatOrNull(candidate);
        return stat !== null && !stat.isSymbolicLink();
      })
    ) {
      continue;
    }

    const pkg = packageNameForAlias(name);
    const source = [
      path.join(standaloneDir, "node_modules", pkg),
      path.join(repoNodeModules, pkg),
    ].find((candidate) => fs.existsSync(candidate));
    if (!source) {
      throw new Error(
        `[standalone] cannot provide "${name}": package "${pkg}" is absent from the standalone and repo node_modules`,
      );
    }

    const target = candidates[0];
    fs.mkdirSync(path.dirname(target), { recursive: true });
    materializeAlias(target, source);
    materialized.push(name);
    log(`[standalone] created missing external alias ${name} from ${source}`);
  }

  assertHashedExternalsResolvable({ standaloneDir, names: referenced });
  return { referenced, materialized };
}
