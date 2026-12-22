// The questions and approvals already answered in the conversations a viewer may see, for the "Decided" list of a phone.
// Read from the cards themselves: a card stays as long as its conversation, and the list goes back 30 days at most.
import { isPersistentQuestionCard } from "../shared/ask-question.ts";
import { ANSWERED_ASKS_WINDOW_MS, type AnsweredAsk } from "../shared/today.ts";
import type { CardAnswerer, OptionCardData } from "../shared/wire.ts";
import { answeredCardRows } from "./message-db.ts";
import { redactSecretsInText } from "./redact.ts";
import { plainTitle, questionText, reportAccess, threadOwners, type TodaySources, type TodayViewer } from "./today.ts";

const ANSWER_CHARS = 2_000;

/** Everything a plain question or approval card holds. A card with any other field (a sign-in, a setting, a proposal, a
 * card kind added later) can hold words that are not for a list, so it is left out. */
const PLAIN_FIELDS: ReadonlySet<string> = new Set<keyof OptionCardData>([
  "title", "subtitle", "summaryCode", "summaryParams", "options", "requestType", "answered", "answeredText", "answeredBy", "dismissed",
  "requestId", "tool", "held", "heldCode", "allowKey", "allowSession", "commandAllowlist", "approvalScope", "questionRequest", "fixedOptions",
  "outboundRequest",
]);

/** A tool's name as an engine or an MCP server gives it. Some engines put a sentence there, which can hold the command. */
const TOOL_NAME = /^[\w.:-]{1,128}$/u;

const answerer = (by: CardAnswerer | undefined): AnsweredAsk["answeredBy"] =>
  by ? { kind: by.kind, ...("name" in by ? { name: by.name } : {}) } : undefined;

/** What was asked and how it ended, or null for a card that is not a plain one, or that nobody answered. */
function answeredAs(card: OptionCardData): Pick<AnsweredAsk, "kind" | "title" | "tool" | "answer" | "text"> | null {
  if (!card.requestId || card.dismissed || Object.keys(card).some((key) => !PLAIN_FIELDS.has(key))) return null;
  if (card.answered === "answer") {
    if (!isPersistentQuestionCard(card) || card.answeredText === undefined) return null;
    const text = redactSecretsInText(card.answeredText);
    return { kind: "question", title: redactSecretsInText(questionText(card)), answer: "answer", text: text.length > ANSWER_CHARS ? `${text.slice(0, ANSWER_CHARS - 1)}…` : text };
  }
  // A question that ended without an answer is settled as denied; nobody approved or refused anything.
  if ((card.answered !== "allow" && card.answered !== "deny") || isPersistentQuestionCard(card)) return null;
  // The title names the kind of action. What it would do is tool input, which stays in the conversation.
  return { kind: "approval", title: plainTitle(card.title), ...(card.tool && TOOL_NAME.test(card.tool) ? { tool: card.tool } : {}), answer: card.answered };
}

/** The newest `limit` answered asks this viewer may see. The limit counts only those. */
export function answeredAsks(sources: TodaySources, viewer: TodayViewer, limit: number, now = Date.now()): AnsweredAsk[] {
  const owners = threadOwners(sources);
  const { seen } = reportAccess(sources, viewer, owners, now);
  const items: AnsweredAsk[] = [];
  // A routine copies its card into the chat it reports to, and this viewer may see one of the two or both.
  const listed = new Set<string>();
  for (const row of answeredCardRows(now - ANSWERED_ASKS_WINDOW_MS)) {
    if (items.length >= limit) break;
    const botId = row.fromBotId ?? owners.get(row.threadId)?.botId;
    if (!botId || !seen(row.threadId, row.at) || (viewer.asks && !viewer.asks(botId, row.threadId))) continue;
    let card: OptionCardData;
    try { card = JSON.parse(row.card) as OptionCardData; } catch { continue; }
    const answered = answeredAs(card);
    const original = row.copyOf ?? row.id;
    if (!answered || listed.has(original)) continue;
    listed.add(original);
    const by = answerer(card.answeredBy);
    items.push({ id: row.id, at: row.at, botId, threadId: row.threadId, ...answered, ...(by ? { answeredBy: by } : {}) });
  }
  return items;
}
