import { useEffect, useState } from "react";
import { GROUP_TAG_WAKE_CAP } from "../../shared/group-tag-cap";
import { cn } from "@/lib/cn";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { cancelQueuedMessage, releaseQueuedMessage, useQueuedMessages } from "@/lib/saved-copy-page";
import type { QueuedMessage } from "@/lib/saved-queue";
import { queueVerdict, type QueueVerdict } from "@/state/saved-queue-sender";
import { useStore } from "@/state/store";
import { SIMPLE_USER_BUBBLE } from "./chat-bubble";

/** Sending takes a moment. The strip says so only when it takes longer than that. */
export const QUEUE_LATE_MS = 1_000;

const ACTION = "shrink-0 rounded-md px-1.5 py-0.5 text-[12px] font-medium text-ink-secondary hover:bg-ink/[0.06] hover:text-ink touch:min-h-10 touch:px-3";

/** A message under the saved chat that waits for the live data. `held`: it, or one before it, needs the person first. */
export function WaitingLine({ message, held }: { message: QueuedMessage; held: boolean }) {
  const unsent = message.state === "failed" || message.state === "gone";
  return (
    <li data-saved-waiting={message.id} className="flex flex-col items-end gap-1">
      <div dir="auto" className={cn("max-w-[85%] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]", SIMPLE_USER_BUBBLE)}>{message.text}</div>
      <div className="flex items-center gap-1 text-[12px] leading-4 text-ink-tertiary">
        <span className={cn(unsent && "text-danger")}>{t(unsent ? "savedCopy.queue.notSent" : held ? "savedCopy.queue.waiting" : "savedCopy.queue.sending")}</span>
        {message.state !== "sending" && <button type="button" className={ACTION} onClick={() => void cancelQueuedMessage(message.id)}>{t("common.cancel")}</button>}
      </div>
    </li>
  );
}

const asks = (verdict: QueueVerdict) => verdict === "failed" || verdict === "gone" || verdict === "late" || verdict === "wakes";

function status(message: QueuedMessage, verdict: QueueVerdict): string {
  if (verdict === "gone") return t("savedCopy.queue.gone");
  if (verdict === "failed") return t("savedCopy.queue.notSent");
  if (verdict === "late") return t("savedCopy.queue.late");
  if (verdict === "wakes") return t("savedCopy.queue.wakes", { count: GROUP_TAG_WAKE_CAP });
  return t(message.state === "sending" ? "savedCopy.queue.sending" : "savedCopy.queue.waiting");
}

/** The messages that waited and did not go out by themselves, over the live app: their chat can be another one, or gone. */
export function SavedQueueStrip() {
  const { state } = useStore();
  const queued = useQueuedMessages();
  const [late, setLate] = useState(false);
  const live = state.hydrated === true;
  const rows = live ? queued.map((message) => ({ message, verdict: queueVerdict(message, state) })).filter(({ verdict }) => verdict !== "arrived") : [];
  const some = rows.length > 0;
  useEffect(() => {
    setLate(false);
    if (!some) return;
    const timer = setTimeout(() => setLate(true), QUEUE_LATE_MS);
    return () => clearTimeout(timer);
  }, [some]);
  if (!some || !(late || rows.some(({ verdict }) => asks(verdict)))) return null;
  return (
    <section data-saved-queue aria-label={t("savedCopy.queue.title")} className="max-h-40 shrink-0 overflow-y-auto border-b border-hairline/40 bg-panel px-3 py-1.5">
      <ul className="mx-auto flex max-w-[50rem] flex-col gap-1">
        {rows.map(({ message, verdict }) => (
          <li key={message.id} data-queue-verdict={verdict} className="flex flex-wrap items-center gap-x-2 text-[13px] leading-[18px] text-ink-secondary">
            <span dir="auto" className="max-w-40 truncate font-medium text-ink">{message.chatName}</span>
            <span dir="auto" title={message.text} className="min-w-24 flex-1 truncate">{message.text}</span>
            <span role="status" className={cn("text-[12px] leading-4", verdict === "failed" || verdict === "gone" ? "text-danger" : "text-ink-secondary")}>{status(message, verdict)}</span>
            {verdict === "gone" && <button type="button" className={ACTION} onClick={() => void copyText(message.text)}>{t("common.copy")}</button>}
            {(verdict === "failed" || verdict === "late" || verdict === "wakes") && (
              <button type="button" className={ACTION} onClick={() => void releaseQueuedMessage(message.id)}>{t(verdict === "failed" ? "chat.retry" : "savedCopy.queue.sendNow")}</button>
            )}
            {(message.state !== "sending" || verdict !== "send") && <button type="button" className={ACTION} onClick={() => void cancelQueuedMessage(message.id)}>{t(verdict === "gone" ? "chat.error.dismiss" : "common.cancel")}</button>}
          </li>
        ))}
      </ul>
    </section>
  );
}
