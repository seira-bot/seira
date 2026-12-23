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
import type { GroupStore, SubagentGroup } from "../subagent-groups/store.ts";
import type { GroupWorkspaces } from "../subagent-groups/workspaces.ts";
import { createGroupNotice, type GroupNoticeDeps } from "./subagent-group-notice.ts";

export interface SubagentGroupsHostDeps {
  groups: GroupStore;
  store: Pick<Store, "bot" | "botByThread" | "taskByThread" | "appendMessage">;
  /** Called with each change of the chats and bots. */
  onChange(listener: (change: StoreChange) => void): unknown;
  registry: { get(instanceId: string): ProviderInstance | null };
  current: TaskRunnerOptions["current"];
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

export interface SubagentGroupsHost extends Pick<GroupScheduler, "propose" | "cancel" | "get" | "working" | "approversIn" | "open" | "cut" | "endAll"> {
  /** Starts the group whose plan has this digest for the person who sent the request. "not_yours": the chat is not theirs. */
  approve(id: string, digest: string, auth: RequestAuth): ApproveResult | { ok: false; reason: "not_yours" };
  /** What the person's Stop does: it ends the running groups whose approver they may stop, or all of them without `may`.
   * A proposal runs nothing, so it stays for the person to decide on. Returns whether that ended any. */
  stopChat(threadId: string, may?: (approver: string) => boolean): boolean;
  stopBot(botId: string): void;
  /** Ends the running groups that this person approved: they are no longer here. */
  stopApprover(person: string): void;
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

  const { run } = deps.run ? { run: deps.run } : createTaskRunner({ registry: deps.registry, current: deps.current, folder: deps.folder, workspaces, spending: deps.spending, ...(deps.log ? { log: deps.log } : {}) });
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

  deps.onChange((change) => {
    if (change.type === "bot.deleted") scheduler.cancelGroups(({ chat }) => chat.botId === change.botId, { gone: true });
    else if (change.type === "thread.deleted" || change.type === "thread.trashed") scheduler.cancelGroups(({ chat }) => chat.threadId === change.threadId, { gone: true });
  });

  return {
    propose: scheduler.propose, get: scheduler.get, cancel: scheduler.cancel, working: scheduler.working, approversIn: scheduler.approversIn, open: scheduler.open, cut: scheduler.cut, endAll: scheduler.endAll,
    approve(id, digest, auth) {
      const group = scheduler.get(id);
      if (!group || group === "unreadable") return { ok: false, reason: group ?? "unknown" };
      const by = deps.approver(auth, group);
      if (by === null) return { ok: false, reason: "not_yours" };
      if (deps.paused(group.chat.botId)) return { ok: false, reason: "held" };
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
    stopApprover: (person) => scheduler.cancelGroups(({ approvedBy }) => approvedBy === person),
    stopInstances: (instanceIds) => scheduler.cancelTasks(({ selection }) => instanceIds.includes(selection.instanceId)),
    start() {
      started = true;
      if (!scheduler.working()) removeTaskLogs();
      ticks.start({ tick: scheduler.tick, pace: scheduler.pace });
    },
    stop: ticks.stop,
    close() { scheduler.close(); ticks.stop(); },
  };
}
