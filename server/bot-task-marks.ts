import { BOT_TASK_MARKS, botMarkKey, botMarkOf, type BotChosenMark, type BotTaskMark } from "../shared/bot-task-marks.ts";
import type { Message, Store } from "./store.ts";

export interface MarkingBot { id: string; name: string }

export interface TurnEnd {
  ok: boolean;
  stopped: boolean;
  /** A hand-off whose answer wakes this turn again is still out. */
  continues: boolean;
}

export function createBotTaskMarks(deps: { store: Pick<Store, "messagesFor" | "setReaction"> }) {
  const lineOf = (threadId: string, messageId: string): Message | undefined =>
    deps.store.messagesFor(threadId).find((message) => message.id === messageId);

  function current(threadId: string, messageId: string, botId: string): BotTaskMark | undefined {
    return botMarkOf(lineOf(threadId, messageId)?.reactions, botId);
  }

  /** Security: only a line a person typed takes a mark, so a bot never marks its own or another bot's words. */
  function set(threadId: string, messageId: string, bot: MarkingBot, mark: BotTaskMark): boolean {
    const line = lineOf(threadId, messageId);
    if (!line || line.role !== "user" || line.peerAsk || line.reaction) return false;
    if (botMarkOf(line.reactions, bot.id) === mark) return true;
    deps.store.setReaction(threadId, messageId, botMarkKey(bot.id), { emoji: BOT_TASK_MARKS[mark], name: bot.name, at: Date.now(), botId: bot.id, mark });
    return true;
  }

  function clear(threadId: string, messageId: string, botId: string): void {
    if (current(threadId, messageId, botId)) deps.store.setReaction(threadId, messageId, botMarkKey(botId), null);
  }

  return {
    current,

    /** A ready or understood mark stays across a continuation of the same request. */
    turnStarted(threadId: string, messageId: string, bot: MarkingBot): void {
      const now = current(threadId, messageId, bot.id);
      if (!now || now === "stuck" || now === "done" || now === "unsure") set(threadId, messageId, bot, "seen");
    },

    answered(threadId: string, messageId: string, bot: MarkingBot): void {
      if (current(threadId, messageId, bot.id) === "unsure") set(threadId, messageId, bot, "seen");
    },

    chose(threadId: string, messageId: string, bot: MarkingBot, mark: BotChosenMark): boolean {
      return set(threadId, messageId, bot, mark);
    },

    turnEnded(threadId: string, messageId: string, bot: MarkingBot, end: TurnEnd): void {
      const now = current(threadId, messageId, bot.id);
      if (!end.ok || end.stopped) {
        if (!end.continues) set(threadId, messageId, bot, "stuck");
        return;
      }
      if (end.continues) return;
      if (now === "ready") set(threadId, messageId, bot, "done");
      else if (now === "seen") clear(threadId, messageId, bot.id);
    },
  };
}

export type BotTaskMarks = ReturnType<typeof createBotTaskMarks>;
