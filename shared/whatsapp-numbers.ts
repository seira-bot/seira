import type { WhatsAppNumberStatus } from "./whatsapp-number-status.ts";

/** What a holder may do with a number. */
export type WhatsAppHolderRole = "answers" | "send" | "read";

/** Which chats a holder takes. */
export type WhatsAppChatScope = "all" | "new" | "chosen";

/** How a department picks the bot for a chat. */
export type WhatsAppPick = "free" | "turns";

/** When bots answer in a group. */
export type WhatsAppGroupsMode = "mentioned" | "never" | "always";

/** A bot or a department that handles a number. */
export interface WhatsAppHolder {
  id: string;
  name: string;
  kind: "bot" | "department";
  role: WhatsAppHolderRole;
  scope: WhatsAppChatScope;
  /** How many chats the holder was given, when `scope` is `chosen`. */
  chosenCount?: number;
  /** The ids of these chats, as the chat list has them. */
  chosen?: readonly string[];
  /** Set for a department only. */
  pick?: WhatsAppPick;
  /** Set for a department only: the ids of its bots that were given the number. A bot that joined later does not handle it. */
  members?: readonly string[];
}

/**
 * One rule of Who answers first. It takes a chat by `chats`, or a message by the names in `mentions`, never both.
 * The id comes from what the rule says, so it is a new one after each change of the rule.
 */
export interface WhatsAppRule {
  id: string;
  /** The id of the holder that gets the chat. */
  holder: string;
  /** The ids of the chats, as the chat list has them. */
  chats?: readonly string[];
  mentions?: readonly string[];
  /** No bot of the holder can answer chats now, so the rule does nothing. */
  skipped?: true;
}

/** One linked number as the server gives it. The names of the holders are not in it: a bot or a department can get another one. */
export interface WhatsAppNumberRecord extends Omit<WhatsAppNumberView, "name" | "phone" | "holders"> {
  /** Missing until the person gave one. */
  name?: string;
  /** Missing until WhatsApp told it. */
  phone?: string;
  holders: readonly Omit<WhatsAppHolder, "name">[];
}

/** One linked number as the number page shows it. */
export interface WhatsAppNumberView {
  id: string;
  name: string;
  /** Empty while WhatsApp did not tell it. */
  phone: string;
  status: WhatsAppNumberStatus;
  holders: readonly WhatsAppHolder[];
  /** In their order. When none takes a chat, the holder of the last one gets it. */
  rules: readonly WhatsAppRule[];
  groups: WhatsAppGroupsMode;
  /** Chats that bots never open. */
  privateCount: number;
  /** New chats a bot may start in a day. */
  dailyLimit: number;
}

/** New chats a bot may start in a day, until the person sets another limit. */
export const WHATSAPP_DEFAULT_DAILY_LIMIT = 30;

/** Seconds the Undo button stays after a number is removed. */
export const WHATSAPP_REMOVE_UNDO_S = 10;

export type WhatsAppStatusTone = "ok" | "busy" | "warn" | "off";

export interface WhatsAppStatusLine {
  key: "connected" | "linking" | "reconnecting" | "signedOut" | "paused" | "pausedUntil" | "updating" | "phoneOffline";
  tone: WhatsAppStatusTone;
  params?: Record<string, string | number>;
}

/** Picks the one line that tells the person what is wrong with a number, or that nothing is. */
export function whatsappStatusLine(status: WhatsAppNumberStatus, formatTime: (epochMs: number) => string): WhatsAppStatusLine {
  switch (status.state) {
    case "connected":
      return status.phoneOfflineDays !== undefined
        ? { key: "phoneOffline", tone: "warn", params: { days: status.phoneOfflineDays } }
        : { key: "connected", tone: "ok" };
    case "linking":
      return { key: "linking", tone: "busy" };
    case "reconnecting":
      return { key: "reconnecting", tone: "busy" };
    case "signed_out":
      return { key: "signedOut", tone: "off" };
    case "paused":
      return status.pausedUntil !== undefined
        ? { key: "pausedUntil", tone: "warn", params: { time: formatTime(status.pausedUntil) } }
        : { key: "paused", tone: "warn" };
    case "updating":
      return { key: "updating", tone: "busy" };
  }
}

/** The phone number, as `+` and digits, that is in the addresses of an account. */
export function whatsappPhoneOf(addresses: readonly string[]): string | undefined {
  for (const address of addresses) {
    const digits = /^(\d{6,15})(?::\d+)?@s\.whatsapp\.net$/.exec(address)?.[1];
    if (digits) return `+${digits}`;
  }
  return undefined;
}

/**
 * The numbers as the page shows them. A number without a name shows its phone number, or `unnamed` while WhatsApp did
 * not tell that. A holder that is not there any more has the name `goneName`.
 */
export function numberViews(records: readonly WhatsAppNumberRecord[], bots: readonly { id: string; name: string }[], unnamed: string, goneName: string): WhatsAppNumberView[] {
  return records.map((record) => ({
    ...record,
    name: record.name ?? record.phone ?? unnamed,
    phone: record.phone ?? "",
    holders: record.holders.map((holder) => ({
      ...holder,
      // A department is known by its name.
      name: holder.kind === "department" ? holder.id : bots.find((bot) => bot.id === holder.id)?.name ?? goneName,
    })),
  }));
}

/** What one bot may do with one number. */
export interface WhatsAppNumberOfBot {
  id: string;
  name: string;
  role: WhatsAppHolderRole;
  /** The department that gives the bot the number. Missing when the bot has it itself. */
  department?: string;
}

/**
 * The numbers that a bot handles. A bot's own role on a number wins over the one of its department, and a department
 * counts only while both the number and the department have the bot.
 */
export function numbersOfBot(numbers: readonly WhatsAppNumberView[], bot: { id: string; section?: string; movedTo?: unknown }): WhatsAppNumberOfBot[] {
  // A bot that lives on another server takes no chat of this one.
  if (bot.movedTo) return [];
  const section = bot.section?.trim();
  return numbers.flatMap(({ id, name, holders }) => {
    const own = holders.find((holder) => holder.kind === "bot" && holder.id === bot.id);
    if (own) return [{ id, name, role: own.role }];
    const department = holders.find((holder) => holder.kind === "department" && holder.id === section && holder.members?.includes(bot.id) === true);
    return department ? [{ id, name, role: department.role, department: department.name }] : [];
  });
}

export function renamedNumber(current: string, typed: string): string {
  const name = typed.trim().replace(/\s+/g, " ");
  return name === "" ? current : name.slice(0, 60);
}
