// What a bot's turn may use on a Team Cloud, and what it gives up when that shrinks. A turn's team notes, rooms and todos
// follow what every member with a department grant who reads its conversation may see (department-access-host.ts). A
// change of grants or sharing stops each running turn whose readers now see less, and the next turn starts a new engine
// session (access-turns.ts). The person in a turn sees what turnViewer allows (bot-visibility.ts). server/index.ts passes
// in only the parts it holds.

import { turnViewer, type Viewer, type VisibleSet } from "../bot-visibility.ts";
import { createAccessTurns, readersReach, runningTurns, type AccessTurns, type RunningTurnsDeps } from "./access-turns.ts";

export interface TurnReadersDeps {
  /** Where the last reach of each conversation is kept (turn-access.json). Null off a Team Cloud. */
  file: string | null;
  /** The members with a grant who read a conversation, or null when the grants cannot be read. */
  limitedReadersOf: (threadId: string) => readonly string[] | null;
  /** What a member may see now. */
  memberSees: (email: string) => VisibleSet;
  botIds: () => readonly string[];
  groupIds: () => readonly string[];
  /** Whether the conversation still exists. A team note from a deleted one follows its bot. */
  threadKnown: (threadId: string) => boolean;
  /** Drops the visible sets kept for each viewer, so a check after a change reads the new grants. */
  forgetVisibility: () => void;
  running: RunningTurnsDeps;
  /** The person in a bot's turn. */
  person: {
    team: boolean;
    /** A member's own turn shows no owner triggers. */
    hides: (threadId: string) => boolean;
    /** The person key of the one person a conversation is private to, or null. */
    privateTo: (threadId: string) => string | null;
    people: () => readonly { email: string; role: string }[];
    keyOf: (email: string) => string;
    shared: () => boolean;
    sees: (viewer: Viewer) => VisibleSet;
  };
  log?: (line: string) => void;
}

export function createTurnReaders(deps: TurnReadersDeps) {
  const turns: AccessTurns = createAccessTurns({
    file: deps.file,
    reachOf: (threadId) => readersReach(deps.limitedReadersOf(threadId), deps.memberSees, deps.botIds(), deps.groupIds()),
    running: runningTurns(deps.running),
    ...(deps.log ? { log: deps.log } : {}),
  });
  /** Whether what every member with a grant who reads `threadId` may see passes `test`. False where the grants cannot be
   * read, so team material stays hidden. */
  const pass = (threadId: string, test: (visible: VisibleSet) => boolean): boolean => {
    const readers = deps.limitedReadersOf(threadId);
    return readers !== null && readers.every((email) => test(deps.memberSees(email)));
  };
  return {
    turns,
    pass,
    /** Whether a turn in `threadId` may use room `groupId`. */
    group: (threadId: string, groupId: string): boolean => pass(threadId, (visible) => visible.group(groupId)),
    /** The team notes a turn in `threadId` may use: those whose conversation every limited reader may see, or, for a
     * deleted conversation, whose bot they may see. */
    teamNote: (threadId: string) => (entry: { source: { botId: string; threadId: string } }): boolean =>
      pass(threadId, (visible) => visible.thread(entry.source.threadId) || (!deps.threadKnown(entry.source.threadId) && visible.bot(entry.source.botId))),
    /** After a change of grants or sharing: each running turn whose readers now see less stops. */
    changed: (): Promise<number> => {
      deps.forgetVisibility();
      return turns.changed();
    },
    /** What the person in a bot's turn may see: everything where one person uses the server, else what a person we cannot
     * name may see (a member with no address), so nothing is shown that they may not read. */
    visibility: (threadId: string): VisibleSet | "open" | "closed" => {
      const { person } = deps;
      if (person.hides(threadId)) return "closed";
      const key = person.team ? person.privateTo(threadId) : null;
      const who = key ? person.people().find((one) => person.keyOf(one.email) === key) : undefined;
      const viewer = turnViewer({ team: person.team, shared: person.shared(), person: who });
      return viewer === "open" || viewer === "closed" ? viewer : person.sees(viewer);
    },
  };
}

export type TurnReaders = ReturnType<typeof createTurnReaders>;
