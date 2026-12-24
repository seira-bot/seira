import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/clock-time";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { SubagentGroupChangesState, SubagentGroupChangesView } from "../../shared/subagent-group";

const SMALL = "break-words text-[12px] leading-4";
const CHANGE = { added: "helperTasks.changes.added", changed: "helperTasks.changes.changed", removed: "helperTasks.changes.removed" } as const satisfies Record<string, LocaleKey>;
const BLOCKED = { link: "helperTasks.changes.blocked.link", git: "helperTasks.changes.blocked.git", name: "helperTasks.changes.blocked.name", replaced: "helperTasks.changes.blocked.replaced" } as const satisfies Record<string, LocaleKey>;
const DECIDED: Record<Exclude<SubagentGroupChangesState, "kept">, LocaleKey> = {
  brought: "helperTasks.changes.brought", discarded: "helperTasks.changes.discarded", gone: "helperTasks.changes.gone", not_kept: "helperTasks.changes.notKept",
};

/** The files that a task changed in its copy, and what the person can do with them. */
export function HelperTaskChanges({ title, changes, conflicts, busy, onDecide }: {
  title: string; changes: SubagentGroupChangesView; /** Files that kept the last try from writing anything. */ conflicts?: readonly string[];
  busy: boolean; onDecide?: (action: "bring" | "discard") => void;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  if (changes.state !== "kept") return <p className={cn(SMALL, "text-ink-secondary")}>{t(DECIDED[changes.state])}</p>;
  const list = changes.list ?? [], blocked = list.filter((one) => one.blocked).length;
  return (
    <div className="flex flex-col gap-1.5 pt-1">
      <button type="button" aria-expanded={open} aria-controls={listId} aria-label={t("helperTasks.changes.of", { task: title })} onClick={() => setOpen((value) => !value)}
        className="flex w-fit items-center gap-1 rounded-md text-[12px] leading-4 text-ink-secondary hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus touch:min-h-10">
        {t(changes.files === 1 ? "helperTasks.changes.countOne" : "helperTasks.changes.count", { count: changes.files })}
        <ChevronDown size={12} aria-hidden="true" className={cn("transition-transform", open && "rotate-180")} />
      </button>
      <div id={listId} hidden={!open}>
        {open && (
          <ul tabIndex={0} aria-label={t("helperTasks.changes.of", { task: title })} className="flex max-h-60 flex-col gap-1 overflow-y-auto rounded-lg bg-inset px-3 py-2">
            {list.map(({ path, change, blocked: reason }) => (
              <li key={path} className={cn(SMALL, "text-ink")}>
                <bdi className="break-all">{path}</bdi> <span className="text-ink-tertiary">{t(CHANGE[change])}</span>
                {reason && <span className="block text-ink-secondary">{t(BLOCKED[reason])}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
      {blocked > 0 && <p className={cn(SMALL, "text-ink-secondary")}>{t(blocked === 1 ? "helperTasks.changes.blockedOne" : "helperTasks.changes.blocked", { count: blocked })}</p>}
      {conflicts && (
        <div role="alert" className={cn(SMALL, "text-danger")}>
          <p>{t("helperTasks.changes.conflict")}</p>
          <ul className="max-h-40 overflow-y-auto">{conflicts.map((path) => <li key={path}><bdi className="break-all">{path}</bdi></li>)}</ul>
        </div>
      )}
      {onDecide && (
        <div className="flex flex-wrap items-center gap-2">
          {blocked < list.length && <button type="button" disabled={busy} aria-label={t("helperTasks.changes.bringNamed", { task: title })} onClick={() => onDecide("bring")} className="ui-button ui-button-sm ui-button-primary touch:min-h-10">{t("helperTasks.changes.bring")}</button>}
          <button type="button" disabled={busy} aria-label={t("helperTasks.changes.discardNamed", { task: title })} onClick={() => onDecide("discard")} className="ui-button ui-button-sm touch:min-h-10">{t("helperTasks.changes.discard")}</button>
        </div>
      )}
      {changes.until !== undefined && <p className={cn(SMALL, "text-ink-tertiary")}>{t("helperTasks.changes.until", { date: formatDateTime(changes.until) })}</p>}
    </div>
  );
}
