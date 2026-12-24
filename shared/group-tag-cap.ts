import { holdChangeForLine } from "./room-holds.ts";
import { resolveRoomMentions } from "./room-mentions.ts";
import type { RoomHold, RoomMentionGroup } from "./wire.ts";

/** The most bots that group tags (a whole-room tag, departments or named groups) wake without a person's yes. */
export const GROUP_TAG_WAKE_CAP = 5;

/** The bots that the group tags of a person's room line wake, in room order. `holds` are the room's holds before the
 * line, `paused` the bots that take no work anywhere. */
export function groupTagWakes<T extends { id: string; name: string; section?: string; hidden?: boolean }>(
  text: string,
  members: readonly T[],
  { holds, paused = [], picked, groups }: { holds?: Record<string, RoomHold>; paused?: readonly string[]; picked?: readonly string[]; groups?: readonly RoomMentionGroup[] } = {},
): T[] {
  const active = members.filter((member) => !member.hidden);
  const { wholeRoom, departmentMembers } = resolveRoomMentions(text, active, picked, groups);
  const tagged = wholeRoom ? active : active.filter((member) => departmentMembers.includes(member));
  if (!tagged.length) return [];
  const heldAfter = holdChangeForLine(text, active, holds, picked, 0, groups).holds;
  return tagged.filter((member) => !heldAfter[member.id] && !paused.includes(member.id));
}
