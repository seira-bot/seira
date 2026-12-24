import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { type ChatKind, isStatusUpdate, type MessageSource } from "./chat-store.ts";
import type { WaHolder, WaNumber, WaRule } from "./numbers-config.ts";

/**
 * Picks the one bot that answers a WhatsApp message, or says why no bot does.
 *
 * The module has no I/O, no clock and no memory: the caller gives the records, the state of the chat and the message.
 *
 * Rules that this file keeps:
 * - At most one bot gets a message. That bot exists and holds the number with the Answers role.
 * - A bot never gets a chat that its Which chats setting leaves out, also when it is picked as the owner of the chat, by
 *   a rule or as a member of a department.
 * - A bot that has its own record on the number keeps to that record inside a department too, so a bot with Can read
 *   does not answer because its department does.
 * - A chat in Keep private never starts a turn.
 * - No known address of the number means no mention, and a group whose details did not arrive starts no turn.
 * - The router knows only the addresses that it gets. The caller gives each other address that it learned of the person,
 *   or a chat that is private by one address looks open by the other.
 * - A result without a bot has a reason from a fixed list. It holds no text, name or address, so it can go to a log.
 */

/** The owner bot of a chat keeps it for this long after it was last active there. */
export const WA_OWNER_ACTIVE_MS = 24 * 60 * 60 * 1000;

/** A live message that is older than this on arrival starts no turn. */
export const WA_LATE_MESSAGE_MS = 12 * 60 * 60 * 1000;

export const WA_NO_TURN_REASONS = [
  "private",
  "status",
  "channel",
  "community",
  "announcement",
  "admins_only",
  "history",
  "own_message",
  "changed",
  "expired",
  "not_a_message",
  "groups_never",
  "not_mentioned",
  "group_unknown",
  "late",
  "quiet",
  "unreadable",
  "out_of_scope",
  "no_bot",
] as const;

/** Why a message starts no bot turn. */
export type WaNoTurnReason = (typeof WA_NO_TURN_REASONS)[number];

/** The reasons that leave the chat to the person: a bot would have answered, and none can. */
const WAITING: ReadonlySet<WaNoTurnReason> = new Set(["group_unknown", "late", "unreadable", "out_of_scope", "no_bot"]);

export type WaRoute =
  | {
      turn: true;
      bot: string;
      /** The record on the number that gave the chat to the bot: the bot itself or its department. */
      holder: string;
      /** `owner`: the bot already has the chat. `rule`: a rule matched. `fallback`: no owner and no rule took it. */
      by: "owner" | "rule" | "fallback";
    }
  | {
      turn: false;
      reason: WaNoTurnReason;
      /** True when the caller marks the chat Waiting for you. */
      waiting: boolean;
    };

/** What the server knows about the chat of the message. */
export type WaChatState = {
  kind: ChatKind;
  /** For a direct chat: the other addresses of the person that the server learned from earlier messages. */
  otherAddresses?: readonly string[];
  /** For a group: only admins may write. Missing until the details of the group arrive. */
  adminsOnly?: boolean;
  /** The chat began after the number was linked. It stays true for later messages, for the scope New chats only. */
  isNew: boolean;
  /** The bot that has the chat, and when it was last active there, in epoch milliseconds. */
  owner?: { bot: string; activeAt: number };
  /** The end of the quiet period after the person wrote from their own phone, in epoch milliseconds. */
  quietUntil?: number;
};

export type WaRouteInput = {
  number: WaNumber;
  /** Every address of the number itself. A phone-number address and a LID can both occur in a mention. */
  ownAddresses: readonly string[];
  chat: WaChatState;
  /** A message that the store took for the first time. A copy would start a second turn. */
  message: WaMessage;
  source: MessageSource;
  now: number;
  /** Every bot that exists now, with the number of turns that it runs. An idle bot has 0: a bot that is missing here was deleted. */
  runningTurns: ReadonlyMap<string, number>;
  /** The departments that exist now, with the bots that are in each one now. */
  departments: ReadonlyMap<string, ReadonlySet<string>>;
  /** For a department with Take turns: the bot that it picked last. The caller saves `bot` after each turn that is not by the owner. */
  lastPicked: ReadonlyMap<string, string>;
};

/** What decides if a holder can answer at all, whatever the chat is. */
export type WaAnswering = Pick<WaRouteInput, "number" | "runningTurns" | "departments">;

/**
 * The addresses that name the chat. A direct chat has the address of the other person, who can have a phone-number
 * address and a LID, so a setting for either one counts.
 */
function chatAddresses({ chat, message }: WaRouteInput): string[] {
  if (chat.kind !== "direct") return [message.chat];
  const sender = message.from_me ? [] : [message.sender, ...(message.sender_alt === undefined ? [] : [message.sender_alt])];
  return [message.chat, ...(chat.otherAddresses ?? []), ...sender];
}

const includesAny = (list: readonly string[] | undefined, values: readonly string[]): boolean =>
  list !== undefined && values.some((value) => list.includes(value));

/** Scripts that write words without spaces, or join particles to a name. */
const JOINED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD_CHARACTER = String.raw`[\p{L}\p{M}\p{N}_]`;

/** True when the text has the name as a whole word, with or without `@`. Case and the kind of white space do not count. */
function namesInText(text: string | undefined, names: readonly string[]): boolean {
  if (text === undefined) return false;
  const haystack = text.normalize("NFC");
  return names.some((raw) => {
    const name = raw.normalize("NFC").trim().replace(/^@\s*/, "");
    if (name === "") return false;
    const characters = [...name];
    const before = JOINED.test(characters[0]) ? "" : `(?<!${WORD_CHARACTER})`;
    const after = JOINED.test(characters[characters.length - 1]) ? "" : `(?!${WORD_CHARACTER})`;
    const word = name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&").replace(/\s+/g, "\\s+");
    return new RegExp(`${before}${word}${after}`, "iu").test(haystack);
  });
}

/** Why this message starts no turn, whoever holds the number. */
function noTurnReason(input: WaRouteInput, addresses: readonly string[]): WaNoTurnReason | undefined {
  const { number, chat, message, now } = input;
  if (includesAny(number.privateChats, addresses)) return "private";
  if (isStatusUpdate(message.chat)) return "status";
  if (chat.kind === "newsletter") return "channel";
  if (chat.kind === "community") return "community";
  if (chat.kind === "announcement") return "announcement";
  if (chat.kind === "group" && chat.adminsOnly === true) return "admins_only";
  if (input.source === "history") return "history";
  if (message.from_me) return "own_message";
  if (message.change !== undefined) return "changed";
  if (message.expires_at !== undefined && message.expires_at <= now) return "expired";
  if (message.kind === "system" || message.kind === "call") return "not_a_message";
  if (chat.kind === "group") {
    if (number.groups === "never") return "groups_never";
    if (number.groups === "mentioned" && !includesAny(message.mentions, input.ownAddresses)) return "not_mentioned";
    if (chat.adminsOnly !== false) return "group_unknown";
  }
  if (now - message.at > WA_LATE_MESSAGE_MS) return "late";
  if (chat.quietUntil !== undefined && chat.quietUntil > now) return "quiet";
  // A view-once message has its kind only.
  if (message.kind === "unsupported" || (message.text === undefined && message.media === undefined)) return "unreadable";
  return undefined;
}

/** What picks a bot without a message. */
type PickInput = Pick<WaRouteInput, "number" | "chat" | "runningTurns" | "departments" | "lastPicked">;

/** The bots that a holder can give a chat to, in the order of the record. */
function botsOf(holder: WaHolder, input: WaAnswering): string[] {
  if (holder.role !== "answers") return [];
  if (holder.kind === "bot") return input.runningTurns.has(holder.id) ? [holder.id] : [];
  const now = input.departments.get(holder.id);
  if (now === undefined) return [];
  return (holder.members ?? []).filter((bot) => now.has(bot) && input.runningTurns.has(bot));
}

const ownRecord = (number: WaNumber, bot: string): WaHolder | undefined => number.holders.find((other) => other.kind === "bot" && other.id === bot);

/** The bots of a holder that can answer some chat of the number now. */
export function answeringBots(holder: WaHolder, input: WaAnswering): string[] {
  return botsOf(holder, input).filter((bot) => (ownRecord(input.number, bot)?.role ?? "answers") === "answers");
}

/** `scoped: false` leaves Which chats out, to tell a chat that is out of scope from a number that nobody answers. */
function candidates(holder: WaHolder, input: PickInput, addresses: readonly string[], scoped = true): string[] {
  const takes = (record: WaHolder): boolean =>
    !scoped || record.scope === "all" || (record.scope === "new" ? input.chat.isNew : includesAny(record.chats, addresses));
  if (!takes(holder)) return [];
  return answeringBots(holder, input).filter((bot) => {
    const own = ownRecord(input.number, bot);
    return own === undefined || takes(own);
  });
}

function pickBot(holder: WaHolder, bots: readonly string[], input: PickInput): string | undefined {
  if (holder.kind === "department" && holder.pick === "turns") {
    const last = input.lastPicked.get(holder.id);
    // The place comes from the whole record, so the order goes on after a bot that cannot take this chat.
    const place = last === undefined ? -1 : (holder.members ?? []).indexOf(last);
    return bots.find((bot) => (holder.members ?? []).indexOf(bot) > place) ?? bots[0];
  }
  const turns = (bot: string): number => input.runningTurns.get(bot) ?? 0;
  return bots.reduce<string | undefined>((best, bot) => (best === undefined || turns(bot) < turns(best) ? bot : best), undefined);
}

/** The bot of one holder that takes a chat, as for a new message there. `allowed` leaves out more bots. */
export function pickFromHolder(holder: WaHolder, input: PickInput, addresses: readonly string[], allowed: (bot: string) => boolean): string | undefined {
  return pickBot(holder, candidates(holder, input, addresses).filter(allowed), input);
}

function ruleMatches(rule: WaRule, message: WaMessage, addresses: readonly string[]): boolean {
  return includesAny(rule.from, addresses) || namesInText(message.text, rule.mentions ?? []);
}

/**
 * The holders to try after the owner, best first. A rule whose holder cannot take the chat is passed over. When no rule
 * takes it, the holder of the last rule does. A number without rules uses its holders in their order.
 */
function holdersInOrder(number: WaNumber, message: WaMessage, addresses: readonly string[]): { holder: WaHolder; by: "rule" | "fallback" }[] {
  const byId = (id: string): WaHolder[] => number.holders.filter((holder) => holder.id === id);
  const last = number.rules.at(-1);
  return [
    ...number.rules.filter((rule) => ruleMatches(rule, message, addresses)).flatMap((rule) => byId(rule.holder)).map((holder) => ({ holder, by: "rule" as const })),
    ...(last === undefined ? number.holders : byId(last.holder)).map((holder) => ({ holder, by: "fallback" as const })),
  ];
}

/** Decides what one message does. */
export function routeWhatsAppMessage(input: WaRouteInput): WaRoute {
  const { number, chat, message, now } = input;
  const none = (reason: WaNoTurnReason): WaRoute => ({ turn: false, reason, waiting: WAITING.has(reason) });
  const addresses = chatAddresses(input);
  const reason = noTurnReason(input, addresses);
  if (reason !== undefined) return none(reason);

  const owner = chat.owner;
  if (owner !== undefined && now - owner.activeAt < WA_OWNER_ACTIVE_MS) {
    const holder = number.holders.find((item) => candidates(item, input, addresses).includes(owner.bot));
    if (holder !== undefined) return { turn: true, bot: owner.bot, holder: holder.id, by: "owner" };
  }

  const order = holdersInOrder(number, message, addresses);
  for (const { holder, by } of order) {
    const bot = pickBot(holder, candidates(holder, input, addresses), input);
    if (bot !== undefined) return { turn: true, bot, holder: holder.id, by };
  }
  return none(order.some(({ holder }) => candidates(holder, input, addresses, false).length > 0) ? "out_of_scope" : "no_bot");
}
