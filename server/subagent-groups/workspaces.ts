import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import type { BoxPlan, BoxRequest } from "../bot-box/plan.ts";
import { under } from "../bot-box/plan.ts";
import { refusalReason } from "../checkpoints.ts";
import type { TurnFolders } from "../folder-access.ts";
import { execFileInGroup } from "../group-exec.ts";
import { inSecretFolder } from "../secret-folder.ts";
import type { PlannedTask } from "./plan.ts";

export interface WorkspaceLimits { files: number; bytes: number }
const DEFAULT_LIMITS: WorkspaceLimits = { files: 100_000, bytes: 2 * 1024 ** 3 };
const GIT_TIMEOUT_MS = 5 * 60_000;
const GIT_OUTPUT_MAX = 64 * 1024 * 1024;

export type WorkspaceProblem =
  | "folder_refused" | "repository_unreadable" | "too_large" | "changed_while_copied"
  | "scope_not_enforced" | "scope_unusable" | "outside_scope" | "cannot_keep" | "no_output" | "conflicting_outputs";

/** A reason the person can be told. Anything else that is thrown is a fault. */
export class WorkspaceRefusal extends Error {
  readonly code: WorkspaceProblem;
  readonly paths: string[];
  constructor(code: WorkspaceProblem, message: string, paths: readonly string[] = []) {
    super(paths.length ? `${message}: ${paths.slice(0, 5).join(", ")}${paths.length > 5 ? `, and ${paths.length - 5} more` : ""}` : message);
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

/** Separate folders for the tasks of a group. The person's own folder is only ever read. */
export interface GroupWorkspaces {
  /** Copies the folder as it is now, local changes and new files included: what every task of the group starts from.
   * A second call returns the first copy. Files that git ignores are not in it. */
  freeze(groupId: string, folder: string): Promise<{ revision: string; leftOut: LeftOut[] }>;
  /** A folder of its own for one writer, holding the frozen files and nothing of other writers. Throws where no box can
   * keep the writer to its paths. */
  openWriter(groupId: string, task: WriterTask): Promise<OpenWorkspace>;
  /** Stores what a writer made. Call it only for a run that succeeded and whose processes have all stopped. */
  collect(groupId: string, task: WriterTask): Promise<{ revision: string; changed: string[] }>;
  /** The frozen files with the outputs of `writers`, in a folder that is this reader's alone. Name only tasks the scheduler
   * reports as completed: an output can be stored for a run that was stopped a moment later. */
  openReader(groupId: string, taskId: string, writers: readonly string[]): Promise<OpenWorkspace & { revision: string; changed: string[] }>;
  /** Removes one task's folder. Its stored output stays. */
  discard(groupId: string, taskId: string): void;
  /** Removes everything kept for a group. */
  remove(groupId: string): void;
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
}

const trimSlash = (path: string) => path.replace(/\/$/, "");
const covers = (outer: string, inner: string) => outer === "." || inner === outer || inner.startsWith(`${outer}/`);
const inScope = (task: WriterTask, path: string) => task.writes.some((write) => covers(trimSlash(write), path));
const nul = (text: string) => text.split("\0").filter(Boolean);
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

/** Security invariant: true only for a box in which `open` can be changed at its write paths and nowhere else, and the
 * person's folder not at all. Whoever starts the engine asks this again about the request it really makes. */
export function boxHoldsWriter(plan: BoxPlan, open: OpenWorkspace, folder: string): boolean {
  const writes = open.folders.grants.filter((grant) => grant.write).map((grant) => grant.path);
  const whole = writes.includes(open.cwd);
  const written = plan.mounts.flatMap((mount) => mount.kind === "bind" ? [mount] : []);
  return writes.length > 0 && writes.every((path) => accessIn(plan, path) === "write")
    && (whole || accessIn(plan, open.cwd) === "read")
    && written.every(({ source, target }) => {
      const real = realpathSyncOr(source);
      if (accessIn(plan, target) !== "write") return true;
      if (under(real, folder) || under(folder, real)) return false;
      return !under(real, open.cwd) || writes.some((path) => under(real, path));
    });
}

function realpathSyncOr(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function removeTree(path: string): void {
  const unlock = (dir: string) => {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) unlock(join(dir, entry.name));
  };
  try { if (lstatSync(path).isDirectory()) unlock(path); } catch (error) { if (!missing(error)) throw error; }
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

type GitRun = { cwd: string; env?: NodeJS.ProcessEnv; input?: string };

function run(args: readonly string[], { cwd, env = {}, input }: GitRun): Promise<{ out: string; err: string }> {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return new Promise((done, fail) => {
    const child = execFileInGroup("git", args, { cwd, env: { ...clean, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", ...env }, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_OUTPUT_MAX },
      (error, out, err) => error ? fail(error) : done({ out, err }));
    child.stdin?.end(input ?? "");
  });
}

/** Where the person's repository keeps what decides which files belong to it. Only commands that start no program are run
 * there: its settings, which a bot may have written, can name one for most others. */
async function repositoryOf(folder: string): Promise<{ top: string; index: string; exclude: string; ignores: string } | null> {
  let found: string[];
  try {
    found = (await run(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "index", "--git-path", "info/exclude"], { cwd: folder })).out.split("\n");
  } catch (error) {
    for (let dir = folder; ; dir = dirname(dir)) {
      if (existsSync(join(dir, ".git"))) throw new WorkspaceRefusal("repository_unreadable", "Git could not read this folder's repository");
      if (dirname(dir) === dir) break;
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new WorkspaceRefusal("repository_unreadable", "Git is not installed on this computer");
    return null;
  }
  const [top, index, exclude] = found;
  if (!top || !index || !exclude || !under(folder, realpathSync(top))) throw new WorkspaceRefusal("repository_unreadable", "Git could not read this folder's repository");
  const ignores = await run(["config", "--type=path", "--get", "core.excludesFile"], { cwd: folder }).then(({ out }) => out.trimEnd(), () => "");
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

  const part = (id: string) => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error(`not an id: ${JSON.stringify(id)}`);
    return id;
  };
  const storeOf = (groupId: string) => join(storeDir, part(groupId));
  const workspaceOf = (groupId: string, taskId: string) => join(workspacesDir, part(groupId), part(taskId));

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
    // Git names these from the top of the repository.
    const above = from.top && from.top !== folder ? `${relative(from.top, folder).split(sep).join("/")}/` : "";
    const unreadable = [...err.matchAll(/could not open directory '(.*?)\/?'/g)].map((match) => match[1]!.startsWith(above) ? match[1]!.slice(above.length) : match[1]!);
    return { paths: [...new Set(nul(out))], unreadable };
  }

  /** Stores the named files as one tree, with what of them no workspace can have. */
  async function store(groupId: string, folder: string, listed: { paths: string[]; unreadable: string[] }): Promise<{ tree: string; leftOut: LeftOut[] }> {
    const leftOut: LeftOut[] = listed.unreadable.map((path) => ({ path, reason: "unreadable" }));
    const folders = new Set<string>();
    for (const path of listed.paths) for (let at = path.indexOf("/"); at > 0 && at < path.length - 1; at = path.indexOf("/", at + 1)) folders.add(path.slice(0, at));
    const kept: string[] = [];
    const links = new Map<string, string>();
    let bytes = 0;
    for (const listedPath of listed.paths) {
      const path = trimSlash(listedPath);
      if (path.includes("\ufffd")) throw new WorkspaceRefusal("cannot_keep", "A file name is not valid text", [path]);
      if (inSecretFolder(path)) { leftOut.push({ path, reason: "secret" }); continue; }
      const full = join(folder, path);
      let stat;
      try { stat = lstatSync(full); } catch (error) { if (missing(error)) continue; throw error; }
      if (stat.isDirectory()) {
        if (!folders.has(path)) leftOut.push({ path, reason: "nested_repository" });
        continue;
      }
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(full);
        if (!linkStaysInside(path, target)) { leftOut.push({ path, reason: "link" }); continue; }
        links.set(path, createHash("sha1").update(`blob ${Buffer.byteLength(target)}\0${target}`).digest("hex"));
      } else if (!stat.isFile()) { leftOut.push({ path, reason: "special_file" }); continue; }
      kept.push(path);
      bytes += stat.size;
      if (kept.length > limits.files || bytes > limits.bytes) throw new WorkspaceRefusal("too_large", `The folder has more than ${limits.files} files or ${Math.round(limits.bytes / 1024 ** 2)} MB that git does not ignore`);
    }
    return withIndex(groupId, async (index) => {
      await git(groupId, ["update-index", "--add", "-z", "--stdin"], { tree: folder, index, input: kept.map((path) => `${path}\0`).join("") }).catch((error: unknown) => {
        throw new WorkspaceRefusal("cannot_keep", `Git could not store the files (${String((error as { stderr?: string }).stderr || error).trim().split("\n")[0]})`);
      });
      const stored = nul((await git(groupId, ["ls-files", "-s", "-z"], { tree: folder, index })).out).map((entry) => {
        const tab = entry.indexOf("\t");
        const [mode, id] = entry.slice(0, tab).split(" ");
        return { mode, id, path: entry.slice(tab + 1) };
      });
      // Security: a file that became a link after it was looked at was not checked.
      const changed = stored.filter(({ mode, id, path }) => mode === "120000" ? links.get(path) !== id : !mode?.startsWith("100"));
      if (changed.length) throw new WorkspaceRefusal("changed_while_copied", "Files changed while they were copied", changed.map(({ path }) => path));
      return { tree: (await git(groupId, ["write-tree"], { tree: folder, index })).out.trim(), leftOut };
    });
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

  function writerOnly(task: WriterTask): void {
    if (task.access !== "write" || !task.writes.length) throw new Error(`task ${task.id} does not write`);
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
        if (repository && existsSync(repository.index)) copyFileSync(repository.index, index);
        const listed = await listFiles(groupId, real, { index, ...(repository ? { top: repository.top, ignores: repository.ignores, ...(existsSync(repository.exclude) ? { exclude: repository.exclude } : {}) } : {}) })
          .catch((error: unknown) => { throw repository ? new WorkspaceRefusal("repository_unreadable", "Git could not read this folder's repository") : error; });
        return store(groupId, real, listed);
      });
      save(groupId, { version: 1, folder: real, base: tree, leftOut, outputs: {} });
      return { revision: tree, leftOut };
    }),

    openWriter: (groupId, task) => inTurn(groupId, async () => {
      writerOnly(task);
      const state = frozen(groupId);
      const cwd = emptyWorkspace(groupId, task.id);
      try {
        await fill(groupId, cwd, state.base);
        const writes = [...new Set(task.writes.map((write) => openScope(cwd, state, write)))];
        const grants = [...(writes.includes(cwd) ? [] : [{ path: cwd, write: false }]), ...writes.map((path) => ({ path, write: true }))];
        const open: OpenWorkspace = { cwd, folders: { limited: true, grants } };
        const view = box.view({ command: "", args: [], env: {}, cwd, folders: open.folders });
        if (!view || !boxHoldsWriter(view.plan, open, state.folder)) throw new WorkspaceRefusal("scope_not_enforced", "This computer cannot keep a task to the files it may change");
        return open;
      } catch (error) {
        removeTree(cwd);
        throw error;
      }
    }),

    collect: (groupId, task) => inTurn(groupId, async () => {
      writerOnly(task);
      const state = frozen(groupId);
      const cwd = realpathSync(workspaceOf(groupId, task.id));
      const { tree, leftOut } = await withIndex(groupId, async (index) => {
        await git(groupId, ["read-tree", state.base], { tree: cwd, index });
        const known = new Set(nul((await git(groupId, ["ls-files", "-z"], { tree: cwd, index })).out));
        const unused = untouched(cwd, task);
        const listed = await listFiles(groupId, cwd, { index });
        return store(groupId, cwd, { ...listed, paths: listed.paths.filter((path) => known.has(path) || !unused.has(path)) });
      });
      if (leftOut.length) throw new WorkspaceRefusal("cannot_keep", "The task made something that cannot be copied (a nested repository, a link out of the folder, or an unreadable file)", leftOut.map(({ path }) => path));
      const changed = nul((await withIndex(groupId, (index) => git(groupId, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", state.base, tree], { tree: cwd, index }))).out);
      const outside = changed.filter((path) => !inScope(task, path) || state.leftOut.some((left) => covers(left.path, path) || covers(path, left.path)));
      if (outside.length) throw new WorkspaceRefusal("outside_scope", "The task changed files it was not allowed to change", outside);
      state.outputs[task.id] = { tree, changed };
      save(groupId, state);
      return { revision: tree, changed };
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

    discard: (groupId, taskId) => removeTree(workspaceOf(groupId, taskId)),
    remove(groupId) {
      removeTree(join(workspacesDir, part(groupId)));
      removeTree(storeOf(groupId));
    },
  };
}
