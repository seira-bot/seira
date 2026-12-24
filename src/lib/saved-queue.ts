import { savedCopyKey, type SavedOwner } from "./saved-copy";

/** After this long a message goes out only when the person says so again. */
export const QUEUE_ASKS_AFTER_MS = 24 * 60 * 60 * 1_000;
export const QUEUE_MAX = 50;
export const QUEUE_TEXT_MAX = 200_000;
const ID_MAX = 200;

export interface QueueTarget { ownerId: string; threadId: string; room: boolean; chatName: string }

/** A message typed before the page was connected. `id` is its sendId on every attempt, so the server runs it once.
 * `sending`: it may have reached the server already, so it can't be cancelled. `gone`: its chat is, and it never goes out. */
export interface QueuedMessage extends QueueTarget {
  id: string;
  /** The saved copy it belongs to, and the rights that copy was saved under. */
  key: string;
  access: string;
  seq: number;
  text: string;
  at: number;
  /** When the person said again that it may go out; 0 until then. */
  askedAt: number;
  state: "waiting" | "sending" | "failed" | "gone";
}
export type NewQueuedMessage = Pick<QueuedMessage, "id" | "text" | "at" | keyof QueueTarget>;

const id = (value: unknown): value is string => typeof value === "string" && value !== "" && value.length <= ID_MAX;
const time = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const STATES: readonly unknown[] = ["waiting", "sending", "failed", "gone"] satisfies QueuedMessage["state"][];

/** A record from the disk, null when it is damaged or not `owner`'s. */
export function readQueuedMessage(value: unknown, owner: SavedOwner): QueuedMessage | null {
  const raw = Object(value) as Record<string, unknown>;
  if (raw.key !== savedCopyKey(owner) || raw.access !== owner.access) return null;
  if (!id(raw.id) || !id(raw.ownerId) || !id(raw.threadId) || typeof raw.room !== "boolean" || typeof raw.chatName !== "string") return null;
  if (typeof raw.text !== "string" || !raw.text.trim() || !time(raw.seq) || !time(raw.at) || !time(raw.askedAt) || !STATES.includes(raw.state)) return null;
  return {
    id: raw.id, key: raw.key, access: raw.access, seq: raw.seq, ownerId: raw.ownerId, threadId: raw.threadId, room: raw.room,
    chatName: raw.chatName, text: raw.text, at: raw.at, askedAt: raw.askedAt, state: raw.state as QueuedMessage["state"],
  };
}

/** True also when the clock went back by that much: then nobody knows how long it waited. */
export const waitedTooLong = (message: Pick<QueuedMessage, "at" | "askedAt">, now = Date.now()) => Math.abs(now - (message.askedAt || message.at)) > QUEUE_ASKS_AFTER_MS;
