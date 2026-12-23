// Security: a program a bot left running can swap a folder for a link while the server deletes the tree. On Linux every
// step from the root down goes through the open folder above it (/proc/self/fd), so a swapped name is unlinked or refused
// and never followed. A folder mounted at the target or below it holds someone else's files and is left as it is.
import { closeSync, constants, fchmodSync, lstatSync, openSync, readFileSync, renameSync } from "node:fs";
import { lstat, open, readdir, rm, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { plainlyUnder } from "./host/delete-leftovers.ts";

const FOLDER = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const MAX_DEPTH = 256;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";
const gone = (error: unknown) => codeOf(error) === "ENOENT";
const outside = () => new Error("it is not inside the data folder");
const mounted = () => new Error("another folder is mounted in it");

const at = (folder: FileHandle, name: Buffer | string) => Buffer.concat([Buffer.from(`/proc/self/fd/${folder.fd}/`), Buffer.from(name)]);
/** The mount an open folder is in: a bind mount from the same disk has the same device number but another mount id. */
const mountOf = (folder: FileHandle) => /^mnt_id:\s*(\d+)/m.exec(readFileSync(`/proc/self/fdinfo/${folder.fd}`, "utf8"))?.[1];

/** Removes everything it can and collects why the rest stayed. */
async function emptyFolder(folder: FileHandle, mount: string | undefined, depth: number, errors: unknown[]): Promise<void> {
  if (depth > MAX_DEPTH) { errors.push(new Error("its folders are nested too deep")); return; }
  // Package caches (Go modules) keep read-only folders, which refuse an unlink inside them.
  if (((await folder.stat()).mode & 0o700) !== 0o700) await folder.chmod(0o700);
  for (const name of await readdir(at(folder, ""), { encoding: "buffer" })) {
    try { await removeEntry(folder, name, mount, depth + 1, errors); } catch (error) { errors.push(error); }
  }
}

async function removeEntry(parent: FileHandle, name: Buffer | string, mount: string | undefined, depth: number, errors: unknown[]): Promise<void> {
  const path = at(parent, name);
  try {
    return await unlink(path);
  } catch (error) {
    if (gone(error)) return;
    if (codeOf(error) !== "EISDIR") throw error;
  }
  const child = await open(path, FOLDER), before = errors.length;
  try {
    if (mountOf(child) !== mount) throw mounted();
    await emptyFolder(child, mount, depth, errors);
  } finally { await child.close(); }
  if (errors.length === before) await rmdir(path);
}

async function removeThroughFolders(root: string, parts: string[], errors: unknown[]): Promise<void> {
  let folder = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const part of parts.slice(0, -1)) {
      let next: FileHandle;
      try { next = await open(at(folder, part), FOLDER); } catch (error) {
        if (gone(error)) return;
        throw ["ELOOP", "ENOTDIR"].includes(codeOf(error)) ? outside() : error;
      }
      await folder.close();
      folder = next;
    }
    await removeEntry(folder, parts.at(-1)!, mountOf(folder), 0, errors);
  } finally { await folder.close(); }
}

async function holdsMount(path: string, device: number): Promise<boolean> {
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory()) return false;
    if (stat.dev !== device) return true;
    for (const name of await readdir(path)) if (await holdsMount(join(path, name), device)) return true;
    return false;
  } catch (error) {
    // What this process may not list, the removal cannot empty either.
    if (gone(error) || ["EACCES", "EPERM"].includes(codeOf(error))) return false;
    throw error;
  }
}

/** The names from `root` down to `path`, which must be inside it. */
function partsUnder(root: string, path: string): string[] {
  const rel = relative(resolve(root), resolve(path));
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw outside();
  return rel.split(sep);
}

/** Moves `path`, which must be plainly under `root`, to `into` in one step; a link moves as a link. False when nothing is there. */
export function moveAside(root: string, path: string, into: string, platform: NodeJS.Platform = process.platform): boolean {
  const parts = partsUnder(root, path), target = join(resolve(root), ...parts);
  if (platform !== "linux") {
    try { lstatSync(target); } catch (error) { if (gone(error)) return false; throw error; }
    if (!plainlyUnder(resolve(root), target)) throw outside();
    renameSync(target, into);
    return true;
  }
  let folder = openSync(resolve(root), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const part of parts.slice(0, -1)) {
      const next = openSync(`/proc/self/fd/${folder}/${part}`, FOLDER);
      closeSync(folder);
      folder = next;
    }
    const from = `/proc/self/fd/${folder}/${parts.at(-1)!}`;
    try { renameSync(from, into); } catch (error) {
      if (codeOf(error) !== "EACCES") throw error;
      fchmodSync(folder, 0o700);
      try { renameSync(from, into); } catch (again) {
        if (codeOf(again) !== "EACCES") throw again;
        // A folder moves to another one only while it is writable itself.
        const own = openSync(from, FOLDER);
        try { fchmodSync(own, 0o700); } finally { closeSync(own); }
        renameSync(from, into);
      }
    }
    return true;
  } catch (error) {
    if (gone(error)) return false;
    throw ["ELOOP", "ENOTDIR"].includes(codeOf(error)) ? outside() : error;
  } finally { closeSync(folder); }
}

/** Removes `path`, which must be plainly under `root`: every folder between them a real folder. A link is removed, never
 * what it points at. Returns when nothing is left there; otherwise throws after it removed what it could. */
export async function removeTree(root: string, path: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const base = resolve(root), parts = partsUnder(root, path);
  if (platform === "linux") {
    const errors: unknown[] = [];
    await removeThroughFolders(base, parts, errors);
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, `${errors.length} entries stayed, the first: ${errors[0] instanceof Error ? errors[0].message : String(errors[0])}`);
    return;
  }
  const target = join(base, ...parts);
  try { await lstat(target); } catch (error) { if (gone(error)) return; throw error; }
  if (!plainlyUnder(base, target)) throw outside();
  if (await holdsMount(target, (await lstat(dirname(target))).dev)) throw mounted();
  await rm(target, { recursive: true, force: true });
}
