import { WHATSAPP_UNSEND_WINDOW_MS, type WhatsAppHandTo } from "../../shared/whatsapp-chats.ts";
import { type Departments, isPrivate } from "./access.ts";
import { isSetApart } from "./chat-address.ts";
import type { ChatStore, StoredChat } from "./chat-store.ts";
import type { ChatDelivery } from "./delivery-state.ts";
import type { WhatsAppDriver, WhatsAppRequestError } from "./driver.ts";
import { giveChat, giveLastAgain } from "./give-chat.ts";
import type { WhatsAppInbox } from "./inbox.ts";
import type { WaNumber } from "./numbers-config.ts";
import { pickFromHolder, WA_OWNER_ACTIVE_MS } from "./router.ts";

/**
 * What the person does in one chat on the number page: ends the quiet period, gives the chat to another bot or
 * department, and unsends a message of a bot.
 *
 * Rules that this file keeps:
 * - A chat and a message come as the ids of `inbox.ts`, so no phone number and no address is in a request.
 * - A chat in Keep private counts as no chat.
 * - The person can give a chat only to a bot that the router could give it to: it is here, it answers this chat, and its
 *   AI can be confined. Otherwise a chat would go to a bot that its Which chats setting leaves out.
 * - Giving a chat away does not end the quiet period: the person did not say that bots may write now.
 * - A message that came in the quiet period went to no bot. When the person lets bots answer now, the last one goes to
 *   a bot, unless the person answered it.
 * - A message that a bot answered does not go to the next bot: the other person would get two answers.
 */

/** `cannot`: neither the bot nor a bot of the department can answer this chat. */
export type HandToResult = "handed" | "no_chat" | "cannot";
/** `unsure`: the message can be gone or not. */
export type UnsendResult = "unsent" | "no_message" | "too_late" | "failed" | "unsure" | "not_running";

/** The request did not get to WhatsApp, because the program or the connection of the number is not there. */
const NOT_THERE: ReadonlySet<WhatsAppRequestError> = new Set(["unavailable", "not_connected", "child_exited", "shutting_down"]);

export interface WhatsAppPersonActions {
  /** Let bots answer now. */
  endQuiet(numberId: string, chat: string): "ended" | "no_chat";
  handTo(numberId: string, chat: string, to: WhatsAppHandTo): HandToResult;
  /** Deletes a message that a bot sent, for everyone. */
  unsend(numberId: string, chat: string, message: number): Promise<UnsendResult>;
}

export interface WhatsAppPersonActionsDeps {
  chats: ChatStore;
  inbox: Pick<WhatsAppInbox, "chatOf">;
  number(id: string): WaNumber | undefined;
  request: WhatsAppDriver["request"];
  /** False after WhatsApp stopped. The store is closed then. */
  open(): boolean;
  run(): void;
  /** The bot that works on this chat now already answered in it. */
  answeredNow(numberId: string, chat: string): boolean;
  departments(): Departments;
  runningTurns(): ReadonlyMap<string, number>;
  canConfine(bot: string): boolean;
  now(): number;
}

type Found = { number: WaNumber; address: string; stored: StoredChat; state: ChatDelivery; addresses: string[] };

export function createWhatsAppPersonActions(deps: WhatsAppPersonActionsDeps): WhatsAppPersonActions {
  const { chats, now } = deps;

  function find(numberId: string, id: string): Found | undefined {
    const number = deps.number(numberId);
    const address = number && deps.inbox.chatOf(numberId, id);
    const stored = address === undefined ? undefined : chats.chat(numberId, address);
    if (!number || address === undefined || !stored) return undefined;
    const state = chats.delivery.chat(numberId, address);
    const addresses = [address, ...state.otherAddresses];
    return isPrivate(number, addresses) ? undefined : { number, address, stored, state, addresses };
  }

  return {
    endQuiet(numberId, id) {
      const found = find(numberId, id);
      if (!found || !chats.delivery.endQuiet(numberId, found.address)) return "no_chat";
      const { number, address, stored, state } = found;
      const quiet = state.quietUntil !== undefined && state.quietUntil > now();
      if (quiet && giveLastAgain({ chats, ownAddresses: chats.delivery.ownAddresses }, number, { address, kind: stored.kind }, true)) deps.run();
      return "ended";
    },
    handTo(numberId, id, to) {
      const found = find(numberId, id);
      if (!found) return "no_chat";
      const { number, address, stored, state, addresses } = found;
      const holder = number.holders.find((one) => one.kind === to.kind && one.id === to.id);
      // Nobody can write in a chat that was set apart.
      if (!holder || isSetApart(address)) return "cannot";
      const has = state.owner !== undefined && now() - state.owner.activeAt < WA_OWNER_ACTIVE_MS ? state.owner.bot : undefined;
      const next = pickFromHolder(holder, {
        number, chat: { kind: stored.kind, ...state }, runningTurns: deps.runningTurns(), departments: deps.departments(), lastPicked: chats.delivery.lastPicked(numberId),
      }, addresses, (bot) => deps.canConfine(bot) && (to.kind === "bot" || bot !== has));
      if (next === undefined) return "cannot";
      if (next === has) return "handed";
      if (holder.kind === "department") chats.delivery.setLastPicked(numberId, holder.id, next);
      chats.outbox.note(numberId, "given", next);
      const quiet = state.quietUntil !== undefined && state.quietUntil > now();
      // Asked before the chat has its new owner. The turn of the first bot has no say about the chat after that.
      const answered = deps.answeredNow(numberId, address);
      if (answered) chats.delivery.setWaiting(numberId, address, false);
      giveChat({ chats, run: deps.run, ownAddresses: chats.delivery.ownAddresses, now }, number, { address, kind: stored.kind }, next, state.waiting && !quiet && !answered);
      return "handed";
    },
    async unsend(numberId, id, message) {
      const found = find(numberId, id);
      const messageId = found && chats.outbox.messageId(numberId, found.address, message);
      const sent = messageId === undefined ? undefined : chats.outbox.sent(numberId, found!.address, messageId);
      if (!found || messageId === undefined || !sent) return "no_message";
      if (now() - sent.at >= WHATSAPP_UNSEND_WINDOW_MS) return "too_late";
      const chat = found.address;
      // Security: the phone number in this address can belong to somebody else by now.
      if (isSetApart(chat)) return "failed";
      const result = await deps.request({ type: "revoke", number: numberId, chat, message: messageId });
      // The engine also says `failed` when the connection broke in the middle.
      if (!result.ok) return result.uncertain || result.error === "failed" ? "unsure" : NOT_THERE.has(result.error) ? "not_running" : "failed";
      if (!deps.open()) return "not_running";
      // A second request for the same message can have ended first.
      if (!chats.outbox.sent(numberId, chat, messageId)) return "unsent";
      chats.store(numberId, { chat, id: messageId, sender: chats.delivery.ownAddresses(numberId)?.[0] ?? "self@s.whatsapp.net", from_me: true, at: sent.at, kind: "text", change: "delete" }, "live");
      chats.outbox.note(numberId, "unsent", sent.bot);
      return "unsent";
    },
  };
}
