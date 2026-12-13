/**
 * Workspace barrel — re-exports the domain modules under src/lib/workspace/.
 * Import from "@/lib/workspace" as before; the split is internal only.
 */
export * from "./workspace/paths";
export * from "./workspace/workspaces";
export * from "./workspace/tree";
export * from "./workspace/files";
export * from "./workspace/commands";
export * from "./workspace/grep";
