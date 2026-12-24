// Writes a task's kept changes into the person's folder: all of them, or none.
// Security: a program in the folder can swap a name for a link at any moment. So every step goes down from the open folder,
// one name at a time without following a link, and works in the folder it has open (/proc/self/fd, Linux only: no other
// system has a box that a task may change files in).
import { createHash } from "node:crypto";
import { closeSync, constants, fchownSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, type BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { syncFolder, writeFileDurably } from "../atomic.ts";
import { covers, trimSlash } from "./change-paths.ts";

/** One version of a file. `id` is what git names its bytes by. */
export const fileVersion = z.object({ id: z.string().regex(/^[0-9a-f]{40}$/), size: z.number().int().nonnegative(), exec: z.boolean() }).strict();
export type FileVersion = z.infer<typeof fileVersion>;
export interface FileChange { path: string; before: FileVersion | null; after: FileVersion | null }

export interface BringIn {
  /** Its real path. */
  folder: string;
  changes: readonly FileChange[];
  /** The kept bytes of the change at this place in `changes`. */
  source(index: number): string;
  /** An empty private folder for what is replaced. Unless nothing is left changed, it says afterwards what was done:
   * see `standOf` and `undo`. */
  undoDir: string;
  /** The approved paths. */
  writes: readonly string[];
  /** For names of files that are not in place yet. The same for each try, so that a next one removes what a crash left. */
  key: string;
  /** Asked last, right before the first file is replaced. */
  still(): boolean;
}

/** "partly": the named files could not be put back after a conflict or an error. */
export type BringInResult = { ok: true } | { ok: false; reason: "stopped" } | { ok: false; reason: "conflict"; files: string[] } | { ok: false; reason: "partly"; files: string[]; cause?: unknown };

/** What a try is about to do, on disk before any file is replaced or made next to one. */
const JOURNAL = "journal.json", BROUGHT = "brought";
const journalSchema = z.object({
  version: z.literal(1),
  folder: z.string(),
  steps: z.array(z.object({
    path: z.string(), before: fileVersion.nullable(), after: fileVersion.nullable(),
    /** The name of the person's version in the undo folder. */
    saved: z.string().regex(/^\d+$/), temp: z.string().regex(/^\.seira-[\w-]+\.tmp$/),
    mode: z.number().int().min(0).max(0o777), uid: z.number().int().nonnegative(), gid: z.number().int().nonnegative(),
  }).strict()),
  /** Folders that were not there. */
  made: z.array(z.string()),
}).strict();
type Journal = z.infer<typeof journalSchema>;
type Step = Journal["steps"][number];

const { O_RDONLY = 0, O_DIRECTORY = 0, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;
const FOLDER = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
const FILE = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";
/** A link is at the name or above it, or a file where a folder was. */
const inTheWay = (error: unknown) => ["ELOOP", "ENOTDIR"].includes(codeOf(error));
const inside = (folder: number, name: string) => `/proc/self/fd/${folder}/${name}`;
const split = (path: string) => { const parts = path.split("/"); return { above: parts.slice(0, -1), name: parts.at(-1)! }; };

/** Opens the folder at these names below `root`, or null when it is not there and `make` is not set. */
function openFolder(root: number, names: readonly string[], make = false): number | null {
  let at = openSync(inside(root, "."), O_RDONLY | O_DIRECTORY);
  try {
    for (const name of names) {
      let next: number;
      try { next = openSync(inside(at, name), FOLDER); } catch (error) {
        if (codeOf(error) !== "ENOENT") throw error;
        if (!make) { closeSync(at); return null; }
        mkdirSync(inside(at, name));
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
async function copyBytes(from: FileHandle, size: number, to: FileHandle | null): Promise<string> {
  const hash = createHash("sha1").update(`blob ${size}\0`), buffer = Buffer.allocUnsafe(256 * 1024);
  for (let left = size + 1; left > 0;) {
    const { bytesRead } = await from.read(buffer, 0, Math.min(buffer.length, left), null);
    if (!bytesRead) break;
    left -= bytesRead;
    hash.update(buffer.subarray(0, bytesRead));
    await to?.writeFile(buffer.subarray(0, bytesRead));
  }
  return hash.digest("hex");
}

interface Found { version: FileVersion | null; stamp: string; mode: number; uid: number; gid: number }

/** The file at `path` as it is now, also copied to `saved`, or null when it is neither version of `change`. */
async function look(root: number, { path, before, after }: FileChange, saved?: string): Promise<Found | null> {
  const absent: Found = { version: null, stamp: stampOf(undefined), mode: 0, uid: 0, gid: 0 };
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
    if (!stat.isFile() || ![before?.size, after?.size].includes(size)) return null;
    const copy = saved === undefined ? null : await open(saved, "wx", 0o600);
    try {
      const id = await copyBytes(file, size, copy);
      await copy?.datasync();
      return { version: { id, size, exec: (mode & 0o100) !== 0 }, stamp: stampOf(stat), mode: mode & 0o777, uid: Number(stat.uid), gid: Number(stat.gid) };
    } finally { await copy?.close(); }
  } finally { await file.close(); }
}

const same = (one: FileVersion | null, other: FileVersion | null) => one?.id === other?.id && one?.size === other?.size && one?.exec === other?.exec;

/** The rights the person gave the file stay, but for whether it can be run when the task changed that. */
function rights({ before, after, mode }: Step): number {
  if (after!.exec === before!.exec) return mode;
  return after!.exec ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;
}

function keepOwner(file: number, { uid, gid }: Step): void {
  // Only an administrator can give a file away.
  try { fchownSync(file, uid, gid); } catch (error) { if (codeOf(error) !== "EPERM") throw error; }
}

/** Makes the file that `step` puts in place, next to where it goes. `was` is what it replaces. */
async function stage(root: number, { path, temp }: Step, from: string, version: FileVersion, was: { step: Step; mode: number } | null): Promise<void> {
  const above = openFolder(root, split(path).above, true)!;
  try {
    try { unlinkSync(inside(above, temp)); } catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
    const kept = await open(from, FILE);
    try {
      const file = await open(inside(above, temp), "wx", was ? 0o600 : version.exec ? 0o777 : 0o666);
      try {
        if (await copyBytes(kept, version.size, file) !== version.id) throw new Error("a kept file is damaged");
        if (was) { keepOwner(file.fd, was.step); await file.chmod(was.mode); }
        await file.datasync();
      } finally { await file.close(); }
    } finally { await kept.close(); }
  } finally { closeSync(above); }
}

/** Puts the made file at an unused name, or returns false when the name is taken. */
function place(temp: string, name: string): boolean {
  try { linkSync(temp, name); } catch (error) {
    if (codeOf(error) === "EEXIST") return false;
    // Not every file system has a second name for a file.
    renameSync(temp, name);
    return true;
  }
  try { unlinkSync(temp); } catch { /* `tidy` tries it again */ }
  return true;
}

/** Returns false when the file is no longer the one with `stamp`. */
function replace(root: number, { path, temp }: Step, stamp: string, gone: boolean): boolean {
  const { above, name } = split(path);
  try {
    return inFolder(root, above, (at) => {
      if (stampAt(at, name) !== stamp) return false;
      if (gone) unlinkSync(inside(at, name));
      else if (stamp === stampOf(undefined)) return place(inside(at, temp), inside(at, name));
      else renameSync(inside(at, temp), inside(at, name));
      return true;
    }) ?? false;
  } catch (error) { if (inTheWay(error)) return false; throw error; }
}

/** What `putBack` left: files that are not as the task wrote them any more, and files that it could not write. */
interface Left { newer: Step[]; failed: Step[] }

/** Puts the person's versions back, but only over what the task wrote. */
async function putBack(root: number, steps: readonly Step[], undoDir: string): Promise<Left> {
  const left: Left = { newer: [], failed: [] };
  for (const step of steps.toReversed()) {
    try {
      const found = await look(root, step);
      if (found && same(found.version, step.before)) continue;
      if (!found || !same(found.version, step.after)) { left.newer.push(step); continue; }
      if (step.before) await stage(root, step, join(undoDir, step.saved), step.before, { step, mode: step.mode });
      if (!replace(root, step, found.stamp, !step.before)) left.newer.push(step);
    } catch { left.failed.push(step); }
  }
  return left;
}

/** Removes the files that never got into place, and the folders that were made for them. */
function tidy(root: number, { steps, made }: Pick<Journal, "steps" | "made">): void {
  for (const { path, temp } of steps) try { inFolder(root, split(path).above, (at) => unlinkSync(inside(at, temp))); } catch { /* it was never made */ }
  for (const names of made.map((path) => path.split("/")).sort((one, other) => other.length - one.length)) try { inFolder(root, names.slice(0, -1), (at) => rmdirSync(inside(at, names.at(-1)!))); } catch { /* someone uses it already */ }
}

const isThere = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
/** What the last try left: all files were brought in, or it may have replaced some of them. Null: it changed nothing. */
export function standOf(undoDir: string): "brought" | "cut" | null {
  return isThere(join(undoDir, BROUGHT)) ? "brought" : isThere(join(undoDir, JOURNAL)) ? "cut" : null;
}

/** Undoes a try that was cut. `isFolder` says whether the folder is still the one it was, and `may` whether a path may be
 * written. Each file that is left comes with the name of the person's version in the undo folder, if there was one. */
export async function undo(undoDir: string, isFolder: (folder: string) => boolean, may: (path: string) => boolean): Promise<Record<"newer" | "failed", Array<{ path: string; saved?: string }>>> {
  const journal = journalSchema.parse(JSON.parse(readFileSync(join(undoDir, JOURNAL), "utf8")));
  const named = (steps: readonly Step[]) => steps.map(({ path, before, saved }) => ({ path, ...(before ? { saved } : {}) }));
  if (!isFolder(journal.folder) || ![...journal.steps.map(({ path }) => path), ...journal.made].every(may)) return { newer: [], failed: named(journal.steps) };
  const root = openSync(journal.folder, FOLDER);
  try {
    if (realpathSync(`/proc/self/fd/${root}`) !== journal.folder) return { newer: [], failed: named(journal.steps) };
    const { newer, failed } = await putBack(root, journal.steps, undoDir);
    tidy(root, journal);
    return { newer: named(newer), failed: named(failed) };
  } finally { closeSync(root); }
}

export async function bringIn({ folder, changes, source, undoDir, writes, key, still }: BringIn): Promise<BringInResult> {
  const root = openSync(folder, FOLDER);
  const steps: Array<Step & { from: string; stamp: string }> = [], touched: Step[] = [];

  async function attempt(): Promise<BringInResult> {
    for (const step of steps) {
      if (!step.after) continue;
      try { await stage(root, step, step.from, step.after, step.before && { step, mode: rights(step) }); } catch (error) {
        if (!inTheWay(error)) throw error;
        return { ok: false, reason: "conflict", files: [step.path] };
      }
    }
    if (!still()) return { ok: false, reason: "stopped" };
    // Nothing is awaited from here on, so nothing else in Seira comes between two files.
    for (const step of steps) {
      touched.push(step);
      if (replace(root, step, step.stamp, !step.after)) continue;
      touched.pop();
      return { ok: false, reason: "conflict", files: [step.path] };
    }
    writeFileDurably(join(undoDir, BROUGHT), "", { mode: 0o600 });
    return { ok: true };
  }

  /** Git keeps no empty folder, so one that the task emptied goes too. */
  function removeEmptied(): void {
    for (const { path, after } of steps) {
      if (after) continue;
      for (let names = split(path).above; names.length; names = names.slice(0, -1)) {
        if (!writes.some((write) => covers(trimSlash(write), names.join("/")))) break;
        try { inFolder(root, names.slice(0, -1), (at) => rmdirSync(inside(at, names.at(-1)!))); } catch { break; }
      }
    }
  }

  try {
    // A folder above it can have become a link.
    if (realpathSync(`/proc/self/fd/${root}`) !== folder) return { ok: false, reason: "conflict", files: changes.map(({ path }) => path) };
    const conflicts: string[] = [], made = new Set<string>();
    for (const [index, change] of changes.entries()) {
      const saved = String(index), found = await look(root, change, join(undoDir, saved));
      // The person made the same change.
      if (found && same(found.version, change.after)) continue;
      if (!found || !same(found.version, change.before)) { conflicts.push(change.path); continue; }
      const { stamp, mode, uid, gid } = found, { above } = split(change.path);
      steps.push({ ...change, saved, temp: `.seira-${key}-${index}.tmp`, mode, uid, gid, from: source(index), stamp });
      for (let depth = above.length; depth > 0 && inFolder(root, above.slice(0, depth), () => true) === undefined; depth -= 1) made.add(above.slice(0, depth).join("/"));
    }
    if (conflicts.length) return { ok: false, reason: "conflict", files: conflicts };
    const journal: Journal = { version: 1, folder, steps: steps.map(({ from: _from, stamp: _stamp, ...step }) => step), made: [...made] };
    writeFileDurably(join(undoDir, JOURNAL), JSON.stringify(journal), { mode: 0o600 });
    syncFolder(join(undoDir, ".."));

    let result: BringInResult | undefined, failure: unknown;
    try { result = await attempt(); } catch (error) { failure = error; }
    if (result?.ok) { tidy(root, { steps, made: [] }); removeEmptied(); return result; }
    rmSync(join(undoDir, BROUGHT), { force: true });
    const { newer, failed } = await putBack(root, touched, undoDir), left = [...newer, ...failed];
    tidy(root, journal);
    if (left.length) return { ok: false, reason: "partly", files: left.map(({ path }) => path), cause: failure };
    rmSync(join(undoDir, JOURNAL));
    if (!result) throw failure;
    return result;
  } finally { closeSync(root); }
}
