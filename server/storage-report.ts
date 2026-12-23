// Read only: this module measures and never removes, moves or follows a link. A link counts as nothing, so a folder a
// bot links to elsewhere is not measured as the bot's.
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

import type { BotStorage, StorageReport } from "../shared/storage-report.ts";
import { baseBotId, isLayerId } from "./audience.ts";
import { CLAUDE_SESSION_FOLDERS, CODEX_SESSION_FOLDERS, plainlyUnder, sessionIdIn, uploadNamesIn, type EngineSessionFolders } from "./host/delete-leftovers.ts";
import { engineSessionsOfBot } from "./engine-sessions.ts";
import { prepared } from "./message-db.ts";

const ID = /^[\w-]{1,128}$/;
const CODEX_MAX_DEPTH = 6;

export interface StorageBot {
  id: string;
  name: string;
  threadIds: readonly string[];
  /** Engine session ids (a Pi session by its file's path) its turns ran in. */
  sessions: readonly string[];
}

type Cursors = Record<string, unknown> | undefined;
type BotLike = { id: string; name: string; threadId?: string; resumeCursors?: Cursors; tasks?: ReadonlyArray<{ threadId: string; resumeCursors?: Cursors }> };

const cursorsOf = (cursors: Cursors): string[] => Object.values(cursors ?? {}).filter((cursor): cursor is string => typeof cursor === "string" && cursor !== "");

/** A bot's conversations, and its sessions as recorded and as its conversations resume them now. */
export function storageBot(bot: BotLike, recorded: (botId: string) => ReadonlyArray<{ sessionId: string }> = engineSessionsOfBot): StorageBot {
  const tasks = bot.tasks ?? [];
  return {
    id: bot.id,
    name: bot.name,
    threadIds: [...new Set([...(bot.threadId ? [bot.threadId] : []), ...tasks.map((task) => task.threadId)])],
    sessions: [...new Set([...recorded(bot.id).map((row) => row.sessionId), ...cursorsOf(bot.resumeCursors), ...tasks.flatMap((task) => cursorsOf(task.resumeCursors))])],
  };
}

export interface StorageReportDeps {
  dataDir: string;
  engineFolders(): EngineSessionFolders;
  /** Upload names that each conversation's messages carry. */
  uploadsByThread?(): Map<string, Set<string>>;
  updaterDir?: string | null;
}

async function entries(dir: string): Promise<string[]> {
  try { return await readdir(dir); } catch { return []; }
}

async function isRealFolder(path: string): Promise<boolean> {
  try { return (await lstat(path)).isDirectory(); } catch { return false; }
}

/** Bytes of the files at or under `path`; nothing for a link or a path that is not there. */
export async function bytesUnder(path: string): Promise<number> {
  let stats;
  try { stats = await lstat(path); } catch { return 0; }
  if (stats.isFile()) return stats.size;
  if (!stats.isDirectory()) return 0;
  let total = 0;
  for (const name of await entries(path)) total += await bytesUnder(join(path, name));
  return total;
}

/** electron-updater 6 keeps downloads in `<app cache folder>/<package name>-updater`, named by electron-builder 26. */
export function updaterCacheDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const base = platform === "win32" ? env.LOCALAPPDATA || join(home, "AppData", "Local")
    : platform === "darwin" ? join(home, "Library", "Caches")
      : env.XDG_CACHE_HOME || join(home, ".cache");
  return join(base, "seira-updater");
}

export const toolResultFolders = (threadId: string) => [
  threadId.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80) || "thread",
  threadId.replace(/[^\w.-]/g, "_"),
];

export function uploadsByThread(): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const rows = prepared("SELECT thread_id, json FROM messages WHERE instr(json, 'attachments') > 0").iterate() as Iterable<{ thread_id: string; json: string }>;
  for (const row of rows) {
    const names = uploadNamesIn(row.json);
    if (!names.length) continue;
    const set = found.get(row.thread_id) ?? new Set<string>();
    for (const name of names) set.add(name);
    found.set(row.thread_id, set);
  }
  return found;
}

/** What each engine session id (lower case) among `wanted` keeps on disk, in every engine folder. */
async function engineSessionPaths(folders: EngineSessionFolders, wanted: ReadonlySet<string>): Promise<Map<string, string[]>> {
  const paths = new Map<string, string[]>();
  const add = (id: string, path: string) => { paths.set(id, [...paths.get(id) ?? [], path]); };
  const sweep = async (dir: string) => {
    for (const name of await entries(dir)) {
      const id = sessionIdIn(name);
      if (id && wanted.has(id)) add(id, join(dir, name));
    }
  };
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > CODEX_MAX_DEPTH || !await isRealFolder(dir)) return;
    for (const name of await entries(dir)) {
      const path = join(dir, name);
      if (await isRealFolder(path)) { await walk(path, depth + 1); continue; }
      const id = sessionIdIn(name);
      if (id && wanted.has(id)) add(id, path);
    }
  };
  if (!wanted.size) return paths;
  for (const root of folders.claude) {
    const projects = join(root, "projects");
    if (await isRealFolder(projects)) for (const folder of await entries(projects)) if (await isRealFolder(join(projects, folder))) await sweep(join(projects, folder));
    for (const folder of CLAUDE_SESSION_FOLDERS) if (await isRealFolder(join(root, folder))) await sweep(join(root, folder));
  }
  for (const root of folders.codex) for (const folder of CODEX_SESSION_FOLDERS) await walk(join(root, folder), 0);
  return paths;
}

const isPiSession = (roots: readonly string[], file: string): boolean => file.endsWith(".jsonl") && roots.some((root) => plainlyUnder(root, file));

/** The files and folders these engine sessions (ids, and Pi sessions by path) keep. */
export async function sessionPaths(folders: EngineSessionFolders, sessions: readonly string[]): Promise<string[]> {
  const ids = new Set(sessions.filter((session) => !isAbsolute(session)).map((session) => sessionIdIn(session)).filter((id): id is string => Boolean(id)));
  return [...sessions.filter((session) => isAbsolute(session) && isPiSession(folders.pi, session)), ...[...(await engineSessionPaths(folders, ids)).values()].flat()];
}

/** How much disk each bot uses, biggest first, and the space no bot owns. */
export async function measureStorage(deps: StorageReportDeps, bots: readonly StorageBot[], now = Date.now()): Promise<StorageReport> {
  const data = deps.dataDir;
  const uploads = (deps.uploadsByThread ?? uploadsByThread)();
  const folders = deps.engineFolders();
  const ids = new Set(bots.flatMap((bot) => bot.sessions.map((session) => sessionIdIn(session)).filter((id): id is string => Boolean(id))));
  const sessionBytes = new Map<string, number>();
  for (const [id, paths] of await engineSessionPaths(folders, ids)) for (const path of paths) sessionBytes.set(id, (sessionBytes.get(id) ?? 0) + await bytesUnder(path));
  const layers = (await entries(join(data, "workspaces"))).filter(isLayerId);

  const measured: BotStorage[] = [];
  for (const bot of bots) {
    if (!ID.test(bot.id)) continue;
    let botFolderBytes = await bytesUnder(join(data, "workspaces", bot.id));
    for (const layer of layers) if (baseBotId(layer) === bot.id) botFolderBytes += await bytesUnder(join(data, "workspaces", layer));

    let threadFilesBytes = 0;
    for (const folder of ["task-workspaces", "checkpoints", "box-uploads"]) threadFilesBytes += await bytesUnder(join(data, folder, bot.id));
    const threads = bot.threadIds.filter((threadId) => ID.test(threadId));
    for (const name of new Set(threads.flatMap(toolResultFolders))) threadFilesBytes += await bytesUnder(join(data, "tool-results", name));
    const names = new Set(threads.flatMap((threadId) => [...uploads.get(threadId) ?? []]));
    for (const name of names) if (basename(name) === name && !name.includes("..")) threadFilesBytes += await bytesUnder(join(data, "attachments", name));

    let engineSessionsBytes = 0;
    const seen = new Set<string>();
    for (const session of bot.sessions) {
      if (isAbsolute(session)) { if (!seen.has(session)) { seen.add(session); if (isPiSession(folders.pi, session)) engineSessionsBytes += await bytesUnder(session); } continue; }
      const id = sessionIdIn(session);
      if (id && !seen.has(id)) { seen.add(id); engineSessionsBytes += sessionBytes.get(id) ?? 0; }
    }
    measured.push({ botId: bot.id, name: bot.name, botFolderBytes, threadFilesBytes, engineSessionsBytes, totalBytes: botFolderBytes + threadFilesBytes + engineSessionsBytes });
  }
  measured.sort((a, b) => b.totalBytes - a.totalBytes || a.name.localeCompare(b.name));
  return {
    bots: measured,
    // `.removing` holds what a delete that broke off left (electron/update-downloads.mjs).
    updaterBytes: deps.updaterDir ? await bytesUnder(deps.updaterDir) + await bytesUnder(`${deps.updaterDir}.removing`) : 0,
    tmpBytes: await bytesUnder(join(data, "tmp")),
    measuredAt: now,
  };
}
