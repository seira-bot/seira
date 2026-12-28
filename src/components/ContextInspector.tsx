import { useEffect, useId, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { KnowledgeTurn } from "../../shared/knowledge-activity";
import { formatActivityTime } from "@/lib/activity";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

export function ContextInspector({ turn, threadTitle, focused, onOpen }: {
  turn: KnowledgeTurn;
  threadTitle?: string;
  focused: boolean;
  onOpen: () => void;
}) {
  const details = useId();
  const [open, setOpen] = useState(focused);
  useEffect(() => {
    if (focused) setOpen(true);
  }, [focused]);
  const title = t("activity.context.title");
  const { skills } = turn;

  return (
    <div data-context-turn="" data-activity-focused={focused ? "" : undefined} className="border-b border-hairline/20">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={details}
        aria-current={focused || undefined}
        onClick={() => {
          if (!open) onOpen();
          setOpen(!open);
        }}
        className={cn("flex min-h-9 w-full items-center gap-3 px-4 py-1 text-start text-[13px] leading-[18px] text-ink hover:bg-ink/[0.06] active:bg-ink/[0.08] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus touch:min-h-11", focused && "bg-raised")}
      >
        <time dateTime={turn.at} className="shrink-0 text-[12px] text-ink-tertiary tabular-nums">{formatActivityTime(turn.at)}</time>
        <span className="min-w-0 flex-1">
          <span className="block truncate" title={title}>{title}</span>
          {threadTitle && <span dir="auto" className="block truncate text-[12px] leading-4 text-ink-secondary" title={threadTitle}>{threadTitle}</span>}
        </span>
        {skills.some((skill) => skill.status === "failed") && <span className="shrink-0 text-[12px] text-danger">{t("activity.context.status.failed")}</span>}
        {open ? <ChevronDown size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" /> : <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-ink-secondary rtl:-scale-x-100" />}
      </button>
      <div id={details} hidden={!open} className="px-4 pb-3">
        {open && <>
          <p role="status" className="text-[12px] leading-4 text-ink-secondary tabular-nums">
            {skills.length ? t("activity.context.count", { count: skills.length }) : t("activity.panel.loading")}
          </p>
          <ul>
            {skills.map((skill, index) => (
              <li key={`${skill.source}:${skill.name}:${index}`} className="mt-2 text-[13px] leading-[18px] wrap-anywhere">
                <bdi className="font-medium text-ink">{skill.name}</bdi>
                <p className="text-[12px] leading-4 text-ink-secondary">
                  {t(`activity.context.source.${skill.source}`)} · {t(`activity.context.selection.${skill.selection}`)}
                </p>
                <p className={skill.status === "failed" ? "text-danger" : "text-ink-secondary"}>
                  {t(`activity.context.status.${skill.status}`)}{skill.reason && <> · {t(`activity.context.reason.${skill.reason}`)}</>}
                </p>
              </li>
            ))}
          </ul>
        </>}
      </div>
    </div>
  );
}
