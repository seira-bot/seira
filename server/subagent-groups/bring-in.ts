// Writes a task's kept changes into the person's folder: all of them, or none.
// Security: a program in the folder can swap a name for a link at any moment. So every step goes down from the open folder,
// one name at a time without following a link, and works in the folder it has open (/proc/self/fd, Linux only: no other
// system has a box that a task may change files in).
import { createHash } from "node:crypto";
import { closeSync, constants, fchmodSync, fchownSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

import { covers, trimSlash } from "./change-paths.ts";

/** One version of a file. `id` is what git names its bytes by. */
export interface FileVersion { id: string; size: number; exec: boolean }
export interface FileChange { path: string; before: FileVersion | null; after: FileVersion | null }

export interface BringIn {
  /** Its real path. */
  folder: string;
  changes: readonly FileChange[];
  /** The kept bytes of the change at this place in `changes`. */
  source(index: number): string;
  /** An empty private folder for what is replaced, until all of it is. */
  undoDir: string;
  /** The approved paths. */
  writes: readonly string[];
  /** For names of files that are not in place yet. The same for each try, so that a next one removes what a crash left. */
  key: string;
  /** Asked last, right before the first file is replaced. */
  still(): boolean;
}

export type BringInResult = { ok: true } | { ok: false; reason: "stopped" } | { ok: false; reason: "conflict"; files: string[] };

const { O_RDONLY = 0, O_DIRECTORY = 0, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;
const FOLDER = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
const FILE = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";
/** A link is at the name or above it, or a file where a folder was. */
const inTheWay = (error: unknown) => ["ELOOP", "ENOTDIR"].includes(codeOf(error));
const inside = (folder: number, name: string) => `/proc/self/fd/${folder}/${name}`;
const split = (path: string) => { const parts = path.split("/"); return { above: parts.slice(0, -1), name: parts.at(-1)! }; };

/** Opens the folder at these names below `root`, or null when it is not there. With `made`, makes what is missing. */
function openFolder(root: number, names: readonly string[], made?: string[][]): number | null {
  let at = openSync(inside(root, "."), O_RDONLY | O_DIRECTORY);
  try {
    for (const [index, name] of names.entries()) {
      let next: number;
      try { next = openSync(inside(at, name), FOLDER); } catch (error) {
        if (codeOf(error) !== "ENOENT") throw error;
        if (!made) { closeSync(at); return null; }
        mkdirSync(inside(at, name));
        made.push(names.slice(0, index + 1));
        next = openSync(inside(at, name), FOLDER);
      }
      closeSync(at);
      at = next;
    }
    return at;
  } catch (error) { closeSync(at); throw error; }
}

function inFolder<T>(root: number, names: readonly string[], use: (folder: number) => T): T | undefined {
  const folder = openFolder(root, names);
  if (folder === null) return undefined;
  try { return use(folder); } finally { closeSync(folder); }
}

/** Every write, rename and change of rights moves one of these. */
const stampOf = (stat: BigIntStats | undefined) => stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : "absent";
const stampAt = (folder: number, name: string) => stampOf(lstatSync(inside(folder, name), { bigint: true, throwIfNoEntry: false }));

/** Copies all of `from`, and returns the id of its bytes. */
async function copyBytes(from: FileHandle, size: number, to: FileHandle): Promise<string> {
  const hash = createHash("sha1").update(`blob ${size}\0`), buffer = Buffer.allocUnsafe(256 * 1024);
  for (let left = size + 1; left > 0;) {
    const { bytesRead } = await from.read(buffer, 0, Math.min(buffer.length, left), null);
    if (!bytesRead) break;
    left -= bytesRead;
    hash.update(buffer.subarray(0, bytesRead));
    await to.writeFile(buffer.subarray(0, bytesRead));
  }
  return hash.digest("hex");
}

interface Found { version: FileVersion | null; stamp: string; mode: number; uid: number; gid: number }

/** The file at `path` as it is now, copied to `saved`, or null when it is no version that `sizes` allows. */
async function look(root: number, path: string, sizes: readonly number[], saved: string): Promise<Found | null> {
  const absent: Found = { version: null, stamp: "absent", mode: 0, uid: 0, gid: 0 };
  const { above, name } = split(path);
  let file: FileHandle;
  try {
    const folder = openFolder(root, above);
    if (folder === null) return absent;
    try { file = await open(inside(folder, name), FILE); } finally { closeSync(folder); }
  } catch (error) {
    if (codeOf(error) === "ENOENT") return absent;
    if (inTheWay(error) || ["EACCES", "EPERM"].includes(codeOf(error))) return null;
    throw error;
  }
  try {
    const stat = await file.stat({ bigint: true }), size = Number(stat.size), mode = Number(stat.mode);
    if (!stat.isFile() || !sizes.includes(size)) return null;
    const copy = await open(saved, "wx", 0o600);
    try {
      return { version: { id: await copyBytes(file, size, copy), size, exec: (mode & 0o100) !== 0 }, stamp: stampOf(stat), mode: mode & 0o777, uid: Number(stat.uid), gid: Number(stat.gid) };
    } finally { await copy.close(); }
  } finally { await file.close(); }
}

const same = (one: FileVersion | null, other: FileVersion | null) => one?.id === other?.id && one?.size === other?.size && one?.exec === other?.exec;

/** The rights the person gave the file stay, but for whether it can be run when the task changed that. */
function rights({ before, after }: FileChange, mode: number): number {
  if (after!.exec === before!.exec) return mode;
  return after!.exec ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;
}

function keepOwner(file: number, { uid, gid }: Found): void {
  // Only an administrator can give a file away.
  try { fchownSync(file, uid, gid); } catch (error) { if (codeOf(error) !== "EPERM") throw error; }
}

export async function bringIn({ folder, changes, source, undoDir, writes, key, still }: BringIn): Promise<BringInResult> {
  const root = openSync(folder, FOLDER);
  const made: string[][] = [];
  const steps: Array<{ change: FileChange; found: Found; from: string; saved: string; temp: string; now?: string }> = [];

  async function stage({ change, found, temp, from }: (typeof steps)[number]): Promise<void> {
    const above = openFolder(root, split(change.path).above, made)!;
    try {
      try { unlinkSync(inside(above, temp)); } catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
      const kept = await open(from, FILE);
      try {
        const file = await open(inside(above, temp), "wx", found.version ? 0o600 : change.after!.exec ? 0o777 : 0o666);
        try {
          if (await copyBytes(kept, change.after!.size, file) !== change.after!.id) throw new Error("a kept file is damaged");
          if (found.version) { keepOwner(file.fd, found); await file.chmod(rights(change, found.mode)); }
          await file.datasync();
        } finally { await file.close(); }
      } finally { await kept.close(); }
    } finally { closeSync(above); }
  }

  /** Returns false when the file is no longer the one that was looked at. */
  function replace(step: (typeof steps)[number]): boolean {
    const { above, name } = split(step.change.path);
    try {
      return inFolder(root, above, (at) => {
        if (stampAt(at, name) !== step.found.stamp) return false;
        if (step.change.after) renameSync(inside(at, step.temp), inside(at, name));
        else unlinkSync(inside(at, name));
        step.now = stampAt(at, name);
        return true;
      }) ?? false;
    } catch (error) { if (inTheWay(error)) return false; throw error; }
  }

  function putBack({ change, found, saved, temp, now }: (typeof steps)[number]): void {
    const { above, name } = split(change.path);
    inFolder(root, above, (at) => {
      if (stampAt(at, name) !== now) throw new Error("it changed again");
      if (!found.version) return unlinkSync(inside(at, name));
      const file = openSync(inside(at, temp), "wx", 0o600);
      try {
        writeFileSync(file, readFileSync(saved));
        keepOwner(file, found);
        fchmodSync(file, found.mode);
      } finally { closeSync(file); }
      renameSync(inside(at, temp), inside(at, name));
    });
  }

  function replaceAll(): BringInResult {
    const done: typeof steps = [];
    let conflict: string | undefined, failure: unknown;
    try {
      for (const step of steps) {
        if (!replace(step)) { conflict = step.change.path; break; }
        done.push(step);
      }
    } catch (error) { failure = error; }
    if (conflict === undefined && failure === undefined) return { ok: true };
    const left: string[] = [];
    for (const step of done.reverse()) try { putBack(step); } catch { left.push(step.change.path); }
    if (left.length) throw new Error(`${left.length} files were changed and could not be put back`, { cause: failure });
    if (conflict === undefined) throw failure;
    return { ok: false, reason: "conflict", files: [conflict] };
  }

  /** Git keeps no empty folder, so one that the task emptied goes too. */
  function removeEmptied(): void {
    for (const { change } of steps) {
      if (change.after) continue;
      for (let names = split(change.path).above; names.length; names = names.slice(0, -1)) {
        if (!writes.some((write) => covers(trimSlash(write), names.join("/")))) break;
        try { inFolder(root, names.slice(0, -1), (at) => rmdirSync(inside(at, names.at(-1)!))); } catch { break; }
      }
    }
  }

  let brought = false;
  try {
    // A folder above it can have become a link.
    if (realpathSync(`/proc/self/fd/${root}`) !== folder) return { ok: false, reason: "conflict", files: changes.map(({ path }) => path) };
    const conflicts: string[] = [];
    for (const [index, change] of changes.entries()) {
      const saved = `${undoDir}/${index}`, sizes = [change.before, change.after].flatMap((version) => version?.size ?? []);
      const found = await look(root, change.path, sizes, saved);
      // One that is as the task left it was brought in already, before a crash.
      if (found && same(found.version, change.after)) continue;
      if (!found || !same(found.version, change.before)) conflicts.push(change.path);
      else steps.push({ change, found, from: source(index), saved, temp: `.seira-${key}-${index}.tmp` });
    }
    if (conflicts.length) return { ok: false, reason: "conflict", files: conflicts };
    for (const step of steps) {
      if (!step.change.after) continue;
      try { await stage(step); } catch (error) {
        if (!inTheWay(error)) throw error;
        return { ok: false, reason: "conflict", files: [step.change.path] };
      }
    }
    if (!still()) return { ok: false, reason: "stopped" };
    const result = replaceAll();
    brought = result.ok;
    if (brought) removeEmptied();
    return result;
  } finally {
    if (!brought) {
      for (const { change, temp } of steps) try { inFolder(root, split(change.path).above, (at) => unlinkSync(inside(at, temp))); } catch { /* it was never made */ }
      for (const names of made.reverse()) try { inFolder(root, names.slice(0, -1), (at) => rmdirSync(inside(at, names.at(-1)!))); } catch { /* someone uses it already */ }
    }
    closeSync(root);
  }
}
