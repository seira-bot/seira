import { randomBytes } from "node:crypto";

import type { ChatStore } from "./chat-store.ts";
import type { WhatsAppDriver, WhatsAppRequestError } from "./driver.ts";

/**
 * Sends the messages of bots, one after another in each chat.
 *
 * Rules that this file keeps:
 * - `allowed` runs again after the typing time, right before the message leaves: in these seconds the person can write
 *   from the phone, change a record or stop the turn. Nothing runs between that check and the send.
 * - The message is in the store before the engine gets it (`outbox.ts`).
 * - No message goes out twice. When nobody knows if it left, it stays in the chat and the bot is told not to repeat it.
 */

/** The bot shows as typing for this long before a message, so an answer does not look like a machine's. */
export const WA_TYPING_MIN_MS = 1_000;
export const WA_TYPING_MAX_MS = 6_000;
const TYPING_MS_PER_CHARACTER = 25;

export const typingTime = (text: string): number => Math.min(WA_TYPING_MAX_MS, Math.max(WA_TYPING_MIN_MS, text.length * TYPING_MS_PER_CHARACTER));

/** The engine did not get the message, so nothing left. */
const NEVER_LEFT: ReadonlySet<WhatsAppRequestError> = new Set(["unavailable", "unknown_number", "not_connected", "not_allowed", "busy", "invalid", "shutting_down"]);

export type SendInput<R> = {
  numberId: string;
  /** The chat as it is known now. Its messages go out one after another. */
  chat: string;
  /** The same chat right before the message leaves: the chat of a person can become one with a chat of that person under another address. */
  chatNow(): string;
  bot: string;
  text: string;
  self: string;
  channel: boolean;
  /** Set when the message starts a chat. Asked again right before the send. */
  dailyLimit(): number | undefined;
  /** Why the message may not leave, or undefined. */
  allowed(): R | undefined;
};

export type SendEnd<R> =
  | { sent: true; id: string }
  | { sent: false; refused: R }
  | { sent: false; limit: number }
  | { sent: false; error: WhatsAppRequestError | "gone"; uncertain: boolean };

/** False when it is certain that the engine got no message. The daily limit counts, because people can have seen the bot type. */
export const mayHaveLeft = (end: SendEnd<unknown>): boolean => end.sent || "limit" in end || ("error" in end && (end.uncertain || !(NEVER_LEFT as ReadonlySet<string>).has(end.error)));

export interface WhatsAppSender {
  send<R>(input: SendInput<R>): Promise<SendEnd<R>>;
}

/** WhatsApp gives its own messages ids of this form. */
export const newMessageId = (): string => `3EB0${randomBytes(9).toString("hex").toUpperCase()}`;

export type WhatsAppSenderDeps = {
  driver: Pick<WhatsAppDriver, "request">;
  chats: Pick<ChatStore, "outbox" | "chat">;
  /** Tests replace it. */
  sleep?: (ms: number) => Promise<void>;
};

export function createWhatsAppSender({ driver, chats, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) }: WhatsAppSenderDeps): WhatsAppSender {
  const queues = new Map<string, Promise<unknown>>();

  async function sendNow<R>(input: SendInput<R>): Promise<SendEnd<R>> {
    const { numberId, bot, text, self } = input;
    const before = input.allowed();
    if (before !== undefined) return { sent: false, refused: before };
    // The person must not see a bot typing that may not write. The place itself is taken with the message.
    const limit = input.dailyLimit();
    const againAt = limit === undefined ? undefined : chats.outbox.limitReached(numberId, input.chatNow(), limit);
    if (againAt !== undefined) return { sent: false, limit: againAt };
    // Nobody waits for the typing mark: a message goes out without it too.
    if (!input.channel) void driver.request({ type: "typing", number: numberId, chat: input.chatNow(), state: "composing" }).catch(() => {});
    await sleep(typingTime(text));
    const now = input.allowed();
    if (now !== undefined) return { sent: false, refused: now };
    const chat = input.chatNow();
    const id = newMessageId();
    const dailyLimit = input.dailyLimit();
    const seconds = chats.chat(numberId, chat)?.ephemeralSecs;
    const prepared = chats.outbox.prepare({ numberId, chat, id, bot, text, self, ...(seconds ? { expiresInMs: seconds * 1000 } : {}), ...(dailyLimit === undefined ? {} : { dailyLimit }) });
    if (!prepared.ok) return prepared.reason === "limit" ? { sent: false, limit: prepared.againAt } : { sent: false, error: "gone", uncertain: false };
    const result = await driver.request({ type: "send", number: numberId, chat, message: id, text }).catch(() => ({ ok: false as const, error: "failed" as const, uncertain: true }));
    if (result.ok) {
      chats.outbox.settle(numberId, id, "sent");
      return { sent: true, id };
    }
    // The stored message stays while it can have reached the chat. The engine also says `failed` when the connection
    // broke in the middle of a send.
    if (result.uncertain || result.error === "failed") return { sent: false, error: result.error, uncertain: true };
    const arrived = chats.outbox.settle(numberId, id, NEVER_LEFT.has(result.error) ? "never_left" : "failed");
    return arrived ? { sent: true, id } : { sent: false, error: result.error, uncertain: false };
  }

  return {
    send(input) {
      const key = `${input.numberId} ${input.chat}`;
      const run = (queues.get(key) ?? Promise.resolve()).then(() => sendNow(input));
      const settled = run.catch(() => {}).finally(() => {
        if (queues.get(key) === settled) queues.delete(key);
      });
      queues.set(key, settled);
      return run;
    },
  };
}
