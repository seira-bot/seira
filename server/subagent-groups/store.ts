import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { APPROVAL_MODES } from "../../shared/approval-mode.ts";
import type { SubagentGroupChangesState, SubagentGroupChangesView } from "../../shared/subagent-group.ts";
import { canonicalJson } from "../../shared/package-format.ts";
import { EFFORT_LEVELS } from "../../shared/wire.ts";
import type { Outcome, Status } from "../runtime/types.ts";
import { GRANT_SCHEMA, groupGrants, type GroupGrants } from "./grants.ts";
import type { PlannedTask } from "./plan.ts";
import { bindingSchema, PROVIDER_SCHEMA, providerRecords, type ProviderRecords } from "./provider-binding.ts";
import { groupProblems, isShownLines, MAX_GROUP_TASKS, taskSchema } from "./proposal.ts";

/** `skipped`: a task it waited for did not complete, so it never started. */
export type GroupTaskStatus = Extract<Status, "queued" | "running" | "completed" | "failed" | "cancelled"> | "skipped";

const TASK_STATUSES = ["queued", "running", "completed", "failed", "cancelled", "skipped"] as const satisfies readonly GroupTaskStatus[];
const TASK_OUTCOMES = ["done", "provider_error", "stalled", "denied", "refused", "model_not_allowed", "interrupted", "expired", "stopped"] as const satisfies readonly (Outcome | "model_not_allowed")[];

/** What became of the files a task changed. "gone": nobody decided in time, or they are not here any more. */
const CHANGES_STATES = ["kept", "not_kept", "no_room", "ignored", "undoing", "brought", "discarded", "gone"] as const satisfies readonly SubagentGroupChangesState[];

export interface GroupTask {
  plan: PlannedTask;
  status: GroupTaskStatus;
  outcome?: (typeof TASK_OUTCOMES)[number];
  /** The prerequisite that did not complete. */
  skippedFor?: string;
  /** What the run said, or why it failed. */
  text?: string;
  /** What the person wrote to it while it ran, as far as its AI provider took it. */
  messages?: Array<{ at: number; text: string }>;
  /** Only of a completed task that changed files. */
  changes?: Omit<SubagentGroupChangesView, "list" | "until" | "cut">;
  /** Times it was started. A restart runs a cut reader once more. */
  starts: number;
  startedAt?: number;
  /** Set at its first start, on the wall clock: neither downtime nor a rerun moves it. */
  deadlineAt?: number;
  finishedAt?: number;
}

/** What the preview shows next to the tasks: runs at once in the group, and how long a task and the whole group may take. */
export interface PlanLimits { group: number; taskMs: number; groupMs: number }

/** The person at the server's own computer, who has no sign-in. No person's key looks like it. */
export const LOCAL_APPROVER = "owner";

/** proposed: waits for the person. withdrawn: never approved. done: every task ended, its result is not delivered yet. */
const GROUP_PHASES = ["proposed", "withdrawn", "running", "done", "delivered"] as const;

export interface SubagentGroup {
  version: 1;
  id: string;
  /** The chat it was proposed in, where its result returns. */
  chat: { botId: string; threadId: string };
  phase: (typeof GROUP_PHASES)[number];
  /** Set when it is proposed, so a later default never changes what was approved. */
  limits: PlanLimits;
  /** Of the tasks' plans and the limits: an approval names it, so it covers exactly what was shown. */
  digest: string;
  createdAt: number;
  approvedAt?: number;
  /** Whose approval started it: a person's key, or `LOCAL_APPROVER`. */
  approvedBy?: string;
  deadlineAt?: number;
  finishedAt?: number;
  /** In the proposal's order. */
  tasks: GroupTask[];
}

export const planDigest = (tasks: readonly PlannedTask[], limits: PlanLimits): string => createHash("sha256").update(canonicalJson({ limits, tasks })).digest("hex");

/** Security invariant: the person approves a follow-up with these texts, so all of each has to show. */
const shownLines = z.string().refine(isShownLines);

/** Strict: a field this version does not know may change what the task is allowed to do. */
const planSchema = taskSchema.omit({ models: true }).extend({
  access: taskSchema.shape.access.unwrap(),
  writes: taskSchema.shape.writes.unwrap(),
  after: taskSchema.shape.after.unwrap(),
  approvalMode: z.enum(APPROVAL_MODES),
  selection: z.object({ instanceId: z.string().min(1), model: z.string().min(1), effort: z.enum(EFFORT_LEVELS).optional(), variant: z.string().optional() }).strict(),
  provider: bindingSchema,
  skipped: z.array(z.unknown()),
  follows: z.object({
    groupId: z.string().min(1), taskId: z.string().min(1),
    earlier: z.array(z.object({ instructions: shownLines, messages: z.array(shownLines), result: shownLines }).strict()).min(1),
  }).strict().optional(),
}).strict();

const at = z.number().finite();
const named = z.object({ files: z.number().int().positive(), paths: z.array(z.string()) }).strict();
const groupSchema = z.object({
  version: z.literal(1),
  id: z.string().min(1),
  chat: z.object({ botId: z.string().min(1), threadId: z.string().min(1) }).strict(),
  phase: z.enum(GROUP_PHASES),
  limits: z.object({ group: z.number().int().positive(), taskMs: z.number().int().positive(), groupMs: z.number().int().positive() }).strict(),
  digest: z.string(),
  createdAt: at,
  approvedAt: at.optional(),
  approvedBy: z.string().min(1).optional(),
  deadlineAt: at.optional(),
  finishedAt: at.optional(),
  tasks: z.array(z.object({
    plan: z.custom<PlannedTask>((plan) => planSchema.safeParse(plan).success),
    status: z.enum(TASK_STATUSES),
    outcome: z.enum(TASK_OUTCOMES).optional(),
    skippedFor: z.string().optional(),
    text: z.string().optional(),
    messages: z.array(z.object({ at, text: z.string().min(1) }).strict()).optional(),
    changes: z.object({
      state: z.enum(CHANGES_STATES), files: z.number().int().positive(), ignored: z.number().int().positive().optional(),
      skipped: named.optional(), left: named.optional(),
    }).strict().optional(),
    starts: z.number().int().nonnegative(),
    startedAt: at.optional(),
    deadlineAt: at.optional(),
    finishedAt: at.optional(),
  }).strict()).min(1).max(MAX_GROUP_TASKS),
}).strict()
  .refine((group) => groupProblems(group.tasks.map(({ plan }) => plan)).length === 0, "the tasks do not make a group")
  .refine((group) => planDigest(group.tasks.map(({ plan }) => plan), group.limits) === group.digest, "the plan is not the one its digest names")
  .refine((group) => group.phase !== "running" || group.deadlineAt !== undefined, "a running group has a deadline")
  .refine((group) => group.phase !== "running" || group.approvedBy !== undefined, "a running group names who approved it")
  .refine((group) => (group.phase === "done" || group.phase === "delivered") === group.tasks.every(ended), "a group is done once every task ended");

export const GROUP_SCHEMA = `
  CREATE TABLE IF NOT EXISTS subagent_groups (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    phase TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS subagent_groups_phase ON subagent_groups(phase, created_at);
  CREATE INDEX IF NOT EXISTS subagent_groups_thread ON subagent_groups(thread_id);
${GRANT_SCHEMA}${PROVIDER_SCHEMA}`;

export interface GroupStore {
  readonly grants: GroupGrants;
  readonly providers: ProviderRecords;
  /** "unreadable": damaged, or written by another version. Nothing of it may run. */
  get(id: string): SubagentGroup | "unreadable" | undefined;
  /** Groups that run or whose result is not delivered, oldest first. */
  openIds(): string[];
  /** Groups that run or wait for the person's approval. */
  stoppableIds(): string[];
  /** Groups with a task whose changes wait for the person. */
  keptIds(): string[];
  /** Every group, oldest first. */
  ids(): string[];
  /** The chat's thread, for a group that cannot be read too. */
  threadOf(id: string): string | undefined;
  /** Throws for a group that could not be read back. */
  insert(group: SubagentGroup): void;
  /** One read and one write in a transaction. `edit` returns false to leave the group as it was. */
  change(id: string, edit: (group: SubagentGroup) => boolean): SubagentGroup | undefined;
  /** Closes a group whose chat is gone, one that cannot be read too. Its row keeps what it says. */
  close(id: string): void;
  prune(before: number): number;
}

/** A damaged row is not JSON, and SQLite fails the whole query on one. json_each has a column "json" of its own. */
const HAS_KEPT = `CASE WHEN json_valid(subagent_groups.json) THEN EXISTS (SELECT 1 FROM json_each(subagent_groups.json, '$.tasks') AS task WHERE json_extract(task.value, '$.changes.state') = 'kept') ELSE 0 END`;

export function groupStore(db: DatabaseSync, transaction: <T>(run: () => T) => T): GroupStore {
  const rows = {
    get: db.prepare("SELECT phase, json FROM subagent_groups WHERE id = ?"),
    open: db.prepare("SELECT id FROM subagent_groups WHERE phase IN ('running', 'done') ORDER BY created_at, rowid"),
    stoppable: db.prepare("SELECT id FROM subagent_groups WHERE phase IN ('proposed', 'running') ORDER BY created_at, rowid"),
    kept: db.prepare(`SELECT id FROM subagent_groups WHERE ${HAS_KEPT} ORDER BY created_at, rowid`),
    all: db.prepare("SELECT id FROM subagent_groups ORDER BY created_at, rowid"),
    thread: db.prepare("SELECT thread_id FROM subagent_groups WHERE id = ?"),
    insert: db.prepare("INSERT INTO subagent_groups (id, thread_id, phase, created_at, json) VALUES (?, ?, ?, ?, ?)"),
    update: db.prepare("UPDATE subagent_groups SET phase = ?, json = ? WHERE id = ?"),
    close: db.prepare("UPDATE subagent_groups SET phase = 'withdrawn' WHERE id = ?"),
    prune: db.prepare(`DELETE FROM subagent_groups WHERE phase IN ('proposed', 'withdrawn', 'delivered') AND created_at < ? AND NOT (phase = 'delivered' AND ${HAS_KEPT})`),
  };
  const get = (id: string): SubagentGroup | "unreadable" | undefined => {
    const row = rows.get.get(id) as { phase: string; json: string } | undefined;
    if (!row) return undefined;
    try {
      const group = groupSchema.parse(JSON.parse(row.json));
      return group.id === id && group.phase === row.phase ? group : "unreadable";
    } catch {
      return "unreadable";
    }
  };
  return {
    grants: groupGrants(db),
    providers: providerRecords(db),
    get,
    openIds: () => rows.open.all().map((row) => String(row.id)),
    stoppableIds: () => rows.stoppable.all().map((row) => String(row.id)),
    keptIds: () => rows.kept.all().map((row) => String(row.id)),
    ids: () => rows.all.all().map((row) => String(row.id)),
    threadOf: (id) => (rows.thread.get(id) as { thread_id: string } | undefined)?.thread_id,
    insert(group) {
      groupSchema.parse(group);
      rows.insert.run(group.id, group.chat.threadId, group.phase, group.createdAt, JSON.stringify(group));
    },
    change: (id, edit) => transaction(() => {
      const group = get(id);
      if (!group || group === "unreadable" || !edit(group)) return undefined;
      rows.update.run(group.phase, JSON.stringify(group), id);
      return group;
    }),
    close: (id) => { rows.close.run(id); },
    prune: (before) => Number(rows.prune.run(before).changes),
  };
}

export const ended = (task: GroupTask): boolean => task.status !== "queued" && task.status !== "running";

export function endTask(task: GroupTask, now: number, status: Exclude<GroupTaskStatus, "queued" | "running">, more: Pick<GroupTask, "outcome" | "text" | "skippedFor" | "changes">): void {
  Object.assign(task, { status, finishedAt: now }, more);
}

/** Skips every task that can no longer start, and closes the group once all have ended. */
export function settleGroup(group: SubagentGroup, now: number): void {
  const blockedBy = (task: GroupTask) => task.status === "queued"
    ? group.tasks.find((other) => task.plan.after.includes(other.plan.id) && ended(other) && other.status !== "completed") : undefined;
  for (let task = group.tasks.find(blockedBy); task; task = group.tasks.find(blockedBy)) {
    endTask(task, now, "skipped", { skippedFor: blockedBy(task)!.plan.id });
  }
  if (group.tasks.every(ended)) { group.phase = "done"; group.finishedAt = now; }
}

/** A restored workspace is a copy: its groups may still run where it came from, so none of them goes on here. The same name
 * may stand for another account here, so each person allows models again. */
export function stopRestoredGroups(db: DatabaseSync, now: number): void {
  db.exec(GROUP_SCHEMA);
  const store = groupStore(db, (run) => run());
  store.grants.clear();
  store.providers.clear();
  for (const { id } of db.prepare("SELECT id FROM subagent_groups WHERE phase IN ('proposed', 'running')").all()) {
    store.change(String(id), (group) => {
      if (group.phase === "proposed") { group.phase = "withdrawn"; return true; }
      for (const task of group.tasks) if (!ended(task)) endTask(task, now, "failed", { outcome: "interrupted", text: "Not resumed after workspace restore." });
      settleGroup(group, now);
      return true;
    });
  }
  // The changed files are in no backup.
  for (const id of store.keptIds()) store.change(id, (group) => { for (const { changes } of group.tasks) if (changes?.state === "kept") changes.state = "gone"; return true; });
  // Left are rows this version cannot read. A later one might: a phase that is not the one in the JSON stops it there too.
  db.exec("UPDATE subagent_groups SET phase = 'withdrawn' WHERE phase NOT IN ('withdrawn', 'done', 'delivered')");
}
