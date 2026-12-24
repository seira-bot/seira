import { redactSecretsInText } from "../../shared/redact";
import type { BotsResponse } from "../../packages/phone-protocol/src/responses";
import { BOT_BODY_IDS, type BotBodyId } from "../../packages/phone-protocol/src/bot-body";
import { SEIRA_COLOR_NAMES, type SeiraColor } from "../../packages/phone-protocol/src/wire";
import type { SessionState } from "./session";

export type ServedFor = NonNullable<BotsResponse["servedFor"]>;

export const SAVED_COPY_FORMAT = 1;
export const SAVED_MESSAGES_MAX = 50;
export const SAVED_TEXT_MAX = 20_000;
const SAVED_ROWS_MAX = 500;
const NAME_MAX = 200;

const ENVIRONMENT = /^[0-9a-f-]{36}$/i;

/** Whose copy it is. `access` is what the session may see: a copy saved under other rights is not shown. */
export interface SavedOwner { environmentId: string; person: string; access: string }

export type SavedRowStatus = "working" | "waiting" | "failed" | "idle";
export interface SavedBotRow { kind: "bot"; id: string; name: string; color: SeiraColor; body: BotBodyId | null; status: SavedRowStatus; unread: number }
export interface SavedRoomRow { kind: "room"; id: string; name: string; status: SavedRowStatus; unread: number }
export interface SavedSection { name: string | null; bots: SavedBotRow[]; rooms: SavedRoomRow[] }
export interface SavedMessage { id: string; mine: boolean; name: string; color: SeiraColor | null; text: string; at: number }
/** `threadId`: where a message to this chat goes; null when this person can't write there. */
export interface SavedChat { ownerId: string; threadId: string | null; name: string; messages: SavedMessage[] }

/** Everything a saved copy holds. No other field of a bot, a room or a message reaches the disk. */
export interface SavedCopy extends SavedOwner {
  key: string;
  format: typeof SAVED_COPY_FORMAT;
  openedAt: number;
  savedAt: number;
  sections: SavedSection[];
  chat: SavedChat | null;
}

/** The person at the server's own computer, who has no session. */
export const LOCAL_PERSON = "owner";
const person = (sessionId: string | null) => (sessionId === null ? LOCAL_PERSON : `session:${sessionId}`);

export const savedCopyKey = ({ environmentId, person }: Pick<SavedOwner, "environmentId" | "person">) => `${environmentId}\n${person}`;

/** Null when the server did not say which one it is, or does not take this page as signed in. */
export function savedOwnerOf(session: SessionState): SavedOwner | null {
  if (session.kind === "session") {
    if (!session.environmentId || !ENVIRONMENT.test(session.environmentId) || !session.id) return null;
    return {
      environmentId: session.environmentId, person: person(session.id),
      access: JSON.stringify([session.email ?? null, [...session.scopes].sort(), session.team?.id ?? null, session.team?.role ?? null, session.cloudGuest === true, session.sharedDesktopMember === true]),
    };
  }
  if (session.kind !== "loopback" || session.trust === "service" || !session.environmentId || !ENVIRONMENT.test(session.environmentId)) return null;
  return { environmentId: session.environmentId, person: person(null), access: LOCAL_PERSON };
}

export function servedForOf(value: unknown): ServedFor | undefined {
  const { environmentId, sessionId } = Object(value) as { environmentId?: unknown; sessionId?: unknown };
  return typeof environmentId === "string" && (sessionId === null || typeof sessionId === "string") ? { environmentId, sessionId } : undefined;
}

export const servedForOwner = (servedFor: ServedFor | undefined, owner: SavedOwner) =>
  servedFor !== undefined && servedFor.environmentId === owner.environmentId && person(servedFor.sessionId) === owner.person;

/** Text only: a picture leaves its description, embedded data goes, and what is unmistakably a secret is masked. */
export function savedText(text: string): string {
  return redactSecretsInText(text)
    .replace(/data:[a-z0-9.+/-]*(?:;[a-z0-9=.-]+)*;base64,[A-Za-z0-9+/=]*/gi, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/!+\[/g, "[")
    .slice(0, SAVED_TEXT_MAX);
}

const record = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null);
const text = (value: unknown, max: number): string | null => (typeof value === "string" ? value.slice(0, max) : null);
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
const time = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const color = (value: unknown): SeiraColor | null => ((SEIRA_COLOR_NAMES as readonly unknown[]).includes(value) ? value as SeiraColor : null);
const body = (value: unknown): BotBodyId | null => ((BOT_BODY_IDS as readonly unknown[]).includes(value) ? value as BotBodyId : null);
const status = (value: unknown): SavedRowStatus => (value === "working" || value === "waiting" || value === "failed" ? value : "idle");

/** Each item read by `read`; null when the list is not one or an item cannot be read. */
function list<T>(value: unknown, max: number, read: (item: Record<string, unknown>) => T | null): T[] | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const out: T[] = [];
  for (const item of value) {
    const entry = record(item), made = entry && read(entry);
    if (!made) return null;
    out.push(made);
  }
  return out;
}

/** A record from the disk, rebuilt from the allowed fields alone. Null when it is damaged, of another format, or not `owner`'s. */
export function readSavedCopy(value: unknown, owner: SavedOwner): SavedCopy | null {
  const raw = record(value);
  if (!raw || raw.format !== SAVED_COPY_FORMAT || raw.key !== savedCopyKey(owner)) return null;
  if (raw.environmentId !== owner.environmentId || raw.person !== owner.person || raw.access !== owner.access) return null;
  const openedAt = time(raw.openedAt), savedAt = time(raw.savedAt);
  if (openedAt === null || savedAt === null) return null;
  const row = (entry: Record<string, unknown>) => {
    const id = text(entry.id, NAME_MAX), name = text(entry.name, NAME_MAX);
    return id && name !== null ? { id, name, status: status(entry.status), unread: count(entry.unread) } : null;
  };
  const sections = list(raw.sections, SAVED_ROWS_MAX, (entry): SavedSection | null => {
    const bots = list(entry.bots, SAVED_ROWS_MAX, (bot): SavedBotRow | null => { const kept = row(bot); return kept && { kind: "bot", ...kept, color: color(bot.color) ?? "chrome", body: body(bot.body) }; });
    const rooms = list(entry.rooms, SAVED_ROWS_MAX, (room): SavedRoomRow | null => { const kept = row(room); return kept && { kind: "room", ...kept }; });
    return bots && rooms && (entry.name === null || typeof entry.name === "string") ? { name: text(entry.name, NAME_MAX), bots, rooms } : null;
  });
  if (!sections) return null;
  let chat: SavedChat | null = null;
  if (raw.chat !== null) {
    const kept = record(raw.chat), ownerId = text(kept?.ownerId, NAME_MAX), name = text(kept?.name, NAME_MAX);
    const messages = list(kept?.messages, SAVED_MESSAGES_MAX, (entry): SavedMessage | null => {
      const id = text(entry.id, NAME_MAX), said = text(entry.text, SAVED_TEXT_MAX), at = time(entry.at), speaker = text(entry.name, NAME_MAX);
      return id && said !== null && at !== null && speaker !== null && typeof entry.mine === "boolean" ? { id, mine: entry.mine, name: speaker, color: color(entry.color), text: said, at } : null;
    });
    if (!ownerId || name === null || !messages) return null;
    chat = { ownerId, threadId: text(kept?.threadId, NAME_MAX) || null, name, messages };
  }
  return { key: raw.key, format: SAVED_COPY_FORMAT, environmentId: owner.environmentId, person: owner.person, access: owner.access, openedAt, savedAt, sections, chat };
}
