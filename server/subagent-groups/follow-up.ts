import type { FollowedTask, PlannedTask } from "./plan.ts";
import { plainLines, SUBAGENT_JOBS, type SubagentAccess } from "./proposal.ts";
import type { GroupTask, SubagentGroup } from "./store.ts";

/** How many earlier tasks a follow-up of follow-ups gets. */
const MAX_EARLIER = 3;
/** The most characters of all of them together. Above the instructions and the result of one task, which always fit. */
export const EARLIER_CHARS = 60_000;
const ACCESS: readonly SubagentAccess[] = ["none", "read", "write"];

/** Whether a follow-up with this file access gets no more than the task had. */
export const accessWithin = (access: SubagentAccess, had: SubagentAccess): boolean => ACCESS.indexOf(access) <= ACCESS.indexOf(had);

type Earlier = FollowedTask["earlier"][number];
const size = ({ instructions, messages, result }: Earlier) => [instructions, result, ...messages].reduce((sum, text) => sum + text.length, 0);

/** The oldest go first: whole tasks, then the messages of the last one. */
function withinLimit(before: readonly Earlier[], last: Earlier): Earlier[] {
  const latest = { ...last };
  while (latest.messages.length && size(latest) > EARLIER_CHARS) latest.messages = latest.messages.slice(1);
  const kept = [latest];
  for (const one of before.toReversed()) {
    if (kept.length === MAX_EARLIER || size(one) + kept.reduce((sum, other) => sum + size(other), 0) > EARLIER_CHARS) break;
    kept.unshift(one);
  }
  return kept;
}

/** The plan of a task that goes on from a finished one, for the person to approve. Security invariant: its model, endpoint,
 * account and paths are those of the finished task, its level is no higher, and `access` may only be less. */
export function followUpTask(group: Pick<SubagentGroup, "id">, { plan, text = "", messages = [] }: GroupTask, instructions: string, access: SubagentAccess): PlannedTask {
  if (!accessWithin(access, plan.access)) throw new Error("a follow-up may not have more file access than its task");
  const allowed: readonly SubagentAccess[] = SUBAGENT_JOBS[plan.job], writes = access === "write";
  return {
    id: plan.id, title: plan.title, instructions, job: allowed.includes(access) ? plan.job : "review", access, writes: writes ? plan.writes : [], after: [],
    selection: plan.selection, approvalMode: writes ? plan.approvalMode : "ask", provider: plan.provider, skipped: [],
    follows: { groupId: group.id, taskId: plan.id, earlier: withinLimit(plan.follows?.earlier ?? [], { instructions: plan.instructions, messages: messages.map((one) => one.text), result: plainLines(text) }) },
  };
}
