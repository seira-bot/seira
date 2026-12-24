import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/clock-time";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { SubagentGroupChangesState, SubagentGroupChangesView, SubagentGroupNamedFiles } from "../../shared/subagent-group";

export interface FilesTrouble { reason: "conflict" | "partly"; files: readonly string[] }

const SMALL = "break-words text-[12px] leading-4";
const CHANGE = { added: "helperTasks.changes.added", changed: "helperTasks.changes.changed", removed: "helperTasks.changes.removed" } as const satisfies Record<string, LocaleKey>;
const BLOCKED = { link: "helperTasks.changes.blocked.link", git: "helperTasks.changes.blocked.git", engine: "helperTasks.changes.blocked.engine", name: "helperTasks.changes.blocked.name", replaced: "helperTasks.changes.blocked.replaced" } as const satisfies Record<string, LocaleKey>;
const DECIDED: Record<Exclude<SubagentGroupChangesState, "kept">, LocaleKey> = {
  brought: "helperTasks.changes.brought", discarded: "helperTasks.changes.discarded", gone: "helperTasks.changes.gone", not_kept: "helperTasks.changes.notKept", no_room: "helperTasks.changes.noRoom", ignored: "helperTasks.changes.onlyIgnored", undoing: "helperTasks.changes.undoing",
};

/** File names that matter for the decision, so they are never behind a control. */
function Files({ says, paths, more = 0 }: { says: string; paths: ReadonlyArray<{ path: string; note?: string }>; more?: number }) {
  return (
    <div className={cn(SMALL, "text-ink-secondary")}>
      <p>{says}</p>
      <ul tabIndex={0} aria-label={says} className="max-h-40 overflow-y-auto">
        {paths.map(({ path, note }) => <li key={path}><bdi className="break-all text-ink">{path}</bdi>{note && <> {note}</>}</li>)}
        {more > 0 && <li>{t(more === 1 ? "helperTasks.changes.moreOne" : "helperTasks.changes.more", { count: more })}</li>}
      </ul>
    </div>
  );
}
const Named = ({ says, named }: { says: string; named: SubagentGroupNamedFiles }) => <Files says={says} paths={named.paths.map((path) => ({ path }))} more={named.files - named.paths.length} />;

/** The files that a task changed in its copy, and what the person can do with them. */
export function HelperTaskChanges({ title, changes, trouble, busy, onDecide }: {
  title: string; changes: SubagentGroupChangesView; /** Files that the last try could not write, or could not put back. */ trouble?: FilesTrouble;
  busy: boolean; onDecide?: (action: "bring" | "discard") => void;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const { skipped, ignored, left } = changes;
  const notes = <>
    {left && <Named says={t("helperTasks.changes.left")} named={left} />}
    {ignored !== undefined && changes.state !== "ignored" && <p className={cn(SMALL, "text-ink-secondary")}>{t(ignored === 1 ? "helperTasks.changes.ignoredOne" : "helperTasks.changes.ignored", { count: ignored })}</p>}
  </>;
  if (changes.state !== "kept") {
    return (
      <div className="flex flex-col gap-1.5">
        <p className={cn(SMALL, "text-ink-secondary")}>{t(DECIDED[changes.state])}</p>
        {skipped && <Named says={t("helperTasks.changes.skipped")} named={skipped} />}
        {notes}
      </div>
    );
  }
  const list = changes.list ?? [], blocked = list.flatMap(({ path, blocked: reason }) => (reason ? [{ path, note: t(BLOCKED[reason]) }] : []));
  const programs = list.filter((one) => one.runs && !one.blocked);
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
            {list.map(({ path, change }) => (
              <li key={path} className={cn(SMALL, "text-ink")}>
                <bdi className="break-all">{path}</bdi> <span className="text-ink-tertiary">{t(CHANGE[change])}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {blocked.length > 0 && <Files says={t("helperTasks.changes.blocked")} paths={blocked} />}
      {programs.length > 0 && <Files says={t("helperTasks.changes.programs")} paths={programs} />}
      {notes}
      {trouble && (
        <div role="alert" className={cn(SMALL, "text-danger")}>
          <p>{t(trouble.reason === "partly" ? "helperTasks.changes.partly" : "helperTasks.changes.conflict")}</p>
          <ul className="max-h-40 overflow-y-auto">{trouble.files.map((path) => <li key={path}><bdi className="break-all">{path}</bdi></li>)}</ul>
        </div>
      )}
      {onDecide && (
        <div className="flex flex-wrap items-center gap-2">
          {blocked.length < list.length && <button type="button" disabled={busy} aria-label={t("helperTasks.changes.bringNamed", { task: title })} onClick={() => onDecide("bring")} className="ui-button ui-button-sm ui-button-primary touch:min-h-10">{t("helperTasks.changes.bring")}</button>}
          <button type="button" disabled={busy} aria-label={t("helperTasks.changes.discardNamed", { task: title })} onClick={() => onDecide("discard")} className="ui-button ui-button-sm touch:min-h-10">{t("helperTasks.changes.discard")}</button>
        </div>
      )}
      {changes.until !== undefined && <p className={cn(SMALL, "text-ink-tertiary")}>{t(changes.cut ? "helperTasks.changes.cut" : "helperTasks.changes.until", { date: formatDateTime(changes.until) })}</p>}
    </div>
  );
}
