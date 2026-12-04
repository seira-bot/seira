import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import type { RhythmView } from "../../shared/briefing.ts";
import { writeFileAtomic } from "../atomic.ts";
import type { Message } from "../store.ts";
import { oneOwner } from "../own-home.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Routine } from "../routines.ts";
import { createBriefingRoutes } from "../routes/briefing.ts";
import { createRhythmRoutes } from "../routes/rhythm.ts";
import { MORNING_WAKE_EARLY_MS, type Brief } from "./brief.ts";
import { createBriefingDeck, type DeckDeps } from "./briefing-deck.ts";
import { morningClock } from "./morning-time.ts";
import { createOwnerRhythm } from "./owner-rhythm.ts";
import { rhythmAnswer, rhythmLine } from "./rhythm-words.ts";
import { linePersonKey } from "./thread-person.ts";

const MAINTAIN_MS = 60 * 60_000;
export const OWNER_THREADS_FILE = "owner-threads.json";
const MAX_OWNER_THREADS = 2000;
const ownerThreadsSchema = z.object({ version: z.literal(1), threads: z.array(z.string()) });

export interface BriefingPlace {
  hosted: boolean;
  team: boolean;
  /** A Cloud home of any kind. */
  cloud: boolean;
  personalCloud: boolean;
  /** Anyone besides one admin may reach the place: members, department limits, a session that is no admin's. */
  shared: boolean;
  admins: readonly string[];
}

/** The place is one person's: their own server or their personal Cloud. Nothing is recorded anywhere else. */
export const onePersonPlace = (place: BriefingPlace): boolean =>
  !place.hosted && !place.team && (place.cloud ? place.personalCloud : oneOwner({ managed: false, shared: place.shared, admins: place.admins }));

export interface ConversationFences {
  botApi(threadId: string): boolean;
  outsideDriven(threadId: string): boolean;
  outsideStaysHere(threadId: string): boolean;
  /** A read-and-draft run. */
  confined(threadId: string): boolean;
  guestDriven(threadId: string): boolean;
  /** Someone besides the owner started the conversation or wrote in it. */
  othersWrote(threadId: string): boolean;
  cloud: boolean;
  cloudOwnerOnly(threadId: string): boolean;
}

/** A conversation of the owner's own that nobody else and no automation drives. Any fence that says yes makes it not the owner's. */
export const ownerConversation = (fences: ConversationFences) => (threadId: string): boolean =>
  !fences.botApi(threadId) && !fences.outsideDriven(threadId) && !fences.outsideStaysHere(threadId) && !fences.confined(threadId)
  && !fences.guestDriven(threadId) && !fences.othersWrote(threadId) && (!fences.cloud || fences.cloudOwnerOnly(threadId));

/** A conversation the bot API made never learns and never gets the rhythm, whether or not its key acts as the owner. */
export const apiMade = (store: { botByThread(id: string): { id: string } | null | undefined; taskByThread(botId: string, threadId: string): { botApi?: boolean } | undefined }) => (threadId: string): boolean => {
  const bot = store.botByThread(threadId);
  return Boolean(bot && store.taskByThread(bot.id, threadId)?.botApi === true);
};

/** A conversation a member started or wrote in while the place was shared stays theirs after the place becomes one person's. */
export const othersInThread = (messages: readonly Message[], starter: string | undefined, owners: ReadonlySet<string>): boolean => {
  if (starter !== undefined && !owners.has(starter)) return true;
  return messages.some((message) => {
    const key = linePersonKey(message);
    return key !== undefined && !owners.has(key);
  });
};

export interface OwnerRules {
  hosted: boolean;
  cloud: boolean;
  personalCloud: boolean;
  cloudOwner(auth: RequestAuth): boolean;
  own(auth: RequestAuth): auth is Extract<RequestAuth, { kind: "session" }>;
}

/** The request is the proven owner of the place: the desktop's own loopback, a personal Cloud's owner, or a paired owner device. A service loopback and a script token never are. */
export const ownerAuth = (auth: RequestAuth, rules: OwnerRules): boolean =>
  auth.kind === "loopback" ? auth.trust !== "service" && !rules.cloud && !rules.hosted : rules.cloud ? rules.personalCloud && rules.cloudOwner(auth) : rules.own(auth) && !auth.session.token;

export interface BriefingHostDeps {
  dataDir: string;
  now?: () => number;
  /** The file writer of both stores; the atomic one by default. */
  writeFile?: (path: string, data: string, options: { mode: number }) => void;
  /** Runs `fn` every `ms`; a timer that does not keep the process alive by default. */
  every?: (fn: () => void, ms: number) => void;
  /** False on a Team Cloud and a hosted workspace. */
  available(): boolean;
  /** True only for the proven owner of the place, never for another admin. */
  isOwner(auth: RequestAuth): boolean;
  /** The fence check only: no other person and no automation drives the conversation. The host adds the proof that the owner wrote in it. */
  ownerThread(threadId: string): boolean;
  /** The brief, once it exists: it is made after this. */
  brief(): Brief;
  routines(): { listRoutines(): Routine[] } | null;
  botName: DeckDeps["botName"];
  mainThread: DeckDeps["mainThread"];
  threadBusy: DeckDeps["threadBusy"];
  startTurn: DeckDeps["startTurn"];
}

export function createBriefingHost(deps: BriefingHostDeps) {
  const now = deps.now ?? Date.now;
  const ownedFile = join(deps.dataDir, OWNER_THREADS_FILE);
  const owned = new Set<string>();
  try {
    const parsed = ownerThreadsSchema.safeParse(JSON.parse(readFileSync(ownedFile, "utf8")));
    if (parsed.success) for (const id of parsed.data.threads.slice(-MAX_OWNER_THREADS)) owned.add(id);
  } catch {
    // A missing or unreadable file starts empty.
  }
  const addOwned = (threadId: string): void => {
    if (owned.has(threadId)) return;
    owned.add(threadId);
    while (owned.size > MAX_OWNER_THREADS) owned.delete(owned.values().next().value!);
    try {
      (deps.writeFile ?? writeFileAtomic)(ownedFile, `${JSON.stringify({ version: 1, threads: [...owned] })}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn(`briefing: could not save ${ownedFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  /** An accept comes only through the owner-only deck route, so the owner's accept is the owner's word for a conversation that passes the fences. */
  const acceptTarget = (threadId: string): boolean => {
    if (!deps.ownerThread(threadId)) return false;
    addOwned(threadId);
    return true;
  };
  const rhythm = createOwnerRhythm({ dataDir: deps.dataDir, now, timeZone: () => deps.brief().timeZone(), enabled: deps.available, ...(deps.writeFile ? { writeFile: deps.writeFile } : {}) });
  const morning = (day?: string): { clock: string; basis: "rhythm" | "default" } | undefined => (deps.available() ? morningClock(rhythm.view(), day ?? rhythm.today()) : undefined);
  const morningAt = (): number | undefined => {
    const wake = deps.brief().nextWakeAt();
    return wake === null ? undefined : wake + MORNING_WAKE_EARLY_MS;
  };
  const deck = createBriefingDeck({
    dataDir: deps.dataDir, now, ...(deps.writeFile ? { writeFile: deps.writeFile } : {}), brief: { deckSource: () => deps.brief().deckSource(), dismissEmail: (id) => deps.brief().dismissEmail(id), restoreEmail: (id) => deps.brief().restoreEmail(id), draftRecords: (id) => deps.brief().draftRecords(id) },
    rhythm, routines: () => deps.routines()?.listRoutines() ?? [], ownerThread: acceptTarget,
    botName: deps.botName, mainThread: deps.mainThread, threadBusy: deps.threadBusy, startTurn: deps.startTurn, morningAt,
  });
  let line: { day: string; text: string } | undefined;
  const forget = (): boolean => {
    const saved = rhythm.forget();
    line = undefined;
    const cleared = deck.clearSuggestion();
    return saved && cleared;
  };
  const maintain = (): void => {
    rhythm.maintain();
    if (!rhythm.firsts().length) deck.clearSuggestion();
    deck.flush();
  };
  const every = deps.every ?? ((fn: () => void, ms: number): void => { setInterval(fn, ms).unref(); });
  return {
    rhythm, deck, forget,
    /** Keeps the 60 days now and every hour, so the limit holds while the owner is away. Called once the brief exists. */
    start(): void {
      maintain();
      every(maintain, MAINTAIN_MS);
    },
    routes: [
      createBriefingRoutes({ isOwner: deps.isOwner, available: deps.available, deck }),
      createRhythmRoutes({ isOwner: deps.isOwner, rhythm: { view: rhythm.view, forget, restore: rhythm.restore }, morning: (): RhythmView["morning"] => {
        const at = morningAt(), basis = morning()?.basis;
        return at !== undefined && basis ? { at, basis } : undefined;
      } }),
    ],
    /** "HH:MM" of the morning brief for the rhythm day `day` (today by default) in the person's zone, or undefined where there is none. */
    morningClock: (day?: string): string | undefined => morning(day)?.clock,
    isOwner: deps.isOwner,
    /** True for a conversation that passes the fences and that the proven owner wrote in: the one test for the prompt line, the tool, the count of sent messages and the target of a card. No proof means not the owner's. */
    ownerThread: (threadId: string): boolean => deps.ownerThread(threadId) && owned.has(threadId),
    /** Records that the proven owner wrote in `threadId`; any other request records nothing. */
    ownerSent(auth: RequestAuth, threadId: string): void {
      if (deps.available() && deps.isOwner(auth)) addOwned(threadId);
    },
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
