// The Bot API's automation door: an outside caller starts one of a bot's saved automations and reads back what it said.
// Only a key that acts as the bot's owner may start one: a run does the bot's real work, with its tools and its access
// level, so it is the owner's own work and nobody else's. The answer is the run's own words, written by the bot's
// standing instructions, so it is the bot's voice; the reply also carries the bot's voice settings, so a caller that
// speaks it can speak it the way the bot does.
import { redactSecretsInText } from "../shared/redact.ts";

import type { BotApiAutomationReply } from "../shared/bot-api.ts";

import type { RoutineManager } from "./routines.ts";
import type { Store } from "./store.ts";

/** One of the bot's saved automations, as far as a caller needs to know. */
export interface BotApiAutomation {
  id: string;
  name: string;
  botId: string;
  /** "bot" runs for one bot; a room goal belongs to a room, not to a bot's key. */
  target: string;
}

/** A run of one of those automations, as far as a caller needs to know. */
export interface BotApiAutomationRun {
  id: string;
  routineId: string;
  botId: string;
  status: string;
  /** What the bot said. */
  output?: string;
  error?: string;
  /** The run stopped for the person: it asked something only they can answer. */
  attention?: string;
  /** The conversation the run posted to. */
  threadId?: string;
  report?: { state: string; threadId?: string };
}

export interface BotApiAutomationDeps {
  /** The bot's saved automations. */
  listAutomations(): BotApiAutomation[];
  /** Starts one now; null when there is no such automation. */
  runNow(id: string): { id: string } | null;
  /** A run's state now. */
  findRun(id: string): BotApiAutomationRun | null;
  /** The bot's voice: the id it speaks with, and whether it speaks its replies. */
  voice(botId: string): { id?: string; speak: boolean } | undefined;
  /** How long a call waits by default for a run to settle. */
  waitMs?: number;
}

/** A run that has said all it will say. */
const SETTLED = new Set(["completed", "failed", "cancelled", "missed"]);
const POLL_MS = 250;

/** A run that takes longer than this is left to the caller: they read it again with its id. */
export const BOT_API_AUTOMATION_DEFAULT_WAIT_MS = 30_000;

export type BotApiAutomationAnswer = { status: number; body: BotApiAutomationReply | { error: string } };

export interface BotApiAutomationRunner {
  /** Starts one of the bot's saved automations and waits for what it says. */
  run(botId: string, automationId: string, waitSeconds?: number): Promise<BotApiAutomationAnswer>;
  /** A run of one of them, as it stands now. */
  read(botId: string, automationId: string, runId: string): BotApiAutomationAnswer;
}

export function createBotApiAutomations(deps: BotApiAutomationDeps): BotApiAutomationRunner {
  const waitMs = deps.waitMs ?? BOT_API_AUTOMATION_DEFAULT_WAIT_MS;

  /** The automation, when the caller's own bot owns it. */
  const owned = (botId: string, automationId: string): BotApiAutomation | undefined => {
    const automation = deps.listAutomations().find((candidate) => candidate.id === automationId);
    if (!automation || automation.botId !== botId || automation.target !== "bot") return undefined;
    return automation;
  };

  /** What the run says now, in the bot's own words. */
  const answer = (botId: string, run: BotApiAutomationRun): BotApiAutomationReply => {
    const voice = deps.voice(botId);
    const needsPerson = Boolean(run.attention) || run.status === "waiting" || run.report?.state === "pending";
    return {
      run: { id: run.id, status: run.status },
      output: run.output ? redactSecretsInText(run.output) : null,
      thread: run.threadId ?? null,
      voice: voice ? { id: voice.id ?? null, speak: voice.speak } : null,
      needsPerson,
      status: SETTLED.has(run.status) ? "done" : "working",
    };
  };

  async function run(botId: string, automationId: string, waitSeconds?: number): Promise<BotApiAutomationAnswer> {
    if (!owned(botId, automationId)) return { status: 404, body: { error: "no such automation" } };
    let started: { id: string } | null;
    try {
      started = deps.runNow(automationId);
    } catch {
      // The automation itself can't run now (a place that is gone, a hold): the person reads why in the app.
      return { status: 409, body: { error: "This automation can't run right now. Open it in the app to see why." } };
    }
    if (!started) return { status: 404, body: { error: "no such automation" } };
    const deadline = Date.now() + (waitSeconds === undefined ? waitMs : waitSeconds * 1000);
    for (;;) {
      const run = deps.findRun(started.id);
      if (run && SETTLED.has(run.status)) return { status: 200, body: answer(botId, run) };
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    const run = deps.findRun(started.id);
    return { status: 202, body: run ? answer(botId, run) : { run: { id: started.id, status: "working" }, output: null, thread: null, voice: null, needsPerson: false, status: "working" } };
  }

  function read(botId: string, automationId: string, runId: string): BotApiAutomationAnswer {
    if (!owned(botId, automationId)) return { status: 404, body: { error: "no such automation" } };
    const run = deps.findRun(runId);
    if (!run || run.routineId !== automationId || run.botId !== botId) return { status: 404, body: { error: "no such run" } };
    return { status: 200, body: answer(botId, run) };
  }

  return { run, read };
}

/** The automations a bot's key may run, from the app's own routine manager. */
export function botApiAutomationDeps(routines: RoutineManager, store: Pick<Store, "bot">): BotApiAutomationDeps {
  return {
    listAutomations: () => routines.listRoutines().map((routine) => ({ id: routine.id, name: routine.name, botId: routine.botId, target: routine.target })),
    runNow: (id) => routines.runNow(id),
    findRun: (id) => routines.findRun(id),
    voice: (botId) => {
      const bot = store.bot(botId);
      return bot ? { id: bot.voice, speak: bot.speakReplies === true } : undefined;
    },
  };
}
