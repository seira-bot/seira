// Wires the owner's rhythm and the brief deck into the server (server/host/README.md): the recorder, the deck, the
// routes, the morning time, the rhythm line of a bot's prompt and the person_rhythm tool's answer. A Team Cloud and a
// hosted workspace have none of it.
import type { RhythmView } from "../../shared/briefing.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import { createBriefingRoutes } from "../routes/briefing.ts";
import { createRhythmRoutes } from "../routes/rhythm.ts";
import { MORNING_WAKE_EARLY_MS, type Brief } from "./brief.ts";
import { createBriefingDeck, type DeckDeps } from "./briefing-deck.ts";
import { morningClock } from "./morning-time.ts";
import { createOwnerRhythm } from "./owner-rhythm.ts";
import { rhythmAnswer, rhythmLine } from "./rhythm-words.ts";

export interface BriefingHostDeps {
  dataDir: string;
  now?: () => number;
  /** False on a Team Cloud and a hosted workspace. */
  available(): boolean;
  isOwner(auth: RequestAuth): boolean;
  /** The brief, once it exists: it is made after this. */
  brief(): Brief;
  routines(): { listRoutines(): Routine[]; runNow(id: string): RoutineRun | null } | null;
  botName: DeckDeps["botName"];
  mainThread: DeckDeps["mainThread"];
  threadBusy: DeckDeps["threadBusy"];
  startTurn: DeckDeps["startTurn"];
}

export function createBriefingHost(deps: BriefingHostDeps) {
  const now = deps.now ?? Date.now;
  const rhythm = createOwnerRhythm({ dataDir: deps.dataDir, now, timeZone: () => deps.brief().timeZone(), enabled: deps.available });
  const morning = (): { clock: string; basis: "rhythm" | "default" } | undefined => (deps.available() ? morningClock(rhythm.view(), rhythm.today()) : undefined);
  const morningAt = (): number | undefined => {
    const wake = deps.brief().nextWakeAt();
    return wake === null ? undefined : wake + MORNING_WAKE_EARLY_MS;
  };
  const deck = createBriefingDeck({
    dataDir: deps.dataDir, now, brief: { deckSource: () => deps.brief().deckSource(), dismissEmail: (id) => deps.brief().dismissEmail(id), restoreEmail: (id) => deps.brief().restoreEmail(id), draftRecords: (id) => deps.brief().draftRecords(id) },
    rhythm, routines: () => deps.routines()?.listRoutines() ?? [], runRoutine: (id) => deps.routines()?.runNow(id) ?? null,
    botName: deps.botName, mainThread: deps.mainThread, threadBusy: deps.threadBusy, startTurn: deps.startTurn, morningAt,
  });
  let line: { day: string; text: string } | undefined;
  return {
    rhythm, deck,
    routes: [
      createBriefingRoutes({ isOwner: deps.isOwner, available: deps.available, deck }),
      createRhythmRoutes({ isOwner: deps.isOwner, rhythm, morning: (): RhythmView["morning"] => {
        const at = morningAt(), basis = morning()?.basis;
        return at !== undefined && basis ? { at, basis } : undefined;
      } }),
    ],
    /** "HH:MM" of the morning brief in the person's zone, or undefined where there is none. */
    morningClock: (): string | undefined => morning()?.clock,
    /** The one line of a bot's prompt: empty while the rhythm is learned, the same all of a local day. */
    promptLine(): string {
      if (!deps.available()) return "";
      const day = rhythm.today();
      if (line?.day !== day || !line.text) line = { day, text: rhythmLine(rhythm.summary()) };
      return line.text && rhythm.ready() ? line.text : "";
    },
    /** The person_rhythm tool's answer; null where there is no rhythm. */
    toolText: (): string | null => (deps.available() ? rhythmAnswer(rhythm.summary()) : null),
  };
}

export type BriefingHost = ReturnType<typeof createBriefingHost>;
