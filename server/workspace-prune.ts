import { execFile } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, rmSync, statSync, statfsSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

export const PRUNED_MANIFEST = ".seira-pruned-clones.json";

const DAY_MS = 86_400_000;
const IDLE_MS = 3 * DAY_MS;
const LOW_DISK_IDLE_MS = DAY_MS;
const LOW_FREE_FRACTION = 0.15;
const LOW_FREE_BYTES = 5 * 2 ** 30;
const SCAN_DEPTH = 3;
// A bot controls the clone's own config. These settings stop the config from starting a program while the server asks git for state.
const GIT_SAFE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.sshCommand=false", "-c", "protocol.ext.allow=never"];
const GIT_TIMEOUT_MS = 60_000;
const REBUILDABLE = new Set(["node_modules", "dist", "build", ".next", ".nuxt", ".turbo", ".cache", "target", "coverage", ".venv", "__pycache__"]);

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

export interface PrunedClone { path: string; origin: string; branch: string | null; head: string; prunedAt: number }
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

async function assertSafe(clone: string): Promise<{ origin: string; branch: string | null; head: string }> {
  const status = (await git(clone, ["status", "--porcelain", "--ignored=matching"])).split("\n").filter(Boolean);
  for (const line of status) {
    if (!line.startsWith("!! ")) throw new Keep("dirty");
    const name = line.slice(3).replace(/^"|"$/g, "").replace(/\/$/, "").split("/").pop() ?? "";
    if (!REBUILDABLE.has(name)) throw new Keep("ignored-files");
  }
  if ((await git(clone, ["rev-list", "-n", "1", "--branches", "--tags", "HEAD", "--not", "--remotes"])).trim()) throw new Keep("unpushed");
  if ((await git(clone, ["stash", "list"])).trim()) throw new Keep("stash");
  if ((await git(clone, ["worktree", "list", "--porcelain"])).split("\n").filter((line) => line.startsWith("worktree ")).length > 1) throw new Keep("worktrees");
  const origin = (await git(clone, ["config", "--get", "remote.origin.url"]).catch((error) => {
    if (gitCode(error) === 1) throw new Keep("no-origin");
    throw error;
  })).trim();
  if (!origin) throw new Keep("no-origin");
  const branch = (await git(clone, ["symbolic-ref", "-q", "--short", "HEAD"]).catch(() => "")).trim() || null;
  return { origin, branch, head: (await git(clone, ["rev-parse", "HEAD"])).trim() };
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

export async function pruneTaskWorkspaces(deps: PruneDeps): Promise<PruneResult> {
  const now = deps.now ?? Date.now, idleMs = deps.idleMs ?? IDLE_MS;
  const result: PruneResult = { removed: [], kept: [], freedBytes: 0 };
  const root = realpathSync(deps.root);
  for (const botId of await subdirectories(root)) {
    for (const threadId of await subdirectories(join(root, botId))) {
      const folder = join(root, botId, threadId);
      const state = deps.thread(botId, threadId);
      if (!state || state.busy) continue;
      for (const clone of await findClones(folder)) {
        try {
          const activityAt = state.archived ? null : state.activityAt ?? statSync(join(clone, ".git")).mtimeMs;
          if (activityAt !== null && now() - activityAt < idleMs) continue;
          const facts = await assertSafe(clone);
          const bytes = await treeBytes(clone);
          const file = join(folder, PRUNED_MANIFEST);
          const entry: PrunedClone = { path: relative(folder, clone), ...facts, prunedAt: now() };
          writeFileAtomic(file, JSON.stringify({ clones: [...readManifest(file).filter((old) => old.path !== entry.path), entry] }, null, 2), { mode: 0o600 });
          const again = deps.thread(botId, threadId);
          if (!again || again.busy) throw new Keep("busy");
          if (!relative(root, realpathSync(clone)).split(sep).every((part) => part && part !== "..") || lstatSync(clone).isSymbolicLink()) throw new Keep("outside");
          rmSync(clone, { recursive: true, force: true });
          result.removed.push(clone);
          result.freedBytes += bytes;
        } catch (error) {
          result.kept.push({ path: clone, reason: error instanceof Keep ? error.message : "check-failed" });
        }
      }
    }
  }
  return result;
}

export async function restorePrunedClone(threadFolder: string, entry: PrunedClone): Promise<string> {
  const folder = resolve(threadFolder), dest = resolve(folder, entry.path);
  if (isAbsolute(entry.path) || relative(folder, dest).startsWith("..") || dest === folder) throw new Error("The saved clone path is outside the thread folder.");
  if (entry.origin.startsWith("-")) throw new Error("The saved origin is not valid.");
  await git(folder, ["clone", "-q", entry.origin, dest]);
  if (entry.branch) await git(dest, ["checkout", "-q", "-B", entry.branch, entry.head]).catch(() => git(dest, ["checkout", "-q", entry.branch!]));
  else await git(dest, ["checkout", "-q", "--detach", entry.head]);
  return dest;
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
