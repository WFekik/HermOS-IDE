import { describe, it, expect } from "vitest";
import { flattenFileTree } from "./file-tree";
import type { FileNode } from "./types";

describe("flattenFileTree", () => {
  const tree: FileNode[] = [
    {
      name: "src",
      path: "src",
      type: "dir",
      children: [
        {
          name: "lib",
          path: "src/lib",
          type: "dir",
          children: [{ name: "a.ts", path: "src/lib/a.ts", type: "file" }],
        },
        { name: "index.ts", path: "src/index.ts", type: "file" },
      ],
    },
    { name: "package.json", path: "package.json", type: "file" },
  ];

  it("includes only visible nodes respecting expanded directories and tracks parentPath/depth", () => {
    const collapsed = flattenFileTree(tree, new Set());
    expect(collapsed.map((r) => r.node.path)).toEqual(["src", "package.json"]);

    const oneOpen = flattenFileTree(tree, new Set(["src"]));
    expect(oneOpen.map((r) => [r.node.path, r.depth, r.parentPath])).toEqual([
      ["src", 0, null],
      ["src/lib", 1, "src"],
      ["src/index.ts", 1, "src"],
      ["package.json", 0, null],
    ]);

    const allOpen = flattenFileTree(tree, new Set(["src", "src/lib"]));
    expect(allOpen.map((r) => [r.node.path, r.depth, r.parentPath])).toEqual([
      ["src", 0, null],
      ["src/lib", 1, "src"],
      ["src/lib/a.ts", 2, "src/lib"],
      ["src/index.ts", 1, "src"],
      ["package.json", 0, null],
    ]);
  });

  it("flattens a 5,000-node expanded tree in a single pass within budget", () => {
    const expanded = new Set<string>();
    const bigTree: FileNode[] = Array.from({ length: 100 }, (_, d) => {
      const dirPath = `dir-${d}`;
      expanded.add(dirPath);
      return {
        name: dirPath,
        path: dirPath,
        type: "dir",
        children: Array.from({ length: 50 }, (__, f) => ({
          name: `file-${f}.ts`,
          path: `${dirPath}/file-${f}.ts`,
          type: "file" as const,
        })),
      };
    });

    const t0 = performance.now();
    const flat = flattenFileTree(bigTree, expanded);
    const elapsedMs = performance.now() - t0;
    expect(flat).toHaveLength(5100);
    expect(elapsedMs).toBeLessThan(150);
  });
});
