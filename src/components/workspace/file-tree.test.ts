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
});
