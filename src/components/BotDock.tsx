import { Check, ListChecks, PanelRightClose } from "lucide-react";
import { memo, useMemo, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { cn } from "@/lib/cn";
import { BOT_DOCK_WIDTH_CLASS, botDockBots, botDockCandidates, toggleBotDockChoice } from "@/lib/bot-dock";
import { botShowsUnread } from "@/lib/bot-unread";
import { useViewerEmail, useWelcomingBot } from "@/lib/default-bot";
import { t } from "@/lib/i18n";
import { stateForBot } from "@/lib/mascot";
import { loadBotDockChoice, setBotDock, setBotDockChoice, useBotDockChoice, usePinnedCircleOrder } from "@/lib/sidebar-preferences";
import { useShowThreads } from "@/lib/thread-preferences";
import { openBotRow, visibleMessages, type Bot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

import { BotAvatar } from "./Avatar";
import { sidebarBotStatus } from "./SidebarBotActivity";
import { nextMenuIndex, SidebarPopoverMenu, type SidebarMenuItem } from "./SidebarPopoverMenu";
import { avatarCropRadius, botAvatarProfile } from "../../shared/bot-avatar";

const DOT = "absolute size-3 rounded-full ring-2 ring-panel";

const DockBot = memo(function DockBot({ bot }: { bot: Bot }) {
  const dispatch = useStoreDispatch();
  const showThreads = useShowThreads();
  const pendingQueued = useStoreSelector((state) => state.pendingQueued);
  const selected = useStoreSelector((state) => state.activeView === "chat" && state.selectedId === bot.id);
  const { waiting, working } = sidebarBotStatus(bot, pendingQueued);
  const unread = botShowsUnread(bot);
  const messages = useMemo(() => visibleMessages({ messages: bot.messages, activeLeafId: bot.activeLeafId }), [bot.messages, bot.activeLeafId]);
  const status = waiting ? t("sidebar.preview.waiting") : working ? t("chat.activity.working") : "";
  const label = [bot.name, status, unread ? t("task.unread") : ""].filter(Boolean).join(" · ");
  return (
    <li className="flex">
      <button
        type="button"
        data-bot-dock-item={bot.id}
        aria-label={label}
        aria-current={selected ? "page" : undefined}
        title={bot.name}
        onClick={() => openBotRow(dispatch, bot, showThreads)}
        className={cn(
          "relative flex size-10 items-center justify-center rounded-lg transition-colors duration-[120ms] hover:bg-ink/[0.06] active:bg-ink/[0.08] motion-reduce:transition-none touch:size-11",
          "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
          selected && "bg-raised",
        )}
      >
        <span className="flex size-9 items-center justify-center overflow-hidden" style={{ borderRadius: avatarCropRadius(botAvatarProfile(bot).avatarCrop) }}>
          <BotAvatar bot={bot} state={stateForBot({ ...bot, messages })} size={36} animated={false} />
        </span>
        {unread && <span data-testid="unread-dot" aria-hidden="true" className={cn(DOT, "-top-0.5 -end-0.5 bg-accent")} />}
        {working && <span data-testid="working-dot" aria-hidden="true" className={cn(DOT, "-bottom-0.5 -end-0.5 bg-success")} />}
        {waiting && <span data-testid="waiting-dot" aria-hidden="true" className={cn(DOT, "-bottom-0.5 -end-0.5 bg-warning")} />}
      </button>
    </li>
  );
});

export type BotDockLists = { bots: Bot[]; candidates: Bot[] };
const NO_DOCK: BotDockLists = { bots: [], candidates: [] };

export function useBotDockBots(bots: Bot[], enabled: boolean): BotDockLists {
  const viewerEmail = useViewerEmail();
  const welcoming = useWelcomingBot();
  const order = usePinnedCircleOrder();
  const choice = useBotDockChoice();
  return useMemo(() => {
    if (!enabled) return NO_DOCK;
    const options = { viewerEmail, welcoming, order, choice };
    const shown = botDockBots(bots, options);
    // Once the person chose, the strip stays even when empty, so they can choose again.
    const chose = choice.added.length > 0 || choice.removed.length > 0;
    return shown.length === 0 && !chose ? NO_DOCK : { bots: shown, candidates: botDockCandidates(bots, options) };
  }, [enabled, bots, viewerEmail, welcoming, order, choice]);
}

function moveFocus(event: ReactKeyboardEvent<HTMLUListElement>) {
  const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-bot-dock-item]")];
  const next = nextMenuIndex(event.key, items.indexOf(document.activeElement as HTMLButtonElement), items.length);
  if (next == null) return;
  event.preventDefault();
  items[next]!.focus();
  items[next]!.scrollIntoView?.({ block: "nearest" });
}

function ChooseBots({ shown, candidates }: { shown: Bot[]; candidates: Bot[] }) {
  const inStrip = new Set(shown.map((bot) => bot.id));
  const items: SidebarMenuItem[] = candidates.map((bot) => ({
    key: bot.id,
    label: bot.name,
    title: bot.name,
    icon: <BotAvatar bot={bot} size={16} animated={false} />,
    checked: inStrip.has(bot.id),
    trailing: <Check size={14} aria-hidden="true" className={cn("shrink-0 text-accent", !inStrip.has(bot.id) && "invisible")} />,
    multiple: true,
    keepOpen: true,
    onSelect: () => setBotDockChoice(toggleBotDockChoice(loadBotDockChoice(), bot.id, !inStrip.has(bot.id))),
  }));
  return (
    <SidebarPopoverMenu
      items={items}
      align="end"
      ariaLabel={t("botDock.choose")}
      triggerTitle={t("botDock.chooseHint")}
      triggerClassName="ui-icon-button"
      renderTrigger={() => <ListChecks size={16} aria-hidden="true" />}
    />
  );
}

/** `bots` are the avatars in the strip; `candidates` every bot the person can put there. */
export function BotDock({ bots, candidates = bots }: { bots: Bot[]; candidates?: Bot[] }) {
  if (candidates.length === 0) return null;
  return (
    <aside aria-label={t("botDock.aria")} data-bot-dock className={cn("flex h-full shrink-0 flex-col items-center border-s-[0.5px] border-edge bg-panel py-2", BOT_DOCK_WIDTH_CLASS)}>
      <ul data-bot-dock-list onKeyDown={moveFocus} className="flex min-h-0 flex-1 scroll-py-1 flex-col items-center gap-1 overflow-y-auto py-1">
        {bots.map((bot) => <DockBot key={bot.id} bot={bot} />)}
      </ul>
      <div data-bot-dock-choose className="mt-2 shrink-0">
        <ChooseBots shown={bots} candidates={candidates} />
      </div>
      <button
        type="button"
        data-bot-dock-hide
        aria-label={t("botDock.hide")}
        title={t("botDock.hideHint")}
        onClick={() => setBotDock(false)}
        className="ui-icon-button mt-1 shrink-0"
      >
        <PanelRightClose size={16} aria-hidden="true" className="rtl:-scale-x-100" />
      </button>
    </aside>
  );
}
