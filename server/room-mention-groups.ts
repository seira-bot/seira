import { cleanMentionGroupName, MENTION_GROUP_NAME_MAX, MENTION_GROUPS_MAX, mentionGroupNameProblem, type MentionGroupNameProblem } from "../shared/room-mentions.ts";
import type { RoomMentionGroup } from "../shared/wire.ts";
import { PublicError } from "./public-error.ts";

const PROBLEM: Record<MentionGroupNameProblem, string> = {
  empty: "a group needs a name",
  long: `a group's name must be at most ${MENTION_GROUP_NAME_MAX} characters`,
  at: "a group's name must not contain @",
  reserved: "that name already means something after @",
  department: "a department has that name",
  member: "a bot in this room has that name",
  taken: "this room already has a group with that name",
};

/** The room PATCH's `mentionGroups` field, checked: the whole list, in place of the stored one. Empty when the body does
 * not set it. A stored name stays valid when a bot or a department takes it later, so the other groups can still change.
 * Security: a group holds only bots of this room, so tagging it reaches nobody outside. */
export function mentionGroupsPatch(
  body: Record<string, unknown>,
  room: { dm?: boolean; mentionGroups?: readonly RoomMentionGroup[] },
  members: readonly { id: string; name: string }[],
  departments: readonly string[],
): { mentionGroups?: RoomMentionGroup[] } {
  if (body.mentionGroups === undefined) return {};
  if (room.dm) throw new PublicError("direct-message channels cannot have groups", 400);
  const value = body.mentionGroups;
  if (!Array.isArray(value)) throw new PublicError("mentionGroups must be a list", 400);
  if (value.length > MENTION_GROUPS_MAX) throw new PublicError(`a room can have at most ${MENTION_GROUPS_MAX} groups`, 400);
  const inRoom = new Set(members.map(({ id }) => id));
  const kept = new Set((room.mentionGroups ?? []).map(({ name }) => name));
  const mentionGroups: RoomMentionGroup[] = [];
  for (const entry of value as unknown[]) {
    const { name: rawName, memberIds } = (entry && typeof entry === "object" ? entry : {}) as { name?: unknown; memberIds?: unknown };
    if (typeof rawName !== "string") throw new PublicError("a group needs a name", 400);
    if (!Array.isArray(memberIds) || !memberIds.every((id): id is string => typeof id === "string" && inRoom.has(id))) {
      throw new PublicError("a group may only have bots of this room", 400);
    }
    const name = cleanMentionGroupName(rawName);
    const others = mentionGroups.map((group) => group.name);
    const problem = mentionGroupNameProblem(name, kept.has(name) ? { departments: [], members: [], others } : { departments, members, others });
    if (problem) throw new PublicError(PROBLEM[problem], 400);
    mentionGroups.push({ name, memberIds: [...new Set(memberIds)] });
  }
  return { mentionGroups };
}
