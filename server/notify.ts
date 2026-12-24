import type { Notification, NotifyKind } from "../shared/notification.ts";
import { personMentionExcerpt } from "../shared/person-mention.ts";
import { personWrote } from "../shared/person-wait.ts";
import { plainPreviewText } from "../shared/plain-preview.ts";
import type { WireMessage as Message } from "../shared/wire.ts";
import { conversationLanguage, serverLine, type ServerLineKey } from "./server-lines.ts";

export type { Notification, NotifyKind } from "../shared/notification.ts";

/** Fenced code stays out of a banner, as before; the rest of the Markdown becomes the readable line a lock screen shows. */
export function summarize(text: string, max = 140): string {
  const line = plainPreviewText(text.replace(/```[\s\S]*?```/g, " "));
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

export interface NotifyBot {
  id: string;
  name: string;
  threadId: string;
  notifications?: boolean;
}

export function buildSpendNotification(
  bot: Pick<NotifyBot, "id" | "name">,
  threadId: string,
  text: { title: string; body: string },
): Notification {
  return { kind: "spend", botId: bot.id, botName: bot.name, threadId, title: text.title, body: summarize(text.body, 200) };
}

/** Something Seira did on its own about `bot` that the person hears once, in one plain line. */
export function buildNoticeNotification(bot: Pick<NotifyBot, "id" | "name">, threadId: string, text: string): Notification {
  return { kind: "notice", botId: bot.id, botName: bot.name, threadId, title: bot.name, body: summarize(text, 240) };
}


const TITLE: Partial<Record<NotifyKind, ServerLineKey>> = {
  approval: "server.notify.approval",
  question: "server.notify.question",
  "routine-failed": "server.notify.routineFailed",
  "routine-deferred": "server.notify.routineDeferred",
  "turn-failed": "server.notify.turnFailed",
  incident: "server.notify.incident",
  "delegation-settled": "server.notify.delegationSettled",
  mention: "server.notify.mention",
  wait: "server.notify.wait",
};

export function buildNotification(
  kind: NotifyKind,
  bot: Omit<NotifyBot, "threadId"> & { threadId?: string },
  threadId: string,
  detail: string,
  extra?: { avatarUrl?: string; group?: { id: string; name: string }; site?: string; label?: string; app?: string; requestId?: string },
): Notification | null {
  if (bot.notifications === false) return null;

  const body = summarize(detail);
  const language = conversationLanguage(threadId);
  const who = extra?.group ? serverLine(language, "server.notify.inRoom", { bot: bot.name, room: extra.group.name }) : bot.name;
  const title = kind === "secret" ? serverLine(language, "server.notify.secret", { who, label: extra?.label ?? "" })
    : kind === "sign-in"
      ? extra?.app ? serverLine(language, "server.notify.connect", { who, app: extra.app })
        : extra?.site ? serverLine(language, "server.notify.signIn", { who, site: extra.site }) : serverLine(language, "server.notify.signInWebsite", { who })
      : serverLine(language, TITLE[kind] ?? "server.notify.done", { who });

  if ((kind === "done" || kind === "mention") && !body) return null;

  const notification: Notification = { kind, botId: bot.id, botName: bot.name, threadId, title, body };
  if (extra?.avatarUrl) notification.avatarUrl = extra.avatarUrl;
  if (extra?.group) notification.groupId = extra.group.id;
  if (extra?.requestId) notification.requestId = extra.requestId;
  return notification;
}

export function unaskedBotThread(
  task: { openedBy?: unknown } | undefined,
  path: readonly { role: string; kind: string; at: number; peerAsk?: { incident?: unknown } }[],
  assignedAt?: number,
): boolean {
  if (!task?.openedBy) return false;
  const asked = path.findLast((message) => message.role === "user" && message.kind === "text");
  if (!asked || (assignedAt !== undefined && asked.at < assignedAt)) return true;
  return Boolean(asked.peerAsk && !asked.peerAsk.incident);
}

type MentionSource = {
  activePath(threadId: string): readonly { role: string; kind: string; text?: string; turnId?: string; from?: { botId: string } }[];
  bot(id: string): { name: string; hidden?: boolean } | null | undefined;
};

export function buildMentionNotification(
  source: MentionSource,
  bot: Omit<NotifyBot, "threadId"> & { avatarUrl?: string },
  room: { id: string; name: string; dm?: boolean; memberIds: readonly string[] },
  turn: { threadId: string; turnId?: string; reply: string; profileName?: string },
): Notification | null {
  if (room.dm) return null;
  const texts = turn.turnId
    ? source.activePath(turn.threadId).filter((m) => m.role === "bot" && m.kind === "text" && m.turnId === turn.turnId && m.from?.botId === bot.id).map((m) => m.text ?? "")
    : [turn.reply];
  const botNames = room.memberIds.flatMap((id) => {
    const member = source.bot(id);
    return member && !member.hidden ? [member.name] : [];
  });
  for (const text of texts) {
    const excerpt = personMentionExcerpt(text, { profileName: turn.profileName, botNames });
    if (excerpt) return buildNotification("mention", { ...bot, threadId: turn.threadId }, turn.threadId, excerpt, { avatarUrl: bot.avatarUrl, group: room });
  }
  return null;
}

type ThreadLine = Pick<Message, "id" | "role" | "kind" | "text" | "threadRootId" | "peerAsk" | "relayed" | "via" | "automated">;

const ATTACHMENT_TAG = /<attached-(?:image|file)\b[^>]*>/gi;

function replyExcerptOf(text: string): string {
  const names = [...text.matchAll(ATTACHMENT_TAG)].flatMap(([tag]) => /\bname="([^"]*)"/i.exec(tag)?.[1] ?? []);
  return summarize(text.replace(ATTACHMENT_TAG, " ")) || summarize(names.join(", "));
}

/** One notification for each person who wrote the thread's first message or a reply in it, the reply's writer left out.
 * `tell` answers with the bot a person's notification names, or null for someone who gets none. */
export function buildThreadReplyNotifications<Line extends ThreadLine>(input: {
  room: { id: string; name: string; dm?: boolean };
  threadId: string;
  lines: readonly Line[];
  reply: Line;
  who: string;
  byPerson: boolean;
  personOf(line: Line): string | null;
  tell(person: string): (Pick<NotifyBot, "id" | "name"> & { avatarUrl?: string }) | null;
}): Notification[] {
  const { room, threadId, reply } = input;
  const rootId = reply.threadRootId;
  if (room.dm || !rootId) return [];
  const people = new Set<string>();
  for (const line of input.lines) {
    if (line.kind !== "text" || !personWrote(line) || (line.id !== rootId && line.threadRootId !== rootId)) continue;
    const person = input.personOf(line);
    if (person) people.add(person);
  }
  const writer = input.byPerson ? input.personOf(reply) : null;
  if (writer) people.delete(writer);
  const title = serverLine(conversationLanguage(threadId), "server.notify.threadReply", { who: input.who, room: room.name });
  const body = replyExcerptOf(reply.text ?? "");
  return [...people].flatMap((person) => {
    const bot = input.tell(person);
    return bot ? [{
      kind: "thread-reply" as const, botId: bot.id, botName: bot.name, threadId, title, body, groupId: room.id, forPerson: person, threadRootId: rootId,
      ...(input.byPerson ? { fromPerson: input.who } : bot.avatarUrl ? { avatarUrl: bot.avatarUrl } : {}),
    }] : [];
  });
}
