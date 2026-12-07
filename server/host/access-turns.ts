// What a conversation that a limited member reads gave its last turn, and what to do when that shrinks. A turn's context
// (team notes, rooms, todos, recall, the bot's engine home) follows what each member with a grant who reads the
// conversation may see. When that becomes less, a turn that is running stops, and the next turn starts a new engine session,
// so neither a running process nor a resumed session keeps what the readers may no longer see. The last reach of each
// conversation and bot is kept in turn-access.json (mode 0600), so a restart does not forget it.

import { readFileSync } from "node:fs";
import { writeFileAtomic } from "../atomic.ts";

/** What the readers of a conversation may see. "wide": no member with a grant reads it. null: the grants cannot be read,
 * which allows the least. Otherwise one token for each bot level and each room that every limited reader may see. */
export type Reach = null | "wide" | readonly string[];

const RANK: Record<string, number> = { none: 0, view: 1, chat: 2, edit: 3 };
const LEVELS = ["view", "chat", "edit"] as const;
const MAX_ENTRIES = 5000;

/** The tokens of what every reader may see: a bot at the lowest level any of them has, a room only when all of them see it.
 * A bot at "chat" gives the "view" and "chat" tokens, so a higher level is never a loss. */
export function reachTokens(readers: ReadonlyArray<{ level(botId: string): string; group(groupId: string): boolean }>, botIds: readonly string[], groupIds: readonly string[]): string[] {
  const tokens: string[] = [];
  for (const botId of botIds) {
    const rank = Math.min(...readers.map((reader) => RANK[reader.level(botId)] ?? 0));
    for (let index = 0; index < rank; index += 1) tokens.push(`b:${botId}:${LEVELS[index]}`);
  }
  for (const groupId of groupIds) if (readers.every((reader) => reader.group(groupId))) tokens.push(`g:${groupId}`);
  return tokens.sort();
}

/** What the members with a grant who read a conversation may see. `readers` is null when their grants cannot be read. */
export function readersReach(readers: readonly string[] | null, sees: (email: string) => { level(botId: string): string; group(groupId: string): boolean }, botIds: readonly string[], groupIds: readonly string[]): Reach {
  if (readers === null) return null;
  return readers.length ? reachTokens(readers.map(sees), botIds, groupIds) : "wide";
}

/** What a turn in `threadId` may read of another conversation: only what each member with a grant who reads `threadId` may
 * read too. Grants that cannot be read leave the conversation itself. Recall, Recent work and every other path that uses
 * the team host's readableFrom go through this. */
export function readersFrom(threadId: string, readers: readonly string[] | null, sees: (email: string) => { thread(threadId: string): boolean }): (other: string) => boolean {
  if (readers === null) return (other) => other === threadId;
  if (!readers.length) return () => true;
  const sets = readers.map(sees);
  return (other) => other === threadId || sets.every((visible) => visible.thread(other));
}

/** Whether `after` allows less than `before`: grants that became unreadable, a first member with a grant, or a bot level or a
 * room that is gone. */
export function narrower(before: Reach, after: Reach): boolean {
  if (after === null) return before !== null;
  if (before === null || after === "wide") return false;
  if (before === "wide") return true;
  const now = new Set(after);
  return before.some((token) => !now.has(token));
}

export interface RunningTurn { threadId: string; botId: string; stop(): Promise<void> | void }

export interface RunningTurnsDeps {
  /** The direct turns running now: each conversation and its bot. */
  direct: () => Iterable<readonly [string, { id: string }]>;
  /** The room turns running now: each room conversation and the bot that speaks in it. */
  rooms: () => Iterable<readonly [string, { botId: string }]>;
  roomOf: (threadId: string) => { id: string } | null | undefined;
  stopDirect: (botId: string, threadId: string) => Promise<void> | void;
  stopRoom: (roomId: string, threadId: string) => Promise<void> | void;
}

/** Every turn running now, direct and in rooms, with the way to stop it. A room turn whose room is gone is skipped. */
export function runningTurns(deps: RunningTurnsDeps): () => Iterable<RunningTurn> {
  return function* () {
    for (const [threadId, bot] of deps.direct()) yield { threadId, botId: bot.id, stop: () => deps.stopDirect(bot.id, threadId) };
    for (const [threadId, speaker] of deps.rooms()) {
      const room = deps.roomOf(threadId);
      if (room) yield { threadId, botId: speaker.botId, stop: () => deps.stopRoom(room.id, threadId) };
    }
  };
}

export interface AccessTurnsDeps {
  /** Where the last reach is kept. Null off a Team Cloud: nothing is checked. */
  file: string | null;
  reachOf: (threadId: string) => Reach;
  /** The turns running now, each with the way to stop it. */
  running: () => Iterable<RunningTurn>;
  log?: (line: string) => void;
}

export interface AccessTurns {
  /** At the start of a turn: true when the reach became less since the last turn of this bot here, so the turn starts a new
   * engine session. */
  begin(threadId: string, botId: string): boolean;
  /** After a change of grants or sharing: stops each running turn whose reach became less. Returns how many it stopped. */
  changed(): Promise<number>;
}

const keyOf = (threadId: string, botId: string) => `${threadId} ${botId}`;
const same = (a: Reach, b: Reach) => a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((token, index) => token === b[index]));

export function createAccessTurns(deps: AccessTurnsDeps): AccessTurns {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const last = new Map<string, Exclude<Reach, "wide">>();
  if (deps.file) {
    try {
      const parsed = JSON.parse(readFileSync(deps.file, "utf8")) as { version?: unknown; turns?: unknown };
      if (parsed.version === 1 && parsed.turns && typeof parsed.turns === "object") {
        for (const [key, value] of Object.entries(parsed.turns as Record<string, unknown>)) {
          if (value === null) last.set(key, null);
          else if (Array.isArray(value) && value.every((token) => typeof token === "string")) last.set(key, value as string[]);
        }
      }
    } catch {
      // No file yet, or one that cannot be read: every conversation counts as wide, so the next turn of each limited one
      // starts a new session.
    }
  }
  const save = () => {
    if (!deps.file) return;
    try {
      writeFileAtomic(deps.file, `${JSON.stringify({ version: 1, turns: Object.fromEntries(last) })}\n`, { mode: 0o600 });
    } catch (error) {
      log(`turn access: could not save (${error instanceof Error ? error.message : String(error)})`);
    }
  };
  const before = (key: string): Reach => (last.has(key) ? last.get(key)! : "wide");

  return {
    begin(threadId, botId) {
      if (!deps.file) return false;
      const key = keyOf(threadId, botId), was = before(key);
      let now: Reach;
      try { now = deps.reachOf(threadId); } catch { now = null; }
      const reset = narrower(was, now);
      if (!same(was, now)) {
        last.delete(key);
        if (now !== "wide") last.set(key, now);
        while (last.size > MAX_ENTRIES) last.delete(last.keys().next().value!);
        save();
      }
      return reset;
    },
    async changed() {
      if (!deps.file) return 0;
      let stopped = 0;
      // A copy: stopping a turn changes the live list.
      for (const turn of Array.from(deps.running())) {
        let now: Reach;
        try { now = deps.reachOf(turn.threadId); } catch { now = null; }
        if (!narrower(before(keyOf(turn.threadId, turn.botId)), now)) continue;
        try {
          await turn.stop();
          stopped += 1;
        } catch (error) {
          log(`turn access: could not stop a turn (${error instanceof Error ? error.message : String(error)})`);
        }
      }
      return stopped;
    },
  };
}
