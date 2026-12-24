import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type {
  WhatsAppChatScope,
  WhatsAppGroupsMode,
  WhatsAppHolderRole,
  WhatsAppPick,
} from "../../shared/whatsapp-numbers.ts";
import { WHATSAPP_DEFAULT_DAILY_LIMIT } from "../../shared/whatsapp-numbers.ts";
import { writeFileAtomic } from "../atomic.ts";
import { ensurePrivateDir } from "../data-dir.ts";
import type { KeepPrivate } from "./chat-store.ts";

/**
 * The records that say who handles a WhatsApp number: `wa/numbers.json`, owned by the server.
 *
 * Rules that this file keeps:
 * - The file holds ids, roles, chat ids and the name that the person gave a number. It holds no message text and no contact name.
 * - A file that does not parse is an error. The loader never replaces it with an empty one, so a bad edit cannot erase the holders.
 * - A rule names a holder of the same number. Rules run in the order of the file.
 * - Mode 600 on the file and mode 700 on its folder.
 */

/** A bot or a department that handles chats of one number. */
export type WaHolder = {
  id: string;
  kind: "bot" | "department";
  role: WhatsAppHolderRole;
  scope: WhatsAppChatScope;
  /** The chats of a holder with scope `chosen`. */
  chats?: string[];
  /** Set for a department only. */
  pick?: WhatsAppPick;
  /** Set for a department only: the member bots, in the order that Take turns uses. */
  members?: string[];
};

/** One rule. It matches a chat by `from` (chat ids) or by `mentions` (names), never both. */
export type WaRule = {
  holder: string;
  from?: string[];
  mentions?: string[];
};

export type WaNumber = {
  id: string;
  /** The name that the person gave the number. Missing until they give one. */
  name?: string;
  holders: WaHolder[];
  rules: WaRule[];
  groups: WhatsAppGroupsMode;
  /** Chats in Keep private: Seira stores no message of them and no bot opens them. */
  privateChats: string[];
  dailyLimit: number;
};

export type WaNumbersConfig = { numbers: WaNumber[] };

export type ParseResult = { ok: true; config: WaNumbersConfig } | { ok: false; error: string };

const ROLES: readonly WhatsAppHolderRole[] = ["answers", "send", "read"];
const SCOPES: readonly WhatsAppChatScope[] = ["all", "new", "chosen"];
const PICKS: readonly WhatsAppPick[] = ["free", "turns"];
const GROUPS: readonly WhatsAppGroupsMode[] = ["mentioned", "never", "always"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

function strings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((item) => typeof item === "string" && item !== "") ? [...(value as string[])] : undefined;
}

function parseHolder(raw: unknown, where: string): WaHolder | string {
  if (!isRecord(raw)) return `${where} is not an object`;
  if (typeof raw.id !== "string" || raw.id === "") return `${where} has no id`;
  const kind = oneOf(raw.kind, ["bot", "department"] as const);
  if (!kind) return `${where} has a wrong kind`;
  const role = oneOf(raw.role, ROLES);
  if (!role) return `${where} has a wrong role`;
  const scope = oneOf(raw.scope, SCOPES);
  if (!scope) return `${where} has a wrong scope`;
  const holder: WaHolder = { id: raw.id, kind, role, scope };
  if (raw.chats !== undefined) {
    const chats = strings(raw.chats);
    if (!chats) return `${where} has wrong chats`;
    if (scope !== "chosen") return `${where} has chats but its scope is not chosen`;
    holder.chats = chats;
  }
  if (scope === "chosen" && holder.chats === undefined) holder.chats = [];
  if (raw.pick !== undefined || raw.members !== undefined) {
    if (kind !== "department") return `${where} is a bot and has a pick or members`;
  }
  if (kind === "department") {
    const pick = oneOf(raw.pick ?? "free", PICKS);
    if (!pick) return `${where} has a wrong pick`;
    const members = strings(raw.members ?? []);
    if (!members) return `${where} has wrong members`;
    holder.pick = pick;
    holder.members = members;
  }
  return holder;
}

function parseRule(raw: unknown, where: string, holders: readonly WaHolder[]): WaRule | string {
  if (!isRecord(raw)) return `${where} is not an object`;
  if (typeof raw.holder !== "string" || !holders.some((holder) => holder.id === raw.holder)) {
    return `${where} names a holder that the number does not have`;
  }
  const from = raw.from === undefined ? undefined : strings(raw.from);
  const mentions = raw.mentions === undefined ? undefined : strings(raw.mentions);
  if (raw.from !== undefined && !from) return `${where} has wrong from`;
  if (raw.mentions !== undefined && !mentions) return `${where} has wrong mentions`;
  if ((from === undefined) === (mentions === undefined)) return `${where} needs from or mentions, and not both`;
  return from ? { holder: raw.holder, from } : { holder: raw.holder, mentions: mentions as string[] };
}

function parseNumber(raw: unknown, index: number): WaNumber | string {
  const where = `number ${index + 1}`;
  if (!isRecord(raw)) return `${where} is not an object`;
  if (typeof raw.id !== "string" || raw.id === "") return `${where} has no id`;
  if (raw.name !== undefined && (typeof raw.name !== "string" || raw.name.trim() === "")) return `${where} has a wrong name`;
  if (!Array.isArray(raw.holders)) return `${where} has no holders list`;
  const holders: WaHolder[] = [];
  for (const [i, item] of raw.holders.entries()) {
    const holder = parseHolder(item, `${where} holder ${i + 1}`);
    if (typeof holder === "string") return holder;
    if (holders.some((other) => other.id === holder.id)) return `${where} has two holders with one id`;
    holders.push(holder);
  }
  const rawRules = raw.rules ?? [];
  if (!Array.isArray(rawRules)) return `${where} has wrong rules`;
  const rules: WaRule[] = [];
  for (const [i, item] of rawRules.entries()) {
    const rule = parseRule(item, `${where} rule ${i + 1}`, holders);
    if (typeof rule === "string") return rule;
    rules.push(rule);
  }
  const groups = oneOf(raw.groups ?? "mentioned", GROUPS);
  if (!groups) return `${where} has wrong groups`;
  const privateChats = strings(raw.privateChats ?? []);
  if (!privateChats) return `${where} has wrong privateChats`;
  const dailyLimit = raw.dailyLimit ?? WHATSAPP_DEFAULT_DAILY_LIMIT;
  if (typeof dailyLimit !== "number" || !Number.isInteger(dailyLimit) || dailyLimit < 0) return `${where} has a wrong dailyLimit`;
  return { id: raw.id, ...(raw.name === undefined ? {} : { name: raw.name }), holders, rules, groups, privateChats, dailyLimit };
}

/** Reads the JSON text of the file. It never throws: the error says which record is wrong. */
export function parseNumbersConfig(text: string): ParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "The file is not valid JSON" };
  }
  if (!isRecord(raw) || !Array.isArray(raw.numbers)) return { ok: false, error: "The file has no numbers list" };
  const numbers: WaNumber[] = [];
  for (const [i, item] of raw.numbers.entries()) {
    const number = parseNumber(item, i);
    if (typeof number === "string") return { ok: false, error: number };
    if (numbers.some((other) => other.id === number.id)) return { ok: false, error: "Two numbers have one id" };
    numbers.push(number);
  }
  return { ok: true, config: { numbers } };
}

export interface NumbersConfigStore {
  readonly file: string;
  /** The records now. A missing file is an empty list. A bad file throws and stays as it is. */
  read(): WaNumbersConfig;
  /** Replaces all records after the same check as `read`. */
  write(config: WaNumbersConfig): void;
  number(id: string): WaNumber | undefined;
  /** For the chat store: true when the chat is in Keep private. */
  readonly keepPrivate: KeepPrivate;
}

/** `dir` is the `wa/` folder. */
export function openNumbersConfig(dir: string): NumbersConfigStore {
  const file = join(dir, "numbers.json");
  const read = (): WaNumbersConfig => {
    if (!existsSync(file)) return { numbers: [] };
    const parsed = parseNumbersConfig(readFileSync(file, "utf8"));
    if (!parsed.ok) throw new Error(`wa/numbers.json: ${parsed.error}`);
    return parsed.config;
  };
  return {
    file,
    read,
    write(config) {
      const checked = parseNumbersConfig(JSON.stringify(config));
      if (!checked.ok) throw new Error(`wa/numbers.json: ${checked.error}`);
      ensurePrivateDir(dir);
      writeFileAtomic(file, `${JSON.stringify(checked.config, null, 2)}\n`, { mode: 0o600 });
    },
    number: (id) => read().numbers.find((number) => number.id === id),
    keepPrivate: (numberId, chat) => read().numbers.find((number) => number.id === numberId)?.privateChats.includes(chat) ?? false,
  };
}
