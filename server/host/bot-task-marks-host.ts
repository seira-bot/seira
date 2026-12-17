import { BOT_TASK_MARKS, isBotChosenMark } from "../../shared/bot-task-marks.ts";
import { createBotTaskMarks, type MarkingBot } from "../bot-task-marks.ts";
import type { Coordinator } from "../coordinator.ts";
import type { Store } from "../store.ts";
import { personStartedTurn, type SuggestionRequest } from "../suggested-replies-pending.ts";

export interface BotTaskMarksHostDeps {
  store: Pick<Store, "messagesFor" | "setReaction" | "groupByThread">;
  coordinator: Pick<Coordinator, "awaitingTeammateThreads">;
  /** The thread's latest direct request and the line that started it. */
  request(threadId: string): (SuggestionRequest & { messageId?: string }) | undefined;
  /** The generation of the thread's current turn. */
  generation(threadId: string): string | undefined;
}

export function createBotTaskMarksHost(deps: BotTaskMarksHostDeps) {
  const marks = createBotTaskMarks({ store: deps.store });

  /** Security: a mark goes only on the line that started a turn a person began in the bot's own chat, never a room's.
   * `stopped`: a turn the person stopped still settles its mark. */
  function personTaskLine(threadId: string, opts?: { stopped?: true; generation?: string }): string | undefined {
    const owner = deps.request(threadId);
    if (!owner?.messageId || deps.store.groupByThread(threadId)) return undefined;
    const request = opts?.stopped ? { ...owner, stopped: false } : owner;
    return personStartedTurn(request, opts?.generation ?? deps.generation(threadId)) ? owner.messageId : undefined;
  }

  function awaitsTeammate(threadId: string): boolean {
    return deps.coordinator.awaitingTeammateThreads().has(threadId);
  }

  function markTaskByBot(bot: MarkingBot, threadId: string, generation: string, raw: unknown): { ok: true; emoji: string } | { ok: false; status: number; error: string } {
    if (!isBotChosenMark(raw)) return { ok: false, status: 400, error: "reaction must be ready, understood or unsure" };
    const line = personTaskLine(threadId, { generation });
    if (!line) return { ok: false, status: 409, error: "only a message a person typed in your own chat can be marked, and this turn did not start from one" };
    if (!marks.chose(threadId, line, bot, raw)) return { ok: false, status: 409, error: "that message can no longer be marked" };
    return { ok: true, emoji: BOT_TASK_MARKS[raw] };
  }

  return { marks, personTaskLine, awaitsTeammate, markTaskByBot };
}
