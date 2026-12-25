import type { Message } from "@/state/store";
import { splitTranscriptCitations } from "@/lib/citations";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
import { peerLine, peerRequest } from "@/lib/peer-message";
import { webhookMessageView } from "@/lib/webhook-message";

const LINE_LIMIT = 300;

/** What the person sent, as one line: their words, or without any the name of the one file or how many there are. */
export type PromptLine = { text: string } | { file: string } | { files: number };

export function promptLine(message: Pick<Message, "role" | "text" | "peerAsk" | "attachments">): PromptLine | null {
  if (message.role !== "user" || peerLine(message)) return null;
  const text = message.text ?? "";
  const task = webhookMessageView(text)?.task;
  const cited = splitTranscriptCitations(text);
  const attached = splitTranscriptAttachments(cited.display);
  const line = (task ?? attached.display).replace(/\s+/g, " ").trim();
  if (line) return { text: line.length > LINE_LIMIT ? `${line.slice(0, LINE_LIMIT)}…` : line };
  const names = [...attached.images, ...attached.files].map((file) => file.name);
  const files = names.length + cited.citations.length + (message.attachments?.length ?? 0);
  if (files === 0) return null;
  return files === 1 && names[0] ? { file: names[0] } : { files };
}

/** Stands for every row that still streams: it has no message yet, and it answers what is open at the end of the chat. */
export const LIVE_ROW = "live";

/** A routine's report, a line from someone else or a request from another bot: nobody in this chat asked for it. */
function unasked(message: Message, botId: string): boolean {
  return Boolean(message.automation || message.inbox || peerRequest(message, botId));
}

/**
 * One entry per message: the id of the person's message it answers, which is its own id for that message itself. After
 * a row that nobody asked for, only an answer that names its request belongs to one.
 */
export function promptOfRows(messages: readonly Message[], turnIds: ReadonlySet<string>, botId: string): Map<string, string> {
  const prompts = new Map<string, string>();
  let open: string | undefined;
  for (const message of messages) {
    if (turnIds.has(message.id) && !message.reaction) open = message.id;
    const closes = unasked(message, botId);
    if (closes) open = undefined;
    const named = !closes && message.requestMessageId && turnIds.has(message.requestMessageId) ? message.requestMessageId : undefined;
    const prompt = open ?? named;
    if (prompt) prompts.set(message.id, prompt);
  }
  if (open) prompts.set(LIVE_ROW, open);
  return prompts;
}

export interface DrawnRow {
  id: string;
  bottom: number;
}

/**
 * The person's message that the row at `line` answers, or null while that message itself is the row there. `rows` are
 * in reading order, with each row's bottom edge measured from the same origin as `line`.
 */
export function readingPrompt(rows: Iterable<DrawnRow>, promptOf: ReadonlyMap<string, string>, line: number): string | null {
  for (const row of rows) {
    if (row.bottom <= line) continue;
    const prompt = promptOf.get(row.id);
    return prompt === undefined || prompt === row.id ? null : prompt;
  }
  return null;
}
