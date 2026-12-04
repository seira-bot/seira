import { t } from "@/lib/i18n";
import type { AccessGrant } from "@/lib/department-access";
import type { Bot } from "@/state/store";

export const isLimited = (grant: AccessGrant | undefined): grant is AccessGrant => Boolean(grant && grant.departments.length + grant.bots.length > 0);

const levelText = (level: "view" | "chat"): string => t(level === "chat" ? "invite.level.chat" : "invite.level.view");

function Group({ label, items }: { label: string; items: Array<{ key: string; name: string; level: "view" | "chat" }> }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-[12px] leading-4 text-ink-secondary">{label}</span>
      <ul className="flex flex-col">
        {items.map((item) => (
          <li key={item.key} data-access-grant-item={item.key} className="flex min-w-0 items-baseline justify-between gap-3 text-[13px] leading-[18px]">
            <span dir="auto" className="min-w-0 truncate text-ink">{item.name}</span>
            <span className="shrink-0 text-ink-secondary">{levelText(item.level)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What one member can use: the whole team, or each chosen department and bot with its level. */
export function AccessSummary({ grant, bots }: { grant: AccessGrant | undefined; bots: readonly Bot[] }) {
  if (!isLimited(grant)) return <p data-access-grant="whole" className="text-[13px] text-ink">{t("people.access.whole")}</p>;
  return (
    <div data-access-grant="limited" className="flex min-w-0 flex-col gap-2">
      {grant.departments.length > 0 && (
        <Group label={t("teamAccess.departments")} items={grant.departments.map((item) => ({ key: `department:${item.name}`, name: item.name || t("settings.section.general"), level: item.level }))} />
      )}
      {grant.bots.length > 0 && (
        <Group label={t("teamAccess.bots")} items={grant.bots.map((item) => ({ key: `bot:${item.id}`, name: bots.find((bot) => bot.id === item.id)?.name ?? t("teamAccess.removedBot"), level: item.level }))} />
      )}
    </div>
  );
}
