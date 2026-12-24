import type { ReactNode } from "react";
import { Building2, TriangleAlert, UserRound, Users } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { WhatsAppLinkControls } from "@/lib/whatsapp-link";
import { Select } from "./Select";
import { WHATSAPP_HOLDER_CHOICES, WHATSAPP_SETUP_SCOPES, type WhatsAppHolderChoice } from "../../shared/whatsapp-link-setup";
import type { WhatsAppChatScope, WhatsAppPick } from "../../shared/whatsapp-numbers";

const CHOICE_TEXT = {
  bot: { title: "apps.whatsapp.link.who.bot", hint: "apps.whatsapp.link.who.bot.hint", icon: UserRound },
  department: { title: "apps.whatsapp.link.who.department", hint: "apps.whatsapp.link.who.department.hint", icon: Building2 },
  several: { title: "apps.whatsapp.link.who.several", hint: "apps.whatsapp.link.who.several.hint", icon: Users },
} as const;

export const SCOPE_TEXT: Record<WhatsAppChatScope, "apps.whatsapp.numbers.scope.all" | "apps.whatsapp.numbers.scope.new" | "apps.whatsapp.link.scope.chosen"> = {
  all: "apps.whatsapp.numbers.scope.all",
  new: "apps.whatsapp.numbers.scope.new",
  chosen: "apps.whatsapp.link.scope.chosen",
};

const PICKS: readonly WhatsAppPick[] = ["free", "turns"];

const labelClass = "text-[13px] font-medium leading-5 text-ink";

export function PickSwitch({ value, onChange }: { value: WhatsAppPick; onChange: (value: WhatsAppPick) => void }) {
  return (
    <div role="group" aria-label={t("apps.whatsapp.link.who.pick")} className="grid grid-cols-2 gap-1 rounded-full bg-inset p-1">
      {PICKS.map((pick) => (
        <button
          key={pick}
          type="button"
          aria-pressed={value === pick}
          onClick={() => onChange(pick)}
          className={cn(
            "h-7 rounded-full px-3 text-[12px] font-medium leading-4 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
            value === pick ? "bg-panel text-ink shadow-sm" : "text-ink-secondary hover:text-ink",
          )}
        >
          {t(pick === "free" ? "apps.whatsapp.numbers.pick.free" : "apps.whatsapp.numbers.pick.turns")}
        </button>
      ))}
    </div>
  );
}

function Choice({ value, checked, onSelect, children }: { value: WhatsAppHolderChoice; checked: boolean; onSelect: () => void; children?: ReactNode }) {
  const text = CHOICE_TEXT[value];
  const Icon = text.icon;
  return (
    <div className={cn("flex flex-col gap-3 rounded-xl border px-3 py-2.5", checked ? "border-ink/40 bg-raised/60" : "border-hairline/40")}>
      <label className="flex cursor-pointer items-start gap-2.5">
        <input type="radio" name="whatsapp-link-who" value={value} checked={checked} onChange={onSelect} className="mt-0.5 size-4 shrink-0 accent-[var(--color-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus" />
        <Icon size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary" />
        <span className="flex min-w-0 flex-col">
          <span className="text-[13px] font-medium leading-5 text-ink">{t(text.title)}</span>
          <span className="text-[12px] leading-4 text-ink-tertiary">{t(text.hint)}</span>
        </span>
      </label>
      {checked && children}
    </div>
  );
}

/** The step after a number is linked: its name, who handles it, which chats, and the note about bulk messages. */
export function WhatsAppLinkWho({ link }: { link: WhatsAppLinkControls }) {
  const { setup, bots, departments, changeSetup } = link;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="whatsapp-link-name" className={labelClass}>{t("apps.whatsapp.link.name")}</label>
        <input
          id="whatsapp-link-name"
          type="text"
          autoComplete="off"
          maxLength={60}
          placeholder={link.linkedPhone}
          value={setup.name}
          onChange={(event) => changeSetup({ name: event.target.value })}
          className="h-8 min-w-0 rounded-lg bg-raised px-3 text-[13px] text-ink placeholder:text-ink-tertiary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        />
      </div>

      <fieldset className="flex flex-col gap-1.5">
        <legend className={cn(labelClass, "mb-1.5")}>{t("apps.whatsapp.link.who")}</legend>
        <div className="flex flex-col gap-2">
          {WHATSAPP_HOLDER_CHOICES.map((value) => (
            <Choice key={value} value={value} checked={setup.choice === value} onSelect={() => changeSetup({ choice: value })}>
              {value === "bot" && (
                <Select aria-label={t("apps.whatsapp.link.who.botPick")} value={setup.botId ?? ""} onChange={(event) => changeSetup({ botId: event.target.value })}>
                  {bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                </Select>
              )}
              {value === "department" && (
                <>
                  <Select aria-label={t("apps.whatsapp.link.who.departmentPick")} value={setup.departmentId ?? ""} onChange={(event) => changeSetup({ departmentId: event.target.value })}>
                    {departments.map((department) => (
                      <option key={department.id} value={department.id}>{t("apps.whatsapp.link.who.departmentOption", { name: department.name, members: department.members.join(", ") })}</option>
                    ))}
                  </Select>
                  <PickSwitch value={setup.pick} onChange={(pick) => changeSetup({ pick })} />
                </>
              )}
              {value === "several" && <p className="text-[12px] leading-4 text-ink-tertiary">{t("apps.whatsapp.link.who.severalNote")}</p>}
            </Choice>
          ))}
        </div>
      </fieldset>

      {setup.choice !== "several" && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="whatsapp-link-scope" className={labelClass}>{t("apps.whatsapp.link.scope")}</label>
          <Select id="whatsapp-link-scope" value={setup.scope} onChange={(event) => changeSetup({ scope: event.target.value as WhatsAppChatScope })}>
            {WHATSAPP_SETUP_SCOPES.map((scope) => <option key={scope} value={scope}>{t(SCOPE_TEXT[scope])}</option>)}
          </Select>
          {setup.scope === "chosen" && <p className="text-[12px] leading-4 text-ink-tertiary">{t("apps.whatsapp.link.scope.chosenNote")}</p>}
        </div>
      )}

      <p className="flex items-start gap-2 text-[12px] leading-4 text-ink-secondary">
        <TriangleAlert size={14} aria-hidden="true" className="mt-px shrink-0" />
        <span>{t("apps.whatsapp.link.bulkNote")}</span>
      </p>

      {link.saveProblem && (
        <p role="alert" className="text-[12px] leading-4 text-danger">{t(link.saveProblem === "gone" ? "apps.whatsapp.link.saveGone" : "apps.whatsapp.link.saveFailed")}</p>
      )}
    </div>
  );
}
