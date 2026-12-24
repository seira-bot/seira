// The line that says in the conversation that a goal is done: every hand-off of the goal is, as its Board card says, and the
// lead bot did not end the goal with its own message. The app writes it, so no bot takes a turn for it.
import { redactSecretsInText } from "../shared/redact.ts";
import { handoffCards, plainTitle, type HandoffRow } from "./board.ts";
import type { HandoffView } from "./coordinator.ts";
import { serverLine } from "./server-lines.ts";
import type { Message, Store } from "./store.ts";
import { continuedThread } from "./thread-membership.ts";

export interface GoalDoneDeps {
  store: Pick<Store, "appendMessage" | "bot" | "group" | "groupTaskByThread" | "markGroupThreadUnread" | "messagesFor" | "patchTask" | "taskByThread">;
  /** Every row of the goal that this root is a part of: its roots, and all that was handed out under them. */
  goal(rootId: string): readonly HandoffView[];
  goalRun(threadId: string, runId: string): { goal: string; coordinatorBotId: string; status: string } | undefined;
  /** A routine started this goal run. */
  fromRoutine(runId: string): boolean;
  /** The conversation of `parent` may not show what `child` did. */
  withheld(child: HandoffView, parent: HandoffView): boolean;
  language(threadId: string): string | undefined;
  log(line: string): void;
}

const TERMINAL: ReadonlySet<HandoffRow["status"]> = new Set(["completed", "failed", "cancelled"]);
const everything = { thread: () => true, bot: () => true };
const endedAt = (row: HandoffView): number => row.lastProgressAt ?? row.createdAt;

export function createGoalDone(deps: GoalDoneDeps) {
  const { store } = deps;

  /** Where the person reads the result: a hand-off that this conversation made itself, so it already names that bot. */
  function resultOf(parts: readonly HandoffView[], roots: ReadonlyMap<string, HandoffView>): Pick<Message, "threadRef" | "comm"> {
    const results = parts.filter((part) => {
      const parent = roots.get(part.parentId ?? "");
      return part.result.trim() && parent && part.threadId !== parent.threadId && !deps.withheld(part, parent);
    }).sort((a, b) => endedAt(b) - endedAt(a));
    // A result whose bot or conversation is gone, or is on a linked server, has nothing to open here.
    for (const { botId, groupId, threadId } of results) {
      const bot = store.bot(botId);
      if (!bot) continue;
      if (groupId) {
        if (store.groupTaskByThread(groupId, threadId)) return { comm: { groupId, threadId, withBotId: bot.id, withName: bot.name, withColor: bot.color } };
        continue;
      }
      const task = store.taskByThread(bot.id, threadId);
      if (task) return { threadRef: { botId: bot.id, threadId, title: task.title } };
    }
    return {};
  }

  function write(rootId: string): void {
    const rows = deps.goal(rootId);
    const roots = new Map(rows.filter((row) => !row.parentId).map((row) => [row.id, row]));
    const root = roots.get(rootId);
    // Only a person's own request: a routine and an outside caller read their result elsewhere.
    if (!root || root.origin?.kind === "outside" || rows.some((row) => !TERMINAL.has(row.status))) return;
    // Stopped work is not done, and the person who stopped it knows.
    if (rows.some((row) => row.mode !== "notify" && (row.status === "cancelled" || row.outcome === "stopped"))) return;
    const cards = handoffCards(rows, everything);
    if (cards.length < 2 || cards.some((card) => card.column !== "done")) return;
    const run = root.goalRunId ? deps.goalRun(root.threadId, root.goalRunId) : undefined;
    if (root.goalRunId && (run?.status !== "completed" || deps.fromRoutine(root.goalRunId))) return;

    const shown = new Set(cards.map((card) => card.id));
    const parts = rows.filter((row) => shown.has(`handoff:${row.id}`));
    const lastDone = Math.max(...parts.map(endedAt));
    const lead = run?.coordinatorBotId ?? root.botId;
    if ([...roots.values()].some((one) => one.botId === lead && one.status === "completed" && one.result.trim() && endedAt(one) >= lastDone)) return;

    const goalId = root.goalRunId ?? rootId;
    const { threadId, groupId, botId } = root;
    if (groupId ? !store.groupTaskByThread(groupId, threadId) : !store.taskByThread(botId, threadId)) return;
    // A part that started later makes the count higher, so the goal that opened again gets one more line.
    const messages = store.messagesFor(threadId);
    if (messages.some((row) => row.goalDone?.goalId === goalId && row.goalDone.parts >= parts.length)) return;

    const language = deps.language(threadId);
    const title = plainTitle(redactSecretsInText(run?.goal ?? root.asked ?? ""));
    const words = title ? serverLine(language, "server.goal.done", { title }) : serverLine(language, "server.goal.doneUntitled");
    const result = resultOf(parts, roots);
    const linked = result.threadRef !== undefined || result.comm !== undefined;
    const threadRootId = continuedThread(messages, root.requestThread);
    store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: linked ? words : `notice: ${words}`, ok: true }, goalDone: { goalId, parts: parts.length }, ...(threadRootId ? { threadRootId } : {}), ...result });
    if (groupId) store.markGroupThreadUnread(groupId, threadId, true);
    else store.patchTask(botId, threadId, { unread: true });
  }

  /** Work of these roots ended. */
  return (rootIds: Iterable<string>): void => {
    for (const rootId of rootIds) {
      try { write(rootId); } catch (error) { deps.log(`The line that a goal is done was not written: ${error instanceof Error ? error.message : String(error)}`); }
    }
  };
}
