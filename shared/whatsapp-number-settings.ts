import type { WhatsAppChatScope, WhatsAppGroupsMode, WhatsAppHolderRole, WhatsAppPick } from "./whatsapp-numbers.ts";

/** The most new chats a day that a person can allow for a bot. A number that starts many chats gets blocked by WhatsApp. */
export const WHATSAPP_MAX_DAILY_LIMIT = 100;

/** The most chats that a person can choose for one holder. */
export const WHATSAPP_MAX_CHOSEN = 1_000;

/** The most rules of one number. */
export const WHATSAPP_MAX_RULES = 50;

/** The most chats, and the most names, of one rule. */
export const WHATSAPP_MAX_RULE_CHATS = 100;
export const WHATSAPP_MAX_RULE_NAMES = 10;
export const WHATSAPP_MAX_RULE_NAME_CHARS = 60;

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

/** The holder of a rule, with the ids of its chats or the names that it looks for in a message. */
export type WhatsAppRuleSettings = { holder: string } & ({ chats: string[] } | { mentions: string[] });

/** `rule` and `before` are ids of rules. A new rule goes to the end. `before: null` moves a rule to the end. */
export type WhatsAppRuleChange =
  | ({ action: "add" } & WhatsAppRuleSettings)
  | ({ action: "change"; rule: string } & WhatsAppRuleSettings)
  | { action: "move"; rule: string; before: string | null }
  | { action: "remove"; rule: string };

/** The names of a rule as the router looks for them: without `@`, each one once. */
export function whatsappRuleNames(typed: readonly string[]): string[] {
  const names = new Map<string, string>();
  for (const one of typed) {
    const name = one.normalize("NFC").trim().replace(/^@\s*/u, "").replace(/\s+/gu, " ");
    if (/[\p{L}\p{N}]/u.test(name) && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  return [...names.values()];
}

/** What the server knows about the connection of a number. A detail that it does not know is missing. */
export interface WhatsAppConnectionDetails {
  /** When the number was last connected, in milliseconds since the Unix epoch. */
  lastSeenAt?: number;
  /** What the chats and files of all numbers take on the disk. */
  storageBytes?: number;
  /** The downloaded files in the media cache. */
  downloadedBytes?: number;
}
