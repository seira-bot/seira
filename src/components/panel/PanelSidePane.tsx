import { ChevronLeft, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";

import { useAppPreview } from "@/lib/app-preview";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { PANEL_PANE_WIDTH, setPanelStep, usePanelPaneTier, usePanelStep, type PanelPaneSlot, type PanelPaneTier } from "@/lib/panel-pane";
import type { LocaleKey } from "@/locales";
import { useStoreDispatch } from "@/state/store-select";
import type { Bot, Group } from "@/state/store";
import { ComputerFilesPane } from "../ComputerFilesPane";
import { PANEL_VIEW_LABEL } from "./PanelPaneToolbar";
import { PanelSheet } from "./PanelSheet";
import { InPanelSidePane } from "./side-pane-root";
import { closePanelSlot, isRoom, useOneSlot, usePanelSlots } from "./use-panel-pane";

const SLOT_LABEL: Record<PanelPaneSlot, LocaleKey> = {
  ...PANEL_VIEW_LABEL,
  inbox: "sidePane.view.inbox",
  notifications: "sidePane.view.notifications",
};

/** Today's side panels, each drawn with the one look of pane 4: their own outer box fills the pane. */
const FILL_CHILD = cn(
  "[&>*]:!static [&>*]:!inset-auto [&>*]:!z-auto [&>*]:!h-auto [&>*]:!min-h-0 [&>*]:!w-full [&>*]:!min-w-0 [&>*]:!max-w-none [&>*]:!flex-1",
  "[&>*]:!border-0 [&>*]:!shadow-none [&>*]:!animate-none [&>*>[role=separator]]:hidden",
);

/** Menus and their buttons sit over the pane without closing it, as the thread ⋯ menu does. */
const KEEPS_OVERLAY = "[role=menu], [role=menuitem], [aria-haspopup=menu], [aria-haspopup=true], [data-panel-pane-toolbar]";

/** Pane 4: Panel's one pane right of the chat, one view at a time. Docked from 1280 px, over the chat from 1024 px,
 * its own step below. Outside Panel the side panels render as they always have. */
export function PanelSidePane({ enabled, owner, notificationsShown, children }: {
  enabled: boolean; owner: Bot | Group | undefined; notificationsShown: boolean; children: ReactNode;
}) {
  const slots = usePanelSlots(enabled ? owner : undefined, notificationsShown);
  useOneSlot(slots, enabled);
  const slot = enabled ? slots[0] ?? null : null;
  useFocusBack(slot);
  if (!enabled || !owner || slot === null) return <>{children}</>;
  return <Pane slot={slot} owner={owner}>{children}</Pane>;
}

function useFocusBack(slot: PanelPaneSlot | null) {
  const last = useRef<PanelPaneSlot | null>(slot);
  useEffect(() => {
    const was = last.current;
    last.current = slot;
    if (slot !== null || was === null) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    document.querySelector<HTMLElement>(`[data-panel-pane-button="${was}"], [data-panel-pane-button="sheet"]`)?.focus();
  }, [slot]);
}

function Pane({ slot, owner, children }: { slot: PanelPaneSlot; owner: Bot | Group; children: ReactNode }) {
  const dispatch = useStoreDispatch();
  const tier = usePanelPaneTier();
  const ref = useRef<HTMLElement>(null);
  const box = usePaneBox(tier, ref);
  const preview = useAppPreview() !== null;
  const inert = useModalOpen(ref);
  const name = t(SLOT_LABEL[slot]);
  const close = () => closePanelSlot(slot, dispatch);
  useEffect(() => {
    if (tier === "dock") return;
    const pane = ref.current;
    if (pane && !pane.contains(document.activeElement)) pane.focus({ preventScroll: true });
  }, [tier, slot]);
  useEffect(() => {
    if (tier !== "overlay") return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target || ref.current?.contains(target) || target.closest(KEEPS_OVERLAY)) return;
      close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  });
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    close();
    document.querySelector<HTMLElement>(`[data-panel-pane-button="${slot}"]`)?.focus();
  };
  const onBlur = (event: FocusEvent) => {
    if (tier !== "overlay") return;
    const next = event.relatedTarget as Element | null;
    if (!next || ref.current?.contains(next) || next.closest(KEEPS_OVERLAY)) return;
    close();
  };
  const filesOnly = slot === "files" && !isRoom(owner) && !preview;
  if (tier === "sheet") return (
    <PanelSheet owner={owner} label={t("sidePane.aria", { view: name })} onClose={close}>
      <div data-panel-sheet-body="" className={cn("flex min-h-0 flex-1 flex-col", FILL_CHILD)}>
        <InPanelSidePane value={true}>
          {children}
          {filesOnly && <FilesView bot={owner as Bot} onClose={close} />}
        </InPanelSidePane>
      </div>
    </PanelSheet>
  );
  return (
    <>
      {tier === "step" && <StepBack label="sidePane.back" onBack={close} />}
      <aside ref={ref} aria-label={t("sidePane.aria", { view: name })} data-panel-pane="context" data-panel-pane-tier={tier} data-panel-pane-view={slot}
        tabIndex={-1} inert={inert || undefined} onKeyDown={onKeyDown} onBlur={onBlur} style={box}
        className={cn("flex h-full min-h-0 flex-col bg-panel outline-none", FILL_CHILD,
          tier === "dock" && "shrink-0 border-l border-hairline/40",
          tier === "overlay" && "absolute right-0 z-30 h-auto rounded-l-xl border border-r-0 border-hairline/40 shadow-2xl",
          tier === "step" && "min-w-0 flex-1")}>
        <InPanelSidePane value={true}>
          {children}
          {filesOnly && <FilesView bot={owner as Bot} onClose={close} />}
        </InPanelSidePane>
      </aside>
    </>
  );
}

function FilesView({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-4">
        <h2 className="text-[0.875rem] font-semibold text-ink">{t("sidePane.view.files")}</h2>
        <button type="button" onClick={onClose} aria-label={t("sidePane.close")} title={t("sidePane.close")}
          className="flex size-8 cursor-pointer items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <ComputerFilesPane bot={bot} />
    </div>
  );
}

/** Over the chat, the pane runs from under the chat header to above the composer, so both stay reachable. */
function usePaneBox(tier: PanelPaneTier, ref: RefObject<HTMLElement | null>): CSSProperties {
  const overlay = tier === "overlay";
  const [edges, setEdges] = useState<{ top: number; bottom: number }>({ top: 56, bottom: 96 });
  useLayoutEffect(() => {
    if (!overlay) return;
    const measure = () => {
      const pane = ref.current, parent = pane?.offsetParent;
      const chat = document.querySelector<HTMLElement>("main[data-look=chat]");
      if (!pane || !parent || !chat) return;
      const frame = parent.getBoundingClientRect();
      const header = chat.querySelector("[data-look=chat-header], [data-look=room-header]") ?? chat.querySelector("header");
      const composer = chat.querySelector("[data-look=composer]");
      const top = (header?.getBoundingClientRect().bottom ?? chat.getBoundingClientRect().top + 56) - frame.top;
      const bottom = frame.bottom - (composer?.getBoundingClientRect().top ?? chat.getBoundingClientRect().bottom - 96) + 8;
      setEdges((old) => old.top === Math.round(top) && old.bottom === Math.round(bottom) ? old : { top: Math.round(top), bottom: Math.round(bottom) });
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    const chat = document.querySelector("main[data-look=chat]");
    if (chat) observer?.observe(chat);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [overlay, ref]);
  if (overlay) return { width: PANEL_PANE_WIDTH, top: edges.top, bottom: edges.bottom };
  return tier === "dock" ? { width: PANEL_PANE_WIDTH } : {};
}

/** A modal dialog makes pane 4 inert, like the panes behind it. */
function useModalOpen(ref: RefObject<HTMLElement | null>): boolean {
  const [modal, setModal] = useState(false);
  useEffect(() => {
    const check = () => {
      const dialog = document.querySelector('[aria-modal="true"]');
      setModal(dialog !== null && !ref.current?.contains(dialog));
    };
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-modal"] });
    return () => observer.disconnect();
  }, [ref]);
  return modal;
}

function StepBack({ label, onBack }: { label: LocaleKey; onBack: () => void }) {
  return (
    <div data-panel-step-back="" className="flex h-full w-10 shrink-0 flex-col items-center border-r border-ink/[0.07] bg-panel pt-2">
      <button type="button" onClick={onBack} aria-label={t(label)} title={t(label)}
        className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
        <ChevronLeft size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

/** Pane 2 in Panel. Below 1024 px it is a step of its own: the threads, then the chat, then pane 4. */
export function PanelThreadsSlot({ owner, threadId, paneOpen, children }: { owner: Bot | Group; threadId: string | undefined; paneOpen: boolean; children: ReactNode }) {
  const tier: PanelPaneTier = usePanelPaneTier();
  const step = usePanelStep();
  const dispatch = useStoreDispatch();
  const slots = usePanelSlots(owner);
  useEffect(() => setPanelStep("chat"), [owner.id, threadId]);
  if (tier !== "step") return <>{children}</>;
  if (step === "chat") {
    if (paneOpen) return null;
    return <StepBack label="sidePane.threads" onBack={() => { for (const slot of slots) closePanelSlot(slot, dispatch); setPanelStep("threads"); }} />;
  }
  return (
    <div data-panel-step="threads" className="flex min-w-0 flex-1 [&>section]:!w-full [&>section]:flex-1"
      onClickCapture={(event) => { if ((event.target as Element).closest("[data-panel-thread]")) setPanelStep("chat"); }}>
      {children}
    </div>
  );
}

/** The panes F6 and Shift+F6 cycle through, in order. */
const PANES = ["[data-sidebar-root]", '[data-panel-pane="threads"]', "main[data-look=chat]", '[data-panel-pane="context"]'];

export function usePanelF6(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "F6" || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const panes = PANES.map((selector) => document.querySelector<HTMLElement>(selector))
        .filter((pane): pane is HTMLElement => pane !== null && getComputedStyle(pane).display !== "none");
      if (panes.length === 0) return;
      const at = panes.findIndex((pane) => pane.contains(document.activeElement));
      const next = panes[(at + (event.shiftKey ? -1 : 1) + panes.length) % panes.length]!;
      event.preventDefault();
      if (!next.hasAttribute("tabindex")) next.tabIndex = -1;
      next.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}
