// What the room router reads (decider/room-routing.ts): the room, its people and bots, and its recent lines, built here
// from the room so nothing secret or an attachment's markup leaves this machine.
import type { ResolvedSender } from "../../shared/wire.ts";
import type { RoomRoutingInput } from "../decider/room-routing.ts";
import { redactSecretsInText } from "../redact.ts";
import { speakerOf, type PersonName } from "../replies.ts";
import { roomTurnNarrationIds } from "../room-reply.ts";
import type { BotRecord, Message } from "../store.ts";
import { extractTurnImages } from "../turn-images.ts";
import { GROUP_CONTEXT_MESSAGES } from "./room-transcript.ts";

/**
 * The lines the router reads before a new message. A message in a thread reads the room up to the first message of the
 * thread, that message, and the thread. A message in the room reads the room lines without thread replies. When the
 * thread's first message is not readable, the router reads all lines, the same as a turn does.
 */
export function routingHistory(before: readonly Message[], threadRootId: string | undefined): Message[] {
  const narration = roomTurnNarrationIds(before);
  const lines = before.filter((m) => m.kind === "text" && m.text && !narration.has(m.id));
  const root = threadRootId ? lines.find((m) => m.id === threadRootId) : undefined;
  if (threadRootId && !root) return lines.slice(-GROUP_CONTEXT_MESSAGES);
  const roomLines = lines.filter((m) => m.threadRootId === undefined);
  if (!root) return roomLines.slice(-GROUP_CONTEXT_MESSAGES);
  const thread = lines.filter((m) => m.id === root.id || m.threadRootId === root.id);
  const threadShown = thread.length > GROUP_CONTEXT_MESSAGES ? [root, ...thread.slice(-(GROUP_CONTEXT_MESSAGES - 1))] : thread;
  const roomBefore = roomLines.filter((m) => lines.indexOf(m) < lines.indexOf(root));
  const roomShown = roomBefore.slice(-Math.max(GROUP_CONTEXT_MESSAGES - threadShown.length, Math.floor(GROUP_CONTEXT_MESSAGES / 2)));
  return [...roomShown, ...threadShown];
}

/** Scrubbed of secrets and attachment markup before it leaves this machine. */
export function roomRoutingInput(
  roomName: string,
  text: string,
  members: readonly BotRecord[],
  history: readonly Message[],
  userName: PersonName,
  sender?: ResolvedSender,
): RoomRoutingInput {
  const clean = (value: string) => redactSecretsInText(extractTurnImages(value).text);
  const humans = new Set<string>(typeof userName === "string" ? [userName] : []);
  const recent = history.flatMap((m) => {
    if (m.kind !== "text" || !m.text) return [];
    if (m.role === "user") {
      const person = speakerOf(userName, m);
      humans.add(person);
      return [{ from: person, text: clean(m.text) }];
    }
    return [{ from: `${m.from?.name ?? "A bot"} (bot)`, text: clean(m.text) }];
  });
  const from = speakerOf(userName, { sender });
  humans.add(from);
  return {
    room: roomName,
    humans: [...humans],
    members: members.map((member) => ({ id: member.id, name: member.name, title: member.title, description: member.description })),
    recent,
    message: { from, text: clean(text) },
  };
}
