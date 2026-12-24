import { resolveRoomMentions } from "../shared/room-mentions.ts";
import type { GroupDefaultResponder, RoomMentionGroup } from "../shared/wire.ts";

/** The members that queued lines are for: the bots they name, and those of a department or named group they tag.
 * A whole-room tag names nobody. */
export function queuedLinesMention(
  lines: readonly { text: string; mentions?: readonly string[] }[],
  members: readonly { id: string; name: string; section?: string; hidden?: boolean }[],
  groups?: readonly RoomMentionGroup[],
): string[] {
  return [...new Set(lines.flatMap(({ text, mentions }) => {
    const { bots, departmentMembers, wholeRoom } = resolveRoomMentions(text, members, mentions, groups);
    if (wholeRoom) return [];
    return [...bots, ...departmentMembers].map((bot) => bot.id);
  }))];
}

export function roomLeadId(defaultResponder: GroupDefaultResponder): string | undefined {
  if (defaultResponder.kind === "member") return defaultResponder.botId;
  if (defaultResponder.kind === "auto") return defaultResponder.fallbackBotId;
  return undefined;
}

/** Whether a queued room line is meant for the bot speaking now. A line that names bots is for them; an unnamed line
 * is not for a member doing a job another bot handed it, unless that member leads the room. */
export function steerMeantForSpeaker(input: {
  speakerId: string;
  mentioned: readonly string[];
  leadId: string | undefined;
  speakerOnHandedWork: boolean;
}): boolean {
  if (input.mentioned.length > 0) return input.mentioned.includes(input.speakerId);
  return !input.speakerOnHandedWork || input.leadId === input.speakerId;
}
