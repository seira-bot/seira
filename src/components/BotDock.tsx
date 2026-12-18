import { PanelRightClose } from "lucide-react";
import { memo, useMemo } from "react";

import { cn } from "@/lib/cn";
import { BOT_DOCK_WIDTH_CLASS, botDockBots } from "@/lib/bot-dock";
import { botShowsUnread } from "@/lib/bot-unread";
import { useViewerEmail, useWelcomingBot } from "@/lib/default-bot";
import { t } from "@/lib/i18n";
import { stateForBot } from "@/lib/mascot";
import { setBotDock, usePinnedCircleOrder } from "@/lib/sidebar-preferences";
import { useShowThreads } from "@/lib/thread-preferences";
import { openBotRow, visibleMessages, type Bot } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

import { BotAvatar } from "./Avatar";
import { sidebarBotStatus } from "./SidebarBotActivity";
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

export function useBotDockBots(bots: Bot[], enabled: boolean): Bot[] {
  const viewerEmail = useViewerEmail();
  const welcoming = useWelcomingBot();
  const order = usePinnedCircleOrder();
  return useMemo(() => (enabled ? botDockBots(bots, { viewerEmail, welcoming, order }) : []), [enabled, bots, viewerEmail, welcoming, order]);
}

export function BotDock({ bots }: { bots: Bot[] }) {
  if (bots.length === 0) return null;
  return (
    <aside aria-label={t("botDock.aria")} data-bot-dock className={cn("flex h-full shrink-0 flex-col items-center border-s-[0.5px] border-edge bg-panel py-2", BOT_DOCK_WIDTH_CLASS)}>
      <ul data-bot-dock-list className="flex min-h-0 flex-1 flex-col items-center gap-1 overflow-y-auto">
        {bots.map((bot) => <DockBot key={bot.id} bot={bot} />)}
      </ul>
      <button
        type="button"
        data-bot-dock-hide
        aria-label={t("botDock.hide")}
        title={t("botDock.hideHint")}
        onClick={() => setBotDock(false)}
        className="ui-icon-button mt-2 shrink-0"
      >
        <PanelRightClose size={16} aria-hidden="true" className="rtl:-scale-x-100" />
      </button>
    </aside>
  );
}
