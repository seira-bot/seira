import { activeLocale, t } from "@/lib/i18n";
import { useWhatsAppConnection } from "@/lib/whatsapp-numbers";
import { backupSizeText } from "@/lib/workspace-backup-sizes";
import { Row } from "./WhatsAppParts";
import type { WhatsAppNumberView } from "../../shared/whatsapp-numbers";

/** The connection of one number. A detail that nobody knows has no row. */
export function WhatsAppConnectionSection({ number }: { number: WhatsAppNumberView }) {
  const details = useWhatsAppConnection(number.id, number.status.state);
  const lastSeen = number.status.state === "connected"
    ? t("apps.whatsapp.connection.now")
    : details?.lastSeenAt === undefined ? null : new Date(details.lastSeenAt).toLocaleString(activeLocale(), { dateStyle: "medium", timeStyle: "short" });
  const rows = [
    { label: t("apps.whatsapp.connection.linkedAs"), value: number.phone || null },
    { label: t("apps.whatsapp.connection.lastSeen"), value: lastSeen },
    { label: t("apps.whatsapp.connection.storage"), hint: t("apps.whatsapp.connection.storage.hint"), value: details?.storageBytes === undefined ? null : backupSizeText(details.storageBytes) },
  ].filter(({ value }) => value !== null);
  if (rows.length === 0) return null;
  return (
    <section aria-labelledby="whatsapp-connection-title" data-whatsapp-connection="" className="flex flex-col gap-1">
      <h4 id="whatsapp-connection-title" className="text-[13px] font-semibold leading-5 text-ink">{t("apps.whatsapp.connection.title")}</h4>
      <div className="flex flex-col divide-y divide-hairline/40">
        {rows.map(({ value, ...row }) => <Row key={row.label} {...row}>{value}</Row>)}
      </div>
    </section>
  );
}
