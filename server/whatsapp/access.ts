import type { WhatsAppHolderRole } from "../../shared/whatsapp-numbers.ts";
import type { ChatKind } from "./chat-store.ts";
import type { WaHolder, WaNumber } from "./numbers-config.ts";

/**
 * Says what one bot may do in one WhatsApp chat. Every read, send and handoff of a bot asks here.
 *
 * Rules that this file keeps:
 * - A bot with its own record on the number keeps to it, also when a department of it may do more, as in `router.ts`.
 * - A bot counts as a member of a department while both the record and the department have it.
 * - Keep private wins over every record, and one address of the person is enough for it.
 * - What WhatsApp did not say counts as a no: a group that may be for admins only, and a number that may not be an admin.
 */

const RANK: Record<WhatsAppHolderRole, number> = { read: 1, send: 2, answers: 3 };

export type ChatFacts = {
  kind: ChatKind;
  /** The chat, and for a direct chat every known address of the person. */
  addresses: readonly string[];
  /** The chat began after the number was linked. */
  isNew: boolean;
  weAdmin?: boolean;
  adminsOnly?: boolean;
};

export type Departments = ReadonlyMap<string, ReadonlySet<string>>;

/** The records that count for a bot. */
export function recordsOf(number: WaNumber, bot: string, departments: Departments): WaHolder[] {
  const own = number.holders.find((holder) => holder.kind === "bot" && holder.id === bot);
  if (own) return [own];
  return number.holders.filter((holder) => holder.kind === "department" && holder.members?.includes(bot) === true && departments.get(holder.id)?.has(bot) === true);
}

export function isPrivate(number: WaNumber, addresses: readonly string[]): boolean {
  return addresses.some((address) => number.privateChats.includes(address));
}

/** What the bot may do in this chat, or undefined when the chat is none of its business. */
export function roleIn(number: WaNumber, bot: string, chat: ChatFacts, departments: Departments): WhatsAppHolderRole | undefined {
  if (chat.kind === "community" || isPrivate(number, chat.addresses)) return undefined;
  const takes = (record: WaHolder): boolean =>
    record.scope === "all" || (record.scope === "new" ? chat.isNew : chat.addresses.some((address) => record.chats?.includes(address) === true));
  return recordsOf(number, bot, departments).filter(takes).map((record) => record.role)
    .reduce<WhatsAppHolderRole | undefined>((best, role) => (best === undefined || RANK[role] > RANK[best] ? role : best), undefined);
}

export const mayAct = (role: WhatsAppHolderRole | undefined, needed: WhatsAppHolderRole): boolean => role !== undefined && RANK[role] >= RANK[needed];

/** Why the number itself cannot write in a chat of this kind. */
export type NoPost = "community" | "announcement" | "admins_only" | "group_unknown" | "channel";

export function cannotPost(chat: Pick<ChatFacts, "kind" | "weAdmin" | "adminsOnly">): NoPost | undefined {
  if (chat.kind === "direct") return undefined;
  if (chat.kind === "community") return "community";
  if (chat.weAdmin === true) return undefined;
  if (chat.kind === "newsletter") return "channel";
  if (chat.kind === "announcement") return "announcement";
  if (chat.adminsOnly === undefined) return "group_unknown";
  return chat.adminsOnly ? "admins_only" : undefined;
}

/**
 * A person in Keep private can be there by the address that Seira does not know yet: by the LID of a person who is known
 * by the phone number, or the other way. Nobody can rule it out before a message names both, so the answer is yes then.
 */
export function mayBePrivatePerson(number: WaNumber, addresses: readonly string[]): boolean {
  return ["@s.whatsapp.net", "@lid"].some((server) => !addresses.some((address) => address.endsWith(server)) && number.privateChats.some((chat) => chat.endsWith(server)));
}
