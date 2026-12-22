import { CornerDownRight, MessagesSquare } from "lucide-react";
import { t } from "@/lib/i18n";
import type { Action, Message } from "@/state/store";

/** The thread replies on this page, per root: a reply that arrives after the page loaded counts at once. */
export function loadedThreadReplies(messages: readonly Pick<Message, "threadRootId">[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { threadRootId } of messages) if (threadRootId) counts.set(threadRootId, (counts.get(threadRootId) ?? 0) + 1);
  return counts;
}

export function RoomThreadPill({ threadId, message, loaded = 0, dispatch }: { threadId: string; message: Pick<Message, "id" | "replyCount">; loaded?: number; dispatch: (action: Action) => void }) {
  const count = Math.max(message.replyCount ?? 0, loaded);
  if (count <= 0) return null;
  return (
    <button type="button" className="ui-pill mt-1 cursor-pointer text-[13px]" data-room-thread-pill={message.id}
      onClick={() => dispatch({ type: "selectRoomThreadRoot", threadId, rootId: message.id })}>
      <MessagesSquare className="size-3.5" aria-hidden />
      {t(count === 1 ? "room.threadReplies.one" : "room.threadReplies.many", { count })}
    </button>
  );
}

/** The room shows a thread reply only when the person also sent it to the room. */
export function shownInRoom(message: Pick<Message, "threadRootId" | "alsoInRoom">): boolean {
  return !message.threadRootId || message.alsoInRoom === true;
}

export function RoomThreadCopyLink({ threadId, rootId, dispatch }: { threadId: string; rootId: string; dispatch: (action: Action) => void }) {
  return (
    <button type="button" data-room-thread-copy={rootId} title={t("room.thread.openFromCopy")}
      className="mt-1 flex cursor-pointer items-center gap-1 rounded-md px-1 text-[12px] text-ink-secondary hover:text-ink focus-visible:ring-2 focus-visible:ring-focus"
      onClick={() => dispatch({ type: "selectRoomThreadRoot", threadId, rootId })}>
      <CornerDownRight className="size-3.5 rtl:-scale-x-100" aria-hidden />
      {t("room.thread.sentFromThread")}
    </button>
  );
}

/** The thread a reply to this message joins: the thread it is in, or its own thread once it has replies. */
export function replyThreadRoot(message: Pick<Message, "id" | "threadRootId" | "replyCount">): string | undefined {
  return message.threadRootId ?? ((message.replyCount ?? 0) > 0 ? message.id : undefined);
}
