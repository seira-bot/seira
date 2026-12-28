import { useEffect, useState, type RefObject } from "react";

import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { draftFromFields, emptyTodoFields, TodoFields, type TodoFieldValues } from "../todo/TodoFields";
import { todoRefusal } from "../todo/todo-refusal";
import { writeLastTodoBot } from "./new-todo-bot";
import { addTodoWithUndo } from "./todo-actions";

export type TodoSendStatus = "typing" | "sending" | { failed: string };

export function NewTodoForm({ bots, picker, mustChoose, botId, title = "", kept, wantsFocus, status, onStatus, onClose }: {
  bots: readonly Bot[];
  picker: string | null;
  /** The person's todos need a bot from the start. */
  mustChoose: boolean;
  botId: string | null;
  /** Fills the title, for a follow-up todo. */
  title?: string;
  /** What the person typed so far, for a form that leaves the screen and comes back. */
  kept: RefObject<TodoFieldValues | null>;
  /** Whether the form takes the focus when it shows. It asks once. */
  wantsFocus: RefObject<boolean>;
  /** Held by the page, so that a form that comes back while its todo is on the way cannot send it twice. */
  status: TodoSendStatus;
  onStatus: (status: TodoSendStatus) => void;
  onClose: () => void;
}) {
  const [values, setValues] = useState<TodoFieldValues>(() => kept.current ?? emptyTodoFields(botId, title));
  const [autoFocus] = useState(() => wantsFocus.current);
  useEffect(() => { wantsFocus.current = false; }, [wantsFocus]);
  const sending = status === "sending", failed = typeof status === "object" ? status.failed : null;
  const draft = mustChoose && !values.botId ? null : draftFromFields(values);

  const submit = async () => {
    if (!draft || sending) return;
    onStatus("sending");
    try {
      await addTodoWithUndo(draft);
      if (draft.botId) writeLastTodoBot(draft.botId);
      onClose();
    } catch (error) {
      onStatus({ failed: todoRefusal(error, t("board.newTodo.failed")) });
    }
  };

  return (
    <form data-board-new-todo="" aria-label={t("board.newTodo")} onSubmit={(event) => { event.preventDefault(); void submit(); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
      className="mb-3 space-y-2 rounded-xl bg-card p-3 shadow-[inset_0_0_0_0.5px_var(--color-edge)]">
      <TodoFields values={values} onChange={(next) => { kept.current = next; setValues(next); if (failed) onStatus("typing"); }} bots={bots} picker={picker} mustChoose={mustChoose} autoFocus={autoFocus} onSubmit={() => void submit()} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={!draft || sending} className="ui-button ui-button-primary ui-button-pill">{t("board.newTodo.add")}</button>
        <button type="button" onClick={onClose} className="ui-button ui-button-pill">{t("board.newTodo.cancel")}</button>
        <p role="alert" className="flex items-center gap-2 text-[13px] text-danger empty:hidden">
          {failed && <>{failed}{draft && <button type="button" className="font-medium underline" onClick={() => void submit()}>{t("board.retry")}</button>}</>}
        </p>
      </div>
    </form>
  );
}
