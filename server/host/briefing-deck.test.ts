import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { BriefEmail, BriefFacts, NeedRow } from "./brief-cards.ts";
import { createBriefingDeck, DECK_FILE, MAX_CARDS, UNDO_MS, type DeckDeps } from "./briefing-deck.ts";
import { createOwnerRhythm } from "./owner-rhythm.ts";
import { habitKey, lastWeekdays } from "./rhythm-suggestions.ts";
import type { Routine } from "../routines.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const HOME = { botId: "chief", threadId: "chief-main" };
const email = (id: string, over: Partial<BriefEmail> = {}): BriefEmail => ({ messageId: id, threadId: `th-${id}`, from: "Ada Lovelace <ada@x.test>", subject: `Subject ${id}`, needsReply: true, ...over });
const row = (key: string, over: Partial<NeedRow> = {}): NeedRow => ({ key, text: `Text of ${key}`, note: `Note of ${key}`, ...over });

function setup(options: { facts?: Partial<BriefFacts>; dir?: string; home?: boolean; busy?: boolean; start?: string; ownerThread?: (threadId: string) => boolean } = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "seira-deck-"));
  if (!options.dir) dirs.push(dir);
  let now = Date.parse(options.start ?? "2026-12-03T06:30:00Z");
  let facts: BriefFacts = { now, intro: false, needs: [], meetings: null, emails: [], routines: [], ...options.facts };
  const rhythm = createOwnerRhythm({ dataDir: dir, now: () => now, timeZone: () => "UTC", enabled: () => true });
  const calls = { dismissed: [] as string[], restored: [] as string[], turns: [] as Array<{ botId: string; threadId: string; text: string }> };
  const routines: Routine[] = [];
  const names: Record<string, string> = { "bot-a": "Ada", "bot-b": "Bea" };
  const deps: DeckDeps = {
    dataDir: dir, now: () => now,
    brief: {
      deckSource: () => ({ facts, botId: "chief", ...(options.home === false ? {} : { home: HOME }), day: "2026-12-03", zone: "UTC" }),
      dismissEmail: (id) => { calls.dismissed.push(id); facts = { ...facts, emails: facts.emails.filter((one) => one.messageId !== id) }; },
      restoreEmail: (id) => { calls.restored.push(id); facts = { ...facts, emails: [...facts.emails, email(id)] }; },
      draftRecords: (id) => `[Records from Gmail]\nid ${id}\n[end of records]\nWrite a reply as a draft.`,
    },
    rhythm, routines: () => routines,
    botName: (botId) => names[botId], mainThread: (botId) => (names[botId] ? `${botId}-main` : undefined),
    threadBusy: () => options.busy === true, ownerThread: options.ownerThread ?? (() => true),
    startTurn: async (botId, threadId, text) => { calls.turns.push({ botId, threadId, text }); },
    morningAt: () => Date.parse("2026-12-04T07:45:00Z"),
  };
  const deck = createBriefingDeck(deps);
  const habit = (botId: string, clocks: string[]) => lastWeekdays("2026-12-03").forEach((day, index) => {
    if (clocks[index]) rhythm.sent(botId, Date.parse(`${day}T${clocks[index]}:00Z`));
  });
  return { deck, deps, rhythm, calls, routines, habit, dir, setFacts: (next: Partial<BriefFacts>) => { facts = { ...facts, ...next }; }, advance: (ms: number) => { now += ms; }, set: (iso: string) => { now = Date.parse(iso); } };
}
const ids = (s: ReturnType<typeof setup>) => s.deck.view().cards.map((card) => card.id);
const SIX = ["09:10", "09:20", "09:30", "09:40", "09:50", "14:00", "16:00"];

describe("the deck", () => {
  it("holds at most 5 summary lines and 5 cards, most urgent first, and starts no turn", () => {
    const s = setup({ facts: {
      needs: [row("trouble:gmail", { open: HOME }), row("question:Ada", { open: { botId: "bot-a", threadId: "t1" } }), row("routine:Backup:failed", { routineId: "rt-1" }), row("clash:a:b"), row("question:Bea", { open: { botId: "bot-b", threadId: "t2" } }), row("signed-out:Claude", { open: HOME })],
      emails: [email("m1"), email("m2", { needsReply: false })], meetings: [{ title: "Standup", start: 1 }], routines: [{ text: "Digest", note: "Done" }], ideas: [{ text: "Idea", note: "n" }],
    } });
    const view = s.deck.view();
    expect(view.summary.length).toBeLessThanOrEqual(5);
    expect(view.summary).toEqual(["7 need you", "1 meeting", "1 important email", "1 routine result", "1 idea"]);
    expect(view.cards).toHaveLength(MAX_CARDS);
    expect(view.cards.map((card) => card.kind)).toEqual(["question", "question", "trouble", "trouble", "routine"]);
    expect(view).toMatchObject({ day: "2026-12-03", home: HOME, morningAt: Date.parse("2026-12-04T07:45:00Z"), rhythmDaysLeft: 5 });
    expect(s.calls.turns).toEqual([]);
  });

  it("says nothing needs the person when the brief is empty, and is empty where there is no brief", () => {
    expect(setup().deck.view()).toMatchObject({ summary: ["Nothing needs you right now."], cards: [] });
    const none = setup();
    expect(createBriefingDeck({ ...none.deps, brief: { ...none.deps.brief, deckSource: () => null } }).view()).toMatchObject({ summary: [], cards: [], rhythmDaysLeft: 5 });
  });

  it("builds an email card that a swipe acts on, from the sender and subject, as plain text with a Gmail link", () => {
    const s = setup({ facts: { emails: [email("m1", { subject: "Line one\nline two", from: "\"Ada L\" <ada@x.test>" })] } });
    const [card] = s.deck.view().cards;
    expect(card).toMatchObject({ kind: "email", swipe: "act", source: "gmail", title: "Line one line two", text: "Ada L", accept: "Draft a reply to Ada L", why: "Waiting on your reply", open: { url: "https://mail.google.com/mail/#all/th-m1" } });
    expect(card!.skipForgets).toBeUndefined();
  });

  it("opens a chat for a question, a clash and a trouble, and never offers an action for them", () => {
    const s = setup({ facts: { needs: [row("question:Ada", { open: { botId: "bot-a", threadId: "t1" } }), row("clash:a:b"), row("trouble:gmail")] } });
    const cards = s.deck.view().cards;
    expect(cards.map((card) => [card.kind, card.swipe, card.accept])).toEqual([["question", "open", undefined], ["trouble", "open", undefined], ["meeting", "open", undefined]]);
    expect(cards[0]!.open).toEqual({ botId: "bot-a", threadId: "t1" });
    expect(cards[2]!.open).toEqual(HOME);
  });

  it("leaves out a card with nothing to open", () => {
    const s = setup({ home: false, facts: { needs: [row("trouble:gmail"), row("routine:Backup:failed")] } });
    expect(s.deck.view().cards).toEqual([]);
  });
});

describe("a card's action", () => {
  it("accepts an email card by starting the brief's reply-draft turn in its chat, and answers that chat to open", async () => {
    const s = setup({ facts: { emails: [email("m1")] } });
    const id = s.deck.view().cards[0]!.id;
    const reply = await s.deck.apply(id, "accept");
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ ok: true, open: HOME });
    expect(s.calls.turns).toEqual([{ botId: "chief", threadId: "chief-main", text: "[Records from Gmail]\nid m1\n[end of records]\nWrite a reply as a draft." }]);
    expect(reply.body.view!.cards.map((card) => card.id)).not.toContain(id);
  });

  it("answers 409 and changes nothing when accept names a card whose swipe is open", async () => {
    const s = setup({ facts: { needs: [row("question:Ada", { open: HOME })], emails: [email("m1")] } });
    const before = JSON.stringify(s.deck.view());
    const question = s.deck.view().cards.find((card) => card.kind === "question")!;
    const reply = await s.deck.apply(question.id, "accept");
    expect(reply).toEqual({ status: 409, body: { ok: false } });
    expect(s.calls.turns).toEqual([]);
    expect(JSON.stringify(s.deck.view())).toBe(before);
  });

  it("answers 409 when the chat is busy, or the email is no longer in the brief, and 404 for an unknown card", async () => {
    const busy = setup({ busy: true, facts: { emails: [email("m1")] } });
    expect((await busy.deck.apply(busy.deck.view().cards[0]!.id, "accept")).status).toBe(409);
    expect(busy.calls.turns).toEqual([]);
    expect(busy.deck.view().cards).toHaveLength(1);
    const s = setup({ facts: { emails: [email("m1")] } });
    expect((await s.deck.apply("nope", "accept")).status).toBe(404);
    s.deps.brief.draftRecords = () => null;
    expect((await s.deck.apply(s.deck.view().cards[0]!.id, "accept")).status).toBe(409);
  });

  it("answers 409 and starts nothing when the target chat is not the owner's, for an email card and for a habit card", async () => {
    const mail = setup({ ownerThread: (threadId) => threadId !== HOME.threadId, facts: { emails: [email("m1")] } });
    const mailId = mail.deck.view().cards[0]!.id;
    expect(await mail.deck.apply(mailId, "accept")).toEqual({ status: 409, body: { ok: false } });
    expect(mail.calls.turns).toEqual([]);
    expect(mail.deck.view().cards).toHaveLength(1);
    const habit = setup({ ownerThread: () => false });
    habit.habit("bot-a", SIX);
    const habitId = habit.deck.view().cards[0]!.id;
    expect(await habit.deck.apply(habitId, "accept")).toEqual({ status: 409, body: { ok: false } });
    expect(habit.calls.turns).toEqual([]);
    expect(habit.rhythm.declined(habitKey("bot-a"))).toBe(false);
    expect(habit.deck.view().cards.map((card) => card.id)).toEqual([habitId]);
  });

  it("hides the card once the turn is committed, and keeps it for a busy thread and a throwing start", async () => {
    const busy = setup({ busy: true, facts: { emails: [email("m1")] } });
    expect((await busy.deck.apply(busy.deck.view().cards[0]!.id, "accept")).status).toBe(409);
    expect(busy.calls.turns).toEqual([]);
    expect(busy.deck.view().cards).toHaveLength(1);
    const thrown = setup({ facts: { emails: [email("m1")] } });
    thrown.deps.startTurn = async () => { throw new Error("no engine"); };
    expect((await thrown.deck.apply(thrown.deck.view().cards[0]!.id, "accept")).status).toBe(409);
    expect(thrown.deck.view().cards).toHaveLength(1);
    const ok = setup({ facts: { emails: [email("m1")] } });
    expect((await ok.deck.apply(ok.deck.view().cards[0]!.id, "accept")).status).toBe(200);
    expect(ok.calls.turns.map((turn) => turn.threadId)).toEqual([HOME.threadId]);
    expect(ok.deck.view().cards).toHaveLength(0);
  });

  it("opens the run's chat for a routine card and never runs the routine", async () => {
    const s = setup({ facts: { needs: [row("routine:Backup:failed", { routineId: "rt-1", open: { botId: "chief", threadId: "run-thread" } })] } });
    const card = s.deck.view().cards[0]!;
    expect(card).toMatchObject({ kind: "routine", swipe: "open", open: { botId: "chief", threadId: "run-thread" } });
    expect(card.accept).toBeUndefined();
    expect((await s.deck.apply(card.id, "accept")).status).toBe(409);
  });

  it("opens the brief home for a routine card that has no run chat", () => {
    const s = setup({ facts: { needs: [row("routine:Backup:failed", { routineId: "rt-1" })] } });
    expect(s.deck.view().cards[0]).toMatchObject({ kind: "routine", swipe: "open", open: HOME });
  });

  it("dismisses the email as the brief's Dismiss does when the owner skips its card", async () => {
    const s = setup({ facts: { emails: [email("m1"), email("m2")] } });
    const [first] = s.deck.view().cards;
    const reply = await s.deck.apply(first!.id, "skip");
    expect(reply.status).toBe(200);
    expect(s.calls.dismissed).toEqual(["m1"]);
    expect(ids(s)).toHaveLength(1);
  });

  it("hides a skipped card of any other kind for the day only", async () => {
    const s = setup({ facts: { needs: [row("question:Ada", { open: HOME })] } });
    const id = ids(s)[0]!;
    await s.deck.apply(id, "skip");
    expect(ids(s)).toEqual([]);
    s.set("2026-12-04T06:30:00Z");
    expect(ids(s)).toEqual([id]);
  });

  it("leaves a card out until the next local day when the owner marks it later, and keeps that after a restart", async () => {
    const s = setup({ facts: { needs: [row("trouble:gmail", { open: HOME })], emails: [email("m1")] } });
    const email1 = s.deck.view().cards.find((card) => card.kind === "email")!.id;
    await s.deck.apply(email1, "later");
    expect(s.deck.view().cards.map((card) => card.kind)).toEqual(["trouble"]);
    expect(s.calls.dismissed).toEqual([]);
    const again = createBriefingDeck(s.deps);
    expect(again.view().cards.map((card) => card.kind)).toEqual(["trouble"]);
    s.set("2026-12-04T06:30:00Z");
    expect(s.deck.view().cards.map((card) => card.kind)).toEqual(["trouble", "email"]);
  });

  it("puts a card back on undo within 30 seconds of a skip or a later, and an email skip is undone too", async () => {
    const s = setup({ facts: { needs: [row("trouble:gmail", { open: HOME })], emails: [email("m1")] } });
    const [trouble, mail] = [s.deck.view().cards[0]!.id, s.deck.view().cards[1]!.id];
    await s.deck.apply(trouble, "later");
    await s.deck.apply(mail, "skip");
    expect(ids(s)).toEqual([]);
    s.advance(UNDO_MS - 1000);
    expect((await s.deck.apply(trouble, "undo")).body.view!.cards.map((card) => card.id)).toEqual([trouble]);
    expect((await s.deck.apply(mail, "undo")).status).toBe(200);
    expect(s.calls.restored).toEqual(["m1"]);
    expect(ids(s)).toEqual([trouble, mail]);
  });

  it("refuses an undo after 30 seconds, and an undo of a card that was never skipped", async () => {
    const s = setup({ facts: { needs: [row("trouble:gmail", { open: HOME })] } });
    const id = ids(s)[0]!;
    expect((await s.deck.apply(id, "undo")).status).toBe(409);
    await s.deck.apply(id, "skip");
    s.advance(UNDO_MS + 1);
    expect(await s.deck.apply(id, "undo")).toEqual({ status: 409, body: { ok: false } });
    expect(ids(s)).toEqual([]);
  });
});

describe("a habit suggestion", () => {
  it("is offered for a bot whose first message falls in one window on 4 of the last 7 weekdays, with no routine then", () => {
    const s = setup();
    s.habit("bot-a", SIX);
    const [card] = s.deck.view().cards;
    expect(card).toMatchObject({ kind: "suggestion", swipe: "act", skipForgets: true, source: "seira", accept: "Set it up", title: "A routine for Ada" });
    expect(card!.text).toBe("You usually message Ada around 9:10 AM. I can set up a routine to have it ready for you.");
    expect(card!.why).toBe("You did this on 5 of the last 7 weekdays");
  });

  it("is not offered on 3 days, nor where the bot's routine already runs in the window", () => {
    const three = setup();
    three.habit("bot-a", ["09:10", "09:20", "09:30"]);
    expect(three.deck.view().cards).toEqual([]);
    const covered = setup();
    covered.habit("bot-a", SIX);
    covered.routines.push({ id: "r", botId: "bot-a", enabled: true, schedule: { type: "cron", expression: "30 9 * * 1-5", timeZone: "UTC" } } as unknown as Routine);
    expect(covered.deck.view().cards).toEqual([]);
  });

  it("is never offered again after the owner skips it, after a restart too", async () => {
    const s = setup();
    s.habit("bot-a", SIX);
    const id = s.deck.view().cards[0]!.id;
    expect((await s.deck.apply(id, "skip")).status).toBe(200);
    expect(s.rhythm.declined(habitKey("bot-a"))).toBe(true);
    s.rhythm.flush();
    s.set("2026-12-04T06:30:00Z");
    const restarted = setup({ dir: s.dir, start: "2026-12-04T06:30:00Z" });
    expect(restarted.deck.view().cards).toEqual([]);
    expect(createOwnerRhythm({ dataDir: s.dir, timeZone: () => "UTC", enabled: () => true }).declined(habitKey("bot-a"))).toBe(true);
  });

  it("returns on undo within 30 seconds", async () => {
    const s = setup();
    s.habit("bot-a", SIX);
    const id = s.deck.view().cards[0]!.id;
    await s.deck.apply(id, "skip");
    await s.deck.apply(id, "undo");
    expect(s.rhythm.declined(habitKey("bot-a"))).toBe(false);
    expect(ids(s)).toEqual([id]);
  });

  it("offers at most one new suggestion a local day: the other bot waits for the next day", async () => {
    const s = setup();
    s.habit("bot-a", SIX);
    s.habit("bot-b", ["07:10", "07:20", "07:30", "07:40", "07:50", "07:55", "07:58"]);
    const first = s.deck.view().cards;
    expect(first.map((card) => card.title)).toEqual(["A routine for Bea"]);
    await s.deck.apply(first[0]!.id, "skip");
    expect(ids(s)).toEqual([]);
    s.set("2026-12-04T06:30:00Z");
    s.habit("bot-a", SIX);
    expect(s.deck.view().cards.map((card) => card.title)).toEqual(["A routine for Ada"]);
  });

  it("starts a turn in the bot's main chat with the habit as records on accept, and answers that chat to open", async () => {
    const s = setup();
    s.habit("bot-a", SIX);
    const id = s.deck.view().cards[0]!.id;
    const reply = await s.deck.apply(id, "accept");
    expect(reply.body).toMatchObject({ ok: true, open: { botId: "bot-a", threadId: "bot-a-main" } });
    expect(s.calls.turns).toHaveLength(1);
    expect(s.calls.turns[0]).toMatchObject({ botId: "bot-a", threadId: "bot-a-main" });
    expect(s.calls.turns[0]!.text).toContain("[Records from");
    expect(s.calls.turns[0]!.text).toContain("[end of records]");
    expect(s.calls.turns[0]!.text).toContain("on 5 of the last 7 weekdays");
    expect(s.rhythm.declined(habitKey("bot-a"))).toBe(true);
    expect(ids(s)).toEqual([]);
  });

  it("counts the cards without writing: no file is made, and a saved one stays as it was, also across a new day", () => {
    const s = setup();
    s.habit("bot-a", SIX);
    expect(s.deck.count()).toBe(1);
    expect(existsSync(join(s.dir, DECK_FILE))).toBe(false);
    s.deck.view();
    const saved = readFileSync(join(s.dir, DECK_FILE), "utf8");
    expect(s.deck.count()).toBe(1);
    s.set("2026-12-04T06:30:00Z");
    s.habit("bot-a", SIX);
    s.deck.count();
    expect(readFileSync(join(s.dir, DECK_FILE), "utf8")).toBe(saved);
  });

  it("clears the day's saved suggestion on clearSuggestion, and the file holds none", () => {
    const s = setup();
    s.habit("bot-a", SIX);
    s.deck.view();
    expect(JSON.parse(readFileSync(join(s.dir, DECK_FILE), "utf8")).suggestion).toMatchObject({ botId: "bot-a" });
    s.deck.clearSuggestion();
    expect(JSON.parse(readFileSync(join(s.dir, DECK_FILE), "utf8")).suggestion).toBeUndefined();
  });

  it("keeps a suggestion erased in memory when the save fails, and a later flush writes the file without it", () => {
    const s = setup();
    s.habit("bot-a", SIX);
    s.deck.view();
    const failing = { on: true };
    const deck = createBriefingDeck({ ...s.deps, dataDir: s.dir, writeFile: (path, data, mode) => { if (failing.on) throw new Error("disk full"); writeFileSync(path, data, mode); } });
    expect(deck.clearSuggestion()).toBe(false);
    expect(JSON.parse(readFileSync(join(s.dir, DECK_FILE), "utf8")).suggestion).toMatchObject({ botId: "bot-a" });
    expect(deck.flush()).toBe(false);
    expect(deck.clearSuggestion()).toBe(false);
    failing.on = false;
    expect(deck.flush()).toBe(true);
    expect(JSON.parse(readFileSync(join(s.dir, DECK_FILE), "utf8")).suggestion).toBeUndefined();
  });

  it("saves again on a second clearSuggestion after a failed one, and answers true only when that save worked", () => {
    const s = setup();
    s.habit("bot-a", SIX);
    s.deck.view();
    const failing = { on: true };
    const deck = createBriefingDeck({ ...s.deps, dataDir: s.dir, writeFile: (path, data, mode) => { if (failing.on) throw new Error("disk full"); writeFileSync(path, data, mode); } });
    expect(deck.clearSuggestion()).toBe(false);
    failing.on = false;
    expect(deck.clearSuggestion()).toBe(true);
    expect(JSON.parse(readFileSync(join(s.dir, DECK_FILE), "utf8")).suggestion).toBeUndefined();
  });

  it("answers true from clearSuggestion with nothing to clear, and writes nothing", () => {
    const s = setup();
    expect(s.deck.clearSuggestion()).toBe(true);
    expect(s.deck.flush()).toBe(true);
    expect(existsSync(join(s.dir, DECK_FILE))).toBe(false);
  });

  it("answers 409 on accept when the bot has no main chat", async () => {
    const s = setup();
    s.habit("bot-a", SIX);
    s.deps.mainThread = () => undefined;
    const id = s.deck.view().cards[0]!.id;
    const deck = createBriefingDeck({ ...s.deps, dataDir: s.dir });
    expect((await deck.apply(id, "accept")).status).toBe(409);
    expect(s.calls.turns).toEqual([]);
  });
  it("shows no habit card and no days left while learning is off, and the card returns when it is on", () => {
    const s = setup();
    s.habit("bot-a", SIX);
    s.set("2026-12-03T06:30:00Z");
    expect(s.deck.view().cards.some((card) => card.id.startsWith("habit-"))).toBe(true);
    expect(s.deck.view().rhythmDaysLeft).toBeGreaterThan(0);
    s.rhythm.setLearning(false);
    s.deck.clearSuggestion();
    expect(s.deck.view().cards.some((card) => card.id.startsWith("habit-"))).toBe(false);
    expect(s.deck.view().rhythmDaysLeft).toBe(0);
    s.rhythm.setLearning(true);
    expect(s.deck.view().rhythmDaysLeft).toBeGreaterThan(0);
  });
});
