// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { NeedsYouItem } from "../../shared/today";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), activeView: "chat", member: false, needs: null as unknown }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { activeView: fixture.activeView, config: null }, dispatch: fixture.dispatch }) }));
vi.mock("@/state/store-select", () => ({
  useStoreDispatch: () => fixture.dispatch,
  useStoreSelector: (select: (state: unknown) => unknown) => select({ activeView: fixture.activeView }),
}));
vi.mock("@/state/needs-you", () => ({ useNeedsYou: () => fixture.needs }));
vi.mock("@/lib/shared-desktop-member", () => ({ useSharedDesktopMember: () => fixture.member }));
vi.mock("@/lib/cloud-files", () => ({ useCloudFilesReady: () => false }));
vi.mock("./CloudRoomCard", () => ({ CloudRoomCard: () => null }));
vi.mock("./CloudUsageMeter", () => ({ CloudUsageCard: () => null }));
vi.mock("./CommandPalette", () => ({ openCommandPalette: vi.fn() }));
vi.mock("./SidebarFooterNav", () => ({ useAutomationsNeedYou: () => false }));
vi.mock("./SidebarProfileMenu", () => ({ SidebarProfileMenu: () => null }));
vi.mock("./UpdateIndicator", () => ({ UpdateIndicator: () => null }));

import { needsYouTotal } from "./board/board-model";
import { BoardOnPhone } from "./onboarding/GuidedTour";
import { SidebarPhoneBar } from "./SidebarPhoneBar";
import { SidebarPhoneBoardRow } from "./SidebarPhoneBoardRow";

const question = (id: string) => ({ kind: "question", id, botId: "ada", threadId: `t-${id}`, title: id, at: 1 }) as unknown as NeedsYouItem;

let root: Root;
let host: HTMLElement;
const onOpened = vi.fn();
const draw = (node: ReturnType<typeof createElement>) => act(async () => root.render(node));
const row = () => host.querySelector<HTMLButtonElement>("[data-phone-board]");
const openTools = () => act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Tools"]')!.click());
const menuBoard = () => document.querySelector<HTMLButtonElement>('[data-menu-key="board"]');

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(fixture, { activeView: "chat", member: false, needs: null });
  fixture.dispatch.mockReset();
  onOpened.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

describe.each([["Simple", true], ["Advanced", false]])("the Board row on the phone's home in %s", (_mode, large) => {
  const element = () => createElement(SidebarPhoneBoardRow, { large, onOpened });

  it("opens the Board in one tap and leaves the home", async () => {
    await draw(element());
    await act(async () => row()!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showBoard" });
    expect(onOpened).toHaveBeenCalledOnce();
  });

  it("shows the number of the Board's Needs you, and none at zero", async () => {
    await draw(element());
    expect(host.querySelector("[data-board-count]")).toBeNull();
    expect(row()!.getAttribute("aria-label")).toBe("Board");
    const items = [question("a"), question("b")];
    fixture.needs = items;
    await draw(element());
    expect(needsYouTotal(items, null)).toBe(2);
    expect(host.querySelector("[data-board-count]")!.textContent).toBe("2");
    expect(row()!.getAttribute("aria-label")).toBe("Board, 2 waiting");
    fixture.needs = [];
    await draw(element());
    expect(host.querySelector("[data-board-count]")).toBeNull();
  });

  it("is not drawn for a member of a desktop app its owner shares", async () => {
    fixture.member = true;
    await draw(element());
    expect(row()).toBeNull();
  });
});

describe.each([["Simple and Advanced", false], ["Panel", true]])("the phone's Tools menu in %s", (_mode, panel) => {
  const element = () => createElement(SidebarPhoneBar, { query: "", onQuery: () => {}, onOpened, panel });

  it("holds the controls the app tour points at", async () => {
    await draw(element());
    expect(document.querySelector('[data-tour="tools"]')?.getAttribute("aria-label")).toBe("Tools");
    await openTools();
    for (const anchor of ["nav-automations", "nav-estates", "nav-apps"]) expect(document.querySelectorAll(`[data-tour="${anchor}"]`), anchor).toHaveLength(1);
  });

  it("opens the Board", async () => {
    await draw(element());
    await openTools();
    await act(async () => menuBoard()!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showBoard" });
    expect(onOpened).toHaveBeenCalledOnce();
  });

  it("has no Board for a member of a desktop app its owner shares", async () => {
    fixture.member = true;
    await draw(element());
    await openTools();
    expect(document.querySelector('[data-menu-key="automations"]')).not.toBeNull();
    expect(menuBoard()).toBeNull();
  });
});

describe("the tour's last card", () => {
  const phone = (matches: boolean) => vi.spyOn(window, "matchMedia").mockImplementation((media) => ({
    matches, media, addEventListener: () => {}, removeEventListener: () => {},
  }) as unknown as MediaQueryList);
  afterEach(() => vi.restoreAllMocks());

  it("names the Board on a phone only, and not for a member of a shared desktop app", async () => {
    phone(true);
    await draw(createElement(BoardOnPhone));
    expect(host.textContent).toContain("tap Board");
    fixture.member = true;
    await draw(createElement(BoardOnPhone));
    expect(host.textContent).toBe("");
  });

  it("stays as it was in a wide window", async () => {
    phone(false);
    await draw(createElement(BoardOnPhone));
    expect(host.textContent).toBe("");
  });
});
