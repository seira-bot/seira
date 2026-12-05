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
  /** Set for a department only. */
  pick?: WhatsAppPick;
}

/** One linked number as the number page shows it. */
export interface WhatsAppNumberView {
  id: string;
  name: string;
  phone: string;
  status: WhatsAppNumberStatus;
  holders: readonly WhatsAppHolder[];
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

export function withoutNumber(numbers: readonly WhatsAppNumberView[], id: string): WhatsAppNumberView[] {
  return numbers.filter((number) => number.id !== id);
}

export function restoreNumber(numbers: readonly WhatsAppNumberView[], removed: WhatsAppNumberView, index: number): WhatsAppNumberView[] {
  if (numbers.some((number) => number.id === removed.id)) return [...numbers];
  const next = [...numbers];
  next.splice(Math.min(Math.max(index, 0), next.length), 0, removed);
  return next;
}

export function renamedNumber(current: string, typed: string): string {
  const name = typed.trim().replace(/\s+/g, " ");
  return name === "" ? current : name.slice(0, 60);
}
