// "Clear chat history": conversations of one bot or of all go for good, each with its messages, work folder, tool
// results, checkpoints, engine sessions, box uploads and the uploads only it used. Bots, their folders, routines,
// workflows, keys and settings stay.
//
// Security: what is removed is named here from a bot id and a conversation id, never from a path a request or a bot gave.
// Every path goes through removeTree, which stays inside the data folder and follows no link. Uploads and engine
// sessions go through the rules of a deleted conversation (host/delete-leftovers.ts).
import { realpathSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";

import type { HistoryCleared, HistoryPreview } from "../shared/storage-report.ts";
import { checkpointKey } from "./checkpoints.ts";
import type { EngineSessionFolders } from "./host/delete-leftovers.ts";
import { prepared } from "./message-db.ts";
import { removeTree } from "./remove-tree.ts";
import { bytesUnder, sessionPaths, toolResultFolders, uploadsByThread } from "./storage-report.ts";
import { THREAD_TRASH_SWEEP_MS } from "./thread-trash.ts";

const ID = /^[\w-]{1,128}$/;

interface HistoryTask { threadId: string; createdAt: number; updatedAt?: number; cwd?: string | null; trashedAt?: number; pinned?: boolean; unread?: boolean; snoozedUntil?: number; keptSince?: number; purgingAt?: number; purgeFiles?: true; resumeCursors?: Record<string, unknown> }
interface HistoryBot { id: string; cwd?: string; tasks?: readonly HistoryTask[] }
interface HistoryRoom { cwd?: string; pinnedCwd?: string | null; tasks?: ReadonlyArray<{ pinnedCwd?: string | null }> }

export interface ClearHistoryDeps {
  dataDir: string;
  store: {
    readonly bots: readonly HistoryBot[];
    readonly groups: readonly HistoryRoom[];
    threadSessions: (threadId: string) => string[];
    keepThreads(botId: string): void;
    beginHistoryClear(botId: string, threadIds: readonly string[]): string[];
    purgeTrashedThread(owner: { kind: "bot"; id: string }, threadId: string, at: number | undefined, filesGone: boolean): boolean;
  };
  hasMessages?(threadId: string): boolean;
  /** Moves live conversations to the Trash, as a delete does. */
  trash(botId: string, threadIds: string[]): unknown;
  /** Upload names something other than a conversation uses; null while that cannot be read. */
  keptAttachments(): ReadonlySet<string> | null;
  engineFolders(): EngineSessionFolders;
  uploadsByThread?(): Map<string, Set<string>>;
  /** Saved text that may name a file for later use: MCP servers, routines and workflows. A work folder it names stays. */
  references?(): string;
  /** Holds off a backup or restore; throws, or answers true from `paused`, while one or a move needs the data folder still. */
  lease?(): () => void;
  paused?(): boolean;
  /** The automatic cleanup, when it is on: conversations with no activity for `days` go. */
  cleanup?(): { days: number; may: MayClear } | null;
  now?(): number;
  removeTree?: typeof removeTree;
  warn?(line: string): void;
}

/** A conversation that runs is counted and left; one the viewer may not delete is left and never counted. */
export type MayClear = (botId: string, threadId: string, trashed: boolean) => "yes" | "running" | "no";
export interface HistoryRequest {
  botIds: readonly string[];
  before: number;
  may: MayClear;
  /** Nobody asks for this one now: it leaves what is pinned, unread, snoozed or in the Trash, which keeps its own 30 days, and counts
   * the time from when a person took one back. */
  automatic?: true;
}
/** The first automatic cleanup after a start waits, so that what a restart brings back runs again by then. */
export const CLEANUP_DELAY_MS = 10 * 60_000;
export const DAY_MS = 24 * 60 * 60 * 1000;

type Picked = { botId: string; task: HistoryTask };
const nameOf = ({ botId, task }: Picked) => `${botId}/${task.threadId}`;

const cursorsOf = (cursors: Record<string, unknown> | undefined) => Object.values(cursors ?? {}).filter((cursor): cursor is string => typeof cursor === "string" && cursor !== "");

export function createClearHistory(deps: ClearHistoryDeps) {
  const data = resolve(deps.dataDir);
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const remove = deps.removeTree ?? removeTree;
  const hasMessages = deps.hasMessages ?? ((threadId: string) => prepared("SELECT 1 FROM messages WHERE thread_id = ? LIMIT 1").get(threadId) !== undefined);
  let busy = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const workFolder = (botId: string, threadId: string) => join(data, "task-workspaces", botId, threadId);
  const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };

  function pick({ botIds, before, may, automatic }: HistoryRequest): { picked: Picked[]; running: number } {
    const picked: Picked[] = [];
    let running = 0;
    for (const bot of deps.store.bots) {
      if (!ID.test(bot.id) || !botIds.includes(bot.id)) continue;
      for (const task of bot.tasks ?? []) {
        // One that an earlier clear left unfinished is taken again.
        if (!ID.test(task.threadId) || (task.purgingAt !== undefined && !task.purgeFiles) || (task.updatedAt ?? task.createdAt) > before) continue;
        if (automatic && (task.trashedAt !== undefined || task.pinned || task.unread || task.snoozedUntil === 0 || Math.max(task.keptSince ?? 0, task.snoozedUntil ?? 0) > before)) continue;
        const answer = may(bot.id, task.threadId, task.trashedAt !== undefined);
        if (answer === "running") running++;
        // The empty conversation a bot always has is not history.
        else if (answer === "yes" && (task.trashedAt !== undefined || hasMessages(task.threadId))) picked.push({ botId: bot.id, task });
      }
    }
    return { picked, running };
  }

  /** Folders that something which stays works in: a conversation, a bot or a room can be set to another one's folder. */
  function foldersInUse(going: ReadonlySet<string>): { paths: string[]; text: string } {
    const used: Array<string | null | undefined> = [];
    for (const bot of deps.store.bots) {
      used.push(bot.cwd);
      for (const task of bot.tasks ?? []) if (!going.has(`${bot.id}/${task.threadId}`) && !task.purgeFiles) used.push(task.cwd);
    }
    for (const room of deps.store.groups) used.push(room.cwd, room.pinnedCwd, ...(room.tasks ?? []).map((task) => task.pinnedCwd));
    return { paths: used.filter((path): path is string => Boolean(path)).map(real), text: deps.references?.() ?? "" };
  }

  /** What only this conversation has on disk by its own name, all inside the data folder. */
  function ownPaths({ botId, task }: Picked, inUse: ReturnType<typeof foldersInUse>): string[] {
    const folder = workFolder(botId, task.threadId);
    const place = join(real(join(data, "task-workspaces", botId)), task.threadId);
    const within = (path: string) => path === place || path.startsWith(place + sep);
    const checkpoint = (worktree: string) => join(data, "checkpoints", botId, checkpointKey(worktree));
    const cwd = task.cwd ? real(task.cwd) : null;
    return [
      ...(inUse.paths.some(within) || new RegExp(`${botId}[\\\\/]+${task.threadId}(?![\\w-])`).test(inUse.text) ? [] : [folder, checkpoint(place), join(data, "task-workspaces", ".pruned", botId, `${task.threadId}.json`)]),
      ...(cwd && cwd !== place && !inUse.paths.includes(cwd) ? [checkpoint(cwd)] : []),
      ...(task.threadId.length <= 80 ? [...new Set(toolResultFolders(task.threadId))].map((name) => join(data, "tool-results", name)) : []),
    ];
  }

  /** Everything a clear of these conversations removes, each path once. */
  async function pathsOf(picked: readonly Picked[]): Promise<string[]> {
    const going = new Set(picked.map(nameOf)), threads = new Set(picked.map(({ task }) => task.threadId));
    const inUse = foldersInUse(going);
    const paths = picked.flatMap((one) => [
      ...ownPaths(one, inUse),
      join(data, "box-uploads", one.botId, one.task.threadId),
      join(data, "events", `${one.task.threadId}.ndjson`),
      join(data, "native", `${one.task.threadId}.ndjson`),
      join(data, "knowledge-activity", `${one.task.threadId}.ndjson`),
    ]);
    const kept = deps.keptAttachments();
    if (kept) {
      const holders = new Map<string, boolean>();
      for (const [threadId, names] of (deps.uploadsByThread ?? uploadsByThread)()) for (const name of names) holders.set(name, (holders.get(name) ?? true) && threads.has(threadId));
      for (const [name, only] of holders) if (only && !kept.has(name) && basename(name) === name && !name.includes("..")) paths.push(join(data, "attachments", name));
    }
    const resumed = new Set(deps.store.bots.flatMap((bot) => (bot.tasks ?? []).filter((task) => !going.has(`${bot.id}/${task.threadId}`)).flatMap((task) => cursorsOf(task.resumeCursors))));
    const sessions = [...threads].flatMap((threadId) => deps.store.threadSessions(threadId)).filter((session) => !resumed.has(session));
    paths.push(...await sessionPaths(deps.engineFolders(), sessions));
    return [...new Set(paths)];
  }

  async function bytesOf(paths: readonly string[]): Promise<number> {
    let total = 0;
    for (const path of paths) total += await bytesUnder(path);
    return total;
  }

  /** The own files first, then the record: a stop in between leaves a record that `resume` finishes. A file that cannot
   * go (another user's, on another disk) stays, and must not keep the conversation or block a delete of its bot. */
  async function finish(one: Picked): Promise<"gone" | "files-left" | "pending"> {
    let whole = true;
    for (const path of ownPaths(one, foldersInUse(new Set([nameOf(one)])))) {
      try { await remove(data, path); } catch (error) {
        whole = false;
        warn(`clear history: files of conversation ${one.task.threadId} stayed behind: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    try {
      if (!deps.store.purgeTrashedThread({ kind: "bot", id: one.botId }, one.task.threadId, undefined, true)) return "pending";
    } catch (error) {
      warn(`clear history: conversation ${one.task.threadId} is not removed yet: ${error instanceof Error ? error.message : String(error)}`);
      return "pending";
    }
    return whole ? "gone" : "files-left";
  }

  async function alone<T>(work: () => Promise<T>): Promise<T | null> {
    if (busy) return null;
    busy = true;
    try { return await work(); } finally { busy = false; }
  }

  const resume = () => alone(async () => {
    for (const bot of deps.store.bots) for (const task of bot.tasks ?? []) {
      if (!task.purgeFiles) continue;
      if (deps.paused?.()) return;
      const release = deps.lease?.();
      try { await finish({ botId: bot.id, task }); } finally { release?.(); }
    }
  });

  const now = deps.now ?? Date.now;

  async function preview(request: HistoryRequest): Promise<HistoryPreview> {
    const { picked, running } = pick(request);
    return { threads: picked.length, running, bytes: await bytesOf(await pathsOf(picked)), before: request.before };
  }

  /** Null while another clear runs. */
  const clear = (request: HistoryRequest): Promise<HistoryCleared | null> => alone(async () => {
    const first = pick(request).picked;
    const paths = await pathsOf(first);
    const before = await bytesOf(paths);
    // Measuring took time: only what still qualifies goes, and nothing awaits between this check and the mark.
    const { picked, running } = pick(request);
    const measured = new Set(first.map(nameOf));
    const going = picked.filter((one) => measured.has(nameOf(one)));
    const marked: Picked[] = [];
    for (const botId of new Set(going.map((one) => one.botId))) {
      const own = going.filter((one) => one.botId === botId);
      const live = own.filter(({ task }) => task.trashedAt === undefined).map(({ task }) => task.threadId);
      if (live.length) deps.trash(botId, live);
      const begun = new Set(deps.store.beginHistoryClear(botId, own.map(({ task }) => task.threadId)));
      marked.push(...own.filter(({ task }) => begun.has(task.threadId) || task.purgeFiles));
    }
    const ended = { gone: 0, "files-left": 0, pending: 0 };
    for (const one of marked) ended[deps.paused?.() ? "pending" : await finish(one)]++;
    return { cleared: marked.length - ended.pending, running, filesLeft: ended["files-left"], pending: ended.pending, freedBytes: Math.max(0, before - await bytesOf(paths)) };
  });

  const automaticRequest = (days: number, may: MayClear): HistoryRequest => ({ botIds: deps.store.bots.map((bot) => bot.id), before: now() - days * DAY_MS, may, automatic: true });

  /** Nothing when the cleanup is off; switched off or changed in the middle, it takes nothing more. */
  async function cleanUp(): Promise<HistoryCleared | null> {
    const rule = deps.cleanup?.();
    if (!rule || deps.paused?.()) return null;
    const release = deps.lease?.();
    const cleared = await clear({
      ...automaticRequest(rule.days, rule.may),
      may: (...one) => (deps.cleanup?.()?.days === rule.days && !deps.paused?.() ? rule.may(...one) : "no"),
    }).finally(() => release?.());
    if (cleared?.cleared) console.log(`[history] removed ${cleared.cleared} conversation(s) not used in ${rule.days} days`);
    return cleared;
  }
  const cleanUpNow = () => void cleanUp().catch((error: unknown) => warn(`clear history: the automatic cleanup failed: ${error instanceof Error ? error.message : String(error)}`));

  return {
    preview,
    clear,
    /** What the automatic cleanup would take now with this age. */
    previewCleanup: (days: number, may: MayClear) => preview(automaticRequest(days, may)),
    cleanUp,
    resume,
    /** `freeze`: this computer's bots may live elsewhere for a while, and once they are back the ages start again. */
    start(freeze?: { frozen(): boolean; hold(start: () => void, stop: () => void): void }): void {
      let away = freeze?.frozen() ?? false;
      freeze?.hold(() => {
        if (away) for (const bot of deps.store.bots) deps.store.keepThreads(bot.id);
        away = false;
      }, () => { away = true; });
      void resume();
      setTimeout(cleanUpNow, CLEANUP_DELAY_MS).unref();
      timer ??= setInterval(() => void resume().then(cleanUpNow), THREAD_TRASH_SWEEP_MS);
      timer.unref();
    },
  };
}
