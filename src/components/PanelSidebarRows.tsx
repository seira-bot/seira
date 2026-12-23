import { memo, useRef, useState, type HTMLAttributes, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Activity, BellOff, MoreHorizontal } from "lucide-react";

import { botShowsUnread } from "@/lib/bot-unread";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { closePanelActivity, openPanelActivity, usePanelActivityOpen } from "@/lib/panel-activity";
import { usePanelPhone } from "@/lib/panel-sidebar";
import { panelActivity, panelStatusCounts } from "@/lib/panel-threads";
import { stepKey, type BotDropPlace } from "@/lib/sidebar-bot-drop";
import type { SidebarDensity } from "@/lib/sidebar-preferences";
import { useShowThreads } from "@/lib/thread-preferences";
import { sameItems, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { Bot, Group } from "@/state/store";
import { openBotRow, openRoomRow } from "@/state/thread-navigation";

import { BotAvatar } from "./Avatar";
import { RenameTitle } from "./RenameTitle";
import type { BotRowProps } from "./Sidebar";
import { commitBotName } from "./sidebar-bot-rename";
import { AdvancedRoomStack } from "./SidebarAdvancedRows";
import { BotDropLine, botRowDropClass } from "./SidebarBotDrag";
import { rowSelectedSurface } from "./SidebarRowMarkers";
import { SIMPLE_ROW_FOCUS } from "./SidebarSimpleTop";
import { useLongPress } from "./tile-long-press";

type Menu = { x: number; y: number };
type Drag = { row: HTMLAttributes<HTMLDivElement>; drop: BotDropPlace | null | undefined; dragging: boolean | undefined; step: (direction: -1 | 1) => void };

/** The row's accessible name: "Nova, 1 waiting on you, unread, muted". */
export function panelRowLabel(name: string, waiting: number, unread: boolean, muted: boolean): string {
  return [
    name,
    waiting > 0 ? t("panel.badge.waiting", { count: waiting }) : "",
    unread ? t("panel.row.unread") : "",
    muted ? t("panel.row.muted") : "",
  ].filter(Boolean).join(", ");
}

/** Pane 1 of Panel says where, not how it goes: an avatar, the name (bold while unread), a bell-off while muted and
 * one amber pill with the threads waiting on you. Running, failed and done show in pane 2 and the chat header only.
 * The open bot or room keeps its mark on any page, so Board, Inbox and Automations leave pane 1 as it is. */
function PanelRow({ id, kind, name, avatar, unread, muted, waiting, density, onOpen, onMenu, rename, drag }: {
  id: string; kind: "bot" | "room"; name: string; avatar: ReactNode; unread: boolean; muted: boolean; waiting: number;
  density: SidebarDensity; onOpen: () => void; onMenu: (menu: Menu) => void;
  /** A bot's name renames on a double-click, or when the menu's Rename bumps `request`. */
  rename?: { request: number; onCommit: (name: string) => void };
  /** A bot moves by drag, Alt+Up/Down, or onto another bot to start a team; rooms move in their own wrapper. */
  drag?: Drag;
}) {
  const selected = useStoreSelector((state) => state.selectedId === id);
  const activityShown = usePanelActivityOpen();
  const current = selected && !activityShown;
  const open = () => { closePanelActivity(); onOpen(); };
  const [renaming, setRenaming] = useState(false);
  const icons = density === "icons";
  const phone = usePanelPhone();
  const button = useRef<HTMLDivElement>(null);
  const openMenu = (element: Element) => {
    const rect = element.getBoundingClientRect();
    onMenu({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  };
  const press = useLongPress(() => { if (phone && !renaming && button.current) openMenu(button.current); });
  const label = panelRowLabel(name, waiting, unread, muted);
  const menuAt = (event: MouseEvent | KeyboardEvent) => {
    event.preventDefault();
    if (!("clientX" in event && event.type === "contextmenu")) return openMenu(event.currentTarget);
    if (!phone || press.claim()) onMenu({ x: event.clientX, y: event.clientY });
  };
  const onClick = (event: MouseEvent) => {
    // The sidebar closes over a click on a row, so the end of a hold or a drag must not reach it.
    if (phone && event.detail > 0 && press.dropsLift()) return event.stopPropagation();
    if (!renaming && !(event.target instanceof HTMLInputElement)) open();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (renaming) return;
    const step = stepKey(event);
    if (drag && step) { event.preventDefault(); drag.step(step); return; }
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); return; }
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) menuAt(event);
  };
  const pill = waiting > 0 && (
    <span data-panel-waiting-pill="" aria-hidden="true"
      className={cn("flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning px-1 text-[0.75rem] font-semibold leading-none tabular-nums text-panel",
        icons && "absolute -right-0.5 -top-0.5")}>{waiting}</span>
  );
  return (
    <div className={cn("group relative", drag && botRowDropClass(drag.drop, drag.dragging))} data-panel-row={kind} data-bot-drop={drag?.drop ?? undefined} {...(drag && !renaming ? drag.row : {})}>
      {drag && <BotDropLine place={drag.drop} />}
      <div ref={button} role={renaming ? undefined : "button"} tabIndex={renaming ? undefined : 0} data-panel-row-button={id} {...(kind === "bot" ? { "data-sidebar-bot-row": id } : { "data-sidebar-group-row": id })}
        aria-label={renaming ? undefined : label} title={icons ? name : undefined} aria-current={current && !renaming ? "true" : undefined}
        aria-keyshortcuts={drag ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
        {...(phone ? press.handlers : {})} onClick={onClick} onContextMenu={menuAt} onKeyDown={onKeyDown}
        className={cn("relative flex w-full cursor-default items-center rounded-lg text-left", SIMPLE_ROW_FOCUS,
          icons ? "h-11 justify-center" : phone ? "h-12 select-none gap-2 ps-2 pe-12 [-webkit-touch-callout:none]" : "h-9 gap-2 ps-2 pe-9", current ? rowSelectedSurface : "hover:bg-raised/50")}>
        <span className={cn("relative flex shrink-0", muted && "opacity-60")}>{avatar}{icons && pill}</span>
        {!icons && <>
          <span data-panel-row-name="" className={cn("min-w-0 flex-1 truncate text-[0.875rem] leading-[1.125rem]", unread ? "font-semibold text-ink" : "font-normal text-ink-secondary", muted && "opacity-60")}>
            {rename ? <RenameTitle value={name} editRequest={rename.request} onCommit={rename.onCommit} onEditingChange={setRenaming}
              inputClassName="w-full rounded bg-inset px-1 py-0.5 text-[0.875rem]" /> : name}
          </span>
          {muted && !renaming && <BellOff data-panel-row-muted="" aria-hidden="true" size={14} className="shrink-0 text-ink-tertiary" />}
          {!renaming && pill}
        </>}
      </div>
      {!icons && !renaming && <button type="button" aria-label={t("sidebar.bot.actions", { name })} title={t("sidebar.bot.actions", { name })} aria-haspopup="menu"
        onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); onMenu({ x: rect.left, y: rect.bottom }); }}
        className={cn("absolute end-1 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-ink-secondary hover:bg-raised hover:text-ink", phone && "size-11",
          current || phone ? "opacity-100" : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 touch:pointer-events-auto touch:opacity-100")}>
        <MoreHorizontal aria-hidden="true" size={phone ? 18 : 15} />
      </button>}
    </div>
  );
}

export const PanelBotRow = memo(function PanelBotRow({ bot, density, onMenu, renameRequest, botDrag, botDrop, botDragging }: Pick<BotRowProps, "bot" | "density" | "onMenu" | "renameRequest" | "botDrag" | "botDrop" | "botDragging">) {
  const dispatch = useStoreDispatch(), showThreads = useShowThreads();
  const waiting = useStoreSelector((state) => panelStatusCounts(bot, state.bots).waiting);
  return (
    <PanelRow id={bot.id} kind="bot" name={bot.name} density={density} unread={botShowsUnread(bot)} muted={bot.notifications === false} waiting={waiting}
      avatar={<BotAvatar bot={bot} state="happy" size={density === "icons" ? 32 : 24} animated={false} />}
      onOpen={() => openBotRow(dispatch, bot, showThreads)} onMenu={(at) => onMenu({ botId: bot.id, ...at })}
      rename={{ request: renameRequest ?? 0, onCommit: (name) => commitBotName(dispatch, bot.id, name) }}
      drag={botDrag && { row: botDrag.row(bot.id), drop: botDrop, dragging: botDragging, step: (direction) => botDrag.step(bot.id, direction) }} />
  );
});

export const PanelRoomRow = memo(function PanelRoomRow({ group, density, onMenu }: {
  group: Group; density: SidebarDensity; onMenu: (menu: { groupId: string; x: number; y: number }) => void;
}) {
  const dispatch = useStoreDispatch();
  const waiting = useStoreSelector((state) => panelStatusCounts(group, state.bots).waiting);
  const members = useStoreSelector((state) => group.memberIds.map((id) => state.bots.find((bot) => bot.id === id)).filter((bot): bot is Bot => Boolean(bot)), sameItems);
  const unread = group.unread || Boolean(group.tasks?.some((task) => task.unread));
  return (
    <PanelRow id={group.id} kind="room" name={group.name} density={density} unread={unread} muted={false} waiting={waiting}
      avatar={<AdvancedRoomStack members={members} picture={group.avatarUrl} />}
      onOpen={() => openRoomRow(dispatch, group)} onMenu={(at) => onMenu({ groupId: group.id, ...at })} />
  );
});

/** The Activity entry at the top of pane 1: it shows, in pane 2, what waits on you or failed in every bot and room. */
export function PanelActivityRow({ icons }: { icons: boolean }) {
  const dispatch = useStoreDispatch();
  const shown = usePanelActivityOpen();
  const onChat = useStoreSelector((state) => state.activeView === "chat");
  const count = useStoreSelector((state) => panelActivity(state.bots, state.groups, [], { pendingQueued: state.pendingQueued }).activity.length);
  const label = count > 0 ? t("panel.activityList.count", { count }) : t("panel.activityList.title");
  const toggle = () => {
    if (shown && onChat) return closePanelActivity();
    if (!onChat) dispatch({ type: "showChat" });
    openPanelActivity();
  };
  const pill = count > 0 && (
    <span data-panel-activity-count="" aria-hidden="true"
      className={cn("flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning px-1 text-[0.75rem] font-semibold leading-none tabular-nums text-panel",
        icons && "absolute -right-0.5 -top-0.5")}>{count > 99 ? "99+" : count}</span>
  );
  return (
    <div className={icons ? "flex justify-center pb-1" : "px-2 pb-1"}>
      <button type="button" data-panel-activity-entry="" aria-label={label} title={icons ? label : undefined} aria-current={shown && onChat ? "true" : undefined} onClick={toggle}
        className={cn("relative flex items-center rounded-lg text-left text-ink-secondary hover:text-ink", SIMPLE_ROW_FOCUS,
          icons ? "size-11 justify-center" : "h-9 w-full gap-2 ps-2 pe-2", shown && onChat ? rowSelectedSurface : "hover:bg-raised/50")}>
        <span className="relative flex size-6 shrink-0 items-center justify-center"><Activity size={icons ? 20 : 16} strokeWidth={1.75} aria-hidden="true" />{icons && pill}</span>
        {!icons && <>
          <span className="min-w-0 flex-1 truncate text-[0.875rem] leading-[1.125rem]">{t("panel.activityList.title")}</span>
          {pill}
        </>}
      </button>
    </div>
  );
}
