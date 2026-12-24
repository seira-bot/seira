// How often the owner's own messages show annoyance, kept as counts under <data>/usage/annoyance/ (0600): when, in which
// conversation and how many signs of each kind. Never a word of the message, a hash of it, or who else wrote.
import { appendFile, mkdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ANNOYANCE_MIN_MESSAGES, type AnnoyanceGroup, type AnnoyanceView } from "../shared/usage-annoyance.ts";
import { splitTranscriptCitations } from "../src/lib/citations.ts";
import { withoutPastes } from "./host/devs-report-rows.ts";
import { annoyedAtBot, readVerdicts } from "./annoyance-verdicts.ts";
import { annoyanceSignals, type AnnoyanceSignals } from "./annoyance-signals.ts";
import { modelVersion } from "./model-version.ts";
import { monthKey, monthsBetween, type UsageRow } from "./usage-ledger.ts";
import { ledgerRows } from "./usage-trace/ledger.ts";

export interface AnnoyanceRow {
  at: string;
  threadId: string;
  /** The app's id for the send, which finds the message again if the owner asks for a check. */
  send?: string;
  /** Only the kinds that were found; absent on a message without any. */
  signals?: Partial<AnnoyanceSignals>;
}

const DIR = join("usage", "annoyance");
const DAY_MS = 24 * 60 * 60_000;
/** How long before a message its turn may have started. */
const BEFORE_MS = 31 * DAY_MS;
/** How long after the range a turn that was running then may be booked. */
const AFTER_MS = 2 * DAY_MS;
/** A longer message is mostly pasted text. */
const READ_CHARS = 8_000;

/** The composer puts what it attaches after the typed text (composeMessage in src/lib/composer-attachments.ts). */
const ATTACHED = /(?:^|\n\n)(?:<pasted-text[\s>]|<attached-(?:file|image)\s|<!--seira-citation-v1:)/;
/** A link's label is the title of the page or thread it opens. */
const LINK_LABEL = /\[(?:\\.|[^\\\]\n]){0,300}\]\([^)\n]{0,2000}\)/g;

/** The person's own words in a message: what they typed and their comment on each quote. Never a paste, a file's name, a
 * quote or a title, which can be anyone's. */
export function ownTypedWords(message: string): string {
  const attached = ATTACHED.exec(message);
  const typed = message.slice(0, attached?.index).slice(0, READ_CHARS).replace(LINK_LABEL, " ").trim();
  if (!attached) return typed;
  const comments = splitTranscriptCitations(withoutPastes(message.slice(attached.index))).citations.map((citation) => citation.comment ?? "");
  return [typed, ...comments].filter(Boolean).join("\n");
}

const isRow = (value: unknown): value is AnnoyanceRow => {
  const row = value as AnnoyanceRow | null;
  return typeof row === "object" && row !== null && typeof row.at === "string" && typeof row.threadId === "string" && (row.send === undefined || typeof row.send === "string")
    && (row.signals === undefined || (typeof row.signals === "object" && row.signals !== null));
};

const annoyed = (row: AnnoyanceRow): boolean => Object.values(row.signals ?? {}).some((count) => typeof count === "number" && count > 0);

export function createAnnoyanceRecord(dataDir: string, now: () => number = Date.now) {
  let writing: Promise<void> = Promise.resolve();
  return {
    now,
    /** Counts the owner's own words in one message sent at `at`; a message without any is not counted. The caller proves that it was the owner. It never fails: the message is sent already. */
    note(threadId: string, text: string, at: number, send?: string): void {
      writing = writing.then(async () => {
        const words = ownTypedWords(text);
        if (!words) return;
        const signals = Object.fromEntries(Object.entries(annoyanceSignals(words.slice(0, READ_CHARS))).filter(([, count]) => count > 0));
        const row: AnnoyanceRow = { at: new Date(at).toISOString(), threadId, ...(send ? { send } : {}), ...(Object.keys(signals).length ? { signals } : {}) };
        await mkdir(join(dataDir, DIR), { recursive: true, mode: 0o700 });
        await appendFile(join(dataDir, DIR, `${monthKey(new Date(at))}.jsonl`), JSON.stringify(row) + "\n", { mode: 0o600 });
      }).catch(() => {});
    },
    flush: () => writing,
  };
}

export type AnnoyanceRecord = ReturnType<typeof createAnnoyanceRecord>;

function readRows(dataDir: string, range: { from: Date; to: Date }): AnnoyanceRow[] {
  const rows: AnnoyanceRow[] = [];
  for (const month of monthsBetween(range.from, range.to)) {
    let text: string;
    try { text = readFileSync(join(dataDir, DIR, `${month}.jsonl`), "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      try {
        const value: unknown = line ? JSON.parse(line) : null;
        if (!isRow(value)) continue;
        const at = Date.parse(value.at);
        if (at >= range.from.getTime() && at <= range.to.getTime()) rows.push(value);
      } catch {}
    }
  }
  return rows;
}

/** The last turn of a conversation that started before `at`: the answer a message is about. The ledger has a running turn once
 * it ends, so until then a message sent into it counts for the turn before that one. */
function turnBefore(turns: readonly { start: number; row: UsageRow }[], at: number): UsageRow | undefined {
  let found: UsageRow | undefined;
  for (const turn of turns) {
    if (turn.start >= at) break;
    found = turn.row;
  }
  return found && at - Date.parse(found.startedAt!) <= BEFORE_MS ? found : undefined;
}

const share = (group: AnnoyanceGroup) => group.annoyed / group.messages;
const ordered = (groups: Map<string, AnnoyanceGroup>) => [...groups.values()].sort((a, b) =>
  Number(b.messages >= ANNOYANCE_MIN_MESSAGES) - Number(a.messages >= ANNOYANCE_MIN_MESSAGES) || share(b) - share(a) || b.messages - a.messages);

/** The period's messages that count, each with the turn before it: one that switches the model out of annoyance counts for the
 * old model, and one with no turn before it counts for nothing. */
export async function countedMessages(dataDir: string, range: { from: Date; to: Date }): Promise<{ row: AnnoyanceRow; turn: UsageRow }[]> {
  const rows = readRows(dataDir, range);
  const asked = new Set(rows.map((row) => row.threadId));
  const turns = new Map<string, { start: number; row: UsageRow }[]>();
  for (const row of rows.length ? await ledgerRows(dataDir, range.from.getTime() - BEFORE_MS, range.to.getTime() + AFTER_MS) : []) {
    // Only a real turn has an id and a start: a helper's job or a cache read has neither. A task of a subagent group did not answer in the chat.
    if (!row.turnId || !row.startedAt || row.groupTask || row.trigger.kind === "helper" || !asked.has(row.threadId)) continue;
    const list = turns.get(row.threadId) ?? [];
    list.push({ start: Date.parse(row.startedAt), row });
    turns.set(row.threadId, list);
  }
  for (const list of turns.values()) list.sort((a, b) => a.start - b.start);
  return rows.flatMap((row) => {
    const turn = turnBefore(turns.get(row.threadId) ?? [], Date.parse(row.at));
    return turn ? [{ row, turn }] : [];
  });
}

/** The period's rates per bot and per model version. */
export async function annoyanceView(dataDir: string, range: { from: Date; to: Date }, rowFor: (row: UsageRow) => UsageRow): Promise<AnnoyanceView> {
  const verdicts = readVerdicts(dataDir);
  const bots = new Map<string, AnnoyanceGroup>(), models = new Map<string, AnnoyanceGroup>();
  const newest = new Map<string, string>();
  const count = (groups: Map<string, AnnoyanceGroup>, key: string, label: string, bad: boolean): AnnoyanceGroup => {
    const group = groups.get(key) ?? { key, label, messages: 0, annoyed: 0 };
    group.messages += 1;
    if (bad) group.annoyed += 1;
    groups.set(key, group);
    return group;
  };
  let messages = 0, total = 0, judged = 0;
  for (const { row, turn } of await countedMessages(dataDir, range)) {
    const verdict = verdicts.of(row);
    if (verdict) judged += 1;
    const bad = verdict ? annoyedAtBot(verdict) : annoyed(row), seen = rowFor(turn), version = modelVersion(turn.model);
    messages += 1;
    if (bad) total += 1;
    const bot = count(bots, `bot:${seen.botId}`, seen.botName || seen.botId, bad);
    const model = count(models, `model:${version.key}`, version.id, bad);
    if (turn.at >= (newest.get(bot.key) ?? "")) { newest.set(bot.key, turn.at); bot.label = seen.botName || seen.botId; }
    if (turn.at >= (newest.get(model.key) ?? "")) { newest.set(model.key, turn.at); model.label = version.id; model.model = turn.model; }
  }
  return { from: range.from.toISOString(), to: range.to.toISOString(), messages, annoyed: total, judged, bots: ordered(bots), models: ordered(models) };
}
