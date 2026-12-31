import { Children, createElement, isValidElement, type EffectCallback, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_ONBOARDING, WELCOME_VERSION } from "@/lib/onboarding";

const fixture = vi.hoisted(() => ({ values: [] as unknown[], index: 0, effects: [] as EffectCallback[] }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = typeof initial === "function" ? initial() : initial;
    return [fixture.values[index], (next: unknown) => {
      fixture.values[index] = typeof next === "function" ? next(fixture.values[index]) : next;
    }];
  },
  useRef: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = { current: initial };
    return fixture.values[index];
  },
  useEffect: (effect: EffectCallback) => {
    fixture.effects.push(effect);
  },
}));
const store = vi.hoisted(() => ({ state: {} as Record<string, unknown>, api: vi.fn() }));
vi.mock("@/state/store", () => ({ api: store.api, useStore: () => ({ state: store.state, dispatch: vi.fn() }) }));
vi.mock("./Spotlight", () => ({ Spotlight: () => null }));
const layout = vi.hoisted(() => ({ panel: false }));
vi.mock("@/lib/panel-layout", () => ({ usePanelLayout: () => layout.panel }));
import { BoardOnPhone, GuidedTour, PanelThreadMarks, TOUR_STEPS } from "./GuidedTour";
import { Spotlight } from "./Spotlight";

function render() {
  fixture.index = 0;
  fixture.effects = [];
  let tree: ReactNode = null;
  function Capture() {
    tree = GuidedTour();
    return tree;
  }
  renderToStaticMarkup(createElement(Capture));
  return tree as { type?: unknown; props: { children?: ReactNode } } | null;
}

beforeEach(() => {
  fixture.values = [];
  vi.stubGlobal("window", {});
  const welcomed = { ...EMPTY_ONBOARDING, completedAt: "2026-10-23T00:00:00.000Z", version: WELCOME_VERSION };
  store.state = { bots: [], config: { onboarding: welcomed }, welcomeOpen: false, tourOpen: false, computerOpen: false, pluginsOpen: false };
});

describe("the app tour", () => {
  it("never starts by itself once the welcome is done, now or after a reload, though none of its steps were seen", () => {
    expect(render()).toBeNull();
    fixture.values = [];
    expect(render(), "after a reload").toBeNull();
  });

  it("still starts from Settings' Replay app tour, and not over the welcome", () => {
    store.state = { ...store.state, tourOpen: true };
    expect(render()?.type).toBe(Spotlight);
    store.state = { ...store.state, welcomeOpen: true };
    expect(render()).toBeNull();
  });

  it("names the format buttons on the message box step", () => {
    store.state = { ...store.state, tourOpen: true };
    expect(JSON.stringify(render())).toContain("Select words in it for bold, lists, code and links.");
  });

  it("explains the thread list's marks on the message box step, in Panel only", () => {
    store.state = { ...store.state, tourOpen: true };
    const parts = Children.toArray(render()!.props.children).flatMap((part) => isValidElement<{ children?: ReactNode }>(part) ? Children.toArray(part.props.children) : []);
    expect(parts.map((part) => isValidElement(part) && part.type)).toContain(PanelThreadMarks);
    expect(renderToStaticMarkup(createElement(PanelThreadMarks))).toBe("");
    layout.panel = true;
    expect(renderToStaticMarkup(createElement(PanelThreadMarks))).toContain("Unread answer");
    layout.panel = false;
  });

  it("ends with a word on the other Seira only when a thread here holds work from one", () => {
    const welcomed = (store.state.config as { onboarding: typeof EMPTY_ONBOARDING }).onboarding;
    const seen = TOUR_STEPS.filter((step) => step.id !== "tour.done").map((step) => step.id);
    const last = (openedBy: Record<string, unknown>) => {
      fixture.values = [];
      store.state = { ...store.state, tourOpen: true, config: { onboarding: { ...welcomed, hintsSeen: seen } }, bots: [{ id: "atlas", tasks: [{ threadId: "t1", openedBy }] }] };
      return JSON.stringify(render());
    };
    const scout = { botId: "scout", name: "Scout", at: 1 };
    expect(last({ ...scout, serverName: "Branch office" })).toContain("Admins see each hand-off in Settings → Data → Activity.");
    expect(last(scout)).not.toContain("other Seira");
    expect(last(scout)).toContain("To follow a thread on the Board, choose Track this in its ••• menu. Its card there shows the bot's latest words. Work that bots hand to each other for one goal is one card, with a row for each part.");
  });

  it("names the Board on the last card only", () => {
    const welcomed = (store.state.config as { onboarding: typeof EMPTY_ONBOARDING }).onboarding;
    const parts = (hintsSeen: string[]) => {
      fixture.values = [];
      store.state = { ...store.state, tourOpen: true, config: { onboarding: { ...welcomed, hintsSeen } } };
      return Children.toArray(render()!.props.children).map((child) => isValidElement(child) && child.type);
    };
    expect(parts([])).not.toContain(BoardOnPhone);
    expect(parts(TOUR_STEPS.filter((step) => step.id !== "tour.done").map((step) => step.id))).toContain(BoardOnPhone);
  });
});
