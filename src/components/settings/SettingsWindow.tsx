import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { glassPopupFrameStyle, glassPopupTopInset, GLASS_POPUP_GUTTER } from "@/lib/glass-popup";
import { scrollWithin } from "@/lib/scroll-within";
import { useMediaQuery } from "@/lib/use-media-query";
import { useSettingsMotion } from "./SettingsMotion";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { useIsTopLayer } from "../Layer";
import { LicenseExpiryBanner } from "../LicenseExpiryBanner";
import { shortcutLabel } from "../ShortcutHint";
import { SettingsLook } from "../SettingsPrimitives";
import { SettingsPageBody } from "./pages/SettingsPageBody";
import { useSwitchToComputer } from "./inert";
import { KEY_CATALOG, keyHidden, keyMatches, type KeyEntry } from "../keys/key-catalog";
import { openKeySettings } from "../keys/key-focus";
import { useSettingsContext, useSettingsPlace } from "./settings-context";
import { pageById, resolveSettingsTarget, searchSettings, visiblePages, type SearchHit, type SettingsPageId } from "./settings-index";
import { SettingsShellContext, type SettingsShell } from "./settings-shell";
import { SettingsNav, hitLabel, pageLabel } from "./SettingsNav";
import { SettingsPageHeader } from "./SettingsPageHeader";
import { SettingsSkeletonCard, SettingsUnreachable } from "./SettingsStates";
import { shortcutLetter } from "@/lib/keyboard-shortcuts";

const NARROW = "(max-width: 767.98px)";
const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
const OPENED = "seira-settings-opened";

function markOpened(): void {
  try { if (!localStorage.getItem(OPENED)) localStorage.setItem(OPENED, String(Date.now())); } catch { /* storage may be blocked */ }
}

/** Opening a found row: scroll the pane (only the pane) to it, focus its control and mark it for a moment. */
export function revealAnchor(scroller: HTMLElement | null, anchor: string | null): boolean {
  if (!scroller || !anchor) return false;
  const block = scroller.querySelector<HTMLElement>(`[data-settings-block="${CSS.escape(anchor)}"]`);
  if (!block) return false;
  // A row (a block drawn as `contents` has no box of its own) lands a third of the way down the pane, focused and lit.
  const target = getComputedStyle(block).display === "contents" ? block.firstElementChild as HTMLElement | null : block;
  if (!target) return false;
  const header = scroller.querySelector<HTMLElement>("[data-settings-header]");
  const isRow = target !== block || block.matches("[data-setting-row], [data-setting-row] *");
  let focus = target.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]:not([disabled])');
  if (isRow) {
    const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    scroller.scrollTop = Math.max(0, top - scroller.clientHeight / 3);
    const field = "input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href]";
    focus ??= target.matches(field) ? target : target.querySelector<HTMLElement>(field);
  } else {
    if (block.contains(document.activeElement)) return true;
    scrollWithin(scroller, block, "start", (header?.offsetHeight ?? 96) + 8);
  }
  if (!focus) {
    focus = target.querySelector<HTMLElement>("h3") ?? target;
    if (!focus.matches(FOCUSABLE)) focus.tabIndex = -1;
  }
  focus.focus({ preventScroll: true });
  target.setAttribute("data-settings-highlight", "");
  window.setTimeout(() => target.removeAttribute("data-settings-highlight"), 1200);
  return true;
}

export function SettingsWindow() {
  const isTop = useIsTopLayer();
  const { state, dispatch } = useStore();
  const ctx = useSettingsContext();
  const place = useSettingsPlace();
  const narrow = useMediaQuery(NARROW, false);
  const target = resolveSettingsTarget(state.appSettingsSection, ctx, state.appSettingsAnchor);
  const anchor = target.anchor ?? null;
  const selectedBot = state.activeView === "chat" ? state.bots.find((bot) => bot.id === state.selectedId && !bot.hidden) : undefined;
  const [narrowPage, setNarrowPage] = useState(state.appSettingsSection !== "overview");
  const [query, setQuery] = useState("");
  const [appearanceNavigation, setAppearanceNavigation] = useState(0);
  const [headingRequest, setHeadingRequest] = useState(0);
  const listFocus = useRef<"search" | "page" | null>(null);
  const pages = visiblePages(ctx);
  const page = pageById(target.page);
  const dialogRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => { if (state.appSettingsSection !== "overview" || anchor) setNarrowPage(true); }, [state.appSettingsSection, anchor]);
  useEffect(() => {
    let observer: MutationObserver | undefined;
    let timeout: number | undefined;
    const stop = () => {
      observer?.disconnect();
      window.clearTimeout(timeout);
    };
    const frame = window.requestAnimationFrame(() => {
      const pane = scrollRef.current;
      if (!pane) return;
      if (!anchor) { pane.scrollTop = 0; return; }
      if (revealAnchor(pane, anchor)) return;
      observer = new MutationObserver(() => {
        if (revealAnchor(pane, anchor)) stop();
      });
      observer.observe(pane, { childList: true, subtree: true });
      timeout = window.setTimeout(stop, 4000);
    });
    return () => { window.cancelAnimationFrame(frame); stop(); };
  }, [anchor, target.page, narrowPage, narrow, appearanceNavigation]);
  useEffect(() => window.ogb?.onOpenAppSettings?.(() => setQuery("")), []);
  useEffect(markOpened, []);

  const hits = useMemo(() => {
    const results = searchSettings(query, ctx, (entry) => {
      if (entry.jump === "bot" && selectedBot) return t("settings.search.currentBot", { name: selectedBot.name });
      return hitLabel({ entry, elsewhere: false, score: 0 }, place, ctx.desktop);
    }, (candidate) => pageLabel(candidate, place, ctx.desktop));
    return selectedBot ? results : results.filter((hit) => hit.entry.jump !== "bot");
  }, [query, ctx, place, selectedBot]);

  const keyHits = useMemo(() => (!query.trim() || ctx.adminDenied || !pageById("ai").when(ctx) ? [] : KEY_CATALOG.filter((entry) => !keyHidden(entry.id, state.config) && keyMatches(entry, query.trim().toLowerCase(), state.config)).slice(0, 8)), [ctx, query, state.config]);
  const openKey = (entry: KeyEntry) => { setQuery(""); setNarrowPage(true); dispatch(entry.uses ? openKeySettings(entry.uses, entry.id) : openKeySettings(entry.id)); };
  const computer = useSwitchToComputer();
  const close = () => dispatch({ type: "toggleAppSettings", open: false });
  const go = (next: SettingsPageId, nextAnchor?: string) => {
    setNarrowPage(true);
    setQuery("");
    if (next === "appearance") setAppearanceNavigation((count) => count + 1);
    else if (next === target.page && nextAnchor && nextAnchor === anchor) revealAnchor(scrollRef.current, nextAnchor);
    dispatch({ type: "toggleAppSettings", open: true, section: next, anchor: nextAnchor });
  };
  const openHit = (hit: SearchHit) => {
    if (hit.elsewhere) { computer.open?.(); return; }
    const entry = hit.entry;
    if (entry.jump === "apps") { close(); dispatch({ type: "togglePlugins", open: true }); return; }
    if (entry.jump === "automations") { close(); dispatch({ type: "showRoutines", view: "list" }); return; }
    if (entry.jump === "shortcuts") { close(); dispatch({ type: "toggleShortcuts", open: true }); return; }
    if (entry.jump === "bot") { if (selectedBot) dispatch({ type: "toggleSettings", open: true, botId: selectedBot.id }); return; }
    if (!narrow && !entry.anchor) setHeadingRequest((request) => request + 1);
    go(entry.page, entry.anchor);
  };

  useLayoutEffect(() => {
    const pane = scrollRef.current;
    if (!headingRequest || !pane) return;
    pane.scrollTop = 0;
    pane.querySelector<HTMLElement>("#settings-page-title")?.focus({ preventScroll: true });
  }, [headingRequest]);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    const search = dialog?.querySelector<HTMLInputElement>("[data-settings-search]");
    if (search?.checkVisibility()) search.focus({ preventScroll: true });
    else dialog?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (!isTop() || !dialog) return;
      if (event.defaultPrevented || [...dialog.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')].some((child) => child.getClientRects().length)) return;
      const field = dialog.querySelector<HTMLInputElement>("[data-settings-search]");
      const typing = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement
        || (document.activeElement as HTMLElement | null)?.isContentEditable;
      if ((event.key === "/" && !typing) || (shortcutLetter(event) === "f" && (event.metaKey || event.ctrlKey))) {
        event.preventDefault();
        if (field) {
          field.focus();
          field.select();
        } else {
          listFocus.current = "search";
          setNarrowPage(false);
        }
        return;
      }
      if (event.key === "Escape") { event.preventDefault(); close(); return; }
      if (event.key !== "Tab") return;
      const focusable = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.checkVisibility());
      if (focusable.length === 0) { event.preventDefault(); dialog.focus(); return; }
      const first = focusable[0]!, last = focusable[focusable.length - 1]!;
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("keydown", onKey); previousFocus?.focus(); };
  }, [dispatch, isTop]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !narrow) return;
    if (narrowPage) {
      if (document.activeElement === dialog || !dialog.contains(document.activeElement)) {
        dialog.querySelector<HTMLButtonElement>("[data-settings-back]")?.focus({ preventScroll: true });
      }
      return;
    }
    const focus = listFocus.current;
    if (!focus) return;
    listFocus.current = null;
    if (focus === "page") {
      const selector = anchor === "view" ? "[data-settings-view-link]" : `[data-settings-page="${target.page}"]`;
      const item = dialog.querySelector<HTMLButtonElement>(selector);
      if (item) { item.focus(); return; }
    }
    const field = dialog.querySelector<HTMLInputElement>("[data-settings-search]");
    field?.focus({ preventScroll: true });
    field?.select();
  }, [narrow, narrowPage, anchor, target.page]);

  const shell: SettingsShell = { ctx: target.advanced ? { ...ctx, advanced: true } : ctx, place, page: target.page, anchor, go, appearanceNavigation };
  const missing = target.missing ? pageLabel(pageById(target.missing), place, ctx.desktop) : undefined;
  const showList = narrow && !narrowPage;
  useSettingsMotion(dialogRef, target.page, narrow, showList);
  // Narrow header: the back label and the centred page title share 48 px of height; when the pair can't fit (half the
  // width each side of the centre), the back button keeps only its chevron.
  const compactBack = narrow && typeof window !== "undefined"
    && window.innerWidth / 2 - 16 - (30 + t("settings.title").length * 7) < (pageLabel(page, place, ctx.desktop).length * 9) / 2;
  const closeButton = (
    <button type="button" onClick={close} aria-label={t("settings.close")} title={`${t("settings.close")} (${shortcutLabel("close-panel")})`}
      className={cn("ui-icon-button z-20 size-8 shrink-0 cursor-pointer rounded-full text-ink-secondary hover:bg-menu-hover hover:text-ink", !narrow && "absolute right-3 top-3")}>
      <X size={16} aria-hidden="true" />
    </button>
  );

  return (
    <SettingsLook.Provider value={true}>
      <SettingsShellContext.Provider value={shell}>
        <div className="glass-popup-frame" data-settings-sheet data-settings-look="simple" style={{ ...glassPopupFrameStyle(), ["--settings-narrow-top" as string]: `${glassPopupTopInset() === GLASS_POPUP_GUTTER ? 12 : glassPopupTopInset()}px` }} onMouseDown={(event) => event.target === event.currentTarget && close()}>
          <div aria-hidden="true" className="glass-scrim pointer-events-none absolute inset-0" />
          <div ref={dialogRef} role="dialog" data-look="settings" aria-modal="true" aria-labelledby="app-settings-title" tabIndex={-1} style={{ outline: "none" }}
            data-settings-page-open={target.page} data-settings-advanced={ctx.advanced ? "" : undefined}
            className="glass-surface glass-popup animate-pop-in relative flex flex-col overflow-hidden text-ink">
            <span id="app-settings-title" className="sr-only">{t("settings.title")}</span>
            {narrow && (
              <div className="flex shrink-0 flex-col">
                <span aria-hidden="true" className="mx-auto mt-2 h-1 w-8 rounded-full bg-ink/15" />
                <div className="relative flex h-12 items-center justify-between gap-2 px-2">
                  {showList ? <h2 className="flex-1 px-2 text-[16px] font-semibold leading-[22px] text-ink">{t("settings.title")}</h2> : (
                    <>
                      {/* "‹ Settings" when it fits beside the centred title; a longer pair (German, a long page name) keeps the
                          chevron alone, so the title stays centred and clear of the close button. */}
                      <button type="button" data-settings-back="" aria-label={compactBack ? t("settings.backTo") : undefined} onClick={() => { listFocus.current = "page"; setNarrowPage(false); setQuery(""); }}
                        className={cn("flex h-8 shrink-0 cursor-pointer items-center gap-0.5 rounded-full text-[13px] font-medium leading-5 text-ink-secondary hover:bg-menu-hover hover:text-ink", compactBack ? "w-8 justify-center" : "pl-1 pr-2")}>
                        <ChevronLeft size={16} aria-hidden="true" className="rtl:-scale-x-100" />{!compactBack && t("settings.title")}
                      </button>
                      <h2 className={cn("pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 truncate text-center text-[16px] font-semibold leading-[22px] text-ink", compactBack ? "max-w-[calc(100%-96px)]" : "max-w-[calc(100%-224px)]")}>{pageLabel(page, place, ctx.desktop)}</h2>
                    </>
                  )}
                  {closeButton}
                </div>
              </div>
            )}
            <div className="flex min-h-0 flex-1">
              {(!narrow || showList) && (
                <SettingsNav ctx={ctx} place={place} pages={pages} current={narrow ? null : target.page} query={query} hits={hits} narrow={narrow}
                  onQuery={setQuery} onOpen={(next) => go(next)} onHit={openHit} keyHits={keyHits} onKey={openKey} onClose={close} onView={() => go("appearance", "view")} />
              )}
              {(!narrow || !showList) && (
                <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
                  {!narrow && closeButton}
                  <div ref={scrollRef} data-settings-scroll data-settings-content=""
                    className={cn("settings-scroll min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]", narrow ? "pb-12" : "px-8 pb-12")}>
                    <div className={cn("mx-auto flex w-full max-w-[720px] flex-col", narrow && "max-w-none")}>
                      <SettingsPageHeader page={page} ctx={ctx} place={place} narrow={narrow} missing={missing} />
                      <div key={target.page} data-settings-page-body={target.page} className={cn("flex flex-col gap-6", narrow && "px-4")}>
                        {target.advanced && <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-ink/[0.04] px-4 py-3 text-[13px] text-ink-secondary">
                          {t("settings.view.extra")}
                          <button type="button" className="cursor-pointer font-medium text-accent-text hover:underline" onClick={() => go("appearance", "view")}>{t("settings.view.compare")}</button>
                        </div>}
                        <LicenseExpiryBanner config={state.config} />
                        {page.owner === "place" && state.config === null
                          ? state.error ? <SettingsUnreachable place={place.name} onRetry={() => void api<ConfigStatus>("/api/config").then((config) => dispatch({ type: "configStatus", config })).catch(() => {})} />
                            : <><SettingsSkeletonCard place={place.name} /><SettingsSkeletonCard place={place.name} /></>
                          : <SettingsPageBody page={target.page} />}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </SettingsShellContext.Provider>
    </SettingsLook.Provider>
  );
}
