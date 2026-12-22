// What a saved Codex reset does around the spend itself (codex-reset-use.ts): the conversations its limit stopped carry
// on, the AI is asked again, and the use is in the chat and the activity log. Two things start one: the person's own
// press, and the setting, when a turn stops at the limit with nothing else to carry it on.
import { readFileSync } from "node:fs";
import { z } from "zod";

import type { ResetUseReport } from "../../shared/limit-reset.ts";
import { formatServerText } from "../../shared/server-text.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import { writeFileAtomic } from "../atomic.ts";
import { CHAT_NOTICE } from "../chat-notices.ts";
import { RESET_COOLDOWN_MS, type CodexResetUse, type ResetUse } from "../codex-reset-use.ts";
import type { CodexSavedResets } from "../codex-saved-resets.ts";
import type { DecisionActor } from "../decision-log.ts";
import type { LimitResetClock } from "../limit-resets.ts";
import type { QuotaSwitch, StoppedTurn } from "../quota-switch.ts";

/** Between two conversations that carry on after one reset, so they do not start all at once. */
const STAGGER_MS = 5_000;
/** Longer than the longest window (a week): an older stop is not this limit's. */
const STOPPED_MAX_AGE_MS = 8 * 24 * 60 * 60_000;
const MAX_STOPPED = 100;

const stoppedSchema = z.array(z.object({
  botId: z.string(), threadId: z.string(), engine: z.string(), messageId: z.string(), rootId: z.string().optional(), at: z.number(),
}));

export interface SavedResetUseDeps {
  /** The conversations a limit stopped, kept across restarts. */
  file: string;
  resets: Pick<CodexResetUse, "use">;
  saved: Pick<CodexSavedResets, "source" | "sameAccount" | "note" | "refresh">;
  clock: Pick<LimitResetClock, "blockedUntil" | "limit" | "wasReset" | "refresh">;
  /** The owner's setting now, for a conversation whose turns are the owner's own work: never a guest's or a member's. */
  enabled(threadId: string): boolean;
  engines(): string[];
  engineName(engine: string): string;
  botName(botId: string): string;
  resume: QuotaSwitch["resume"];
  /** The conversation waits for the limit's own reset no longer. */
  stopWaiting(botId: string, threadId: string): void;
  note(threadId: string, key: keyof typeof CHAT_NOTICE, params: Record<string, string | number>): void;
  record(row: Omit<AdminActionRow, "at">): void;
  later?(ms: number, run: () => void): void;
  now?(): number;
}

export function createSavedResetUse(deps: SavedResetUseDeps) {
  const now = deps.now ?? Date.now;
  const later = deps.later ?? ((ms: number, run: () => void) => { setTimeout(run, ms).unref?.(); });
  const stopped = new Map<string, StoppedTurn>();
  const due = new Set<string>();
  let nextSlot = 0;
  try {
    for (const turn of stoppedSchema.parse(JSON.parse(readFileSync(deps.file, "utf8")))) if (turn.at > now() - STOPPED_MAX_AGE_MS) stopped.set(turn.threadId, turn);
  } catch { /* none kept: those conversations keep their Retry */ }

  const keep = (): void => {
    try { writeFileAtomic(deps.file, JSON.stringify([...stopped.values()]), { mode: 0o600 }); }
    catch (error) { console.error(`stopped conversations: could not save: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const forget = (threadId: string): void => { if (stopped.delete(threadId)) keep(); };
  const remember = (turn: StoppedTurn): void => {
    stopped.delete(turn.threadId);
    stopped.set(turn.threadId, turn);
    for (const [threadId, { at }] of stopped) if (stopped.size > MAX_STOPPED || at <= now() - STOPPED_MAX_AGE_MS) stopped.delete(threadId);
    keep();
  };

  /** True when the conversation carries on. */
  const carryOn = async (turn: StoppedTurn, left?: number): Promise<boolean> => {
    if (stopped.get(turn.threadId) !== turn) return false;
    forget(turn.threadId);
    const key = left === undefined ? "chat.notice.savedResetOthers" : "chat.notice.savedResetContinuing";
    const params = { engine: deps.engineName(turn.engine), name: deps.botName(turn.botId), ...(left === undefined ? {} : { left }) };
    return deps.resume(turn, { text: formatServerText(CHAT_NOTICE[key], params), words: { key, params } });
  };

  const carryOnSoon = (turn: StoppedTurn): void => {
    if (due.has(turn.threadId)) return;
    due.add(turn.threadId);
    nextSlot = Math.max(nextSlot, now()) + STAGGER_MS;
    later(nextSlot - now(), () => {
      due.delete(turn.threadId);
      // Refused again since: it waits for the next reset, with the others.
      if (deps.clock.blockedUntil(turn.engine) === null) void carryOn(turn);
    });
  };

  const reopen = async (engine: string): Promise<void> => {
    const engines = deps.engines().filter((other) => other === engine || deps.saved.sameAccount(engine, other));
    for (const one of engines) deps.clock.wasReset(one);
    await deps.clock.refresh(true);
    // The first may have joined a read begun before the reset.
    if (deps.clock.limit(engine)?.blocked) {
      for (const one of engines) deps.clock.wasReset(one);
      await deps.clock.refresh(true);
    }
  };

  /** After a reset. `first` hears how many are left. True when `first` carries on, or will in a moment. */
  const settle = async (engine: string, use: Extract<ResetUse, { outcome: "reset" }>, first: StoppedTurn | undefined, actor: DecisionActor | null): Promise<boolean> => {
    if (use.shared) {
      if (first && stopped.get(first.threadId) === first) carryOnSoon(first);
      return first !== undefined;
    }
    if (use.credits) deps.saved.note(engine, use.credits);
    else void deps.saved.refresh(0);
    deps.record({ category: "engine", action: "engine.use-saved-reset", target: { kind: "engine", id: engine, name: deps.engineName(engine) },
      after: { left: use.left, automatic: actor === null }, actor: actor ?? { kind: "worker" } });
    const waiting = [...stopped.values()].filter((turn) => turn.engine === engine || deps.saved.sameAccount(engine, turn.engine));
    // Before the usage is read again: a read that shows the reset starts what waits for it, and each would run twice.
    for (const { botId, threadId } of waiting) deps.stopWaiting(botId, threadId);
    void reopen(engine).catch(() => undefined);
    const carried = first ? await carryOn(first, use.left) : false;
    for (const turn of waiting) if (stopped.get(turn.threadId) === turn) carryOnSoon(turn);
    return carried;
  };

  const automatic = async (turn: StoppedTurn, again: boolean): Promise<boolean> => {
    const use = await deps.resets.use({ engine: turn.engine, by: "automatic", stoppedAt: turn.at });
    if (use.outcome === "reset") {
      if (!await settle(turn.engine, use, turn, null)) deps.note(turn.threadId, "chat.notice.savedResetUsed", { engine: deps.engineName(turn.engine), left: use.left });
      return true;
    }
    // Asked once more under the same key. Later, the next stop or the person's press does.
    if (use.outcome === "unsure" && again) later(RESET_COOLDOWN_MS + 1_000, () => { if (stopped.get(turn.threadId) === turn) void automatic(turn, false).catch(() => undefined); });
    return false;
  };

  return {
    async turnStopped(turn: StoppedTurn): Promise<boolean> {
      try {
        if (!deps.saved.source(turn.engine)) return false;
        remember(turn);
        return deps.enabled(turn.threadId) && await automatic(turn, true);
      } catch (error) {
        console.error(`saved resets: ${turn.threadId} waits for its limit: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
    turnWorked: forget,
    /** The owner's or an admin's own press. */
    async usedByPerson(engine: string, conversation: { botId: string; threadId: string } | null, actor: DecisionActor): Promise<ResetUseReport> {
      const use = await deps.resets.use({ engine, by: "person" });
      if (use.outcome !== "reset") {
        if (use.outcome === "notAtLimit" || use.outcome === "nothingToReset") await reopen(engine);
        else if (use.outcome === "noCredit") void deps.saved.refresh(0);
        return { outcome: use.outcome };
      }
      const turn = conversation ? stopped.get(conversation.threadId) : undefined;
      const continued = await settle(engine, use, turn?.botId === conversation?.botId ? turn : undefined, actor);
      if (conversation && !continued) deps.note(conversation.threadId, "chat.notice.savedResetUsed", { engine: deps.engineName(engine), left: use.left });
      return { outcome: "reset", left: use.left, continued };
    },
  };
}

export type SavedResetUse = ReturnType<typeof createSavedResetUse>;
