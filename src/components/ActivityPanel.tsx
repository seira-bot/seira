import { routineLineText } from "@/lib/activity-text";
import { useEffect, useMemo, useRef } from "react";
import { ListChecks, RefreshCw, X } from "lucide-react";
import { useStore, type Bot } from "@/state/store";
import { cn } from "@/lib/cn";
import { useCaptionChrome } from "@/components/DesktopCapabilities";
import {
  activityApp,
  activityLabel,
  formatActivityTime,
  groupActivityByDay,
  outcomeChip,
  type ActivityRow,
  type ChipTone,
} from "@/lib/activity";
import { useActivityScope } from "@/lib/activity-scope";
import { useBotActivity } from "@/lib/use-bot-activity";
import { ActivityScopeToggle } from "@/components/bot-panel/ActivityScope";
import { useActivityFocus } from "@/lib/activity-focus";
import { useAdvancedMode } from "@/lib/interface-mode";
import { ContextInspector } from "./ContextInspector";
import { t } from "@/lib/i18n";
import { SidePaneRoot } from "@/components/panel/side-pane-root";

const LIMIT = 300;

const TONE_CLASS: Record<ChipTone, string> = {
  ok: "bg-accent/12 text-accent",
  danger: "bg-danger/15 text-danger",
  accent: "bg-accent/12 text-accent",
  warn: "bg-warning/15 text-warning",
};

export function ActivityPanel({ bot }: { bot: Bot }) {
  const { dispatch, state } = useStore();
  const inspect = useAdvancedMode() && state.connected;
  const { dragProps } = useCaptionChrome();
  const { scope, setScope, threadId } = useActivityScope(bot);
  const { rows, context, revalidate, error, adminOnly, reload, threadIds } = useBotActivity(bot, LIMIT, threadId, inspect);

  const days = useMemo(() => {
    if (!rows) return [];
    const entries = context.length ? [...rows, ...context].sort((a, b) => a.at < b.at ? 1 : a.at > b.at ? -1 : 0) : rows;
    return groupActivityByDay(entries, new Date());
  }, [rows, context]);
  const threadTitles = useMemo(() => scope === "all" && context.length
    ? new Map(bot.tasks?.map((task) => [task.threadId, task.title]))
    : undefined, [bot.tasks, scope, context.length]);
  const focus = useActivityFocus(bot.id);
  const list = useRef<HTMLDivElement>(null);
  const focused = (row: Pick<ActivityRow, "threadId" | "turnId">) => Boolean(focus?.turnId && row.turnId === focus.turnId && row.threadId === focus.threadId);
  useEffect(() => {
    const panel = list.current;
    if (!panel || panel.contains(document.activeElement)) return;
    const target = panel.querySelector("[data-context-turn][data-activity-focused]") ?? panel.querySelector("[data-activity-focused]");
    target?.scrollIntoView({ block: "nearest" });
  }, [rows, focus]);

  const jump = (row: ActivityRow) => {
    if (row.threadId !== bot.threadId && threadIds.has(row.threadId)) {
      dispatch({ type: "switchTask", botId: bot.id, threadId: row.threadId });
    }
  };

  return (
    <SidePaneRoot aria-label={t("activity.panel.aria", { name: bot.name })} className="animate-panel-in flex h-full w-[400px] max-w-full shrink-0 flex-col border-s border-hairline/40 bg-panel motion-reduce:animate-none max-md:absolute max-md:inset-y-0 max-md:end-0 max-md:z-30">
      <div {...dragProps} className="flex items-center justify-between px-4 py-3">
        <span className="flex items-center gap-2 text-[15px] font-semibold text-ink">
          <ListChecks size={16} className="text-ink-secondary" /> {t("activity.panel.title")}
        </span>
        <span className="flex items-center gap-1">
          <button
            onClick={() => void reload()}
            className="rounded-md p-1 text-ink-secondary hover:bg-raised hover:text-ink"
            title={t("activity.panel.reload")}
            aria-label={t("activity.panel.reload")}
          >
            <RefreshCw size={14} />
          </button>
          <button
            onClick={() => dispatch({ type: "toggleActivity", open: false })}
            aria-label={t("activity.panel.close")}
            title={t("activity.panel.close")}
            className="rounded-md p-1 text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={18} />
          </button>
        </span>
      </div>

      <p className="px-4 pb-1 text-[12px] text-ink-secondary">
        {t(scope === "thread" ? "activity.panel.subtitleThread" : "activity.panel.subtitle", { name: bot.name })}
      </p>
      <div className="border-b border-hairline/40 pb-1"><ActivityScopeToggle scope={scope} onChange={setScope} /></div>

      <div ref={list} className="min-h-0 flex-1 overflow-y-auto">
        <div role="status">{adminOnly && <p className="px-4 py-3 text-[13px] text-ink-secondary">{t("activity.panel.adminOnly")}</p>}</div>
        {error && <div className="px-4 py-3 text-[13px] text-danger">{t("activity.panel.error", { message: error })}</div>}
        {rows && days.length === 0 && !error && (
          <div className="px-4 py-6 text-[13px] text-ink-secondary">
            {t(scope === "thread" ? "activity.panel.emptyThread" : "activity.panel.empty", { name: bot.name })}
          </div>
        )}
        {!rows && !error && !adminOnly && <div className="px-4 py-6 text-[13px] text-ink-secondary">{t("activity.panel.loading")}</div>}
        {days.map((day) => (
          <section key={day.key}>
            <h3 className="sticky top-0 bg-panel px-4 pt-3 pb-1 text-[12px] font-medium text-ink-secondary">
              {day.label}
            </h3>
            {day.rows.map((row) => "skills" in row ? (
              <ContextInspector
                key={`context:${row.threadId}:${row.turnId}`}
                turn={row}
                threadTitle={threadTitles?.get(row.threadId)}
                focused={focused(row)}
                onOpen={revalidate}
              />
            ) : (
              <ActivityLine key={`${row.threadId}:${row.turnId ?? ""}:${row.at}:${row.tool}:${row.requestId ?? ""}`} row={row} current={row.threadId === bot.threadId} focused={focused(row)} onJump={() => jump(row)} />
            ))}
          </section>
        ))}
      </div>
    </SidePaneRoot>
  );
}

function ActivityLine({ row, current, focused, onJump }: { row: ActivityRow; current: boolean; focused: boolean; onJump: () => void }) {
  const chip = outcomeChip(row.outcome);
  return (
    <button
      type="button"
      onClick={onJump}
      aria-current={focused || undefined}
      data-activity-focused={focused ? "" : undefined}
      className={cn("flex min-h-9 w-full items-start gap-3 border-b border-hairline/20 px-4 py-2 text-start hover:bg-ink/[0.06] active:bg-ink/[0.08] touch:min-h-11", focused && "bg-raised")}
      title={current ? row.tool : t("activity.panel.openOtherTask", { tool: row.tool })}
    >
      <time dateTime={row.at} className="shrink-0 text-[12px] text-ink-tertiary tabular-nums">{formatActivityTime(row.at)}</time>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-[13px] text-ink">
          {row.app && <span className="font-medium">{activityApp(row)}</span>}
          {row.app && <span className="text-ink-secondary">·</span>}
          <span className="truncate">{activityLabel(row)}</span>
        </span>
        {row.summary && (
          <span className="mt-0.5 block truncate font-mono text-[11px] text-ink-secondary">{routineLineText(row.summaryCode, row.summary, row.summaryParams)}</span>
        )}
      </span>
      <span className={cn("mt-[2px] shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium", TONE_CLASS[chip.tone])}>
        {chip.text}
      </span>
    </button>
  );
}
