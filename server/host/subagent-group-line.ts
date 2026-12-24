// The line that shows a group of helper tasks in its chat, from the proposal to the end of its last task.
import type { SubagentGroupField, SubagentGroupPhase } from "../../shared/subagent-group.ts";
import { serverLine, type ServerLineKey } from "../server-lines.ts";
import type { Store } from "../store.ts";
import type { GroupStore, SubagentGroup } from "../subagent-groups/store.ts";

const LINE: Record<SubagentGroupPhase, ServerLineKey> = {
  proposed: "server.subagentGroup.proposed",
  withdrawn: "server.subagentGroup.withdrawn",
  running: "server.subagentGroup.running",
  done: "server.subagentGroup.over",
};

/** The phase as a person sees it: whether the result is in the chat yet makes no difference to them. */
export const shownPhase = ({ phase }: Pick<SubagentGroup, "phase">): SubagentGroupPhase => (phase === "delivered" ? "done" : phase);

export interface GroupLineDeps {
  store: Pick<Store, "bot" | "taskByThread" | "appendMessage" | "patchMessage">;
  groups: Pick<GroupStore, "change">;
  language(threadId: string): string | undefined;
}

export function createGroupLine({ store, groups, language }: GroupLineDeps) {
  function shown(group: SubagentGroup): { text: string } & Required<SubagentGroupField> {
    const at = (status: string) => group.tasks.filter((task) => task.status === status).length;
    const phase = shownPhase(group), tasks = { total: group.tasks.length, queued: at("queued"), running: at("running"), completed: at("completed") };
    return { text: serverLine(language(group.chat.threadId), LINE[phase], { done: tasks.completed, total: tasks.total }), subagentGroup: { id: group.id, phase, tasks } };
  }
  return {
    /** Writes the line, and keeps its id with the group for the changes that follow. */
    add(group: SubagentGroup): SubagentGroup {
      const bot = store.bot(group.chat.botId);
      const { id: messageId } = store.appendMessage(group.chat.threadId, { role: "bot", kind: "text", ...shown(group), ...(bot ? { from: { botId: bot.id, name: bot.name, color: bot.color } } : {}) });
      const kept = groups.change(group.id, (current) => { current.messageId = messageId; return true; });
      if (!kept) throw new Error(`group ${group.id} is gone`);
      return kept;
    },
    /** Does nothing in a chat that is gone or in the Trash. */
    redraw(group: SubagentGroup): void {
      const { messageId, chat: { botId, threadId } } = group;
      if (messageId !== undefined && store.taskByThread(botId, threadId)) store.patchMessage(threadId, messageId, shown(group));
    },
  };
}
