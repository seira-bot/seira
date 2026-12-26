// Security: every member reads "only you, not Acme's admins", and a Team Cloud's export is its Owner's. So the export leaves
// out what is one member's alone, decided from the records of who opened each conversation, never from a line's text.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { isLayerId, layerAudience } from "./audience.ts";
import { CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY } from "./cloud-sharing.ts";
import { routineHome } from "./routine-home.ts";

const PERSON = /^p_[\w-]{22}$/;
const MARKERS: ReadonlySet<string> = new Set([CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY]);
const IN_CHUNK = 500;

export interface TeamPrivacy {
  /** The conversations that are one member's alone. */
  threads: ReadonlySet<string>;
  /** Each member's own Seira: everything of it is theirs. */
  bots: ReadonlySet<string>;
  /** Files in attachments/ only those conversations, or a member's unsent uploads, use. */
  attachments: ReadonlySet<string>;
}

type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
function readJson(file: string): unknown {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(record) : []);
const ownBot = (bot: Row): boolean => record(bot.defaultBot) && typeof bot.defaultBot.person === "string" && bot.defaultBot.person.trim() !== "";

/** What a Team Cloud's export must leave out; null anywhere else, where nothing is left out. */
/** True on a Team Cloud, where an export leaves out each member's private data. The same test `teamPrivateThreads` starts with. */
export function teamCloudBackup(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SEIRA_CLOUD_ROLE === "team";
}

export function teamPrivateThreads(files: { starters: string; groups: string; bots: string }, env: NodeJS.ProcessEnv = process.env): TeamPrivacy | null {
  if (!teamCloudBackup(env)) return null;
  const rooms = new Set<string>();
  for (const group of rows(readJson(files.groups))) {
    if (typeof group.threadId === "string") rooms.add(group.threadId);
    for (const task of rows(group.tasks)) if (typeof task.threadId === "string") rooms.add(task.threadId);
  }
  const threads = new Set<string>();
  const starters = readJson(files.starters);
  for (const [threadId, person] of Object.entries(record(starters) ? starters : {})) {
    if (typeof person === "string" && PERSON.test(person) && !MARKERS.has(person) && !rooms.has(threadId)) threads.add(threadId);
  }
  const bots = new Set<string>();
  for (const bot of rows(readJson(files.bots))) {
    if (!ownBot(bot) || typeof bot.id !== "string") continue;
    bots.add(bot.id);
    if (typeof bot.threadId === "string") threads.add(bot.threadId);
    for (const task of rows(bot.tasks)) if (typeof task.threadId === "string") threads.add(task.threadId);
  }
  return { threads, bots, attachments: new Set() };
}

const memberLayer = (id: string): boolean => isLayerId(id) && layerAudience(id).startsWith("member:");

/** A path in the data folder that is one member's: their folder under people/, their inbox, a file only their chats use,
 * or anything named for one of their conversations, their layers or their own bot, wherever it is kept. */
export function omittedAsTeamPrivate(path: string, privacy: TeamPrivacy): boolean {
  if (/^(?:people(?:\/|$)|person-inbox\.json)/.test(path)) return true;
  // No record says which member a WhatsApp chat is for, and the people in it never joined the team. So all of it stays
  // out: the chats, and the file of the numbers, which names the people that a rule or Keep private is about.
  if (/^wa(?:\/|$)/.test(path)) return true;
  // Whole copies of a file, with the parts that the export leaves out: what a save that was cut short leaves behind
  // (atomic.ts), and content set aside because it could not be read (unreadable-bots.ts, unreadable-aside.ts).
  if (/^[^/]+\.(?:\d+\.[0-9a-f-]+\.tmp|(?:damaged|unreadable)-[0-9a-f]+)$/.test(path)) return true;
  const attachment = /^attachments\/([^/]+)$/.exec(path)?.[1];
  if (attachment && privacy.attachments.has(attachment)) return true;
  return path.split("/").some((part) => {
    const name = part.replace(/\.[^-]*$/, "");
    return memberLayer(name) || privacy.bots.has(name) || privacy.threads.has(name);
  });
}

/** bots.json without members' own bots and without the private conversations' tasks. */
export function withoutTeamPrivate(bots: unknown, privacy: TeamPrivacy): unknown {
  if (!Array.isArray(bots)) return bots;
  return bots.filter((bot) => !(record(bot) && typeof bot.id === "string" && privacy.bots.has(bot.id))).map((bot) => (record(bot) && Array.isArray(bot.tasks)
    ? { ...bot, tasks: bot.tasks.filter((task) => !(record(task) && typeof task.threadId === "string" && privacy.threads.has(task.threadId))) }
    : bot));
}

/** published-pages.json without the pages of members' own bots and private chats: a record holds a page's title and its
 * link. A page shown in a shared chat too stays, without its private cards. */
export function pagesWithoutTeamPrivate(value: unknown, privacy: TeamPrivacy): unknown {
  const isPrivate = (id: unknown) => typeof id === "string" && (privacy.threads.has(id) || privacy.bots.has(id));
  const pages = rows(record(value) ? value.pages : null).flatMap((page) => {
    const cards = rows(page.cards), shared = cards.filter((card) => !isPrivate(card.threadId));
    const own = isPrivate(page.botId) || (record(page.copyOf) && isPrivate(page.copyOf.threadId)) || String(page.source).split(/[\\/:]/).some(isPrivate);
    return own || (cards.length > 0 && shared.length === 0) ? [] : [{ ...page, cards: shared }];
  });
  return { version: 1, pages };
}

/** routines.json without the routines that live in a member's private chat (routine-home.ts) and without any run that
 * names a private conversation: a run carries its prompt and what it wrote. `bots` is bots.json, as stored. */
export function routinesWithoutTeamPrivate(value: unknown, bots: unknown, privacy: TeamPrivacy, workflowRuns: ReadonlySet<string> = new Set()): unknown {
  if (!record(value)) return value;
  const tasks = new Map<string, { title: string; askedAt?: number }>();
  for (const bot of rows(bots)) for (const task of rows(bot.tasks)) {
    if (typeof task.threadId === "string" && typeof task.title === "string") tasks.set(task.threadId, { title: task.title, ...(typeof task.askedAt === "number" ? { askedAt: task.askedAt } : {}) });
  }
  const privateTo = (threadId: string) => (privacy.threads.has(threadId) ? threadId : null);
  const names = (row: Row, keys: readonly string[]) => keys.some((key) => typeof row[key] === "string" && privacy.threads.has(row[key] as string));
  const routines = rows(value.routines).filter((routine) => !privacy.bots.has(String(routine.botId)) && !mentions(routine.workflowBotIds, privacy.bots) && routineHome(routine, { privateTo, task: (_bot, threadId) => tasks.get(threadId) }) === null);
  const kept = new Set(routines.map((routine) => routine.id));
  const runs = rows(value.runs).filter((run) => kept.has(run.routineId) && !workflowRuns.has(String(run.id)) && !mentions(run.workflowBotIds, privacy.bots) && !names(run, ["threadId", "resultsThreadId", "sourceThreadId", "executionThreadId"]));
  return { ...value, ...(Array.isArray(value.routines) ? { routines } : {}), ...(Array.isArray(value.runs) ? { runs } : {}) };
}

function chunks(ids: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let at = 0; at < ids.length; at += IN_CHUNK) out.push(ids.slice(at, at + IN_CHUNK));
  return out;
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function deleteWhereIn(db: DatabaseSync, table: string, column: string, ids: readonly string[]): void {
  if (!hasTable(db, table)) return;
  for (const chunk of chunks(ids)) db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${chunk.map(() => "?").join(", ")})`).run(...chunk);
}

function selectWhereIn(db: DatabaseSync, table: string, select: string, column: string, ids: readonly string[]): string[] {
  if (!hasTable(db, table)) return [];
  const found: string[] = [];
  for (const chunk of chunks(ids)) {
    for (const row of db.prepare(`SELECT ${select} AS id FROM ${table} WHERE ${column} IN (${chunk.map(() => "?").join(", ")})`).all(...chunk)) {
      if (typeof row.id === "string") found.push(row.id);
    }
  }
  return found;
}

/** A snapshot database with the private conversations' rows gone, then rebuilt so neither a search index nor a freed page
 * still holds their words. Only ever a snapshot copy, never the live database. */
function strip(file: string, remove: (db: DatabaseSync) => void): void {
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN");
    try { remove(db); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; }
    for (const index of ["messages_fts", "memory_fts"]) if (hasTable(db, index)) db.exec(`INSERT INTO ${index}(${index}) VALUES('rebuild')`);
    db.exec("VACUUM");
  } finally {
    db.close();
  }
}

const ATTACHMENT = /attachments(?:\/|\\)+([A-Za-z0-9][\w.-]{0,200})/g;
const attachmentsIn = (text: string): string[] => [...text.matchAll(ATTACHMENT)].map((match) => match[1]!);

const uploadNames = (value: unknown): string[] => (Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : []);

function uploadedByMembers(root: string): string[] {
  const people = join(root, "people");
  if (!existsSync(people)) return [];
  return readdirSync(people).flatMap((person) => uploadNames(readJson(join(people, person, "uploads.json"))));
}

/** A member's file stays only if something the team keeps uses it: a line left in the snapshot, or a bot's or room's picture. */
export function teamPrivateAttachments(root: string, messages: string, privacy: TeamPrivacy, whiteboards?: string, documents?: string): ReadonlySet<string> {
  const candidates = new Set(uploadedByMembers(root));
  const kept = new Set<string>();
  for (const file of ["bots.json", "groups.json"]) {
    try { for (const name of attachmentsIn(readFileSync(join(root, file), "utf8"))) kept.add(name); } catch { /* none yet */ }
  }
  if (existsSync(messages)) {
    const db = new DatabaseSync(messages, { readOnly: true });
    try {
      for (const row of db.prepare("SELECT thread_id AS thread, json FROM messages").all()) {
        const names = attachmentsIn(String(row.json));
        for (const name of names) (privacy.threads.has(String(row.thread)) ? candidates : kept).add(name);
      }
    } finally { db.close(); }
  }
  if (whiteboards && existsSync(whiteboards)) {
    const db = new DatabaseSync(whiteboards, { readOnly: true });
    try {
      const boards = hasTable(db, "boards") ? db.prepare("SELECT id, thread_id AS thread FROM boards").all() : [];
      const threadOf = new Map(boards.map((row) => [String(row.id), String(row.thread)]));
      const note = (board: unknown, name: unknown) => {
        if (typeof name !== "string" || !name) return;
        (privacy.threads.has(threadOf.get(String(board)) ?? "") ? candidates : kept).add(name);
      };
      if (hasTable(db, "board_attachments")) for (const row of db.prepare("SELECT board_id, name FROM board_attachments").all()) note(row.board_id, row.name);
      if (hasTable(db, "elements")) for (const row of db.prepare("SELECT board_id, attachment FROM elements WHERE attachment IS NOT NULL").all()) note(row.board_id, row.attachment);
    } finally { db.close(); }
  }
  if (documents && existsSync(documents)) {
    const db = new DatabaseSync(documents, { readOnly: true });
    try {
      if (hasTable(db, "document_pictures")) {
        for (const row of db.prepare("SELECT p.name AS name, d.thread_id AS thread FROM document_pictures p JOIN documents d ON d.id = p.document_id").all()) {
          (privacy.threads.has(String(row.thread)) ? candidates : kept).add(String(row.name));
        }
      }
      if (hasTable(db, "document_pending_pictures")) {
        for (const row of db.prepare("SELECT name, thread_id AS thread FROM document_pending_pictures").all()) if (privacy.threads.has(String(row.thread))) candidates.add(String(row.name));
      }
    } finally { db.close(); }
  }
  return new Set([...candidates].filter((name) => !kept.has(name)));
}

/** The snapshot copies of the message and runtime databases, without the private conversations. */
/** Returns the ids of the workflow runs it removed: each is also a routine run id. */
export function stripTeamPrivate(snapshot: { messages: string; runtime: string; workflows?: string; whiteboards?: string; documents?: string }, privacy: TeamPrivacy): Set<string> {
  const threads = [...privacy.threads];
  strip(snapshot.messages, (db) => {
    for (const table of ["messages", "thread_state", "chat_followups", "notification_log"]) deleteWhereIn(db, table, "thread_id", threads);
    // A notification of a shared conversation can name a request of a private one.
    if (db.prepare("SELECT 1 FROM pragma_table_info('notification_log') WHERE name = 'asked_in'").get()) db.exec("UPDATE notification_log SET asked_in = NULL");
    // A tool's saved answer, kept only so a retried call repeats it: nothing says whose chat it came from.
    if (hasTable(db, "command_receipts")) db.exec("DELETE FROM command_receipts");
    if (!hasTable(db, "memory_files")) return;
    const indexed = db.prepare("SELECT DISTINCT bot_id AS id FROM memory_files").all().map((row) => String(row.id));
    deleteWhereIn(db, "memory_files", "bot_id", indexed.filter((id) => memberLayer(id) || privacy.bots.has(id)));
  });
  strip(snapshot.runtime, (db) => {
    const assignments = [...new Set([
      ...selectWhereIn(db, "assignments", "id", "requester_thread_id", threads),
      ...selectWhereIn(db, "assignments", "id", "assignee_thread_id", threads),
    ])];
    deleteWhereIn(db, "assignment_events", "assignment_id", assignments);
    deleteWhereIn(db, "inbox", "assignment_id", assignments);
    deleteWhereIn(db, "inbox", "owner_thread_id", threads);
    deleteWhereIn(db, "assignments", "id", assignments);
    deleteWhereIn(db, "subagent_groups", "thread_id", threads);
    for (const table of ["subagent_group_grants", "subagent_group_providers"]) if (hasTable(db, table)) db.exec(`DELETE FROM ${table}`);
  });
  if (snapshot.whiteboards) strip(snapshot.whiteboards, (db) => {
    const boards = selectWhereIn(db, "boards", "id", "thread_id", threads);
    for (const table of ["elements", "board_attachments", "tombstones", "writes"]) deleteWhereIn(db, table, "board_id", boards);
    deleteWhereIn(db, "boards", "id", boards);
  });
  if (snapshot.documents) strip(snapshot.documents, (db) => {
    for (const table of ["document_writes", "document_guest_writes", "document_versions"]) deleteWhereIn(db, table, "document_id", selectWhereIn(db, "documents", "id", "thread_id", threads));
    deleteWhereIn(db, "sheet_writes", "sheet_id", selectWhereIn(db, "sheets", "id", "thread_id", threads));
    if (hasTable(db, "document_pictures")) deleteWhereIn(db, "document_pictures", "document_id", selectWhereIn(db, "documents", "id", "thread_id", threads));
    for (const table of ["documents", "document_pending_pictures", "sheets"]) deleteWhereIn(db, table, "thread_id", threads);
  });
  const removed = new Set<string>();
  if (snapshot.workflows) strip(snapshot.workflows, (db) => { for (const id of stripWorkflows(db, privacy)) removed.add(id); });
  return removed;
}

const mentions = (ids: unknown, privateIds: ReadonlySet<string>): boolean => Array.isArray(ids) && ids.some((id) => typeof id === "string" && privateIds.has(id));

/** A workflow of a member's own bot, and every run that used a member's own bot or private conversation: a run holds each bot's step outputs. */
function stripWorkflows(db: DatabaseSync, privacy: TeamPrivacy): string[] {
  let removedRuns: string[] = [];
  const parse = (json: unknown): Row => {
    try { const value: unknown = JSON.parse(String(json)); return record(value) ? value : {}; } catch { return {}; }
  };
  const ownBotStep = (graph: unknown) => record(graph) && rows(graph.steps).some((step) => typeof step.botId === "string" && privacy.bots.has(step.botId));
  const privateWorkflows = hasTable(db, "workflows") ? db.prepare("SELECT id, json FROM workflows").all().filter((row) => ownBotStep(parse(row.json))).map((row) => String(row.id)) : [];
  if (hasTable(db, "workflow_runs")) {
    const privateRuns = db.prepare("SELECT run_id, workflow_id, json FROM workflow_runs").all().filter((row) => {
      const run = parse(row.json);
      const threads = record(run.threads) ? run.threads : {};
      return privateWorkflows.includes(String(row.workflow_id)) || ownBotStep(run.graph) || mentions(run.botIds, privacy.bots)
        || Object.keys(threads).some((botId) => privacy.bots.has(botId))
        || Object.values(threads).some((threadId) => typeof threadId === "string" && privacy.threads.has(threadId));
    }).map((row) => String(row.run_id));
    removedRuns = privateRuns;
    deleteWhereIn(db, "workflow_step_runs", "run_id", privateRuns);
    deleteWhereIn(db, "workflow_runs", "run_id", privateRuns);
  }
  deleteWhereIn(db, "workflows", "id", privateWorkflows);
  if (hasTable(db, "workflow_creators")) db.exec("DELETE FROM workflow_creators");
  return removedRuns;
}

export const TEAM_PRIVATE_NOTE = "Members' private chats are theirs alone and are not in this export: their conversations, what bots remember from them, their own Seira and their About you stay out.";

export const TEAM_WHATSAPP_NOTE = "WhatsApp chats and the settings of each number are not in this export: they can be private to a member.";
