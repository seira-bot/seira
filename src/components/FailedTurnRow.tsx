import type { ReactNode } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { useDesktopCapabilities } from "@/components/DesktopCapabilities";
import type { InstanceInfo, Message } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { EngineSetup } from "./EngineSetup";
import { CHATGPT_USAGE_URL, ManageUsageLink } from "./ChatGptPlanStatus";
import { CODEX_USAGE_URL, codexUsageLimitReached } from "../../shared/codex-usage-limit";
import { ClaudeUpdatePrompt } from "./ClaudeUpdatePrompt";
import { MacCuaRecoveryActions } from "./MacCuaRecoveryActions";
import { macCuaPermissionMessage, missingMacCuaPermissions } from "@/lib/mac-cua-permissions";
import { PlaceNoteRow } from "./PlaceNoteRow";
import { claudeUpdateTarget, failedTurnCause, failedTurnNotice, signedOutEngine } from "@/lib/failed-turn";
import { plainErrorLine } from "@/lib/plain-error";
import { withCode } from "@/lib/server-error";
import { openPlaceAction, placeRowViewFor, usePlaceSeat, worksOnSimpleLabel } from "@/lib/place-view";
import type { PlaceRow } from "../../shared/place-view";
import { trialCreditKind, type TrialCreditRefusal } from "../../shared/trial-credit";
import { TrialCreditNotice } from "./TrialCreditNotice";
import { PartlyDoneRow } from "./PartlyDoneRow";
import { ReviewReportButton } from "./BugOffer";
import type { BugOffer } from "../../shared/devs-report-status";
import type { LocaleKey } from "@/locales";
import { isProviderSafetyBlock, PROVIDER_SAFETY_HELP_URL } from "../../shared/provider-safety";
import { THIS_COMPUTER_NOT_READY } from "../../shared/your-computer";
import { usePastLimitNotice, useLimitResetContinue, useWaitingContinuation } from "./EngineUsage";
import { UseSavedResetInChat } from "./UseSavedReset";
import { useFailedTurnFix } from "./FailedTurnFix";
import { useReactor } from "@/lib/cloud-guest";
import { t } from "@/lib/i18n";
import { ui } from "@/lib/ui-anchor";
import { PanelNeedsYou } from "./panel/PanelNeedsYou";
import { DockedQuestion } from "./panel/DockedQuestion";

export function ErrorRow({
  message,
  headline: plainHeadline,
  onRetry,
  action, status, beside, control, review,
  setupInstance,
  claudeUpdateInstance,
  errorCode,
}: {
  message: string;
  headline?: string;
  /** An engine or provider failure's `SEI-` code, shown after the headline. */
  errorCode?: string;
  onRetry?: () => void;
  action?: { label: string; onClick: () => void } | null; /** a setting's own control that fixes this failure, below the row's action */ control?: ReactNode;
  /** another way to go on, next to the row's action */ beside?: ReactNode;
  /** what happens next by itself, above the row's action */ status?: string;
  /** a text button after the retry or action button */ review?: ReactNode;
  setupInstance?: InstanceInfo;
  claudeUpdateInstance?: InstanceInfo;
}) {
  const { capabilities, ready } = useDesktopCapabilities();
  const failedPermissions = missingMacCuaPermissions(message);
  const currentPermissions = missingMacCuaPermissions(capabilities.localComputer.message);
  const macCuaReason = ready && capabilities.host.platform === "darwin" &&
    capabilities.localComputer.available === false && capabilities.localComputer.reasonCode !== "remote-server" &&
    message.startsWith(THIS_COMPUTER_NOT_READY) &&
    failedPermissions.length > 0 && failedPermissions.join(",") === currentPermissions.join(",")
    ? macCuaPermissionMessage(currentPermissions)
    : null;
  const headline = macCuaReason ?? plainHeadline ?? message;
  const usageUrl = action ? null : message.includes("subscription_sharing_usage_limit_exceeded") ? CHATGPT_USAGE_URL : codexUsageLimitReached(message) ? CODEX_USAGE_URL : null;
  return (
    <div className="flex justify-start">
      <div data-error-card="" className="w-fit max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct))] rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-2.5 text-[14px] text-danger">
        <DockedQuestion><div className="flex items-start gap-2">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{withCode(headline, errorCode)}</span>
        </div></DockedQuestion>
        {headline !== message && <details className="mt-2 text-[12px] text-ink-secondary"><summary className="cursor-pointer">{macCuaReason ? t("computer.mac.permission.driverDetail") : t("chat.error.details")}</summary><p className="mt-1 break-words">{message}</p></details>}
        {status && <p role="status" className="mt-1.5 text-[13px] text-ink-secondary">{status}</p>}
        {macCuaReason &&
          <MacCuaRecoveryActions reason={message} />}
        <div className={beside ? "mt-1.5 flex flex-wrap items-start gap-2 [&>*]:mt-0" : "contents"}>{usageUrl ? (
          <ManageUsageLink href={usageUrl} className="ui-button ui-button-md mt-2 border-transparent bg-ink text-app hover:brightness-110" />
        ) : claudeUpdateInstance ? (
          <ClaudeUpdatePrompt instance={claudeUpdateInstance} onRetry={onRetry} />
        ) : isProviderSafetyBlock(message) ? (
          <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">
            {t("chat.providerSafety.guidance")}{" "}
            <a href={PROVIDER_SAFETY_HELP_URL} target="_blank" rel="noreferrer" className="underline">{t("chat.providerSafety.about")}</a>
          </p>
        ) : setupInstance &&
        !(setupInstance.snapshot.state === "available" && setupInstance.snapshot.authenticated !== false) ? (
          <EngineSetup instance={setupInstance} className="mt-2 text-ink-secondary" />
        ) : action !== undefined ? (
          action && (
            <button
              type="button"
              onClick={action.onClick}
              className="ui-button ui-button-md mt-1.5 rounded-full border-danger/30 bg-transparent text-danger hover:bg-danger/15"
            >
              {action.label}
            </button>
          )
        ) : (
          onRetry && (
            <button
              data-ui={ui("message.retry")}
              onClick={onRetry}
              className="ui-button ui-button-md mt-1.5 rounded-full border-danger/30 bg-transparent text-danger hover:bg-danger/15"
            >
              <RefreshCw size={12} /> {t("chat.retry")}
            </button>
          )
        )}{beside}</div>{review}{control}
      </div>
    </div>
  );
}

function PlaceFailedRow({ place, botId, threadId, onRetry, notice }: {
  /** The turn ran; the row only says what it ran without: a neutral note, no Retry. */
  notice?: boolean;
  place: PlaceRow;
  botId: string;
  threadId?: string;
  onRetry?: () => void;
}) {
  const dispatch = useStoreDispatch(), config = useStoreSelector((state) => state.config);
  const { capabilities } = useDesktopCapabilities();
  const seat = usePlaceSeat(config, capabilities);
  const computer = useStoreSelector((state) => state.bots.find((candidate) => candidate.id === botId)?.computer);
  const view = placeRowViewFor(place, seat, worksOnSimpleLabel(computer, capabilities.host.platform));
  const id = view.action?.id;
  const onClick = !id ? undefined
    : id === "try-again" ? onRetry
    : () => { openPlaceAction(id, { botId, threadId }, dispatch); };
  const action = view.action && onClick ? { label: view.action.label, onClick } : null;
  return notice ? <PlaceNoteRow message={view.line} action={action} /> : <ErrorRow message={view.line} action={action} />;
}

const TRIAL_CREDIT_LINE: Record<"paused" | "too_low", LocaleKey> = { paused: "engines.trialCreditPaused", too_low: "engines.trialCreditTooLow" };
function TrialCreditFailedRow({ kind, onRetry }: { kind: TrialCreditRefusal; onRetry?: () => void }) {
  const dispatch = useStoreDispatch();
  if (kind === "used_up" || kind === "ended") return <TrialCreditNotice kind={kind} />;
  if (kind === "paused") return <ErrorRow message={t(TRIAL_CREDIT_LINE[kind])} onRetry={onRetry} />;
  return <ErrorRow message={t(TRIAL_CREDIT_LINE[kind])} action={{ label: t("chat.error.connectOwnAi"), onClick: () => dispatch({ type: "toggleAppSettings", open: true, section: "engines" }) }} />;
}

type FailedTurnProps = { tool: NonNullable<Message["tool"]>; engine: InstanceInfo | undefined; onRetry?: () => void; botId?: string; threadId?: string; messageAt?: number; offer?: BugOffer };

/** A failed turn. In Panel the newest one is a Needs-you card: it waits on the person until they try again or reply. */
export function FailedTurnRow({ needsYou = false, messageId, ...props }: FailedTurnProps & { needsYou?: boolean; messageId?: string }) {
  const waiting = useWaitingContinuation(props.botId, props.threadId);
  const automatic = needsYou ? waiting?.automatic : undefined;
  return (
    <PanelNeedsYou kind="failed" active={needsYou && !props.tool.notice && !automatic} botId={props.botId} cardId={messageId}>
      <FailedTurnBody {...props} waiting={waiting !== undefined} automatic={automatic} />
    </PanelNeedsYou>
  );
}

function FailedTurnBody({ tool, engine, onRetry, botId, threadId, messageAt, offer, waiting, automatic }: FailedTurnProps & {
  /** A continuation already waits in this conversation. */
  waiting: boolean;
  /** Seira set that one up by itself, for this turn. */
  automatic?: NonNullable<ReturnType<typeof useWaitingContinuation>>["automatic"];
}) {
  const viewer = useReactor();
  const resume = useLimitResetContinue(botId, threadId, tool.limitResetsAt, waiting), fix = useFailedTurnFix(tool, botId, threadId);
  const past = usePastLimitNotice(tool, messageAt);
  if (tool.place && botId) return <PlaceFailedRow place={tool.place} botId={botId} threadId={threadId} onRetry={onRetry} notice={tool.notice} />;
  const credit = trialCreditKind(failedTurnCause(tool.name) ?? "");
  if (credit) return <TrialCreditFailedRow kind={credit} onRetry={onRetry} />;
  const { cause, notice } = failedTurnNotice(tool);
  const reviewId = offer?.state === "offer" && offer.for === viewer ? offer.id : undefined;
  if (tool.partial) return <PartlyDoneRow cause={withCode(notice ?? cause, tool.errorCode)} onRetry={onRetry} review={reviewId && <ReviewReportButton offerId={reviewId} tone="warning" />} />;
  if (past && !automatic) return past;
  const signedOut = signedOutEngine(tool, engine);
  const savedReset = onRetry && engine && botId && threadId && codexUsageLimitReached(cause) ? <UseSavedResetInChat engine={engine.instanceId} botId={botId} threadId={threadId} onRetry={onRetry} /> : undefined;
  return (
    <ErrorRow
      message={notice ?? cause}
      headline={signedOut ? t("chat.error.signedOut", { name: signedOut.displayName }) : notice ?? plainErrorLine(cause)}
      onRetry={onRetry}
      action={automatic?.action ?? resume ?? fix.action} status={automatic?.status} control={fix.control} beside={savedReset}
      review={reviewId && <ReviewReportButton offerId={reviewId} tone="danger" />}
      setupInstance={tool.setup ? engine : undefined}
      claudeUpdateInstance={tool.claudeUpdate ? claudeUpdateTarget(engine) : undefined}
      errorCode={tool.errorCode}
    />
  );
}
