import { useEffect, useRef, useState } from "react";
import { GROUP_TAG_WAKE_CAP } from "../../shared/group-tag-cap";
import { cn } from "@/lib/cn";
import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { cancelQueuedMessage, releaseQueuedMessage, useQueuedMessages } from "@/lib/saved-copy-page";
import type { QueueAsk, QueuedMessage } from "@/lib/saved-queue";
import { queueAsks, queueVerdict, type QueueVerdict } from "@/state/saved-queue-sender";
import { useStore } from "@/state/store";
import { SIMPLE_USER_BUBBLE } from "./chat-bubble";
import { PersonMarkdown } from "./PersonMarkdown";

/** Sending takes a moment. The strip says so only when it takes longer than that. */
export const QUEUE_LATE_MS = 1_000;

const ACTION = "shrink-0 rounded-md px-1.5 py-0.5 text-[12px] font-medium text-ink-secondary hover:bg-ink/[0.06] hover:text-ink touch:min-h-10 touch:px-3";

/** Names what `what` (a button, or the state) is about, since several messages can wait. */
const about = (what: string, { chatName, text }: QueuedMessage) => t("savedCopy.queue.about", { what, chat: chatName, text: text.length > 60 ? `${Array.from(text.slice(0, 120)).slice(0, 60).join("")}…` : text });

/** Says each message's state to a screen reader when it changes. A line whose `news` stays the same is not said again. It stays on the page while nothing waits, because a
 * region that comes with its first words is often not read. */
export function QueueNews({ lines }: { lines: ReadonlyArray<{ message: QueuedMessage; state: string; news?: string }> }) {
  const [said, setSaid] = useState(""), before = useRef(new Map<string, string>());
  const now = JSON.stringify(lines.map(({ message, state, news }) => [message.id, about(state, message), news ?? state]));
  useEffect(() => {
    const rows = JSON.parse(now) as Array<[string, string, string]>, next = new Map(rows.map(([id, , state]) => [id, state]));
    const news = rows.filter(([id, , state]) => before.current.get(id) !== state).map(([, line]) => line);
    const left = [...before.current.keys()].some((id) => !next.has(id));
    before.current = next;
    if (news.length || left) setSaid(news.join("\n"));
  }, [now]);
  return <p role="status" data-queue-news className="sr-only">{said}</p>;
}

const waitingState = (message: QueuedMessage, held: boolean) => t(message.state === "failed" || message.state === "gone" ? "savedCopy.queue.notSent" : held ? "savedCopy.queue.waiting" : "savedCopy.queue.sending");
/** `down`: the server that does not answer, which the message then waits for. */
const waitingLine = (message: QueuedMessage, held: boolean, down: string | null) => (down === null || held || message.state === "failed" || message.state === "gone" ? waitingState(message, held) : t("savedCopy.queue.waitingFor", { server: down }));
/** That the server went away is said once for the page, not again for each message. */
export const waitingNews = (rows: ReadonlyArray<{ message: QueuedMessage; held: boolean }>, down: string | null) => rows.map(({ message, held }) => ({ message, state: waitingLine(message, held, down), news: waitingState(message, held) }));

/** A message under the saved chat that waits for the live data. `held`: it, or one before it, needs the person first. */
export function WaitingLine({ message, held, down }: { message: QueuedMessage; held: boolean; down: string | null }) {
  const unsent = message.state === "failed" || message.state === "gone";
  return (
    <li data-saved-waiting={message.id} className="flex flex-col items-end gap-1">
      <div dir="auto" className={cn("max-w-[85%] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]", SIMPLE_USER_BUBBLE)}><PersonMarkdown text={message.text} /></div>
      <div className="flex items-center gap-1 text-[12px] leading-4 text-ink-tertiary">
        <span className={cn(unsent && "text-danger")}>{waitingLine(message, held, down)}</span>
        {message.state !== "sending" && <button type="button" aria-label={about(t("common.cancel"), message)} className={ACTION} onClick={() => void cancelQueuedMessage(message.id)}>{t("common.cancel")}</button>}
      </div>
    </li>
  );
}

const needsPerson = (verdict: QueueVerdict) => verdict === "failed" || verdict === "gone" || verdict === "asks";

const reason = (ask: QueueAsk) => ask === "wakes" ? t("savedCopy.queue.wakes", { count: GROUP_TAG_WAKE_CAP }) : t(ask === "late" ? "savedCopy.queue.late" : "savedCopy.queue.stops");

function status(message: QueuedMessage, verdict: QueueVerdict, asks: readonly QueueAsk[]): string {
  if (verdict === "gone") return t("savedCopy.queue.gone");
  const reasons = asks.map(reason);
  if (verdict === "failed") return reasons.length ? `${t("savedCopy.queue.notSent")}. ${reasons.join(" ")}` : t("savedCopy.queue.notSent");
  return reasons.join(" ") || t(message.state === "sending" ? "savedCopy.queue.sending" : "savedCopy.queue.waiting");
}

/** The messages that waited and did not go out by themselves, over the live app: their chat can be another one, or gone. */
export function SavedQueueStrip() {
  const { state } = useStore();
  const queued = useQueuedMessages();
  const [late, setLate] = useState(false);
  const live = state.hydrated === true;
  const waiting = live ? queued.map((message) => {
    const verdict = queueVerdict(message, state), asks = verdict === "failed" || verdict === "asks" ? queueAsks(message, state) : [];
    return { message, verdict, asks, state: status(message, verdict, asks) };
  }).filter(({ verdict }) => verdict !== "arrived") : [];
  const some = waiting.length > 0;
  useEffect(() => {
    setLate(false);
    if (!some) return;
    const timer = setTimeout(() => setLate(true), QUEUE_LATE_MS);
    return () => clearTimeout(timer);
  }, [some]);
  const rows = late || waiting.some(({ verdict }) => needsPerson(verdict)) ? waiting : [];
  return (
    <>
      <QueueNews lines={rows} />
      {rows.length > 0 && <section data-saved-queue aria-label={t("savedCopy.queue.title")} className="max-h-40 shrink-0 overflow-y-auto border-b border-hairline/40 bg-panel px-3 py-1.5">
        <ul className="mx-auto flex max-w-[50rem] flex-col gap-1">
          {rows.map(({ message, verdict, asks, state: line }) => {
            const action = (label: string, run: () => unknown) => <button type="button" aria-label={about(label, message)} className={ACTION} onClick={() => void run()}>{label}</button>;
            return (
              <li key={message.id} data-queue-verdict={verdict} className="flex flex-wrap items-center gap-x-2 text-[13px] leading-[18px] text-ink-secondary">
                <span dir="auto" className="max-w-40 truncate font-medium text-ink">{message.chatName}</span>
                <span dir="auto" title={message.text} className="min-w-24 flex-1 truncate">{message.text}</span>
                <span className={cn("text-[12px] leading-4", verdict === "failed" || verdict === "gone" ? "text-danger" : "text-ink-secondary")}>{line}</span>
                {(verdict === "gone" || verdict === "failed") && action(t("common.copy"), () => copyText(message.text))}
                {(verdict === "failed" || verdict === "asks") && action(t(verdict === "failed" ? "chat.retry" : "savedCopy.queue.sendNow"), () => releaseQueuedMessage(message.id, asks))}
                {(message.state !== "sending" || verdict !== "send") && action(t(verdict === "gone" ? "chat.error.dismiss" : "common.cancel"), () => cancelQueuedMessage(message.id))}
              </li>
            );
          })}
        </ul>
      </section>}
    </>
  );
}
