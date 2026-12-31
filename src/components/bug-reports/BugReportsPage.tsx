import { useCallback, useEffect, useRef, useState } from "react";
import { Bug, CircleCheck, Clock, ExternalLink, FilePen, type LucideIcon } from "lucide-react";
import { fetchBugReports } from "@/lib/bug-offer";
import { landOnSearchHit } from "@/lib/focus-message";
import { activeLocale, t } from "@/lib/i18n";
import { showToast } from "@/lib/power";
import { useShowThreads } from "@/lib/thread-preferences";
import { openThread, useStore, type AppState } from "@/state/store";
import { bugIssueUrl } from "../../../shared/bug-offer";
import type { BugReportList, BugReportRow } from "../../../shared/bug-report-list";
import { BugDraftPanel } from "../BugOffer";
import { SeiraCharacter } from "../seira-character";
import { TOOL_PAGE_TITLE, ToolPage, ToolPageHeader } from "../ToolPageShell";

const ICON: Record<BugReportRow["state"], LucideIcon> = { draft: FilePen, waiting: Clock, received: Bug, fixed: CircleCheck, opened: ExternalLink };

export function reportStateText(report: Pick<BugReportRow, "state" | "fixedIn" | "running">): string {
  switch (report.state) {
    case "draft": return t("bugReports.state.draft");
    case "waiting": return t("bugReports.state.waiting");
    case "opened": return t("bugReports.state.opened");
    case "received": return t("bugReports.state.received");
    case "fixed": return !report.fixedIn ? t("bugReports.state.fixedSoon")
      : t(report.running ? "bugReports.state.fixed" : "bugReports.state.fixedComing", { version: report.fixedIn });
  }
}

type Chat = { botId: string; name: string } | { groupId: string; name: string };

/** The bot or room that has this conversation, with the conversation's title. Null when neither is still here. */
export function reportChat(threadId: string, state: Pick<AppState, "bots" | "groups">): Chat | null {
  const holds = (owner: { threadId: string; tasks?: ReadonlyArray<{ threadId: string }> }) => owner.threadId === threadId || (owner.tasks ?? []).some((task) => task.threadId === threadId);
  const bot = state.bots.find(holds), room = bot ? undefined : state.groups.find(holds), owner = bot ?? room;
  if (!owner) return null;
  const tasks: ReadonlyArray<{ threadId: string; title: string }> = owner.tasks ?? [];
  const name = [owner.name, tasks.find((task) => task.threadId === threadId)?.title].filter(Boolean).join(" · ");
  return bot ? { botId: bot.id, name } : { groupId: owner.id, name };
}

const dateText = (at: number) => new Intl.DateTimeFormat(activeLocale(), { dateStyle: "medium" }).format(at);

function Row({ report, chat, reviewing, onReview, onOpen, onChanged }: {
  report: BugReportRow;
  chat: string | null;
  reviewing: boolean;
  onReview: (open: boolean) => void;
  onOpen?: () => void;
  onChanged: () => void;
}) {
  const Icon = ICON[report.state];
  const review = useRef<HTMLButtonElement>(null);
  const title = report.title || t("bugReports.untitled");
  return <li data-bug-report-row={report.state} className="px-3 py-3">
    <p className="flex min-w-0 items-center gap-x-1.5 text-[12px] leading-4 text-ink-tertiary">
      <time className="shrink-0" dateTime={new Date(report.at).toISOString()}>{dateText(report.at)}</time>
      {chat && <><span aria-hidden="true">·</span><bdi dir="auto" className="min-w-0 truncate">{chat}</bdi></>}
    </p>
    <h2 dir="auto" className="mt-0.5 line-clamp-2 break-words text-[14px] font-medium leading-5 text-ink">{title}</h2>
    <p className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5 text-[13px] leading-[18px] text-ink-secondary">
      <Icon aria-hidden="true" size={14} className={report.state === "fixed" ? "shrink-0 text-success" : "shrink-0"} />
      <span>{reportStateText(report)}</span>
      {report.issue && <a href={bugIssueUrl(report.issue)} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-ink">#{report.issue}</a>}
    </p>
    {(report.state === "draft" || onOpen) && <div className="mt-2.5 flex flex-wrap items-center gap-2">
      {report.state === "draft" && <button ref={review} type="button" aria-expanded={reviewing} aria-label={`${t("bugOffer.review")}: ${title}`} onClick={() => onReview(!reviewing)} className="ui-button min-h-9 px-3 py-1.5">{t("bugOffer.review")}</button>}
      {onOpen && <button type="button" aria-label={`${t(report.messageId ? "bugReports.openMessage" : "board.panel.open")}: ${title}`} onClick={onOpen} className="ui-button min-h-9 px-3 py-1.5">{t(report.messageId ? "bugReports.openMessage" : "board.panel.open")}</button>}
    </div>}
    {reviewing && <BugDraftPanel id={report.id} onSettled={onChanged} onDismissed={onChanged} onClose={() => { onReview(false); review.current?.focus(); }} />}
  </li>;
}

/** The reader's own bug reports, newest first: what they never sent, and what became of the rest. */
export function BugReportsPage() {
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  const [list, setList] = useState<BugReportList | null>(null);
  const [failed, setFailed] = useState(false);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const asked = useRef(0);

  const load = useCallback(() => {
    const ask = ++asked.current;
    setFailed(false);
    fetchBugReports().then((next) => { if (ask === asked.current) setList(next); }, () => { if (ask === asked.current) setFailed(true); });
  }, []);
  useEffect(() => {
    back.current?.focus({ preventScroll: true });
    load();
    window.addEventListener("focus", load);
    return () => { asked.current += 1; window.removeEventListener("focus", load); };
  }, [load]);

  const openReport = (report: BugReportRow, chat: Chat) => {
    if (!report.messageId) { openThread(dispatch, { botId: "botId" in chat ? chat.botId : chat.groupId, threadId: report.threadId }, state, showThreads); return; }
    landOnSearchHit({ ...chat, threadId: report.threadId, messageId: report.messageId, role: "", kind: "", at: report.at, snippet: "", matchStart: 0, matchLength: 0, onActivePath: !report.otherBranch },
      state, dispatch, showThreads).catch(() => showToast(t("chat.conversationGone")));
  };

  return (
    <ToolPage label={t("bugReports.title")}>
      <ToolPageHeader backLabel={t("automations.back")} onBack={() => dispatch({ type: "showChat" })} backRef={back}>
        <h1 className={TOOL_PAGE_TITLE}>{t("bugReports.title")}</h1>
      </ToolPageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto" aria-busy={!list && !failed}>
        <div className="mx-auto grid w-full max-w-2xl gap-4 p-4 sm:p-6">
          {failed && <div role="alert" className="flex flex-wrap items-center gap-3 text-[13px] text-danger">
            <span>{t("bugReports.loadFailed")}</span>
            <button type="button" onClick={load} className="ui-button ui-button-md">{t("common.tryAgain")}</button>
          </div>}
          {list && <p className="text-[13px] leading-[18px] text-ink-secondary">{t("bugReports.kept", { draft: list.kept.draftDays, sent: list.kept.sentDays })}</p>}
          {list && (list.reports.length ? (
            <ul aria-label={t("bugReports.title")} className="flex flex-col divide-y divide-hairline/40 rounded-2xl border border-hairline/50 bg-card/40">
              {list.reports.map((report) => {
                const chat = reportChat(report.threadId, state);
                return <Row key={report.id} report={report} chat={chat?.name ?? null} reviewing={reviewing === report.id} onReview={(open) => setReviewing(open ? report.id : null)}
                  onOpen={chat ? () => openReport(report, chat) : undefined} onChanged={load} />;
              })}
            </ul>
          ) : (
            <section aria-label={t("bugReports.empty")} className="px-6 py-12 text-center">
              <SeiraCharacter state="sleep" size={96} className="mx-auto mb-2" />
              <p className="text-[14px] text-ink-secondary">{t("bugReports.empty")}</p>
              <p className="mt-1 text-[13px] text-ink-tertiary">{t("bugReports.emptyHint")}</p>
            </section>
          ))}
        </div>
      </div>
    </ToolPage>
  );
}
