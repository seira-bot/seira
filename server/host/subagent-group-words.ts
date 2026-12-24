// What the person who approved a group may still say to its tasks: a message to one that runs, and a follow-up to one that is done.
import type { ProviderInstance } from "../contracts.ts";
import type { RequestAuth } from "../request-auth.ts";
import { accessWithin, followUpTask } from "../subagent-groups/follow-up.ts";
import { providerProblem, startProblem, type GroupAuthority, type PlannedTask, type StartProblem, type SubagentEngine } from "../subagent-groups/plan.ts";
import type { SubagentAccess } from "../subagent-groups/proposal.ts";
import type { BoundProvider } from "../subagent-groups/provider-binding.ts";
import type { GroupScheduler, TellAnswer } from "../subagent-groups/scheduler.ts";
import { ended, type GroupTask, type SubagentGroup } from "../subagent-groups/store.ts";

type Refused<Reason extends string> = { ok: false; reason: Reason };
type NotNow = Refused<"unknown" | "unreadable" | "not_yours" | "held">;

/** "takes_none": the AI provider of the task takes no message while it works. */
export type GroupMessage = { ok: true } | NotNow | Refused<Exclude<TellAnswer, "taken"> | "takes_none">;

/** The new group, and its line in the chat. */
export type GroupFollowUp = { ok: true; groupId: string; messageId: string } | NotNow
  /** "more_access": it asked for more than the approved task had. "plan_waits": the chat has another plan that waits.
   * "not_here": no group may be proposed in this chat now. */
  | Refused<"not_done" | "more_access" | "plan_waits" | "not_here">
  | { ok: false; reason: "provider_changed"; tasks: Array<{ taskId: string; reason: StartProblem["reason"] }> }
  | { ok: false; reason: "not_possible"; problem: StartProblem["reason"] };

export interface GroupWordsDeps {
  scheduler: Pick<GroupScheduler, "get" | "tell" | "propose" | "cancel">;
  registry: { get(instanceId: string): ProviderInstance | null };
  approver(auth: RequestAuth, group: Pick<SubagentGroup, "id" | "chat">): string | null;
  held(): boolean;
  paused(botId: string): boolean;
  /** What the providers offer and what this person allows, as a start of the task would find them. */
  current(chat: SubagentGroup["chat"], person: string, task: PlannedTask): Promise<{ engines: readonly SubagentEngine[]; bound: BoundProvider | null; authority: GroupAuthority } | null>;
  /** What this person allows now, without asking a provider. */
  allowed(chat: SubagentGroup["chat"], person: string): GroupAuthority | null;
  /** Whether a group may be proposed in this chat now, by the rules that a bot's proposal has. */
  mayPropose(chat: SubagentGroup["chat"]): boolean;
  /** Whether a plan waits for an approval in this chat. */
  waits(threadId: string): boolean;
  /** Shows the group in its chat, and returns the id of its line. */
  show(group: SubagentGroup): string;
}

export function createGroupWords({ scheduler, registry, approver, held, paused, current, allowed, mayPropose, waits, show }: GroupWordsDeps) {
  /** Security invariant: only the person whose approval started the group, and only while they could still approve one there. */
  const isTheirs = (auth: RequestAuth, group: SubagentGroup) => group.approvedBy !== undefined && approver(auth, group) === group.approvedBy;

  function find(id: string, auth: RequestAuth): NotNow | { group: SubagentGroup; person: string } {
    const group = scheduler.get(id);
    if (!group || group === "unreadable") return { ok: false, reason: group ?? "unknown" };
    if (!isTheirs(auth, group)) return { ok: false, reason: "not_yours" };
    return held() || paused(group.chat.botId) ? { ok: false, reason: "held" } : { group, person: group.approvedBy! };
  }

  function takes({ selection }: Pick<PlannedTask, "selection">): boolean {
    const adapter = registry.get(selection.instanceId)?.adapter;
    return Boolean(adapter?.capabilities.queueing && adapter.steer);
  }

  return {
    takes,
    /** What the person who sent the request may do with the tasks of this group. */
    may(group: SubagentGroup, auth: RequestAuth): { message?: true; followUp?: true } {
      if (!isTheirs(auth, group) || held() || paused(group.chat.botId)) return {};
      return { ...(group.phase === "running" ? { message: true } : {}), ...(group.tasks.some(({ status }) => status === "completed") && mayPropose(group.chat) ? { followUp: true } : {}) };
    },
    async message(id: string, taskId: string, text: string, auth: RequestAuth): Promise<GroupMessage> {
      const found = find(id, auth);
      if ("ok" in found) return found;
      const task = found.group.tasks.find(({ plan }) => plan.id === taskId);
      if (!task || ended(task)) return { ok: false, reason: "ended" };
      if (task.status === "queued") return { ok: false, reason: "not_ready" };
      if (!takes(task.plan)) return { ok: false, reason: "takes_none" };
      const answer = await scheduler.tell(id, taskId, text, () => !("ok" in find(id, auth)));
      return answer === "taken" ? { ok: true } : { ok: false, reason: answer };
    },
    /** Proposes a group of one task that goes on from a finished one. Nothing of it runs before the person approves its plan. */
    async followUp(id: string, { taskId, text, access }: { taskId: string; text: string; access?: SubagentAccess }, auth: RequestAuth): Promise<GroupFollowUp> {
      const look = (): Exclude<GroupFollowUp, { ok: true }> | { group: SubagentGroup; person: string; done: GroupTask } => {
        const found = find(id, auth);
        if ("ok" in found) return found;
        if (!mayPropose(found.group.chat)) return { ok: false, reason: "not_here" };
        const done = found.group.tasks.find(({ plan }) => plan.id === taskId);
        if (done?.status !== "completed") return { ok: false, reason: "not_done" };
        if (!accessWithin(access ?? done.plan.access, done.plan.access)) return { ok: false, reason: "more_access" };
        return waits(found.group.chat.threadId) ? { ok: false, reason: "plan_waits" } : { ...found, done };
      };
      const first = look();
      if ("ok" in first) return first;
      const { group, person, done } = first, plan = followUpTask(group, done, text, access ?? done.plan.access);
      const now = await current(group.chat, person, plan);
      // The providers can take seconds to answer, and the person can leave or choose again meanwhile.
      const again = look(), authority = allowed(group.chat, person);
      if ("ok" in again) return again;
      if (!now || !authority) return { ok: false, reason: "not_yours" };
      const problem = startProblem(plan, now.engines, authority);
      if (problem) return { ok: false, reason: "not_possible", problem: problem.reason };
      const changed = providerProblem(plan, now.bound?.binding);
      if (changed) return { ok: false, reason: "provider_changed", tasks: [{ taskId, reason: changed.reason }] };
      const { limits } = group, proposed = scheduler.propose(group.chat, [plan], { group: 1, taskMs: limits.taskMs, groupMs: Math.min(limits.groupMs, limits.taskMs) });
      // One that nobody can see must not wait for an approval.
      try { return { ok: true, groupId: proposed.id, messageId: show(proposed) }; } catch (error) { scheduler.cancel(proposed.id); throw error; }
    },
  };
}
