// What a task changed in its copy of the person's folder, kept until the person brings it into the folder or discards it.
import { mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import { refusalReason } from "../checkpoints.ts";
import { bringIn, type BringInResult, type FileChange, type FileVersion } from "./bring-in.ts";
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

const version = z.object({ id: z.string().regex(/^[0-9a-f]{40}$/), size: z.number().int().nonnegative(), exec: z.boolean() }).strict().nullable();
const manifestSchema = z.object({
  version: z.literal(1),
  /** The real path of the folder that was copied. */
  folder: z.string(),
  bytes: z.number().int().nonnegative(),
  changes: z.array(z.object({ path: z.string(), before: version, after: version }).strict()),
  /** Paths that the task changed too, and that are never brought in. */
  blocked: z.array(z.object({ path: z.string(), change: z.enum(["added", "changed", "removed"]), reason: z.enum(["link", "git", "name", "replaced"]) }).strict()),
}).strict();
type Manifest = z.infer<typeof manifestSchema>;

/** What the results of a task leave behind: its changes wait for the person, or there were too many of them. */
export interface TaskChanges { state: "kept" | "not_kept"; files: number }

export interface KeptChange { path: string; change: "added" | "changed" | "removed"; blocked?: BlockedPath }

/** A changed path with git's mode and id of both versions. A mode of zeros: not there. */
export interface RawChange { path: string; modes: [before: string, after: string]; ids: [before: string, after: string] }

export type BringResult = BringInResult | { ok: false; reason: "gone" | "folder_changed" };

const ABSENT = "000000", PLAIN = ["100644", "100755"];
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

  function readAt(place: string): Manifest | null {
    try {
      const parsed = manifestSchema.safeParse(JSON.parse(readFileSync(join(place, "manifest.json"), "utf8")));
      return parsed.success ? parsed.data : null;
    } catch { return null; }
  }
  const total = () => names(storeDir).flatMap((group) => names(join(storeDir, group, "kept")).map((task) => readAt(join(storeDir, group, "kept", task))?.bytes ?? 0)).reduce((sum, bytes) => sum + bytes, 0);

  const drop = (groupId: string, taskId: string): void => removeTree(placeOf(groupId, taskId));

  return {
    /** Keeps what a task changed. `sizes` gives the size of each version, and `write` puts the bytes of the ids into the
     * folder, each under its place in the list. Returns undefined when the task changed nothing. */
    async keep(groupId: string, taskId: string, folder: string, raw: readonly RawChange[], git: { sizes(ids: string[]): Promise<number[]>; write(dir: string, ids: ReadonlyArray<readonly [name: string, id: string]>): Promise<void> }): Promise<TaskChanges | undefined> {
      drop(groupId, taskId);
      if (!raw.length) return undefined;
      const changes: FileChange[] = [], blocked: Manifest["blocked"] = [];
      if (raw.length > limits.files) return { state: "not_kept", files: raw.length };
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
      if (bytes > limits.bytes) return { state: "not_kept", files: raw.length };
      const place = placeOf(groupId, taskId), files = join(place, "files");
      mkdirSync(files, { recursive: true, mode: 0o700 });
      try {
        await git.write(files, changes.flatMap(({ after }, index) => (after ? [[String(index), after.id] as const] : [])));
        // Nothing is awaited between the sum and the manifest that adds to it, so two groups can't share the same room.
        if (total() + bytes > limits.total) { drop(groupId, taskId); return { state: "not_kept", files: raw.length }; }
        writeFileAtomic(join(place, "manifest.json"), JSON.stringify({ version: 1, folder, bytes, changes, blocked } satisfies Manifest), { mode: 0o600 });
      } catch (error) { drop(groupId, taskId); throw error; }
      return { state: "kept", files: raw.length };
    },

    /** The changed paths, by name, or null when they are not kept any more. */
    list(groupId: string, taskId: string): KeptChange[] | null {
      const manifest = readAt(placeOf(groupId, taskId));
      return manifest && [
        ...manifest.changes.map(({ path, before, after }): KeptChange => ({ path, change: kindOf(before, after) })),
        ...manifest.blocked.map(({ path, change, reason }): KeptChange => ({ path, change, blocked: reason })),
      ].sort((one, other) => (one.path < other.path ? -1 : 1));
    },

    /** Security invariant: `task` has the paths that the person approved, and each path is checked against them and the
     * rules again here, whatever the kept list says. */
    async bring(groupId: string, task: { id: string; writes: readonly string[] }, folder: string, still: () => boolean): Promise<BringResult> {
      const place = placeOf(groupId, task.id), manifest = readAt(place);
      if (!manifest) return { ok: false, reason: "gone" };
      let real: string | null = null;
      try { real = refusalReason(folder) ? null : realpathSync(folder); } catch { /* it is gone */ }
      if (real === null || real !== manifest.folder) return { ok: false, reason: "folder_changed" };
      const refused = manifest.changes.filter(({ path }) => blockedPath(path) !== null || !inScope(task, path));
      if (refused.length) throw new Error(`${refused.length} kept paths of ${task.id} may not be written`);
      const undoDir = join(place, "undo");
      removeTree(undoDir);
      mkdirSync(undoDir, { mode: 0o700 });
      try {
        return await bringIn({ folder: real, changes: manifest.changes, source: (index) => join(place, "files", String(index)), undoDir, writes: task.writes, key: `${groupId}-${task.id}`, still });
      } finally { removeTree(undoDir); }
    },

    drop,

    /** Leaves of a group that is over only what these tasks changed. */
    trim(groupId: string, taskIds: readonly string[]): void {
      const store = storeOf(groupId);
      for (const name of names(store)) if (name !== "kept") removeTree(join(store, name));
      for (const taskId of names(folderOf(groupId))) if (!taskIds.includes(taskId)) removeTree(join(folderOf(groupId), taskId));
      if (!names(folderOf(groupId)).length) removeTree(store);
    },
  };
}
