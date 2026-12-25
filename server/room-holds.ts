/**
 * The design follows Hermes Agent's desktop group chat (MIT), ported to this
 * room model rather than copied.
 */
import type { RoomHeldMessage } from "../shared/wire.ts";
import { isServerLine, serverLine } from "./server-lines.ts";

export const MAX_HELD_MESSAGES = 20;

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
