import { useEffect, useRef, useState } from "react";
import { ArrowUp } from "lucide-react";
import { useCanWriteIn } from "@/lib/cloud-guest";
import { cn } from "@/lib/cn";
import { composerTakesFocusOnOpen } from "@/lib/composer-attachments";
import { markDraftEdited, prependComposerDraft, restoredRequestText, restoredSendId, useComposerChannelMode, useComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import type { SavedChat } from "@/lib/saved-copy";
import { queueMessage } from "@/lib/saved-copy-page";
import { sendsMessage, useSendKey } from "@/lib/send-key";
import { noteSavedDraft } from "@/state/saved-draft-chat";
import { SIMPLE_COMPOSER } from "./composer-simple";

const ROUND = "flex size-8 shrink-0 items-center justify-center rounded-full disabled:cursor-not-allowed disabled:opacity-50";
const FIELD = "block max-h-[11rem] min-h-[22px] w-full resize-none overflow-y-auto bg-transparent text-[15px] leading-[22px] text-ink placeholder:text-ink-tertiary focus:outline-none disabled:cursor-not-allowed [field-sizing:content]";

/** The composer of the saved view. It shares the live composer's draft, so the text is still there when that takes over. */
export function SavedComposer({ chat, room, listed }: { chat: SavedChat | null; room: boolean; listed: boolean }) {
  const canWrite = useCanWriteIn(chat?.threadId ?? "") !== false;
  return (
    <div className="mx-auto w-full max-w-[50rem] shrink-0 px-4 pb-4">
      {chat?.threadId && listed && canWrite ? <Field chat={chat} threadId={chat.threadId} room={room} /> : <Closed />}
    </div>
  );
}

function Closed() {
  const later = t("savedCopy.whenConnected");
  return (
    <div title={later} className={cn("rounded-[22px]", SIMPLE_COMPOSER)}>
      <textarea disabled rows={1} dir="auto" aria-label={later} placeholder={later} className={FIELD} />
      <div className="flex justify-end">
        <button type="button" disabled aria-label={later} className={cn(ROUND, "bg-ink/[0.08] text-ink-secondary")}><ArrowUp size={18} aria-hidden="true" /></button>
      </div>
    </div>
  );
}

function Field({ chat, threadId, room }: { chat: SavedChat; threadId: string; room: boolean }) {
  const draftId = `${room ? "group" : "bot"}:${chat.ownerId}:${threadId}`;
  const [text, setText, attachments] = useComposerDraft(draftId);
  const [mode] = useComposerChannelMode(draftId);
  const [refused, setRefused] = useState(false);
  const sendKey = useSendKey(), input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    // Words from before a reload count as typed here, too.
    if (text) noteSavedDraft({ ownerId: chat.ownerId, threadId });
  }, []);
  useEffect(() => {
    if (window.matchMedia?.("(hover: none) and (pointer: coarse)").matches) return;
    const field = input.current;
    if (!field || !composerTakesFocusOnOpen(document.activeElement, field)) return;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }, []);
  // Only plain words can wait: files, a goal and commands need the live app.
  const plain = attachments.length === 0 && mode === "chat" && !text.trimStart().startsWith("/");
  const sendable = plain && text.trim() !== "";
  const send = async () => {
    if (!sendable) return;
    const message = { id: restoredSendId(draftId) ?? randomUuid(), text: restoredRequestText(draftId) ?? text.trim(), at: Date.now(), ownerId: chat.ownerId, threadId, room, chatName: chat.name };
    markDraftEdited(draftId);
    setText("");
    setRefused(false);
    if (await queueMessage(message)) return;
    prependComposerDraft(draftId, text);
    setRefused(true);
  };
  const label = t("composer.placeholder.bot", { name: chat.name });
  return (
    <div data-saved-composer className={cn("rounded-[22px]", SIMPLE_COMPOSER)}>
      <textarea ref={input} rows={1} dir="auto" aria-label={label} placeholder={label} value={text} className={FIELD}
        onChange={(event) => { noteSavedDraft({ ownerId: chat.ownerId, threadId }); markDraftEdited(draftId); setText(event.target.value); }}
        onKeyDown={(event) => {
          if (!sendsMessage(event.nativeEvent, sendKey)) return;
          event.preventDefault();
          void send();
        }} />
      <div className="mt-2 flex items-center justify-between gap-3">
        <span role="status" className={cn("min-w-0 text-[12px] leading-4", refused ? "text-danger" : "text-ink-tertiary")}>
          {t(refused ? "savedCopy.queue.notKept" : plain ? "savedCopy.queue.hint" : "savedCopy.queue.textOnly")}
        </span>
        <button type="button" disabled={!sendable} aria-label={t("composer.send.message")} title={t("composer.send.message")} onClick={() => void send()}
          className={cn(ROUND, "bg-ink text-app hover:bg-ink/90")}><ArrowUp size={18} aria-hidden="true" /></button>
      </div>
    </div>
  );
}
