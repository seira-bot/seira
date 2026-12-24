import { useContext, useEffect } from "react";
import { groupTagWakes, GROUP_TAG_WAKE_CAP } from "../../shared/group-tag-cap";
import { holdChangeForLine, isStopCommand } from "../../shared/room-holds";
import { WAITED_ELSEWHERE } from "../../shared/waited-send";
import { servedForOwner, type ServedFor } from "@/lib/saved-copy";
import { changeQueuedMessage, queuedMessages, readQueue, savedCopyOwner, subscribeSavedCopies } from "@/lib/saved-copy-page";
import { waitedTooLong, type QueueAsk, type QueuedMessage } from "@/lib/saved-queue";
import { ApiError } from "./api";
import { sendArrived } from "./optimistic-send";
import type { Action, AppState } from "./store";
import { StoreSourceContext, type StoreSource } from "./store-context";

/** What becomes of a waiting message now that the live data is here. `asks` needs the person's yes. */
export type QueueVerdict = "send" | "arrived" | "failed" | "gone" | "asks";
type Live = Pick<AppState, "bots" | "groups" | "config">;

/** What the person has yet to say yes to. The server reads stops and holds with the same functions. */
export function queueAsks(message: QueuedMessage, state: Live, now = Date.now()): QueueAsk[] {
  const asks: QueueAsk[] = waitedTooLong(message, now) ? ["late"] : [];
  const room = message.room ? state.groups.find((group) => group.id === message.ownerId) : undefined;
  if (room) {
    const members = room.memberIds.flatMap((id) => state.bots.find((bot) => bot.id === id && !bot.hidden) ?? []);
    if (groupTagWakes(message.text, members, { holds: room.holds, paused: state.config?.heldBots, groups: room.mentionGroups }).length > GROUP_TAG_WAKE_CAP) asks.push("wakes");
    const change = room.dm ? null : holdChangeForLine(message.text, members, room.holds, undefined, now, room.mentionGroups);
    if (change && (change.held.length || change.released.length)) asks.push("stops");
  } else if (isStopCommand(message.text, state.bots.find((bot) => bot.id === message.ownerId)?.name)) asks.push("stops");
  return asks.filter((ask) => ask === "late" || !message.agreed.includes(ask));
}

export function queueVerdict(message: QueuedMessage, state: Live, now = Date.now()): QueueVerdict {
  if (message.state === "gone") return "gone";
  const room = message.room ? state.groups.find((group) => group.id === message.ownerId) : undefined;
  const owner = message.room ? room : state.bots.find((bot) => bot.id === message.ownerId && !bot.hidden);
  if (!owner || (owner.threadId !== message.threadId && !owner.tasks?.some((task) => task.threadId === message.threadId))) return "gone";
  if (owner.threadId === message.threadId && sendArrived(owner.messages, message.id)) return "arrived";
  if (message.state === "failed") return "failed";
  return queueAsks(message, state, now).length ? "asks" : "send";
}

const inState = (state: QueuedMessage["state"]) => (message: QueuedMessage): QueuedMessage => ({ ...message, state });

/** Sends what waited, one after another in the order it was typed, once the live data of the same server and person is
 * here. A message that fails or needs a yes holds back the ones after it. A change that this device can't write ends the round:
 * trying again at once would post the same message over and over. Returns its end. */
export function sendSavedQueue({ getState, subscribe, dispatch }: Pick<StoreSource, "getState" | "subscribe" | "dispatch">): () => void {
  let ended = false, running = false, again = false, unwritable = false;
  let live: ServedFor | undefined, refusedBy: ServedFor | undefined;

  /** The app's state while it is the live data of the server and person this queue belongs to. */
  const ready = (): (AppState & { servedFor: ServedFor }) | null => {
    const state = getState(), owner = savedCopyOwner(), { servedFor } = state;
    return !ended && state.hydrated && servedFor && servedFor !== refusedBy && owner && servedForOwner(servedFor, owner) ? { ...state, servedFor } : null;
  };

  const post = (message: QueuedMessage, waitedFor: ServedFor) => new Promise<{ error?: unknown }>((done) => {
    const send = { text: message.text, sendId: message.id, threadId: message.threadId, waitedFor, onSent: () => done({}), onError: (error: unknown) => done({ error: error ?? new Error() }) };
    dispatch(message.room ? { type: "sendGroup", groupId: message.ownerId, ...send } satisfies Action : { type: "send", typed: true, botId: message.ownerId, ...send } satisfies Action);
  });

  /** False when this device could not write the change. */
  const change = async (id: string, to: (message: QueuedMessage) => QueuedMessage | null | undefined) => {
    const made = await changeQueuedMessage(id, to);
    if (made === false) unwritable = true;
    return made;
  };

  const sendNext = async (): Promise<boolean> => {
    if (!ready()) return false;
    const waiting = await readQueue(), state = ready();
    const next = waiting.find((message) => message.state !== "gone");
    if (!state || !next) return false;
    const verdict = queueVerdict(next, state);
    if (verdict === "arrived") return await change(next.id, () => null) !== false;
    if (verdict === "gone") return await change(next.id, inState("gone")) !== false;
    if (verdict !== "send") return false;
    const mine = await change(next.id, (message) => (message.state === "failed" || message.state === "gone" ? undefined : { ...message, state: "sending" }));
    if (!mine) return mine !== false && ready() !== null;
    const now = ready();
    if (!now) { await change(mine.id, inState("waiting")); return false; }
    const { error } = await post(mine, now.servedFor);
    if (error === undefined) return await change(mine.id, () => null) !== false;
    if (error instanceof ApiError && error.body?.code === WAITED_ELSEWHERE) {
      refusedBy = now.servedFor;
      await change(mine.id, inState("waiting"));
    } else await change(mine.id, inState("failed"));
    return false;
  };

  const run = async () => {
    if (running) { again = true; return; }
    running = true;
    unwritable = false;
    do {
      again = false;
      while (await sendNext());
    } while (again && !unwritable && ready());
    running = false;
  };

  const connected = () => {
    const { hydrated, servedFor } = getState();
    if (!hydrated || servedFor === live) return;
    live = servedFor;
    void run();
  };
  const changed = () => { if (queuedMessages().some((message) => message.state === "waiting")) void run(); };
  const stops = [subscribe(connected), subscribeSavedCopies(changed)];
  connected();
  return () => {
    ended = true;
    for (const stop of stops) stop();
  };
}

export function SavedQueueSender() {
  const source = useContext(StoreSourceContext);
  useEffect(() => (source ? sendSavedQueue(source) : undefined), [source]);
  return null;
}
