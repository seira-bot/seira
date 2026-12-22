import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { SendHorizontal, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { prependComposerDraft, useDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { otherSpeaker } from "@/lib/own-profile";
import { useReactor } from "@/lib/cloud-guest";
import { formatTime, type Action, type Group, type Message } from "@/state/store";
import { ChatMarkdown } from "./ChatMarkdown";
import { sidePanelCls } from "./bot-panel/side-panel";
import { useGroupTagConfirm } from "./GroupTagConfirm";

const THREAD_LINE_KINDS = new Set<Message["kind"]>(["text", "widget", "app"]);

/** The thread's first message and its replies, in the order they were said. Only lines this page has loaded count. */
export function roomThreadLines(messages: readonly Message[], rootId: string): { root: Message | undefined; replies: Message[] } {
  return {
    root: messages.find((message) => message.id === rootId),
    replies: messages.filter((message) => message.threadRootId === rootId && THREAD_LINE_KINDS.has(message.kind)),
  };
}

/** A message a thread can start from or continue: the kinds the server accepts as a thread's first message, with words, and already saved. */
export function canReplyInThread(message: Pick<Message, "id" | "kind" | "text">): boolean {
  return THREAD_LINE_KINDS.has(message.kind) && Boolean(message.text?.trim()) && !message.id.startsWith("optimistic-");
}

/** Opens a message's thread in the panel and puts the cursor in its reply box. A reply line opens the thread it is in. */
export function replyInThread(dispatch: (action: Action) => void, threadId: string, message: Pick<Message, "id" | "threadRootId">): void {
  dispatch({ type: "selectRoomThreadRoot", threadId, rootId: message.threadRootId ?? message.id, focusRequest: Date.now() });
}

export function RoomThreadPanel({ group, rootId, focusRequest, dispatch }: { group: Group; rootId: string; focusRequest?: number; dispatch: (action: Action) => void }) {
  const { root, replies } = useMemo(() => roomThreadLines(group.messages, rootId), [group.messages, rootId]);
  const draftId = `room-thread:${group.threadId}:${rootId}`;
  const [draft, setDraft] = useDraft(draftId);
  const [alsoInRoom, setAlsoInRoom] = useState(false);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const threadId = group.threadId;
  const groupTag = useGroupTagConfirm(group);
  useEffect(() => { boxRef.current?.focus({ preventScroll: true }); }, [rootId, focusRequest]);

  const close = () => {
    dispatch({ type: "selectRoomThreadRoot", threadId, rootId: null });
    document.querySelector<HTMLElement>(`[data-room-thread-pill="${CSS.escape(rootId)}"]`)?.focus();
  };
  const send = (event?: FormEvent, confirmed = false) => {
    event?.preventDefault();
    const text = draft.trim();
    if (!text || !root) return;
    if (!confirmed && groupTag.asks(text)) return;
    dispatch({ type: "sendGroup", groupId: group.id, threadId, text, threadRootId: rootId, ...(alsoInRoom ? { alsoInRoom: true } : {}), onError: () => prependComposerDraft(draftId, text) });
    setDraft("");
    setAlsoInRoom(false);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    close();
  };
  const onBoxKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) send(event);
  };

  return (
    <>
    <aside data-room-thread-panel={rootId} aria-label={t("room.thread.title")} onKeyDown={onKeyDown} className={sidePanelCls(true, true)}>
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-hairline/40 ps-4 pe-2">
        <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ink">{t("room.thread.title")}</h2>
        <button type="button" data-room-thread-close className="ui-icon-button" aria-label={t("room.thread.close")} title={t("room.thread.close")} onClick={close}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {root ? <ThreadLine group={group} message={root} pinned /> : <p className="text-[13px] text-ink-secondary">{t("room.thread.missing")}</p>}
        <div className="my-3 flex items-center gap-2 text-[12px] text-ink-tertiary" role="separator">
          <span>{t(replies.length === 1 ? "room.threadReplies.one" : "room.threadReplies.many", { count: replies.length })}</span>
          <span className="h-px flex-1 bg-hairline" />
        </div>
        <ol className="flex flex-col gap-3" aria-label={t("room.thread.replies")}>
          {replies.map((reply) => <li key={reply.id}><ThreadLine group={group} message={reply} /></li>)}
        </ol>
      </div>
      <form onSubmit={send} className="flex shrink-0 flex-wrap items-end gap-2 border-t border-hairline/40 p-3">
        <textarea ref={boxRef} data-room-thread-box rows={2} value={draft} disabled={!root}
          onChange={(event) => setDraft(event.target.value)} onKeyDown={onBoxKeyDown}
          aria-label={t("room.thread.replyLabel")} placeholder={t("room.thread.replyPlaceholder")}
          className="min-h-9 flex-1 resize-none rounded-lg border border-hairline bg-composer px-3 py-2 text-[13px] leading-[18px] text-ink outline-none placeholder:text-ink-tertiary focus-visible:ring-2 focus-visible:ring-focus" />
        <button type="submit" data-room-thread-send className="ui-icon-button" disabled={!draft.trim() || !root}
          aria-label={t("room.thread.send")} title={t("room.thread.send")}>
          <SendHorizontal size={16} aria-hidden="true" className="rtl:-scale-x-100" />
        </button>
        <label className="flex basis-full cursor-pointer items-center gap-2 text-[12px] text-ink-secondary">
          <input type="checkbox" data-room-thread-also-room checked={alsoInRoom} disabled={!root}
            onChange={(event) => setAlsoInRoom(event.target.checked)} className="size-3.5 accent-accent" />
          {t("room.thread.alsoSendToRoom")}
        </label>
      </form>
    </aside>
    {groupTag.dialog(() => send(undefined, true), boxRef)}
    </>
  );
}

function ThreadLine({ group, message, pinned = false }: { group: Group; message: Message; pinned?: boolean }) {
  const reactor = useReactor();
  const user = message.role === "user";
  const name = user ? otherSpeaker(message, reactor !== "user" ? reactor : null) ?? t("chat.you") : message.from?.name ?? group.name;
  return (
    <article data-room-thread-line={message.id} data-pinned={pinned ? "" : undefined} className={cn("min-w-0", pinned && "rounded-xl border border-hairline/40 p-3")}>
      <div className="mb-0.5 flex items-baseline gap-2">
        <span className="truncate text-[13px] font-semibold text-ink-secondary">{name}</span>
        <span className="shrink-0 text-[12px] tabular-nums text-ink-tertiary">{formatTime(message.at)}</span>
      </div>
      <div className="text-[13px] leading-[18px] text-ink [overflow-wrap:anywhere]">
        {user ? <p className="whitespace-pre-wrap">{message.text}</p> : <ChatMarkdown text={message.text ?? ""} message={{ threadId: group.threadId, messageId: message.id }} />}
      </div>
    </article>
  );
}
