import { useCallback, useMemo, useState, type MouseEvent, type RefObject } from "react";
import { ArrowUp } from "lucide-react";

import { readableTop, useScrollMeasure } from "@/hooks/use-scroll-measure";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { LIVE_ROW, promptLine, promptOfRows, readingPrompt, type DrawnRow, type PromptLine } from "@/lib/reading-prompt";
import type { RulerTurn } from "@/lib/turn-ruler";
import { isLiveReply } from "@/state/live-reply";
import type { Message } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";

const HEIGHT = 32;

function* drawnRows(scroller: HTMLElement): Generator<DrawnRow> {
  for (const row of scroller.querySelectorAll<HTMLElement>("[data-mid]")) {
    const drawn = row.lastElementChild;
    const id = row.dataset.mid;
    if (id && drawn) yield { id: isLiveReply({ id }) ? LIVE_ROW : id, bottom: drawn.getBoundingClientRect().bottom };
  }
}

/** A card that waits for an answer sticks to the same place. */
function waitingCardAt(scroller: HTMLElement, line: number): boolean {
  for (const card of scroller.querySelectorAll<HTMLElement>('[data-ask-card="pending"]')) {
    const box = card.getBoundingClientRect();
    if (box.height > 0 && box.top < line && box.bottom > line - HEIGHT) return true;
  }
  return false;
}

function words(line: PromptLine): string {
  if ("text" in line) return line.text;
  if ("file" in line) return line.file;
  return line.files > 1 ? t("files.count", { count: line.files }) : t("ruler.attachment");
}

/** One line over the top of a chat: the person's message that the answer on screen belongs to, once it has scrolled away. */
export function ReadingPrompt({ botId, threadId, messages, turns, scrollRef }: {
  botId: string;
  threadId: string;
  messages: readonly Message[];
  turns: readonly RulerTurn[];
  scrollRef: RefObject<HTMLElement | null>;
}) {
  const dispatch = useStoreDispatch();
  const [promptId, setPromptId] = useState<string | null>(null);
  const promptOf = useMemo(() => promptOfRows(messages, new Set(turns.map((turn) => turn.id)), botId), [messages, turns, botId]);
  const measure = useCallback((scroller: HTMLElement) => {
    const line = readableTop(scroller) + HEIGHT;
    setPromptId(scroller.scrollTop <= 0 || waitingCardAt(scroller, line) ? null : readingPrompt(drawnRows(scroller), promptOf, line));
  }, [promptOf]);
  useScrollMeasure(scrollRef, measure);

  const message = promptId === null ? undefined : messages.find((one) => one.id === promptId);
  const line = message && promptLine(message);
  if (!message || !line) return null;
  const text = words(line);

  const goBack = (event: MouseEvent) => {
    // The line goes away on arrival, so a press from the keyboard leaves the focus on the transcript.
    if (event.detail === 0 && scrollRef.current) {
      scrollRef.current.tabIndex = -1;
      scrollRef.current.focus({ preventScroll: true });
    }
    dispatch({ type: "focusMessage", threadId, messageId: message.id });
  };

  return (
    <div className="chat-column-dock pointer-events-none absolute inset-x-0" style={{ top: "var(--glass-top, 0px)" }}>
      <div className="px-5">
        <button
          type="button"
          data-reading-prompt={message.id}
          aria-label={t("chat.readingPrompt", { text })}
          title={t("chat.readingPrompt", { text })}
          onClick={goBack}
          className={cn(
            "pointer-events-auto flex w-full animate-fade-in cursor-pointer items-center gap-2 rounded-full px-3 text-start text-[13px] text-ink-secondary hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus motion-reduce:animate-none",
            ELEVATED_FLOAT, ELEVATED_HOVER,
          )}
          style={{ height: HEIGHT }}
        >
          <ArrowUp size={14} aria-hidden="true" className="shrink-0" />
          <span dir="auto" className="min-w-0 flex-1 truncate">{text}</span>
        </button>
      </div>
    </div>
  );
}
