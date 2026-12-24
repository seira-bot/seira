import { Clock, Pencil, Trash2 } from "lucide-react";

import type { SteerQueueReason } from "../../shared/wire";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { replySnippet } from "@/lib/replies";
import { splitTranscriptCitations } from "@/lib/citations";
import { BAR_PILL } from "./composer-simple";

const ATTACHMENT_TAG = /<attached-(?:image|file)\s/;

function queuedMessageLabel(text: string): string {
  return splitTranscriptCitations(text).citations.length || ATTACHMENT_TAG.test(text) ? replySnippet(text, 500) : text;
}

export function composerCanSteerQueuedMessages(
  busy: boolean,
  locked: boolean,
  pendingCount: number,
  approvalPending = false,
): boolean {
  return busy && !locked && !approvalPending && pendingCount > 0;
}

export function roomSteersQueued(busyEngineCanSteer: boolean, busyBotId: string | null | undefined): boolean {
  return busyEngineCanSteer || !busyBotId;
}

export const DOUBLE_ENTER_STEER_WINDOW_MS = 1_500;

export function doubleEnterSteerWindowExpiresAt(
  prevPendingCount: number,
  pendingCount: number,
  busy: boolean,
  canSteer: boolean,
  now = Date.now(),
): number | null {
  if (!busy || !canSteer) return null;
  return pendingCount > prevPendingCount ? now + DOUBLE_ENTER_STEER_WINDOW_MS : null;
}

export function doubleEnterSteersQueue(
  windowExpiresAt: number,
  now: number,
  pendingCount: number,
  hasContent: boolean,
): boolean {
  return !hasContent && pendingCount > 0 && now < windowExpiresAt;
}

/** The messages that wait for the bot. Each has its own Add now; an engine that takes nothing mid-turn, and a room's
 * queue, act on the one at the front. */
export function QueuedComposerMessages({
  items,
  name,
  working,
  onSteer,
  nextOnly = false,
  steering = null,
  steerInterrupts = false,
  onCancel,
  onEdit,
  oneThreadPerBot = false,
  onSeePlans,
  dock = false,
}: {
  items: Array<{ queueId: string; text: string; reason?: SteerQueueReason }>;
  name: string;
  working: boolean;
  /** Above a phone's dock, where the strip is a card of its own instead of tucking under the box. */
  dock?: boolean;
  oneThreadPerBot?: boolean;
  onSeePlans?: () => void;
  onSteer?: (queueId: string) => void;
  nextOnly?: boolean;
  /** The message on its way into the turn, or "all". */
  steering?: string | null;
  steerInterrupts?: boolean;
  onCancel: (queueId: string) => void;
  onEdit?: (queueId: string) => void;
}) {
  if (!items.length) return null;

  const multiple = items.length > 1;
  const interruptLabel = t(multiple ? "composer.queued.stopAndSendAll" : "composer.queued.stopAndSend");
  const interruptHint = multiple ? t("composer.queued.steerAllInterruptHint", { count: items.length }) : t("composer.queued.steerInterruptHint");
  const held = items.some((item) => item.reason === "group-turn" || item.reason === "capacity");

  return (
    <div
      className={cn(
        "relative z-[1] max-h-40 overflow-y-auto border border-hairline/60 bg-[color-mix(in_srgb,var(--color-app),var(--color-ink)_4%)]",
        dock ? "mb-2 rounded-2xl pb-1" : "mx-3 -mb-3 rounded-t-2xl border-b-0 pb-3",
      )}
      aria-label={
        items.length === 1
          ? t("composer.queued.regionOne")
          : t("composer.queued.regionMany", { count: items.length })
      }
      aria-live="polite"
    >
      {!held && <p className="px-3.5 pt-2 text-[12px] font-medium leading-4 text-ink-secondary">{working ? t("composer.queued.waits", { name }) : t("composer.queued.notSent")}</p>}
      {items.some((item) => item.reason === "group-turn") && (
        <p className="px-3.5 pt-2 text-[12px] text-ink-secondary">{t("composer.queued.groupTurn")}</p>
      )}
      {items.some((item) => item.reason === "capacity") && (
        <p className="px-3.5 pt-2 text-[12px] text-ink-secondary">
          {t(oneThreadPerBot ? "composer.queued.capacityStarter" : "composer.queued.capacity")}
          {oneThreadPerBot && onSeePlans && <>{" "}<button type="button" className="underline" onClick={onSeePlans}>{t("composer.queued.seePlans")}</button></>}
        </p>
      )}
      <ul aria-label={t("composer.queued.list")}>
        {items.map((item, index) => {
          const label = queuedMessageLabel(item.text);
          const moving = steering === "all" || steering === item.queueId;
          return <li key={item.queueId} className="flex min-h-9 min-w-0 items-center gap-1.5 ps-3.5 pe-2 py-1">
            <Clock size={16} strokeWidth={1.75} className="shrink-0 text-ink-secondary" aria-hidden="true" />
            <span dir="auto" className="min-w-0 flex-1 truncate text-[14px] text-ink" title={label}>
              {label}
            </span>
            {onSteer && (index === 0 || !(nextOnly || steerInterrupts)) && (
              <button
                type="button"
                onClick={() => onSteer(item.queueId)}
                disabled={steering !== null}
                aria-label={steerInterrupts ? interruptLabel : t("composer.queued.addNowAria", { index: index + 1, count: items.length })}
                title={steerInterrupts ? interruptHint : t("composer.when.steerHint", { name })}
                className={cn(BAR_PILL, "h-7 px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:cursor-default disabled:opacity-60")}
              >
                {moving && !steerInterrupts ? t("composer.queued.adding") : steerInterrupts ? interruptLabel : t("composer.when.steer")}
              </button>
            )}
            {onEdit && (
              <button
                type="button"
                onClick={() => onEdit(item.queueId)}
                aria-label={t("composer.queued.editAria", { index: index + 1, count: items.length })}
                title={t("composer.queued.editTitle")}
                className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-secondary outline-none hover:bg-raised-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/60"
              >
                <Pencil size={14} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => onCancel(item.queueId)}
              aria-label={t("composer.queued.deleteAria", { index: index + 1, count: items.length })}
              title={t("composer.queued.deleteTitle")}
              className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-secondary outline-none hover:bg-raised-hover hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              <Trash2 size={14} aria-hidden="true" />
            </button>
          </li>;
        })}
      </ul>
    </div>
  );
}
