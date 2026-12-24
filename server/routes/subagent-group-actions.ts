import { z } from "zod";

import { SUBAGENT_WORDS_MAX, type SubagentGroupChangesView, type SubagentGroupFollowUpAnswer, type SubagentGroupView } from "../../shared/subagent-group.ts";
import { placePath } from "../app-settings/places.ts";
import type { GroupDecision } from "../host/subagent-group-changes.ts";
import type { GroupFollowUp, GroupMessage } from "../host/subagent-group-words.ts";
import type { GroupApproval, GroupStop, ProposeResult, SubagentGroupsHost } from "../host/subagent-groups-host.ts";
import { shownPhase } from "../host/subagent-group-line.ts";
import { bearerToken, type RequestAuth } from "../request-auth.ts";
import { groupProblemText } from "../subagent-groups/problem-text.ts";
import { plainLines } from "../subagent-groups/proposal.ts";
import type { SubagentGroup } from "../subagent-groups/store.ts";
import { PASS, type RouteHandler } from "./table.ts";

const approvalSchema = z.object({ digest: z.string().min(1).max(200) }).strict();
const changesSchema = z.object({ taskId: z.string().min(1).max(100) }).strict();
const stopSchema = z.object({ taskId: z.string().min(1).max(100).optional() }).strict();
const words = (max: number) => z.string().max(max).transform(plainLines).pipe(z.string().min(1));
const messageSchema = z.object({ taskId: z.string().min(1).max(100), text: words(SUBAGENT_WORDS_MAX.message) }).strict();
/** Security invariant: nothing here can name a model, an account, a path, a level or a time. Those are the approved ones. */
const followUpSchema = z.object({ taskId: z.string().min(1).max(100), text: words(SUBAGENT_WORDS_MAX.followUp), access: z.enum(["none", "read", "write"]).optional() }).strict();

const REFUSED: Record<Exclude<Extract<GroupApproval | GroupStop | GroupMessage | GroupFollowUp | GroupDecision, { ok: false }>["reason"], "unknown">, [status: number, error: string]> = {
  not_yours: [403, "Only the person whose chat this is can approve these helper tasks."],
  unreadable: [409, "This version of Seira can't read this group of helper tasks."],
  plan_changed: [409, "This is not the plan that waits for your approval. Look at it again."],
  withdrawn: [409, "This proposal was withdrawn, so nothing can start."],
  held: [409, "Nothing can start now. Try again later."],
  provider_changed: [409, "An AI provider now uses another account or address than in this plan. Ask the bot to propose it again."],
  over: [409, "There is nothing left to stop."],
  ended: [409, "That task has ended, so your message was not sent."],
  not_ready: [409, "That task has not started to work yet. Try again in a moment."],
  takes_none: [409, "The AI provider of that task takes no messages while it works."],
  not_taken: [409, "The AI provider did not take your message. Try again in a moment."],
  unsure: [409, "It is not known whether that task got your message. Look at its result before you send it again."],
  changed: [409, "Your message was not sent, because the task may no longer go on as you approved it."],
  spend_cap: [409, "A spending limit is reached or could not be checked, so your message was not sent."],
  too_many: [409, "That task has as many messages as it can take."],
  not_done: [409, "Only a task that is done can be followed up."],
  more_access: [409, "A follow-up can't get more file access than you approved for the task."],
  plan_waits: [409, "Another plan waits for your approval in this chat. Decide on it first."],
  not_here: [409, "New helper tasks can't be planned in this chat now."],
  not_possible: [409, "The model or the file access of that task can't be used now."],
  running: [409, "Helper tasks still run. Decide on the changes once all of them are over."],
  no_changes: [409, "These changes are not kept any more."],
  no_writes: [409, "Files can't be changed from this chat now."],
  folder_changed: [409, "This chat works in another folder now, so nothing was changed."],
  conflict: [409, "These files changed in the folder since the copy was made, so nothing was changed."],
  partly: [500, "The changes could not be brought in or discarded, because these files could not be put back as they were. Seira keeps the earlier versions."],
  failed: [500, "The changes could not be brought in. They are still kept."],
};
const NOT_YOURS_TO_WRITE = "Only the person who approved these helper tasks can write to them.";
const NOT_YOURS_TO_DECIDE = "Only the person who approved these helper tasks can bring in or discard their changes.";
const NOT_YOURS_TO_STOP = "Only the person who approved these helper tasks, or an admin, can stop them.";

/** `takes`: whether the AI provider of a task takes a message while it works. */
export function groupView(group: SubagentGroup, may: SubagentGroupView["may"], takes: SubagentGroupsHost["takes"], changes: ReadonlyMap<string, SubagentGroupChangesView> = new Map()): SubagentGroupView {
  const { id, chat, digest, limits, createdAt, approvedAt, deadlineAt, finishedAt } = group;
  return {
    id, ...chat, phase: shownPhase(group), digest, limits, createdAt,
    ...(approvedAt === undefined ? {} : { approvedAt }), ...(deadlineAt === undefined ? {} : { deadlineAt }), ...(finishedAt === undefined ? {} : { finishedAt }),
    tasks: group.tasks.map(({ plan, status, outcome, skippedFor, text, messages }) => ({
      id: plan.id, title: plan.title, instructions: plan.instructions, job: plan.job, access: plan.access, writes: plan.writes, after: plan.after,
      selection: plan.selection, approvalMode: plan.approvalMode,
      skipped: plan.skipped.map(({ choice, reason }) => ({ ...(choice.provider === undefined ? {} : { provider: choice.provider }), model: choice.model, reason })),
      status, ...(outcome === undefined ? {} : { outcome }), ...(skippedFor === undefined ? {} : { skippedFor }), ...(text === undefined ? {} : { text }),
      ...(status === "running" ? { takesMessages: takes(plan) } : {}), ...(messages?.length ? { messages: messages.map((one) => one.text) } : {}), ...(plan.follows ? { earlier: plan.follows.earlier } : {}), ...(changes.has(plan.id) ? { changes: changes.get(plan.id)! } : {}),
    })),
    may,
  };
}

export interface SubagentGroupActionDeps {
  groups: Pick<SubagentGroupsHost, "get" | "may" | "approve" | "stopGroup" | "message" | "followUp" | "takes" | "changes" | "decide">;
  /** The chat of a group, also of one that cannot be read. */
  threadOf(id: string): string | undefined;
  /** Whether this person may see the chat this group belongs to. False once the chat is gone. */
  sees(auth: RequestAuth, threadId: string): boolean;
}

/** GET /api/subagent-groups/:id, and POST its `approve`, `stop`, `message`, `follow-up`, `bring` and `discard`. Security invariant: who may do each is asked of the
 * host with the request itself, so no script's token or local service gets past it, and the token of a bot's turn is refused here. */
export function createSubagentGroupActionRoutes({ groups, threadOf, sees }: SubagentGroupActionDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = /^\/api\/subagent-groups\/([\da-f-]{36})(?:\/(approve|stop|message|follow-up|bring|discard))?$/.exec(path);
    if (!match) return PASS;
    const id = match[1]!, action = match[2] as "approve" | "stop" | "message" | "follow-up" | "bring" | "discard" | undefined;
    const gone = () => json(res, 404, { error: "Those helper tasks are gone." });
    const hidden = () => { const threadId = threadOf(id); return threadId === undefined || !sees(auth, threadId); };
    if (hidden()) return gone();
    if (method !== (action ? "POST" : "GET")) return json(res, 405, { error: "method not allowed" });
    const answer = (status = 200, more: Pick<SubagentGroupFollowUpAnswer, "followUp"> | object = {}) => {
      const group = groups.get(id);
      if (!group) return gone();
      return group === "unreadable" ? json(res, REFUSED.unreadable[0], { error: REFUSED.unreadable[1], reason: "unreadable" }) : json(res, status, { ...groupView(group, groups.may(group, auth), groups.takes, groups.changes(group)), ...more });
    };
    if (!action) return answer();
    // On loopback only a program sends a token, and the ones that hold one are the bots' tools.
    if (auth.kind === "loopback" && bearerToken(req.headers.authorization) !== undefined) return json(res, 403, { error: "Only a person can do this, in Seira.", reason: "not_yours" });
    const body = await readBody(req);
    let result: GroupApproval | GroupStop | GroupMessage | GroupFollowUp | GroupDecision;
    if (action === "approve") {
      const parsed = approvalSchema.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "send { digest } of the plan that is approved" });
      result = await groups.approve(id, parsed.data.digest, auth);
    } else if (action === "message") {
      const parsed = messageSchema.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: `send { taskId, text } with up to ${SUBAGENT_WORDS_MAX.message} characters` });
      result = await groups.message(id, parsed.data.taskId, parsed.data.text, auth);
    } else if (action === "follow-up") {
      const parsed = followUpSchema.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: `send { taskId, text } with up to ${SUBAGENT_WORDS_MAX.followUp} characters, and { access } for less file access. A follow-up keeps the model, the account, the files, the level and the time of its task` });
      result = await groups.followUp(id, parsed.data, auth);
    } else if (action === "bring" || action === "discard") {
      const parsed = changesSchema.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "send { taskId } of the task whose changes are meant" });
      result = await groups.decide(id, parsed.data.taskId, action, auth);
    } else {
      const parsed = stopSchema.safeParse(body ?? {});
      if (!parsed.success) return json(res, 400, { error: "send { taskId } to stop one task, or {} to stop them all" });
      result = groups.stopGroup(id, auth, parsed.data.taskId);
    }
    if (result.ok) return "groupId" in result ? answer(201, { followUp: { groupId: result.groupId, messageId: result.messageId } }) : answer();
    // They may have lost the chat while the body or a provider's answer arrived.
    if (result.reason === "unknown" || hidden()) return gone();
    const [status, error] = REFUSED[result.reason];
    return json(res, status, { error: result.reason !== "not_yours" || action === "approve" ? error : action === "stop" ? NOT_YOURS_TO_STOP : action === "bring" || action === "discard" ? NOT_YOURS_TO_DECIDE : NOT_YOURS_TO_WRITE, reason: result.reason, ...("tasks" in result ? { tasks: result.tasks } : {}), ...("problem" in result ? { problem: result.problem } : {}), ...("files" in result ? { files: result.files } : {}) });
  };
}

export const GROUP_REFUSAL = {
  off: "Groups of helper tasks are not turned on here. Do the work in this chat.",
  room: "A group of helper tasks is proposed in a bot's own chat, not a room. Do the work here.",
  outside: "This chat holds work from outside, or runs without a person, so it can't propose helper tasks. Do the work here.",
  helper: "Only a person's own request can lead to a group of helper tasks, and this turn works on a teammate's hand-off or on a thread you opened yourself. Do the work here. Do not retry.",
} as const;

/** Why this turn may not propose a group, or null when it may. A task of a group is no chat of a bot, so it has no `owner`. */
export function groupProposalRefusal(input: { on: boolean; owner: { group?: unknown } | null | undefined; outside: boolean; helper: boolean }): string | null {
  if (!input.on) return GROUP_REFUSAL.off;
  if (!input.owner) return "source conversation does not belong to sender";
  if (input.owner.group) return GROUP_REFUSAL.room;
  if (input.outside) return GROUP_REFUSAL.outside;
  return input.helper ? GROUP_REFUSAL.helper : null;
}

/** What the bot does when the person has not allowed a model: it shows them the setting, and never picks another model. */
export const allowModelsHint = () => `The person chooses the models that helper tasks may use in ${placePath("helper-models")}. Call app_settings with action show_place and place helper-models to give them a button to it, say in one line which model it is about, and end your turn. Propose again only after they answer.`;

export interface GroupProposalDeps {
  /** Throws once the turn that calls has ended. */
  requireActive(): void;
  refusal(): string | null;
  propose(proposal: unknown, asking: () => boolean): Promise<ProposeResult>;
  readBody(): Promise<unknown>;
}

/** The propose_helpers tool: it stores a proposal and shows it. Nothing here approves one. */
export function createGroupProposalRoutes(deps: GroupProposalDeps): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (path !== "/api/internal/subagent-groups") return PASS;
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    deps.requireActive();
    const refused = deps.refusal();
    if (refused) return json(res, 403, { error: refused });
    const asking = () => { try { deps.requireActive(); } catch { return false; } return deps.refusal() === null; };
    const result = await deps.propose(await deps.readBody(), asking);
    if (result.ok) return json(res, 201, { id: result.group.id, tasks: result.group.tasks.map(({ plan: { id, title, selection } }) => ({ id, title, instanceId: selection.instanceId, model: selection.model })) });
    deps.requireActive();
    if (result.reason === "problems") {
      const notAllowed = result.problems.some((problem) => problem.code === "no_model" && problem.refused.some(({ reason }) => reason === "not_approved"));
      return json(res, 400, { error: [...result.problems.map(groupProblemText), ...(notAllowed ? [allowModelsHint()] : [])].join("\n") });
    }
    if (result.reason === "waiting") return json(res, 409, { error: "The helper tasks you proposed already wait for the person's approval. End your turn. You can propose others once the person asks for a change." });
    return json(res, result.reason === "held" ? 409 : 403, { error: result.reason === "held" ? "Nothing can be proposed now, because this server is on hold. Tell the person." : deps.refusal() ?? "Helper tasks can't be proposed in this chat now. Do the work here." });
  };
}
