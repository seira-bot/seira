import { isMentionBoundary, isMentionNameContinuation } from "../../shared/mention-boundary";
import { departmentTags, roomDepartments, roomTagAt } from "../../shared/room-mentions";
import type { Bot, Group } from "@/state/store";
import type { EveryoneTags, MentionPeer } from "./mentions";

export interface MentionGroupChip {
  tag: string;
  label: string;
  count: number;
  members: string[];
}

export type GroupMentionPeer = MentionPeer & { id?: string; section?: string };

/** Resolve group mentions (`@room`, `@all`, `@everyone`, `@<Department>`, a named group) in `text` to their reached member count and names. */
export function resolveMentionGroupChips(
  text: string,
  peers: readonly GroupMentionPeer[],
  everyone: EveryoneTags = false,
): MentionGroupChip[] {
  if (!everyone || !text.includes("@")) return [];
  const hasIds = peers.some((peer) => peer.id !== undefined);
  const activeBots = peers.filter((peer) =>
    !peer.hidden && !peer.person && !peer.groupMemberIds && peer.name.trim() && (!hasIds || peer.id !== undefined),
  );
  const botNames = activeBots.map((peer) => peer.name);
  const departments = everyone === "room"
    ? roomDepartments(activeBots, peers.flatMap(({ name, groupMemberIds }) => groupMemberIds ? [{ name, memberIds: [...groupMemberIds] }] : []))
    : [];
  const wholeNames = everyone === "room"
    ? [...botNames, ...departments.map(({ name }) => name)]
    : botNames;
  const deptByAt = new Map(
    everyone === "room"
      ? departmentTags(text, departments, botNames).map((hit) => [hit.at, hit.department])
      : [],
  );
  const chips: MentionGroupChip[] = [];
  const seen = new Set<string>();

  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    if (!isMentionBoundary(text, at)) continue;
    const rest = text.slice(at + 1);
    const roomTagLen = everyone === "room" ? roomTagAt(rest, wholeNames) : undefined;
    const everyoneLen = everyone === true && rest.slice(0, 8).toLowerCase() === "everyone" && !isMentionNameContinuation(rest.slice(8))
      ? 8
      : undefined;
    const wholeLen = roomTagLen ?? everyoneLen;
    if (wholeLen !== undefined) {
      const label = rest.slice(0, wholeLen);
      const key = label.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        chips.push({
          tag: `@${label}`,
          label,
          count: activeBots.length,
          members: activeBots.map((peer) => peer.name),
        });
      }
      at += wholeLen;
      continue;
    }
    const department = deptByAt.get(at);
    if (department) {
      const key = department.name.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        chips.push({
          tag: `@${department.name}`,
          label: department.name,
          count: department.members.length,
          members: department.members.map((peer) => peer.name),
        });
      }
      at += department.name.length;
    }
  }
  return chips;
}

/** The names that a room's group tags add to those a message marks: its departments and its named groups. */
export function roomTagPeers(group: Pick<Group, "dm" | "mentionGroups">, members: readonly Bot[]): MentionPeer[] {
  if (group.dm) return [];
  return roomDepartments(members, group.mentionGroups).map((tag) => tag.custom ? { name: tag.name, groupMemberIds: tag.members.map(({ id }) => id) } : { name: tag.name });
}

export function formatMentionGroupMembers(chip: MentionGroupChip): string {
  return chip.members.length ? `${chip.tag} (${chip.count}): ${chip.members.join(", ")}` : `${chip.tag} (0)`;
}
