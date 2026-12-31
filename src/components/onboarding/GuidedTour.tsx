import { useCallback, useEffect, useRef, useState } from "react";
import { GUEST_EDITING } from "../../../shared/document-guests";
import { pageIsThisComputer } from "@/lib/companion-bridge";
import { readAdvancedMode, useAdvancedMode } from "@/lib/interface-mode";
import { usePanelLayout } from "@/lib/panel-layout";
import { usePanelPhone } from "@/lib/panel-sidebar";
import { helperTasksEnabled } from "@/lib/feature-flags";
import { ANCHOR_EFFECTS, currentStep, stepNumber, TOUR_STEPS, withTourFinished, type TourEffect, type TourStep } from "@/lib/guided-tour";
import { showTourPane } from "@/lib/tour-pane";
import { t } from "@/lib/i18n";
import { hintSeenPatch } from "@/lib/onboarding";
import { savedCopiesHere } from "@/lib/saved-copy-page";
import { sendKeyLabel, useSendKey } from "@/lib/send-key";
import { useSharedDesktopMember } from "@/lib/shared-desktop-member";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import type { LocaleKey } from "@/locales";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api, useStore } from "@/state/store";
import type { SeiraState } from "@/components/seira-character";
import { Spotlight, spotlightRect } from "./Spotlight";

const CHARACTER: Record<TourStep["id"], SeiraState> = {
  "tour.composer": "greet",
  "tour.model": "idle",
  "tour.computer": "working",
  "tour.computer-browser": "idle",
  "tour.inbox": "happy",
  "tour.tools": "idle",
  "tour.apps": "happy",
  "tour.apps-panel": "happy",
  "tour.estates": "happy",
  "tour.automations": "happy",
  "tour.automations-page": "sleep",
  "tour.done": "happy",
};

const copy = (step: TourStep, key: string) => {
  const text = t(step.copy ?? (`onboarding.tour.${step.id.slice(5)}` as LocaleKey), { key });
  return step.id === "tour.composer" ? `${text} ${t("onboarding.tour.reading")}` : text;
};

function visible(anchor: string): HTMLElement | null {
  const all = Array.from(document.querySelectorAll<HTMLElement>(`[data-tour="${anchor}"]`));
  return all.filter((el) => el.getClientRects().length > 0).at(-1) ?? null;
}

function anchorPresent(anchor: string | null): boolean {
  return !anchor || spotlightRect(anchor) !== null;
}

function press(anchor: string): boolean {
  const el = visible(anchor);
  if (!el) return false;
  el.click();
  return true;
}

/** An admin on the page of a Seira that someone hosts: not this computer, and not a Cloud. */
function useSelfHostedAdmin(): boolean {
  const { state } = useStore();
  const admin = useOwnerOrAdmin() === true;
  return admin && !pageIsThisComputer() && !state.config?.cloudHome && !window.ogb?.remoteClient?.active;
}

export function EstatesOnServer() {
  const advanced = useAdvancedMode();
  return useSelfHostedAdmin() && advanced ? <> {t("onboarding.tour.estates-server")}</> : null;
}

/** Sign-ins are copied only over HTTPS. */
export function SiteCopyToServer() {
  return useSelfHostedAdmin() && window.location?.protocol === "https:" ? <> {t("onboarding.tour.site-copy")}</> : null;
}

export function GuestEditingHint() {
  const admin = useOwnerOrAdmin() === true;
  return GUEST_EDITING && admin ? <> {t("onboarding.tour.guests")}</> : null;
}

export function PanelHold() {
  return usePanelPhone() ? <> {t("onboarding.tour.panel-hold")}</> : null;
}

export function PanelThreadMarks() {
  return usePanelLayout() ? <> {t("onboarding.tour.panel-threads")}</> : null;
}

export function BoardOnPhone() {
  const phone = useMediaQuery(PHONE_LAYOUT);
  const member = useSharedDesktopMember();
  return phone && !member ? <> {t("onboarding.tour.board-phone")}</> : null;
}

export function HelperModelsHint() {
  const { state } = useStore();
  const advanced = useAdvancedMode();
  return advanced && helperTasksEnabled(state.config) ? <> {t("onboarding.tour.model-helpers")}</> : null;
}

export function TypeBeforeConnected() {
  return savedCopiesHere() ? <> {t("onboarding.tour.composer-saved")}</> : null;
}

const nativeSteps = ["tour.computer", "tour.computer-browser", "tour.apps", "tour.apps-panel"];

export function GuidedTour() {
  const { state, dispatch } = useStore();
  const phone = useMediaQuery(PHONE_LAYOUT);
  const record = state.config?.onboarding;
  const store = state.config?.macAppStore;
  const step = currentStep(store && record ? { ...record, hintsSeen: [...(record.hintsSeen ?? []), ...nativeSteps] } : record, useAdvancedMode(), usePanelLayout(true), phone);
  const saving = useRef(false);
  const pending = useRef<Promise<unknown>>(Promise.resolve());
  const latestRecord = useRef(record);
  latestRecord.current = record;
  const closed = useRef(false);
  const [dismissed, setDismissed] = useState(false);
  const [failed, setFailed] = useState(false);
  const entered = useRef<string | null>(null);
  const [fallback, setFallback] = useState<string | null>(null);
  const sendKey = useSendKey();

  useEffect(() => {
    if (!state.tourOpen) return;
    closed.current = false;
    entered.current = null;
    setDismissed(false);
    setFailed(false);
  }, [state.tourOpen]);

  const run = useCallback(
    (effect: TourEffect | undefined) => {
      switch (effect) {
        case "openComputer":
          if (!state.computerOpen) dispatch({ type: "toggleComputer", open: true });
          return;
        case "closeComputer":
          dispatch({ type: "toggleComputer", open: false });
          return;
        case "openTools": {
          const trigger = visible("tools");
          if (trigger && trigger.getAttribute("aria-expanded") !== "true") trigger.click();
          return;
        }
        case "openApps":
          if (!press("nav-apps")) dispatch({ type: "togglePlugins", open: true });
          return;
        case "closeApps":
          dispatch({ type: "togglePlugins", open: false });
          return;
        case "openAutomations":
          if (!press("nav-automations") && readAdvancedMode()) dispatch({ type: "showRoutines" });
          return;
        case "backToChat":
          dispatch({ type: "showChat" });
          return;
        default:
          return;
      }
    },
    [dispatch, state.computerOpen],
  );

  const enter = useCallback((next: TourStep) => {
    if (next.pane) showTourPane(next.pane);
    run(next.onEnter);
  }, [run]);

  const save = useCallback(
    (finish: boolean, id?: TourStep["id"]) => {
      // A skip must follow an in-flight Next, not disappear behind its guard.
      const operation = pending.current.then(async () => {
        const patch = finish
          ? { onboarding: { hintsSeen: withTourFinished(latestRecord.current) } }
          : id ? hintSeenPatch(latestRecord.current, id) : null;
        if (!patch) return;
        const config = await api("/api/config", { method: "PUT", body: JSON.stringify(patch), signal: AbortSignal.timeout(10_000) });
        latestRecord.current = config.onboarding;
        dispatch({ type: "configStatus", config });
      });
      pending.current = operation.catch(() => {});
      return operation;
    },
    [dispatch],
  );

  const advance = useCallback(
    (fromAnchor = false) => {
      if (!step || saving.current || closed.current) return;
      saving.current = true;
      setFailed(false);
      void save(false, step.id).then(() => {
        // Move the interface only after progress is saved; a queued skip owns cleanup and must not have its panels
        // reopened.
        if (!closed.current && !(fromAnchor && step.onExit && ANCHOR_EFFECTS.has(step.onExit))) run(step.onExit);
      }).catch(() => setFailed(true)).finally(() => { saving.current = false; });
    },
    [step, run, save],
  );

  const finish = useCallback(() => {
    if (closed.current) return;
    closed.current = true;
    setDismissed(true);
    if (state.computerOpen) run("closeComputer");
    if (state.pluginsOpen) run("closeApps");
    run("backToChat");
    if (phone) showTourPane("chat");
    void save(true).catch(() => {});
    dispatch({ type: "toggleTour", open: false });
  }, [state.computerOpen, state.pluginsOpen, phone, run, save, dispatch]);

  // Only ever started from Settings (Replay app tour): the welcome no longer hands over to it, now or after a reload.
  const active = !dismissed && state.tourOpen && Boolean(record?.completedAt) && !state.welcomeOpen && step !== null;

  useEffect(() => {
    if (!active || !step || entered.current === step.id) return;
    entered.current = step.id;
    enter(step);
  }, [active, step, enter]);

  useEffect(() => {
    if (!active || !step?.skipIfMissing) return;
    let second: ReturnType<typeof setTimeout> | undefined;
    const decide = () => {
      if (anchorPresent(step.anchor)) return;
      if (step.fallbackAnchor && anchorPresent(step.fallbackAnchor)) setFallback(step.id);
      else advance();
    };
    const first = setTimeout(() => {
      if (anchorPresent(step.anchor)) return;
      enter(step);
      second = setTimeout(decide, 300);
    }, 400);
    return () => {
      clearTimeout(first);
      if (second) clearTimeout(second);
    };
  }, [active, step, advance, enter]);

  useEffect(() => {
    if (!active || !step?.anchor || step.id === "tour.apps-panel" || step.id === "tour.automations-page" || step.id === "tour.done") return;
    const onClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (target?.closest(`[data-tour="${step.anchor}"]`)) advance(true);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [active, step, advance]);

  if (!active || !step) return null;
  if (window.ogb?.remoteClient?.active === true) return null;

  const included = TOUR_STEPS.filter(item => !nativeSteps.includes(item.id) && item.id !== "tour.done");
  const { current, total } = store ? { current: included.findIndex(item => item.id === step.id) + 1, total: included.length } : stepNumber(step);
  const closing = step.id === "tour.done";
  const linkedWork = state.bots.some((bot) => bot.tasks?.some((task) => task.openedBy?.serverName));
  const anchor = fallback === step.id && step.fallbackAnchor ? step.fallbackAnchor : step.anchor;
  return (
    <Spotlight
      key={phone ? step.id : "tour"}
      anchor={failed && phone ? null : anchor}
      placement={step.placement}
      character={CHARACTER[step.id]}
      progress={closing ? undefined : t("onboarding.tour.progress", { current, total })}
      primary={{ label: closing ? t("onboarding.tour.finish") : t("onboarding.tour.next"), onClick: closing ? finish : () => advance() }}
      secondary={closing ? undefined : { label: t("onboarding.tour.skip"), onClick: finish }}
      onDone={finish}
    >
      {copy(step, sendKeyLabel(sendKey))}{step.id === "tour.composer" && <> {t("onboarding.tour.select-format")} {t("onboarding.tour.make-with")} {t("onboarding.tour.setup")} {t("onboarding.tour.working")} {t("onboarding.tour.groups")}<PanelThreadMarks /><PanelHold /><TypeBeforeConnected /></>}{closing && ` ${t("onboarding.tour.track")}`}{closing && !store && ` ${t("onboarding.tour.reports")}`}{closing && helperTasksEnabled(state.config) && ` ${t("onboarding.tour.helpers")}`}{closing && <BoardOnPhone />}{closing && linkedWork && ` ${t("onboarding.tour.linked-work")}`}{step.id === "tour.automations-page" && ` ${t("onboarding.tour.automations-board")}`}{step.id === "tour.estates" && <><EstatesOnServer /><GuestEditingHint /></>}{step.id === "tour.computer-browser" && <SiteCopyToServer />}{step.id === "tour.model" && <HelperModelsHint />}
      {failed && <p role="alert" className="mt-2 text-danger">{t("onboarding.tour.error")}</p>}
    </Spotlight>
  );
}

export { TOUR_STEPS };
