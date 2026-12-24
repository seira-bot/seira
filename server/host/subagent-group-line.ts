// The line that shows a group of helper tasks in its chat, from the proposal to the end of its last task.
import { isDeepStrictEqual } from "node:util";

import type { SubagentGroupField, SubagentGroupPhase } from "../../shared/subagent-group.ts";
import { serverLine, type ServerLineKey } from "../server-lines.ts";
import type { Store } from "../store.ts";
import type { SubagentGroup } from "../subagent-groups/store.ts";

const LINE: Record<SubagentGroupPhase, ServerLineKey> = {
  proposed: "server.subagentGroup.proposed",
  withdrawn: "server.subagentGroup.withdrawn",
  running: "server.subagentGroup.running",
  done: "server.subagentGroup.over",
};

/** The phase as a person sees it: whether the result is in the chat yet makes no difference to them. */
export const shownPhase = ({ phase }: Pick<SubagentGroup, "phase">): SubagentGroupPhase => (phase === "delivered" ? "done" : phase);

export interface GroupLineDeps {
  store: Pick<Store, "bot" | "taskByThread" | "trashedTaskByThread" | "storedMessages" | "appendMessage" | "patchMessage">;
  language(threadId: string): string | undefined;
}

export function createGroupLine({ store, language }: GroupLineDeps) {
  type Shown = { text: string } & Required<Pick<SubagentGroupField, "subagentGroup">>;
  function shown(group: SubagentGroup, reportId?: string): Shown {
    const at = (status: string) => group.tasks.filter((task) => task.status === status).length;
    const phase = shownPhase(group), tasks = { total: group.tasks.length, queued: at("queued"), running: at("running"), completed: at("completed") };
    const kept = phase === "done" ? group.tasks.filter(({ changes }) => changes?.state === "kept").length : 0;
    return { text: serverLine(language(group.chat.threadId), LINE[phase], { done: tasks.completed, total: tasks.total }), subagentGroup: { id: group.id, phase, tasks, ...(kept ? { kept } : {}), ...(reportId ? { reportId } : {}) } };
  }
  return {
    /** Returns the id of the line. */
    add(group: SubagentGroup): string {
      const bot = store.bot(group.chat.botId);
      return store.appendMessage(group.chat.threadId, { role: "bot", kind: "text", ...shown(group), ...(bot ? { from: { botId: bot.id, name: bot.name, color: bot.color } } : {}) }).id;
    },
    /** Returns false for a group without a line. A chat in the Trash can come back, so its line changes too. */
    redraw(group: SubagentGroup): boolean {
      const { id, chat: { botId, threadId } } = group;
      if (!store.taskByThread(botId, threadId) && !store.trashedTaskByThread(botId, threadId)) return false;
      const messages = store.storedMessages(threadId), message = messages.findLast((one) => one.subagentGroup?.id === id);
      if (!message) return false;
      const now = shown(group, messages.findLast((one) => one.subagentGroupReport === id)?.id);
      if (!isDeepStrictEqual(message.subagentGroup, now.subagentGroup)) store.patchMessage(threadId, message.id, now);
      return true;
    },
  };
}
