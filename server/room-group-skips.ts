import { groupTagMembers } from "../shared/room-mentions.ts";
import { serverLine, type ServerLineKey } from "./server-lines.ts";
import { lineForHolds, stopWordPlacement } from "../shared/room-holds.ts";
import type { RoomMentionGroup } from "../shared/wire.ts";

export type SkipReason = "archived" | "paused" | "held";
export interface GroupSkip {
  id: string;
  name: string;
  reason: SkipReason;
}

const REASON_LINES: ReadonlyArray<readonly [SkipReason, ServerLineKey]> = [
  ["archived", "server.rooms.groupSkipped.archived"],
  ["paused", "server.rooms.groupSkipped.paused"],
  ["held", "server.rooms.groupSkipped.held"],
];

/** The members a group tag (`@room`, `@all`, `@<Department>`, a named group) covers that the line will not wake. A stop command skips
 * nobody: the members it stops are its result.
 * Security: only this room's members are named, and a person reads a room only when they may see every member of it. */
export function groupTagSkips<T extends { id: string; name: string; section?: string; hidden?: boolean }>(
  text: string,
  members: readonly T[],
  heldInRoom: (member: T) => boolean,
  paused: (member: T) => boolean,
  groups: readonly RoomMentionGroup[] = [],
): GroupSkip[] {
  if (stopWordPlacement(lineForHolds(text, members, groups)) === "adjacent") return [];
  return groupTagMembers(text, members, groups).flatMap((member) => {
    const reason: SkipReason | null = member.hidden ? "archived" : paused(member) ? "paused" : heldInRoom(member) ? "held" : null;
    return reason ? [{ id: member.id, name: member.name, reason }] : [];
  });
}

/** Security: an activity row, never a text line, so no bot's transcript or router input carries it as something said.
 * The `notice:` prefix makes every client show it also while tool steps are hidden. */
export function groupSkipNotice(skips: readonly GroupSkip[], language?: string) {
  const parts = REASON_LINES.flatMap(([reason, key]) => {
    const names = skips.filter((skip) => skip.reason === reason).map(({ name }) => name);
    return names.length ? [serverLine(language, key, { bots: names.join(", ") })] : [];
  });
  return {
    role: "bot" as const,
    kind: "activity" as const,
    tool: { name: `notice: ${serverLine(language, "server.rooms.groupSkipped", { bots: parts.join("; ") })}`, ok: true },
  };
}
