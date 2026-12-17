// A bot's mark on a line a person typed in its chat, the way a teammate marks a task: seen, ready, understood, unsure,
// done or stuck. The server sets seen, done and stuck itself; the bot picks ready, understood or unsure with the
// react_to_task tool. A mark sits in the line's `reactions` under the bot's own key, one per bot, and is never a
// person's reaction: it answers nothing and starts no turn.

export const BOT_TASK_MARKS = {
  seen: "👀",
  ready: "🫡",
  understood: "👌",
  unsure: "🤔",
  done: "✅",
  stuck: "⚠️",
} as const;

export type BotTaskMark = keyof typeof BOT_TASK_MARKS;

/** The marks a bot chooses itself; the others follow the turn. */
export const BOT_CHOSEN_MARKS = ["ready", "understood", "unsure"] as const;
export type BotChosenMark = (typeof BOT_CHOSEN_MARKS)[number];

const BOT_KEY_PREFIX = "bot:";

/** The `by` of a bot's mark. A person's key never starts with "bot:" (it is "user" or an opaque key). */
export function botMarkKey(botId: string): string {
  return `${BOT_KEY_PREFIX}${botId}`;
}

export function isBotTaskMark(value: unknown): value is BotTaskMark {
  return typeof value === "string" && Object.hasOwn(BOT_TASK_MARKS, value);
}

export function isBotChosenMark(value: unknown): value is BotChosenMark {
  return typeof value === "string" && (BOT_CHOSEN_MARKS as readonly string[]).includes(value);
}

type Entry = { by: string; mark?: string; botId?: string };

/** Whether a reaction entry is a bot's mark rather than a person's reaction. */
export function isBotMarkEntry(entry: Entry): boolean {
  return entry.by.startsWith(BOT_KEY_PREFIX) && isBotTaskMark(entry.mark);
}

/** The mark `botId` holds on a line, if any. */
export function botMarkOf(reactions: readonly Entry[] | undefined, botId: string): BotTaskMark | undefined {
  const entry = reactions?.find((reaction) => reaction.by === botMarkKey(botId));
  return entry && isBotTaskMark(entry.mark) ? entry.mark : undefined;
}
