import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

import { removeTree } from "./remove-tree.ts";

export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** Removes the files in `folder` of the data folder that `match` names and nothing wrote to for a day, never through a link. */
export async function removeStaleFiles(dataDir: string, folder: string, match: RegExp, options: { inUse?(name: string): boolean; now?: number } = {}): Promise<void> {
  const now = options.now ?? Date.now();
  for (const name of await readdir(join(dataDir, folder)).catch(() => [] as string[])) {
    if (!match.test(name)) continue;
    const path = join(dataDir, folder, name), info = await lstat(path).catch(() => null);
    if (!info?.isFile() || now - info.mtimeMs <= STALE_AFTER_MS || options.inUse?.(name)) continue;
    await removeTree(dataDir, path).catch(() => {});
  }
}
