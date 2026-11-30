import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, statfsSync, unlinkSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

/** Kept beside the thread folders, not inside one: a bot that writes in its folder cannot change what a restore clones. */
export function prunedManifest(threadFolder: string): string {
  const thread = resolve(threadFolder);
  return join(dirname(dirname(thread)), ".pruned", basename(dirname(thread)), `${basename(thread)}.json`);
}

const DAY_MS = 86_400_000;
const IDLE_MS = 3 * DAY_MS;
const LOW_DISK_IDLE_MS = DAY_MS;
const LOW_FREE_FRACTION = 0.15;
const LOW_FREE_BYTES = 5 * 2 ** 30;
const SCAN_DEPTH = 3;
// A bot controls the clone's own config. These settings stop the config from starting a program while the server asks git for state.
const GIT_SAFE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.sshCommand=false", "-c", "protocol.ext.allow=never", "-c", "remote.origin.uploadpack=git-upload-pack", "-c", "remote.origin.receivepack=git-receive-pack", "-c", "core.gitProxy=", "-c", "core.askPass="];
const GIT_TIMEOUT_MS = 60_000;
const TRASH_PREFIX = ".seira-pruning-";

const uses = new Map<string, number>();
/** Every use of a task folder calls this. A prune that sees a new count since its checks began keeps the clone. */
export function noteWorkspaceUse(botId: string, threadId: string): void {
  const key = `${botId}/${threadId}`;
  uses.set(key, (uses.get(key) ?? 0) + 1);
}
const useCount = (botId: string, threadId: string): number => uses.get(`${botId}/${threadId}`) ?? 0;

export interface PruneThread {
  busy: boolean;
  archived: boolean;
  /** Last activity in ms. null: age the clone by its own `.git` folder. */
  activityAt: number | null;
}

export interface PruneDeps {
  root: string;
  /** null: never prune this thread. */
  thread(botId: string, threadId: string): PruneThread | null;
  now?: () => number;
  idleMs?: number;
}

export interface PrunedClone { path: string; origin: string; branch: string | null; head: string; refs?: Array<{ name: string; sha: string }>; prunedAt: number }
export interface PruneResult { removed: string[]; kept: Array<{ path: string; reason: string }>; freedBytes: number }

class Keep extends Error {}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    execFile("git", [...GIT_SAFE, ...args], { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 2 ** 20, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" } }, (error, stdout) => {
      if (error) fail(error); else done(stdout);
    });
  });
}

const gitCode = (error: unknown): unknown => (error as { code?: unknown }).code;

async function subdirectories(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch { return []; }
}

async function findClones(thread: string, depth = 1): Promise<string[]> {
  const found: string[] = [];
  for (const name of await subdirectories(thread)) {
    if (name === ".git" || name === "node_modules") continue;
    const dir = join(thread, name);
    const marker = await lstat(join(dir, ".git")).catch(() => null);
    if (marker?.isDirectory()) found.push(dir);
    else if (!marker && depth < SCAN_DEPTH) found.push(...await findClones(dir, depth + 1));
  }
  return found;
}

async function treeBytes(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await treeBytes(path);
    else total += (await lstat(path).catch(() => null))?.size ?? 0;
  }
  return total;
}

async function assertSafe(clone: string): Promise<{ origin: string; branch: string | null; head: string; refs: Array<{ name: string; sha: string }> }> {
  const status = (await git(clone, ["status", "--porcelain", "--ignored=matching"])).split("\n").filter(Boolean);
  for (const line of status) {
    throw new Keep(line.startsWith("!! ") ? "ignored-files" : "dirty");
  }
  if ((await git(clone, ["stash", "list"])).trim()) throw new Keep("stash");
  if ((await git(clone, ["worktree", "list", "--porcelain"])).split("\n").filter((line) => line.startsWith("worktree ")).length > 1) throw new Keep("worktrees");
  const origin = (await git(clone, ["config", "--get", "remote.origin.url"]).catch((error) => {
    if (gitCode(error) === 1) throw new Keep("no-origin");
    throw error;
  })).trim();
  if (!origin) throw new Keep("no-origin");
  // The remote-tracking refs prove nothing until a fetch makes them match the live remote.
  await git(clone, ["fetch", "--quiet", "--prune", "origin"]).catch(() => { throw new Keep("remote-unreachable"); });
  if ((await git(clone, ["rev-list", "-n", "1", "--branches", "--tags", "HEAD", "--not", "--remotes"])).trim()) throw new Keep("unpushed");
  const refs = (await git(clone, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"])).split("\n").filter(Boolean).map((line) => ({ name: line.split(" ")[0], sha: line.split(" ")[1] }));
  const branch = (await git(clone, ["symbolic-ref", "-q", "--short", "HEAD"]).catch(() => "")).trim() || null;
  return { origin, branch, head: (await git(clone, ["rev-parse", "HEAD"])).trim(), refs };
}

function readManifest(file: string): PrunedClone[] {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { clones?: PrunedClone[] };
    return Array.isArray(parsed.clones) ? parsed.clones : [];
  } catch (error) {
    if (gitCode(error) === "ENOENT") return [];
    throw error;
  }
}

function writeManifest(folder: string, clones: PrunedClone[]): void {
  const file = prunedManifest(folder);
  if (clones.length) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (clones.length) writeFileAtomic(file, JSON.stringify({ clones }, null, 2), { mode: 0o600 });
  else try { unlinkSync(file); } catch { /* already gone */ }
}

export async function pruneTaskWorkspaces(deps: PruneDeps): Promise<PruneResult> {
  const now = deps.now ?? Date.now, idleMs = deps.idleMs ?? IDLE_MS;
  const result: PruneResult = { removed: [], kept: [], freedBytes: 0 };
  const root = realpathSync(deps.root);
  const idleEnough = (state: PruneThread, cloneAge: number): boolean => state.archived || now() - (state.activityAt ?? cloneAge) >= idleMs;
  for (const botId of (await subdirectories(root)).filter((name) => !name.startsWith("."))) {
    for (const threadId of await subdirectories(join(root, botId))) {
      const folder = join(root, botId, threadId);
      const state = deps.thread(botId, threadId);
      if (!state || state.busy) continue;
      for (const name of await subdirectories(folder)) if (name.startsWith(TRASH_PREFIX)) await rm(join(folder, name), { recursive: true, force: true }).catch(() => {});
      for (const clone of await findClones(folder)) {
        try {
          const seen = useCount(botId, threadId);
          // Read before the fetch, which itself touches the .git folder.
          const cloneAge = state.activityAt === null ? statSync(join(clone, ".git")).mtimeMs : 0;
          if (!idleEnough(state, cloneAge)) continue;
          const facts = await assertSafe(clone);
          const bytes = await treeBytes(clone);
          const entry: PrunedClone = { path: relative(folder, clone), ...facts, prunedAt: now() };
          const kept = readManifest(prunedManifest(folder)).filter((old) => old.path !== entry.path && !existsSync(join(folder, old.path)));
          writeManifest(folder, [...kept, entry]);
          // From the fresh checks to the rename nothing awaits, so no turn can start in between.
          const fresh = deps.thread(botId, threadId);
          if (!fresh || fresh.busy || !idleEnough(fresh, cloneAge) || useCount(botId, threadId) !== seen) throw new Keep("in-use");
          if (lstatSync(clone).isSymbolicLink() || !relative(root, realpathSync(clone)).split(sep).every((part) => part && part !== "..")) throw new Keep("outside");
          const trash = join(folder, `${TRASH_PREFIX}${randomUUID()}`);
          renameSync(clone, trash);
          result.removed.push(clone);
          result.freedBytes += bytes;
          await rm(trash, { recursive: true, force: true }).catch(() => {});
        } catch (error) {
          result.kept.push({ path: clone, reason: error instanceof Keep ? error.message : "check-failed" });
        }
      }
    }
  }
  return result;
}

const restoring = new Map<string, Promise<RestoreResult>>();
export interface RestoreResult { restored: string[]; failed: Array<{ path: string; reason: string }> }

/** Clones the saved origin again and proves the exact saved commit and refs are back. Never returns a clone at another commit. */
export async function restorePrunedClone(threadFolder: string, entry: PrunedClone): Promise<string> {
  const folder = resolve(threadFolder), dest = resolve(folder, entry.path);
  if (isAbsolute(entry.path) || relative(folder, dest).startsWith("..") || dest === folder) throw new Error("The saved clone path is outside the thread folder.");
  if (entry.origin.startsWith("-")) throw new Error("The saved origin is not valid.");
  if (existsSync(dest)) throw new Error("The clone folder already exists.");
  if ((entry.refs ?? []).some((ref) => !/^refs\/(heads|tags)\/[^\s]+$/.test(ref.name) || ref.name.includes("..") || !/^[0-9a-f]{40,64}$/.test(ref.sha)) || !/^[0-9a-f]{40,64}$/.test(entry.head)) throw new Error("A saved commit or ref is not valid.");
  mkdirSync(dirname(dest), { recursive: true });
  if (!relative(realpathSync(folder), realpathSync(dirname(dest))).split(sep).every((part) => part !== "..")) throw new Error("The saved clone path is outside the thread folder.");
  try {
    await git(folder, ["clone", "-q", entry.origin, dest]);
    await git(dest, ["cat-file", "-e", `${entry.head}^{commit}`]);
    if (entry.branch) await git(dest, ["checkout", "-q", "-B", entry.branch, entry.head]);
    else await git(dest, ["checkout", "-q", "--detach", entry.head]);
    if ((await git(dest, ["rev-parse", "HEAD"])).trim() !== entry.head) throw new Error("The restored clone is at another commit.");
    for (const ref of entry.refs ?? []) {
      await git(dest, ["cat-file", "-e", ref.sha]);
      await git(dest, ["update-ref", ref.name, ref.sha]);
    }
    return dest;
  } catch (error) {
    await rm(dest, { recursive: true, force: true }).catch(() => {});
    throw new Error(`The saved commit is not available from the remote: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
}

/** Brings back every clone that was pruned from this thread folder. An entry leaves the manifest only after its clone is verified. */
export function restorePrunedClones(threadFolder: string): Promise<RestoreResult> {
  const folder = resolve(threadFolder);
  const running = restoring.get(folder);
  if (running) return running;
  const job = (async (): Promise<RestoreResult> => {
    const result: RestoreResult = { restored: [], failed: [] };
    let entries: PrunedClone[];
    try { entries = readManifest(prunedManifest(folder)); } catch { return result; }
    const left: PrunedClone[] = [];
    for (const entry of entries) {
      if (existsSync(resolve(folder, entry.path))) continue;
      try { result.restored.push(await restorePrunedClone(folder, entry)); }
      catch (error) { left.push(entry); result.failed.push({ path: entry.path, reason: error instanceof Error ? error.message : String(error) }); }
    }
    writeManifest(folder, left);
    return result;
  })().finally(() => restoring.delete(folder));
  restoring.set(folder, job);
  return job;
}

type FsStats = (path: string) => { bsize: number; bavail: number; blocks: number };

export function diskIsLow(dir: string, stat: FsStats = statfsSync as unknown as FsStats): boolean {
  try {
    const stats = stat(dir), free = Number(stats.bavail) * Number(stats.bsize), total = Number(stats.blocks) * Number(stats.bsize);
    return total > 0 && (free / total < LOW_FREE_FRACTION || free < LOW_FREE_BYTES);
  } catch { return false; }
}

export function startWorkspacePrune(deps: PruneDeps & { log?: (line: string) => void }): () => void {
  const log = deps.log ?? (() => {});
  let running = false, lastRun = 0;
  const tick = async (): Promise<void> => {
    const low = diskIsLow(deps.root);
    if (running || (!low && Date.now() - lastRun < 6 * 3_600_000)) return;
    running = true;
    try {
      const result = await pruneTaskWorkspaces({ ...deps, idleMs: low ? LOW_DISK_IDLE_MS : IDLE_MS });
      lastRun = Date.now();
      log(`task workspaces: removed ${result.removed.length} clone(s), kept ${result.kept.length}, freed ${Math.round(result.freedBytes / 2 ** 20)} MiB${low ? " (low disk)" : ""}`);
    } catch (error) {
      log(`task workspaces: prune failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally { running = false; }
  };
  const first = setTimeout(() => void tick(), 120_000), timer = setInterval(() => void tick(), 30 * 60_000);
  first.unref(); timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}
