// What a person's Stop does to a direct thread: the Stop button (POST /api/bots/:id/interrupt), a typed "stop"
// while the bot works (acceptDirectSend), and "Restart turn" from the send menu. A stop ends what the request handed out too.
import type { Handoffs } from "../delta-context.ts";
import { addressesEveryone } from "../../shared/room-holds.ts";
import { isStopCommand } from "../room-holds.ts";
import type { RoutineManager } from "../routines.ts";
import { serverLine } from "../server-lines.ts";
import type { Message, Store } from "../store.ts";
import type { UsageTrigger } from "../usage-ledger.ts";
import type { ResolvedSender } from "../../shared/wire.ts";
import type { Actor } from "./run-owner.ts";
import { PublicError } from "../public-error.ts";

export interface PersonStopDeps {
  store: Pick<Store, "appendMessage" | "bot" | "botByThread" | "groupByThread" | "taskByThread" | "tasks">;
  routines(): Pick<RoutineManager, "activeBotRunForBot" | "cancelRun"> | null;
  handoffs(): Pick<Handoffs, "stoppedByPerson">;
  interruptDirectThread(botId: string, threadId: string, cause?: string, notInterrupted?: (error: unknown) => void): Promise<void>;
  /** Read before the interrupt: what frees the thread once it is interrupted, when no turn's end will. */
  stopping(botId: string, threadId: string): () => void;
  clearUnattended(threadId: string): void;
  /** Subagent groups run here and nothing else does: no turn, teammate, goal or automation. */
  onlyGroups(threadId: string): boolean;
  /** Ends the subagent groups that run here, those `by` may stop; all of them when the server itself stops the
   * thread. Returns whether that ended any. */
  stopGroups(threadId: string, by: Actor | "server"): boolean;
  /** Remembers that the person stopped the turn running in this thread, so it ends as their stop. */
  markStopped(threadId: string, by?: ResolvedSender): void;
  /** Ends a goal running in this one-on-one chat, so the interrupted turn is its last. */
  stopGoal(threadId: string): void;
  /** A turn runs, or teammates are at work, for this thread. */
  working(botId: string, threadId: string): boolean;
  /** The bot waits for the person's answer here: a parked question or an open card. */
  asking(threadId: string): boolean;
  language(threadId: string): string | undefined;
  /** Where several people write, the sentence someone who may not stop this thread's run reads. */
  stopRefusal?(threadId: string, by: Actor): string | null;
}

export interface TypedStop {
  botId: string;
  threadId: string;
  text: string;
  trigger: UsageTrigger;
  personPresent: boolean;
  /** A message an app sent on the person's behalf is never a stop. */
  fromApp: boolean;
  /** This thread's turn is running now. */
  busy: boolean;
  /** The rest of the person's message row, as the busy branch would have recorded it. */
  row: Pick<Message, "replyToId" | "sendId" | "sender" | "via" | "callId">;
  /** Who typed it. */
  by?: Actor;
}

export function createPersonStop(deps: PersonStopDeps) {
  const { store } = deps;

  async function stopThreadForPerson(botId: string, threadId: string, actor: Actor | "server", by?: ResolvedSender): Promise<void> {
    // Read before the groups end. The chat's last request is over then, and may be someone else's: it is not stopped with them.
    const onlyGroups = actor !== "server" && deps.onlyGroups(threadId);
    deps.stopGroups(threadId, actor);
    if (!onlyGroups) await stopTurn(botId, threadId, by);
  }

  /** Stops all work here for a pause, and rejects when a turn could not be interrupted, which a Stop leaves unsaid. */
  async function stopThreadForPause(botId: string, threadId: string): Promise<void> {
    deps.stopGroups(threadId, "server");
    const failures: unknown[] = [];
    await stopTurn(botId, threadId, undefined, (error) => failures.push(error));
    if (failures.length) throw failures[0];
  }

  async function stopTurn(botId: string, threadId: string, by?: ResolvedSender, notInterrupted?: (error: unknown) => void): Promise<void> {
    const routines = deps.routines();
    const routine = routines?.activeBotRunForBot(botId);
    const free = deps.stopping(botId, threadId);
    if (routine?.threadId === threadId) await (notInterrupted ? routines!.cancelRun(routine.id, undefined, notInterrupted) : routines!.cancelRun(routine.id));
    else {
      deps.handoffs().stoppedByPerson(threadId);
      deps.markStopped(threadId, by);
      deps.stopGoal(threadId);
      await deps.interruptDirectThread(botId, threadId, undefined, notInterrupted);
    }
    free();
  }

  /** Only a message made of stop words, from a person, acts as Stop: it is recorded, and never reaches the turn it ends. With no
   * work to stop it goes to the bot as any line does ("stop" may mean the reminders it just set up), unless it is the Team map's
   * @everyone: that goes to every bot, working or not, and starts no engine. */
  async function stopOnTypedCommand(input: TypedStop): Promise<{ ok: true; threadId: string; message: Message } | null> {
    const { botId, threadId, text, trigger, busy } = input;
    if (input.fromApp || (trigger.kind !== "user" && trigger.kind !== "owner") || !isStopCommand(text, store.bot(botId)?.name)) return null;
    const everyone = addressesEveryone(text);
    if (!busy && !everyone && (input.row.via || deps.asking(threadId) || !deps.working(botId, threadId))) return null;
    const by = input.by ?? { admin: false };
    const refusal = (id: string) => deps.stopRefusal?.(id, by) ?? null;
    const refused = everyone ? null : refusal(threadId);
    // Someone else's turn goes on, but not the groups that this person approved next to it.
    let ended = refused !== null && deps.stopGroups(threadId, by);
    if (refused && !ended) throw Object.assign(new PublicError(refused, 403), { code: "stop_not_yours" });
    if (input.personPresent) deps.clearUnattended(threadId);
    const message = store.appendMessage(threadId, { role: "user", kind: "text", text, ...input.row });
    const working = (everyone ? store.tasks(botId).map((task) => task.threadId) : [threadId]).filter((id) => (id === threadId && busy) || deps.working(botId, id));
    for (const id of working) {
      if (refusal(id) !== null) { if (deps.stopGroups(id, by)) ended = true; continue; }
      await stopThreadForPerson(botId, id, by, input.row.sender);
      ended = true;
    }
    if (!ended) store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: serverLine(deps.language(threadId), "server.stop.nothingRunning"), ok: true } });
    return { ok: true as const, threadId, message };
  }

  /** "Restart turn": the message already waits in the queue, ahead of all but the person's own earlier messages, and the
   * queue survives Stop, so stopping the running turn starts it over with that message. Like a typed stop, only a
   * person's own send may end the turn. Subagent groups are no part of the turn, so they go on. */
  async function restartForPerson(botId: string, threadId: string, trigger: UsageTrigger): Promise<void> {
    if (trigger.kind !== "user" && trigger.kind !== "owner") return;
    await stopTurn(botId, threadId);
  }

  return { stopThreadForPerson, stopThreadForPause, stopOnTypedCommand, restartForPerson };
}
