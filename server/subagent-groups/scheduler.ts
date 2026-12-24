import { randomUUID } from "node:crypto";

import type { HandoffPace } from "../handoff-ticks.ts";
import { clip } from "../runtime/tree.ts";
import type { TaskChanges } from "./kept-changes.ts";
import type { PlannedTask } from "./plan.ts";
import { endTask, ended, planDigest, settleGroup, type GroupStore, type GroupTask, type PlanLimits, type SubagentGroup } from "./store.ts";

const TEXT_MAX = 12_000;
export const MAX_TASK_MESSAGES = 20;
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 24 * 60 * 60_000;

/** The times count from a task's first start and from the group's approval, downtime included. */
export interface GroupLimits extends PlanLimits {
  /** Runs at once in all groups of this server. */
  server: number;
}

export const DEFAULT_GROUP_LIMITS: GroupLimits = { group: 3, server: 6, taskMs: 60 * 60_000, groupMs: 4 * 60 * 60_000 };

export type TaskReport = Pick<GroupTask, "status" | "outcome" | "skippedFor" | "text"> & Pick<PlannedTask, "id" | "title">;

/** "taken": the provider has it. "unsure": it may have it, so it must not be sent again by itself. "changed": the task may not
 * go on as approved. */
export type HeardAnswer = "taken" | "unsure" | "not_taken" | "changed" | "ended" | "not_yours" | "spend_cap";
/** Gives the person's words to a run. Security invariant: `may` is asked last, right before the provider gets them. */
export type HearMessage = (text: string, may: () => boolean) => Promise<HeardAnswer>;
export type TellAnswer = HeardAnswer | "not_ready" | "too_many" | "held";

export interface TaskRun {
  groupId: string;
  chat: SubagentGroup["chat"];
  approvedBy: string;
  task: PlannedTask;
  /** 1, or 2 when a restart cut the first run. */
  start: number;
  /** The tasks it waited for, all completed, in the proposal's order. */
  prerequisites: TaskReport[];
  /** Those of them that write files. */
  writers: string[];
  /** What the person wrote to it before a restart cut its first run. */
  messages?: readonly string[];
  /** Called once the run can take messages of the person. */
  listen?(hear: HearMessage): void;
  signal: AbortSignal;
}

export type TaskRunResult =
  | { ok: true; text: string; changes?: TaskChanges }
  | { ok: false; outcome: "provider_error" | "stalled" | "denied" | "refused" | "model_not_allowed"; text: string };

export interface GroupResult {
  /** The same for every attempt: the receiver drops one it already has. */
  deliveryId: string;
  groupId: string;
  chat: SubagentGroup["chat"];
  approvedBy?: string;
  /** In the proposal's order, whatever order they ended in. */
  tasks: TaskReport[];
}

export interface GroupRunner {
  /** Runs one task. Must settle once nothing of it runs any more, after an abort too: until then it holds its slot.
   * Authority, sign-in and model may have changed since the approval, so check them here, on every call. */
  run(run: TaskRun): Promise<TaskRunResult>;
  /** Resolves when the result is stored in the chat. A rejection, or a restart before it resolved, delivers it again. */
  deliver(result: GroupResult): Promise<void>;
  /** Tells the person that an open group of this chat can no longer be read. May come again, after a restart too.
   * Resolves to "gone" when the chat is no longer there. */
  unreadable(groupId: string, threadId: string): Promise<"told" | "gone">;
  /** Removes what is stored for every group but these. */
  clean(keep: readonly string[]): Promise<void>;
}

export type ApproveResult = { ok: true; duplicate: boolean } | { ok: false; reason: "unknown" | "unreadable" | "plan_changed" | "withdrawn" | "held" };

export interface GroupScheduler {
  /** Stores a plan for the person to look at. Starts nothing. Security invariant: `tasks` are what
   * `planGroup` returned, each with what its provider reached then, or one that `followUpTask` made. `within`: no limit is above these. */
  propose(chat: SubagentGroup["chat"], tasks: readonly PlannedTask[], within?: PlanLimits): SubagentGroup;
  /** `digest` is that of the plan the person saw, `by` the key of that person. Security invariant: only the person's own action may call this. */
  approve(id: string, digest: string, by: string): ApproveResult;
  /** Gives a running task the words of the person who approved it. Security invariant: only that person's own action may call
   * this, and `may` says whether they still may when the provider gets them. */
  tell(id: string, taskId: string, text: string, may: () => boolean): Promise<TellAnswer>;
  /** Ends one task, or without `taskId` the whole group, and returns whether that ended anything. A proposal ends only whole.
   * A run stops even when that cannot be stored: it is stored later, before anything else of the group. */
  cancel(id: string, taskId?: string): boolean;
  /** Ends the running groups that match. With `gone`, their chats are no longer there: proposals that match end too. */
  cancelGroups(of: (group: SubagentGroup) => boolean, options?: { gone?: boolean }): void;
  /** Ends every group that runs or waits for an approval, one that cannot be read too. Throws when that could not be stored. */
  endAll(): void;
  /** Ends the tasks of running groups that match, and what waits for them. */
  cancelTasks(of: (task: PlannedTask, group: SubagentGroup) => boolean): void;
  /** Who approved the groups that run, in this chat or in any, each once. */
  approversIn(threadId?: string): string[];
  get(id: string): SubagentGroup | "unreadable" | undefined;
  /** For restarts, deadlines and deliveries to retry. Everything else moves on by itself. */
  tick(): void;
  pace(): Extract<HandoffPace, "parked" | "idle">;
  /** Whether a run has not settled, or a delivery is under way. */
  working(): boolean;
  /** Whether a group still has something to run or to deliver. */
  open(): boolean;
  /** Stops every run and leaves its task as it is, for a later tick to treat as cut. Only for a server that is held. */
  cut(): void;
  /** Starts nothing more, and tries once more to store what is only in memory. The next start finds the runs that this cuts. */
  close(): void;
}

export interface GroupSchedulerOptions {
  store: GroupStore;
  runner: GroupRunner;
  limits?: Partial<GroupLimits>;
  /** Called with each stored change of a group. What it throws is logged, and changes nothing. */
  changed?(group: SubagentGroup): void;
  /** True while this server may start no work: nothing is approved, started or delivered then. */
  held?(): boolean;
  now?: () => number;
  log?: (line: string) => void;
}

const report = ({ plan, status, outcome, skippedFor, text }: GroupTask): TaskReport => ({ id: plan.id, title: plan.title, status,
  ...(outcome ? { outcome } : {}), ...(skippedFor ? { skippedFor } : {}), ...(text !== undefined ? { text } : {}) });

const taskOf = (group: SubagentGroup, id: string) => group.tasks.find((task) => task.plan.id === id);
const runKey = (groupId: string, taskId: string) => `${groupId}/${taskId}`;

const isDue = (group: SubagentGroup, task: GroupTask, now: number) => now >= Math.min(group.deadlineAt!, task.deadlineAt ?? Infinity);

function expire(group: SubagentGroup, now: number): boolean {
  const due = group.tasks.filter((task) => !ended(task) && isDue(group, task, now));
  for (const task of due) endTask(task, now, "failed", { outcome: "expired" });
  return due.length > 0;
}

/** Two schedulers of one store would each take the other's runs for cut ones. */
const scheduled = new WeakSet<GroupStore>();

export function createGroupScheduler({ store: stored, runner, changed = () => {}, held = () => false, now = Date.now, log = (line) => console.error("subagent groups:", line), ...options }: GroupSchedulerOptions): GroupScheduler {
  if (scheduled.has(stored)) throw new Error("this store has a scheduler already");
  scheduled.add(stored);
  const store: GroupStore = { ...stored, change(id, edit) {
    const group = stored.change(id, edit);
    if (group) try { changed(group); } catch (error) { log(`the change of group ${id} was not shown: ${String(error)}`); }
    return group;
  } };
  const limits: GroupLimits = { ...DEFAULT_GROUP_LIMITS, ...options.limits };
  /** Every run that has not settled, a cancelled one too: its engine may still be stopping. */
  const runs = new Map<string, { groupId: string; taskId: string; abort: AbortController; cut?: true; hear?: HearMessage; /** The last message: they go one at a time. */ telling?: Promise<unknown> }>();
  const delivering = new Set<string>();
  const unreadable = new Set<string>();
  /** Groups whose person was told, or is being told. */
  const told = new Set<string>();
  /** What the person stopped that is not stored yet: a task of the group, or null for all of it. */
  const stops = new Map<string, Set<string | null>>();
  /** What runs ended with that is not stored yet, by group and task. */
  const results = new Map<string, Map<string, { at: number; result: TaskRunResult }>>();
  let untidy = true;
  let untidyBecause = "";
  let ticking = false;
  let closing = false;
  let prunedAt = -Infinity;

  function abortRuns(groupId: string, which: (taskId: string) => boolean = () => true): void {
    for (const run of runs.values()) if (run.groupId === groupId && which(run.taskId)) run.abort.abort();
  }

  const isStopped = (groupId: string, taskId: string) => [null, taskId].some((one) => stops.get(groupId)?.has(one));

  function endStopped(group: SubagentGroup): boolean {
    const live = group.tasks.filter((task) => !ended(task) && isStopped(group.id, task.plan.id));
    for (const task of live) endTask(task, now(), "cancelled", { outcome: "stopped" });
    return live.length > 0;
  }

  function endFinished(group: SubagentGroup): boolean {
    let changed = false;
    for (const [taskId, { at, result }] of results.get(group.id) ?? []) {
      const task = taskOf(group, taskId);
      if (task?.status !== "running") continue;
      if (isDue(group, task, at)) endTask(task, at, "failed", { outcome: "expired" });
      else if (result.ok) endTask(task, at, "completed", { outcome: "done", text: result.text, ...(result.changes ? { changes: result.changes } : {}) });
      else endTask(task, at, "failed", { outcome: result.outcome, text: result.text });
      changed = true;
    }
    return changed;
  }

  /** Every change to a running group: written first, then the runs it ended are aborted. What runs ended with and what the
   * person stopped go first, so that no write of the group can pass over them. */
  function change(id: string, edit: (group: SubagentGroup) => boolean): SubagentGroup | undefined {
    const group = store.change(id, (current) => {
      if (current.phase !== "running" || ![endFinished(current), endStopped(current), edit(current)].includes(true)) return false;
      settleGroup(current, now());
      return true;
    });
    stops.delete(id);
    results.delete(id);
    if (group) abortRuns(id, (taskId) => taskOf(group, taskId)?.status !== "running");
    return group;
  }

  /** A task stored as running that no run of this process holds was cut. A cut writer may have changed files: it is never run again. */
  function reconcile(group: SubagentGroup): boolean {
    const cut = group.tasks.filter((task) => task.status === "running" && !runs.has(runKey(group.id, task.plan.id)));
    for (const task of cut) {
      const changesNothing = task.plan.access === "none" || task.plan.access === "read";
      if (changesNothing && task.starts === 1) task.status = "queued";
      else endTask(task, now(), "failed", { outcome: "interrupted" });
    }
    return cut.length > 0;
  }

  function open(): SubagentGroup[] {
    return store.openIds().flatMap((id) => {
      const group = store.get(id);
      if (group && group !== "unreadable") return [group];
      if (!unreadable.has(id)) log(`group ${id} is damaged or from another version, so it does not run`);
      unreadable.add(id);
      abortRuns(id);
      tell(id);
      return [];
    });
  }

  const running = () => store.openIds().flatMap((id) => {
    const group = store.get(id);
    return group && group !== "unreadable" && group.phase === "running" ? [group] : [];
  });

  function tell(id: string): void {
    if (closing || held()) return;
    const threadId = store.threadOf(id);
    if (told.has(id) || threadId === undefined) return;
    told.add(id);
    void (async () => runner.unreadable(id, threadId))().then((answer) => {
      if (answer !== "gone") return;
      store.close(id);
      untidy = true;
    }).catch((error: unknown) => {
      told.delete(id);
      log(`the person was not told that group ${id} cannot be read: ${String(error)}`);
    });
  }

  /** The files of a group stay while it is open, and while a run of it may still use them. */
  function tidy(): void {
    if (!untidy || closing || held()) return;
    untidy = false;
    void (async () => runner.clean([...new Set([...store.openIds(), ...[...runs.values()].map((run) => run.groupId)])]))().catch((error: unknown) => {
      untidy = true;
      // Tried again on every tick, so said once.
      if (untidyBecause !== String(error)) log(`stored files were not removed: ${String(error)}`);
      untidyBecause = String(error);
    });
  }

  /** One group's failure never holds up the others: it is left alone until the next tick. */
  function attempt(id: string, stuck: Set<string>, act: () => void): void {
    try {
      act();
    } catch (error) {
      stuck.add(id);
      log(`group ${id} did not go on: ${String(error)}`);
    }
  }

  function startNext(stuck: Set<string>): boolean {
    if (closing || runs.size >= limits.server) return false;
    for (const group of open()) {
      if (stuck.has(group.id)) continue;
      if ([...runs.values()].filter((run) => run.groupId === group.id).length >= group.limits.group) continue;
      const next = group.tasks.find((task) => task.status === "queued" && task.plan.after.every((id) => taskOf(group, id)?.status === "completed"));
      if (!next) continue;
      attempt(group.id, stuck, () => start(group.id, next.plan.id));
      return true;
    }
    return false;
  }

  function start(groupId: string, taskId: string): void {
    const group = change(groupId, (current) => {
      const task = taskOf(current, taskId)!;
      if (task.status !== "queued") return false;
      const at = now();
      task.status = "running";
      task.starts += 1;
      task.startedAt ??= at;
      task.deadlineAt ??= Math.min(at + current.limits.taskMs, current.deadlineAt!);
      return true;
    });
    if (!group) throw new Error(`group ${groupId} could not start ${taskId}`);
    const { plan, starts, status, messages = [] } = taskOf(group, taskId)!;
    // The person stopped it meanwhile.
    if (status !== "running") return;
    const abort = new AbortController();
    const live: NonNullable<ReturnType<typeof runs.get>> = { groupId, taskId, abort };
    runs.set(runKey(groupId, taskId), live);
    const waitedFor = group.tasks.filter((task) => plan.after.includes(task.plan.id));
    const writers = waitedFor.filter((task) => task.plan.access === "write").map((task) => task.plan.id);
    void (async () => runner.run({ groupId, chat: group.chat, approvedBy: group.approvedBy!, task: plan, start: starts, prerequisites: waitedFor.map(report), writers,
      ...(messages.length ? { messages: messages.map(({ text }) => text) } : {}), listen: (hear) => { live.hear = hear; }, signal: abort.signal }))()
      .catch((error: unknown): TaskRunResult => {
        // The chat gets no raw error: one of the file system or of git names folders of this server.
        log(`${taskId} in group ${groupId} failed: ${String(error)}`);
        return { ok: false, outcome: "provider_error", text: "Something went wrong on this server." };
      })
      .then((result) => finish(groupId, taskId, result));
  }

  function finish(groupId: string, taskId: string, result: TaskRunResult): void {
    const cut = closing || held() || runs.get(runKey(groupId, taskId))?.cut;
    runs.delete(runKey(groupId, taskId));
    untidy = true;
    // A shutdown stops engines, which reads as a failure: the next start treats the task as cut instead.
    if (cut && !result.ok) { tick(); return; }
    // An answer that comes after the person's stop does not count.
    if (!isStopped(groupId, taskId)) results.set(groupId, (results.get(groupId) ?? new Map()).set(taskId, { at: now(), result: { ...result, text: clip(result.text, TEXT_MAX) } }));
    try {
      change(groupId, () => false);
    } catch (error) {
      log(`the result of ${taskId} in group ${groupId} is not stored yet: ${String(error)}`);
    }
    tick();
  }

  async function tellTask(id: string, taskId: string, text: string, may: () => boolean): Promise<TellAnswer> {
    const key = runKey(id, taskId), run = runs.get(key);
    const refusal = (): TellAnswer | null => {
      if (closing || held()) return "held";
      const group = store.get(id), task = group && group !== "unreadable" ? taskOf(group, taskId) : undefined;
      if (task?.status !== "running" || !run || runs.get(key) !== run || run.abort.signal.aborted) return "ended";
      return (task.messages?.length ?? 0) >= MAX_TASK_MESSAGES ? "too_many" : null;
    };
    const send = async (): Promise<TellAnswer> => {
      const refused = refusal();
      if (refused) return refused;
      if (!run!.hear) return "not_ready";
      const answer = await run!.hear(text, () => refusal() === null && may());
      if (answer !== "taken") return answer;
      let kept = false;
      try {
        change(id, (group) => {
          const task = taskOf(group, taskId);
          if (task?.status !== "running") return false;
          task.messages = [...(task.messages ?? []), { at: now(), text }];
          return kept = true;
        });
      } catch (error) {
        log(`a message to ${taskId} in group ${id} was not stored: ${String(error)}`);
        return "taken";
      }
      // It ended while the provider took the words, so nobody knows whether it read them.
      return kept ? "taken" : "unsure";
    };
    if (!run) return refusal() ?? "ended";
    const sent = (run.telling ?? Promise.resolve()).then(send);
    run.telling = sent.catch(() => {});
    return sent;
  }

  async function deliver(group: SubagentGroup): Promise<void> {
    delivering.add(group.id);
    try {
      await runner.deliver({ deliveryId: `subagent-group:${group.id}`, groupId: group.id, chat: group.chat, ...(group.approvedBy === undefined ? {} : { approvedBy: group.approvedBy }), tasks: group.tasks.map(report) });
      store.change(group.id, (current) => { current.phase = "delivered"; return true; });
      untidy = true;
    } catch (error) {
      log(`the result of group ${group.id} was not delivered: ${String(error)}`);
    } finally {
      delivering.delete(group.id);
    }
    tidy();
  }

  function tick(): void {
    if (closing || ticking || held()) return;
    ticking = true;
    try {
      const stuck = new Set<string>();
      for (const seen of open()) attempt(seen.id, stuck, () => {
        try {
          change(seen.id, (group) => [expire(group, now()), reconcile(group)].includes(true));
        } catch (error) {
          // A deadline holds when it cannot be stored, too: what the run still answers is late.
          if (seen.phase === "running") abortRuns(seen.id, (taskId) => isDue(seen, taskOf(seen, taskId)!, now()));
          throw error;
        }
      });
      while (startNext(stuck));
      for (const group of open()) if (group.phase === "done" && !delivering.has(group.id)) void deliver(group);
      if (now() - prunedAt >= PRUNE_EVERY_MS) {
        const old = now() - PRUNE_AFTER_MS;
        // Withdrawn first, so that its line in the chat does not ask for an approval any more.
        for (const id of store.stoppableIds()) {
          const group = store.get(id);
          if (group && group !== "unreadable" && group.phase === "proposed" && group.createdAt < old) scheduler.cancel(id);
        }
        store.prune(old);
        prunedAt = now();
        untidy = true;
      }
      tidy();
    } catch (error) {
      log(`tick failed: ${String(error)}`);
    } finally {
      ticking = false;
    }
  }

  const scheduler: GroupScheduler = {
    propose(chat, tasks, within = limits) {
      const least = (limit: keyof PlanLimits) => Math.min(limits[limit], within[limit]);
      const shown: PlanLimits = { group: least("group"), taskMs: least("taskMs"), groupMs: least("groupMs") };
      const group: SubagentGroup = { version: 1, id: randomUUID(), chat: { botId: chat.botId, threadId: chat.threadId }, phase: "proposed", limits: shown, digest: planDigest(tasks, shown), createdAt: now(),
        tasks: tasks.map((plan) => ({ plan, status: "queued", starts: 0 })) };
      store.insert(group);
      return group;
    },
    approve(id, digest, by) {
      if (closing || held()) return { ok: false, reason: "held" };
      const admitted = store.change(id, (group) => {
        if (group.phase !== "proposed" || group.digest !== digest) return false;
        const at = now();
        Object.assign(group, { phase: "running", approvedAt: at, approvedBy: by, deadlineAt: at + group.limits.groupMs });
        return true;
      });
      if (admitted) { tick(); return { ok: true, duplicate: false }; }
      const group = store.get(id);
      if (!group) return { ok: false, reason: "unknown" };
      if (group === "unreadable") return { ok: false, reason: "unreadable" };
      if (group.digest !== digest) return { ok: false, reason: "plan_changed" };
      return group.phase === "withdrawn" ? { ok: false, reason: "withdrawn" } : { ok: true, duplicate: true };
    },
    tell: tellTask,
    cancel(id, taskId) {
      const before = store.get(id);
      if (before === "unreadable") abortRuns(id);
      if (!before || before === "unreadable") return false;
      if (before.phase === "proposed") {
        return taskId === undefined && Boolean(store.change(id, (group) => { group.phase = "withdrawn"; return true; }));
      }
      if (before.phase !== "running" || !before.tasks.some((task) => !ended(task) && (taskId === undefined || task.plan.id === taskId))) return false;
      stops.set(id, (stops.get(id) ?? new Set()).add(taskId ?? null));
      try {
        change(id, () => false);
      } catch (error) {
        log(`the stop of group ${id} is not stored yet: ${String(error)}`);
        abortRuns(id, (running) => isStopped(id, running));
      }
      tick();
      return true;
    },
    cancelGroups(of, { gone = false } = {}) {
      for (const id of store.stoppableIds()) {
        const group = store.get(id);
        // One that cannot be read does not say whose it is, and nothing of it may run.
        if (group === "unreadable") abortRuns(id);
        if (!group || group === "unreadable" || !of(group) || (group.phase === "proposed" && !gone)) continue;
        try { scheduler.cancel(id); } catch (error) { log(`group ${id} was not withdrawn: ${String(error)}`); }
      }
      if (!gone) return;
      // Asks again about those that cannot be read: one whose chat is gone is over.
      told.clear();
      tick();
    },
    endAll() {
      scheduler.cancelGroups(() => true, { gone: true });
      for (const id of store.stoppableIds()) if (store.get(id) === "unreadable") store.close(id);
      const left = store.stoppableIds().length;
      if (left) throw new Error(`${left} groups could not be ended`);
    },
    cancelTasks(of) {
      for (const group of running()) for (const { plan } of group.tasks) if (of(plan, group)) scheduler.cancel(group.id, plan.id);
    },
    approversIn: (threadId) => [...new Set(running().flatMap((group) => (threadId === undefined || group.chat.threadId === threadId) && group.approvedBy !== undefined ? [group.approvedBy] : []))],
    get: (id) => store.get(id),
    tick,
    pace: () => (open().length || runs.size ? "parked" : "idle"),
    working: () => runs.size > 0 || delivering.size > 0,
    open: () => open().length > 0,
    cut() {
      if (!held()) throw new Error("only a held server cuts its runs");
      for (const run of runs.values()) { run.cut = true; run.abort.abort(); }
    },
    close() {
      closing = true;
      for (const id of new Set([...stops.keys(), ...results.keys()])) {
        try { change(id, () => false); } catch (error) { log(`the last change of group ${id} is lost: ${String(error)}`); }
      }
    },
  };
  return scheduler;
}
