import type { CSSProperties } from "react";
import { ArrowUp, Check, ChevronDown, Clock, CornerDownRight, RotateCcw } from "lucide-react";

import type { FollowUp } from "../../shared/follow-up";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { ui } from "@/lib/ui-anchor";
import { BAR_PILL } from "./composer-simple";
import { SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";

const FOLLOW_UP_ICON = { steer: CornerDownRight, queue: Clock, restart: RotateCcw } as const;

/** When the message goes to a bot that works: what a press of Send does, and what Ctrl/⌘ with it does instead. */
export interface FollowUpMenu {
  choices: FollowUp[];
  current: FollowUp;
  alternate?: FollowUp;
  name: string;
  sendKey: string;
  alternateKey: string;
}

const whenLabel = (choice: FollowUp) => t(choice === "restart" ? "composer.when.restartShort" : `composer.when.${choice}`);

/** Beside Send while a bot works. It names the choice in words, and picking one never sends the message. */
export function ComposerWhenToSend({ menu, onChoose, touch = false }: { menu: FollowUpMenu; onChoose: (choice: FollowUp) => void; touch?: boolean }) {
  const items = menu.choices.map((choice): SidebarMenuItem => {
    const Icon = FOLLOW_UP_ICON[choice];
    const chosen = choice === menu.current;
    const key = chosen ? menu.sendKey : choice === menu.alternate ? menu.alternateKey : undefined;
    return {
      key: choice,
      label: t(`composer.when.${choice}`),
      note: t(`composer.when.${choice}Hint`, { name: menu.name }),
      icon: <Icon size={16} aria-hidden="true" />,
      checked: chosen,
      value: key,
      trailing: <Check size={14} aria-hidden="true" className={cn("shrink-0 text-ink-secondary", !chosen && "invisible")} />,
      onSelect: () => onChoose(choice),
    };
  });
  return (
    <div data-composer-when data-ui={ui("composer.when")} className="shrink-0">
      <SidebarPopoverMenu
        items={items}
        align="end"
        ariaLabel={t("composer.when.menu")}
        triggerLabel={t("composer.when.trigger", { choice: whenLabel(menu.current) })}
        triggerTitle={t("composer.when.menu")}
        triggerClassName={cn(BAR_PILL, touch ? "h-11 ps-4 pe-3 text-[15px]" : "h-8 ps-3 pe-2 text-[13px]")}
        renderTrigger={() => <>{whenLabel(menu.current)}<ChevronDown size={14} aria-hidden="true" className="text-ink-secondary" /></>}
      />
    </div>
  );
}

/** The composer's round Send button. While a one-to-one bot works, a click does what Enter does and a Ctrl/⌘-click the
 * other one. */
export function ComposerSendButton({ sendKey, waits, look, disabled, onSend, menu }: {
  sendKey: string;
  /** A room at work keeps every message until it is done, so there is nothing to choose. */
  waits: boolean;
  look: { className: string; style?: CSSProperties };
  disabled: boolean;
  onSend: (alternate: boolean) => void;
  menu?: FollowUpMenu;
}) {
  const does = menu ? t("composer.when.sendTitle", { choice: whenLabel(menu.current), key: menu.sendKey })
    : waits ? t("composer.when.sendTitle", { choice: t("composer.when.queue"), key: sendKey }) : `${t("chat.send")} (${sendKey})`;
  return (
    <button
      type="button"
      onClick={(event) => onSend(event.metaKey || event.ctrlKey)}
      disabled={disabled}
      aria-label={t("composer.send.message")}
      title={menu?.alternate ? t("composer.followUp.buttonTitle", { title: does, key: menu.alternateKey, alternate: whenLabel(menu.alternate) }) : does}
      style={look.style}
      className={cn("flex size-8 shrink-0 items-center justify-center rounded-full disabled:cursor-default", look.className)}
    >
      <ArrowUp size={18} strokeWidth={1.75} absoluteStrokeWidth />
    </button>
  );
}
