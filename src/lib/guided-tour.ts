import type { OnboardingStatus } from "@/lib/onboarding";
import type { TourPane } from "@/lib/tour-pane";
import type { LocaleKey } from "@/locales";

export type TourStepId =
  | "tour.composer"
  | "tour.model"
  | "tour.computer"
  | "tour.computer-browser"
  | "tour.inbox"
  | "tour.tools"
  | "tour.apps"
  | "tour.apps-panel"
  | "tour.estates"
  | "tour.automations"
  | "tour.automations-page"
  | "tour.done";

export type TourEffect =
  | "openComputer"
  | "closeComputer"
  | "openTools"
  | "openApps"
  | "closeApps"
  | "openAutomations"
  | "backToChat";

/** Effects the anchor's own click already performs, so a click instead of Next must not repeat them. */
export const ANCHOR_EFFECTS: ReadonlySet<TourEffect> = new Set<TourEffect>(["openComputer", "openTools", "openApps", "openAutomations"]);

export interface TourStep {
  id: TourStepId;
  anchor: string | null;
  skipIfMissing?: boolean;
  fallbackAnchor?: string;
  placement: "above" | "below" | "right";
  onEnter?: TourEffect;
  onExit?: TourEffect;
  /** The card's words, when they differ from the step's own `onboarding.tour.*` key. */
  copy?: LocaleKey;
  /** At phone width: the pane that holds the anchor, shown before the step looks for it. */
  pane?: TourPane;
}

export const TOUR_STEPS: TourStep[] = [
  { id: "tour.composer", anchor: "composer", placement: "above" },
  { id: "tour.model", anchor: "model", skipIfMissing: true, placement: "below" },
  { id: "tour.computer", anchor: "computer", skipIfMissing: true, placement: "below", onExit: "openComputer" },
  { id: "tour.computer-browser", anchor: "computer-browser", fallbackAnchor: "computer-tabs", skipIfMissing: true, placement: "below", onEnter: "openComputer", onExit: "closeComputer" },
  { id: "tour.inbox", anchor: "inbox", skipIfMissing: true, placement: "right" },
  { id: "tour.tools", anchor: "tools", skipIfMissing: true, placement: "right", onExit: "openTools" },
  { id: "tour.apps", anchor: "nav-apps", skipIfMissing: true, placement: "right", onEnter: "openTools", onExit: "openApps" },
  { id: "tour.apps-panel", anchor: "apps-panel", placement: "below", onEnter: "openApps", onExit: "closeApps" },
  { id: "tour.estates", anchor: "nav-estates", skipIfMissing: true, placement: "right", onEnter: "openTools" },
  { id: "tour.automations", anchor: "nav-automations", skipIfMissing: true, placement: "right", onEnter: "openTools", onExit: "openAutomations" },
  { id: "tour.automations-page", anchor: "automations-page", skipIfMissing: true, placement: "below", onEnter: "openAutomations", onExit: "backToChat" },
  { id: "tour.done", anchor: "composer", placement: "above" },
];

// Simple mode's chat header holds only the bot: the model chip and the Computer button moved into the bot panel its
// pill opens. Those steps point at the pill there.
const SIMPLE_STEPS: Partial<Record<TourStepId, Partial<TourStep>>> = {
  "tour.model": { anchor: "bot-pill", copy: "onboarding.tour.model-simple" },
  "tour.computer": { anchor: "bot-pill", copy: "onboarding.tour.computer-simple" },
};

const SIMPLE_TOUR_STEPS: TourStep[] = TOUR_STEPS.map((step) => ({ ...step, ...SIMPLE_STEPS[step.id] }));

// Panel's chat header has no Computer button: Screen in its side pane toolbar opens the bot's screen, and Files,
// Details and Run log share that one pane. The Screen button carries the same `computer` anchor.
const PANEL_STEPS: Partial<Record<TourStepId, Partial<TourStep>>> = {
  "tour.computer": { copy: "onboarding.tour.computer-panel" },
};

const PANEL_TOUR_STEPS: TourStep[] = TOUR_STEPS.map((step) => ({ ...step, ...PANEL_STEPS[step.id] }));

const LIST_STEPS: ReadonlySet<TourStepId> = new Set<TourStepId>(["tour.inbox", "tour.tools", "tour.apps", "tour.estates", "tour.automations"]);
const PAGE_STEPS: ReadonlySet<TourStepId> = new Set<TourStepId>(["tour.computer-browser", "tour.apps-panel", "tour.automations-page"]);
const CHAT_ALWAYS: ReadonlySet<TourStepId> = new Set<TourStepId>(["tour.composer", "tour.done"]);

const onPhone = (steps: TourStep[]): TourStep[] => steps.map((step) => ({
  ...step,
  ...(PAGE_STEPS.has(step.id) ? {} : { pane: LIST_STEPS.has(step.id) ? "list" as const : "chat" as const }),
  ...(CHAT_ALWAYS.has(step.id) ? {} : { skipIfMissing: true }),
}));

const PHONE_STEPS = { simple: onPhone(SIMPLE_TOUR_STEPS), panel: onPhone(PANEL_TOUR_STEPS), advanced: onPhone(TOUR_STEPS) };

/** The steps as the current mode draws them: the same ids and order, so progress carries across a mode switch.
 * `panel` is true while Panel's panes are on screen, `phone` at phone width. */
export function tourSteps(advanced: boolean, panel = false, phone = false): TourStep[] {
  if (phone) return !advanced ? PHONE_STEPS.simple : panel ? PHONE_STEPS.panel : PHONE_STEPS.advanced;
  return !advanced ? SIMPLE_TOUR_STEPS : panel ? PANEL_TOUR_STEPS : TOUR_STEPS;
}

function stepDone(record: OnboardingStatus | undefined, id: TourStepId): boolean {
  return (record?.hintsSeen ?? []).includes(id);
}

export function currentStep(record: OnboardingStatus | undefined, advanced = true, panel = false, phone = false): TourStep | null {
  return tourSteps(advanced, panel, phone).find((step) => !stepDone(record, step.id)) ?? null;
}

export function stepNumber(step: TourStep): { current: number; total: number } {
  const visible = TOUR_STEPS.filter((s) => s.id !== "tour.done");
  const index = visible.findIndex((s) => s.id === step.id);
  return { current: index < 0 ? visible.length : index + 1, total: visible.length };
}

export function withTourReset(record: OnboardingStatus | undefined): string[] {
  const ids = new Set<string>(TOUR_STEPS.map((s) => s.id));
  return (record?.hintsSeen ?? []).filter((id) => !ids.has(id));
}

export function withTourFinished(record: OnboardingStatus | undefined): string[] {
  const have = new Set(record?.hintsSeen ?? []);
  for (const step of TOUR_STEPS) have.add(step.id);
  return [...have];
}
