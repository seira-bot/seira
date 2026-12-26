/** The Bot API's public address and the command the app shows for it. The receiver that takes webhooks
 * (`<base>/hooks/…`) takes these calls too, so a Cloud and a self-hosted edge need no second route. */
export const BOT_API_KEY_PLACEHOLDER = "YOUR_KEY";
/** What a caller or a person is told on the Starter plan. */
export const BOT_API_UPGRADE = "Bot API comes with a higher plan. Upgrade this Cloud to use it.";

export function botApiEndpoint(hooksBaseUrl: string, botId: string): string {
  return `${hooksBaseUrl.replace(/\/+$/, "")}/hooks/api/bots/${encodeURIComponent(botId)}/messages`;
}

/** Runs as pasted in a POSIX shell: the key sits in double quotes, the JSON body in single quotes. */
export function botApiCurl(endpoint: string, key: string = BOT_API_KEY_PLACEHOLDER): string {
  return [
    `curl -X POST "${endpoint}" \\`,
    `  -H "Authorization: Bearer ${key}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{"message": "Hello! What can you do?"}'`,
  ].join("\n");
}

/** A Bot API answer: `reply` once the bot answered; otherwise what the caller should do next. */
export type BotApiReply =
  | { reply: string; thread: string }
  | { thread: string; status: "working" | "needs_approval" };

/** A Bot API answer for a run of one of the bot's saved automations. */
export type BotApiAutomationReply = {
  /** The run that was started, and where it stands. */
  run: { id: string; status: string };
  /** What the bot said: the run's own output, written by the bot's standing instructions. Null while it has said nothing. */
  output: string | null;
  /** The conversation the run posted to, so the caller can read it in the app. Null when it posted nowhere. */
  thread: string | null;
  /** The bot's voice: the id it speaks with, and whether it speaks its replies at all. Null when the bot has no voice. */
  voice: { id: string | null; speak: boolean } | null;
  /** The run stopped for the person: it asked something only they can answer. */
  needsPerson: boolean;
  /** "done" when the run has said all it will say; "working" while it is still going. */
  status: "done" | "working";
};
