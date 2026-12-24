import { z } from "zod";

import { APPROVAL_MODES } from "../../shared/approval-mode.ts";
import { SUBAGENT_WORDS_MAX } from "../../shared/subagent-group.ts";
import { EFFORT_LEVELS } from "../../shared/wire.ts";
import { isModelVariant } from "../contracts.ts";
import { blockedPath, trimSlash } from "./change-paths.ts";

export const MAX_GROUP_TASKS = 5;
const INSTRUCTIONS_MAX = SUBAGENT_WORDS_MAX.followUp;
const MAX_MODEL_CHOICES = 5;
const MAX_WRITE_PATHS = 20;

export type SubagentAccess = "none" | "read" | "write";

/** What each job may do with files, its default first. The job never names a model, and a model never changes the job. */
export const SUBAGENT_JOBS = {
  research: ["none", "read"],
  review: ["read", "none"],
  write: ["write"],
} as const satisfies Record<string, readonly SubagentAccess[]>;
export type SubagentJob = keyof typeof SUBAGENT_JOBS;

const JOBS = ["research", "review", "write"] as const satisfies readonly SubagentJob[];

/** Line breaks, lone surrogates, and characters that show as nothing or turn the text around. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
/** Security invariant: a person approves the group by these names, so none may reorder, break or leave empty the line it is
 * shown on. The joiner and the variation selector that emoji use are kept. */
const isShownText = (text: string) => !UNSEEN.test(text.replace(/\u200d|\ufe0f/g, "")) && /[\p{L}\p{N}\p{P}\p{S}]/u.test(text);
/** As above, for a text of several lines: the person approves all of it, so all of it has to show. */
export const isShownLines = (text: string) => !UNSEEN.test(text.replace(/\r?\n|\t|\u200d|\ufe0f/g, ""));
/** What a person wrote, without the characters that `isShownLines` refuses: pasted text often has some that they never saw. */
export const plainLines = (text: string): string => [...text.replace(/\r\n?/g, "\n")].filter((one) => isShownLines(one)).join("").trim();
const shownText = (max: number) => z.string().trim().max(max).refine(isShownText, "must be one line of plain text");

const modelChoiceSchema = z.object({
  /** An instance id, or else a provider's shown name. Without it, exactly one provider must offer the model. */
  provider: shownText(200).optional(),
  model: shownText(500),
  effort: z.enum(EFFORT_LEVELS).optional(),
  variant: z.string().refine((variant) => isModelVariant(variant) && isShownText(variant), "invalid model variant").optional(),
}).strict().refine((choice) => choice.variant === undefined || choice.effort === undefined,
  "choose either a model variant or an effort level");
export type ModelChoice = z.infer<typeof modelChoiceSchema>;

const taskIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);

export const taskSchema = z.object({
  id: taskIdSchema,
  title: shownText(120),
  instructions: z.string().trim().min(1).max(INSTRUCTIONS_MAX).refine(isShownLines, "must be plain text without hidden characters"),
  job: z.enum(JOBS),
  access: z.enum(["none", "read", "write"]).optional(),
  /** Files and folders relative to the workspace, "." for all of it. Names, not patterns. A new folder's
   * name ends in "/": without it, a name that does not exist yet is a new file. */
  writes: z.array(z.string().min(1).max(500)).max(MAX_WRITE_PATHS).optional(),
  after: z.array(taskIdSchema).max(MAX_GROUP_TASKS).optional(),
  /** Tried in this order. One choice is an explicit one: nothing stands in for it. */
  models: z.array(modelChoiceSchema).min(1).max(MAX_MODEL_CHOICES),
  approvalMode: z.enum(APPROVAL_MODES).optional(),
}).strict();

const proposalSchema = z.object({ tasks: z.array(taskSchema).min(1).max(MAX_GROUP_TASKS) }).strict();

export type SubagentTask = Omit<z.infer<typeof taskSchema>, "access" | "writes" | "after"> & {
  access: SubagentAccess;
  writes: string[];
  after: string[];
};

type OrderedTask = Pick<SubagentTask, "id" | "job" | "access" | "writes" | "after">;

export type ProposalProblem =
  | { code: "invalid"; path: string; detail: string }
  | { code: "duplicate_task"; taskId: string }
  | { code: "unknown_prerequisite"; taskId: string; prerequisite: string }
  | { code: "cycle"; taskIds: string[] }
  | { code: "access_not_in_job"; taskId: string; job: SubagentJob; access: SubagentAccess }
  | { code: "writes_without_access"; taskId: string }
  | { code: "writes_missing"; taskId: string }
  | { code: "invalid_write_path"; taskId: string; path: string }
  | { code: "blocked_write_path"; taskId: string; path: string }
  | { code: "overlapping_writes"; taskIds: [string, string]; paths: [string, string] };

/** The path's segments as every file system Seira runs on would compare them, or null for a path that is not a plain
 * name inside the workspace. Security invariant: a name that an OS resolves to another one is refused, never compared:
 * Windows drops a trailing dot or space, reads "a:b" as a stream, "GIT~1" as a short name and "NUL.txt" as a device, macOS
 * HFS+ and ext4 with casefold ignore unseen characters, and Node writes every lone surrogate as U+FFFD. `.git` is refused because Git runs programs named in it. */
export function writeSegments(path: string): string[] | null {
  if (path === ".") return [];
  const segments = path.replace(/\/$/, "").split("/");
  const plain = segments.every((segment) => segment !== "" && !/[\\:*?"<>|]|~\d|[. ]$|^\s/.test(segment) && !UNSEEN.test(segment));
  if (!plain) return null;
  const folded = segments.map((segment) => segment.normalize("NFKC").toLowerCase().toUpperCase().normalize("NFKC"));
  return folded.includes(".GIT") || folded.some((segment) => /[\\/:]|^\.{1,2}$|^(CON|PRN|AUX|NUL|COM\d|LPT\d)(\.|$)/.test(segment)) ? null : folded;
}

const contains = (outer: readonly string[], inner: readonly string[]) => outer.every((segment, index) => inner[index] === segment);

function writeProblems(tasks: readonly OrderedTask[]): ProposalProblem[] {
  const problems: ProposalProblem[] = [];
  const claimed: Array<{ taskId: string; path: string; segments: string[] }> = [];
  for (const task of tasks) {
    if (task.access !== "write") {
      if (task.writes.length) problems.push({ code: "writes_without_access", taskId: task.id });
      continue;
    }
    if (!task.writes.length) problems.push({ code: "writes_missing", taskId: task.id });
    for (const path of task.writes) {
      const segments = writeSegments(path);
      if (!segments) { problems.push({ code: "invalid_write_path", taskId: task.id, path }); continue; }
      const other = claimed.find((claim) => claim.taskId !== task.id && (contains(claim.segments, segments) || contains(segments, claim.segments)));
      if (other) problems.push({ code: "overlapping_writes", taskIds: [other.taskId, task.id], paths: [other.path, path] });
      claimed.push({ taskId: task.id, path, segments });
    }
  }
  return problems;
}

function orderProblems(tasks: readonly OrderedTask[]): ProposalProblem[] {
  const problems: ProposalProblem[] = [];
  const ids = new Set<string>();
  for (const { id } of tasks) {
    if (ids.has(id)) problems.push({ code: "duplicate_task", taskId: id });
    ids.add(id);
  }
  for (const task of tasks) {
    for (const prerequisite of task.after) {
      if (!ids.has(prerequisite)) problems.push({ code: "unknown_prerequisite", taskId: task.id, prerequisite });
    }
  }
  if (problems.length) return problems;
  const reaches = (from: string, target: string, seen = new Set<string>()): boolean =>
    tasks.find((task) => task.id === from)!.after.some((next) => {
      if (next === target) return true;
      if (seen.has(next)) return false;
      seen.add(next);
      return reaches(next, target, seen);
    });
  const looped = tasks.filter((task) => reaches(task.id, task.id)).map((task) => task.id);
  return looped.length ? [{ code: "cycle", taskIds: looped }] : [];
}

/** What is wrong with the tasks as a group, once each has the right shape. */
export function groupProblems(tasks: readonly OrderedTask[]): ProposalProblem[] {
  const problems: ProposalProblem[] = tasks.flatMap((task) => {
    const allowed: readonly SubagentAccess[] = SUBAGENT_JOBS[task.job];
    return allowed.includes(task.access) ? [] : [{ code: "access_not_in_job" as const, taskId: task.id, job: task.job, access: task.access }];
  });
  return [...problems, ...orderProblems(tasks), ...writeProblems(tasks)];
}

export type ProposalResult = { ok: true; tasks: SubagentTask[] } | { ok: false; problems: ProposalProblem[] };

/** Checks a proposed group without looking at any provider. `raw` comes from a bot, so nothing in it grants anything. The
 * paths are compared by name: keeping a writer inside them, links included, is for whoever runs it. */
export function checkProposal(raw: unknown): ProposalResult {
  const parsed = proposalSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, problems: parsed.error.issues.map((issue) => ({ code: "invalid", path: issue.path.join("."), detail: issue.message })) };
  }
  const tasks = parsed.data.tasks.map((task): SubagentTask => ({
    ...task,
    access: task.access ?? SUBAGENT_JOBS[task.job][0],
    writes: [...new Set(task.writes)],
    after: [...new Set(task.after)],
  }));
  const never = tasks.flatMap(({ id, writes }) => writes.flatMap((path) => (writeSegments(path)?.length && blockedPath(trimSlash(path)) !== null ? [{ code: "blocked_write_path" as const, taskId: id, path }] : [])));
  const problems = [...groupProblems(tasks), ...never];
  return problems.length ? { ok: false, problems } : { ok: true, tasks };
}
