// Tells the people of a group chat's thread about a reply in it: a person's line as it is saved, a bot's answer as its
// turn ends. Security: a notification carries the reply's words, so who may see the group chat is asked as it is sent.
import { personWait, personWrote } from "../../shared/person-wait.ts";
import type { Notification } from "../../shared/notification.ts";
import { buildThreadReplyNotifications } from "../notify.ts";
import { isPassText } from "../room-reply.ts";
import type { BotRecord, Message, Store } from "../store.ts";
import type { PersonView } from "./place-people.ts";

export interface ReplyPeople {
  /** Who wrote a person's line, as `forPerson` names them. */
  ofLine(line: Pick<Message, "sender">): string | null;
  /** What this person may see now; null for someone who is no longer here. */
  view(person: string): PersonView | null;
}

export interface ThreadRepliesDeps {
  store: Pick<Store, "activePath" | "bot" | "groupByThread" | "onChange">;
  /** The people as they are now, read once for each reply. */
  people(): ReplyPeople;
  /** What the writer of a person's line is called. */
  nameOf(threadId: string, line: Message): string;
  /** These words tag this person by name, which tells them already. */
  tagged(person: string, texts: readonly string[]): boolean;
  /** A question or approval of this bot in this conversation is this person's to answer. */
  asked(person: string, botId: string, threadId: string): boolean;
  notify(notification: Notification): void;
}

export function createThreadReplies(deps: ThreadRepliesDeps) {
  const { store } = deps;

  function personReplied(threadId: string, reply: Message): void {
    const room = store.groupByThread(threadId);
    if (!room) return;
    const lines = store.activePath(threadId);
    const starter = lines.find((line) => line.id === reply.threadRootId)?.from?.botId;
    const bots = [...new Set([...(starter ? [starter] : []), ...room.memberIds])].flatMap((id) => {
      const bot = room.memberIds.includes(id) ? store.bot(id) : null;
      return bot && !bot.hidden ? [bot] : [];
    });
    const people = deps.people();
    const sent = buildThreadReplyNotifications<Message>({
      room, threadId, lines, reply, who: deps.nameOf(threadId, reply), byPerson: true, personOf: people.ofLine,
      tell: (person) => {
        const view = people.view(person);
        if (!view?.thread(threadId) || deps.tagged(person, [reply.text ?? ""])) return null;
        return bots.find((bot) => view.bot(bot.id)) ?? null;
      },
    });
    for (const one of sent) deps.notify(one);
  }

  function botReplied(threadId: string, reply: Message, bot: BotRecord, startedAt = Infinity): void {
    const room = store.groupByThread(threadId);
    if (!room || !reply.threadRootId || isPassText(reply.text) || bot.notifications === false) return;
    const lines = store.activePath(threadId);
    const texts = reply.turnId
      ? lines.filter((line) => line.role === "bot" && line.kind === "text" && line.turnId === reply.turnId && line.from?.botId === bot.id).map((line) => line.text ?? "")
      : [reply.text ?? ""];
    const asks = lines.some((line) => line.from?.botId === bot.id && (line.at >= startedAt || (reply.turnId !== undefined && line.turnId === reply.turnId)) && personWait(line) !== null);
    const people = deps.people();
    const sent = buildThreadReplyNotifications<Message>({
      room, threadId, lines, reply, who: bot.name, byPerson: false, personOf: people.ofLine,
      tell: (person) => {
        const view = people.view(person);
        if (!view?.thread(threadId) || !view.bot(bot.id) || deps.tagged(person, texts)) return null;
        return asks && deps.asked(person, bot.id, threadId) ? null : bot;
      },
    });
    for (const one of sent) deps.notify(one);
  }

  const stop = store.onChange((change) => {
    if (change.type !== "message") return;
    const line = change.message;
    if (line.threadRootId && line.kind === "text" && personWrote(line)) personReplied(change.threadId, line);
  });

  return {
    /** A bot's turn in a room, which began at `startedAt`, ended with its answer saved. */
    turnEnded(threadId: string, turnId: string | undefined, bot: BotRecord, startedAt?: number): void {
      const reply = turnId && store.activePath(threadId).findLast((line) => line.role === "bot" && line.kind === "text" && line.turnId === turnId && line.turnTerminal === true && line.from?.botId === bot.id);
      if (reply) botReplied(threadId, reply, bot, startedAt);
    },
    /** The answer of a bot that works in another place was posted in a room. */
    posted(threadId: string, messageId: string): void {
      const reply = store.activePath(threadId).find((line) => line.id === messageId);
      const bot = reply?.from?.botId ? store.bot(reply.from.botId) : null;
      if (reply && bot) botReplied(threadId, reply, bot);
    },
    stop,
  };
}
