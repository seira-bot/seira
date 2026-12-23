// Marks a conversation as tracked work by itself, for the Board. It listens to the lines the store saves, so sending a
// message never waits for it, and it acts after the line reached every other listener. The helper model is asked only
// about medium signals, and only a yes changes anything: off, late or failed, the conversation stays as it is.
import { ownTypedWords } from "../annoyance-record.ts";
import type { AppConfig } from "../config.ts";
import { deciderReady, type Decider } from "../decider/index.ts";
import {
  asksForDeliverable, asksForWork, givesDeadline, namesSteps, ownWords, TRACKING_MIN_P, TRACKING_TIMEOUT_MS, trackingRequest, type MediumSignal,
} from "../decider/tracking-rule.ts";
import { redactSecretsInText } from "../redact.ts";
import type { Message, Store } from "../store.ts";
import { titleFromMessage } from "../thread-title.ts";
import { dontTrackCount, setTracked, trackableThread, type TrackedThread, type TrackingStore } from "../thread-tracking.ts";
import { helperModelAllowed } from "../../shared/wire.ts";
import { personWait, personWrote } from "../../shared/person-wait.ts";

const DAY_MS = 24 * 60 * 60_000;
/** Older lines do not count as signals, and a "no" from the helper model stands this long. */
export const TRACKING_WINDOW_MS = 7 * DAY_MS;
const LINES_MAX = 200;
export const DONT_TRACK_LIMIT = 3;
const RETRY_AFTER_FAILURE_MS = 60 * 60_000;
const HOUR_MS = 60 * 60_000;
export const ASKS_PER_HOUR = 30;

export interface TrackingRuleDeps {
  store: TrackingStore & Pick<Store, "activePath" | "bot" | "onChange">;
  decider: Pick<Decider, "yesNo">;
  config(): AppConfig;
  /** The bot in `fromThreadId` has real work, not a question or a notice, out with a teammate in `toThreadId`. */
  handedWork(fromThreadId: string, toThreadId: string): boolean;
  /** A routine, a webhook or another outside event runs this bot in this conversation now. */
  automated(botId: string | null, threadId: string): boolean;
  /** Whether what this person wrote in this conversation may go to the helper model. No id means a line without a sender. */
  mayAsk(threadId: string, personId: string | undefined): boolean;
  /** The language that a line in this conversation is written in. */
  language(threadId: string): string | undefined;
  now?(): number;
}

/** The server's facts behind the three questions above. */
export interface TrackingFacts {
  /** A server that several people share: a team's Cloud or a hosted one. */
  shared: boolean;
  guestDriven(threadId: string): boolean;
  /** Whether this person is a guest on someone's own Cloud; also true when it cannot be told. */
  guest(personId: string | undefined): boolean;
  unattended(botId: string | null, threadId: string): boolean;
  routineRun(threadId: string): { status: string } | null | undefined;
  handoffs(fromThreadId: string): ReadonlyArray<{ threadId: string; mode?: string; statusOnly?: boolean }>;
}
export const trackingChecks = (facts: TrackingFacts): Pick<TrackingRuleDeps, "handedWork" | "automated" | "mayAsk"> => ({
  mayAsk: (threadId, personId) => !facts.shared && !facts.guestDriven(threadId) && !facts.guest(personId),
  handedWork: (from, to) => facts.handoffs(from).some((node) => node.threadId === to && node.mode === "work" && !node.statusOnly),
  automated: (botId, threadId) => facts.unattended(botId, threadId) || ["running", "waiting"].includes(facts.routineRun(threadId)?.status ?? ""),
});

/** The person's own words, not a line the server, an app, a teammate or an automation wrote for them. */
const personLine = (row: Message): boolean =>
  row.kind === "text" && Boolean(row.text) && personWrote(row) && !row.fromTodo && !row.fromApp && !row.handoff && !row.reaction && !row.setupRequest;
/** A goal's line can be a routine's prompt and does not say so; a person's goal marks by its card, so nothing is lost. */
const goalLine = (row: Message): boolean => row.channelMode === "goal";
const personSaid = (row: Message): boolean => personLine(row) && !goalLine(row);
const personOf = (row: Message): string | undefined => row.sender?.id ?? row.sender?.name;
/** What the composer writes around a paste, an attachment or a quote. */
const MARKUP = /<\/?(?:pasted-text|attached-)|<!--\s*seira-citation/i;
/** What they typed, without secrets: no paste, quote, code or attachment, and nothing after markup that is broken. */
const textOf = (row: Message): string => ownWords(redactSecretsInText(ownTypedWords(row.text ?? "").split(MARKUP, 1)[0]!));
/** The title as far as it is this person's: a first message names its conversation, also with a paste, a path or a guest's words. */
function titleFor(title: string, rows: readonly Message[], person: string | undefined): string {
  if (MARKUP.test(title)) return "";
  const foreign = rows.some((row) => row.role === "user" && row.kind === "text" && row.text && (
    (personLine(row) && personOf(row) !== person) ||
    (titleFromMessage(row.text) === title && (!personLine(row) || titleFromMessage(textOf(row)) !== title))));
  return foreign ? "" : redactSecretsInText(title);
}
const botDelivered = (row: Message): boolean => row.role === "bot" && row.kind !== "activity" && Boolean(
  row.publishedPage || row.documentCard || row.sheetCard || row.whiteboardCard || row.dataResult ||
  row.attachments?.some((item) => item.kind === "file" || (item.kind === "image" && !item.fromTool)));
/** A provider's question or a teammate's, also once it is answered; an approval or a proposal is no question. */
const botAsked = (row: Message): boolean => row.role === "bot" &&
  personWait({ ...row, ...(row.card ? { card: { ...row.card, answered: undefined, dismissed: undefined, expired: undefined } } : {}) })?.kind === "question";

const goalStarted = (row: Message): boolean => row.kind === "goal.run" && row.goalRun?.status === "working";
/** Where a "Sent to" row says another bot got something: a hand-off, a question or a notice. */
function sentTo(row: Message): string | undefined {
  if (row.role !== "bot" || row.kind !== "activity" || !row.from) return undefined;
  if (row.comm && row.comm.withBotId !== row.from.botId) return row.comm.threadId;
  return row.threadRef && row.threadRef.botId !== row.from.botId ? row.threadRef.threadId : undefined;
}

const dayOf = (at: number): string => new Date(at).toDateString();

/** Only this person's lines, and what a bot did in answer to them, count; only their words are sent. */
function mediumSignals(rows: readonly Message[], person: string | undefined): { signals: MediumSignal[]; requests: string[] } {
  const found = new Set<MediumSignal>();
  const theirs = (row: Message): boolean => personSaid(row) && personOf(row) === person;
  let answering = false;
  const answers = rows.filter((row) => {
    if (row.role === "user" && !row.aside) answering = theirs(row);
    return answering;
  });
  const requests = rows.filter(theirs).map((row) => ({ at: row.at, text: textOf(row) })).filter((row) => asksForWork(row.text));
  if (requests.some((row) => namesSteps(row.text))) found.add("steps");
  if (requests.some((row) => asksForDeliverable(row.text)) || answers.some(botDelivered)) found.add("deliverable");
  if (answers.some(botAsked)) found.add("bot-question");
  if (new Set(requests.map((row) => dayOf(row.at))).size > 1) found.add("second-day");
  return { signals: [...found], requests: requests.map((row) => row.text) };
}

/** Returns the function that stops it. */
export function startTrackingRule(deps: TrackingRuleDeps): () => void {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  /** Per conversation: the signals the helper model already heard, and until when that answer stands. */
  const asked = new Map<string, { signals: Set<MediumSignal>; until: number; running: boolean }>();
  let recentAsks: number[] = [];

  /** The conversation, when the rule may still mark it. A person's "Don't track" there is final. */
  function open(threadId: string): TrackedThread | null {
    const thread = trackableThread(store, threadId);
    if (!thread || thread.task.tracked === true || thread.task.untrackedAt !== undefined) return null;
    if (thread.kind === "bot") {
      const { routineRunId, outside, botApi } = thread.task;
      if (routineRunId || outside || botApi) return null;
    }
    return thread;
  }
  const mediumCounts = (thread: TrackedThread): boolean =>
    dontTrackCount(thread.kind === "bot" ? thread.bot : thread.room) < DONT_TRACK_LIMIT;

  /** What a bot does here is the person's work only while their own line is the newest one it answers. */
  const forPerson = (row: Message, threadId: string): boolean => {
    const line = store.activePath(threadId).findLast((one) => one.role === "user" && !one.aside);
    return Boolean(line && (goalStarted(row) ? personLine(line) : personSaid(line)));
  };

  function mark(thread: TrackedThread): void {
    setTracked(store, thread, true, deps.language(thread.task.threadId));
  }

  function mayAsk(thread: TrackedThread, person: string | undefined): boolean {
    const bots = thread.kind === "bot" ? [thread.bot] : thread.room.memberIds.map((id) => store.bot(id));
    return mediumCounts(thread) && deciderReady(deps.config(), "threadTracking") && bots.every((bot) => !bot || helperModelAllowed(bot)) && deps.mayAsk(thread.task.threadId, person);
  }

  async function ask(thread: TrackedThread): Promise<void> {
    const { threadId, title } = thread.task;
    const at = now();
    const path = store.activePath(threadId);
    const newest = path.findLast(personSaid);
    if (!newest || !mayAsk(thread, personOf(newest))) return;
    const { signals, requests } = mediumSignals(path.filter((row) => row.at >= at - TRACKING_WINDOW_MS).slice(-LINES_MAX), personOf(newest));
    if (signals.length < 2 || !requests.length) return;
    const before = asked.get(threadId);
    const heard = before && at < before.until ? before.signals : new Set<MediumSignal>();
    if (before?.running || signals.every((signal) => heard.has(signal))) return;
    recentAsks = recentAsks.filter((one) => one > at - HOUR_MS);
    if (recentAsks.length >= ASKS_PER_HOUR) return;
    recentAsks.push(at);
    const entry = { signals: new Set([...heard, ...signals]), until: at + RETRY_AFTER_FAILURE_MS, running: true };
    asked.set(threadId, entry);
    const { state, instructions } = trackingRequest({ title: titleFor(title, path, personOf(newest)), requests, signals });
    try {
      const answer = await deps.decider.yesNo("threadTracking", state, instructions, { timeoutMs: TRACKING_TIMEOUT_MS });
      if (!answer.ok) return;
      entry.until = at + TRACKING_WINDOW_MS;
      if (!(answer.answers.p >= TRACKING_MIN_P)) return;
      // The person may have tracked it, chosen "Don't track" or deleted it while the model answered: their choice stands.
      const current = open(threadId);
      if (current && mediumCounts(current)) mark(current);
    } finally {
      entry.running = false;
    }
  }

  async function consider(row: Message, threadId: string, handed: boolean): Promise<void> {
    const thread = open(threadId);
    if (!thread) return;
    const said = personSaid(row);
    if (deps.automated(said ? null : row.from?.botId ?? (thread.kind === "bot" ? thread.bot.id : null), threadId)) return;
    if (!said && !forPerson(row, threadId)) return;
    if (handed || goalStarted(row) || (said && givesDeadline(textOf(row)))) mark(thread);
    else await ask(thread);
  }

  return store.onChange((change) => {
    if (change.type === "thread.deleted") asked.delete(change.threadId);
    if (change.type !== "message") return;
    const { message: row, threadId } = change;
    const to = sentTo(row);
    if (!to && !personSaid(row) && !goalStarted(row) && !botDelivered(row) && !botAsked(row)) return;
    if (!open(threadId)) return;
    // Read now: the hand-off can be over by the next tick.
    const handed = to !== undefined && deps.handedWork(threadId, to);
    if (to && !handed) return;
    setImmediate(() => {
      consider(row, threadId, handed).catch((error: unknown) => console.warn(`tracking rule: left a conversation as it was: ${error instanceof Error ? error.name : "error"}`));
    });
  });
}
