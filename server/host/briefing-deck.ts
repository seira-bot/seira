// The morning brief as a short deck of decisions. The cards come from what the brief already keeps, with no AI turn; an
// action runs the brief's own path (a reply draft) or only hides the card. A swipe never answers a question,
// sends, pays or deletes: a card that needs the person's answer opens a chat instead.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import type { BriefingAction, BriefingActionAnswer, BriefingCard, BriefingView } from "../../shared/briefing.ts";
import { writeFileAtomic } from "../atomic.ts";
import { intlLocale } from "../language.ts";
import { recordsBlock } from "../records-block.ts";
import type { Routine } from "../routines.ts";
import { serverLine } from "../server-lines.ts";
import { briefWords } from "./brief-words.ts";
import { gmailUrl, sender, type NeedRow } from "./brief-cards.ts";
import type { Brief } from "./brief.ts";
import type { OwnerRhythm } from "./owner-rhythm.ts";
import { DAY_START_MINUTE } from "./owner-rhythm-stats.ts";
import { habitKey, habits, HABIT_WEEKDAYS, type Habit } from "./rhythm-suggestions.ts";
import { oneLine } from "./text-clip.ts";

export const DECK_FILE = "deck.json";
export const MAX_CARDS = 5;
export const MAX_SUMMARY = 5;
export const UNDO_MS = 30_000;
const MAX_HIDDEN = 200;

const stateSchema = z.object({
  version: z.literal(1),
  /** The rhythm day the hidden cards belong to. */
  day: z.string().max(10),
  hidden: z.record(z.string().max(80), z.enum(["skip", "later", "done"])),
  /** The one habit offered on a day, so a later check never swaps it for another. */
  suggestion: z.object({ day: z.string().max(10), botId: z.string().min(1).max(512), start: z.number().int().min(0).max(1439) }).optional(),
});
type State = z.infer<typeof stateSchema>;

export interface DeckDeps {
  dataDir: string;
  now?: () => number;
  /** The file writer; the atomic one by default. */
  writeFile?: (path: string, data: string, options: { mode: number }) => void;
  brief: Pick<Brief, "deckSource" | "dismissEmail" | "restoreEmail" | "draftRecords">;
  rhythm: Pick<OwnerRhythm, "today" | "firsts" | "declined" | "decline" | "undecline" | "view" | "learning">;
  routines(): readonly Routine[];
  botName(botId: string): string | undefined;
  mainThread(botId: string): string | undefined;
  threadBusy(botId: string, threadId: string): boolean;
  /** True only for a conversation of the owner's own: a card never starts a turn anywhere else. */
  ownerThread(threadId: string): boolean;
  /** Starts a turn whose text is the server's own prompt, shown as no message of the person's. It resolves once the server committed the turn in the conversation. A later engine failure shows in that conversation, which the card opens: that is where the card counts as done. */
  startTurn(botId: string, threadId: string, text: string): Promise<unknown>;
  /** The brief's next time, epoch ms. */
  morningAt(): number | undefined;
}

type Entry = { card: BriefingCard; rank: number; messageId?: string; habit?: Habit };
type Reply = { status: number; body: BriefingActionAnswer };

const short = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);
const RANK = { question: 0, trouble: 1, routine: 2, meeting: 3 } as const;
const clockMinutes = (afterFour: number): number => (afterFour + DAY_START_MINUTE) % 1440;
const hhmm = (afterFour: number): string => {
  const minutes = clockMinutes(afterFour);
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
};
const clockText = (afterFour: number, language: string | undefined): string =>
  new Date(Date.UTC(2000, 0, 1, 0, clockMinutes(afterFour))).toLocaleTimeString(intlLocale(language), { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).replace(/\s/g, " ");

export function createBriefingDeck(deps: DeckDeps) {
  const now = deps.now ?? Date.now;
  const file = join(deps.dataDir, DECK_FILE);
  const fresh = (day: string): State => ({ version: 1, day, hidden: {} });
  let state: State = fresh("");
  try {
    const parsed = stateSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) state = parsed.data;
  } catch {
    state = fresh("");
  }
  const undos = new Map<string, { at: number; restore(): void }>();

  let dirty = false;
  const save = (): boolean => {
    try {
      (deps.writeFile ?? writeFileAtomic)(file, `${JSON.stringify(state)}\n`, { mode: 0o600 });
      dirty = false;
      return true;
    } catch (error) {
      dirty = true;
      console.warn(`deck: could not save ${file}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  function rollover(persist: boolean): string {
    const day = deps.rhythm.today();
    if (persist && state.day !== day) {
      state = { ...fresh(day), ...(state.suggestion?.day === day ? { suggestion: state.suggestion } : {}) };
      undos.clear();
      save();
    }
    return day;
  }
  const hiddenOn = (day: string): State["hidden"] => (state.day === day ? state.hidden : {});
  const hide = (id: string, how: "skip" | "later" | "done"): void => {
    state = { ...state, hidden: Object.fromEntries([...Object.entries(state.hidden), [id, how]].slice(-MAX_HIDDEN)) };
    save();
  };
  const unhide = (id: string): void => {
    const { [id]: _gone, ...rest } = state.hidden;
    state = { ...state, hidden: rest };
    save();
  };

  function habitEntry(source: NonNullable<ReturnType<DeckDeps["brief"]["deckSource"]>>, day: string, persist: boolean): Entry | null {
    const chosen = state.suggestion?.day === day ? state.suggestion : undefined;
    const found = habits({
      firsts: deps.rhythm.firsts(), today: day, now: now(), timeZone: source.zone, declined: deps.rhythm.declined,
      known: (botId) => deps.botName(botId) !== undefined, routines: deps.routines(),
    });
    const habit = chosen ? found.find((one) => one.botId === chosen.botId) : found[0];
    if (!habit) return null;
    if (!chosen && persist) {
      state = { ...state, suggestion: { day, botId: habit.botId, start: habit.start } };
      save();
    }
    const bot = oneLine(deps.botName(habit.botId) ?? "", 40), language = source.language;
    const params = { bot, time: clockText(habit.start, language), days: habit.days };
    return {
      rank: 6, habit,
      card: {
        id: `habit-${short(habitKey(habit.botId))}`, kind: "suggestion", source: "seira", swipe: "act", skipForgets: true,
        title: serverLine(language, "server.brief.deck.habitTitle", params), text: serverLine(language, "server.brief.deck.habitText", params),
        why: serverLine(language, "server.brief.deck.habitWhy", { days: habit.days, of: HABIT_WEEKDAYS }), accept: serverLine(language, "server.brief.deck.setUp"),
      },
    };
  }

  function entries(persist = true): { all: Entry[]; summary: string[]; day: string; source: NonNullable<ReturnType<DeckDeps["brief"]["deckSource"]>> } | null {
    const source = deps.brief.deckSource();
    if (!source) return null;
    const day = rollover(persist), { facts, home, language } = source, w = briefWords(language);
    const all: Entry[] = [];
    const target = (row: NeedRow) => row.open ?? home;
    for (const row of facts.needs) {
      const prefix = row.key.split(":")[0]!, id = `${prefix}-${short(row.key)}`;
      const base = { id, source: "seira", title: oneLine(row.text, 120), text: oneLine(row.note, 200) };
      if (target(row)) {
        const kind = prefix === "question" || prefix === "message" ? "question" : prefix === "clash" ? "meeting" : prefix === "routine" ? "routine" : "trouble";
        all.push({ rank: RANK[kind], card: { ...base, kind, swipe: "open", open: target(row)! } });
      }
    }
    for (const email of facts.emails) {
      const who = sender(email, 32, w), note = email.needsReply ? (email.why ? `${w.waitingOnReply} · ${email.why}` : w.waitingOnReply) : email.why ?? w.important;
      all.push({
        rank: email.needsReply ? 4 : 5, messageId: email.messageId,
        card: {
          id: `email-${short(email.messageId)}`, kind: "email", source: "gmail", swipe: "act", accept: w.draftReply(who),
          title: oneLine(email.subject || w.noSubject, 120), text: who, why: oneLine(note, 160), open: { url: gmailUrl(email.threadId) },
        },
      });
    }
    const habit = habitEntry(source, day, persist);
    if (habit) all.push(habit);
    all.sort((a, b) => a.rank - b.rank);
    const needs = facts.needs.length + facts.emails.filter((email) => email.needsReply).length;
    const lines = [needs && w.summary.needs(needs), facts.meetings?.length && w.summary.meetings(facts.meetings.length), facts.emails.some((email) => !email.needsReply) && w.summary.emails(facts.emails.filter((email) => !email.needsReply).length),
      facts.routines.length && w.summary.routines(facts.routines.length), facts.ideas?.length && w.summary.ideas(facts.ideas.length)].filter((line): line is string => typeof line === "string");
    return { all, summary: (lines.length ? lines : [w.nothingNeedsYou]).slice(0, MAX_SUMMARY), day, source };
  }

  const daysLeft = (): number => (deps.rhythm.learning() ? deps.rhythm.view()?.daysLeft ?? 0 : 0);

  /** `persist` false reads the deck without choosing a habit or rolling the day over, so nothing is written. */
  function view(persist = true): BriefingView {
    const built = entries(persist);
    const morningAt = deps.morningAt();
    if (!built) return { day: deps.rhythm.today(), summary: [], cards: [], rhythmDaysLeft: daysLeft() };
    const hidden = hiddenOn(built.day), cards = built.all.filter((entry) => !hidden[entry.card.id]).slice(0, MAX_CARDS).map((entry) => entry.card);
    return {
      day: built.source.day, summary: built.summary, cards, ...(built.source.home ? { home: built.source.home } : {}),
      ...(morningAt !== undefined ? { morningAt } : {}), rhythmDaysLeft: daysLeft(),
    };
  }

  function remember(id: string, restore: () => void): void {
    for (const [key, one] of undos) if (now() - one.at > UNDO_MS) undos.delete(key);
    undos.set(id, { at: now(), restore });
  }

  async function accept(entry: Entry, home: { botId: string; threadId: string } | undefined): Promise<Reply> {
    const refused: Reply = { status: 409, body: { ok: false } };
    const id = entry.card.id;
    if (entry.card.swipe !== "act") return refused;
    let target: { botId: string; threadId: string } | undefined;
    let text: string | undefined;
    if (entry.messageId) {
      text = deps.brief.draftRecords(entry.messageId) ?? undefined;
      target = home;
    } else if (entry.habit) {
      const bot = entry.habit.botId, threadId = deps.mainThread(bot);
      target = threadId ? { botId: bot, threadId } : undefined;
      text = [
        recordsBlock("Seira's own count of when the person messages you; no message text was kept", [`habit: the person's first message to you on a weekday came between ${hhmm(entry.habit.start)} and ${hhmm(entry.habit.end)} on ${entry.habit.days} of the last ${HABIT_WEEKDAYS} weekdays, and none of your routines runs then.`]),
        "Offer, in one short message, to set up a routine that has the useful part of what they usually ask you then ready just before it. Create the routine only if the person agrees.",
      ].join("\n");
    }
    if (!target || !text || !deps.ownerThread(target.threadId) || deps.threadBusy(target.botId, target.threadId)) return refused;
    try {
      await deps.startTurn(target.botId, target.threadId, text);
    } catch {
      return refused;
    }
    if (entry.habit) deps.rhythm.decline(habitKey(entry.habit.botId));
    hide(id, "done");
    return { status: 200, body: { ok: true, open: target } };
  }

  return {
    view,
    /** The rhythm was forgotten: the habit chosen for the day goes with it. False when the save failed: the suggestion stays gone in memory and the next `flush` tries again. */
    clearSuggestion(): boolean {
      if (!state.suggestion) return !dirty || save();
      const { suggestion: _gone, ...rest } = state;
      state = rest;
      return save();
    },
    /** Saves what an earlier failed save left. False when it failed again. */
    flush: (): boolean => !dirty || save(),
    /** How many cards the deck holds now: the brief card shows Review when it is above 0. Reads only: it saves nothing. */
    count: (): number => view(false).cards.length,
    async apply(id: string, action: BriefingAction): Promise<Reply> {
      const built = entries();
      if (!built) return { status: 404, body: { ok: false } };
      const done = (): Reply => ({ status: 200, body: { ok: true, view: view() } });
      if (action === "undo") {
        const undo = undos.get(id);
        if (!undo || now() - undo.at > UNDO_MS) return { status: 409, body: { ok: false } };
        undos.delete(id);
        undo.restore();
        return done();
      }
      const entry = built.all.find((one) => one.card.id === id);
      if (!entry) return { status: 404, body: { ok: false } };
      if (state.hidden[id]) return action === "accept" ? { status: 409, body: { ok: false } } : done();
      if (action === "accept") {
        const reply = await accept(entry, built.source.home);
        return reply.status === 200 ? { status: 200, body: { ...reply.body, view: view() } } : reply;
      }
      if (action === "later") {
        hide(id, "later");
        remember(id, () => unhide(id));
      } else if (entry.messageId) {
        deps.brief.dismissEmail(entry.messageId);
        hide(id, "skip");
        remember(id, () => { deps.brief.restoreEmail(entry.messageId!); unhide(id); });
      } else if (entry.habit) {
        const key = habitKey(entry.habit.botId);
        deps.rhythm.decline(key);
        hide(id, "skip");
        remember(id, () => { deps.rhythm.undecline(key); unhide(id); });
      } else {
        hide(id, "skip");
        remember(id, () => unhide(id));
      }
      return done();
    },
  };
}

export type BriefingDeck = ReturnType<typeof createBriefingDeck>;
