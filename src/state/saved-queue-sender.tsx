import { useContext, useEffect } from "react";
import { groupTagWakes, GROUP_TAG_WAKE_CAP } from "../../shared/group-tag-cap";
import { WAITED_ELSEWHERE } from "../../shared/waited-send";
import { servedForOwner, type ServedFor } from "@/lib/saved-copy";
import { changeQueuedMessage, queuedMessages, readQueue, savedCopyOwner, subscribeSavedCopies } from "@/lib/saved-copy-page";
import { waitedTooLong, type QueuedMessage } from "@/lib/saved-queue";
import { ApiError } from "./api";
import { sendArrived } from "./optimistic-send";
import type { Action, AppState } from "./store";
import { StoreSourceContext, type StoreSource } from "./store-context";

/** What becomes of a waiting message now that the live data is here. `late` and `wakes` need the person's yes. */
export type QueueVerdict = "send" | "arrived" | "failed" | "gone" | "late" | "wakes";

export function queueVerdict(message: QueuedMessage, state: Pick<AppState, "bots" | "groups" | "config">, now = Date.now()): QueueVerdict {
  if (message.state === "gone") return "gone";
  const room = message.room ? state.groups.find((group) => group.id === message.ownerId) : undefined;
  const owner = message.room ? room : state.bots.find((bot) => bot.id === message.ownerId && !bot.hidden);
  if (!owner || (owner.threadId !== message.threadId && !owner.tasks?.some((task) => task.threadId === message.threadId))) return "gone";
  if (owner.threadId === message.threadId && sendArrived(owner.messages, message.id)) return "arrived";
  if (message.state === "failed") return "failed";
  if (waitedTooLong(message, now)) return "late";
  if (room && message.askedAt === 0) {
    const members = room.memberIds.flatMap((id) => state.bots.find((bot) => bot.id === id) ?? []);
    if (groupTagWakes(message.text, members, { holds: room.holds, paused: state.config?.heldBots, groups: room.mentionGroups }).length > GROUP_TAG_WAKE_CAP) return "wakes";
  }
  return "send";
}

const inState = (state: QueuedMessage["state"]) => (message: QueuedMessage): QueuedMessage => ({ ...message, state });

/** Sends what waited, one after another in the order it was typed, once the live data of the same server and person is
 * here. A message that fails or needs a yes holds back the ones after it. Returns its end. */
export function sendSavedQueue({ getState, subscribe, dispatch }: Pick<StoreSource, "getState" | "subscribe" | "dispatch">): () => void {
  let ended = false, running = false, again = false;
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

  const sendNext = async (): Promise<boolean> => {
    if (!ready()) return false;
    const waiting = await readQueue(), state = ready();
    const next = waiting.find((message) => message.state !== "gone");
    if (!state || !next) return false;
    const verdict = queueVerdict(next, state);
    if (verdict === "arrived") await changeQueuedMessage(next.id, () => null);
    else if (verdict === "gone") await changeQueuedMessage(next.id, inState("gone"));
    if (verdict === "arrived" || verdict === "gone") return true;
    if (verdict !== "send") return false;
    const mine = await changeQueuedMessage(next.id, (message) => (message.state === "failed" || message.state === "gone" ? undefined : { ...message, state: "sending" }));
    if (!mine) return ready() !== null;
    const now = ready();
    if (!now) { await changeQueuedMessage(mine.id, inState("waiting")); return false; }
    const { error } = await post(mine, now.servedFor);
    if (error === undefined) await changeQueuedMessage(mine.id, () => null);
    else if (error instanceof ApiError && error.body?.code === WAITED_ELSEWHERE) {
      refusedBy = now.servedFor;
      await changeQueuedMessage(mine.id, inState("waiting"));
    } else await changeQueuedMessage(mine.id, inState("failed"));
    return error === undefined;
  };

  const run = async () => {
    if (running) { again = true; return; }
    running = true;
    do {
      again = false;
      while (await sendNext());
    } while (again && ready());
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
