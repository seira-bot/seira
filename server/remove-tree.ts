// Security: a program a bot left running can swap a folder for a link while the server deletes the tree. On Linux every
// step goes through the open folder (/proc/self/fd), so a swapped name is unlinked or refused and never followed.
import { constants } from "node:fs";
import { lstat, open, readdir, rm, rmdir, unlink, type FileHandle } from "node:fs/promises";

import { plainlyUnder } from "./host/delete-leftovers.ts";

const FOLDER = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const MAX_DEPTH = 256;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";
const absent = (error: unknown) => ["ENOENT", "ENOTDIR"].includes(codeOf(error));

async function emptyFolder(folder: FileHandle, device: number, depth: number): Promise<void> {
  const stat = await folder.stat();
  if (stat.dev !== device) throw new Error("a folder on another disk is mounted in it");
  if (depth > MAX_DEPTH) throw new Error("its folders are nested too deep");
  // Package caches (Go modules) keep read-only folders, which refuse an unlink inside them.
  if ((stat.mode & 0o700) !== 0o700) await folder.chmod(0o700);
  const via = Buffer.from(`/proc/self/fd/${folder.fd}/`);
  for (const name of await readdir(via, { encoding: "buffer" })) {
    const path = Buffer.concat([via, name]);
    try {
      await unlink(path);
    } catch (error) {
      if (absent(error)) continue;
      if (codeOf(error) !== "EISDIR") throw error;
      const child = await open(path, FOLDER);
      try { await emptyFolder(child, device, depth + 1); } finally { await child.close(); }
      await rmdir(path);
    }
  }
}

/** Removes `path`, which must be plainly under `root`: every folder between them a real folder. A link is removed, never
 * what it points at. Returns when nothing is left there; throws otherwise. */
export async function removeTree(root: string, path: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  let stat;
  try { stat = await lstat(path); } catch (error) { if (absent(error)) return; throw error; }
  if (!plainlyUnder(root, path)) throw new Error("it is not inside the data folder");
  if (!stat.isDirectory()) return unlink(path);
  if (platform !== "linux") return rm(path, { recursive: true, force: true });
  const folder = await open(path, FOLDER);
  try { await emptyFolder(folder, stat.dev, 0); } finally { await folder.close(); }
  await rmdir(path);
}
