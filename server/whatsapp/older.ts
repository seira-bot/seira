import { WHATSAPP_OLDER, type WhatsAppOlderResult } from "../../shared/whatsapp-chats.ts";
import type { WhatsAppDriver } from "./driver.ts";
import type { InboxRows } from "./inbox-rows.ts";
import type { WhatsAppInbox } from "./inbox.ts";

/**
 * Asks the phone for the messages before the oldest one that Seira has of a chat. The phone answers with a history batch,
 * which the store takes like every other one: it starts no bot turn and counts as read.
 *
 * Only the answer to an open request ends that request. A chat has one request at a time, and whoever asks again
 * meanwhile gets the same result. An answer that comes too late is still stored.
 */

/** How long the phone has to answer after it was asked. */
export const WA_OLDER_TIMEOUT_MS = 30_000;

export interface OlderMessagesDeps {
  request: WhatsAppDriver["request"];
  inbox: Pick<WhatsAppInbox, "chatOf">;
  rows: Pick<InboxRows, "oldest" | "lastFromHistory">;
  timeoutMs?: number;
}

export interface OlderMessages {
  /** Undefined when there is no such chat, or none of which the phone can send older messages. */
  ask(numberId: string, id: string): Promise<WhatsAppOlderResult> | undefined;
  /** The last part of an answer is stored, or a part could not be stored. */
  answered(numberId: string, request: string, stored: boolean): void;
  stop(): void;
}

export function createOlderMessages({ request, inbox, rows, timeoutMs = WA_OLDER_TIMEOUT_MS }: OlderMessagesDeps): OlderMessages {
  const open = new Map<string, Promise<WhatsAppOlderResult>>();
  /** How to end each request that the phone did not answer yet, by the number and the id of the request. */
  const waiting = new Map<string, (stored: boolean) => void>();
  let stopped = false;

  async function run(numberId: string, chat: string, before: NonNullable<ReturnType<InboxRows["oldest"]>>): Promise<WhatsAppOlderResult> {
    const had = rows.lastFromHistory(numberId, chat);
    let key: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const stored = await new Promise<boolean>((done) => {
        timer = setTimeout(() => done(false), timeoutMs);
        timer.unref?.();
        request({ type: "history_request", number: numberId, chat, before: before.id, before_at: before.at, before_from_me: before.fromMe, count: WHATSAPP_OLDER }, (id) => {
          key = `${numberId} ${id}`;
          waiting.set(key, done);
        }).then((result) => { if (!result.ok) done(false); }, () => done(false));
      });
      if (!stored || stopped) return "no_answer";
      return rows.lastFromHistory(numberId, chat) > had ? "loaded" : "none";
    } finally {
      clearTimeout(timer);
      if (key !== undefined) waiting.delete(key);
    }
  }

  return {
    ask(numberId, id) {
      const chat = inbox.chatOf(numberId, id);
      if (chat === undefined) return undefined;
      const key = `${numberId} ${chat}`;
      const same = open.get(key);
      if (same) return same;
      const before = rows.oldest(numberId, chat);
      if (!before) return undefined;
      const asked = run(numberId, chat, before).finally(() => open.delete(key));
      open.set(key, asked);
      return asked;
    },
    answered(numberId, id, stored) {
      waiting.get(`${numberId} ${id}`)?.(stored);
    },
    stop() {
      stopped = true;
      for (const end of waiting.values()) end(false);
    },
  };
}
