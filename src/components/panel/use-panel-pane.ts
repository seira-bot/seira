import { useEffect, useRef } from "react";

import { closeAppPreview, useAppPreview } from "@/lib/app-preview";
import { rememberComputerPanelOpen } from "@/lib/computer-panel-focus";
import { openPanelSlots, setPanelFilesOpen, slotsToClose, usePanelFilesOpen, type PanelPaneSlot, type PanelPaneView } from "@/lib/panel-pane";
import { closeRoomPanel, openRoomPanel, useRoomPanel } from "@/lib/room-panel";
import { closeInbox, useInboxPanel, useInboxReady } from "@/state/inbox";
import { useStoreDispatch, useStoreSelector, sameFields } from "@/state/store-select";
import type { Bot, Group } from "@/state/store";

type Dispatch = ReturnType<typeof useStoreDispatch>;

export const isRoom = (owner: Bot | Group): owner is Group => "memberIds" in owner;

const remoteClient = () => typeof window !== "undefined" && window.ogb?.remoteClient?.active === true;

/** The views pane 4 offers for this bot or room. A room has no computer or run log of its own. */
export function panelViewsFor(owner: Bot | Group, macAppStore: boolean): PanelPaneView[] {
  if (isRoom(owner)) return ["details"];
  return [...(macAppStore ? [] : ["screen" as const]), "files", "details", ...(remoteClient() ? [] : ["log" as const])];
}

/** Every slot open now, read from the flags today's side panels use, so a panel opened from anywhere lands in pane 4. */
export function usePanelSlots(owner: Bot | Group | undefined, notificationsShown = false): PanelPaneSlot[] {
  const flags = useStoreSelector((state) => ({
    computer: state.computerOpen, settings: state.settingsOpen, inspector: state.inspectorOpen, activity: state.activityOpen,
    notifications: state.notificationsOpen,
  }), sameFields);
  const room = useRoomPanel();
  const files = usePanelFilesOpen();
  const preview = useAppPreview() !== null;
  const inboxReady = useInboxReady();
  const inbox = useInboxPanel().open && inboxReady;
  const bot = owner !== undefined && !isRoom(owner);
  return openPanelSlots({
    computer: bot && flags.computer,
    settings: bot && flags.settings,
    room: owner !== undefined && isRoom(owner) && room === owner.id,
    inspector: bot && !remoteClient() && flags.inspector,
    activity: bot && !remoteClient() && flags.activity,
    files: bot && files,
    preview,
    inbox,
    notifications: notificationsShown && flags.notifications,
  });
}

export function closePanelSlot(slot: PanelPaneSlot, dispatch: Dispatch): void {
  if (slot === "screen") dispatch({ type: "toggleComputer", open: false });
  else if (slot === "files") { setPanelFilesOpen(false); closeAppPreview(); }
  else if (slot === "details") { dispatch({ type: "toggleSettings", open: false }); closeRoomPanel(); }
  else if (slot === "log") { dispatch({ type: "toggleInspector", open: false }); dispatch({ type: "toggleActivity", open: false }); }
  else if (slot === "inbox") closeInbox();
  else dispatch({ type: "toggleNotifications", open: false });
}

export function openPanelView(view: PanelPaneView, owner: Bot | Group, dispatch: Dispatch, opener: HTMLElement | null, open: readonly PanelPaneSlot[]): void {
  for (const slot of open) if (slot !== view) closePanelSlot(slot, dispatch);
  if (view === "screen" && !isRoom(owner)) {
    if (opener) rememberComputerPanelOpen({ botId: owner.id, opener, tabs: false });
    dispatch({ type: "toggleComputer", open: true });
  } else if (view === "files") setPanelFilesOpen(true);
  else if (view === "details") {
    if (isRoom(owner)) openRoomPanel(owner.id, opener);
    else dispatch({ type: "toggleSettings", open: true });
  } else if (view === "log") dispatch({ type: "toggleInspector", open: true });
}

/** Keeps one slot open: the one opened last wins, wherever it was opened from. */
export function useOneSlot(slots: readonly PanelPaneSlot[], enabled: boolean): void {
  const dispatch = useStoreDispatch();
  const before = useRef<readonly PanelPaneSlot[]>(slots);
  const key = slots.join(" ");
  useEffect(() => {
    const previous = before.current;
    before.current = slots;
    if (!enabled) return;
    for (const slot of slotsToClose(previous, slots)) closePanelSlot(slot, dispatch);
    // `key` stands for `slots`, which is a new array on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, dispatch]);
}
