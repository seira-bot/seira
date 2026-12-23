import { CalendarClock, LoaderCircle } from "lucide-react";
import { useEffect, type ReactNode } from "react";

import type { BoardComingUp, BoardRunNow } from "../../../shared/board";
import { formatTime } from "@/lib/format-time";
import { t } from "@/lib/i18n";
import { requestPage } from "@/lib/page-requests";
import { ui } from "@/lib/ui-anchor";
import { loadBoard } from "@/state/board";
import { useStore, type Bot } from "@/state/store";
import { BotAvatar } from "../Avatar";

const REREAD_MAX_MS = 10 * 60_000;
const REREAD_MIN_MS = 30_000;

const ROW = "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[12px] transition-colors duration-150 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus";
const CHIP = `${ROW} max-w-[260px] bg-card text-ink-secondary shadow-[inset_0_0_0_0.5px_var(--color-edge)] hover:bg-raised-hover`;
const LINK = `${ROW} text-ink-secondary hover:bg-ink/[0.05] hover:text-ink`;

function whenLabel(at: number): string {
  const time = formatTime(at);
  return new Date(at).toDateString() === new Date().toDateString() ? time : t("board.comingUp.tomorrow", { time });
}

function RoutineChip({ when, name, bot, onOpen, ...attrs }: { when: ReactNode; name: string; bot: Bot | undefined; onOpen: () => void } & Record<`data-${string}`, string>) {
  return (
    <li className="shrink-0">
      <button type="button" {...attrs} title={name} onClick={onOpen} className={CHIP}>
        <span className="inline-flex shrink-0 items-center gap-1 tabular-nums">{when}</span>
        {bot && <BotAvatar bot={bot} size={16} label="" />}
        {bot && <span className="max-w-[88px] shrink-0 truncate">{bot.name}</span>}
        <span dir="auto" className="min-w-0 truncate font-medium text-ink">{name}</span>
      </button>
    </li>
  );
}

/** The routines at the top of the Board: the runs that are going, then the next planned ones. */
export function ComingUpStrip({ comingUp, more, runsNow, bots, onOpenRun }: {
  comingUp: readonly BoardComingUp[];
  more: number;
  runsNow: readonly BoardRunNow[];
  bots: readonly Bot[];
  onOpenRun: (run: BoardRunNow) => void;
}) {
  const { dispatch } = useStore();
  const next = comingUp[0]?.at;
  useEffect(() => {
    let timer = 0;
    const arm = () => {
      const wait = Math.max(REREAD_MIN_MS, Math.min(REREAD_MAX_MS, (next ?? Infinity) - Date.now() + 1000));
      timer = window.setTimeout(() => { void loadBoard({ background: true }); arm(); }, wait);
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [next]);

  const botOf = (botId: string) => bots.find((bot) => bot.id === botId);
  const openRoutine = (routineId: string) => dispatch({ type: "showRoutines", routineId });
  const makeOne = () => { dispatch({ type: "showRoutines", view: "list" }); requestPage("new-automation"); };

  return (
    <section data-board-coming-up="" data-ui={ui("board.coming-up")} aria-labelledby="board-coming-up" className="flex min-w-0 shrink-0 items-center gap-2 px-4 pb-3 pt-1 sm:px-6">
      <h2 id="board-coming-up" className="shrink-0 text-[13px] font-semibold text-ink">{t("board.comingUp.title")}</h2>
      {runsNow.length + comingUp.length === 0 ? (
        <>
          <p className="min-w-0 text-[12px] text-ink-tertiary">{t("board.comingUp.empty")}</p>
          <button type="button" onClick={makeOne} className={LINK}>{t("board.comingUp.make")}</button>
        </>
      ) : (
        <>
          <ul className="flex min-w-0 items-center gap-2 overflow-x-auto py-1">
            {runsNow.map((run) => (
              <RoutineChip key={run.runId} data-board-run-now={run.state} name={run.name} bot={botOf(run.botId)} onOpen={() => (run.threadId ? onOpenRun(run) : openRoutine(run.routineId))}
                when={run.state === "running"
                  ? <><LoaderCircle size={13} strokeWidth={1.75} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />{t("board.comingUp.now")}</>
                  : <><CalendarClock size={13} strokeWidth={1.75} aria-hidden="true" />{t("board.comingUp.queued")}</>} />
            ))}
            {comingUp.map((item) => (
              <RoutineChip key={`${item.routineId}|${item.at}`} data-board-coming-up-item={item.routineId} name={item.name} bot={botOf(item.botId)} onOpen={() => openRoutine(item.routineId)} when={whenLabel(item.at)} />
            ))}
          </ul>
          {more > 0 && <button type="button" onClick={() => dispatch({ type: "showRoutines", view: "calendar" })} className={LINK}>{t("board.comingUp.more", { count: more })}</button>}
        </>
      )}
    </section>
  );
}
