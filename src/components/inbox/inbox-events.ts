import { useMemo } from "react";
import type { InboxRow, InboxView } from "../../../shared/inbox";
import type { NotificationLogEntry, NotifyKind } from "../../../shared/notification";
import type { NeedsYouItem } from "../../../shared/today";
import { useInboxEveryEvent } from "@/lib/notification-preferences";
import { useNeedsYou } from "@/state/needs-you";
import { api, useStore, type Action } from "@/state/store";
import { type AttentionThread } from "../SidebarBotActivity";
import { threadRecency } from "../SidebarThreadRow";
import { inboxFixes, type InboxListItem } from "./inbox-view";

/** The Inbox files a line as its notification goes out, or up to an assistant's answer earlier. */
export const SAME_EVENT_MS = 10 * 60_000;

export const ASKS: ReadonlySet<NotifyKind> = new Set(["approval", "question", "sign-in", "secret"]);
const FAILURES: ReadonlySet<NotifyKind> = new Set(["routine-failed", "turn-failed", "incident"]);

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Whether an event says what a line says: its words whole, cut short, or followed by the assistant's answer. */
function sameWords(line: string, entry: NotificationLogEntry): boolean {
  const text = squash(line), said = squash(entry.body || entry.title);
  if (!text || !said) return false;
  return said === text || said.startsWith(`${text} → `) || (said.endsWith("…") && text.startsWith(said.slice(0, -1).trimEnd()));
}

export const nearest = (entries: readonly NotificationLogEntry[], at: number): NotificationLogEntry | undefined =>
  entries.reduce<NotificationLogEntry | undefined>((best, entry) => (!best || Math.abs(entry.at - at) < Math.abs(best.at - at) ? entry : best), undefined);

function eventsOfRow(row: InboxRow, inboxThread: string | null, entries: readonly NotificationLogEntry[]): NotificationLogEntry[] {
  const request = entries.filter((entry) => entry.requestId !== undefined && (entry.requestId === row.card?.requestId || entry.requestId === row.id));
  if (request.length) return request;
  const close = entries.filter((entry) => (entry.threadId === row.origin?.threadId || entry.threadId === inboxThread) && Math.abs(entry.at - row.at) <= SAME_EVENT_MS
    && (sameWords(row.text, entry) || (row.kind === "ask" && ASKS.has(entry.kind) && !entry.requestId)));
  const one = nearest(close, row.at);
  return one ? [one] : [];
}

function eventOfFix(item: NeedsYouItem, entries: readonly NotificationLogEntry[]): NotificationLogEntry | undefined {
  const kinds = item.kind === "question" ? ASKS : FAILURES;
  return nearest(entries.filter((entry) => entry.threadId === item.threadId && kinds.has(entry.kind)), item.at);
}

/** The events that no line in this view stands for, whether as a line (a settled one included) or as something to fix. */
export function unlistedEvents(entries: readonly NotificationLogEntry[], view: InboxView | null, needs: readonly NeedsYouItem[] | null): NotificationLogEntry[] {
  const listed = new Set<string>();
  for (const row of view?.rows ?? []) for (const entry of eventsOfRow(row, view?.threadId ?? null, entries)) listed.add(entry.id);
  for (const item of inboxFixes(needs, view)) {
    const entry = eventOfFix(item, entries);
    if (entry) listed.add(entry.id);
  }
  const waiting = new Set(needs?.flatMap((item) => (item.kind === "question" ? [item.threadId] : [])));
  const answered = (entry: NotificationLogEntry) => Boolean(view && needs && entry.requestId) && ASKS.has(entry.kind) && !waiting.has(entry.threadId);
  return entries.filter((entry) => !listed.has(entry.id))
    .map((entry) => (!entry.read && answered(entry) ? { ...entry, read: true } : entry));
}

const NO_EVENTS: NotificationLogEntry[] = [];

/** Every event as For your info lists it beside the Inbox's own lines; none unless the person asked for every event.
 * `unread`: the server still has an unread event, one that is not listed or shows as read included. */
export function useInboxEvents(view: InboxView | null): { shown: boolean; events: NotificationLogEntry[]; unread: boolean } {
  const { state } = useStore();
  const needs = useNeedsYou();
  const shown = useInboxEveryEvent();
  const events = useMemo(() => (shown ? unlistedEvents(state.notifications, view, needs) : NO_EVENTS), [shown, state.notifications, view, needs]);
  return { shown, events, unread: shown && state.notifications.some((entry) => !entry.read) };
}

export type InfoItem = InboxListItem | { kind: "event"; entry: NotificationLogEntry } | { kind: "thread"; thread: AttentionThread };

const timeOf = (item: InfoItem): number => (item.kind === "event" ? item.entry.at : item.kind === "thread" ? threadRecency(item.thread.task) : item.kind === "row" ? item.row.at : item.rows[0]!.at);

/** The news, the events and the unread conversations as one list, newest first. */
export const withEvents = (items: readonly InboxListItem[], events: readonly NotificationLogEntry[], threads: readonly AttentionThread[] = []): InfoItem[] =>
  [...items, ...events.map((entry): InfoItem => ({ kind: "event", entry })), ...threads.map((thread): InfoItem => ({ kind: "thread", thread }))].sort((a, b) => timeOf(b) - timeOf(a));

export const ALL_BOTS = "all";

/** The bots that the news, the events and the unread conversations come from, each once, by name. */
export function infoBots(rows: readonly InboxRow[], events: ReadonlyArray<Pick<NotificationLogEntry, "botId" | "botName">>): Array<{ id: string; name: string }> {
  const names = new Map<string, string>();
  for (const { botId, botName } of events) if (botId && !names.has(botId)) names.set(botId, botName);
  for (const { from } of rows) if (from.botId && !names.has(from.botId)) names.set(from.botId, from.name);
  return [...names].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Marks entries read on the server; if that fails, reloads the feed so the UI shows what the server has. */
export async function postNotificationRead(path: string, dispatch: (action: Action) => void): Promise<void> {
  try {
    await api(path, { method: "POST" });
    return;
  } catch {
    // The resync below shows what the server kept.
  }
  try {
    const { notifications } = await api<{ notifications?: unknown }>("/api/notifications");
    if (Array.isArray(notifications)) dispatch({ type: "notificationsHydrated", notifications });
  } catch {
    // Offline: the next hydration corrects the marks.
  }
}
