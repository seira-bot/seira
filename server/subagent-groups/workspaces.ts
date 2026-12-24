import { createHash, randomUUID } from "node:crypto";
import { chmodSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { open as openFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import type { BoxPlan, BoxRequest } from "../bot-box/plan.ts";
import { under } from "../bot-box/plan.ts";
import { refusalReason } from "../checkpoints.ts";
import type { TurnFolders } from "../folder-access.ts";
import { execFileInGroup } from "../group-exec.ts";
import { clip } from "../runtime/tree.ts";
import { inSecretFolder } from "../secret-folder.ts";
import { covers, inScope, trimSlash } from "./change-paths.ts";
import { createKeptChanges, type BringResult, type KeptChange, type KeptLimits, type RawChange, type TaskChanges, type PutBack, type Undone } from "./kept-changes.ts";
import type { PlannedTask } from "./plan.ts";

export interface WorkspaceLimits { files: number; bytes: number }
const DEFAULT_LIMITS: WorkspaceLimits = { files: 100_000, bytes: 2 * 1024 ** 3 };
const GIT_TIMEOUT_MS = 2 * 60_000;
const GIT_OUTPUT_MAX = 64 * 1024 * 1024;
const INDEX_MAX = 512 * 1024 * 1024;
const IGNORES_MAX = 16 * 1024 * 1024;
const COPIES_AT_ONCE = 8;

export type WorkspaceProblem =
  | "folder_refused" | "repository_unreadable" | "too_large" | "changed_while_copied"
  | "scope_not_enforced" | "scope_unusable" | "outside_scope" | "cannot_keep" | "no_output" | "conflicting_outputs";

/** A reason the person can be told. Anything else that is thrown is a fault. */
export class WorkspaceRefusal extends Error {
  readonly code: WorkspaceProblem;
  readonly paths: string[];
  constructor(code: WorkspaceProblem, message: string, paths: readonly string[] = []) {
    super(paths.length ? `${message}: ${paths.slice(0, 5).map((path) => clip(path, 200)).join(", ")}${paths.length > 5 ? `, and ${paths.length - 5} more` : ""}` : message);
    this.code = code;
    this.paths = [...paths];
  }
}

const leftOutSchema = z.object({ path: z.string(), reason: z.enum(["nested_repository", "link", "secret", "special_file", "unreadable"]) }).strict();
/** A path of the person's folder that no workspace has. */
export type LeftOut = z.infer<typeof leftOutSchema>;

const treeId = z.string().regex(/^[0-9a-f]{40}$/);
const stateSchema = z.object({
  version: z.literal(1),
  folder: z.string(),
  base: treeId,
  leftOut: z.array(leftOutSchema),
  outputs: z.record(z.string(), z.object({ tree: treeId, changed: z.array(z.string()) }).strict()),
}).strict();
type State = z.infer<typeof stateSchema>;

export interface OpenWorkspace {
  cwd: string;
  /** What the engine's box must be given, whole. */
  folders: TurnFolders;
}

export type WriterTask = Pick<PlannedTask, "id" | "access" | "writes">;

/** Separate folders for the tasks of a group. The person's own folder is only ever read, but for `bring`. */
export interface GroupWorkspaces {
  /** Copies the folder as it is now, local changes and new files included: what every task of the group starts from.
   * A second call returns the first copy. Files that git ignores are not in it. */
  freeze(groupId: string, folder: string): Promise<{ revision: string; leftOut: LeftOut[] }>;
  /** A folder of its own for one writer, holding the frozen files and nothing of other writers. Throws where no box can
   * keep the writer to its paths, and drops what an earlier run of the task stored. */
  openWriter(groupId: string, task: WriterTask): Promise<OpenWorkspace>;
  /** Whether the box of the request that really starts the writer keeps it to its paths. Ask it before every start: that
   * request can have more folders than the one `openWriter` looked at. */
  holds(groupId: string, open: OpenWorkspace, plan: BoxPlan): boolean;
  /** Stores what a writer made, and keeps its changes for the person within the limits. Call it only for a run that
   * succeeded and whose processes have all stopped. */
  collect(groupId: string, task: WriterTask): Promise<{ revision: string; changed: string[]; changes?: TaskChanges }>;
  /** The frozen files with the outputs of `writers`, in a folder that is this reader's alone. Name only tasks the scheduler
   * reports as completed: an output can be stored for a run that was stopped a moment later. */
  openReader(groupId: string, taskId: string, writers: readonly string[]): Promise<OpenWorkspace & { revision: string; changed: string[] }>;
  /** An empty folder for a task that sees no files. The group need not be frozen. */
  openEmpty(groupId: string, taskId: string): Promise<OpenWorkspace>;
  /** Removes one task's folder. Its stored output stays. */
  discard(groupId: string, taskId: string): Promise<void>;
  /** The files that a task changed, or null when its changes are not kept any more. Throws when they can't be read now. */
  changesOf(groupId: string, taskId: string): KeptChange[] | null;
  /** Writes a task's kept changes into the person's folder, all of them or none. `folder` is the chat's folder now, and
   * `still` is asked right before the first file is replaced. Security invariant: only the person's own action may call
   * this, with the task as it was approved. */
  bring(groupId: string, task: WriterTask, folder: string, still: () => boolean): Promise<BringResult>;
  /** What the last `bring` left: "brought" once every file is in the folder, "cut" when some of them may be. */
  standOf(groupId: string, taskId: string): "brought" | "cut" | null;
  /** Undoes a `bring` that was cut, which has to come before the next one. `left`: files that stay, as they are not what
   * the task wrote any more. `failed`: files that can't be put back now, so it is not undone yet. */
  putBack(groupId: string, taskId: string): Promise<PutBack>;
  /** Removes a task's kept changes, after it undid a `bring` that was cut. Returns the files that it could not put back. */
  dropChanges(groupId: string, taskId: string): Promise<string[]>;
  /** Removes everything stored for a group. */
  remove(groupId: string): Promise<void>;
  /** Removes everything stored for the groups that are there now, but for `keep`. Of a group in `changes`, what the named
   * tasks changed stays. `undone` hears of each cut `bring` that it undid, with the files that it could not put back. */
  removeOthers(keep: readonly string[], changes?: ReadonlyMap<string, readonly string[]>, undone?: Undone): Promise<void>;
}

export interface GroupWorkspacesOptions {
  /** In the data folder. */
  storeDir: string;
  /** Outside the data folder: a box never gets a folder in it. */
  workspacesDir: string;
  dataDir: string;
  /** The box this server would run the request in, or null for none. */
  box: { view(request: BoxRequest): { plan: BoxPlan } | null };
  limits?: Partial<WorkspaceLimits>;
  keptLimits?: Partial<KeptLimits>;
}

/** The workspaces of the server on this data folder: outside it, and apart from those of another server of this user. */
export const groupWorkspacesDir = (dataDir: string, cache = process.env.XDG_CACHE_HOME ?? ""): string =>
  join(isAbsolute(cache) ? cache : join(homedir(), ".cache"), "seira", "group-workspaces", createHash("sha256").update(resolve(dataDir)).digest("hex").slice(0, 16));

const nul = (text: string) => text.split("\0").filter(Boolean);
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Security invariant: a link may lead only to a place in its own tree, whatever the other links there are. So ".." is
 * allowed only at its start, where it goes up through real folders: after a name, that name could itself be a link. */
export function linkStaysInside(path: string, target: string): boolean {
  if (!target || target.startsWith("/") || /[\\\0\ufffd]/.test(target)) return false;
  const parts = target.split("/").filter((part) => part !== "" && part !== ".");
  const down = parts.findIndex((part) => part !== "..");
  const up = down < 0 ? parts.length : down;
  return up < path.split("/").length && !parts.slice(up).some((part) => part === ".." || part.toLowerCase() === ".git");
}

/** What a box lets a process do at `path`: the last mount there counts. "own": a private folder, not the real one. */
function accessIn(plan: BoxPlan, path: string): "write" | "read" | "own" | "none" {
  const mount = plan.mounts.findLast((one) => one.kind !== "symlink" && under(path, one.target));
  if (!mount || mount.kind === "symlink") return "none";
  if (mount.kind === "bind" || mount.kind === "ro") return mount.kind === "bind" ? "write" : "read";
  return "own";
}

/** Security invariant: true only for a box in which `open` can be changed at its write paths and nowhere else, and in
 * which nothing that touches `apart` can be written: the person's folder, every workspace and the stored copies. */
export function boxHoldsWriter(plan: BoxPlan, open: OpenWorkspace, apart: readonly string[]): boolean {
  const writes = open.folders.grants.filter((grant) => grant.write).map((grant) => grant.path);
  // A box binds through a link, which an earlier start of the same task may have left at one of its paths.
  return writes.length > 0 && [open.cwd, ...writes].every((path) => realpathSyncOr(path) === path)
    && writes.every((path) => accessIn(plan, path) === "write")
    && plan.mounts.every((mount) => {
      if (mount.kind !== "bind" || accessIn(plan, mount.target) !== "write") return true;
      const real = realpathSyncOr(mount.source);
      return writes.some((path) => under(real, path)) || ![open.cwd, ...apart].some((place) => under(real, place) || under(place, real));
    });
}

function realpathSyncOr(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/** Removes a folder whatever a writer left in it: folders it locked, and ones nested deeper than a path can be long. */
function removeTree(path: string): void {
  let isFolder = false;
  try { isFolder = lstatSync(path).isDirectory(); } catch (error) { if (!missing(error)) throw error; }
  const pending = isFolder ? [path] : [];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let inner = join(dir, entry.name);
      if (inner.length > 1024) {
        chmodSync(inner, 0o700);
        const nearer = join(path, randomUUID());
        renameSync(inner, nearer);
        inner = nearer;
      }
      pending.push(inner);
    }
  }
  rmSync(path, { recursive: true, force: true });
}

function makeReadOnly(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) makeReadOnly(path);
    else if (entry.isFile()) chmodSync(path, lstatSync(path).mode & 0o555);
  }
  chmodSync(dir, 0o500);
}

const refusedToRead = (error: unknown) => ["EACCES", "EPERM", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Copies one ordinary file and returns its size, or null when what was opened is not, or no longer, the file at `source`.
 * Security invariant: whoever can write in the folder may swap a file or a folder above it for a link or a pipe at any
 * moment. So the opened file is asked where it is, on Linux by the system, where a box can hold less than this server. */
export async function copyOrdinary(source: string, target: string, max: number): Promise<number | null> {
  const from = await openFile(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await from.stat();
    const linux = process.platform === "linux";
    const at = await realpath(linux ? `/proc/self/fd/${from.fd}` : source).catch((error: unknown) => { if (missing(error)) return null; throw error; });
    // macOS and Windows can spell the same place in another case or Unicode form.
    const same = at !== null && (linux ? at === source : at.normalize("NFC").toLowerCase() === source.normalize("NFC").toLowerCase());
    if (!stat.isFile() || !same) return null;
    const to = await openFile(target, "wx", stat.mode & 0o100 ? 0o755 : 0o644);
    try {
      let size = 0;
      const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(64 * 1024, stat.size + 1)));
      for (;;) {
        const { bytesRead } = await from.read(buffer, 0, buffer.length, null);
        if (!bytesRead) return size;
        size += bytesRead;
        if (size > max) return size;
        await to.writeFile(buffer.subarray(0, bytesRead));
      }
    } finally { await to.close(); }
  } finally { await from.close(); }
}

type GitRun = { cwd: string; env?: NodeJS.ProcessEnv; input?: string };

function run(args: readonly string[], { cwd, env = {}, input }: GitRun): Promise<{ out: string; err: string }> {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return new Promise((done, fail) => {
    const child = execFileInGroup("git", args, { cwd, env: { ...clean, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", ...env }, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_OUTPUT_MAX },
      (error, out, err) => error ? fail(error) : done({ out, err }));
    child.stdin?.end(input ?? "");
  });
}

const unreadableRepository = () => new WorkspaceRefusal("repository_unreadable", "Git could not read this folder's repository");

/** Where the person's repository keeps what decides which files belong to it. Only commands that start no program are run
 * there: its settings, which a bot may have written, can name one for most others. */
async function repositoryOf(folder: string): Promise<{ top: string; index: string; exclude: string; ignores: string } | null> {
  let found: string[];
  try {
    found = (await run(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "index", "--git-path", "info/exclude"], { cwd: folder })).out.split("\n");
  } catch (error) {
    for (let dir = folder; ; dir = dirname(dir)) {
      if (existsSync(join(dir, ".git"))) throw unreadableRepository();
      if (dirname(dir) === dir) break;
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new WorkspaceRefusal("repository_unreadable", "Git is not installed on this computer");
    return null;
  }
  const [top, index, exclude] = found;
  if (!top || !index || !exclude || !under(folder, realpathSync(top))) throw unreadableRepository();
  const ignores = await run(["config", "--type=path", "--get", "core.excludesFile"], { cwd: folder }).then(({ out }) => out.replace(/\n$/, ""),
    () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git", "ignore"));
  // Without its ignore rules a copy could hold what the person keeps out of git, such as keys.
  for (const file of [exclude, resolve(realpathSync(top), ignores)]) {
    let stat;
    try { stat = statSync(file); } catch (error) { if (missing(error)) continue; throw unreadableRepository(); }
    if (!stat.isDirectory() && (!stat.isFile() || stat.size > IGNORES_MAX)) throw unreadableRepository();
  }
  return { top: realpathSync(top), index, exclude, ignores };
}

export function createGroupWorkspaces({ storeDir, workspacesDir, dataDir, box, ...options }: GroupWorkspacesOptions): GroupWorkspaces {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const queues = new Map<string, Promise<unknown>>();

  /** One operation of a group at a time: they share its state file. */
  function inTurn<T>(groupId: string, job: () => Promise<T>): Promise<T> {
    const next = (queues.get(groupId) ?? Promise.resolve()).then(job, job);
    const settled = next.then(() => {}, () => {}).then(() => { if (queues.get(groupId) === settled) queues.delete(groupId); });
    queues.set(groupId, settled);
    return next;
  }

  const isId = (id: string) => /^[A-Za-z0-9_-]{1,128}$/.test(id);
  const part = (id: string) => {
    if (!isId(id)) throw new Error(`not an id: ${JSON.stringify(id)}`);
    return id;
  };
  const storeOf = (groupId: string) => join(storeDir, part(groupId));
  const workspaceOf = (groupId: string, taskId: string) => join(workspacesDir, part(groupId), part(taskId));

  const kept = createKeptChanges({ storeDir, storeOf, removeTree, ...(options.keptLimits ? { limits: options.keptLimits } : {}) });

  function load(groupId: string): State | null {
    let text: string;
    try { text = readFileSync(join(storeOf(groupId), "state.json"), "utf8"); } catch (error) { if (missing(error)) return null; throw error; }
    return stateSchema.parse(JSON.parse(text));
  }
  const save = (groupId: string, state: State) => writeFileAtomic(join(storeOf(groupId), "state.json"), JSON.stringify(state), { mode: 0o600 });
  function frozen(groupId: string): State {
    const state = load(groupId);
    if (!state) throw new Error(`group ${groupId} has no frozen files`);
    return state;
  }

  /** Git on the group's own store: none of the person's or the repository's settings, so nothing they name is run. */
  function git(groupId: string, args: readonly string[], work: { tree: string; cwd?: string; index: string; ignores?: string; input?: string }) {
    const store = storeOf(groupId);
    return run(["-c", `core.excludesFile=${work.ignores || "/dev/null"}`, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd: work.cwd ?? work.tree, input: work.input,
      env: { GIT_DIR: join(store, "git"), GIT_WORK_TREE: work.tree, GIT_INDEX_FILE: work.index, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
  }

  async function withIndex<T>(groupId: string, use: (index: string) => Promise<T>): Promise<T> {
    const index = join(storeOf(groupId), `index-${randomUUID()}`);
    try { return await use(index); } finally { for (const file of [index, `${index}.lock`]) rmSync(file, { force: true }); }
  }

  /** The files git counts as the folder's: those in `index`, and new ones it does not ignore. */
  async function listFiles(groupId: string, folder: string, from: { index: string; top?: string; ignores?: string; exclude?: string }): Promise<{ paths: string[]; unreadable: string[] }> {
    const { out, err } = await git(groupId, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", ...(from.exclude ? [`--exclude-from=${from.exclude}`] : [])],
      { tree: from.top ?? folder, cwd: folder, index: from.index, ignores: from.ignores });
    // Git names these from the top of the repository, and cuts a long one short, its closing quote too.
    const above = from.top && from.top !== folder ? `${relative(from.top, folder).split(sep).join("/")}/` : "";
    const unreadable = [...err.matchAll(/could not open directory '(.*?)\/?(?:'|$)/gm)].map((match) => match[1]!.startsWith(above) ? match[1]!.slice(above.length) : match[1]!);
    return { paths: [...new Set(nul(out))], unreadable };
  }

  /** Stores the named files as one tree, with what of them no workspace can have. Git sees a private copy only. */
  async function store(groupId: string, folder: string, listed: { paths: string[]; unreadable: string[] }): Promise<{ tree: string; leftOut: LeftOut[] }> {
    const leftOut: LeftOut[] = listed.unreadable.map((path) => ({ path, reason: "unreadable" }));
    const folders = new Set<string>();
    for (const path of listed.paths) for (let at = path.indexOf("/"); at > 0 && at < path.length - 1; at = path.indexOf("/", at + 1)) folders.add(path.slice(0, at));
    /** Git still lists the files of a folder that became a link. */
    const gone = new Set([...folders].filter((path) => { try { return lstatSync(join(folder, path)).isSymbolicLink(); } catch { return false; } }));
    const behindLink = (path: string) => { for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) if (gone.has(path.slice(0, at))) return true; return false; };
    const tooLarge = () => new WorkspaceRefusal("too_large", `The folder has more than ${limits.files} files or ${Math.round(limits.bytes / 1024 ** 2)} MB that git does not ignore`);
    const staging = join(storeOf(groupId), `staging-${randomUUID()}`);
    const kept: string[] = [];
    let bytes = 0;

    async function copy(path: string): Promise<void> {
      // Security: the names come from an index that anyone who can write in the repository may have made.
      if (path.includes("\ufffd") || path.split("/").some((name) => ["", ".", "..", ".git"].includes(name.toLowerCase()))) throw new WorkspaceRefusal("cannot_keep", "A file name cannot be copied", [path]);
      if (process.platform === "win32" && path.includes("\\")) throw new WorkspaceRefusal("cannot_keep", "A file name with a backslash cannot be copied on Windows", [path]);
      if (inSecretFolder(path)) { leftOut.push({ path, reason: "secret" }); return; }
      if (behindLink(path)) return;
      const full = join(folder, path), copied = join(staging, path);
      // An editor that saves by renaming can replace the file between two looks at it.
      for (let tries = 0; tries < 5; tries++) {
        let stat;
        try { stat = lstatSync(full); } catch (error) {
          if (missing(error)) return;
          if (!refusedToRead(error)) throw error;
          leftOut.push({ path, reason: "unreadable" });
          return;
        }
        if (stat.isDirectory()) {
          if (!folders.has(path)) leftOut.push({ path, reason: "nested_repository" });
          return;
        }
        if (!stat.isFile() && !stat.isSymbolicLink()) { leftOut.push({ path, reason: "special_file" }); return; }
        if (bytes + stat.size > limits.bytes) throw tooLarge();
        mkdirSync(dirname(copied), { recursive: true, mode: 0o700 });
        try {
          if (stat.isSymbolicLink()) {
            const target = readlinkSync(full);
            if (!linkStaysInside(path, target)) { leftOut.push({ path, reason: "link" }); return; }
            symlinkSync(target, copied);
          } else {
            const size = await copyOrdinary(full, copied, limits.bytes - bytes);
            if (size === null) continue;
            bytes += size;
            if (bytes > limits.bytes) throw tooLarge();
          }
          kept.push(path);
          if (kept.length > limits.files) throw tooLarge();
          return;
        } catch (error) {
          if (missing(error) || ["ELOOP", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
          if (!refusedToRead(error)) throw error;
          leftOut.push({ path, reason: "unreadable" });
          return;
        }
      }
      throw new WorkspaceRefusal("changed_while_copied", "Files changed while they were copied", [path]);
    }

    try {
      mkdirSync(staging, { mode: 0o700 });
      const pending = listed.paths.map(trimSlash).values();
      let failed = false;
      const copies = await Promise.allSettled(Array.from({ length: COPIES_AT_ONCE }, async () => {
        for (const path of pending) {
          if (failed) return;
          try { await copy(path); } catch (error) { failed = true; throw error; }
        }
      }));
      for (const one of copies) if (one.status === "rejected") throw one.reason;
      return await withIndex(groupId, async (index) => {
        await git(groupId, ["update-index", "--add", "-z", "--stdin"], { tree: staging, index, input: kept.map((path) => `${path}\0`).join("") }).catch((error: unknown) => {
          throw new WorkspaceRefusal("cannot_keep", `Git could not store the files (${String((error as { stderr?: string }).stderr || error).trim().split("\n")[0]})`);
        });
        return { tree: (await git(groupId, ["write-tree"], { tree: staging, index })).out.trim(), leftOut };
      });
    } finally { removeTree(staging); }
  }

  async function prepareStore(groupId: string): Promise<void> {
    const dir = storeOf(groupId);
    removeTree(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    await run(["init", "--quiet", "--bare", "--template=", "--object-format=sha1", join(dir, "git")], { cwd: dir, env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    await run(["config", "--file", join(dir, "git", "config"), "core.bare", "false"], { cwd: dir });
    mkdirSync(join(dir, "git", "info"), { recursive: true });
    // Files are kept byte for byte: this file wins over every .gitattributes.
    writeFileSync(join(dir, "git", "info", "attributes"), "* -text -ident -filter -working-tree-encoding\n");
  }

  /** Security invariant: the folder and those above it, up to `workspacesDir`, are this user's alone. */
  function emptyWorkspace(groupId: string, taskId: string): string {
    const made = workspaceOf(groupId, taskId);
    for (const dir of [workspacesDir, dirname(made)]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) throw new Error(`${dir} is not a private folder`);
    }
    removeTree(made);
    mkdirSync(made, { mode: 0o700 });
    return realpathSync(made);
  }

  async function fill(groupId: string, cwd: string, tree: string): Promise<void> {
    await withIndex(groupId, async (index) => {
      await git(groupId, ["read-tree", tree], { tree: cwd, index });
      await git(groupId, ["checkout-index", "--all", "--quiet"], { tree: cwd, index });
    });
  }

  /** What differs between the frozen files and a stored output. */
  async function diff(groupId: string, base: string, tree: string): Promise<RawChange[]> {
    const fields = nul((await withIndex(groupId, (index) => git(groupId, ["diff-tree", "-r", "-z", "--raw", "--no-renames", base, tree], { tree: storeOf(groupId), index }))).out);
    return Array.from({ length: fields.length / 2 }, (_none, at) => {
      const [before, after, was, is] = fields[at * 2]!.slice(1).split(" ");
      return { path: fields[at * 2 + 1]!, modes: [before!, after!], ids: [was!, is!] };
    });
  }

  const blobs = (groupId: string) => ({
    async sizes(ids: string[]): Promise<number[]> {
      const { out } = await withIndex(groupId, (index) => git(groupId, ["cat-file", "--batch-check=%(objectsize)"], { tree: storeOf(groupId), index, input: ids.map((id) => `${id}\n`).join("") }));
      const sizes = out.split("\n").slice(0, ids.length).map(Number);
      if (sizes.length !== ids.length || !sizes.every(Number.isSafeInteger)) throw new Error("git did not say how large the changed files are");
      return sizes;
    },
    write: (dir: string, named: ReadonlyArray<readonly [string, string]>) => withIndex(groupId, async (index) => {
      await git(groupId, ["update-index", "-z", "--index-info"], { tree: dir, index, input: named.map(([name, id]) => `100644 ${id}\t${name}\0`).join("") });
      await git(groupId, ["checkout-index", "--all", "--quiet"], { tree: dir, index });
    }),
  });

  /** Makes a write path that does not exist yet, since a box can only give what is there. */
  function openScope(cwd: string, state: State, write: string): string {
    const path = trimSlash(write);
    if (path === ".") return cwd;
    const blocked = state.leftOut.filter((left) => covers(left.path, path));
    if (blocked.length) throw new WorkspaceRefusal("scope_unusable", "The task may write only in a place that is not copied", [write]);
    const parts = path.split("/");
    for (const [at] of parts.entries()) {
      const full = join(cwd, ...parts.slice(0, at + 1));
      const last = at === parts.length - 1;
      let stat;
      try { stat = lstatSync(full); } catch (error) { if (!missing(error)) throw error; }
      if (!stat) {
        if (!last || write.endsWith("/")) mkdirSync(full, { mode: 0o755 });
        else {
          writeFileSync(full, "", { mode: 0o644, flag: "wx" });
          utimesSync(full, 0, 0);
        }
      } else if (stat.isSymbolicLink() || (!stat.isDirectory() && (!last || write.endsWith("/")))) {
        throw new WorkspaceRefusal("scope_unusable", "A path the task may write goes through a link or a file", [write]);
      }
    }
    return join(cwd, path);
  }

  /** The files `openScope` made that the writer never touched. */
  const untouched = (cwd: string, task: WriterTask) => new Set(task.writes.filter((write) => {
    try {
      const stat = lstatSync(join(cwd, write));
      return stat.isFile() && stat.size === 0 && stat.mtimeMs === 0;
    } catch { return false; }
  }));

  const apart = (state: State) => [state.folder, ...[workspacesDir, storeDir].map(realpathSyncOr)];
  function forget(groupId: string, state: State, taskId: string): void {
    if (!Object.hasOwn(state.outputs, taskId)) return;
    delete state.outputs[taskId];
    save(groupId, state);
  }

  function writerOnly(task: WriterTask): void {
    if (task.access !== "write" || !task.writes.length) throw new Error(`task ${task.id} does not write`);
  }

  const trim = (groupId: string, taskIds: readonly string[], undone?: Undone) => inTurn(groupId, async () => {
    try { removeTree(join(workspacesDir, part(groupId))); } finally { await kept.trim(groupId, taskIds, undone); }
  });
  const remove = (groupId: string) => trim(groupId, []);

  /** The groups that have files here. Security invariant: a folder that is a link, or another user's, is never emptied, and
   * a name that no group can have is not ours to remove. */
  function groupsIn(dir: string): string[] {
    try {
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) throw new Error(`${dir} is not a folder of this user`);
      return readdirSync(dir).filter((name) => UUID.test(name));
    } catch (error) { if (missing(error)) return []; throw error; }
  }

  return {
    freeze: (groupId, folder) => inTurn(groupId, async () => {
      const refused = refusalReason(folder);
      if (refused) throw new WorkspaceRefusal("folder_refused", `This folder cannot be copied for a group (${refused})`);
      const real = realpathSync(folder);
      const known = load(groupId);
      if (known) {
        if (known.folder !== real) throw new Error(`group ${groupId} was frozen from another folder`);
        return { revision: known.base, leftOut: known.leftOut };
      }
      if ([dataDir, storeDir, workspacesDir].some((dir) => under(realpathSyncOr(dir), real))) throw new WorkspaceRefusal("folder_refused", "This folder holds Seira's own data");
      const repository = await repositoryOf(real);
      await prepareStore(groupId);
      const { tree, leftOut } = await withIndex(groupId, async (index) => {
        if (repository && existsSync(repository.index)) {
          const size = await copyOrdinary(realpathSync(repository.index), index, INDEX_MAX).catch(() => null);
          if (size === null || size > INDEX_MAX) throw unreadableRepository();
        }
        const listed = await listFiles(groupId, real, { index, ...(repository ? { top: repository.top, ignores: repository.ignores, ...(existsSync(repository.exclude) ? { exclude: repository.exclude } : {}) } : {}) })
          .catch((error: unknown) => { throw repository ? unreadableRepository() : error; });
        return store(groupId, real, listed);
      });
      save(groupId, { version: 1, folder: real, base: tree, leftOut, outputs: {} });
      return { revision: tree, leftOut };
    }),

    openWriter: (groupId, task) => inTurn(groupId, async () => {
      writerOnly(task);
      const state = frozen(groupId);
      forget(groupId, state, task.id);
      const cwd = emptyWorkspace(groupId, task.id);
      try {
        await fill(groupId, cwd, state.base);
        const opened = [...new Set(task.writes.map((write) => openScope(cwd, state, write)))];
        // One inside another needs no line of its own, which the writer could replace with a link.
        const writes = opened.filter((path) => !opened.some((outer) => outer !== path && under(path, outer)));
        const grants = [...(writes.includes(cwd) ? [] : [{ path: cwd, write: false }]), ...writes.map((path) => ({ path, write: true }))];
        const open: OpenWorkspace = { cwd, folders: { limited: true, grants } };
        const view = box.view({ command: "", args: [], env: {}, cwd, folders: open.folders });
        if (!view || !boxHoldsWriter(view.plan, open, apart(state))) throw new WorkspaceRefusal("scope_not_enforced", "This computer cannot keep a task to the files it may change");
        return open;
      } catch (error) {
        removeTree(cwd);
        throw error;
      }
    }),

    holds: (groupId, open, plan) => boxHoldsWriter(plan, open, apart(frozen(groupId))),

    collect: (groupId, task) => inTurn(groupId, async () => {
      writerOnly(task);
      const state = frozen(groupId);
      forget(groupId, state, task.id);
      const cwd = realpathSync(workspaceOf(groupId, task.id));
      const { tree, leftOut, ignored } = await withIndex(groupId, async (index) => {
        await git(groupId, ["read-tree", state.base], { tree: cwd, index });
        const known = new Set(nul((await git(groupId, ["ls-files", "-z"], { tree: cwd, index })).out));
        const unused = untouched(cwd, task);
        const listed = await listFiles(groupId, cwd, { index });
        // The copy holds nothing that git ignores, so the task made these. A folder counts once.
        const ignored = nul((await git(groupId, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory"], { tree: cwd, index })).out).filter((path) => !unused.has(path)).length;
        return { ...await store(groupId, cwd, { ...listed, paths: listed.paths.filter((path) => known.has(path) || !unused.has(path)) }), ignored };
      });
      if (leftOut.length) throw new WorkspaceRefusal("cannot_keep", "The task made something that cannot be copied (a nested repository, a link out of the folder, or an unreadable file)", leftOut.map(({ path }) => path));
      const raw = await diff(groupId, state.base, tree), changed = raw.map(({ path }) => path);
      const outside = changed.filter((path) => !inScope(task, path) || state.leftOut.some((left) => covers(left.path, path) || covers(path, left.path)));
      if (outside.length) throw new WorkspaceRefusal("outside_scope", "The task changed files it was not allowed to change", outside);
      const changes = await kept.keep(groupId, task.id, state.folder, raw, ignored, blobs(groupId));
      state.outputs[task.id] = { tree, changed };
      save(groupId, state);
      return { revision: tree, changed, ...(changes ? { changes } : {}) };
    }),

    openReader: (groupId, taskId, writers) => inTurn(groupId, async () => {
      const state = frozen(groupId);
      const outputs = [...new Set(writers)].map((id) => {
        const output = Object.hasOwn(state.outputs, id) ? state.outputs[id] : undefined;
        if (!output) throw new WorkspaceRefusal("no_output", `Task ${id} has no stored result`);
        return { id, ...output };
      });
      const owner = new Map(outputs.flatMap(({ id, changed }) => changed.map((path) => [path, id] as const)));
      const conflicts = outputs.flatMap(({ id, changed }) => changed.filter((path) => {
        for (let at = path.length; at > 0; at = path.lastIndexOf("/", at - 1)) {
          const other = owner.get(path.slice(0, at));
          if (other !== undefined && other !== id) return true;
        }
        return false;
      }));
      if (conflicts.length) throw new WorkspaceRefusal("conflicting_outputs", "Two tasks changed the same files", conflicts);
      const cwd = emptyWorkspace(groupId, taskId);
      try {
        const revision = await withIndex(groupId, async (index) => {
          await git(groupId, ["read-tree", state.base], { tree: cwd, index });
          const removed: string[] = [], added: string[] = [];
          for (const { tree } of outputs) {
            const fields = nul((await git(groupId, ["diff-tree", "-r", "-z", "--raw", "--no-renames", state.base, tree], { tree: cwd, index })).out);
            for (let at = 0; at + 1 < fields.length; at += 2) {
              const [, mode, , id] = fields[at]!.split(" ");
              (mode === "000000" ? removed : added).push(`${mode} ${id}\t${fields[at + 1]}\0`);
            }
          }
          await git(groupId, ["update-index", "-z", "--index-info"], { tree: cwd, index, input: [...removed, ...added].join("") });
          return (await git(groupId, ["write-tree"], { tree: cwd, index })).out.trim();
        });
        await fill(groupId, cwd, revision);
        makeReadOnly(cwd);
        return { cwd, folders: { limited: true, grants: [{ path: cwd, write: false }] }, revision, changed: outputs.flatMap(({ changed }) => changed) };
      } catch (error) {
        removeTree(cwd);
        throw error;
      }
    }),

    openEmpty: (groupId, taskId) => inTurn(groupId, async () => {
      const cwd = emptyWorkspace(groupId, taskId);
      makeReadOnly(cwd);
      return { cwd, folders: { limited: true, grants: [{ path: cwd, write: false }] } };
    }),

    discard: (groupId, taskId) => inTurn(groupId, async () => removeTree(workspaceOf(groupId, taskId))),
    changesOf: kept.list,
    bring: (groupId, task, into, still) => inTurn(groupId, async () => {
      writerOnly(task);
      return kept.bring(groupId, task, into, still);
    }),
    standOf: kept.standOf,
    putBack: (groupId, taskId) => inTurn(groupId, () => kept.putBack(groupId, taskId)),
    dropChanges: (groupId, taskId) => inTurn(groupId, async () => kept.drop(groupId, taskId)),
    remove,
    async removeOthers(keep, changes = new Map(), undone) {
      const open = new Set(keep);
      const over = new Set([workspacesDir, storeDir].flatMap(groupsIn).filter((id) => !open.has(id)));
      const ends = await Promise.allSettled([...over].map((id) => { const tasks = changes.get(id); return trim(id, tasks ?? [], undone); }));
      const failed = ends.find((end) => end.status === "rejected");
      if (failed) throw failed.reason;
    },
  };
}
