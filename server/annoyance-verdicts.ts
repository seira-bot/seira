// The decision model's verdicts on the owner's messages, under <data>/usage/annoyance/ (0600): which send, how annoyed, about
// what, and a keyed hash of the words, so the same words are never sent twice. Never a word of a message, nor a plain hash,
// which would let someone guess a short one.
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { ANNOYANCE_QUESTIONS_VERSION, type AnnoyanceAim } from "./decider/annoyance.ts";

export interface AnnoyanceVerdict {
  /** 0 is not annoyed, 3 is very annoyed. */
  level: number;
  aim: AnnoyanceAim;
}

interface VerdictRow extends AnnoyanceVerdict {
  v: number;
  threadId: string;
  send: string;
  hash: string;
}

export interface SentMessage { threadId: string; send?: string }

const DIR = join("usage", "annoyance");
const FILE = "verdicts.jsonl";
const KEY_FILE = "hash.key";
const KEY_BYTES = 32;
const AIMS: ReadonlySet<unknown> = new Set<AnnoyanceAim>(["bot", "other", "nothing"]);

export const annoyedAtBot = (verdict: AnnoyanceVerdict): boolean => verdict.aim === "bot" && verdict.level >= 1;

const isRow = (value: unknown): value is VerdictRow => {
  const row = value as VerdictRow | null;
  return typeof row === "object" && row !== null && typeof row.threadId === "string" && typeof row.send === "string" && typeof row.hash === "string"
    && Number.isInteger(row.level) && row.level >= 0 && row.level <= 3 && AIMS.has(row.aim);
};

const idOf = (threadId: string, send: string) => JSON.stringify([threadId, send]);

/** The verdicts of today's questions. */
export function readVerdicts(dataDir: string) {
  const bySend = new Map<string, AnnoyanceVerdict>(), byHash = new Map<string, AnnoyanceVerdict>();
  let text = "";
  try { text = readFileSync(join(dataDir, DIR, FILE), "utf8"); } catch {}
  for (const line of text.split("\n")) {
    try {
      const row: unknown = line ? JSON.parse(line) : null;
      if (!isRow(row) || row.v !== ANNOYANCE_QUESTIONS_VERSION) continue;
      const verdict = { level: row.level, aim: row.aim };
      bySend.set(idOf(row.threadId, row.send), verdict);
      byHash.set(row.hash, verdict);
    } catch {}
  }
  return {
    of: (message: SentMessage): AnnoyanceVerdict | undefined => (message.send ? bySend.get(idOf(message.threadId, message.send)) : undefined),
    byHash: (hash: string): AnnoyanceVerdict | undefined => byHash.get(hash),
  };
}

/** The hash key, made on first use. It throws when it can't be kept, so nothing is judged whose words can't be known again. */
export function verdictHasher(dataDir: string): (words: string) => string {
  const file = join(dataDir, DIR, KEY_FILE);
  let key: Buffer | null = null;
  try { key = readFileSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (key?.length !== KEY_BYTES) {
    key = randomBytes(KEY_BYTES);
    mkdirSync(join(dataDir, DIR), { recursive: true, mode: 0o700 });
    writeFileSync(file, key, { mode: 0o600 });
  }
  const held = key;
  return (words) => createHmac("sha256", held).update(words).digest("hex");
}

/** Throws when a verdict could not be kept, before any message is sent for one. */
export async function readyVerdicts(dataDir: string): Promise<void> {
  await appendFile(join(dataDir, DIR, FILE), "", { mode: 0o600 });
}

export async function keepVerdict(dataDir: string, messages: readonly Required<SentMessage>[], hash: string, verdict: AnnoyanceVerdict): Promise<void> {
  const rows = messages.map(({ threadId, send }): VerdictRow => ({ v: ANNOYANCE_QUESTIONS_VERSION, threadId, send, hash, level: verdict.level, aim: verdict.aim }));
  await appendFile(join(dataDir, DIR, FILE), rows.map((row) => JSON.stringify(row) + "\n").join(""), { mode: 0o600 });
}
