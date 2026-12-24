import { Check, Flag, FlagOff } from "lucide-react";
import { createContext, use, useEffect, useRef, useState, type MouseEvent } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { localizedTaskTitle } from "@/lib/task-title";
import { useStore, type Message } from "@/state/store";
import { renameTracked, type TrackingView } from "@/state/thread-tracking";
import { ThreadTitleField } from "./ThreadTitleField";

export const TrackingContext = createContext<TrackingView | null>(null);

const BUTTON = "ui-button ui-button-md touch:min-h-10";

/** The thread whose line a key press is about to replace, so that focus moves on to the new line. */
let focusMovesIn: string | null = null;

/** The server's line about tracked work. The newest one shows what the thread's record says, with its actions. */
export function TrackingLine({ message, text }: { message: Message; text: string }) {
  const { dispatch } = useStore();
  const view = use(TrackingContext);
  const newest = view?.lineId === message.id;
  const [renaming, setRenaming] = useState(false);
  const byKey = useRef(false);
  const rename = useRef<HTMLButtonElement>(null);
  const tracked = newest && view.tracked;
  const done = newest && view.done;
  const action = newest ? view.action : null;

  useEffect(() => {
    if (!newest || !focusMovesIn) return;
    const here = focusMovesIn === view.threadId;
    focusMovesIn = null;
    if (here && document.activeElement === document.body) rename.current?.focus();
  }, [newest, view?.threadId]);

  const words = !newest ? text
    : done ? t("tracking.done", { title: localizedTaskTitle(view.title) })
    : tracked === (message.tracking !== "untracked") ? text
    : t(tracked ? "server.tracking.tracked" : "server.tracking.untracked");
  const Icon = done ? Check : (newest ? tracked : message.tracking !== "untracked") ? Flag : FlagOff;

  const untrack = (event: MouseEvent) => {
    const fromKeyboard = event.detail === 0;
    void action?.toggle().then((ok) => {
      if (ok && fromKeyboard) document.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea')?.focus();
    });
  };
  const endRename = () => {
    setRenaming(false);
    if (byKey.current) requestAnimationFrame(() => rename.current?.focus());
  };

  return (
    <div data-tracking-line={newest ? (done ? "done" : tracked ? "tracked" : "untracked") : "old"}
      className="flex w-fit max-w-full flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-hairline/40 bg-panel px-3 py-2 text-[13px] text-ink-secondary">
      <span role="status" className="flex min-w-0 items-start gap-2">
        <Icon size={14} aria-hidden="true" className={cn("mt-0.5 shrink-0", done && "text-success")} />
        <span dir="auto" className="min-w-0 break-words">{words}</span>
      </span>
      {view && action && tracked && (renaming ? (
        <span className="flex min-w-0" onKeyDownCapture={(event) => { byKey.current = event.key === "Enter" || event.key === "Escape"; }}>
          <ThreadTitleField title={view.title} onDone={endRename}
            onCommit={(title) => { if (byKey.current) focusMovesIn = view.threadId; void renameTracked(view.threadId, title, dispatch); }} />
        </span>
      ) : done ? view.resultId && (
        <button type="button" className={BUTTON} onClick={() => dispatch({ type: "focusMessage", threadId: view.threadId, messageId: view.resultId! })}>
          {t("tracking.openResult")}
        </button>
      ) : (
        <span className="flex flex-wrap items-center gap-2">
          <button type="button" className={BUTTON} disabled={action.pending} onClick={untrack}>{t("tracking.untrack")}</button>
          {view.mayRename && (
            <button ref={rename} type="button" className={BUTTON} onClick={() => { byKey.current = false; setRenaming(true); }}>
              {t("tracking.rename")}
            </button>
          )}
        </span>
      ))}
    </div>
  );
}
