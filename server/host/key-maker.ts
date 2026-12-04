// Whether the person who made a Bot API key may still use it, on a Team Cloud. The answer comes from the Admin's roster
// answer about that person in this run (keyMakerRoster): its role decides, and its age must stay under KEY_MAKER_WORD_MS.
// The roster check asks about every maker of a key that still works, with or without a session (cloud-team-roster.ts).
// A pairing, a live session's scopes and the saved team directory (team-people.ts) never give a maker a role or a newer
// word; the directory can only refuse, when it does not name the maker, says they left, or cannot be read.

import { MACHINE_MINTER } from "../bot-api-host.ts";
import type { TeamRole } from "../cloud-team.ts";

export interface KeyMakerPerson { email: string; role: TeamRole; lastSeenAt: number; leftAt?: number }
/** The Admin's roster answer about a maker in this run: the role it named, and when the answer came. */
export interface KeyMakerAnswer { role: TeamRole; at: number }

/** How old the Admin's last word about a key's maker may be. The roster check asks every 5 minutes, so only an Admin that
 * stays silent for a day stops the keys, until its next answer. */
export const KEY_MAKER_WORD_MS = 24 * 60 * 60_000;

export interface KeyMakerDeps {
  /** True on a Team Cloud. Off a team, every key works as it did. */
  team: boolean;
  /** Everyone the Admin paired here, the ones who left included. Null when the machine keeps no directory. It can only
   * refuse a maker. */
  people: () => readonly KeyMakerPerson[] | null;
  /** The key a person's keys are made under (personKey). */
  keyOf: (email: string) => string;
  /** Whether this member may edit the bot now: its sharing and their grant. */
  memberEdits: (email: string, botId: string) => boolean;
  now?: () => number;
  /** The Admin's last roster answer about this maker in this run (keyMakerRoster.answer); none refuses the key. */
  answer: (mintedBy: string) => KeyMakerAnswer | undefined;
}

/** The check at each Bot API call: may a key that `mintedBy` made still drive `botId`? */
export function keyMakerMay(deps: KeyMakerDeps): (botId: string, mintedBy: string | undefined) => boolean {
  return (botId, mintedBy) => {
    if (!deps.team || mintedBy === MACHINE_MINTER) return true;
    if (mintedBy === undefined) return false;
    try {
      const answer = deps.answer(mintedBy);
      if (!answer || (deps.now ?? Date.now)() - answer.at > KEY_MAKER_WORD_MS) return false;
      const person = deps.people()?.find((one) => deps.keyOf(one.email) === mintedBy);
      if (!person || person.leftAt !== undefined) return false;
      return answer.role !== "member" || deps.memberEdits(person.email, botId);
    } catch {
      return false;
    }
  };
}

/** The addresses of the people in the directory, who did not leave, whose keys (`makers`, by personKey) still work: the
 * roster check asks the Admin about each of them. */
export function keyMakerAddresses(people: readonly KeyMakerPerson[], keyOf: (email: string) => string, makers: Iterable<string>): string[] {
  const keys = new Set(makers);
  return people.filter((person) => person.leftAt === undefined && keys.has(keyOf(person.email))).map((person) => person.email);
}

/** What the roster check (cloud-team-roster.ts) and a member-left notice tell the directory and the keys: the directory
 * keeps each role the Admin reports; an address the Admin says is not in the team is recorded as left and loses its keys;
 * and the check asks about every maker of a key that still works. A removal is held in memory first, and each step runs
 * even when the other one fails. A removal that is not written stays in `keyMakers`, so the roster check asks the Admin
 * about it again at each check, and the Admin's answer then decides.
 * A start cannot prove that the saved directory and keys hold the Admin's last word: a write can fail, and the server can
 * stop before it writes again. So after every start, each maker's keys are refused until the Admin names them in the team
 * again, in the answer to a roster check that this run sent (`vouched`): the first comes seconds after a start
 * (TEAM_ROSTER_FIRST_MS), and a new team session asks soon (TEAM_ROSTER_SOON_MS). That answer alone gives the role and
 * the time that keyMakerMay reads. A signed request is no such word: its used nonces live in memory, so one that an
 * earlier run took can come again after a restart. Nothing here is saved. */
export function keyMakerRoster(deps: {
  people: { seen(email: string, role: TeamRole): void; everyone(): readonly KeyMakerPerson[] } | null;
  keyOf: (email: string) => string;
  keys: { makers(): Iterable<string>; revokeMintedBy(person: string): unknown };
  /** False, or a throw, when the directory could not be written. */
  left: (email: string) => boolean | void;
  log?: (line: string) => void;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  /** The person keys the Admin said are not in the team whose removal is not written yet, with their address. */
  const unwritten = new Map<string, string>();
  /** The makers the Admin named in the team since this start, and did not remove since, with its last answer: only their
   * keys work, at that role. */
  const confirmed = new Map<string, KeyMakerAnswer>();
  /** Throws when the directory or the key file could not be written. */
  const notInTeam = (email: string): void => {
    const person = deps.keyOf(email);
    confirmed.delete(person);
    unwritten.set(person, email);
    let failure: unknown = null;
    try { if (deps.left(email) === false) failure = new Error("the team directory could not be saved"); } catch (error) { failure = error; }
    try { deps.keys.revokeMintedBy(person); } catch (error) { failure ??= error; }
    if (failure !== null) throw failure;
    unwritten.delete(person);
  };
  return {
    vouched: (email: string, role: TeamRole): void => {
      unwritten.delete(deps.keyOf(email));
      confirmed.set(deps.keyOf(email), { role, at: now() });
      deps.people?.seen(email, role);
    },
    notInTeam,
    /** A member-left notice: the same removal. It never throws; a removal not written waits for the next roster check. */
    leave: (email: string): void => {
      try { notInTeam(email); } catch (error) { deps.log?.(`team roster: a removal is not saved yet (${error instanceof Error ? error.message : String(error)})`); }
    },
    keyMakers: (): string[] => [...keyMakerAddresses(deps.people?.everyone() ?? [], deps.keyOf, deps.keys.makers()), ...unwritten.values()],
    /** The Admin's last roster answer about this maker in this run; none for a removal that is not written yet. */
    answer: (mintedBy: string): KeyMakerAnswer | undefined => (unwritten.has(mintedBy) ? undefined : confirmed.get(mintedBy)),
    /** At a stop: writes each removal still unwritten. It never throws. */
    close: (): void => {
      // Deleting the current entry while iterating a Map is safe.
      for (const email of unwritten.values()) {
        try { notInTeam(email); } catch { /* still unwritten: the next start asks the Admin about every maker again */ }
      }
    },
  };
}
