import { useEffect, useRef, useState } from "react";
import { ChevronRight, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { activeLocale, documentLanguage, t } from "@/lib/i18n";
import { useShowThreads } from "@/lib/thread-preferences";
import { formatTokens } from "@/lib/usage";
import { currentBotName, fetchFlags, formatCost, formatDuration, runStartedLabel, runTitle } from "@/lib/usage-trace";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { openThread } from "@/state/thread-navigation";
import { useStore } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { FLAG_RULES, type FlaggedRun, type UsageFlag, type UsageFlags } from "../../../shared/usage-flags";
import { BotAvatar } from "../Avatar";
import { Layer } from "../Layer";
import { SettingsGroup, SettingsRows } from "../SettingsPrimitives";
import { TraceView } from "./TraceView";

const SHOWN = 5;

const times = (value: number) => value.toLocaleString(documentLanguage(activeLocale()), { maximumFractionDigits: 1 });
const percent = (share: number) => String(Math.round(share * 100));

/** A flag as a short chip on the run's row. */
export function flagChip(flag: UsageFlag): string {
  switch (flag.kind) {
    case "long": return t("usage.flags.long", { times: times(flag.durationMs / flag.medianMs) });
    case "heavy": return t("usage.flags.heavy", { times: times(flag.tokens / flag.median) });
    case "errors": return flag.toolErrors ? t("trace.groupErrors", { count: String(flag.toolErrors) }) : t("usage.flags.ended");
    case "cache": return t("usage.flags.cache", { percent: percent(flag.cachedShare) });
    case "context": return t("usage.flags.context", { percent: percent(flag.share) });
  }
}

/** A flag as the sheet explains it: what tripped, with the number against the bot's usual run or the rule's limit. */
export function flagReason(flag: UsageFlag): { title: string; detail: string } {
  switch (flag.kind) {
    case "long": return { title: t("usage.flags.longTitle"), detail: t("usage.flags.longDetail", {
      duration: formatDuration(flag.durationMs), times: times(flag.durationMs / flag.medianMs), usual: formatDuration(flag.medianMs),
    }) };
    case "heavy": return { title: t("usage.flags.heavyTitle"), detail: t("usage.flags.heavyDetail", {
      tokens: formatTokens(flag.tokens), times: times(flag.tokens / flag.median), usual: formatTokens(flag.median),
    }) };
    case "errors": return { title: t("usage.flags.errorsTitle"), detail: [
      ...(flag.toolErrors ? [t("usage.flags.errorsDetail", { errors: String(flag.toolErrors), tools: String(flag.tools) })] : []),
      ...(flag.endedWithError ? [t("usage.flags.endedDetail")] : []),
    ].join(" ") };
    case "cache": return { title: t("usage.flags.cacheTitle"), detail: t("usage.flags.cacheDetail", {
      percent: percent(flag.cachedShare), tokens: formatTokens(flag.input), limit: percent(FLAG_RULES.cacheShareBelow),
    }) };
    case "context": return { title: t("usage.flags.contextTitle"), detail: t("usage.flags.contextDetail", {
      percent: percent(flag.share), limit: percent(FLAG_RULES.contextShareOver),
    }) };
  }
}

function RunFace({ run }: { run: FlaggedRun }) {
  const { state } = useStore();
  const bot = state.bots.find((candidate) => candidate.id === run.botId);
  return bot ? <BotAvatar bot={bot} state="idle" size={22} animated={false} />
    : <span className="flex size-[22px] shrink-0 items-center justify-center rounded-full bg-raised text-[10px] font-semibold text-ink-secondary">{run.botName.slice(0, 1).toUpperCase()}</span>;
}

function useRunNames(run: FlaggedRun): { title: string; bot: string } {
  const { state } = useStore();
  return {
    title: runTitle({ title: run.title, source: run.source, bots: [{ id: run.botId, name: run.botName }] }, state.bots),
    bot: currentBotName(state.bots, run.botId, run.botName),
  };
}

function FlagRow({ run, onOpen }: { run: FlaggedRun; onOpen: () => void }) {
  const names = useRunNames(run);
  return (
    <li data-usage-flagged={run.id}>
      <button type="button" onClick={onOpen} className="grid w-full cursor-pointer grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-raised/50">
        <RunFace run={run} />
        <span className="min-w-0">
          <span className="block truncate text-[14px] text-ink">{names.title}</span>
          <span className="block truncate text-[12px] text-ink-tertiary">{runStartedLabel(run.startedAt)} · {names.bot}</span>
          <span className="mt-1.5 flex flex-wrap gap-1">
            {run.flags.map((flag) => (
              <span key={flag.kind} data-usage-flag={flag.kind}
                className={cn("ui-chip", flag.kind === "errors" ? "bg-danger/12 text-danger" : "bg-ink/[0.06] text-ink-secondary")}>{flagChip(flag)}</span>
            ))}
          </span>
        </span>
        <span className="flex items-center gap-3 text-[13px] tabular-nums">
          <span className="min-w-[3.5rem] text-right text-ink">{formatCost(run.costUsd)}</span>
          <ChevronRight size={14} className="text-ink-tertiary rtl:-scale-x-100" aria-hidden="true" />
        </span>
      </button>
    </li>
  );
}

/** One flagged run beside the page: why it stands out, where its time went and what failed, and the way to its chat. */
export function FlagSheet({ run, onClose }: { run: FlaggedRun; onClose: () => void }) {
  const names = useRunNames(run);
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const dialog = useRef<HTMLDivElement>(null);
  useModalDialog(dialog, onClose);
  const viewChat = () => {
    onClose();
    if (store.state().appSettingsOpen) store.dispatch({ type: "toggleAppSettings", open: false });
    openThread(store.dispatch, { botId: run.botId, threadId: run.threadId }, store.state(), showThreads);
  };
  const facts = [runStartedLabel(run.startedAt), names.bot, ...(run.timed ? [formatDuration(run.durationMs)] : []), formatCost(run.costUsd)];
  return (
    <Layer modal>
      <div className="ui-scrim fixed inset-0 z-[60] flex justify-end" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
        <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="usage-flag-title" data-usage-flag-sheet=""
          className="ui-modal flex h-full w-full max-w-[720px] animate-panel-in flex-col overflow-hidden rounded-none outline-none sm:rounded-s-[14px]">
          <header className="flex items-start gap-3 px-5 pb-3 pt-4">
            <span className="pt-0.5"><RunFace run={run} /></span>
            <div className="min-w-0 flex-1">
              <h2 id="usage-flag-title" className="truncate text-[17px] font-semibold text-ink">{names.title}</h2>
              <p className="truncate text-[12px] tabular-nums text-ink-tertiary">{facts.join(" · ")}</p>
            </div>
            <button type="button" onClick={onClose} aria-label={t("common.close")} className="ui-icon-button"><X size={16} /></button>
          </header>
          <div className="ui-modal-divider" />
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
            <section aria-labelledby="usage-flag-why">
              <h3 id="usage-flag-why" className="mb-2 text-[13px] font-medium text-ink-secondary">{t("usage.flags.why")}</h3>
              <ul className="flex flex-col divide-y divide-hairline/40 rounded-xl border border-hairline/50" data-testid="usage-flag-reasons">
                {run.flags.map((flag) => {
                  const reason = flagReason(flag);
                  return (
                    <li key={flag.kind} data-usage-flag-reason={flag.kind} className="px-4 py-3">
                      <div className={cn("text-[14px] font-medium", flag.kind === "errors" ? "text-danger" : "text-ink")}>{reason.title}</div>
                      <p className="mt-0.5 text-[13px] leading-[18px] text-ink-secondary">{reason.detail}</p>
                    </li>
                  );
                })}
              </ul>
            </section>
            <TraceView id={run.id} at={run.startedAt} />
          </div>
          <div className="ui-modal-divider" />
          <footer className="flex justify-end gap-2 px-5 py-3">
            <button type="button" onClick={viewChat} data-usage-flag-chat="" className="ui-button ui-button-md ui-button-primary">{t("usage.flags.viewChat")}</button>
          </footer>
        </div>
      </div>
    </Layer>
  );
}

/** Overview's "Needs a look": the period's runs that fixed rules flag, each opening a sheet that says why. */
export function NeedsALook({ range, version }: { range: { from: string; to: string }; version: number }) {
  const [flags, setFlags] = useState<UsageFlags | null>(null);
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<FlaggedRun | null>(null);
  useEffect(() => {
    let current = true;
    void fetchFlags(range).then((next) => { if (current) setFlags(next); }).catch(() => { if (current) setFlags(null); });
    return () => { current = false; };
  }, [range, version]);
  useEffect(() => { setAll(false); }, [range]);
  if (!flags?.runs.length) return null;
  const shown = all ? flags.runs : flags.runs.slice(0, SHOWN);
  return (
    <SettingsGroup label={t("usage.flags.title")} block="needs-look" footnote={t("usage.flags.footnote")}>
      <SettingsRows>
        <ul className="flex flex-col p-1" data-testid="usage-flagged">
          {shown.map((run) => <FlagRow key={run.id} run={run} onOpen={() => setOpen(run)} />)}
        </ul>
        {!all && flags.runs.length > SHOWN && (
          <div className="px-4 py-2">
            <button type="button" onClick={() => setAll(true)} className="settings-quiet cursor-pointer">{t("usage.flags.more", { count: String(flags.runs.length) })}</button>
          </div>
        )}
      </SettingsRows>
      {open && <FlagSheet run={open} onClose={() => setOpen(null)} />}
    </SettingsGroup>
  );
}
