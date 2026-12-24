/** A group of helper tasks that a bot proposed and a person approves or stops. Its line in the chat carries counts only;
 * the plan comes from GET /api/subagent-groups/<id>. */
import type { ApprovalMode } from "./approval-mode.ts";
import type { ModelSelection } from "./wire.ts";

/** `done`: every task ended. `withdrawn`: it was never approved, and cannot be any more. */
export type SubagentGroupPhase = "proposed" | "withdrawn" | "running" | "done";
export type SubagentGroupTaskStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "skipped";

export interface SubagentGroupCounts { total: number; queued: number; running: number; completed: number }

/** On the bot's line that shows a group. The server writes the line again at each change of the group, which every open
 * chat gets as a changed message. The line's `text` says the same for a client that draws no card. */
export interface SubagentGroupField {
  subagentGroup?: { id: string; phase: SubagentGroupPhase; tasks: SubagentGroupCounts; /** Tasks whose file changes wait for the person. */ kept?: number; /** The message with the results, once it is in the chat. */ reportId?: string };
  /** On the message with the results: the id of its group. */
  subagentGroupReport?: string;
}

/** The most characters of a message to a running task, and of a follow-up. */
export const SUBAGENT_WORDS_MAX = { message: 4_000, followUp: 12_000 } as const;
/** `kept`: they wait for the person. `gone`: nobody decided in time. `not_kept`: there were too many of them. `no_room`:
 * other changes that wait took all the room. `ignored`: git ignores all that the task made.
 * `undoing`: nobody can decide any more, and what a cut try replaced is not put back yet. */
export type SubagentGroupChangesState = "kept" | "brought" | "discarded" | "gone" | "not_kept" | "no_room" | "ignored" | "undoing";

/** How many files, and the paths of the first of them. */
export interface SubagentGroupNamedFiles { files: number; paths: string[] }

/** The files that a task changed in its copy of the chat's folder. */
export interface SubagentGroupChangesView {
  state: SubagentGroupChangesState;
  /** How many files it changed. */
  files: number;
  /** Files and folders that git ignores, and that were left out. */
  ignored?: number;
  /** Once the changes are in the folder: the files that were not brought in. */
  skipped?: SubagentGroupNamedFiles;
  /** Files that a try to bring the changes in replaced, and that were not put back as they were. */
  left?: SubagentGroupNamedFiles;
  /** While they are kept: a try was cut, so some of the changes may be in the folder. */
  cut?: true;
  /** While they are kept. A path with `blocked` is never written: a link, a file of git, a place where an AI engine finds
   * programs and instructions, a name that is not safe on every computer, or a file and a folder that took each other's
   * place. `runs`: the task made it a program. */
  list?: Array<{ path: string; change: "added" | "changed" | "removed"; blocked?: "link" | "git" | "engine" | "name" | "replaced"; runs?: true }>;
  /** When they are removed, once every task ended. */
  until?: number;
}

export interface SubagentGroupTaskView {
  id: string;
  title: string;
  instructions: string;
  job: "research" | "review" | "write";
  access: "none" | "read" | "write";
  /** Files and folders it may change, relative to the chat's folder. */
  writes: string[];
  /** Tasks that must be completed before it starts. */
  after: string[];
  selection: ModelSelection;
  approvalMode: ApprovalMode;
  /** The bot's earlier choices of a model, and why each cannot be used. */
  skipped: Array<{ provider?: string; model: string; reason: string }>;
  status: SubagentGroupTaskStatus;
  outcome?: string;
  /** The task it waited for that did not complete. */
  skippedFor?: string;
  /** Its result, or why it failed. */
  text?: string;
  /** While it runs: whether its AI provider takes a message of the person now. */
  takesMessages?: boolean;
  /** What the person wrote to it while it ran, oldest first. */
  messages?: string[];
  /** Of a follow-up: what the earlier tasks were asked and answered, oldest first. The helper gets it with the instructions. */
  earlier?: Array<{ instructions: string; messages: string[]; result: string }>;
  /** For a completed task that changed files. */
  changes?: SubagentGroupChangesView;
}

/** GET /api/subagent-groups/<id>. */
export interface SubagentGroupView {
  id: string;
  botId: string;
  threadId: string;
  phase: SubagentGroupPhase;
  /** An approval sends this back, so it covers exactly the plan that was shown. */
  digest: string;
  /** Tasks at once, and how long one task and the whole group may take. */
  limits: { group: number; taskMs: number; groupMs: number };
  createdAt: number;
  approvedAt?: number;
  deadlineAt?: number;
  finishedAt?: number;
  tasks: SubagentGroupTaskView[];
  /** What the person who asks may do now. */
  may: { approve: boolean; stop: boolean; /** Write to a task that runs. */ message?: boolean; /** Ask for a follow-up on a completed task. */ followUp?: boolean; /** Bring the kept changes of a task into the folder, or discard them. */ changes?: boolean };
}

/** POST /api/subagent-groups/<id>/follow-up: the group that was followed up, and the new one that waits for an approval. */
export interface SubagentGroupFollowUpAnswer extends SubagentGroupView {
  followUp: { groupId: string; /** Its line in the chat. */ messageId: string };
}
