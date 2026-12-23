import { useMemo, useState } from "react";
import { MessagesSquare } from "lucide-react";
import { formatDateTime, formatTime } from "@/lib/clock-time";
import { t } from "@/lib/i18n";
import { isThreadLine } from "@/lib/room-thread-lines";
import type { Action, Group, Message } from "@/state/store";

const SHOWN = 3;

export interface RoomThreadSummary {
  rootId: string;
  excerpt: string;
  replies: number;
  lastReplyAt: number;
}

/** One entry per thread with at least one reply, newest reply first. A thread whose first message this page has not
 * loaded is left out, since its panel could not show that message. */
export function roomThreadSummaries(messages: readonly Pick<Message, "id" | "kind" | "text" | "at" | "threadRootId" | "replyCount">[]): RoomThreadSummary[] {
  const loaded = new Map<string, { count: number; lastAt: number }>();
  for (const message of messages) {
    if (!message.threadRootId || !isThreadLine(message)) continue;
    const entry = loaded.get(message.threadRootId);
    if (entry) { entry.count += 1; entry.lastAt = Math.max(entry.lastAt, message.at); }
    else loaded.set(message.threadRootId, { count: 1, lastAt: message.at });
  }
  return messages.flatMap((message) => {
    const replies = loaded.get(message.id);
    if (!replies || message.threadRootId) return [];
    const excerpt = (message.text ?? "").replace(/\s+/g, " ").trim();
    return [{ rootId: message.id, excerpt, replies: Math.max(message.replyCount ?? 0, replies.count), lastReplyAt: replies.lastAt }];
  }).sort((a, b) => b.lastReplyAt - a.lastReplyAt);
}

function replyTime(at: number, now = Date.now()): string {
  return new Date(at).toDateString() === new Date(now).toDateString() ? formatTime(at) : formatDateTime(at);
}

export function RoomThreadSummaries({ group, dispatch }: { group: Group; dispatch: (action: Action) => void }) {
  const summaries = useMemo(() => roomThreadSummaries(group.messages), [group.messages]);
  const [all, setAll] = useState(false);
  if (summaries.length === 0) return null;
  const shown = all ? summaries : summaries.slice(0, SHOWN);
  const more = summaries.length - shown.length;
  return (
    <div className="w-full px-5">
      <ul className="mb-1 flex flex-col" aria-label={t("room.threadSummary.label")} data-room-thread-summaries>
        {shown.map((summary) => (
          <li key={summary.rootId}>
            <button type="button" data-room-thread-summary={summary.rootId}
              onClick={() => dispatch({ type: "selectRoomThreadRoot", threadId: group.threadId, rootId: summary.rootId })}
              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-left text-[13px] hover:bg-raised/40">
              <MessagesSquare size={12} className="shrink-0 text-ink-secondary" aria-hidden />
              <span dir="auto" className="min-w-0 flex-1 truncate text-ink-secondary">{summary.excerpt}</span>
              <span className="shrink-0 tabular-nums text-ink-tertiary">
                {t("room.threadSummary.meta", {
                  replies: t(summary.replies === 1 ? "room.threadReplies.one" : "room.threadReplies.many", { count: summary.replies }),
                  time: replyTime(summary.lastReplyAt),
                })}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {more > 0 && (
        <button type="button" data-room-thread-summaries-more onClick={() => setAll(true)}
          className="mb-1 cursor-pointer px-2 text-[12px] text-ink-secondary hover:text-ink">
          {t(more === 1 ? "room.threadSummary.more.one" : "room.threadSummary.more.many", { count: more })}
        </button>
      )}
    </div>
  );
}
