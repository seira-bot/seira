// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EMPTY_ONBOARDING, WELCOME_VERSION } from "@/lib/onboarding";

const fixture = vi.hoisted(() => ({
  state: {} as Record<string, unknown>, dispatch: vi.fn(), panes: [] as string[], advanced: true, panel: false, phone: true,
}));
vi.mock("@/state/store", () => ({
  api: async (_path: string, init: { body: string }) => JSON.parse(init.body),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, readAdvancedMode: () => fixture.advanced }));
vi.mock("@/lib/panel-layout", () => ({ usePanelLayout: () => fixture.panel }));
vi.mock("@/lib/panel-sidebar", () => ({ usePanelPhone: () => fixture.panel }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/shared-desktop-member", () => ({ useSharedDesktopMember: () => false }));
vi.mock("@/lib/use-media-query", () => ({ PHONE_LAYOUT: "phone", useMediaQuery: () => fixture.phone }));
vi.mock("@/lib/tour-pane", () => ({ showTourPane: (pane: string) => { fixture.panes.push(pane); } }));

const { GuidedTour } = await import("./GuidedTour");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
const draw = () => act(async () => { root!.render(createElement(GuidedTour)); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const card = () => document.querySelector<HTMLElement>("[data-tour-card]");
const seen = () => (fixture.state.config as { onboarding: typeof EMPTY_ONBOARDING }).onboarding.hintsSeen;

function place(anchor: string, x = 20): HTMLElement {
  const element = document.createElement("button");
  element.dataset.tour = anchor;
  const box = { x, y: 100, left: x, top: 100, right: x + 100, bottom: 140, width: 100, height: 40 } as DOMRect;
  element.getBoundingClientRect = () => box;
  element.getClientRects = () => [box] as unknown as DOMRectList;
  document.body.append(element);
  return element;
}

async function start(hintsSeen: string[]) {
  fixture.state = {
    bots: [], tourOpen: true, welcomeOpen: false, computerOpen: false, pluginsOpen: false,
    config: { onboarding: { ...EMPTY_ONBOARDING, completedAt: "2026-10-23T00:00:00.000Z", version: WELCOME_VERSION, hintsSeen } },
  };
  fixture.dispatch.mockImplementation((action: { type: string; config: { onboarding: { hintsSeen: string[] } } }) => {
    if (action.type !== "configStatus") return;
    const config = fixture.state.config as { onboarding: object };
    fixture.state = { ...fixture.state, config: { onboarding: { ...config.onboarding, ...action.config.onboarding } } };
    root!.render(createElement(GuidedTour));
  });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await draw();
  await wait(50);
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(fixture, { advanced: true, panel: false, phone: true, panes: [] });
  fixture.dispatch.mockReset();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("a tour step whose control is not on the screen", () => {
  it.each([["a phone", true], ["a wide window", false]])("passes the model step by on %s, and never shows its card elsewhere", async (_name, phone) => {
    fixture.phone = phone;
    place("composer");
    place("computer");
    await start([]);
    expect(card()?.textContent).toContain("Step 1 of 11");
    await act(async () => { card()!.querySelector("button")!.click(); });
    await wait(50);
    if (phone) expect(card()).toBeNull();
    await wait(800);
    await wait(50);
    expect(seen()).toEqual(["tour.composer", "tour.model"]);
    expect(card()?.textContent).toContain("Step 3 of 11");
  });

  it("stays on the model step where the model button is", async () => {
    place("composer");
    place("model");
    await start(["tour.composer"]);
    await wait(2000);
    expect(seen()).toEqual(["tour.composer"]);
    expect(card()?.textContent).toContain("Step 2 of 11");
  });

  it("passes by a control that a closed list keeps outside the window", async () => {
    place("inbox", -378);
    place("tools");
    await start(["tour.composer", "tour.model", "tour.computer", "tour.computer-browser"]);
    await wait(800);
    await wait(50);
    expect(seen()).toContain("tour.inbox");
    expect(card()?.textContent).toContain("Step 6 of 11");
  });

  it("points at a control once its pane has slid in", async () => {
    const inbox = place("inbox", -378);
    await start(["tour.composer", "tour.model", "tour.computer", "tour.computer-browser"]);
    expect(card()).toBeNull();
    const box = { x: 12, y: 100, left: 12, top: 100, right: 112, bottom: 140, width: 100, height: 40 } as DOMRect;
    inbox.getBoundingClientRect = () => box;
    await act(async () => { inbox.dispatchEvent(new Event("transitionend", { bubbles: true })); });
    await wait(50);
    expect(card()?.textContent).toContain("Step 5 of 11");
  });
});

describe("the panes of a phone", () => {
  it("shows the list for the Inbox step, and the chat again on Skip", async () => {
    place("inbox");
    await start(["tour.composer", "tour.model", "tour.computer", "tour.computer-browser"]);
    expect(fixture.panes).toEqual(["list"]);
    await act(async () => { [...card()!.querySelectorAll("button")].at(-1)!.click(); });
    expect(fixture.panes).toEqual(["list", "chat"]);
  });

  it("leaves the panes alone in a wide window", async () => {
    fixture.phone = false;
    place("inbox");
    await start(["tour.composer", "tour.model", "tour.computer", "tour.computer-browser"]);
    expect(card()?.textContent).toContain("Step 5 of 11");
    expect(fixture.panes).toEqual([]);
  });
});
