import { describe, expect, it } from "vitest";
import { EMPTY_ONBOARDING } from "./onboarding";
import en from "@/locales/en.json";
import { ANCHOR_EFFECTS, currentStep, stepNumber, TOUR_STEPS, tourSteps, withTourFinished, withTourReset } from "./guided-tour";

const withDone = (ids: string[]) => ({ ...EMPTY_ONBOARDING, hintsSeen: ids });
const step = (id: string) => TOUR_STEPS.find((s) => s.id === id)!;

describe("guided tour", () => {
  it("starts at the composer and ends back on the chat", () => {
    expect(currentStep(undefined)?.id).toBe("tour.composer");
    expect(TOUR_STEPS.at(-1)?.id).toBe("tour.done");
    expect(TOUR_STEPS.at(-1)?.anchor).toBe("composer");
  });

  it("resumes at the first unfinished step", () => {
    expect(currentStep(withDone(["tour.composer", "tour.model"]))?.id).toBe("tour.computer");
    expect(currentStep(withDone(TOUR_STEPS.map((s) => s.id)))).toBeNull();
    expect(currentStep(withDone(["spot.composer"]))?.id).toBe("tour.composer");
  });

  it("numbers steps without counting the closing card", () => {
    expect(stepNumber(TOUR_STEPS[0]!)).toEqual({ current: 1, total: TOUR_STEPS.length - 1 });
    expect(stepNumber(TOUR_STEPS.at(-1)!).current).toBe(TOUR_STEPS.length - 1);
  });

  it("resets and finishes without touching other hints", () => {
    const record = withDone(["spot.approval", "tour.composer"]);
    expect(withTourReset(record)).toEqual(["spot.approval"]);
    const finished = withTourFinished(record);
    expect(finished).toContain("spot.approval");
    for (const s of TOUR_STEPS) expect(finished).toContain(s.id);
    expect(new Set(finished).size).toBe(finished.length);
  });

  it("goes through the Tools menu rather than straight to the pages", () => {
    expect(step("tour.tools").onExit).toBe("openTools");
    expect(step("tour.apps").onExit).toBe("openApps");
    expect(step("tour.automations").onEnter).toBe("openTools");
    expect(step("tour.automations").onExit).toBe("openAutomations");
    for (const s of TOUR_STEPS.filter((x) => x.anchor?.startsWith("nav-"))) expect(s.skipIfMissing).toBe(true);
  });

  it("names the Inbox, its For your info section and the switch for every event, right before the Tools menu", () => {
    const ids = TOUR_STEPS.map((s) => s.id);
    expect(ids.indexOf("tour.inbox")).toBe(ids.indexOf("tour.tools") - 1);
    expect(step("tour.inbox")).toEqual({ id: "tour.inbox", anchor: "inbox", skipIfMissing: true, placement: "right" });
    for (const label of [en["inbox.section.news"], en["inbox.menu.label"], en["inbox.everyEvent"]]) expect(en["onboarding.tour.inbox"]).toContain(label);
  });

  it("shows Estates in the Tools menu after the apps, without opening its page", () => {
    const ids = TOUR_STEPS.map((s) => s.id);
    expect(ids.indexOf("tour.estates")).toBe(ids.indexOf("tour.apps-panel") + 1);
    expect(step("tour.estates")).toMatchObject({ anchor: "nav-estates", onEnter: "openTools", skipIfMissing: true });
    expect(step("tour.estates").onExit).toBeUndefined();
  });

  it("rebuilds the scene on enter so a reload mid-tour resumes cleanly", () => {
    expect(step("tour.computer-browser").onEnter).toBe("openComputer");
    expect(step("tour.computer-browser").fallbackAnchor).toBe("computer-tabs");
    expect(step("tour.apps").onEnter).toBe("openTools");
    expect(step("tour.apps-panel").onEnter).toBe("openApps");
    expect(step("tour.automations-page").onEnter).toBe("openAutomations");
  });

  it("closes everything it opened and returns to the chat", () => {
    expect(step("tour.computer").onExit).toBe("openComputer");
    expect(step("tour.computer-browser").onExit).toBe("closeComputer");
    expect(step("tour.apps-panel").onExit).toBe("closeApps");
    expect(step("tour.automations-page").onExit).toBe("backToChat");
  });

  it("knows which effects the control's own click performs", () => {
    for (const s of TOUR_STEPS) {
      if (s.onExit && ANCHOR_EFFECTS.has(s.onExit)) expect(s.anchor).not.toBeNull();
    }
    expect(ANCHOR_EFFECTS.has("closeApps")).toBe(false);
  });

  it("lets every step whose control can be missing go by", () => {
    expect(tourSteps(true)).toBe(TOUR_STEPS);
    expect(step("tour.model")).toEqual({ id: "tour.model", anchor: "model", skipIfMissing: true, placement: "below" });
    expect(step("tour.computer")).toEqual({ id: "tour.computer", anchor: "computer", skipIfMissing: true, placement: "below", onExit: "openComputer" });
    for (const phoneSteps of [tourSteps(false, false, true), tourSteps(true, false, true), tourSteps(true, true, true)]) {
      expect(phoneSteps.filter((s) => !s.skipIfMissing).map((s) => s.id)).toEqual(["tour.composer", "tour.done"]);
    }
  });

  it("walks Simple mode through the bot pill where the header's model chip and Computer button were", () => {
    const simple = tourSteps(false);
    expect(simple.map((s) => s.id)).toEqual(TOUR_STEPS.map((s) => s.id));
    expect(simple.map((s) => s.anchor)).toEqual([
      "composer", "bot-pill", "bot-pill", "computer-browser", "inbox", "tools", "nav-apps", "apps-panel", "nav-estates", "nav-automations", "automations-page", "composer",
    ]);
    // Simple's header renders neither "model" nor "computer"; a step that needs them would wait forever.
    for (const s of simple) expect(["model", "computer"]).not.toContain(s.anchor);
    for (const id of ["tour.model", "tour.computer"]) {
      const simpleStep = simple.find((s) => s.id === id)!;
      expect(simpleStep.skipIfMissing, id).toBe(true);
      expect((en as Record<string, string>)[simpleStep.copy!], id).toBeTruthy();
    }
    const simpleModel = (en as Record<string, string>)[simple.find((s) => s.id === "tour.model")!.copy!]!;
    expect(simpleModel, "Simple mode picks no model, so its tour never points at one").not.toMatch(/\bmodel\b/i);
    // The computer step still opens the Computer panel for the next step, as its Advanced button did.
    expect(simple.find((s) => s.id === "tour.computer")!.onExit).toBe("openComputer");
    expect(simple.find((s) => s.id === "tour.computer-browser")!.onEnter).toBe("openComputer");
  });

  it("walks Panel through Screen in the side pane toolbar, where its header has no Computer button", () => {
    const panel = tourSteps(true, true);
    expect(panel.map((s) => s.id)).toEqual(TOUR_STEPS.map((s) => s.id));
    expect(panel.map((s) => s.anchor)).toEqual(TOUR_STEPS.map((s) => s.anchor));
    const computer = panel.find((s) => s.id === "tour.computer")!;
    expect(computer).toMatchObject({ anchor: "computer", onExit: "openComputer", copy: "onboarding.tour.computer-panel" });
    const words = (en as Record<string, string>)[computer.copy!]!;
    for (const label of ["sidePane.view.screen", "sidePane.view.files", "sidePane.view.details", "sidePane.view.log", "sidePane.toolbar"]) {
      expect(words.toLowerCase(), label).toContain((en as Record<string, string>)[label]!.toLowerCase());
    }
    expect(tourSteps(false, true)).toEqual(tourSteps(false));
    expect(currentStep(withDone(["tour.composer", "tour.model"]), true, true)?.copy).toBe("onboarding.tour.computer-panel");
    expect(stepNumber(currentStep(withDone(["tour.composer", "tour.model"]), true, true)!).current).toBe(3);
  });

  it("shows the pane that holds each step's control at phone width, and only there", () => {
    const wide = [[false, false], [true, false], [true, true]] as const;
    for (const [advanced, panel] of wide) {
      const phone = tourSteps(advanced, panel, true);
      expect(phone.map((s) => [s.id, s.anchor, s.copy])).toEqual(tourSteps(advanced, panel).map((s) => [s.id, s.anchor, s.copy]));
      expect(phone.filter((s) => s.pane === "list").map((s) => s.id)).toEqual(["tour.inbox", "tour.tools", "tour.apps", "tour.estates", "tour.automations"]);
      expect(phone.filter((s) => s.pane === "chat").map((s) => s.id)).toEqual(["tour.composer", "tour.model", "tour.computer", "tour.done"]);
      expect(tourSteps(advanced, panel).some((s) => s.pane)).toBe(false);
    }
  });

  it("resumes at the same step and number in either mode", () => {
    const record = withDone(["tour.composer"]);
    expect(currentStep(record, false)).toMatchObject({ id: "tour.model", anchor: "bot-pill" });
    expect(currentStep(record, true)).toMatchObject({ id: "tour.model", anchor: "model" });
    expect(currentStep(record)).toBe(step("tour.model"));
    expect(stepNumber(currentStep(record, false)!)).toEqual(stepNumber(step("tour.model")));
    expect(stepNumber(currentStep(record, false)!).current).toBe(2);
    expect(currentStep(withDone(TOUR_STEPS.map((s) => s.id)), false)).toBeNull();
  });
});
