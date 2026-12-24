// What becomes of the file changes of a group's tasks: they wait for the person, who brings each task's changes into the
// chat's folder or discards them.
import type { SubagentGroupChangesView } from "../../shared/subagent-group.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { GroupAuthority } from "../subagent-groups/plan.ts";
import { ended, type GroupStore, type GroupTask, type SubagentGroup } from "../subagent-groups/store.ts";
import type { GroupWorkspaces } from "../subagent-groups/workspaces.ts";

export const KEEP_CHANGES_DAYS = 7;
const KEEP_MS = KEEP_CHANGES_DAYS * 24 * 60 * 60_000;

export type ChangesAction = "bring" | "discard";
/** "no_changes": nothing waits there any more. "no_writes": files may not be changed from this chat now. "conflict": the
 * named files are not as they were when the copy was made, and nothing was written. */
export type GroupDecision = { ok: true }
  | { ok: false; reason: "unknown" | "unreadable" | "not_yours" | "held" | "running" | "no_changes" | "no_writes" | "folder_changed" | "failed" }
  | { ok: false; reason: "conflict"; files: string[] };

export interface GroupChangesDeps {
  groups: Pick<GroupStore, "get" | "change" | "keptIds">;
  workspaces: Pick<GroupWorkspaces, "changesOf" | "bring" | "dropChanges">;
  approver(auth: RequestAuth, group: Pick<SubagentGroup, "id" | "chat">): string | null;
  standing(chat: SubagentGroup["chat"], person: string): Pick<GroupAuthority, "mayWrite"> | null;
  /** Whether the chat is there, or in the Trash. */
  hasChat(chat: SubagentGroup["chat"]): boolean;
  /** The folder the chat works in now. */
  folder(chat: SubagentGroup["chat"]): string;
  held(): boolean;
  /** Called with a group whose changes were decided on. */
  changed(group: SubagentGroup): void;
  now(): number;
  log(line: string): void;
}

const isOver = ({ phase }: SubagentGroup) => phase === "done" || phase === "delivered";
const waiting = ({ changes }: GroupTask) => changes?.state === "kept";
const until = (group: SubagentGroup) => (group.finishedAt ?? group.createdAt) + KEEP_MS;

export function createGroupChanges({ groups, workspaces, approver, standing, hasChat, folder, held, changed, now, log }: GroupChangesDeps) {
  const queues = new Map<string, Promise<unknown>>();
  /** One decision about a group at a time, so that a second press finds what the first one did. */
  function inTurn<T>(id: string, job: () => Promise<T>): Promise<T> {
    const next = (queues.get(id) ?? Promise.resolve()).then(job, job);
    const settled = next.then(() => {}, () => {}).then(() => { if (queues.get(id) === settled) queues.delete(id); });
    queues.set(id, settled);
    return next;
  }

  /** Stored first: files that could not be removed are removed with the group's other files, at the latest after a restart. */
  async function settle(id: string, state: "brought" | "discarded" | "gone", which: (task: GroupTask) => boolean): Promise<void> {
    const ids: string[] = [];
    const group = groups.change(id, (current) => {
      for (const task of current.tasks) {
        if (!waiting(task) || !which(task)) continue;
        task.changes = { ...task.changes!, state };
        ids.push(task.plan.id);
      }
      return ids.length > 0;
    });
    if (!group) return;
    try { changed(group); } catch (error) { log(`the line of group ${id} was not changed: ${String(error)}`); }
    for (const taskId of ids) await workspaces.dropChanges(id, taskId).catch((error: unknown) => log(`the changes of ${taskId} in group ${id} were not removed: ${String(error)}`));
  }

  const read = (id: string) => { const group = groups.get(id); return group && group !== "unreadable" ? group : undefined; };
  const kept = () => groups.keptIds().flatMap((id) => read(id) ?? []);
  /** Never throws: nothing that ends a chat or a person's access may fail because of this. */
  function drop(state: "discarded" | "gone", of: (group: SubagentGroup) => boolean): void {
    try {
      for (const group of kept()) if (of(group)) void settle(group.id, state, () => true).catch((error: unknown) => log(`the changes of group ${group.id} were not dropped: ${String(error)}`));
    } catch (error) { log(`kept changes were not checked: ${String(error)}`); }
  }

  /** Security invariant: the person who approved the group, and who still may approve one in this chat. */
  const isTheirs = (auth: RequestAuth, group: SubagentGroup) => group.approvedBy !== undefined && approver(auth, group) === group.approvedBy;

  function refusal(id: string, taskId: string, action: ChangesAction, auth: RequestAuth): { group: SubagentGroup; task: GroupTask } | Extract<GroupDecision, { ok: false }> {
    const group = groups.get(id);
    if (!group || group === "unreadable") return { ok: false, reason: group ?? "unknown" };
    if (!isTheirs(auth, group)) return { ok: false, reason: "not_yours" };
    if (held()) return { ok: false, reason: "held" };
    const task = group.tasks.find(({ plan }) => plan.id === taskId);
    if (!task || !ended(task)) return { ok: false, reason: task ? "running" : "no_changes" };
    if (!waiting(task) || now() >= until(group)) return { ok: false, reason: "no_changes" };
    if (!isOver(group)) return { ok: false, reason: "running" };
    if (action === "bring" && !standing(group.chat, group.approvedBy!)?.mayWrite) return { ok: false, reason: "no_writes" };
    return { group, task };
  }

  return {
    decide: (id: string, taskId: string, action: ChangesAction, auth: RequestAuth): Promise<GroupDecision> => inTurn(id, async () => {
      const asked = refusal(id, taskId, action, auth);
      if ("ok" in asked) return asked;
      const only = (task: GroupTask) => task.plan.id === taskId;
      if (action === "discard") { await settle(id, "discarded", only); return { ok: true }; }
      const { group: { chat }, task: { plan } } = asked;
      let refused: Extract<GroupDecision, { ok: false }> | undefined;
      try {
        // Many files take a while to read, and the person can lose the chat meanwhile.
        const result = await workspaces.bring(id, plan, folder(chat), () => {
          const again = refusal(id, taskId, action, auth);
          if ("ok" in again) refused = again;
          return !refused;
        });
        if (!result.ok && result.reason === "stopped") return refused ?? { ok: false, reason: "no_changes" };
        if (!result.ok && result.reason === "gone") { await settle(id, "gone", only); return { ok: false, reason: "no_changes" }; }
        if (!result.ok) return result.reason === "conflict" ? { ok: false, reason: "conflict", files: result.files } : { ok: false, reason: "folder_changed" };
        await settle(id, "brought", only);
        return { ok: true };
      } catch (error) {
        log(`the changes of ${taskId} in group ${id} were not brought in: ${String(error)}`);
        return { ok: false, reason: "failed" };
      }
    }),

    may: (group: SubagentGroup, auth: RequestAuth): boolean => isOver(group) && group.tasks.some(waiting) && now() < until(group) && !held() && isTheirs(auth, group),

    /** What the card shows of each task's changes. */
    view(group: SubagentGroup): Map<string, SubagentGroupChangesView> {
      return new Map(group.tasks.flatMap(({ plan, changes }): Array<[string, SubagentGroupChangesView]> => {
        if (!changes) return [];
        if (changes.state !== "kept") return [[plan.id, changes]];
        const list = isOver(group) && now() >= until(group) ? null : workspaces.changesOf(group.id, plan.id);
        return [[plan.id, list ? { ...changes, list, ...(isOver(group) ? { until: until(group) } : {}) } : { ...changes, state: "gone" }]];
      }));
    },

    drop,
    /** Ends what nobody can decide on any more: too old, its chat deleted, or its files not here. */
    sweep: () => drop("gone", (group) => isOver(group) && (now() >= until(group) || !hasChat(group.chat) || group.tasks.some((task) => waiting(task) && workspaces.changesOf(group.id, task.plan.id) === null))),
    /** The tasks of each group that is over whose changes wait. */
    waiting: (): Map<string, string[]> => new Map(kept().map((group) => [group.id, group.tasks.filter(waiting).map(({ plan }) => plan.id)])),
  };
}
