import type { Notification } from "../../shared/notification.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import { buildNotification, summarize } from "../notify.ts";
import type { BotRecord } from "../store.ts";

const INBOX_TEXT_MAX = 2_000;

/** The notification of a result that came back to a bot's chat, by the bot's own notification settings: an inbox that
 * `route` puts it in gets more of the text than the notification shows. Null when nobody is told. */
export function resultNotification(bot: BotRecord, threadId: string, text: string, route: (notification: Notification) => Notification | null): Notification | null {
  const short = buildNotification("done", { id: bot.id, name: bot.name, threadId, notifications: bot.notifications }, threadId, text, { avatarUrl: bot.avatarUrl });
  if (!short) return null;
  const clean = redactSecretsInText(text);
  const routed = route({ ...short, body: clean.length > INBOX_TEXT_MAX ? `${clean.slice(0, INBOX_TEXT_MAX - 1).trimEnd()}…` : clean });
  return routed && { ...routed, body: summarize(clean) };
}
