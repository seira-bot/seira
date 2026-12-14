import { createHash } from "node:crypto";
import type { ReviewChange, ReviewMessage } from "./skill-review.ts";

export interface ReviewConversation {
  messages: readonly ReviewMessage[];
  room: boolean;
  projectId?: string;
}

export interface Evidence {
  userId: string;
  replyId: string;
  turnId: string;
  steps: number;
  correction: boolean;
  projectId?: string;
}

export function evidenceRecord(value: unknown): value is Evidence {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<Evidence>;
  return typeof v.userId === "string" && typeof v.replyId === "string" && typeof v.turnId === "string"
    && typeof v.steps === "number" && Number.isSafeInteger(v.steps) && v.steps >= 0 && typeof v.correction === "boolean"
    && (v.projectId === undefined || typeof v.projectId === "string");
}

const temporary = /\b(?:this time|just (?:this|once|today)|only (?:today|this time)|for now|for (?:this|today['’]s) (?:one|task|report|run|message|request) only|one[- ]off|kali ini|sekali (?:ini|saja)|saat ini saja|hari ini (?:saja|aja)|untuk sekarang|sementara|jangan (?:di)?(?:ingat|simpan|pelajari)|do not (?:save|remember|learn)|don['’]t (?:save|remember|learn))\b/i;
const preference = /^(?:please |tolong )?(?:my name is|i (?:am|live|like|prefer|love)|i['’]m|nama saya|saya (?:suka|tinggal|adalah)|aku (?:suka|tinggal)|panggil saya|call me)\b/i;
const durable = /\b(?:always|never|from now on|going forward|every time|in (?:the )?future|next time|make (?:it|this) (?:the )?default|stop doing|remember (?:to|this procedure|this rule)|mulai sekarang|seterusnya|ke depannya|kedepannya|lain kali|selalu|setiap kali|jangan pernah|jangan .{1,55} lagi|biasakan|jadikan (?:ini )?(?:aturan|standar|default)|ingat untuk)\b/i;
const projectRule = /\b(?:this|current|our|for (?:the|a)) (?:repo(?:sitory)?|project|workspace|client)\b|\b(?:proyek|projek|repo(?:sitori)?|klien|project|workspace) (?:ini|tersebut|kita)\b|\b(?:di|untuk|in|for) (?:proyek|projek|repo(?:sitory)?|project|klien|client) \S+/i;

function person(message: ReviewMessage) {
  return message.role === "user" && message.kind === "text" && Boolean(message.text?.trim())
    && !message.automated && !message.peerAsk && !message.aside && !message.fromApp && !message.handoff
    && !message.fromTodo && !message.relayed && !message.requestCancelled && !message.reaction
    && (message.via !== "api" || message.apiAsOwner);
}

export function lessonSignal(text: string) {
  const line = text.trim().replace(/\s+/g, " ");
  if (temporary.test(line)) return "temporary";
  if (preference.test(line) && !durable.test(line)) return "preference";
  if (projectRule.test(line)) return "project";
  return durable.test(line) ? "correction" : "ordinary";
}

export function turnEvidence(conversation: ReviewConversation, botId: string, turnId: string, steps: number): Evidence | undefined {
  const { messages, room, projectId } = conversation;
  const index = messages.findLastIndex((m) => m.turnId === turnId && m.role === "bot" && m.kind === "text"
    && (!room || m.from?.botId === botId));
  const reply = messages[index];
  if (!reply?.id || reply.turnSucceeded === false) return;
  const user = messages.slice(0, index).findLast((m) => reply.requestMessageId ? m.id === reply.requestMessageId : m.role === "user");
  if (!user?.id || !person(user)) return;
  const signal = lessonSignal(user.text!);
  if (signal === "temporary" || signal === "preference") return;
  const correction = signal === "correction" || (signal === "project" && durable.test(user.text!));
  if (steps === 0 && !correction) return;
  return { userId: user.id, replyId: reply.id, turnId, steps, correction, projectId };
}

export function activeEvidence(conversation: ReviewConversation, turns: Evidence[]) {
  const ids = new Set(conversation.messages.map((m) => m.id));
  return turns.filter((e) => e.projectId === conversation.projectId && ids.has(e.userId) && ids.has(e.replyId));
}

export function reviewWindow(conversation: ReviewConversation, turns: Evidence[], botId: string) {
  const { messages } = conversation;
  if (!turns.length) return messages;
  const users = new Set(turns.map((e) => e.userId));
  const ids = new Set(turns.map((e) => e.turnId));
  return messages.filter((m) => {
    if (m.role === "user") return m.id && users.has(m.id);
    if (m.card?.skillRequest?.botId === botId && feedback(m)) return true;
    return m.turnId && ids.has(m.turnId) && (!conversation.room || m.from?.botId === botId);
  });
}

export function feedback(message: ReviewMessage) {
  if (message.card?.undone) return "undone";
  if (message.card?.answered && message.card.answered !== "allow") return "rejected";
  return undefined;
}

const normalized = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();

export function repeatsRejection(messages: readonly ReviewMessage[], botId: string, change: ReviewChange): boolean {
  const target = change.evidenceId ? messages.findIndex((message) => message.id === change.evidenceId) : -1;
  const hash = createHash("sha256").update(change.skillMd).digest("hex");
  return messages.some((message, i) => {
    const request = message.card?.skillRequest;
    if (request?.botId !== botId || request.name !== change.name || !feedback(message)) return false;
    if (i < target && durable.test(messages[target]!.text ?? "")) return false;
    if (request.preview) return normalized(request.preview) === normalized(change.skillMd);
    return !request.sha256 || request.sha256 === hash;
  });
}

export function procedureKey(markdown: string) {
  const body = markdown.replace(/^---\s*\n[\s\S]*?\n---\s*/, "").replace(/^# [^\n]*\n/, "");
  return normalized(body);
}

export function reviewScope(messages: readonly ReviewMessage[], change: ReviewChange) {
  if (change.scope === "project" || messages.some((m) => m.role === "user" && projectRule.test(m.text ?? ""))) return "project";
  return "bot";
}
