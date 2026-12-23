import { useEffect, useId, useMemo, useState } from "react";
import { Check, ChevronDown, X } from "lucide-react";
import { useStore, type Message } from "@/state/store";
import { formatElapsed } from "@/lib/working-time";
import { BotAvatar } from "./Avatar";
import { describeRun, runHeadline, runStatus, stepCountLabel, type RunStatus } from "@/lib/activity-runs";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { usePanelLayout } from "@/lib/panel-layout";
import { useStoreDispatch } from "@/state/store-select";
import { toolStepLabel } from "@/lib/tool-step-label";
import { BOT_TURN_INDENT } from "./chat-bubble";
import { StepRowContext } from "./step-row";
import { TraceDialog } from "./usage/TraceView";
import { WorkingDots } from "./WorkingIndicator";

const MAX_AVATARS = 4;

function InvolvedBots({ botId, messages }: { botId: string; messages: Message[] }) {
  const { state } = useStore();
  const ids = useMemo(() => {
    const found = [botId, ...messages.map((message) => message.comm?.withBotId)];
    return [...new Set(found)].filter((id): id is string => !!id && state.bots.some((bot) => bot.id === id)).slice(0, MAX_AVATARS);
  }, [botId, messages, state.bots]);
  return (
    <span data-run-bots className="flex shrink-0 items-center">
      {ids.map((id) => (
        <span key={id} className="-ms-1.5 first:ms-0 rounded-full ring-2 ring-app">
          <BotAvatar bot={state.bots.find((bot) => bot.id === id)!} size={20} />
        </span>
      ))}
    </span>
  );
}

export function ActivityRun({
  messages,
  label,
  forceOpen = false,
  botId,
  durationMs,
  status,
  trace,
  flush = false,
  children,
}: {
  messages: Message[];
  /** A turn's own headline ("Worked for 29s") in place of the sum of its steps. */
  label?: string;
  forceOpen?: boolean;
  /** Simple mode: the chat's bot, first of the avatars in the head. */
  botId?: string;
  /** Simple mode: how long the turn took, shown at the end of the head. */
  durationMs?: number;
  /** Advanced mode and Panel: "working" while the turn runs; otherwise Advanced's card says "failed" when a step did. */
  status?: RunStatus;
  /** Advanced mode: the recorded trace of this turn, reached from the foot of the open card. */
  trace?: { id: string; at: number; durationMs?: number };
  /** Without the room a chat leaves for the bot's face: a thread's pane has no such column. */
  flush?: boolean;
  children: React.ReactNode;
}) {
  // Panel draws one collapsed line per turn, Simple's, that opens in place; every step is in pane 4's Run log.
  const panel = usePanelLayout(), advanced = useAdvancedMode() && !panel;
  const [open, setOpen] = useState(forceOpen || advanced);
  const [tracing, setTracing] = useState(false);
  const bodyId = useId();
  const state = status ?? runStatus(messages);
  const working = panel && state === "working";
  const summary = advanced ? runHeadline(messages, state, label, trace?.durationMs)
    : panel ? t(working ? (messages.length === 1 ? "panel.activity.workingOne" : "panel.activity.workingMany") : messages.length === 1 ? "panel.activity.usedOne" : "panel.activity.usedMany", { count: messages.length })
      : (durationMs === undefined ? label : undefined) ?? describeRun(messages, toolStepLabel);
  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);
  return (
    <div data-activity-run data-run-status={advanced || panel ? state : undefined} data-panel-activity={panel ? "" : undefined} className={cn("flex min-w-0 justify-start", !flush && BOT_TURN_INDENT)}>
      <div className="min-w-0 max-w-[44rem] flex-1 overflow-hidden rounded-xl border border-hairline">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          title={open ? undefined : t("chat.run.showSteps")}
          className="flex h-10 w-full items-center gap-2.5 ps-3 pe-2.5 text-start text-[13px] text-ink-secondary transition-colors duration-[120ms] hover:bg-ink/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus motion-reduce:transition-none"
        >
          {(advanced || working) && state === "working" ? <WorkingDots size={3.5} className="shrink-0 text-accent" />
            : advanced && state === "failed" ? <X size={16} aria-hidden="true" className="shrink-0 text-danger" />
              : <Check size={16} aria-hidden="true" className="shrink-0 text-success" />}
          <span className={cn("min-w-0 truncate font-medium", advanced ? (state === "failed" ? "text-danger" : "text-ink") : "flex-1")}>{summary}</span>
          {!advanced && botId && <InvolvedBots botId={botId} messages={messages} />}
          {!advanced && durationMs !== undefined && durationMs >= 1_000 && <span data-run-duration className="shrink-0 text-[12px] tabular-nums text-ink-tertiary">{formatElapsed(durationMs)}</span>}
          {advanced && <span data-run-steps className="ms-auto shrink-0 text-[12px] tabular-nums text-ink-tertiary">{stepCountLabel(messages.length)}</span>}
          <ChevronDown size={14} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-transform duration-[240ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none", open && "rotate-180")} />
        </button>
        {open && (
          <div id={bodyId} className="animate-msg-in motion-reduce:animate-none">
            {advanced ? (
              <StepRowContext value>
                <div data-step-timeline className="relative mx-3 mb-2 mt-0.5 flex flex-col">
                  <span aria-hidden="true" className="absolute bottom-4 start-2.5 top-4 w-px bg-hairline" />
                  {children}
                </div>
              </StepRowContext>
            ) : (
              <div data-step-list className="mx-3 mb-3 mt-0.5 flex flex-col gap-2.5 border-s border-hairline ps-3">{children}</div>
            )}
            {panel && window.ogb?.remoteClient?.active !== true && (
              <OpenRunLog />
            )}
            {advanced && trace && (
              <div className="px-3 pb-2.5">
                <button type="button" onClick={() => setTracing(true)} data-testid="view-trace" className="text-[12px] text-ink-tertiary hover:text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
                  {t("trace.view")}
                </button>
              </div>
            )}
          </div>
        )}
        {tracing && trace && <TraceDialog id={trace.id} at={trace.at} onClose={() => setTracing(false)} />}
      </div>
    </div>
  );
}

/** Panel: the foot of an open activity line, which opens the turn's full Run log in pane 4. */
function OpenRunLog() {
  const dispatch = useStoreDispatch();
  return (
    <div className="px-3 pb-2.5">
      <button type="button" data-open-run-log="" onClick={() => dispatch({ type: "toggleInspector", open: true })}
        className="text-[12px] text-ink-secondary hover:text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
        {t("panel.activity.openRunLog")}
      </button>
    </div>
  );
}
