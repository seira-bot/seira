import type { WhatsAppChatScope, WhatsAppGroupsMode, WhatsAppHolderRole, WhatsAppPick } from "./whatsapp-numbers.ts";

/** The most new chats a day that a person can allow for a bot. A number that starts many chats gets blocked by WhatsApp. */
export const WHATSAPP_MAX_DAILY_LIMIT = 100;

/** The most chats that a person can choose for one holder. */
export const WHATSAPP_MAX_CHOSEN = 1_000;

/** What the person changes on a number. What is missing stays. */
export interface WhatsAppNumberChange {
  name?: string;
  groups?: WhatsAppGroupsMode;
  dailyLimit?: number;
}

/** What a bot or a department does with a number. */
export type WhatsAppHolderSettings = {
  id: string;
  role: WhatsAppHolderRole;
  scope: WhatsAppChatScope;
  /** The ids of the chats, for the scope `chosen`. */
  chats?: string[];
} & ({ kind: "bot" } | { kind: "department"; pick: WhatsAppPick });

export type WhatsAppHolderChange =
  | ({ action: "add" | "change" } & WhatsAppHolderSettings)
  | { action: "remove"; kind: "bot" | "department"; id: string };
