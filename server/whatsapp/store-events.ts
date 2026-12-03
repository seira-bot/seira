import type { ChatStore } from "./chat-store.ts";
import type { WhatsAppDriver, WhatsAppDriverEvent, WhatsAppEventToken } from "./driver.ts";

/** Waits between two tries to answer an event while the pipe to the engine is full. */
const BUSY_RETRY_MS = 100;
const BUSY_RETRIES = 50;

/**
 * Connects the engine to the chat store. A message goes into the store first, in one transaction, and
 * only then does the server answer `stored`, so the engine confirms it to WhatsApp after it is safe.
 * If the store fails, the answer is `failed` and the engine keeps the message unconfirmed.
 *
 * Only `msg` and `group` are handled here. Another event that needs an answer (`history`, `newsletter`,
 * `call`) gets none yet: the engine keeps it unconfirmed until a later slice stores it.
 *
 * Returns a function that detaches the store.
 */
export function attachChatStore(driver: WhatsAppDriver, store: ChatStore): () => void {
  let stopped = false;

  function answer(token: WhatsAppEventToken, outcome: "stored" | "duplicate" | "discarded" | "failed", tries = 0): void {
    if (stopped) return;
    const result = driver.acknowledge(token, outcome);
    if (result === "busy" && tries < BUSY_RETRIES) {
      setTimeout(() => answer(token, outcome, tries + 1), BUSY_RETRY_MS).unref();
    }
  }

  const stop = driver.onEvent((event: WhatsAppDriverEvent) => {
    if (event.type === "group") {
      try {
        store.upsertGroup(event.number, {
          chat: event.chat,
          kind: event.kind,
          title: event.title,
          parent: event.parent,
          memberCount: event.member_count,
          weAdmin: event.we_admin,
          adminsOnly: event.admins_only,
          ephemeralSecs: event.ephemeral_secs,
          members: event.members,
        });
      } catch {
        // The next group event repeats the details. The log has no content to add.
      }
      return;
    }
    if (event.type !== "msg") return;
    let outcome: "stored" | "duplicate" | "discarded" | "failed";
    try {
      outcome = store.store(event.number, event.message, event.source).outcome;
    } catch {
      outcome = "failed";
    }
    answer(event.ackToken, outcome);
  });

  return () => {
    stopped = true;
    stop();
  };
}
