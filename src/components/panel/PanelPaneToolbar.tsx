import { FolderOpen, Info, ListChecks, Monitor, type LucideIcon } from "lucide-react";
import { useRef, useState, type KeyboardEvent } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { usePanelLayout } from "@/lib/panel-layout";
import { usePanelPaneTier, type PanelPaneView } from "@/lib/panel-pane";
import type { LocaleKey } from "@/locales";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import type { Bot, Group } from "@/state/store";
import { closePanelSlot, openPanelView, panelViewsFor, usePanelSlots } from "./use-panel-pane";

export const PANEL_VIEW_LABEL: Record<PanelPaneView, LocaleKey> = {
  screen: "sidePane.view.screen",
  files: "sidePane.view.files",
  details: "sidePane.view.details",
  log: "sidePane.view.log",
};

const ICON: Record<PanelPaneView, LucideIcon> = { screen: Monitor, files: FolderOpen, details: Info, log: ListChecks };

/** Pane 4's only door: one toolbar in the chat header, one Tab stop, the open view pressed. */
export function PanelPaneToolbar({ owner }: { owner: Bot | Group }) {
  const panel = usePanelLayout();
  if (!panel) return null;
  return <Toolbar owner={owner} />;
}

function Toolbar({ owner }: { owner: Bot | Group }) {
  const dispatch = useStoreDispatch();
  const macAppStore = useStoreSelector((state) => state.config?.macAppStore === true);
  const tier = usePanelPaneTier();
  const slots = usePanelSlots(owner);
  const views = panelViewsFor(owner, macAppStore);
  const open = views.find((view) => slots.includes(view)) ?? null;
  const ref = useRef<HTMLDivElement>(null);
  const [moved, setMoved] = useState<PanelPaneView | null>(null);
  const stop = moved !== null && views.includes(moved) ? moved : open ?? views[0];
  const buttons = () => [...(ref.current?.querySelectorAll<HTMLButtonElement>("[data-panel-pane-button]") ?? [])];
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = buttons();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const next = event.key === "ArrowRight" ? (at + 1) % list.length
      : event.key === "ArrowLeft" ? (at - 1 + list.length) % list.length
        : event.key === "Home" ? 0 : event.key === "End" ? list.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    setMoved(list[next]!.dataset.panelPaneButton as PanelPaneView);
    list[next]!.focus();
  };
  const toggle = (view: PanelPaneView, button: HTMLButtonElement) => {
    setMoved(view);
    if (open === view) {
      closePanelSlot(view, dispatch);
      button.focus();
      return;
    }
    openPanelView(view, owner, dispatch, button, slots);
    // Docked, focus stays on the button; over the chat or as its own step the pane takes it (PanelSidePane).
    if (tier === "dock") requestAnimationFrame(() => { if (button.isConnected) button.focus(); });
  };
  const label = open ? t(PANEL_VIEW_LABEL[open]) : "";
  return (
    <>
      <div ref={ref} role="toolbar" aria-label={t("sidePane.toolbar")} data-panel-pane-toolbar="" onKeyDown={onKeyDown}
        className="flex shrink-0 items-center gap-0.5 rounded-full bg-raised/60 p-0.5">
        {views.map((view) => {
          const Icon = ICON[view];
          const name = t(PANEL_VIEW_LABEL[view]);
          return (
            <button key={view} type="button" data-panel-pane-button={view} aria-pressed={open === view} tabIndex={view === stop ? 0 : -1}
              aria-label={name} title={name} onClick={(event) => toggle(view, event.currentTarget)}
              className={cn("flex size-8 cursor-pointer items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
                open === view ? "bg-card text-ink shadow-sm" : "text-ink-secondary hover:bg-raised hover:text-ink")}>
              <Icon size={16} aria-hidden="true" />
            </button>
          );
        })}
      </div>
      <span role="status" className="sr-only" data-panel-pane-announce="">
        {label ? t(tier === "step" ? "sidePane.openedStep" : "sidePane.opened", { view: label }) : ""}
      </span>
    </>
  );
}
