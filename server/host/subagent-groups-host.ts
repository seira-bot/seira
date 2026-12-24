// The server's one scheduler of subagent groups: its timer, where a result lands, and what ends a group from outside it.
import { isDeepStrictEqual } from "node:util";

import type { SubagentGroupChangesView, SubagentGroupField } from "../../shared/subagent-group.ts";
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
import { authorityProblem, planGroup, providerProblem, startProblem, type GroupAuthority, type GroupProblem, type PlannedTask, type SettledTask, type StartProblem, type SubagentEngine } from "../subagent-groups/plan.ts";
import { createProviderBinder } from "../subagent-groups/provider-binding.ts";
import type { GroupStore, SubagentGroup } from "../subagent-groups/store.ts";
import type { GroupWorkspaces } from "../subagent-groups/workspaces.ts";
import { createGroupChanges, KEEP_CHANGES_DAYS, type ChangesAction, type GroupDecision } from "./subagent-group-changes.ts";
import { createGroupLine } from "./subagent-group-line.ts";
import { createGroupNotice, type GroupNoticeDeps } from "./subagent-group-notice.ts";
import { createGroupWords } from "./subagent-group-words.ts";

export interface SubagentGroupsHostDeps {
  groups: GroupStore;
  store: Pick<Store, "bot" | "botByThread" | "taskByThread" | "trashedTaskByThread" | "activePath" | "storedMessages" | "appendMessage" | "patchMessage">;
  /** Called with each change of the chats and bots. */
  onChange(listener: (change: StoreChange) => void): unknown;
  registry: {
    get(instanceId: string): ProviderInstance | null;
    /** Called for each provider that is removed or made anew, before it stops. */
    onReplaced(listener: (instanceId: string) => void): void;
  };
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
  /** Whether a group may be proposed in this chat now, for a person's follow-up. */
  mayPropose(chat: SubagentGroup["chat"]): boolean;
  folder: TaskRunnerOptions["folder"];
  workspaces: GroupWorkspaces;
  spending: TaskSpending;
  notice: GroupNoticeDeps;
  held(): boolean;
  /** Whether the person paused this bot: no group of it starts then. */
  paused(botId: string): boolean;
  /** The key of the person this request comes from when the group's chat is their own, else null. */
  approver(auth: RequestAuth, group: Pick<SubagentGroup, "id" | "chat">): string | null;
  /** Whether the person behind this request may stop the group, or withdraw it while it waits for an approval. */
  mayStop(auth: RequestAuth, group: Pick<SubagentGroup, "id" | "chat" | "approvedBy">): boolean;
  language(threadId: string): string | undefined;
  /** Replaces the runner of tasks, for a test. */
  run?: GroupRunner["run"];
  limits?: Partial<GroupLimits>;
  now?: () => number;
  log?: (line: string) => void;
}

/** "waiting": the bot proposed already since the person last wrote. */
export type ProposeResult = { ok: true; group: SubagentGroup } | { ok: false; reason: "held" | "not_here" | "waiting" } | { ok: false; reason: "problems"; problems: GroupProblem[] };

export type GroupApproval = ApproveResult
  | { ok: false; reason: "not_yours" }
  /** These tasks would not reach what the plan was made with. Nothing started, and only a new proposal can. */
  | { ok: false; reason: "provider_changed"; tasks: Array<{ taskId: string; reason: StartProblem["reason"] }> };

/** "over": nothing of it runs or waits, or the named task does not. A proposal is withdrawn only whole. */
export type GroupStop = { ok: true } | { ok: false; reason: "unknown" | "unreadable" | "not_yours" | "over" };

export interface SubagentGroupsHost extends Pick<GroupScheduler, "cancel" | "get" | "working" | "approversIn" | "open" | "cut" | "endAll">, Pick<ReturnType<typeof createGroupWords>, "message" | "followUp" | "takes"> {
  /** Checks a proposal, stores its plan and shows it in the chat, in place of an earlier one that still waits there. Starts nothing. `asking` says whether the turn that
   * proposes still may, once the providers answered. */
  propose(chat: SubagentGroup["chat"], proposal: unknown, asking?: () => boolean): Promise<ProposeResult>;
  /** What each person allows. A model that is taken back ends the tasks that use it. */
  grants: Pick<GroupGrants, "get" | "set">;
  /** Looks soon at who may still come here, what they may do in a chat, and its level: ends what the running groups may no
   * longer do, and forgets what people who left allowed. Never throws, so a sign-out can call it. */
  review(): void;
  /** Starts the group whose plan has this digest for the person who sent the request. "not_yours": the chat is not theirs. */
  approve(id: string, digest: string, auth: RequestAuth): Promise<GroupApproval>;
  /** Whether the person who sent the request may approve or stop this group now, write to its tasks, or decide on its kept changes. */
  may(group: SubagentGroup, auth: RequestAuth): { approve: boolean; stop: boolean; message?: true; followUp?: true; changes: boolean };
  /** The changed files of each task that changed any. */
  changes(group: SubagentGroup): ReadonlyMap<string, SubagentGroupChangesView>;
  /** Brings the changes of one task into the chat's folder, or discards them, for the person who sent the request. */
  decide(id: string, taskId: string, action: ChangesAction, auth: RequestAuth): Promise<GroupDecision>;
  /** Ends one task, or without `taskId` the whole group, for the person who sent the request. */
  stopGroup(id: string, auth: RequestAuth, taskId?: string): GroupStop;
  /** What the person's Stop does: it ends the running groups whose approver they may stop, or all of them without `may`.
   * A proposal runs nothing, so it stays for the person to decide on. Returns whether that ended any. */
  stopChat(threadId: string, may?: (approver: string) => boolean): boolean;
  stopBot(botId: string): void;
  /** This person is no longer here: ends the running groups that they approved, and forgets what they allowed. */
  approverLeft(person: string): void;
  /** Ends the tasks that run on these AI providers, or would. Never throws. */
  stopInstances(instanceIds: readonly string[]): void;
  /** Starts the timer. Its first tick picks up what the last run of the server left. */
  start(): void;
  stop(): void;
  /** Before the engines stop: what their end fails is then taken for cut, not for failed. */
  close(): void;
}

export function createSubagentGroupsHost(deps: SubagentGroupsHostDeps): SubagentGroupsHost {
  const { store, workspaces } = deps;
  const log = deps.log ?? ((line: string) => console.error("subagent groups:", line));
  const { bind } = createProviderBinder(deps.groups.providers, deps.registry, log);
  const notice = createGroupNotice(deps.notice);
  const line = createGroupLine({ store, language: deps.language });
  let started = false;
  // Chats are deleted while the server still boots: what a group does about that waits for the start.
  const held = () => !started || deps.held();
  const ticks = createHandoffTicks();
  const changes = createGroupChanges({
    groups: deps.groups, workspaces, approver: deps.approver, standing: deps.standing, folder: deps.folder, held, log, changed: line.redraw, now: deps.now ?? Date.now,
    hasChat: ({ botId, threadId }) => Boolean(store.taskByThread(botId, threadId) ?? store.trashedTaskByThread(botId, threadId)),
  });

  function reasonOf({ status, outcome, skippedFor, text }: TaskReport, titles: ReadonlyMap<string, string>, language: string | undefined): string {
    if (status === "skipped") return serverLine(language, "server.subagentGroup.skipped", { task: titles.get(skippedFor ?? "") ?? skippedFor ?? "" });
    if (status === "cancelled") return serverLine(language, "server.subagentGroup.stopped");
    if (outcome === "expired") return serverLine(language, "server.subagentGroup.expired");
    if (outcome === "interrupted") return serverLine(language, "server.subagentGroup.interrupted");
    return serverLine(language, "server.subagentGroup.failed", { reason: text ?? "" });
  }

  /** What the results say of the copy that a completed task changed, or null when none did. */
  function copyText(groupId: string, language: string | undefined): string | null {
    const group = deps.groups.get(groupId);
    const writers = group && group !== "unreadable" ? group.tasks.filter(({ plan, status }) => plan.access === "write" && status === "completed") : [];
    if (writers.some((task) => task.changes?.state === "kept")) return serverLine(language, "server.subagentGroup.kept", { days: KEEP_CHANGES_DAYS });
    return writers.length ? serverLine(language, "server.subagentGroup.copy") : null;
  }

  function resultText({ groupId, tasks }: GroupResult, language: string | undefined): string {
    const titles = new Map(tasks.map(({ id, title }) => [id, title]));
    const done = tasks.filter(({ status }) => status === "completed").length, copy = copyText(groupId, language);
    return [
      serverLine(language, "server.subagentGroup.result", { done, total: tasks.length }),
      ...tasks.map((task) => task.status === "completed" ? `**${task.title}**\n\n${task.text ?? ""}` : `**${task.title}**: ${reasonOf(task, titles, language)}`),
      ...(copy === null ? [] : [copy]),
    ].join("\n\n");
  }

  /** The message and the note of its id are written in one transaction: a second call with the id writes nothing. */
  function say(bot: BotRecord, threadId: string, text: string, once: Command, report: Pick<SubagentGroupField, "subagentGroupReport"> = {}): void {
    store.appendMessage(threadId, { role: "bot", kind: "text", text, ...report, from: { botId: bot.id, name: bot.name, color: bot.color } }, once);
  }

  const { grants } = deps.groups;
  function authority(chat: SubagentGroup["chat"], person: string): GroupAuthority | null {
    const standing = grants.madeFor() === deps.keysOf() ? deps.standing(chat, person) : null;
    return standing && { ...standing, models: grants.get(person) };
  }
  const allowed = (chat: SubagentGroup["chat"], person: string) => deps.paused(chat.botId) ? null : authority(chat, person);
  /** Asks each provider once for each model, however many tasks use it. */
  function bindOnce(): (selection: PlannedTask["selection"]) => ReturnType<typeof bind> {
    const asked = new Map<string, ReturnType<typeof bind>>();
    return ({ instanceId, model }) => {
      const key = JSON.stringify([instanceId, model]), answer = asked.get(key) ?? bind({ instanceId, model });
      asked.set(key, answer);
      return answer;
    };
  }
  /** Security invariant: what the person allows is read after the providers, which can take seconds to answer, and the
   * task's own provider after the list of them, which can be a minute old. */
  async function current(chat: SubagentGroup["chat"], person: string, task?: PlannedTask, cwd?: string) {
    const engines = await deps.engines(), before = allowed(chat, person);
    // A task that is refused anyway asks no provider.
    const bound = task && before && !startProblem(task, engines, before) ? await bind(task.selection, cwd) : null;
    const now = allowed(chat, person);
    return now && { engines, bound, authority: now };
  }
  /** The plan with what each provider reaches now, or the tasks whose provider cannot say. */
  async function withProviders(tasks: readonly SettledTask[]): Promise<{ tasks: PlannedTask[]; problems: GroupProblem[] }> {
    const planned: PlannedTask[] = [], problems: GroupProblem[] = [], ask = bindOnce();
    for (const task of tasks) {
      const { instanceId, model } = task.selection, bound = await ask(task.selection);
      if (bound) planned.push({ ...task, provider: bound.binding });
      else problems.push({ code: "no_model", taskId: task.id, refused: [{ choice: { provider: instanceId, model }, reason: "account_unknown" }] });
    }
    return { tasks: planned, problems };
  }
  async function changedProviders({ tasks }: SubagentGroup) {
    const changed: Array<{ taskId: string; reason: StartProblem["reason"] }> = [], ask = bindOnce();
    for (const { plan } of tasks) {
      const problem = providerProblem(plan, (await ask(plan.selection))?.binding);
      if (problem) changed.push({ taskId: plan.id, reason: problem.reason });
    }
    return changed;
  }

  const { run } = deps.run ? { run: deps.run } : createTaskRunner({ registry: deps.registry, current, bind, folder: deps.folder, workspaces, spending: deps.spending, ...(deps.log ? { log: deps.log } : {}) });
  const scheduler = createGroupScheduler({
    store: deps.groups, held, changed: line.redraw,
    ...(deps.limits ? { limits: deps.limits } : {}), ...(deps.now ? { now: deps.now } : {}), ...(deps.log ? { log: deps.log } : {}),
    runner: {
      run,
      async deliver(result) {
        const { botId, threadId } = result.chat;
        const bot = store.bot(botId);
        // A chat that was deleted, or is in the Trash, gets nothing, and the group is done with.
        if (!bot || !store.taskByThread(botId, threadId)) return;
        const text = resultText(result, deps.language(threadId));
        say(bot, threadId, text, { kind: "subagent-group.result", key: result.deliveryId }, { subagentGroupReport: result.groupId });
        notice(result, bot, text);
      },
      async unreadable(groupId, threadId) {
        const bot = store.botByThread(threadId, true);
        if (!bot) return "gone";
        say(bot, threadId, serverLine(deps.language(threadId), "server.subagentGroup.unreadable"), { kind: "subagent-group.unreadable", key: groupId });
        return "told";
      },
      clean: async (keep) => workspaces.removeOthers(keep, changes.waiting(), (groupId, taskId, left) => changes.undone(groupId, taskId, "gone", left)),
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
  const read = (ids: string[]) => ids.flatMap((id) => { const group = scheduler.get(id); return group && group !== "unreadable" ? [group] : []; });
  const proposalsIn = (threadId: string) => read(deps.groups.stoppableIds()).filter((group) => group.phase === "proposed" && group.chat.threadId === threadId);
  /** A crash or a restored workspace can leave a line that says what the group no longer is, a proposal without one, or
   * an earlier proposal next to the one that takes its place. */
  function mendLines(): void {
    const waits = new Set<string>();
    // The newest first: it is the one that stays.
    for (const group of read(deps.groups.ids()).reverse()) {
      const { id, phase, chat: { threadId } } = group;
      try {
        const seen = line.redraw(group);
        if (phase !== "proposed") continue;
        if (seen && !waits.has(threadId)) waits.add(threadId);
        else scheduler.cancel(id);
      } catch (error) { log(`the line of group ${id} was not checked: ${String(error)}`); }
    }
  }
  const words = createGroupWords({
    scheduler, registry: deps.registry, approver: deps.approver, held, paused: deps.paused, current, mayPropose: deps.mayPropose, show: line.add,
    allowed(chat, person) { settlePeople(); return allowed(chat, person); },
    waits: (threadId) => proposalsIn(threadId).length > 0,
  });
  const notChecked = (what: string, error: unknown) => log(`${what} was not checked: ${String(error)}`);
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

  let closed = false, owners = 0;
  // At a shutdown the providers stop too, and the next start goes on with their tasks.
  function stopInstances(instanceIds: readonly string[]): void {
    if (closed) return;
    try {
      scheduler.cancelTasks(({ selection }) => instanceIds.includes(selection.instanceId));
    } catch (error) { log(`the tasks on a changed AI provider were not all stopped: ${String(error)}`); }
  }
  deps.registry.onReplaced((instanceId) => stopInstances([instanceId]));

  deps.onChange((change) => {
    if (change.type === "bot") reviewSoon();
    if (change.type === "bot.deleted") changes.drop("gone", ({ chat }) => chat.botId === change.botId);
    if (change.type === "thread.deleted") changes.drop("gone", ({ chat }) => chat.threadId === change.threadId);
    if (change.type === "bot.deleted") scheduler.cancelGroups(({ chat }) => chat.botId === change.botId, { gone: true });
    else if (change.type === "thread.deleted" || change.type === "thread.trashed") scheduler.cancelGroups(({ chat }) => chat.threadId === change.threadId, { gone: true });
  });

  return {
    async propose(chat, proposal, asking = () => true) {
      settlePeople();
      const person = deps.proposer(chat.threadId), owner = owners;
      const now = await current(chat, person);
      if (held()) return { ok: false, reason: "held" };
      if (!now || owner !== owners) return { ok: false, reason: "not_here" };
      for (let plan = planGroup(proposal, now.engines, now.authority); ;) {
        if (!plan.ok) return { ok: false, reason: "problems", problems: plan.problems };
        const { tasks, problems } = await withProviders(plan.tasks);
        if (held()) return { ok: false, reason: "held" };
        // The providers can take seconds to answer: what is stored is what the person and the chat allow after that.
        settlePeople();
        const authority = owner === owners && asking() ? allowed(chat, person) : null;
        if (!authority) return { ok: false, reason: "not_here" };
        const again = planGroup(proposal, now.engines, authority);
        if (isDeepStrictEqual(again, plan)) {
          if (problems.length) return { ok: false, reason: "problems", problems };
          const waiting = proposalsIn(chat.threadId);
          // One proposal for each message of a person: a bot that goes on proposing does not fill the chat.
          const asked = store.activePath(chat.threadId).findLast((message) => message.role === "user" && !message.automated && !message.peerAsk)?.at ?? 0;
          if (waiting.some(({ createdAt }) => createdAt >= asked)) return { ok: false, reason: "waiting" };
          const group = scheduler.propose(chat, tasks);
          // One that nobody can see must not wait for an approval.
          try { line.add(group); } catch (error) { scheduler.cancel(group.id); throw error; }
          for (const { id } of waiting) try { scheduler.cancel(id); } catch (error) { log(`group ${id} was not withdrawn: ${String(error)}`); }
          return { ok: true, group };
        }
        plan = again;
      }
    },
    grants: {
      get(person) { settlePeople(); return grants.get(person); },
      set(person, models) { settlePeople(); grants.set(person, models); review(); },
    },
    review: reviewSoon,
    get: scheduler.get, cancel: scheduler.cancel, working: scheduler.working, approversIn: scheduler.approversIn, open: scheduler.open, cut: scheduler.cut,
    endAll() { owners += 1; changes.drop("discarded", () => true); try { scheduler.endAll(); } finally { grants.clear(); deps.groups.providers.clear(); } },
    async approve(id, digest, auth) {
      const asks = (): { group: SubagentGroup; by: string } | Extract<GroupApproval, { ok: false }> => {
        const group = scheduler.get(id);
        if (!group || group === "unreadable") return { ok: false, reason: group ?? "unknown" };
        const by = deps.approver(auth, group);
        if (by === null) return { ok: false, reason: "not_yours" };
        return deps.paused(group.chat.botId) ? { ok: false, reason: "held" } : { group, by };
      };
      const first = asks();
      if ("ok" in first) return first;
      if (first.group.phase === "proposed" && first.group.digest === digest) {
        const tasks = await changedProviders(first.group);
        if (tasks.length) return { ok: false, reason: "provider_changed", tasks };
      }
      // The providers can take seconds to answer, and the person can leave meanwhile.
      const now = asks();
      if ("ok" in now) return now;
      settlePeople();
      const answer = scheduler.approve(id, digest, now.by);
      // The timer may be set for an idle server, an hour ahead.
      ticks.kick();
      return answer;
    },
    may: (group, auth) => ({
      approve: group.phase === "proposed" && !deps.paused(group.chat.botId) && deps.approver(auth, group) !== null,
      stop: (group.phase === "proposed" || group.phase === "running") && deps.mayStop(auth, group),
      ...words.may(group, auth),
      changes: changes.may(group, auth),
    }),
    message: words.message, followUp: words.followUp, takes: words.takes,
    changes: changes.view,
    decide: changes.decide,
    stopGroup(id, auth, taskId) {
      const group = scheduler.get(id);
      if (!group || group === "unreadable") return { ok: false, reason: group ?? "unknown" };
      if (!deps.mayStop(auth, group)) return { ok: false, reason: "not_yours" };
      return scheduler.cancel(id, taskId) ? { ok: true } : { ok: false, reason: "over" };
    },
    stopChat(threadId, may = () => true) {
      const ends = ({ chat, approvedBy }: Pick<SubagentGroup, "chat" | "approvedBy">) => chat.threadId === threadId && approvedBy !== undefined && may(approvedBy);
      let any = false;
      scheduler.cancelGroups((group) => { any ||= ends(group); return ends(group); });
      return any;
    },
    stopBot: (botId) => scheduler.cancelGroups(({ chat }) => chat.botId === botId),
    approverLeft(person) { scheduler.cancelGroups(({ approvedBy }) => approvedBy === person); changes.drop("discarded", ({ approvedBy }) => approvedBy === person); grants.forget(person); },
    stopInstances,
    start() {
      started = true;
      if (!scheduler.working()) removeTaskLogs();
      if (!held()) mendLines();
      ticks.start({ tick() { review(); if (!held()) changes.sweep(); scheduler.tick(); }, pace: scheduler.pace });
    },
    stop: ticks.stop,
    close() { closed = true; scheduler.close(); ticks.stop(); },
  };
}
