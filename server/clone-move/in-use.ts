// Whether anyone used this server. A clone replaces everything at the top of its data folder, and clean-up.ts removes it
// when the clone ends, so what isn't known here to be a new server's own counts as somebody's.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { BotRecord, Store } from "../store.ts";
import { isMemorySeed } from "../workspace.ts";
import { replacedByClone } from "./clean-up.ts";

/** What a server writes by itself, before anyone asks a bot for something: marks, caches and what its first bot saw. */
const OWN_FILES = new Set([
  "always-allow-recovered", "asked-at-filled", "characters-given", "thread-model-copies-cleared",
  "bots.json", "default-bot.json", "owner-routines.json", "starter-awake.json", "first-hour.json", "app-suggestions.json", "helper-suggestion.json", "setting-nudges.json", "no-ai-notices.json",
  "announcements.json", "claude-cost-history.json", "connection-health.json", "mcp-health.json", "perf-timings.json", "plan-usage-history.json",
  "memory-upkeep.json", "skill-review.json", "rhythm.json", "room-reads.json", "server-users.json", "person-names.json", "person-languages.json", "time-zone.json",
  "push-devices.json", "push-activity.json", "server-update.json", "server-restart-request.json", "update-hold-notice.json", "app-settings-undo.json",
]);
/** `events`, `native`, `knowledge-activity` and `memory-journal` are logs of chats and memories, which are looked for themselves. */
const OWN_FOLDERS = new Set(["admin-activity", "doctor-backups", "events", "hook-tokens", "knowledge-activity", "logs", "memory-journal", "native", "tmp", ".tmp", "usage"]);
const SPARE_CONFIG = /^config\.json\.bak\./u;
/** The tables that hold what a person made or asked for. */
const WORK_TABLES: Readonly<Record<string, readonly string[]>> = {
  "messages.db": ["chat_followups"],
  "runtime.db": ["assignments", "inbox", "subagent_groups"],
  "workflows.db": ["workflows", "workflow_proposals", "workflow_runs"],
  "whiteboards.db": ["boards"],
  "documents.db": ["documents", "sheets"],
  "bursts.db": ["bursts"],
  "ai-import/import.db": ["jobs", "receipts"],
};
const DATABASE_FILE = /^(.*\.db)(?:-wal|-shm)?$/u;
/** A bot's first files: its instructions, empty while the bot has none, and their history. */
const FIRST_BOT_FILES = /^bots\/[^/]+\/(?:SOUL\.md|history\.ndjson)$/u;
/** The nightly upkeep writes it, with the same words for every bot. */
const FIRST_MEMORY = /^workspaces\/[^/]+\/MEMORY\.md$/u;

/** What a new server's one bot has. Its name, look and model are quick choices that a person makes in the first minute. */
const FIRST_BOT_FIELDS = new Set<string>([
  "id", "threadId", "name", "soulHash", "notifications", "color", "unread", "modelSelection", "resumeCursors", "createdAt", "tasks", "chiefOfStaff", "hidden", "defaultBot",
  "sidebarHidden", "welcomed", "visibility", "autoApprove", "approvalMode", "lastMessageAt", "mascotFaceColor", "mascotAccessories", "mascotExpression", "mascotBody", "mascotPersonality",
  // What it does at the moment, which a restart writes even for a bot that never did anything.
  "activity", "busy",
]);
const nothing = (value: unknown): boolean => value === undefined || value === null || value === "" || value === false || (typeof value === "object" && Object.keys(value).length === 0);
const isFirstBot = (bot: BotRecord) => Boolean(bot.defaultBot) && Object.entries(bot).every(([field, value]) => FIRST_BOT_FIELDS.has(field) || nothing(value));

export interface InUseDeps {
  dataDir: string;
  store: Pick<Store, "bots" | "groups" | "messagesFor">;
  /** Routines, webhooks and the like, on or off. */
  automations(): number;
}

function databaseInUse(path: string, tables: readonly string[]): boolean {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return tables.some((table) => db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined);
  } finally {
    db.close();
  }
}

/** The first file under `path` that isn't a new server's own, as a path from the data folder. */
function foreign(dataDir: string, path: string): string | null {
  const full = join(dataDir, path), entry = lstatSync(full);
  if (entry.isSymbolicLink()) return `${path}, a link to another place`;
  if (OWN_FOLDERS.has(path)) return entry.isDirectory() ? null : path;
  if (entry.isDirectory()) {
    for (const name of readdirSync(full)) {
      const found = foreign(dataDir, `${path}/${name}`);
      if (found) return found;
    }
    return null;
  }
  if (!entry.isFile()) return path;
  const database = DATABASE_FILE.exec(path)?.[1];
  if (database && WORK_TABLES[database]) return database !== path || !databaseInUse(full, WORK_TABLES[database]) ? null : path;
  if (OWN_FILES.has(path) || SPARE_CONFIG.test(path) || FIRST_BOT_FILES.test(path)) return null;
  if (FIRST_MEMORY.test(path) && isMemorySeed(readFileSync(full, "utf8"))) return null;
  return path.endsWith(".json") && ["[]", "{}"].includes(readFileSync(full, "utf8").trim()) ? null : path;
}

/** What a clone to this server would replace, for a sentence; null on a new server. */
export function inUse({ dataDir, store, automations }: InUseDeps): string | null {
  const [first, ...others] = store.bots;
  if (others.length) return "more than one bot";
  if (store.groups.length) return "a room";
  if (automations() > 0) return "a routine or a trigger";
  if (first && (!isFirstBot(first) || (first.tasks?.length ?? 0) > 1 || store.messagesFor(first.threadId).some((message) => message.role === "user"))) return "a bot that was used or set up";
  for (const name of replacedByClone(dataDir)) {
    try {
      const found = foreign(dataDir, name);
      if (found) return `the file ${found}`;
    } catch {
      // A file that went meanwhile is nobody's. What can't be read counts as somebody's.
      if (existsSync(join(dataDir, name))) return `the file ${name}`;
    }
  }
  return null;
}
