import { useEffect, useMemo, useRef, useState, type ComponentProps, type FormEvent, type KeyboardEvent } from "react";
import { SendHorizontal, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { composeMessage, splitTranscriptAttachments } from "@/lib/composer-attachments";
import { appendDraftAttachments, keepDraftWorkspace, prependComposerDraft, useComposerDraft } from "@/lib/drafts";
import { roomTakesImages } from "@/lib/group-routing";
import { t } from "@/lib/i18n";
import { mentionPicksFor, restoreMentionPicks } from "@/lib/mention-picks";
import { otherSpeaker } from "@/lib/own-profile";
import { useReactor } from "@/lib/cloud-guest";
import { formatTime, useStore, type Action, type Bot, type Group, type Message } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { useLiveToolIds } from "@/hooks/use-live-tool-ids";
import { useThreadRepliesRead, useThreadRootLoaded } from "@/hooks/use-room-thread";
import { groupActivityRuns } from "@/lib/activity-runs";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { useAdvancedMode } from "@/lib/interface-mode";
import { roomActivityVisible } from "@/lib/room-activity";
import { roomRunTraces } from "@/lib/room-run-traces";
import { isThreadLine } from "@/lib/room-thread-lines";
import { roomThreadWorking } from "@/lib/room-threads";
import { imeComposing } from "@/lib/send-key";
import { serializeThreadRefs } from "@/lib/thread-refs";
import { useRoomRetry } from "@/lib/use-room-retry";
import { isCancelledTranscriptRow } from "../../shared/client-cancel";
import { ActivityRun } from "./ActivityRun";
import { AttachmentGallery } from "./AttachmentGallery";
import { BugOfferLine } from "./BugOffer";
import { BugReportNote } from "./BugReportNote";
import { CancelledTurnRow } from "./CancelledTurnRow";
import { ChatMarkdown } from "./ChatMarkdown";
import { ComposerAttachments } from "./ComposerAttachments";
import { AttachButton } from "./ComposerPlusMenu";
import { DigestChip } from "./DigestChip";
import { MentionMenu } from "./MentionMenu";
import { MentionTextarea } from "./MentionTextarea";
import { RoomActivityRow } from "./RoomToolChip";
import { sidePanelCls } from "./bot-panel/side-panel";
import { useGroupTagConfirm } from "./GroupTagConfirm";
import { PersonMarkdown } from "./PersonMarkdown";
import { useThreadRefs } from "./ThreadRefs";
import { useComposerFiles } from "./use-composer-files";
import { useMentionPicker } from "./use-mention-picker";

type Tagged = Pick<ComponentProps<typeof MentionTextarea>, "peers" | "everyone">;

/** The thread's first message, its replies, and its rows: the replies with the tool steps and digests of the turns that
 * gave them, in the order they came. Only lines this page has loaded count. */
export function roomThreadLines(messages: readonly Message[], rootId: string): { root: Message | undefined; replies: Message[]; rows: Message[] } {
  const rows = messages.filter((message) => message.threadRootId === rootId && (isThreadLine(message) || message.kind === "activity" || message.kind === "digest"));
  return {
    root: messages.find((message) => message.id === rootId),
    replies: rows.filter(isThreadLine),
    rows,
  };
}

/** A message a thread can start from or continue: the kinds the server accepts as a thread's first message, with words, and already saved. */
export function canReplyInThread(message: Pick<Message, "id" | "kind" | "text">): boolean {
  return isThreadLine(message) && Boolean(message.text?.trim()) && !message.id.startsWith("optimistic-");
}

/** Opens a message's thread in the panel and puts the cursor in its reply box. A reply line opens the thread it is in. */
export function replyInThread(dispatch: (action: Action) => void, threadId: string, message: Pick<Message, "id" | "threadRootId">): void {
  dispatch({ type: "selectRoomThreadRoot", threadId, rootId: message.threadRootId ?? message.id, focusRequest: Date.now() });
}

export function RoomThreadPanel({ group, members, rootId, focusRequest, dispatch }: { group: Group; members: Bot[]; rootId: string; focusRequest?: number; dispatch: (action: Action) => void }) {
  const { root, replies, rows } = useMemo(() => roomThreadLines(group.messages, rootId), [group.messages, rootId]);
  const looking = useThreadRootLoaded(group, rootId, root !== undefined, dispatch);
  useThreadRepliesRead(group.threadId, rootId, dispatch);
  const draftId = `room-thread:${group.threadId}:${rootId}`;
  const [draft, setDraft, attachments, setAttachments] = useComposerDraft(draftId);
  const [caret, setCaret] = useState(0);
  const { threads, currentBotId } = useThreadRefs();
  const instances = useStoreSelector((s) => s.instances);
  const [alsoInRoom, setAlsoInRoom] = useState(false);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const paneRef = useRef<HTMLElement>(null);
  const threadId = group.threadId;
  const groupTag = useGroupTagConfirm(group);
  const picks = mentionPicksFor(draftId);
  const allowImages = roomTakesImages(draft, members, group, instances, picks.ids(draft));
  const edit = (next: string, at: number) => { setDraft(next); setCaret(at); };
  const mention = useMentionPicker({ text: draft, caret, onEdit: edit, inputRef: boxRef, picks, group, members });
  const tagged: Tagged = { peers: mention.peers, everyone: mention.everyone };
  const files = useComposerFiles({ draftId, text: draft, caret, onEdit: edit, attachments, setAttachments, allowImages, inputRef: boxRef });
  const hasContent = Boolean(draft.trim()) || attachments.length > 0;
  useEffect(() => { boxRef.current?.focus({ preventScroll: true }); }, [rootId, focusRequest]);

  const close = () => {
    dispatch({ type: "selectRoomThreadRoot", threadId, rootId: null });
    document.querySelector<HTMLElement>(`[data-room-thread-pill="${CSS.escape(rootId)}"]`)?.focus();
  };
  const send = (event?: FormEvent, confirmed = false) => {
    event?.preventDefault();
    if (!hasContent || !root || files.pending) return;
    if (!allowImages && attachments.some((attachment) => attachment.kind === "image")) return files.fail(t("composer.error.noImages"));
    const text = composeMessage(serializeThreadRefs(draft, threads, currentBotId), attachments);
    const mentions = picks.ids(text);
    if (!confirmed && groupTag.asks(text, mentions)) return;
    const inPlace = keepDraftWorkspace(), words = draft.trim();
    const onError = () => {
      inPlace(() => {
        if (words) prependComposerDraft(draftId, words);
        appendDraftAttachments(draftId, attachments);
      });
      restoreMentionPicks(draftId, mentions);
      if (alsoInRoom) setAlsoInRoom(true);
    };
    dispatch({ type: "sendGroup", groupId: group.id, threadId, text, mentions, threadRootId: rootId, ...(alsoInRoom ? { alsoInRoom: true } : {}), onError });
    setDraft("");
    setAttachments([]);
    picks.clear();
    setAlsoInRoom(false);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || imeComposing(event.nativeEvent)) return;
    // An open image preview is a portal: its keys come up here too, but Esc is for the preview.
    if (!event.currentTarget.contains(event.target as Node)) return;
    event.preventDefault();
    close();
  };
  const onBoxKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (imeComposing(event.nativeEvent) || mention.keyDown(event)) return;
    if (event.key === "Enter" && !event.shiftKey) send(event);
  };

  return (
    <>
    <aside ref={paneRef} data-file-drop-zone={root ? "" : undefined} data-room-thread-panel={rootId} aria-label={t("room.thread.title")} onKeyDown={onKeyDown} className={sidePanelCls(true, true)}>
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-hairline/40 ps-4 pe-2">
        <h2 className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ink">{t("room.thread.title")}</h2>
        <button type="button" data-room-thread-close className="ui-icon-button" aria-label={t("room.thread.close")} title={t("room.thread.close")} onClick={close}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {root ? <ThreadLine group={group} message={root} tagged={tagged} pinned /> : <p className="text-[13px] text-ink-secondary">{t(looking ? "history.loading" : "room.thread.missing")}</p>}
        <div className="my-3 flex items-center gap-2 text-[12px] text-ink-tertiary" role="separator">
          <span>{t(replies.length === 1 ? "room.threadReplies.one" : "room.threadReplies.many", { count: replies.length })}</span>
          <span className="h-px flex-1 bg-hairline" />
        </div>
        <ol className="flex flex-col gap-3" aria-label={t("room.thread.replies")}>
          <ThreadRows group={group} rows={rows} tagged={tagged} dispatch={dispatch} />
        </ol>
      </div>
      <form data-room-thread-form onSubmit={send} className="shrink-0 border-t border-hairline/40 p-3">
        {root && (
          <div className={cn(attachments.length > 0 && "-me-2 max-h-52 overflow-y-auto pe-2 pt-2")}>
            <ComposerAttachments {...files.tray} dropZone={paneRef} />
          </div>
        )}
        <div className="relative flex items-end gap-1">
          <MentionMenu {...mention.menu} />
          <input {...files.picker} />
          <AttachButton onClick={files.browse} disabled={!root} anchored={false} />
          <MentionTextarea inputRef={boxRef} {...tagged} data-room-thread-box rows={2} value={draft} disabled={!root} dir="auto"
            onChange={(event) => { edit(event.target.value, event.target.selectionStart); mention.reopen(); }}
            onKeyDown={onBoxKeyDown} onKeyUp={(event) => setCaret(event.currentTarget.selectionStart)} onClick={(event) => setCaret(event.currentTarget.selectionStart)}
            onPaste={files.onPaste}
            aria-label={t("room.thread.replyLabel")} placeholder={t("room.thread.replyPlaceholder")}
            wrapperClassName="rounded-lg border border-hairline bg-composer focus-within:ring-2 focus-within:ring-focus"
            className="block min-h-9 w-full resize-none bg-transparent px-3 py-2 text-[13px] leading-[18px] outline-none placeholder:text-ink-tertiary" />
          <button type="submit" data-room-thread-send className="ui-icon-button" disabled={!hasContent || !root || files.pending}
            aria-label={t("room.thread.send")} title={t("room.thread.send")}>
            <SendHorizontal size={16} aria-hidden="true" className="rtl:-scale-x-100" />
          </button>
        </div>
        <label className="mt-2 flex cursor-pointer items-center gap-2 text-[12px] text-ink-secondary">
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

function ThreadRows({ group, rows, tagged, dispatch }: { group: Group; rows: Message[]; tagged: Tagged; dispatch: (action: Action) => void }) {
  const { state } = useStore();
  const advanced = useAdvancedMode();
  const showToolCalls = showToolCallsEnabled(state.config, advanced);
  const busy = roomThreadWorking(group, group.threadId);
  const liveTools = useLiveToolIds(group.messages, { busy, turnStartedAt: group.turnStartedAt });
  const retryOf = useRoomRetry(group, group.messages, busy, dispatch);
  const items = useMemo(() => groupActivityRuns(rows.filter((row) =>
    row.kind === "activity" ? roomActivityVisible(row, showToolCalls) : row.kind !== "digest" || showToolCalls)), [rows, showToolCalls]);
  const traces = useMemo(() => advanced && showToolCalls ? roomRunTraces(items, rows) : null, [advanced, showToolCalls, items, rows]);
  const step = (message: Message) => <RoomActivityRow message={message} roomId={group.id} threadId={group.threadId} live={liveTools.has(message.id)} />;
  return items.map((item) => {
    if (item.kind === "run") {
      return (
        <li key={item.id} data-room-thread-step={item.id}>
          <ActivityRun flush messages={item.messages} trace={traces?.byRun.get(item.id)}>
            {item.messages.map((message) => <div key={message.id} className="contents">{step(message)}</div>)}
          </ActivityRun>
        </li>
      );
    }
    const { message } = item;
    if (isCancelledTranscriptRow(message)) return <li key={message.id} data-room-thread-step={message.id}><CancelledTurnRow onRetry={retryOf(message)} /></li>;
    if (message.kind === "activity") return <li key={message.id} data-room-thread-step={message.id}>{step(message)}</li>;
    if (message.kind === "digest") return traces?.absorbed.has(message.id) ? null : <li key={message.id} data-room-thread-step={message.id}><DigestChip message={message} /></li>;
    return <li key={message.id}><ThreadLine group={group} message={message} tagged={tagged} /></li>;
  });
}

function ThreadLine({ group, message, tagged, pinned = false }: { group: Group; message: Message; tagged: Tagged; pinned?: boolean }) {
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
        {user ? <PersonLine group={group} message={message} tagged={tagged} /> : <ChatMarkdown text={message.text ?? ""} message={{ threadId: group.threadId, messageId: message.id }} />}
      </div>
    </article>
  );
}

function PersonLine({ group, message, tagged }: { group: Group; message: Message; tagged: Tagged }) {
  const { display, images, files } = useMemo(() => splitTranscriptAttachments(message.text ?? ""), [message.text]);
  return (
    <>
      {images.length + files.length > 0 && <AttachmentGallery images={images} files={files} message={{ threadId: group.threadId, messageId: message.id }} className={display ? undefined : "mb-0"} />}
      {display && <div className="whitespace-pre-wrap"><PersonMarkdown text={display} {...tagged} /></div>}
      {message.bugOffer ? <BugOfferLine message={message} /> : message.bugReport && <BugReportNote report={message.bugReport} />}
    </>
  );
}
