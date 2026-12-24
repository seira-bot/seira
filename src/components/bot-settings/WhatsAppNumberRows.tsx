import { useState } from "react";
import { Smartphone } from "lucide-react";

import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { useWhatsAppNumbers } from "@/lib/whatsapp-numbers";
import { useStore, type Bot } from "@/state/store";
import { numbersOfBot, type WhatsAppNumberOfBot } from "../../../shared/whatsapp-numbers";
import { NavRow } from "../bot-panel/rows";
import { WhatsAppNumberWindow } from "../lazy-screens";

function hintOf({ role, department }: WhatsAppNumberOfBot): string {
  const params = { role: t(`apps.whatsapp.numbers.role.${role}` as const) };
  return department === undefined ? t("botWhatsAppNumber.hint", params) : t("botWhatsAppNumber.throughDepartment", { ...params, department });
}

/** One row for each linked WhatsApp number that the bot handles. A row opens the page of its number. */
export function WhatsAppNumberRows({ bot, card = false }: { bot: Pick<Bot, "id" | "section" | "movedTo">; card?: boolean }) {
  const { state } = useStore();
  const admin = useOwnerOrAdmin() === true;
  const available = admin && state.config?.whatsappPreview === true && !bot.movedTo;
  const [opened, setOpened] = useState<string | null>(null);
  const controls = useWhatsAppNumbers(available && opened !== null, state.bots, available);
  if (!available) return null;
  const rows = numbersOfBot(controls.numbers ?? [], bot).map((number) => (
    <NavRow
      key={number.id}
      data-panel-row="whatsapp-number"
      icon={Smartphone}
      title={number.name}
      hint={hintOf(number)}
      onClick={() => setOpened(number.id)}
    />
  ));
  return (
    <>
      {card && rows.length > 0 ? <div className="divide-y divide-hairline/40 overflow-hidden rounded-xl bg-card">{rows}</div> : rows}
      {opened !== null && <WhatsAppNumberWindow first={opened} numbers={controls} bots={state.bots} sections={state.sections ?? []} onClose={() => setOpened(null)} />}
    </>
  );
}
