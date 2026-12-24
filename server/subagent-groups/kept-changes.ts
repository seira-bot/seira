// What a task changed in its copy of the person's folder, kept until the person brings it into the folder or discards it.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import { refusalReason } from "../checkpoints.ts";
import { bringIn, fileVersion, standOf, undo, type BringInResult, type FileChange, type FileVersion } from "./bring-in.ts";
import { blockedPath, covers, inScope, type BlockedPath } from "./change-paths.ts";

export interface KeptLimits {
  /** Files that one task changed. */
  files: number;
  /** Of one task's changed files, as they were and as they are now. */
  bytes: number;
  /** Of everything kept on this server. */
  total: number;
}
export const DEFAULT_KEPT_LIMITS: KeptLimits = { files: 1_000, bytes: 100 * 1024 ** 2, total: 1024 ** 3 };

const version = fileVersion.nullable();
const manifestSchema = z.object({
  version: z.literal(1),
  /** The real path of the folder that was copied. */
  folder: z.string(),
  bytes: z.number().int().nonnegative(),
  changes: z.array(z.object({ path: z.string(), before: version, after: version }).strict()),
  /** Paths that the task changed too, and that are never brought in. */
  blocked: z.array(z.object({ path: z.string(), change: z.enum(["added", "changed", "removed"]), reason: z.enum(["link", "git", "engine", "name", "replaced"]) }).strict()),
}).strict();
type Manifest = z.infer<typeof manifestSchema>;

/** What the results of a task leave behind: its changes wait for the person, there were too many of them, the changes of
 * others took all the room, or it made nothing but what git ignores. */
export interface TaskChanges { state: "kept" | "not_kept" | "no_room" | "ignored"; files: number; /** Files and folders that git ignores, which are not among `files` but in the last state. */ ignored?: number }

export interface KeptChange { path: string; change: "added" | "changed" | "removed"; blocked?: BlockedPath; /** The task made it a program. */ runs?: true }

/** A changed path with git's mode and id of both versions. A mode of zeros: not there. */
export interface RawChange { path: string; modes: [before: string, after: string]; ids: [before: string, after: string] }

export type Undone = (groupId: string, taskId: string, left: string[]) => void;
/** `left`: files that stay as they are. `failed`: files that can't be put back now. */
export interface PutBack { left: string[]; failed: string[]; cause?: unknown }

export type BringResult = BringInResult | { ok: false; reason: "gone" | "folder_changed" };

const ABSENT = "000000", PLAIN = ["100644", "100755"];
/** Below the store: the person's own versions that could not be put back. Nothing in Seira removes them. */
const SAVED = "saved";
const kindOf = (before: unknown, after: unknown): KeptChange["change"] => (!before ? "added" : after ? "changed" : "removed");

export interface KeptChangesOptions {
  storeDir: string;
  /** The folder of a group in the store. */
  storeOf(groupId: string): string;
  removeTree(path: string): void;
  limits?: Partial<KeptLimits>;
}

export function createKeptChanges({ storeDir, storeOf, removeTree, ...options }: KeptChangesOptions) {
  const limits = { ...DEFAULT_KEPT_LIMITS, ...options.limits };
  const folderOf = (groupId: string) => join(storeOf(groupId), "kept");
  const placeOf = (groupId: string, taskId: string) => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) throw new Error(`not an id: ${JSON.stringify(taskId)}`);
    return join(folderOf(groupId), taskId);
  };
  const names = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };

  /** Null when it is not there or no list. Throws when it can't be read now. */
  function readAt(place: string): Manifest | null {
    let text: string;
    try { text = readFileSync(join(place, "manifest.json"), "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try { return manifestSchema.parse(JSON.parse(text)); } catch { return null; }
  }
  const bytesAt = (place: string) => { try { return readAt(place)?.bytes ?? 0; } catch { return 0; } };
  const total = () => names(storeDir).flatMap((group) => names(join(storeDir, group, "kept")).map((task) => bytesAt(join(storeDir, group, "kept", task)))).reduce((sum, bytes) => sum + bytes, 0);
  /** Whether the folder is there, may be written, and has this real path. */
  const isStill = (folder: string, real: string) => { try { return !refusalReason(folder) && realpathSync(folder) === real; } catch { return false; } };

  /** Undoes a try that was cut, so that nothing of it is left but the files in `left`: they are not as the task wrote
   * them any more, and the person's versions from before are in `saved`. When some can't be written now it says so and
   * can be asked again, or with `last` keeps the person's versions of those too. */
  async function putBack(place: string, last: boolean): Promise<PutBack> {
    const undoDir = join(place, "undo");
    if (standOf(undoDir) !== "cut") return { left: [], failed: [] };
    let undone: Awaited<ReturnType<typeof undo>>;
    try { undone = await undo(undoDir, (folder) => isStill(folder, folder), (path) => blockedPath(path) === null); } catch (cause) {
      if (last) throw cause;
      // Which of them were replaced is not known, so each may be.
      return { left: [], failed: readAt(place)?.changes.map(({ path }) => path) ?? [], cause };
    }
    const { newer, failed } = undone;
    if (failed.length && !last) return { left: [], failed: failed.map(({ path }) => path) };
    const left = [...newer, ...failed];
    // One that is not there was moved by a try that was cut here.
    const moving = left.flatMap(({ path, saved }) => (saved && lstatSync(join(undoDir, saved), { throwIfNoEntry: false }) ? [{ from: join(undoDir, saved), to: blockedPath(path) === null ? path : saved }] : []));
    if (moving.length) {
      const name = join(storeDir, SAVED, `${basename(dirname(dirname(place)))}-${basename(place)}`);
      let folder = name;
      for (let next = 2; moving.some(({ to }) => lstatSync(join(folder, to), { throwIfNoEntry: false })); next += 1) folder = `${name}-${next}`;
      for (const { from, to } of moving) {
        mkdirSync(dirname(join(folder, to)), { recursive: true, mode: 0o700 });
        renameSync(from, join(folder, to));
      }
    }
    removeTree(undoDir);
    return { left: left.map(({ path }) => path), failed: [] };
  }

  /** Security invariant: every removal goes through here, so the only copy of the person's own version of a file never
   * goes with it. */
  async function remove(place: string): Promise<string[]> {
    const { left } = await putBack(place, true);
    removeTree(place);
    return left;
  }
  const drop = (groupId: string, taskId: string) => remove(placeOf(groupId, taskId));

  return {
    /** Keeps what a task changed. `sizes` gives the size of each version, and `write` puts the bytes of the ids into the
     * folder, each under its place in the list. Returns undefined when the task changed nothing. */
    async keep(groupId: string, taskId: string, folder: string, raw: readonly RawChange[], ignored: number, git: { sizes(ids: string[]): Promise<number[]>; write(dir: string, ids: ReadonlyArray<readonly [name: string, id: string]>): Promise<void> }): Promise<TaskChanges | undefined> {
      await drop(groupId, taskId);
      if (!raw.length) return ignored ? { state: "ignored", files: ignored } : undefined;
      const files = raw.length, more = ignored ? { ignored } : {};
      const changes: FileChange[] = [], blocked: Manifest["blocked"] = [];
      if (raw.length > limits.files) return { state: "not_kept", files, ...more };
      const known = raw.flatMap(({ modes, ids }) => ids.filter((_id, side) => PLAIN.includes(modes[side]!)));
      const sizeOf = new Map((await git.sizes(known)).map((size, index) => [known[index]!, size]));
      for (const { path, modes, ids } of raw) {
        const versionAt = (side: 0 | 1): FileVersion | null => modes[side] === ABSENT ? null : { id: ids[side], size: sizeOf.get(ids[side]) ?? 0, exec: modes[side] === "100755" };
        const reason = modes.some((mode) => mode !== ABSENT && !PLAIN.includes(mode)) ? "link"
          : blockedPath(path) ?? (raw.some((other) => other.path !== path && (covers(other.path, path) || covers(path, other.path))) ? "replaced" : null);
        const before = versionAt(0), after = versionAt(1);
        if (reason) blocked.push({ path, change: kindOf(before, after), reason });
        else changes.push({ path, before, after });
      }
      const bytes = changes.reduce((sum, { before, after }) => sum + (before?.size ?? 0) + (after?.size ?? 0), 0);
      if (bytes > limits.bytes) return { state: "not_kept", files, ...more };
      const place = placeOf(groupId, taskId), keptFiles = join(place, "files");
      mkdirSync(keptFiles, { recursive: true, mode: 0o700 });
      try {
        await git.write(keptFiles, changes.flatMap(({ after }, index) => (after ? [[String(index), after.id] as const] : [])));
        // Nothing is awaited between the sum and the manifest that adds to it, so two groups can't share the same room.
        if (total() + bytes > limits.total) { removeTree(place); return { state: "no_room", files, ...more }; }
        writeFileAtomic(join(place, "manifest.json"), JSON.stringify({ version: 1, folder, bytes, changes, blocked } satisfies Manifest), { mode: 0o600 });
      } catch (error) { removeTree(place); throw error; }
      return { state: "kept", files, ...more };
    },

    /** The changed paths, by name, or null when they are not kept any more. Throws when the list can't be read now. */
    list(groupId: string, taskId: string): KeptChange[] | null {
      const manifest = readAt(placeOf(groupId, taskId));
      return manifest && [
        ...manifest.changes.map(({ path, before, after }): KeptChange => ({ path, change: kindOf(before, after), ...(after?.exec && !before?.exec ? { runs: true } : {}) })),
        ...manifest.blocked.map(({ path, change, reason }): KeptChange => ({ path, change, blocked: reason })),
      ].sort((one, other) => (one.path < other.path ? -1 : 1));
    },

    /** Security invariant: `task` has the paths that the person approved, and each path is checked against them and the
     * rules again here, whatever the kept list says. */
    async bring(groupId: string, task: { id: string; writes: readonly string[] }, folder: string, still: () => boolean): Promise<BringResult> {
      const place = placeOf(groupId, task.id), manifest = readAt(place);
      if (!manifest) return { ok: false, reason: "gone" };
      const undoDir = join(place, "undo"), stand = standOf(undoDir);
      if (stand === "brought") return { ok: true };
      if (stand === "cut") throw new Error("an earlier try is not undone");
      if (!isStill(folder, manifest.folder)) return { ok: false, reason: "folder_changed" };
      const refused = manifest.changes.filter(({ path }) => blockedPath(path) !== null || !inScope(task, path));
      if (refused.length) throw new Error(`${refused.length} kept paths of ${task.id} may not be written`);
      removeTree(undoDir);
      mkdirSync(undoDir, { mode: 0o700 });
      try {
        return await bringIn({ folder: manifest.folder, changes: manifest.changes, source: (index) => join(place, "files", String(index)), undoDir, writes: task.writes, key: `${groupId}-${task.id}`, still });
      } finally { if (standOf(undoDir) === null) removeTree(undoDir); }
    },

    /** What the last try to bring them in left behind. */
    standOf: (groupId: string, taskId: string) => standOf(join(placeOf(groupId, taskId), "undo")),
    putBack: (groupId: string, taskId: string) => putBack(placeOf(groupId, taskId), false),
    /** Returns the files that an earlier try changed and that could not be put back. */
    drop,

    /** Leaves of a group that is over only what these tasks changed. `undone` hears of each cut try that it undid. */
    async trim(groupId: string, taskIds: readonly string[], undone?: Undone): Promise<void> {
      const store = storeOf(groupId);
      if (!lstatSync(store, { throwIfNoEntry: false })?.isDirectory()) return removeTree(store);
      for (const name of readdirSync(store)) if (name !== "kept") removeTree(join(store, name));
      const tasks = existsSync(folderOf(groupId)) ? readdirSync(folderOf(groupId)) : [], over = tasks.filter((taskId) => !taskIds.includes(taskId));
      for (const taskId of over) {
        const place = join(folderOf(groupId), taskId), cut = standOf(join(place, "undo")) === "cut", left = await remove(place);
        if (cut) undone?.(groupId, taskId, left);
      }
      if (over.length === tasks.length) removeTree(store);
    },
  };
}
