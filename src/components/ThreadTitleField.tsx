import { useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { nextRename } from "@/lib/rename";
import { imeComposing } from "@/lib/send-key";
import { localizedTaskTitle } from "@/lib/task-title";
import { ELEVATED_FLOAT } from "./elevated";

const FACTORY_TITLE = "New thread";

/** The header chip's title turned into a field: Enter or leaving it saves, Escape keeps the old title. */
export function ThreadTitleField({ title, onCommit, onDone }: {
  title: string;
  onCommit: (title: string) => void;
  onDone: () => void;
}) {
  const shown = !title || title === FACTORY_TITLE ? "" : localizedTaskTitle(title);
  const [draft, setDraft] = useState(shown);
  const finished = useRef(false);
  const finish = (save: boolean) => {
    if (finished.current) return;
    finished.current = true;
    const next = save ? nextRename(shown, draft) : null;
    onDone();
    if (next) onCommit(next);
  };
  return (
    <input
      data-thread-rename
      autoFocus
      value={draft}
      maxLength={80}
      placeholder={t("task.newShort")}
      aria-label={t("task.renameAria")}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(event) => {
        if (imeComposing(event.nativeEvent)) { event.stopPropagation(); return; }
        if (event.key === "Enter") {
          event.preventDefault();
          finish(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish(false);
        }
      }}
      className={cn("h-8 w-48 min-w-0 max-w-full rounded-full px-3 text-[13px] text-ink placeholder:text-ink-tertiary focus:outline-none focus-visible:ring-2 focus-visible:ring-focus", ELEVATED_FLOAT)}
    />
  );
}
