// Security: "Free up" on the temporary files deletes only what the part of Seira that wrote it knows to be left over.
// Anything else in the folder stays, and no name or path comes from the request.
import { join } from "node:path";

import type { SpaceFreed } from "../shared/storage-report.ts";
import { bytesUnder } from "./storage-report.ts";

export interface FreeTmpDeps {
  dataDir: string;
  /** The clean-up of each part of Seira that keeps files in `tmp`. */
  cleanUps: ReadonlyArray<() => Promise<unknown>>;
  warn?(line: string): void;
}

export function createFreeTmp(deps: FreeTmpDeps): () => Promise<SpaceFreed> {
  const folder = join(deps.dataDir, "tmp");
  let running: Promise<SpaceFreed> | null = null;
  const free = async (): Promise<SpaceFreed> => {
    const before = await bytesUnder(folder);
    for (const cleanUp of deps.cleanUps) {
      try { await cleanUp(); } catch (error) { (deps.warn ?? console.warn)(`free up temporary files: ${error instanceof Error ? error.message : String(error)}`); }
    }
    const leftBytes = await bytesUnder(folder);
    return { freedBytes: Math.max(0, before - leftBytes), leftBytes };
  };
  return () => running ??= free().finally(() => { running = null; });
}
