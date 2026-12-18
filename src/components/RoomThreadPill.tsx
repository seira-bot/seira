import { MessagesSquare } from "lucide-react";
import { t } from "@/lib/i18n";
import type { Action, Message } from "@/state/store";

export function RoomThreadPill({ threadId, message, dispatch }: { threadId: string; message: Pick<Message, "id" | "replyCount">; dispatch: (action: Action) => void }) {
  const count = message.replyCount ?? 0;
  if (count <= 0) return null;
  return (
    <button type="button" className="ui-pill mt-1 cursor-pointer text-[13px]" data-room-thread-pill={message.id}
      onClick={() => dispatch({ type: "selectRoomThreadRoot", threadId, rootId: message.id })}>
      <MessagesSquare className="size-3.5" aria-hidden />
      {t(count === 1 ? "room.threadReplies.one" : "room.threadReplies.many", { count })}
    </button>
  );
}
