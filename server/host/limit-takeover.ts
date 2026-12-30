import { type ServerToolText } from "../../shared/server-text.ts";
// When the AI a bot runs on reaches its usage limit, or is signed out, the bot carries on with a backup the person chose
// until that limit resets or the AI is signed in again, without anyone being asked, and the person hears it once
// for that stretch. What is held (an engine's limit on the reset clock, one model's own limit, a sign-in that expired)
// is saved, so every new turn and thread of every bot starts on the AI that carries on, a restart included.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { approvalModeFor, modelSwitchNeedsAsk, type ApprovalMode } from "../../shared/approval-mode.ts";
import { crossesZaiPlan, zaiPlanModel } from "../../shared/opencode-model-id.ts";
import { writeFileAtomic } from "../atomic.ts";
import { recoveryCapabilityError } from "../automatic-recovery.ts";
import { otherSignInOfSameSubscription, ownPlanAccount } from "../../shared/limit-backup.ts";
import type { InstanceConfigMap, ProviderAdapter, RuntimeEvent } from "../contracts.ts";
import { readyToRun, withNewBotEffort, type DefaultSelectionContext, type SelectableInstance } from "../default-model-selection.ts";
import { engineFailureKind } from "../drivers/engine-errors.ts";
import { classifyError } from "../drivers/retry.ts";
import { billsEachUse, failoverLine, limitBackupAllowed, outageLine, signedOutLine, type LimitFailover } from "../limit-failover.ts";
import { LimitNotices, limitNoticeText, signedOutNoticeText } from "../limit-notices.ts";
import { UNNAMED_LIMIT_MS } from "../limit-resets.ts";
import type { ModelSelection } from "../../shared/wire.ts";

/** What a usage limit refused (the runtime error's `limit`): the account on that engine, one model's own window, or
 * one model's extra usage credits. */
export type LimitScope = "engine" | "model" | "credits";
/** Why another AI carries on: one of those limits, the AI's sign-in expired, or its provider is failing. */
export type TakeoverScope = LimitScope | "signed-out" | "outage";

/** A model's own limit holds that model at most this long before it is tried again, in case its window ended early. */
export const MODEL_HOLD_MS = 6 * 60 * 60_000;
/** A signed-out AI is tried again by a new turn no sooner than this after its last refusal, in case it signed in again
 * some way this server did not see; a finished sign-in in the app, or a turn on it that works, ends the hold at once. */
export const SIGNED_OUT_RECHECK_MS = UNNAMED_LIMIT_MS;
/** A sign-out's first notice to a bot stands until the AI is signed in again or works. */
const SIGNED_OUT_STRETCH_MS = 30 * 24 * 60 * 60_000;
/** Refusals never end a sign-out's stretch, so the person is told again this often, once across all bots. */
export const SIGNED_OUT_REPEAT_MS = 24 * 60 * 60_000;
const EVERY_BOT = "every-bot";
/** After its provider failed, an AI takes no new turn for this long when a backup can. Each failure after such a wait
 * doubles the next one, up to OUTAGE_MAX_HOLD_MS, until a turn on it works. */
export const OUTAGE_HOLD_MS = 5 * 60_000;
export const OUTAGE_MAX_HOLD_MS = 60 * 60_000;

/** A model held by its own limit: until when, when the limit said it resets, and which limit it is. */
export interface ModelHold { until: number; resetsAt?: number; scope: "model" | "credits" }

export type TakeoverEngine = SelectableInstance & { displayName?: string; capabilities: ProviderAdapter["capabilities"] };
type TakeoverAccount = Pick<TakeoverEngine, "instanceId" | "driverKind">;
type Bot = { id: string; name: string };
/** A bot as one of its threads sees it: its approval level decides which AI it may move to by itself. */
type ThreadBot = Bot & Parameters<typeof approvalModeFor>[0];

export interface LimitTakeoverDeps {
  file: string;
  /** Where model holds and sign-outs are kept across restarts. */
  holdsFile?: string;
  /** Every engine here as last read: no probe, so a turn never waits on one. */
  engines(): TakeoverEngine[];
  configs(): InstanceConfigMap;
  context: DefaultSelectionContext;
  /** Until when this engine refuses work, or null. */
  blockedUntil(instanceId: string, model?: string): number | null;
  /** When this engine's limit resets, when that is known. */
  resetAt?(instanceId: string, model?: string): number | null;
  /** The backups the person chose for this bot, or for every bot. */
  chosen(botId: string, from: ModelSelection): ModelSelection[];
  /** The backups for an AI whose provider fails; Automatic recovery's only while it is on. `chosen` when not given. */
  outageChosen?(botId: string, from: ModelSelection): ModelSelection[];
  /** The backups a signed-out AI's turns go to, as for a turn its AI never started: the bot's own list, or the
   * installation's backups, in order, while Automatic recovery is on. `chosen` when not given. */
  signedOutChosen?(botId: string): ModelSelection[];
  /** The person agreed to move conversations between accounts of the same service at a usage limit. */
  rotates?(): boolean;
  engineName(instanceId: string): string;
  tell(bot: Bot, text: string): void;
  /** A conversation moved off a limited or signed-out AI: it goes back once that ends. */
  record(failover: LimitFailover): void;
  /** SEIRA_QUOTA_SWITCH: off, nothing carries on by itself. */
  enabled?(): boolean;
  /** Where the AIs run, for the sign-out notice: "on the Cloud", "on this computer". */
  where?: string;
  /** The AI's status, as last read, says it is signed out. */
  signedOutNow?(instanceId: string): boolean;
  /** A sign-out was first noticed: what the app shows of that AI's sign-in is read again. */
  signedOutNoticed?(instanceId: string): void;
  /** The bots that run on this AI, for the sign-out notice's list of those with nothing to carry on for them. */
  botsOn?(instanceId: string): Array<ThreadBot & { modelSelection: ModelSelection }>;
  now?(): number;
}

interface SavedHolds { models?: Record<string, ModelHold>; signedOut?: Record<string, number> }

/** A turn its AI stopped for want of a sign-in. ACP engines stop an account out of credit or with no active plan as
 * "auth_required" too; signing in again fixes neither, so those words are no sign-out. */
export function signedOutStop(stopReason: string | null | undefined, said: string | undefined): boolean {
  return stopReason === "auth_required" && !(said && (engineFailureKind(said) === "credits" || classifyError({ text: said }).reason === "quota"));
}

const PROVIDER_DOWN = /\btemporary server problem\b|\binternal server error\b|\bbad gateway\b|\bservice unavailable\b|\bServiceUnavailableError\b|\bworkspace routing discovery (?:failed|timed out)\b/i;
/** Only a reach that got to the provider: "fetch failed" or a name that does not resolve is this computer offline, where a backup fails too. */
const CONNECTION_LOST = /\b(?:econnreset|econnrefused|connection reset|connection refused|socket hang up)\b/i;
const NOT_THE_PROVIDER = new Set(["tool_error", "auth_required", "interrupted", "cancelled"]);

/** A turn stopped because its AI's provider is overloaded, failing or dropping connections, by the engine's own words. */
export function outageStop(stopReason: string | null | undefined, said: string | undefined): boolean {
  if (!said || NOT_THE_PROVIDER.has(stopReason ?? "")) return false;
  const kind = engineFailureKind(said);
  return kind ? kind === "overloaded" || kind === "server" : (PROVIDER_DOWN.test(said) || CONNECTION_LOST.test(said)) && classifyError({ text: said }).transient;
}
/** A row a conversation shows when its turn carried on elsewhere: `setup` marks the one signing in fixes. */
export interface CarriedOnRow extends ServerToolText { name: string; ok: boolean; setup?: boolean }

export function createLimitTakeover(deps: LimitTakeoverDeps) {
  const now = deps.now ?? Date.now;
  const notices = new LimitNotices(deps.file, now);
  const heldModels = new Map<string, ModelHold>();
  /** Each signed-out AI and when it last refused a turn for that. */
  const signedOut = new Map<string, number>();
  /** What each thread's turn said in its last setup error, until that turn ends. */
  const setupSaid = new Map<string, string>();
  /** What each thread's turn said in its last error, until that turn ends. */
  const errorSaid = new Map<string, string>();
  /** Each AI whose provider failed: no new turns until then, and how long that wait was. In memory only: a restart tries it. */
  const outages = new Map<string, { until: number; wait: number }>();
  const modelKey = ({ instanceId, model }: ModelSelection) => `${instanceId}\u0000${zaiPlanModel(model) ?? model}`;
  const signedOutKey = (instanceId: string) => `signed-out\u0000${instanceId}`;
  const outageKey = (instanceId: string) => `outage\u0000${instanceId}`;
  const incidentKey = (botId: string) => `incident\u0000${botId}`;
  /** The notice and incident key of what refused: the account on an engine, a sign-in, or one model. */
  const limitedKey = (from: ModelSelection, scope: TakeoverScope) => scope === "engine" ? from.instanceId
    : scope === "signed-out" ? signedOutKey(from.instanceId) : scope === "outage" ? outageKey(from.instanceId) : modelKey(from);

  /** What a restart left held, without what has run out. */
  const load = (file: string): void => {
    let saved: SavedHolds;
    try { saved = JSON.parse(readFileSync(file, "utf8")) as SavedHolds; } catch { return; }
    for (const [key, hold] of Object.entries(saved?.models ?? {})) {
      if (Number.isFinite(hold?.until) && hold.until > now() && (hold.scope === "model" || hold.scope === "credits")) heldModels.set(key, hold);
    }
    for (const [instanceId, at] of Object.entries(saved?.signedOut ?? {})) {
      if (Number.isFinite(at) && at > now() - SIGNED_OUT_STRETCH_MS) signedOut.set(instanceId, at);
    }
  };
  if (deps.holdsFile) load(deps.holdsFile);

  const save = (): void => {
    if (!deps.holdsFile) return;
    const holds: SavedHolds = { models: Object.fromEntries(heldModels), signedOut: Object.fromEntries(signedOut) };
    try {
      writeFileAtomic(deps.holdsFile, JSON.stringify(holds), { mode: 0o600 });
    } catch (error) {
      console.error(`limit takeover: could not save holds: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const modelHeld = (selection: ModelSelection): ModelHold | null => {
    const held = heldModels.get(modelKey(selection));
    if (!held) return null;
    if (held.until > now()) return held;
    heldModels.delete(modelKey(selection));
    save();
    return null;
  };

  const holdModel = (selection: ModelSelection, scope: "model" | "credits", resetsAt?: number): void => {
    const at = now(), named = resetsAt !== undefined && resetsAt > at ? resetsAt : undefined;
    heldModels.set(modelKey(selection), { until: Math.min(named ?? at + UNNAMED_LIMIT_MS, at + MODEL_HOLD_MS), ...(named ? { resetsAt: named } : {}), scope });
    save();
  };

  /** A new turn on this AI goes to another one: it refused a sign-in within the re-check interval, or its status says
   * it is still signed out. */
  const signedOutHeld = (instanceId: string): boolean => {
    const at = signedOut.get(instanceId);
    return at !== undefined && (now() - at < SIGNED_OUT_RECHECK_MS || deps.signedOutNow?.(instanceId) === true);
  };

  const noteSignedOut = (instanceId: string): void => {
    const first = !signedOut.has(instanceId);
    signedOut.set(instanceId, now());
    save();
    if (first) deps.signedOutNoticed?.(instanceId);
  };

  /** The AI is signed in again, or a turn on it worked: every bot's next turn may use it, and its next sign-out is told. */
  const signedIn = (instanceId: string): void => {
    if (!signedOut.delete(instanceId)) return;
    save();
    notices.endedEverywhere(signedOutKey(instanceId));
  };

  const outageHeld = (instanceId: string): boolean => (outages.get(instanceId)?.until ?? 0) > now();

  /** The AI's provider failed a turn. Turns that fail while it is already held do not lengthen the wait. */
  const noteOutage = (instanceId: string): void => {
    if (outageHeld(instanceId)) return;
    const wait = Math.min((outages.get(instanceId)?.wait ?? OUTAGE_HOLD_MS / 2) * 2, OUTAGE_MAX_HOLD_MS);
    outages.set(instanceId, { until: now() + wait, wait });
  };

  const ownPlan = (engine: TakeoverEngine) => ownPlanAccount(engine, deps.context?.company?.(engine.instanceId) === true) && !billsEachUse(deps.configs()[engine.instanceId]);
  const takeTurns = (from: TakeoverEngine, to: TakeoverEngine): boolean => deps.rotates?.() === true && otherSignInOfSameSubscription(from, to) && ownPlan(from) && ownPlan(to);

  const usable = (engines: TakeoverEngine[], current: TakeoverEngine, selection: ModelSelection, scope: TakeoverScope | "pool", approval?: ApprovalMode): boolean => {
    const engine = engines.find((candidate) => candidate.instanceId === selection.instanceId);
    if (!engine || !readyToRun(engine, deps.context) || deps.blockedUntil(engine.instanceId, selection.model) !== null || modelHeld(selection) !== null) return false;
    if (engine.instanceId !== current.instanceId) {
      if (signedOutHeld(engine.instanceId) || outageHeld(engine.instanceId)) return false;
      // Another sign-in to the same plan carries a limit only when the person agreed to rotate accounts; it may stand in for one signed out, and a pay-per-use key may hand the conversation back to the plan.
      const keyHandsBack = scope === "pool" && billsEachUse(deps.configs()[current.instanceId]);
      const rotates = scope !== "pool" && scope !== "outage" && takeTurns(current, engine);
      if (scope !== "signed-out" && !keyHandsBack && !limitBackupAllowed(current, engine, deps.configs()[engine.instanceId], rotates)) return false;
      // The same rule as switching by hand: a level the other AI has no such mode for needs the person first.
      if (approval && modelSwitchNeedsAsk(approval, current.driverKind, engine.driverKind)) return false;
    }
    if (recoveryCapabilityError(current, engine)) return false;
    return engine.models.default === selection.model || engine.models.options.some((model) => model.id === selection.model);
  };

  /** What `backups` picks from, in order, whether or not each can run now. */
  function candidates(botId: string, from: ModelSelection, scope: TakeoverScope, engines: TakeoverEngine[], current: TakeoverEngine): ModelSelection[] {
    const out: ModelSelection[] = [];
    if ((scope === "model" || scope === "credits") && !crossesZaiPlan(from.model, current.models.default)) {
      out.push({ instanceId: current.instanceId, model: current.models.default });
    }
    if (scope !== "signed-out" && scope !== "outage") {
      for (const engine of engines) {
        if (!takeTurns(current, engine)) continue;
        const same = engine.models.options.some((model) => model.id === from.model);
        out.push({ ...from, instanceId: engine.instanceId, model: same ? from.model : engine.models.default });
      }
    }
    const chosen = scope === "signed-out" ? deps.signedOutChosen?.(botId) : scope === "outage" ? deps.outageChosen?.(botId, from) : undefined;
    out.push(...(chosen ?? deps.chosen(botId, from)));
    return out;
  }

  /** `selection` as it runs on `engine` when it takes over from `from`. */
  const takenOver = (selection: ModelSelection, from: ModelSelection, { capabilities: { effortLevels, modelVariants } }: TakeoverEngine): ModelSelection => withNewBotEffort({
    instanceId: selection.instanceId, model: selection.model,
    ...(selection.effort && effortLevels?.includes(selection.effort) ? { effort: selection.effort } : {}),
    ...(selection.variant && modelVariants ? { variant: selection.variant } : {}),
  }, from.effort, effortLevels);

  /** The AIs that may carry on while `from` is limited, signed out or down, best first: for one model's limit the same AI's own
   * default model, then, when the person agreed to it, the other accounts of the same service, then the backups the person chose. No other AI is picked for them: with none of those usable the bot
   * waits for the reset or a sign-in. A backup with no effort of its own runs at `from`'s when it has that level.
   * `approval`: the thread's level, when known. */
  function backups(botId: string, from: ModelSelection, scope: TakeoverScope = "engine", approval?: ApprovalMode): ModelSelection[] {
    const engines = deps.engines();
    const current = engines.find((engine) => engine.instanceId === from.instanceId);
    if (!current) return [];
    const out: ModelSelection[] = [];
    for (const selection of candidates(botId, from, scope, engines, current)) {
      if (selection.instanceId === from.instanceId && (scope === "engine" || scope === "signed-out" || scope === "outage" || modelKey(selection) === modelKey(from))) continue;
      if (out.some((known) => known.instanceId === selection.instanceId && known.model === selection.model)) continue;
      if (usable(engines, current, selection, scope, approval)) out.push(takenOver(selection, from, engines.find((engine) => engine.instanceId === selection.instanceId)!));
    }
    return out;
  }

  /** Every AI that `backups` can name for a turn on `from`, through any number of takeovers, also one that cannot run now. */
  function destinations(botId: string, from: ModelSelection): ModelSelection[] {
    const engines = deps.engines(), out: ModelSelection[] = [], waiting = [from];
    for (const left of waiting) {
      const current = engines.find((engine) => engine.instanceId === left.instanceId);
      if (!current) continue;
      for (const scope of ["model", "signed-out", "outage"] as const) {
        for (const selection of candidates(botId, left, scope, engines, current)) {
          const engine = engines.find((candidate) => candidate.instanceId === selection.instanceId);
          const next = engine && takenOver(selection, left, engine);
          if (!next || out.some((known) => isDeepStrictEqual(known, next))) continue;
          out.push(next);
          waiting.push(next);
        }
      }
    }
    return out;
  }

  const label = (selection: ModelSelection, from: ModelSelection) => (selection.instanceId === from.instanceId
    ? `${deps.engineName(selection.instanceId)} ${selection.model}` : deps.engineName(selection.instanceId));
  /** What refused, as the person knows it: the AI, or for one model's own limit that AI's model. */
  const refusedName = (from: ModelSelection, scope: TakeoverScope) => (scope === "model" || scope === "credits"
    ? `${deps.engineName(from.instanceId)} ${from.model}` : deps.engineName(from.instanceId));

  /** Once for this stretch of `from`'s limit or sign-out, and for a sign-out again every SIGNED_OUT_REPEAT_MS: which AI carries
   * on for `bot` meanwhile, or that it waits. The words told, or null when there is nothing to say now. */
  const tell = (bot: Bot, from: ModelSelection, facts: { resetsAt?: number; scope?: TakeoverScope; backup?: ModelSelection }): string | null => {
    const scope = facts.scope ?? "engine";
    const signOut = scope === "signed-out";
    const first = notices.first(bot.id, limitedKey(from, scope), signOut ? now() + SIGNED_OUT_STRETCH_MS : facts.resetsAt);
    const scheduled = signOut && notices.due(EVERY_BOT, limitedKey(from, scope), SIGNED_OUT_REPEAT_MS);
    if (!first && !scheduled) return null;
    const backup = facts.backup ? { backup: label(facts.backup, from) } : {};
    const stuck = signOut && !facts.backup ? (deps.botsOn?.(from.instanceId) ?? []).filter((one) => backups(one.id, one.modelSelection, "signed-out", approvalModeFor(one)).length === 0).map((one) => one.name) : [];
    const text = signOut ? signedOutNoticeText({ engine: refusedName(from, scope), bot: bot.name, where: deps.where ?? "on this computer", ...backup, ...(stuck.length ? { stuck } : {}) })
      : limitNoticeText({ engine: refusedName(from, scope), bot: bot.name, ...(facts.resetsAt ? { resetsAt: facts.resetsAt } : {}), ...(scope === "credits" ? { credits: true } : {}), ...backup });
    deps.tell(bot, text);
    return text;
  };

  /** A conversation of `botId` moved from `from` to `to` because `from` was limited, signed out or down; it goes back once
   * that ends. */
  const moved = (botId: string, threadId: string, from: ModelSelection, to: ModelSelection, resetsAt?: number, scope?: TakeoverScope): void => {
    deps.record({ botId, threadId, from, to, resetsAt: resetsAt ?? null, at: now(), ...(scope === "signed-out" || scope === "outage" ? { why: scope } : {}) });
  };

  /** A turn on `selection` worked for this bot: its engine's next limit is a new stretch, and it is plainly signed in. */
  const worked = (botId: string, selection: ModelSelection): void => {
    for (const who of [botId, incidentKey(botId)]) {
      notices.ended(who, selection.instanceId);
      notices.ended(who, modelKey(selection));
    }
    if (heldModels.delete(modelKey(selection))) save();
    if (outages.delete(selection.instanceId)) notices.endedEverywhere(outageKey(selection.instanceId));
    signedIn(selection.instanceId);
  };

  return {
    backups,
    destinations,
    /** Every backup the person chose for a limit or an outage, also one that cannot run now: it may by the time one comes. */
    chosenBackups: (botId: string, from: ModelSelection): ModelSelection[] => deps.enabled?.() === false ? [] : deps.chosen(botId, from),
    /** Whether `to` may take over a turn `from`'s usage limit refused, with account rotation as the person set it. */
    limitBackupAllowed(from: TakeoverAccount, to: TakeoverAccount): boolean {
      const engines = deps.rotates?.() ? deps.engines() : [], find = (id: string) => engines.find((engine) => engine.instanceId === id);
      const left = find(from.instanceId), next = find(to.instanceId);
      return limitBackupAllowed(from, to, deps.configs()[to.instanceId], Boolean(left && next && takeTurns(left, next)));
    },
    canCarry(from: ModelSelection, to: ModelSelection, approval?: ApprovalMode): boolean {
      if (to.instanceId === from.instanceId) return deps.blockedUntil(to.instanceId, to.model) === null && modelHeld(to) === null && !signedOutHeld(to.instanceId) && !outageHeld(to.instanceId);
      const engines = deps.engines(), current = engines.find((engine) => engine.instanceId === from.instanceId);
      return Boolean(current) && usable(engines, current!, to, "pool", approval);
    },
    /** This model alone, held by its own limit; null when it is not. */
    modelHeld,
    /** This model's own limit refused a turn: it is held until the reset the limit named, an hour when it named none,
     * and at most MODEL_HOLD_MS. */
    holdModel,
    /** The AI refused a turn because it is signed out. */
    noteSignedOut,
    signedIn,
    /** Whether a conversation moved off this signed-out AI waits before going back: until it is signed in again or a
     * turn on it works. */
    stillSignedOut: (instanceId: string): boolean => signedOut.has(instanceId),
    /** This AI's provider failed moments ago: new turns go elsewhere, and a conversation moved off it waits to go back. */
    outageHeld,
    /** Before a turn on `selection`: what holds that AI, when another AI can take the turn instead, so it starts there
     * with no refused turn first. Null when nothing holds it, or when nothing could carry on and the AI is tried as
     * usual. `recovering`: Automatic recovery has backups of its own for a limit. */
    heldAtStart(bot: ThreadBot, selection: ModelSelection, recovering = false): { scope: TakeoverScope; resetsAt?: number } | null {
      const engineUntil = deps.blockedUntil(selection.instanceId, selection.model);
      const model = engineUntil === null ? modelHeld(selection) : null;
      const scope: TakeoverScope | null = engineUntil !== null ? "engine" : model ? model.scope : signedOutHeld(selection.instanceId) ? "signed-out" : outageHeld(selection.instanceId) ? "outage" : null;
      if (!scope) return null;
      const carries = (deps.enabled?.() ?? true) && backups(bot.id, selection, scope, approvalModeFor(bot)).length > 0;
      if (!carries && !(recovering && scope !== "signed-out" && scope !== "outage")) return null;
      const resetsAt = scope === "engine" ? deps.resetAt?.(selection.instanceId, selection.model) ?? undefined : model?.resetsAt;
      return { scope, ...(resetsAt && resetsAt > now() ? { resetsAt } : {}) };
    },
    /** Every runtime event of a bot's thread, with the model its turn ran on: a model's own limit holds that model, a
     * refused sign-in or a failing provider holds the AI, and a turn that works ends what held it. */
    noteRuntimeEvent(botId: string, selection: ModelSelection | undefined, event: RuntimeEvent): void {
      if (event.type === "runtime.error") errorSaid.set(event.threadId, event.message);
      if (event.type === "runtime.error" && event.setup) setupSaid.set(event.threadId, event.message);
      const said = event.type === "turn.completed" || event.type === "session.exited" ? setupSaid.get(event.threadId) : undefined;
      if (said !== undefined) setupSaid.delete(event.threadId);
      const failed = event.type === "turn.completed" || event.type === "session.exited" ? errorSaid.get(event.threadId) : undefined;
      if (event.type === "turn.started" || failed !== undefined) errorSaid.delete(event.threadId);
      if (!selection) return;
      if (event.type === "runtime.error" && (event.limit === "model" || event.limit === "credits")) {
        for (const model of event.limitModels?.length ? event.limitModels : [selection.model]) holdModel({ ...selection, model }, event.limit, event.limitResetsAt);
      }
      else if (event.type === "turn.completed" && event.ok) worked(botId, selection);
      else if (event.type === "turn.completed" && signedOutStop(event.stopReason, said)) noteSignedOut(selection.instanceId);
      else if (event.type === "turn.completed" && outageStop(event.stopReason, failed)) noteOutage(selection.instanceId);
    },
    tell,
    moved,
    /** A turn refused at its start (a limit, a sign-out or an outage) runs on `to` now: the conversation goes back once that ends,
     * the person hears it once, and these are the rows its conversation shows: one line, and for a sign-out told here,
     * the notice whose Sign in fixes it. An outage is only that one line: it is short, and nothing is asked of the person. */
    carriedOn(bot: Bot, threadId: string, from: ModelSelection, to: ModelSelection, facts: { scope: TakeoverScope; resetsAt?: number }): CarriedOnRow[] {
      moved(bot.id, threadId, from, to, facts.resetsAt, facts.scope);
      if (facts.scope === "outage") {
        const names = { from: refusedName(from, facts.scope), to: label(to, from) };
        return [{ name: `recovery: ${outageLine(names.from, names.to)}`, ok: true, nameCode: "chat.notice.failoverOutage", nameParams: names }];
      }
      const told = tell(bot, from, { ...facts, backup: to });
      const line = facts.scope === "signed-out" ? signedOutLine(refusedName(from, facts.scope), label(to, from))
        : failoverLine(refusedName(from, facts.scope), label(to, from), facts.resetsAt);
      return [{ name: `recovery: ${line}`, ok: true, ...(facts.scope === "signed-out" ? { nameCode: "chat.notice.failoverSignedOut", nameParams: { from: refusedName(from, facts.scope), to: label(to, from) } } : {}) }, ...(told && facts.scope === "signed-out" ? [{ name: `notice: ${told}`, ok: true, setup: true }] : [])];
    },
    /** True once per bot for each stretch of this limit or sign-out: the one incident its Chief is told about, not one per
     * refused turn. */
    firstIncident(botId: string, from: ModelSelection, scope: TakeoverScope = "engine", resetsAt?: number): boolean {
      return notices.first(incidentKey(botId), limitedKey(from, scope), scope === "signed-out" ? now() + SIGNED_OUT_STRETCH_MS : resetsAt);
    },
    worked,
  };
}

export type LimitTakeover = ReturnType<typeof createLimitTakeover>;
