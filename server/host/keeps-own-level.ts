// A bot that keeps its own level (docs/approval-levels.md): when the limit turns on, the server takes back what a Chief of
// Staff handed down before it, so no raised conversation outlives the limit.
import { approvalModeFor, threadApproval, type ApprovalMode } from "../../shared/approval-mode.ts";
import { conversationLanguage, serverLine, type ServerLineKey } from "../server-lines.ts";
import type { BotRecord, Store } from "../store.ts";

const RANK: Partial<Record<ApprovalMode, number>> = { ask: 0, edits: 1, auto: 2, full: 3 };
const BACK_TO: Record<LoweredLevel, ServerLineKey> = {
  ask: "server.keepsOwnLevel.backToAsk", edits: "server.keepsOwnLevel.backToEdits", auto: "server.keepsOwnLevel.backToAuto",
};

export type LoweredLevel = "ask" | "edits" | "auto";
export interface Lowered { threadId: string; level: LoweredLevel }

/** The conversations of the bot that are above the bot's own level, with the level each goes back to. A saved level does not
 * show whether a Chief or a person set it, so both go down. A Custom conversation stays: a Chief never raises one. A Custom
 * bot's other conversations go down to Ask. Pure: it changes nothing. */
export function conversationsAboveOwnLevel(bot: BotRecord): Lowered[] {
  const own = approvalModeFor(bot);
  const level = own === "custom" ? "ask" : own;
  if (level === "full") return [];
  const lowered: Lowered[] = [];
  for (const task of bot.tasks ?? []) {
    const grant = bot.approvalGrant;
    const view = {
      ...bot, threadId: task.threadId, ...threadApproval(task, bot),
      approvalGrant: grant?.threadOnly && grant.threadId !== task.threadId ? undefined : grant,
    };
    const rank = RANK[approvalModeFor(view)];
    if (rank === undefined || rank <= RANK[level]!) continue;
    lowered.push({ threadId: task.threadId, level });
  }
  return lowered;
}

/** Sets each conversation above the bot's own level back to it, in memory, for the caller to save with the flag. */
export function lowerInPlace(bot: BotRecord): Lowered[] {
  const lowered = conversationsAboveOwnLevel(bot);
  for (const { threadId, level } of lowered) {
    const task = bot.tasks?.find((one) => one.threadId === threadId);
    if (task) Object.assign(task, { approvalMode: level, autoApprove: level === "auto", handedLevel: undefined });
  }
  return lowered;
}

/** Store option for a patch that turns on the bot's own level: the conversations above it go down in the same save as the flag,
 * and the callback gets them once that save has succeeded. */
export type LowerToOwnLevel = (lowered: Lowered[]) => void;

/** Says in each lowered conversation that it went back. Call it after the save that lowered them succeeded, so a failed save
 * leaves no line behind. */
export function sayBackToOwnLevel(store: Pick<Store, "appendMessage">, lowered: readonly Lowered[]): void {
  for (const { threadId, level } of lowered) {
    store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: serverLine(conversationLanguage(threadId), BACK_TO[level]), ok: true } });
  }
}
