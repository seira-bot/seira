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
  subagentGroup?: { id: string; phase: SubagentGroupPhase; tasks: SubagentGroupCounts; /** The message with the results, once it is in the chat. */ reportId?: string };
  /** On the message with the results: the id of its group. */
  subagentGroupReport?: string;
}

/** The most characters of a message to a running task, and of a follow-up. */
export const SUBAGENT_WORDS_MAX = { message: 4_000, followUp: 12_000 } as const;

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
  may: { approve: boolean; stop: boolean; /** Write to a task that runs. */ message?: boolean; /** Ask for a follow-up on a completed task. */ followUp?: boolean };
}

/** POST /api/subagent-groups/<id>/follow-up: the group that was followed up, and the new one that waits for an approval. */
export interface SubagentGroupFollowUpAnswer extends SubagentGroupView {
  followUp: { groupId: string; /** Its line in the chat. */ messageId: string };
}
