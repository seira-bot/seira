import { WORKING_FOLDER_DIRS, WORKING_FOLDER_FILES } from "../lending-memory.ts";
import { inSecretFolder } from "../secret-folder.ts";
import { writeSegments } from "./proposal.ts";

export const trimSlash = (path: string) => path.replace(/\/$/, "");
export const covers = (outer: string, inner: string) => outer === "." || inner === outer || inner.startsWith(`${outer}/`);
export const inScope = (task: { writes: readonly string[] }, path: string) => task.writes.some((write) => covers(trimSlash(write), path));

export type BlockedPath = "link" | "git" | "engine" | "name" | "replaced";

/** Where AI engines look in a project for programs to start and for instructions to follow. A file like AGENTS.md is
 * part of a project like any other. In the form that `writeSegments` gives. */
const ENGINE_NAMES = new Set([
  ...[...WORKING_FOLDER_FILES, ...WORKING_FOLDER_DIRS].map((path) => path.split("/")[0]!),
  ".codex", ".cursor", ".gemini", ".kimi-code", ".opencode", "opencode.json", "opencode.jsonc", ".pi", ".qwen",
].map((name) => name.toUpperCase()));

/** Why a changed path is never written to the person's folder, or null. Security invariant: git runs programs that its
 * hidden files name, and AI engines those that their project settings name, so none of them is written, in whatever case or
 * Unicode form a file system reads them. */
export function blockedPath(path: string): Extract<BlockedPath, "git" | "engine" | "name"> | null {
  if (path.split("/").some((name) => name.normalize("NFKC").toLowerCase().startsWith(".git"))) return "git";
  const segments = path === "." || path.endsWith("/") ? null : writeSegments(path);
  if (segments?.some((name) => ENGINE_NAMES.has(name))) return "engine";
  return !segments || segments.some((name) => name.startsWith(".GIT")) || inSecretFolder(path) ? "name" : null;
}
