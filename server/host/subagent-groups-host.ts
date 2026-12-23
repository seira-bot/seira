// The server's one scheduler of subagent groups: its timer, where a result lands, and what ends a group from outside it.
import type { Command } from "../commands.ts";
import type { ProviderInstance } from "../contracts.ts";
import { createHandoffTicks } from "../handoff-ticks.ts";
import type { RequestAuth } from "../request-auth.ts";
import { serverLine } from "../server-lines.ts";
import type { BotRecord, Store, StoreChange } from "../store.ts";
import { createTaskRunner, removeTaskLogs, type TaskRunnerOptions } from "../subagent-groups/run-task.ts";
import { createGroupScheduler, type GroupLimits, type GroupResult, type GroupRunner, type GroupScheduler, type TaskReport, type ApproveResult } from "../subagent-groups/scheduler.ts";
import type { TaskSpending } from "../subagent-groups/spending.ts";
import type { GroupGrants } from "../subagent-groups/grants.ts";
import { authorityProblem, planGroup, type GroupAuthority, type GroupProblem, type SubagentEngine } from "../subagent-groups/plan.ts";
import type { GroupStore, SubagentGroup } from "../subagent-groups/store.ts";
import type { GroupWorkspaces } from "../subagent-groups/workspaces.ts";
import { createGroupNotice, type GroupNoticeDeps } from "./subagent-group-notice.ts";

export interface SubagentGroupsHostDeps {
  groups: GroupStore;
  store: Pick<Store, "bot" | "botByThread" | "taskByThread" | "appendMessage">;
  /** Called with each change of the chats and bots. */
  onChange(listener: (change: StoreChange) => void): unknown;
  registry: { get(instanceId: string): ProviderInstance | null };
  /** The AI providers as they are now. */
  engines(): Promise<readonly SubagentEngine[]>;
  /** What this person may do in the group's chat now, apart from the models they allow. Null when the chat or its bot is
   * gone, or they may no longer use it. */
  standing(chat: SubagentGroup["chat"], person: string): Omit<GroupAuthority, "models"> | null;
  /** Whether this key still stands for someone who may come here. */
  known(person: string): boolean;
  /** Whom the keys stand for now. A change ends the running groups, and everyone chooses again. */
  keysOf(): string;
  /** The key of the person whose models a proposal in this chat is checked with. */
  proposer(threadId: string): string;
  folder: TaskRunnerOptions["folder"];
  workspaces: GroupWorkspaces;
  spending: TaskSpending;
  notice: GroupNoticeDeps;
  held(): boolean;
  /** Whether the person paused this bot: no group of it starts then. */
  paused(botId: string): boolean;
  /** The key of the person this request comes from when the group's chat is their own, else null. */
  approver(auth: RequestAuth, group: Pick<SubagentGroup, "id" | "chat">): string | null;
  language(threadId: string): string | undefined;
  /** Replaces the runner of tasks, for a test. */
  run?: GroupRunner["run"];
  limits?: Partial<GroupLimits>;
  now?: () => number;
  log?: (line: string) => void;
}

export type ProposeResult = { ok: true; group: SubagentGroup } | { ok: false; reason: "held" | "not_here" } | { ok: false; reason: "problems"; problems: GroupProblem[] };

export interface SubagentGroupsHost extends Pick<GroupScheduler, "cancel" | "get" | "working" | "approversIn" | "open" | "cut" | "endAll"> {
  /** Checks a proposal and stores its plan for the person to look at. Starts nothing. */
  propose(chat: SubagentGroup["chat"], proposal: unknown): Promise<ProposeResult>;
  /** What each person allows. A model that is taken back ends the tasks that use it. */
  grants: Pick<GroupGrants, "get" | "set">;
  /** Looks soon at who may still come here, what they may do in a chat, and its level: ends what the running groups may no
   * longer do, and forgets what people who left allowed. Never throws, so a sign-out can call it. */
  review(): void;
  /** Starts the group whose plan has this digest for the person who sent the request. "not_yours": the chat is not theirs. */
  approve(id: string, digest: string, auth: RequestAuth): ApproveResult | { ok: false; reason: "not_yours" };
  /** What the person's Stop does: it ends the running groups whose approver they may stop, or all of them without `may`.
   * A proposal runs nothing, so it stays for the person to decide on. Returns whether that ended any. */
  stopChat(threadId: string, may?: (approver: string) => boolean): boolean;
  stopBot(botId: string): void;
  /** This person is no longer here: ends the running groups that they approved, and forgets what they allowed. */
  approverLeft(person: string): void;
  /** Ends the tasks that run on these AI providers, or would. */
  stopInstances(instanceIds: readonly string[]): void;
  /** Starts the timer. Its first tick picks up what the last run of the server left. */
  start(): void;
  stop(): void;
  /** Before the engines stop: what their end fails is then taken for cut, not for failed. */
  close(): void;
}

export function createSubagentGroupsHost(deps: SubagentGroupsHostDeps): SubagentGroupsHost {
  const { store, workspaces } = deps;
  const notice = createGroupNotice(deps.notice);
  let started = false;
  // Chats are deleted while the server still boots: what a group does about that waits for the start.
  const held = () => !started || deps.held();
  const ticks = createHandoffTicks();

  function reasonOf({ status, outcome, skippedFor, text }: TaskReport, titles: ReadonlyMap<string, string>, language: string | undefined): string {
    if (status === "skipped") return serverLine(language, "server.subagentGroup.skipped", { task: titles.get(skippedFor ?? "") ?? skippedFor ?? "" });
    if (status === "cancelled") return serverLine(language, "server.subagentGroup.stopped");
    if (outcome === "expired") return serverLine(language, "server.subagentGroup.expired");
    if (outcome === "interrupted") return serverLine(language, "server.subagentGroup.interrupted");
    return serverLine(language, "server.subagentGroup.failed", { reason: text ?? "" });
  }

  function resultText({ tasks }: GroupResult, language: string | undefined): string {
    const titles = new Map(tasks.map(({ id, title }) => [id, title]));
    const done = tasks.filter(({ status }) => status === "completed").length;
    return [
      serverLine(language, "server.subagentGroup.result", { done, total: tasks.length }),
      ...tasks.map((task) => task.status === "completed" ? `**${task.title}**\n\n${task.text ?? ""}` : `**${task.title}**: ${reasonOf(task, titles, language)}`),
    ].join("\n\n");
  }

  /** The message and the note of its id are written in one transaction: a second call with the id writes nothing. */
  function say(bot: BotRecord, threadId: string, text: string, once: Command): void {
    store.appendMessage(threadId, { role: "bot", kind: "text", text, from: { botId: bot.id, name: bot.name, color: bot.color } }, once);
  }

  const { grants } = deps.groups;
  function authority(chat: SubagentGroup["chat"], person: string): GroupAuthority | null {
    const standing = grants.madeFor() === deps.keysOf() ? deps.standing(chat, person) : null;
    return standing && { ...standing, models: grants.get(person) };
  }
  /** Security invariant: what the person allows is read after the providers, which can take seconds to answer. */
  async function current(chat: SubagentGroup["chat"], person: string) {
    const engines = await deps.engines(), now = deps.paused(chat.botId) ? null : authority(chat, person);
    return now && { engines, authority: now };
  }

  const { run } = deps.run ? { run: deps.run } : createTaskRunner({ registry: deps.registry, current, folder: deps.folder, workspaces, spending: deps.spending, ...(deps.log ? { log: deps.log } : {}) });
  const scheduler = createGroupScheduler({
    store: deps.groups, held,
    ...(deps.limits ? { limits: deps.limits } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.log ? { log: deps.log } : {}),
    runner: {
      run,
      async deliver(result) {
        const { botId, threadId } = result.chat;
        const bot = store.bot(botId);
        // A chat that was deleted, or is in the Trash, gets nothing, and the group is done with.
        if (!bot || !store.taskByThread(botId, threadId)) return;
        const text = resultText(result, deps.language(threadId));
        say(bot, threadId, text, { kind: "subagent-group.result", key: result.deliveryId });
        notice(result, bot, text);
      },
      async unreadable(groupId, threadId) {
        const bot = store.botByThread(threadId, true);
        if (!bot) return "gone";
        say(bot, threadId, serverLine(deps.language(threadId), "server.subagentGroup.unreadable"), { kind: "subagent-group.unreadable", key: groupId });
        return "told";
      },
      clean: (keep) => workspaces.removeOthers(keep),
    },
  });

  /** Security invariant: a choice counts only for the person who made it. */
  function settlePeople(): void {
    const keysOf = deps.keysOf();
    if (grants.madeFor() !== keysOf) {
      scheduler.cancelGroups(({ phase }) => phase === "running");
      grants.clear();
      grants.noteMadeFor(keysOf);
    }
    for (const person of grants.people()) if (!deps.known(person)) grants.forget(person);
  }
  const notChecked = (what: string, error: unknown) => (deps.log ?? console.error)(`subagent groups: ${what} was not checked: ${String(error)}`);
  function review(): void {
    if (!started) return;
    try { settlePeople(); } catch (error) { notChecked("who may still come here", error); }
    // A group that cannot be checked runs on, and the others are checked all the same.
    const now = new Map<string, GroupAuthority | null | "unknown">();
    const of = ({ id, chat, approvedBy }: SubagentGroup) => {
      let allowed = now.get(id);
      if (allowed === undefined) {
        try { allowed = approvedBy === undefined ? null : authority(chat, approvedBy); } catch (error) { allowed = "unknown"; notChecked(`what group ${id} may do`, error); }
        now.set(id, allowed);
      }
      return allowed;
    };
    try {
      scheduler.cancelGroups((group) => group.phase === "running" && of(group) === null);
      scheduler.cancelTasks((task, group) => { const allowed = of(group); return allowed !== "unknown" && (allowed === null || authorityProblem(task, allowed) !== null); });
    } catch (error) { notChecked("what the running groups may do", error); }
  }
  let reviewing = false;
  /** Once after a run of changes, when the last of them is complete. */
  function reviewSoon(): void {
    if (reviewing || !started) return;
    reviewing = true;
    queueMicrotask(() => { reviewing = false; review(); });
  }

  deps.onChange((change) => {
    if (change.type === "bot") reviewSoon();
    if (change.type === "bot.deleted") scheduler.cancelGroups(({ chat }) => chat.botId === change.botId, { gone: true });
    else if (change.type === "thread.deleted" || change.type === "thread.trashed") scheduler.cancelGroups(({ chat }) => chat.threadId === change.threadId, { gone: true });
  });

  return {
    async propose(chat, proposal) {
      settlePeople();
      const now = await current(chat, deps.proposer(chat.threadId));
      if (held()) return { ok: false, reason: "held" };
      if (!now) return { ok: false, reason: "not_here" };
      const plan = planGroup(proposal, now.engines, now.authority);
      return plan.ok ? { ok: true, group: scheduler.propose(chat, plan.tasks) } : { ok: false, reason: "problems", problems: plan.problems };
    },
    grants: {
      get(person) { settlePeople(); return grants.get(person); },
      set(person, models) { settlePeople(); grants.set(person, models); review(); },
    },
    review: reviewSoon,
    get: scheduler.get, cancel: scheduler.cancel, working: scheduler.working, approversIn: scheduler.approversIn, open: scheduler.open, cut: scheduler.cut,
    endAll() { try { scheduler.endAll(); } finally { grants.clear(); } },
    approve(id, digest, auth) {
      const group = scheduler.get(id);
      if (!group || group === "unreadable") return { ok: false, reason: group ?? "unknown" };
      const by = deps.approver(auth, group);
      if (by === null) return { ok: false, reason: "not_yours" };
      if (deps.paused(group.chat.botId)) return { ok: false, reason: "held" };
      settlePeople();
      const answer = scheduler.approve(id, digest, by);
      // The timer may be set for an idle server, an hour ahead.
      ticks.kick();
      return answer;
    },
    stopChat(threadId, may = () => true) {
      const ends = ({ chat, approvedBy }: Pick<SubagentGroup, "chat" | "approvedBy">) => chat.threadId === threadId && approvedBy !== undefined && may(approvedBy);
      let any = false;
      scheduler.cancelGroups((group) => { any ||= ends(group); return ends(group); });
      return any;
    },
    stopBot: (botId) => scheduler.cancelGroups(({ chat }) => chat.botId === botId),
    approverLeft(person) { scheduler.cancelGroups(({ approvedBy }) => approvedBy === person); grants.forget(person); },
    stopInstances: (instanceIds) => scheduler.cancelTasks(({ selection }) => instanceIds.includes(selection.instanceId)),
    start() {
      started = true;
      if (!scheduler.working()) removeTaskLogs();
      ticks.start({ tick() { review(); scheduler.tick(); }, pace: scheduler.pace });
    },
    stop: ticks.stop,
    close() { scheduler.close(); ticks.stop(); },
  };
}
