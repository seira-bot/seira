import { inSecretFolder } from "../secret-folder.ts";
import { ENGINE_PLACES } from "./engine-places.ts";
import { writeSegments } from "./proposal.ts";

export const trimSlash = (path: string) => path.replace(/\/$/, "");
export const covers = (outer: string, inner: string) => outer === "." || inner === outer || inner.startsWith(`${outer}/`);
export const inScope = (task: { writes: readonly string[] }, path: string) => task.writes.some((write) => covers(trimSlash(write), path));

export type BlockedPath = "link" | "git" | "engine" | "name" | "replaced";

/** In the form that `writeSegments` gives. */
const PLACES = [...new Set(Object.values(ENGINE_PLACES).flat())].map((place) => `/${place.toUpperCase()}/`);
/** Whether an engine that works in some folder above the path takes it as its own. */
const ofEngine = (segments: readonly string[]) => { const path = `/${segments.join("/")}/`; return PLACES.some((place) => path.includes(place)); };

/** Why a changed path is never written to the person's folder, or null. Security invariant: git runs programs that its
 * hidden files name, and AI engines those that their project settings name, so none of them is written, in whatever case or
 * Unicode form a file system reads them. */
export function blockedPath(path: string): Extract<BlockedPath, "git" | "engine" | "name"> | null {
  if (path.split("/").some((name) => name.normalize("NFKC").toLowerCase().startsWith(".git"))) return "git";
  const segments = path === "." || path.endsWith("/") ? null : writeSegments(path);
  if (segments && ofEngine(segments)) return "engine";
  return !segments || segments.some((name) => name.startsWith(".GIT")) || inSecretFolder(path) ? "name" : null;
}
