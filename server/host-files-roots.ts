import { isAbsolute } from "node:path";

import type { TurnFolders } from "./folder-access.ts";
import { AGENTS_NODE_FLAG, ownNode, SPAWNED_PROXIES } from "./proxy-paths.ts";

export interface HostFileRoot { path: string; write: boolean }

const MAX_ROOTS = 64;

/** The folders a chat bot's file tools may open on a server with no desktop app: its own folders and the folders a person
 * opened to it. With no folder setting there are none, so such a bot gets no file tools. */
export function hostFileRoots(folders: TurnFolders | undefined, ownRoots: readonly string[]): HostFileRoot[] {
  if (!folders) return [];
  const seen = new Map<string, boolean>();
  for (const path of ownRoots) seen.set(path, true);
  for (const grant of folders.grants) seen.set(grant.path, (seen.get(grant.path) ?? false) || grant.write);
  return [...seen].map(([path, write]) => ({ path, write })).slice(0, MAX_ROOTS);
}

export function parseHostFileRoots(raw: string | undefined): HostFileRoot[] | null {
  try {
    const parsed: unknown = JSON.parse(raw ?? "");
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_ROOTS) return null;
    return parsed.every((one) => one && typeof one === "object" && typeof one.path === "string" && isAbsolute(one.path) && !one.path.includes("\0") && typeof one.write === "boolean")
      ? parsed.map((one) => ({ path: one.path as string, write: one.write as boolean }))
      : null;
  } catch {
    return null;
  }
}

/** The stdio descriptor for the file tools, or null when no folder is open to the bot. */
export function hostFilesIntegration(roots: readonly HostFileRoot[]): { command: string; args: string[]; env: Record<string, string> } | null {
  if (roots.length === 0) return null;
  return {
    command: ownNode(),
    args: [SPAWNED_PROXIES.hostFiles],
    env: { ...AGENTS_NODE_FLAG, SEIRA_HOST_FILE_ROOTS: JSON.stringify(roots) },
  };
}
