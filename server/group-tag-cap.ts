import { GROUP_TAG_WAKE_CAP } from "../shared/group-tag-cap.ts";
import { serverLine } from "./server-lines.ts";

/** What bot replies have woken so far in one run of a room (a person's line and every reply that follows from it). */
export interface GroupTagRun {
  reached: Set<string>;
  byTag: number;
  skipped: Set<string>;
}

export const newGroupTagRun = (): GroupTagRun => ({ reached: new Set(), byTag: 0, skipped: new Set() });

/** Which bots a bot's room reply wakes. Group tags in bot replies add at most GROUP_TAG_WAKE_CAP bots to a run, in room
 * order. `uncapped` bots pass: the reply names them, the person's line already wakes them, or a hold keeps them quiet
 * anyway. `skipped` holds each left-out bot once per run, so the room says it once. */
export function capGroupTag<T extends { id: string }>(run: GroupTagRun, tagged: readonly T[], uncapped: (member: T) => boolean): { wake: T[]; skipped: T[] } {
  const wake: T[] = [];
  const skipped: T[] = [];
  for (const member of tagged.filter(uncapped)) run.reached.add(member.id);
  for (const member of tagged) {
    if (!run.reached.has(member.id)) {
      if (run.byTag >= GROUP_TAG_WAKE_CAP) {
        if (!run.skipped.has(member.id)) skipped.push(member);
        run.skipped.add(member.id);
        continue;
      }
      run.byTag += 1;
      run.reached.add(member.id);
    }
    wake.push(member);
  }
  return { wake, skipped };
}

/** The room's row that names the bots a group tag left out. The prefix makes it show with tool calls hidden too. */
export function groupTagSkippedTool(skipped: readonly { name: string }[], language: string | undefined): { name: string; ok: true } {
  const names = skipped.map(({ name }) => name).join(", ");
  return { name: `notice: ${serverLine(language, "server.rooms.groupTagCapped", { names, cap: GROUP_TAG_WAKE_CAP })}`, ok: true };
}
