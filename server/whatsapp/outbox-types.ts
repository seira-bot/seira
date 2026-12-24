/** A message that a bot is about to send. */
export type OutboxMessage = {
  numberId: string;
  chat: string;
  id: string;
  bot: string;
  text: string;
  /** The address of the number itself. */
  self: string;
  /** For a chat with disappearing messages. */
  expiresInMs?: number;
  /** Set when the message starts a chat: how many chats bots may start with this number in one day. */
  dailyLimit?: number;
};

export type Prepared = { ok: true } | { ok: false; reason: "limit"; againAt: number } | { ok: false; reason: "gone" };

export type SettledSend = "sent" | "failed" | "never_left";

export type SentMessage = { bot: string; at: number };

/** `detail` is the id of the bot. For a handoff it is `<from> <to>`. `given`: the person gave a chat to the bot. */
export type ActivityRow = { at: number; event: "sent" | "unsent" | "handoff" | "given"; detail: string };

/** The day of the limit is the day of this computer. */
export function startOfDay(at: number): number {
  const day = new Date(at);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
}

export function startOfNextDay(at: number): number {
  const day = new Date(at);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
}
