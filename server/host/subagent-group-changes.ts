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
 * named files are not as they were when the copy was made, and nothing was written. "partly": the named files are still
 * changed, as they could not be put back; the next decision tries that again. */
export type GroupDecision = { ok: true }
  | { ok: false; reason: "unknown" | "unreadable" | "not_yours" | "held" | "running" | "no_changes" | "no_writes" | "folder_changed" | "failed" }
  | { ok: false; reason: "conflict" | "partly"; files: string[] };

export interface GroupChangesDeps {
  groups: Pick<GroupStore, "get" | "change" | "keptIds">;
  workspaces: Pick<GroupWorkspaces, "changesOf" | "bring" | "standOf" | "putBack" | "dropChanges">;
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

/** So that a group's row stays small. */
const NAMED = 20;
const named = (paths: readonly string[]) => (paths.length ? { files: paths.length, paths: paths.slice(0, NAMED) } : undefined);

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

  /** Tasks whose changes are on their way into the folder now. */
  const underWay = new Set<string>();

  /** What a task's row says once its changes are in the folder. */
  function asBrought(id: string, task: GroupTask): NonNullable<GroupTask["changes"]> {
    let skipped: ReturnType<typeof named>;
    try { skipped = named((workspaces.changesOf(id, task.plan.id) ?? []).flatMap(({ path, blocked }) => (blocked ? [path] : []))); } catch (error) { log(`the list of ${task.plan.id} in group ${id} was not read: ${String(error)}`); }
    return { ...task.changes!, state: "brought", ...(skipped ? { skipped } : {}) };
  }

  /** Adds the files that were not put back to a task's row, and says what became of its changes once a cut try is undone. */
  function undone(id: string, taskId: string, state: "discarded" | "gone", paths: readonly string[]): void {
    const group = groups.change(id, (current) => {
      const task = current.tasks.find(({ plan }) => plan.id === taskId), was = task?.changes;
      if (!was || (was.state !== "undoing" && !paths.length)) return false;
      const more = paths.filter((path) => !was.left?.paths.includes(path)), known = was.left ?? { files: 0, paths: [] };
      task.changes = { ...was, state: was.state === "undoing" ? state : was.state, ...(more.length ? { left: { files: known.files + more.length, paths: [...known.paths, ...more].slice(0, NAMED) } } : {}) };
      return true;
    });
    if (group) changed(group);
  }

  /** Undoes a try that was cut. Returns the files that can't be put back now. */
  async function putBack(id: string, taskId: string): Promise<string[]> {
    const { left, failed, cause } = await workspaces.putBack(id, taskId);
    if (cause) log(`the changes of ${taskId} in group ${id} were not undone: ${String(cause)}`);
    // The earlier versions are safe by now, so what is asked for goes on without the note.
    try { undone(id, taskId, "gone", left); } catch (error) { log(`files of ${taskId} in group ${id} that were not put back were not stored: ${String(error)}`); }
    return failed;
  }

  function endOf(id: string, task: GroupTask, state: "brought" | "discarded" | "gone"): NonNullable<GroupTask["changes"]> {
    let stand: ReturnType<typeof workspaces.standOf>;
    try { stand = workspaces.standOf(id, task.plan.id); } catch { stand = "cut"; }
    return state === "brought" || stand === "brought" ? asBrought(id, task) : { ...task.changes!, state: stand === "cut" ? "undoing" : state };
  }

  /** Whatever the caller says, changes that are in the folder are "brought", and ones of a cut try are "undoing" until it
   * is undone. Stored first, so that nobody can decide on them any more: files that could not be removed are removed with
   * the group's other files, at the latest after a restart. */
  async function settle(id: string, state: "brought" | "discarded" | "gone", which: (task: GroupTask) => boolean): Promise<void> {
    const ids: string[] = [];
    const group = groups.change(id, (current) => {
      for (const task of current.tasks) {
        if (!waiting(task) || !which(task)) continue;
        task.changes = endOf(id, task, state);
        ids.push(task.plan.id);
      }
      return ids.length > 0;
    });
    if (!group) return;
    try { changed(group); } catch (error) { log(`the line of group ${id} was not changed: ${String(error)}`); }
    for (const taskId of ids) {
      try { undone(id, taskId, state === "brought" ? "gone" : state, await workspaces.dropChanges(id, taskId)); } catch (error) { log(`the changes of ${taskId} in group ${id} were not removed: ${String(error)}`); }
    }
  }

  const read = (id: string) => { const group = groups.get(id); return group && group !== "unreadable" ? group : undefined; };
  const kept = () => groups.keptIds().flatMap((id) => read(id) ?? []);
  /** Never throws: nothing that ends a chat or a person's access may fail because of this. */
  function each(job: (group: SubagentGroup) => void): void {
    try {
      for (const group of kept()) try { job(group); } catch (error) { log(`the kept changes of group ${group.id} were not checked: ${String(error)}`); }
    } catch (error) { log(`kept changes were not checked: ${String(error)}`); }
  }
  const end = (id: string, state: "brought" | "discarded" | "gone", which: (task: GroupTask) => boolean) =>
    void settle(id, state, which).catch((error: unknown) => log(`the changes of group ${id} were not dropped: ${String(error)}`));
  const drop = (state: "discarded" | "gone", of: (group: SubagentGroup) => boolean) => each((group) => { if (of(group)) end(group.id, state, () => true); });
  let started = false;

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
      const only = (task: GroupTask) => task.plan.id === taskId, partly = (files: string[]): GroupDecision => ({ ok: false, reason: "partly", files });
      if (action === "discard") {
        const failed = await putBack(id, taskId);
        if (failed.length) return partly(failed);
        await settle(id, "discarded", only);
        return { ok: true };
      }
      const { group: { chat }, task: { plan } } = asked, key = `${id}/${taskId}`;
      let refused: Extract<GroupDecision, { ok: false }> | undefined;
      underWay.add(key);
      try {
        const failed = await putBack(id, taskId);
        if (failed.length) return partly(failed);
        // Many files take a while to read, and the person can lose the chat meanwhile.
        const result = await workspaces.bring(id, plan, folder(chat), () => {
          const again = refusal(id, taskId, action, auth);
          if ("ok" in again) refused = again;
          return !refused;
        });
        if (!result.ok) {
          if (result.reason === "stopped") return refused ?? { ok: false, reason: "no_changes" };
          if (result.reason === "partly") log(`files of ${taskId} in group ${id} were not put back: ${String(result.cause ?? "one of them changed")}`);
          if ("files" in result) return { ok: false, reason: result.reason, files: result.files };
          if (result.reason === "folder_changed") return { ok: false, reason: "folder_changed" };
          await settle(id, "gone", only);
          return { ok: false, reason: "no_changes" };
        }
      } catch (error) {
        log(`the changes of ${taskId} in group ${id} were not brought in: ${String(error)}`);
        return { ok: false, reason: "failed" };
      } finally { underWay.delete(key); }
      // They are in the folder, whether or not that can be stored now. The next look stores it.
      await settle(id, "brought", only).catch((error: unknown) => log(`that the changes of ${taskId} in group ${id} were brought in was not stored: ${String(error)}`));
      return { ok: true };
    }),

    may: (group: SubagentGroup, auth: RequestAuth): boolean => isOver(group) && group.tasks.some(waiting) && now() < until(group) && !held() && isTheirs(auth, group),

    /** What the card shows of each task's changes. */
    view(group: SubagentGroup): Map<string, SubagentGroupChangesView> {
      return new Map(group.tasks.flatMap((task): Array<[string, SubagentGroupChangesView]> => {
        const { plan, changes } = task;
        if (!changes) return [];
        if (changes.state !== "kept" && changes.state !== "undoing") return [[plan.id, changes]];
        const ends = isOver(group) && changes.state === "kept" ? { until: until(group) } : {};
        try {
          const stand = workspaces.standOf(group.id, plan.id);
          if (changes.state === "undoing") return [[plan.id, stand === "cut" ? changes : { ...changes, state: "gone" }]];
          if (stand === "brought") return [[plan.id, asBrought(group.id, task)]];
          const list = isOver(group) && now() >= until(group) ? null : workspaces.changesOf(group.id, plan.id);
          if (!list) return [[plan.id, { ...changes, state: stand === "cut" ? "undoing" : "gone" }]];
          return [[plan.id, { ...changes, list, ...ends, ...(stand === "cut" && !underWay.has(`${group.id}/${plan.id}`) ? { cut: true } : {}) }]];
        } catch (error) {
          log(`the list of ${plan.id} in group ${group.id} was not read: ${String(error)}`);
          return [[plan.id, { ...changes, ...ends }]];
        }
      }));
    },

    drop,
    undone,
    /** Ends what nobody can decide on any more: too old, its chat deleted, or its files not here. The first look after a
     * start also undoes what a crash cut. */
    sweep(): void {
      const first = !started;
      started = true;
      each((group) => {
        const { id } = group;
        if (!isOver(group)) return;
        if (now() >= until(group) || !hasChat(group.chat)) return end(id, "gone", () => true);
        for (const { plan } of group.tasks.filter(waiting)) {
          const only = (task: GroupTask) => task.plan.id === plan.id;
          try {
            const stand = workspaces.standOf(id, plan.id);
            if (stand === "brought") end(id, "brought", only);
            else if (workspaces.changesOf(id, plan.id) === null) end(id, "gone", only);
            else if (first && stand === "cut") void inTurn(id, () => putBack(id, plan.id)).catch((error: unknown) => log(`the changes of ${plan.id} in group ${id} were not undone: ${String(error)}`));
          } catch (error) { log(`the list of ${plan.id} in group ${id} was not read: ${String(error)}`); }
        }
      });
    },
    /** The tasks of each group that is over whose changes wait. */
    waiting: (): Map<string, string[]> => new Map(kept().map((group) => [group.id, group.tasks.filter(waiting).map(({ plan }) => plan.id)])),
  };
}
