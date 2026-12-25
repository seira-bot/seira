import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { activeLocale, t } from "@/lib/i18n";
import { useWhatsAppConnection, type WhatsAppConnectionProblem } from "@/lib/whatsapp-numbers";
import { backupSizeText } from "@/lib/workspace-backup-sizes";
import { bringInView, Row } from "./WhatsAppParts";
import type { WhatsAppNumberView } from "../../shared/whatsapp-numbers";

/** The connection of one number. A detail that nobody knows has no row. */
export function WhatsAppConnectionSection({ number }: { number: WhatsAppNumberView }) {
  const { details, clear } = useWhatsAppConnection(number.id, number.status.state);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<WhatsAppConnectionProblem | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const lastSeen = number.status.state === "connected"
    ? t("apps.whatsapp.connection.now")
    : details?.lastSeenAt === undefined ? null : new Date(details.lastSeenAt).toLocaleString(activeLocale(), { dateStyle: "medium", timeStyle: "short" });
  const rows = [
    { label: t("apps.whatsapp.connection.linkedAs"), value: number.phone || null },
    { label: t("apps.whatsapp.connection.lastSeen"), value: lastSeen },
    { label: t("apps.whatsapp.connection.storage"), hint: t("apps.whatsapp.connection.storage.hint"), value: details?.storageBytes === undefined ? null : backupSizeText(details.storageBytes) },
  ].filter(({ value }) => value !== null);
  const downloaded = details?.downloadedBytes;
  if (rows.length === 0 && downloaded === undefined) return null;
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    const wrong = await clear();
    if (!mounted.current) return;
    setBusy(false);
    setProblem(wrong);
  };
  return (
    <section aria-labelledby="whatsapp-connection-title" data-whatsapp-connection="" className="flex flex-col gap-1">
      <h4 id="whatsapp-connection-title" className="text-[13px] font-semibold leading-5 text-ink">{t("apps.whatsapp.connection.title")}</h4>
      <div className="flex flex-col divide-y divide-hairline/40">
        {rows.map(({ value, ...row }) => <Row key={row.label} {...row}>{value}</Row>)}
        {downloaded !== undefined && (
          <Row label={t("apps.whatsapp.connection.downloaded")} hint={t("apps.whatsapp.connection.downloaded.hint")}>
            <span>{backupSizeText(downloaded)}</span>
            <button
              type="button"
              aria-disabled={busy}
              onClick={() => void run()}
              className="inline-flex h-7 items-center gap-1.5 rounded-full bg-control/80 px-2.5 text-[12px] font-medium leading-4 text-ink transition-colors hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus aria-disabled:opacity-50"
            >
              {busy && <Loader2 size={12} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
              {t("apps.whatsapp.connection.clear")}
            </button>
          </Row>
        )}
      </div>
      {problem && <p ref={bringInView} role="alert" className="text-[13px] leading-5 text-danger">{t(problem === "not_running" ? "apps.whatsapp.chats.notRunning" : "apps.whatsapp.connection.clearFailed")}</p>}
    </section>
  );
}
