import { inSecretFolder } from "../secret-folder.ts";
import { writeSegments } from "./proposal.ts";

export const trimSlash = (path: string) => path.replace(/\/$/, "");
export const covers = (outer: string, inner: string) => outer === "." || inner === outer || inner.startsWith(`${outer}/`);
export const inScope = (task: { writes: readonly string[] }, path: string) => task.writes.some((write) => covers(trimSlash(write), path));

export type BlockedPath = "link" | "git" | "name" | "replaced";

/** Why a changed path is never written to the person's folder, or null. Security invariant: git runs programs that its
 * hidden files name, so none of them is written, in whatever case or Unicode form a file system reads them. */
export function blockedPath(path: string): Extract<BlockedPath, "git" | "name"> | null {
  if (path.split("/").some((name) => name.normalize("NFKC").toLowerCase().startsWith(".git"))) return "git";
  const segments = path === "." || path.endsWith("/") ? null : writeSegments(path);
  return !segments || segments.some((name) => name.startsWith(".GIT")) || inSecretFolder(path) ? "name" : null;
}
