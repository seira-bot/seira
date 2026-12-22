/**
 * The design follows Hermes Agent's desktop group chat (MIT), ported to this
 * room model rather than copied.
 */
import { maskQuotedAndCode } from "../shared/room-holds.ts";
import type { RoomHeldMessage } from "../shared/wire.ts";
import { isServerLine, serverLine } from "./server-lines.ts";

// Beyond English: the words of the app's own Stop buttons in its language packs ("chat.stop", "vm.safety.stop", "room.holds.stop").
const STOP_COMMANDS = new Set(["stop", "halt", "cancel", "abort", "stopp", "stoppen", "detener", "arrêter", "रोकें", "interrompi", "ferma", "停止",
  "중지", "멈추기", "zatrzymaj", "parar", "стоп", "остановить", "durdur", "зупинити", "dừng"]);
const STOP_FILLERS = new Set(["now", "please", "right", "immediately", "asap", "it", "that", "this", "everything", "all", "alles", "bitte", "sofort", "jetzt",
  "todo", "ahora", "tout", "maintenant", "tutto", "ora", "subito", "tudo", "agora", "wszystko", "teraz", "всё", "все", "сейчас", "пожалуйста", "зараз",
  "hepsini", "şimdi", "lütfen"]);
export const MAX_HELD_MESSAGES = 20;

/** `ownName`: the bot it was sent to, which may be tagged. A tag of anyone else is a message about them, not a stop. */
export function isStopCommand(text: string, ownName?: string): boolean {
  const line = maskQuotedAndCode(text).normalize("NFC").toLowerCase();
  const untagged = ["everyone", ...(ownName ? [ownName.normalize("NFC").toLowerCase()] : [])].reduce((rest, name) => rest.split(`@${name}`).join(" "), line);
  const words = untagged.match(/[\p{L}\p{M}\p{N}_-]+/gu) ?? [];
  return words.some((word) => STOP_COMMANDS.has(word)) && words.every((word) => STOP_COMMANDS.has(word) || STOP_FILLERS.has(word));
}

export function rememberHeldMessage(
  heldMessages: Record<string, RoomHeldMessage[]> | undefined,
  botId: string,
  entry: RoomHeldMessage,
): Record<string, RoomHeldMessage[]> {
  const current = heldMessages?.[botId] ?? [];
  if (current.some((item) => item.messageId === entry.messageId)) return heldMessages ?? {};
  return { ...heldMessages, [botId]: [...current, entry].slice(-MAX_HELD_MESSAGES) };
}

/** The room's status row for a held member, in the room's language; a coordinator reads it in English. */
export function heldMemberLine(name: string, language?: string): string {
  return serverLine(language, "server.rooms.held", { bot: name });
}

export function isHeldMemberLine(text: string): boolean {
  return isServerLine("server.rooms.held", text);
}
