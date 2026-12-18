import { useEffect, useState } from "react";
import { MessageCircle } from "lucide-react";

import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import type { LocaleKey } from "@/locales";
import { api } from "@/state/store";
import { RowIcon, RowText, buttonCls, rowCls } from "../bot-panel/rows";
import { WhatsAppAgentPanel, type WhatsAppAgentAnswer } from "./WhatsAppAgentPanel";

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
  const [status, setStatus] = useState<{ botId: string; answer: WhatsAppAgentAnswer } | null>(null);
  const [openFor, setOpenFor] = useState<string | null>(null);

  useEffect(() => {
    if (admin !== true) return;
    const controller = new AbortController();
    void api<WhatsAppAgentAnswer | null>(`/api/bots/${encodeURIComponent(botId)}/whatsapp-agent`, {
      signal: controller.signal,
    }).then(
      (answer) => {
        if (controller.signal.aborted) return;
        setStatus(answer?.available === true ? { botId, answer } : null);
      },
      () => { if (!controller.signal.aborted) setStatus(null); },
    );
    return () => controller.abort();
  }, [admin, botId]);

  if (admin !== true || status?.botId !== botId) return null;
  const { answer } = status;
  const open = openFor === botId;
  const label = stateLabels.get(answer.state ?? "") ?? "botWhatsAppAgent.unknown";
  return (
    <div className={card ? "rounded-xl bg-card" : undefined}>
      <div className={rowCls} data-panel-row="whatsapp-agent">
        <RowIcon icon={MessageCircle} />
        <RowText title={t("botWhatsAppAgent.title")} hint={t(label)} />
        <button type="button" className={buttonCls} aria-expanded={open} onClick={() => setOpenFor(open ? null : botId)}>
          {t(open ? "botWhatsAppAgent.close" : answer.state === "not_set_up" ? "botWhatsAppAgent.setUp" : "botWhatsAppAgent.manage")}
        </button>
      </div>
      {open && <WhatsAppAgentPanel botId={botId} answer={answer} onAnswer={(next) => setStatus({ botId, answer: next })} />}
    </div>
  );
}
