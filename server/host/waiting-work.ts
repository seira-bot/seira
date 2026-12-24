// What the host does for work that waited for earlier hand-offs (docs/runtime-contract.md §2): right before its first turn
// it takes back what the conversation that handed it on can no longer give, and it words the question to the person.
import { levelWithin, type ApprovalMode } from "../../shared/approval-mode.ts";
import type { CoordinatorHost, RoomAddress } from "../coordinator.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import type { BotRecord, Store } from "../store.ts";
import type { Hop } from "./delegated-level.ts";

export interface WaitingWorkDeps {
  store: Pick<Store, "bot" | "projectBotForTask">;
  lower(target: Pick<RoomAddress, "botId" | "threadId">, source: Hop | undefined, given: ApprovalMode): void;
  turnLevel(bot: BotRecord, peerInitiated: boolean, threadId: string): ApprovalMode;
  sourceLevel(botId: string, threadId: string): ApprovalMode;
  handedInUnproven(threadId: string): void;
  /** Someone who may not see every bot can read the conversations here. */
  shared(): boolean;
}

const BRIEF_CHARS = 160;
const short = (text: string): string => {
  const line = text.replace(/\s+/g, " ").replace(/\bdefault:/gi, "default").trim(); // "Default:" would name an answer
  return line.length > BRIEF_CHARS ? `${line.slice(0, BRIEF_CHARS - 1)}…` : line;
};

export function waitingWork(deps: WaitingWorkDeps): Required<Pick<CoordinatorHost, "lowerLevel" | "blockedQuestion">> {
  const { store } = deps;
  return {
    lowerLevel(node, source, handed) {
      if (handed) deps.lower(node, source, handed);
      const to = store.bot(node.botId), from = source && store.bot(source.botId);
      if (node.groupId || !to || !source || !from) return;
      const level = deps.turnLevel(store.projectBotForTask(to.id, node.threadId) ?? to, true, node.threadId);
      // Security invariant: it keeps the lent computer only while its own level is within that of the conversation that handed it on.
      if (!levelWithin(level, deps.sourceLevel(from.id, source.threadId))) deps.handedInUnproven(node.threadId);
    },
    blockedQuestion(node, lost) {
      const language = conversationLanguage(node.threadId), work = short(node.text);
      const names = lost.map((id) => store.bot(id)?.name);
      return deps.shared() || !names.length || names.includes(undefined) ? serverLine(language, "server.teammates.earlierNotDone", { work })
        : serverLine(language, "server.teammates.earlierNotDoneBy", { work, who: [...new Set(names)].join(", ") });
    },
  };
}
