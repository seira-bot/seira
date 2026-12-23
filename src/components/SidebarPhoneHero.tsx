import { useRef } from "react";
import { Crown, MoreHorizontal } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { stateForBot } from "@/lib/mascot";
import { usePanelPhone } from "@/lib/panel-sidebar";
import type { Bot } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { openBotContextMenu, useVisibleMessages, type MenuState } from "./Sidebar";
import { useLongPress } from "./tile-long-press";

/** The phone's home leads with the chief of staff, large and centred, instead of a row. */
export function PhoneHero({ bot, selected, onOpen, onMenu }: { bot: Bot; selected: boolean; onOpen: () => void; onMenu: (menu: MenuState) => void }) {
  const visible = useVisibleMessages(bot);
  const panel = usePanelPhone();
  const button = useRef<HTMLButtonElement>(null);
  const press = useLongPress(() => {
    const rect = panel && button.current?.getBoundingClientRect();
    if (rect) onMenu({ botId: bot.id, x: rect.left, y: rect.bottom });
  });
  return (
    <div className="relative mb-2 flex flex-col items-center pb-2 pt-1">
      <button
        ref={button}
        type="button"
        data-sidebar-hero={bot.id}
        data-sidebar-bot-row={bot.id}
        aria-current={selected ? "page" : undefined}
        {...(panel ? press.handlers : {})}
        onClick={(event) => {
          if (panel && event.detail > 0 && press.dropsLift()) event.stopPropagation();
          else onOpen();
        }}
        onContextMenu={(event) => {
          if (panel && !press.claim()) event.preventDefault();
          else openBotContextMenu(onMenu, bot.id, event);
        }}
        className={cn("flex flex-col items-center gap-1.5 rounded-2xl px-6 py-1 outline-none focus-visible:ring-1 focus-visible:ring-accent/60", panel && "select-none [-webkit-touch-callout:none]")}
      >
        <span className="relative flex">
          <BotAvatar bot={bot} state={stateForBot({ ...bot, messages: visible })} size={88} motion="none" motionKey={0} animated={Boolean(bot.busy)} />
          <span className="absolute -bottom-0.5 -right-0.5 flex rounded-full border-2 border-app bg-raised p-1">
            <Crown size={13} strokeWidth={2.25} className="text-accent" aria-hidden="true" />
          </span>
        </span>
        <span className="text-[17px] font-semibold leading-6 text-ink">{bot.name}</span>
        <span className="text-[13px] leading-4 text-ink-secondary">{t("sidebar.bot.chiefOfStaff")}</span>
      </button>
      <button type="button" data-bot-actions={bot.id} aria-label={t("sidebar.bot.actions", { name: bot.name })} title={t("sidebar.bot.actions", { name: bot.name })} aria-haspopup="menu"
        onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); onMenu({ botId: bot.id, x: rect.left, y: rect.bottom }); }}
        className={cn("absolute right-1 top-1 flex size-8 items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-ink", panel && "size-11")}><MoreHorizontal size={panel ? 18 : 16} /></button>
    </div>
  );
}
