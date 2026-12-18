import { useEffect, useState } from "react";
import { MessageCircle } from "lucide-react";

import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import type { LocaleKey } from "@/locales";
import { api } from "@/state/store";
import { RowIcon, RowText, rowCls } from "../bot-panel/rows";

const stateLabels = new Map<string, LocaleKey>([
  ["not_set_up", "botWhatsAppAgent.notSetUp"],
  ["checking", "botWhatsAppAgent.checking"],
  ["waiting_first_message", "botWhatsAppAgent.waitingFirstMessage"],
  ["connected", "botWhatsAppAgent.connected"],
  ["key_rejected", "botWhatsAppAgent.keyRejected"],
  ["used_elsewhere", "botWhatsAppAgent.usedElsewhere"],
  ["unreachable", "botWhatsAppAgent.unreachable"],
]);

export function WhatsAppAgentRow({ botId, card = false }: { botId: string; card?: boolean }) {
  const admin = useOwnerOrAdmin();
  const [status, setStatus] = useState<{ botId: string; label: LocaleKey } | null>(null);

  useEffect(() => {
    if (admin !== true) return;
    const controller = new AbortController();
    void api<{ available?: boolean; state?: string } | null>(`/api/bots/${encodeURIComponent(botId)}/whatsapp-agent`, {
      signal: controller.signal,
    }).then(
      (answer) => {
        if (controller.signal.aborted) return;
        setStatus(answer?.available === true
          ? { botId, label: stateLabels.get(answer.state ?? "") ?? "botWhatsAppAgent.unknown" }
          : null);
      },
      () => { if (!controller.signal.aborted) setStatus(null); },
    );
    return () => controller.abort();
  }, [admin, botId]);

  if (admin !== true || status?.botId !== botId) return null;
  return (
    <div className={card ? `${rowCls} rounded-xl bg-card` : rowCls} data-panel-row="whatsapp-agent">
      <RowIcon icon={MessageCircle} />
      <RowText title={t("botWhatsAppAgent.title")} hint={t(status.label)} />
    </div>
  );
}
