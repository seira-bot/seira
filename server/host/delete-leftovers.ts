// Deleting a conversation or a bot removes what it kept on disk outside its transcript: the files uploaded to the
// conversation, its box uploads folder, the session files the engines wrote for it, and for a bot its checkpoints and
// the memory layers kept beside its own folder. A conversation's own folder (task-workspaces/<bot>/<thread>) holds
// files the bot made for the person, and stays when the conversation or the bot is deleted.
//
// Security: a file goes only when it is provably the deleted conversation's or bot's. An upload another conversation,
// a picture or a routine still names stays; an engine session a remaining conversation still resumes stays. Nothing is
// reached through a link: every folder between a root and what is removed must be a real folder, and a link found
// there is removed as a link, never what it points at. Nothing here throws into the delete, which has already happened.
import { lstatSync, readFileSync, readdirSync, rmSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { baseBotId, isLayerId } from "../audience.ts";
import { namedUserHome } from "../env-path.ts";

/** A file in attachments/, by its URL or by its path (as JSON escapes it) a sent document's tag carries. */
const ATTACHMENT = /attachments(?:\/|\\)+([A-Za-z0-9][\w.-]{0,200})/g;
const ID = /^[\w-]{1,128}$/;

/** The upload names that serialized messages name. */
export function uploadNamesIn(json: string): string[] {
  return [...new Set([...json.matchAll(ATTACHMENT)].map((match) => match[1]!))];
}
const SESSION_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const WHOLE_SESSION_ID = new RegExp(`^${SESSION_ID.source}$`, "i");
const MAX_LOG_BYTES = 64 * 1024 * 1024;
const MAX_NOTED = 5_000;
const MAX_DEPTH = 6;

/** Folder names as Claude Code 2.1 keeps a session's files: `projects/<folder>/<session>.jsonl` and its session
 * folder, and one entry named after the session in each of the others. */
export const CLAUDE_SESSION_FOLDERS = ["file-history", "session-env", "todos", "debug"] as const;
/** Codex 0.16 keeps a session as `sessions/<year>/<month>/<day>/rollout-<time>-<session>.jsonl`. */
export const CODEX_SESSION_FOLDERS = ["sessions", "archived_sessions"] as const;

export interface EngineSessionFolders {
  claude: readonly string[];
  codex: readonly string[];
  /** Pi names a session by its file's path, so its folders only say where such a file may be. */
  pi: readonly string[];
}

type Cursors = Record<string, unknown> | undefined;
type Change = { type: string; threadId?: string; botId?: string };

export interface DeleteLeftoversDeps {
  dataDir: string;
  store: {
    readonly bots: ReadonlyArray<{ id: string; threadId?: string; resumeCursors?: Cursors; tasks?: ReadonlyArray<{ threadId: string; resumeCursors?: Cursors; purgeUploads?: readonly string[]; purgeSessions?: readonly string[] }> }>;
    /** Channels: a removal that a stop cut short keeps its upload names on the thread's record. */
    readonly groups?: ReadonlyArray<{ tasks?: ReadonlyArray<{ threadId: string; purgeUploads?: readonly string[]; purgeSessions?: readonly string[] }> }>;
    /** Every message of the thread, a trashed one included. */
    storedMessages(threadId: string): readonly unknown[];
    trashedThreadIds(): ReadonlySet<string>;
    onChange(listener: (change: Change) => void): unknown;
    /** Set here: the store calls it before it tries to delete these conversations. */
    threadsGoing: (threadIds: readonly string[]) => void;
    /** Set here: the engine sessions a thread used, read before its records go. */
    threadSessions: (threadId: string) => string[];
    /** Set here: removes a thread's saved uploads and sessions and its box uploads at once; false while one stays behind, so the caller keeps its record and retries. */
    removeThreadLeftovers: (threadId: string, saved: { uploads: readonly string[]; sessions: readonly string[] }) => boolean;
  };
  /** Conversations whose messages still name this text (message-db.ts threadsReferencing). */
  threadsReferencing(fragment: string): readonly string[];
  /** Stored names something other than a transcript uses (pictures, routines' files, files on their way into a turn);
   * null while that cannot be read, and then no upload is removed. */
  keptAttachments(): ReadonlySet<string> | null;
  /** False when the file is still on disk; a throw means the same. */
  deleteAttachment(name: string): boolean | void;
  dropThreadSkills?(threadId: string): void;
  engineFolders(): EngineSessionFolders;
  layers: MemoryLayerRecords;
  /** Runs `flush` once the delete under way has finished, so one pass covers every conversation it removed. */
  defer?(flush: () => void): void;
  warn?(line: string): void;
}

export interface MemoryLayerRecords {
  journalFile(layer: string): string;
  /** The layer's indexed notes and its journal's state in memory. */
  forget(layer: string): void;
}

const absent = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException | null)?.code ?? "");

/** Undefined when nothing is at `path`; a throw when it cannot be read, so a removal never mistakes that for done. */
function statOf(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (error) { if (absent(error)) return undefined; throw error; }
}

function entries(dir: string): string[] {
  try { return readdirSync(dir); } catch (error) { if (absent(error)) return []; throw error; }
}

const realFolder = (path: string): boolean => statOf(path)?.isDirectory() ?? false;

const exists = (path: string): boolean => statOf(path) !== undefined;

/** Whether `path` is inside `root` with every folder between them a real folder. */
export function plainlyUnder(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  let at = resolve(root);
  for (const part of parts.slice(0, -1)) {
    at = join(at, part);
    if (!realFolder(at)) return false;
  }
  return true;
}

/** Removes `path` when it is plainly under `root`; true when something was there and went. */
export function removeUnder(root: string, path: string): boolean {
  if (!exists(path) || !plainlyUnder(root, path)) return false;
  rmSync(path, { recursive: true, force: true });
  return true;
}

export const sessionIdIn = (name: string) => SESSION_ID.exec(name)?.[0]?.toLowerCase();

function removeClaudeSessions(root: string, sessions: ReadonlySet<string>): number {
  let removed = 0;
  const sweep = (dir: string) => {
    if (!realFolder(dir)) return;
    for (const name of entries(dir)) {
      const id = sessionIdIn(name);
      if (id && sessions.has(id) && removeUnder(root, join(dir, name))) removed++;
    }
  };
  const projects = join(root, "projects");
  if (realFolder(projects)) for (const folder of entries(projects)) sweep(join(projects, folder));
  for (const folder of CLAUDE_SESSION_FOLDERS) sweep(join(root, folder));
  return removed;
}

function removeCodexSessions(root: string, sessions: ReadonlySet<string>): number {
  let removed = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_DEPTH || !realFolder(dir)) return;
    for (const name of entries(dir)) {
      const path = join(dir, name);
      if (realFolder(path)) { walk(path, depth + 1); continue; }
      const id = sessionIdIn(name);
      if (id && sessions.has(id) && removeUnder(root, path)) removed++;
    }
  };
  for (const folder of CODEX_SESSION_FOLDERS) walk(join(root, folder), 0);
  return removed;
}

function removePiSession(roots: readonly string[], file: string): number {
  if (!file.endsWith(".jsonl") || !statOf(file)?.isFile()) return 0;
  return roots.some((root) => removeUnder(root, file)) ? 1 : 0;
}

/** The session ids a conversation's event log says its engines started. */
function loggedSessions(dataDir: string, threadId: string): string[] {
  const file = join(dataDir, "events", `${threadId}.ndjson`);
  const stats = statOf(file);
  if (!stats?.isFile() || stats.size > MAX_LOG_BYTES) return [];
  const found: string[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"session.started"')) continue;
    try {
      const event = JSON.parse(line) as { type?: unknown; threadId?: unknown; sessionId?: unknown };
      if (event.type === "session.started" && event.threadId === threadId && typeof event.sessionId === "string" && event.sessionId) found.push(event.sessionId);
    } catch { /* a line cut short by a crash names nothing */ }
  }
  return found;
}

const cursorsOf = (cursors: Cursors): string[] => Object.values(cursors ?? {}).filter((cursor): cursor is string => typeof cursor === "string" && cursor !== "");

/** Removes one memory layer of a bot: its folder beside the bot's own, its journal and its indexed notes. */
export function removeMemoryLayer(dataDir: string, layer: string, records: MemoryLayerRecords): void {
  if (!isLayerId(layer)) return;
  removeUnder(dataDir, join(dataDir, "workspaces", layer));
  const journal = records.journalFile(layer);
  removeUnder(dirname(dirname(journal)), journal);
  records.forget(layer);
}

/** Where each engine keeps its sessions, for every environment an engine of this server runs with. */
export function engineSessionFolders(dataDir: string, environments: Iterable<Record<string, string | undefined>>): EngineSessionFolders {
  const claude = new Set<string>(), codex = new Set<string>(), pi = new Set<string>();
  const absolute = (value: string | undefined) => (value && isAbsolute(value) ? resolve(value) : null);
  for (const env of environments) {
    const home = absolute(namedUserHome(env));
    const claudeFolder = absolute(env.CLAUDE_CONFIG_DIR) ?? (home && join(home, ".claude"));
    const codexFolder = absolute(env.CODEX_HOME) ?? (home && join(home, ".codex"));
    if (claudeFolder) claude.add(claudeFolder);
    if (codexFolder) codex.add(codexFolder);
    if (home) pi.add(join(home, ".pi", "agent"));
  }
  // Seira's own Codex homes (codex-shared-home.ts): a ChatGPT plan's, and those of turns on the person's own sign-in.
  for (const kind of ["chatgpt-plan", "codex-own"]) {
    const homes = join(resolve(dataDir), "providers", kind);
    for (const home of entries(homes)) codex.add(join(homes, home, "codex"));
  }
  return { claude: [...claude], codex: [...codex], pi: [...pi] };
}

/** An instance's environment as its engine is started with it: the server's, the instance's own over it, and a Claude
 * account's folder (`config.configDir`, absolute or under `~/`) as CLAUDE_CONFIG_DIR. */
export function instanceEnvironment(base: Record<string, string | undefined>, instance: { environment?: Record<string, string>; config?: unknown }): Record<string, string | undefined> {
  const env = { ...base, ...instance.environment };
  const configDir = (instance.config as { configDir?: unknown } | null | undefined)?.configDir;
  const home = namedUserHome(env);
  if (typeof configDir !== "string" || !configDir.trim()) return env;
  const named = configDir.trim();
  const folder = named === "~" ? home : named.startsWith("~/") && home ? join(home, named.slice(2)) : named;
  return folder && isAbsolute(folder) ? { ...env, CLAUDE_CONFIG_DIR: folder } : env;
}

interface Noted {
  attachments: Set<string>;
  sessions: Set<string>;
}

export function createDeleteLeftovers(deps: DeleteLeftoversDeps) {
  const dataDir = resolve(deps.dataDir);
  const attachments = join(dataDir, "attachments");
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const defer = deps.defer ?? ((flush: () => void) => queueMicrotask(flush));
  const noted = new Map<string, Noted>();
  const gone = new Map<string, Noted>();
  const goneBots = new Set<string>();
  let scheduled = false;

  const attempt = (what: string, run: () => void): boolean => {
    try {
      run();
      return true;
    } catch (error) {
      warn(`delete leftovers: ${what} stayed behind: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  function sessionsOf(threadId: string): Set<string> {
    const found = new Set<string>();
    for (const bot of deps.store.bots) {
      if (bot.threadId === threadId) for (const cursor of cursorsOf(bot.resumeCursors)) found.add(cursor);
      for (const task of bot.tasks ?? []) {
        if (task.threadId !== threadId) continue;
        for (const cursor of cursorsOf(task.resumeCursors)) found.add(cursor);
        for (const session of task.purgeSessions ?? []) found.add(session);
      }
    }
    for (const group of deps.store.groups ?? []) for (const task of group.tasks ?? []) if (task.threadId === threadId) for (const session of task.purgeSessions ?? []) found.add(session);
    for (const session of loggedSessions(dataDir, threadId)) found.add(session);
    return found;
  }

  function note(threadId: string): void {
    if (!ID.test(threadId)) return;
    const found: Noted = { attachments: new Set(), sessions: sessionsOf(threadId) };
    for (const name of uploadNamesIn(JSON.stringify(deps.store.storedMessages(threadId)))) found.attachments.add(name);
    for (const group of deps.store.groups ?? []) for (const task of group.tasks ?? []) if (task.threadId === threadId) for (const name of task.purgeUploads ?? []) found.attachments.add(name);
    for (const bot of deps.store.bots) for (const task of bot.tasks ?? []) if (task.threadId === threadId) for (const name of task.purgeUploads ?? []) found.attachments.add(name);
    noted.delete(threadId);
    noted.set(threadId, found);
    if (noted.size > MAX_NOTED) noted.delete(noted.keys().next().value!);
  }

  /** On a Team Cloud each member's picture is named in their own people/<person>/profile.json. */
  function memberPictures(): string {
    const people = join(dataDir, "people");
    return entries(people).map((person) => {
      try { return readFileSync(join(people, person, "profile.json"), "utf8"); } catch (error) { if (absent(error)) return ""; throw error; }
    }).join("\n");
  }

  /** True when every name is gone, absent, or rightly kept; false when a read or a delete failed. */
  function removeUploads(names: ReadonlySet<string>): boolean {
    if (!names.size) return true;
    const kept = deps.keptAttachments();
    if (!kept) { warn("delete leftovers: uploads stayed behind: what still uses them cannot be read right now"); return false; }
    const pictures = memberPictures();
    let complete = true;
    for (const name of names) {
      const path = join(attachments, name);
      if (name.includes("..") || basename(name) !== name || kept.has(name) || pictures.includes(name) || !plainlyUnder(dataDir, path)) continue;
      attempt(`the upload ${name}`, () => {
        try {
          if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || deps.threadsReferencing(name).length) return;
          if (deps.deleteAttachment(name) === false) throw new Error("it is still on disk");
        } catch (error) { complete = false; throw error; }
      });
    }
    return complete;
  }

  function removeAttachments(names: ReadonlySet<string>): void { removeUploads(names); }

  /** True when every session is gone or still resumed elsewhere; `going` is the thread whose own records do not keep its sessions. */
  function removeSessions(sessions: ReadonlySet<string>, going?: string): boolean {
    if (!sessions.size) return true;
    const resumed = new Set(deps.store.bots.flatMap((bot) => [...(bot.threadId === going ? [] : cursorsOf(bot.resumeCursors)), ...(bot.tasks ?? []).flatMap((task) => (task.threadId === going ? [] : cursorsOf(task.resumeCursors)))]));
    const ended = [...sessions].filter((session) => !resumed.has(session));
    const ids = new Set(ended.filter((session) => WHOLE_SESSION_ID.test(session)).map((session) => session.toLowerCase()));
    const files = ended.filter((session) => isAbsolute(session));
    if (!ids.size && !files.length) return true;
    const folders = deps.engineFolders();
    let complete = true;
    const usable = (root: string) => relative(dataDir, resolve(root)).startsWith("..") || (plainlyUnder(dataDir, root) && realFolder(root));
    const inside = (roots: readonly string[], remove: (root: string) => void) => {
      for (const root of roots) complete = attempt(`engine sessions in ${root}`, () => { if (usable(root)) remove(root); }) && complete;
    };
    if (ids.size) {
      inside(folders.claude, (root) => void removeClaudeSessions(root, ids));
      inside(folders.codex, (root) => void removeCodexSessions(root, ids));
    }
    for (const file of files) complete = attempt(`the engine session ${file}`, () => void removePiSession(folders.pi.filter(usable), file)) && complete;
    return complete;
  }

  function removeBoxUploads(threadId: string): boolean {
    if (!ID.test(threadId)) return true;
    const root = join(dataDir, "box-uploads");
    return attempt(`box uploads of ${threadId}`, () => { for (const bot of entries(root)) removeUnder(dataDir, join(root, bot, threadId)); });
  }

  function removeBot(botId: string): void {
    if (!ID.test(botId) || isLayerId(botId)) return;
    attempt(`checkpoints of ${botId}`, () => void removeUnder(dataDir, join(dataDir, "checkpoints", botId)));
    attempt(`box uploads of ${botId}`, () => void removeUnder(dataDir, join(dataDir, "box-uploads", botId)));
    const live = new Set(deps.store.bots.map((bot) => bot.id));
    attempt(`memory layers of ${botId}`, () => {
      for (const layer of entries(join(dataDir, "workspaces"))) {
        if (!isLayerId(layer) || baseBotId(layer) !== botId || live.has(layer)) continue;
        attempt(`the memory layer ${layer}`, () => removeMemoryLayer(dataDir, layer, deps.layers));
      }
    });
  }

  function flush(): void {
    scheduled = false;
    const threads = new Map(gone);
    const bots = [...goneBots];
    gone.clear();
    goneBots.clear();
    attempt("uploads", () => removeAttachments(new Set([...threads.values()].flatMap((found) => [...found.attachments]))));
    attempt("engine sessions", () => removeSessions(new Set([...threads.values()].flatMap((found) => [...found.sessions]))));
    for (const threadId of threads.keys()) removeBoxUploads(threadId);
    for (const botId of bots) removeBot(botId);
  }

  function schedule(): void {
    if (scheduled) return;
    scheduled = true;
    defer(() => attempt("leftovers", flush));
  }

  deps.store.threadsGoing = (threadIds) => {
    for (const threadId of new Set(threadIds)) attempt(`leftovers of ${threadId}`, () => note(threadId));
  };
  deps.store.threadSessions = (threadId) => (ID.test(threadId) ? [...sessionsOf(threadId)] : []);
  const finished = (what: string, step: () => boolean): boolean => {
    let complete = false;
    attempt(what, () => { complete = step(); });
    return complete;
  };
  const removeSkills = (threadId: string) => attempt(`skill records of ${threadId}`, () => deps.dropThreadSkills?.(threadId));
  deps.store.removeThreadLeftovers = (threadId, saved) => [
    removeSkills(threadId),
    finished(`uploads of ${threadId}`, () => removeUploads(new Set(saved.uploads))),
    finished(`engine sessions of ${threadId}`, () => removeSessions(new Set(saved.sessions), threadId)),
    removeBoxUploads(threadId),
  ].every(Boolean);
  deps.store.onChange((change) => {
    if (change.type === "thread.deleted" && change.threadId) {
      if (!deps.store.trashedThreadIds().has(change.threadId)) removeSkills(change.threadId);
      if (!ID.test(change.threadId)) return;
      gone.set(change.threadId, noted.get(change.threadId) ?? { attachments: new Set(), sessions: new Set() });
      noted.delete(change.threadId);
      schedule();
    } else if (change.type === "bot.deleted" && change.botId) {
      goneBots.add(change.botId);
      schedule();
    }
  });

  return { flush };
}
