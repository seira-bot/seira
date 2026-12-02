// A bot that keeps its own level (docs/approval-levels.md): when the limit turns on, the server takes back what a Chief of
// Staff handed down before it, so no raised conversation outlives the limit.
import { approvalModeFor, type ApprovalMode } from "../../shared/approval-mode.ts";
import { conversationLanguage, serverLine, type ServerLineKey } from "../server-lines.ts";
import type { Store } from "../store.ts";

const RANK: Partial<Record<ApprovalMode, number>> = { ask: 0, edits: 1, auto: 2, full: 3 };
const BACK_TO: Record<"ask" | "edits" | "auto", ServerLineKey> = {
  ask: "server.keepsOwnLevel.backToAsk", edits: "server.keepsOwnLevel.backToEdits", auto: "server.keepsOwnLevel.backToAuto",
};

/** Sets every conversation of the bot that is above the bot's own level back to that level, and says so in it. A saved level
 * does not show whether a Chief or a person set it, so both go down. A Custom conversation stays: a Chief never raises one.
 * A Custom bot's other conversations go down to Ask. Returns the conversations it changed. */
export function lowerToOwnLevel(store: Pick<Store, "bot" | "tasks" | "projectBotForTask" | "patchTask" | "appendMessage">, botId: string): string[] {
  const bot = store.bot(botId);
  if (!bot) return [];
  const own = approvalModeFor(bot);
  const target = own === "custom" ? "ask" : own;
  if (target === "full") return [];
  const lowered: string[] = [];
  for (const task of store.tasks(botId)) {
    const rank = RANK[approvalModeFor(store.projectBotForTask(botId, task.threadId) ?? {})];
    if (rank === undefined || rank <= RANK[target]!) continue;
    store.patchTask(botId, task.threadId, { approvalMode: target, autoApprove: target === "auto" });
    store.appendMessage(task.threadId, { role: "bot", kind: "activity", tool: { name: serverLine(conversationLanguage(task.threadId), BACK_TO[target]), ok: true } });
    lowered.push(task.threadId);
  }
  return lowered;
}
