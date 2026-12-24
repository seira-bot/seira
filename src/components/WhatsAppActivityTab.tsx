import { Loader2 } from "lucide-react";

import { activeLocale, t } from "@/lib/i18n";
import { useWhatsAppActivity } from "@/lib/whatsapp-activity";
import { WHATSAPP_ACTIVITY_LIMIT, type WhatsAppActivityLine } from "../../shared/whatsapp-activity";

function when(at: number): string {
  const time = { hour: "2-digit", minute: "2-digit" } as const;
  return new Date(at).toDateString() === new Date().toDateString()
    ? new Date(at).toLocaleTimeString(activeLocale(), time)
    : new Date(at).toLocaleString(activeLocale(), { month: "short", day: "numeric", ...time });
}

function lineText(line: WhatsAppActivityLine, botName: (id: string) => string): string {
  if (line.event === "handoff") return t("apps.whatsapp.activity.handoff", { name: botName(line.bot), to: botName(line.to) });
  if (line.event === "given") return t("apps.whatsapp.activity.given", { to: botName(line.to) });
  return t(`apps.whatsapp.activity.${line.event}` as const, { name: botName(line.bot) });
}

/** What bots did with a number, the newest first. */
export function WhatsAppActivityTab({ numberId, botName }: { numberId: string; botName: (id: string) => string }) {
  const { lines, failed } = useWhatsAppActivity(numberId);
  return (
    <>
      {failed && <p role="alert" className="text-[13px] leading-5 text-danger">{t("apps.whatsapp.activity.failed")}</p>}
      {lines === null && !failed && (
        <span role="status" className="inline-flex items-center gap-2 py-2 text-[13px] leading-5 text-ink-secondary">
          <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
          {t("apps.whatsapp.link.waiting")}
        </span>
      )}
      {lines?.length === 0 && <p className="py-2 text-[13px] leading-5 text-ink-secondary">{t("apps.whatsapp.activity.empty")}</p>}
      {lines !== null && lines.length > 0 && (
        <ul aria-label={t("apps.whatsapp.numbers.tab.activity")} className="flex flex-col divide-y divide-hairline/40">
          {lines.map((line, index) => (
            // Two lines can be equal, and a new one comes first: counted from the oldest, a line keeps its key.
            <li key={lines.length - index} data-whatsapp-activity={line.event} className="flex items-baseline justify-between gap-4 py-2.5 text-[13px] leading-5">
              <span className="min-w-0 break-words text-ink">{lineText(line, botName)}</span>
              <time dateTime={new Date(line.at).toISOString()} className="shrink-0 text-[12px] text-ink-tertiary tabular-nums">{when(line.at)}</time>
            </li>
          ))}
        </ul>
      )}
      {lines !== null && lines.length >= WHATSAPP_ACTIVITY_LIMIT && <p className="text-[12px] leading-4 text-ink-tertiary">{t("apps.whatsapp.activity.limit", { count: WHATSAPP_ACTIVITY_LIMIT })}</p>}
    </>
  );
}
