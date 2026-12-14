// @vitest-environment happy-dom
import { createElement, type ChangeEvent } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { NavProps } from "./SettingsNav";

const fixture = vi.hoisted(() => ({
  anchor: null as string | null,
  narrow: false,
  section: "overview",
  top: () => true,
  dispatch: vi.fn(),
  switchPlace: vi.fn(),
}));

vi.mock("@/state/store", () => ({
  api: vi.fn(),
  useStore: () => ({ state: { bots: [], selectedId: null, appSettingsSection: fixture.section, appSettingsAnchor: fixture.anchor, config: {} }, dispatch: fixture.dispatch }),
}));
vi.mock("../Layer", () => ({ useIsTopLayer: () => fixture.top }));
vi.mock("@/lib/use-media-query", () => ({ useMediaQuery: (query: string) => query.includes("max-width") && fixture.narrow }));
vi.mock("../LicenseExpiryBanner", () => ({ LicenseExpiryBanner: () => null }));
vi.mock("./pages/SettingsPageBody", () => ({ SettingsPageBody: () => null }));
vi.mock("./SettingsStates", () => ({ SettingsSkeletonCard: () => null, SettingsUnreachable: () => null }));
vi.mock("./inert", () => ({ useSwitchToComputer: () => ({ open: fixture.switchPlace }) }));
vi.mock("./settings-context", () => ({ useSettingsContext: () => ({ client: false, desktop: true }), useSettingsPlace: () => ({ name: "This computer" }) }));
vi.mock("./settings-index", () => ({
  needsAdvanced: () => false,
  pageById: () => ({ id: fixture.section, owner: "app", when: () => true }),
  resolveSettingsTarget: () => ({ page: fixture.section, anchor: fixture.anchor }),
  searchSettings: () => [],
  visiblePages: () => [],
}));
vi.mock("./SettingsNav", () => ({
  AppIcon: () => null,
  SettingsNav: ({ onOpen, onHit, onQuery, query }: NavProps) => createElement("nav", null,
    createElement("input", { "data-settings-search": "", value: query, onChange: (event: ChangeEvent<HTMLInputElement>) => onQuery(event.currentTarget.value) }),
    query && createElement("button", { "data-settings-hit": "page:general", onClick: () => onHit({
      entry: { id: "page:general", page: "general", labelKey: "settings.section.general" },
      elsewhere: false, score: 100,
    }) }),
    createElement("button", { "data-settings-page": "overview", onClick: () => onOpen("overview") }),
    createElement("button", { "data-other": "", onClick: () => onHit({
      entry: { id: "wake-automations", page: "phone", jump: "automations", labelKey: "settings.search.wakeAutomations" },
      elsewhere: true, score: 100,
    }) }),
  ),
  hitLabel: () => "",
  pageLabel: (page: { id: string }) => page.id,
}));

const { SettingsWindow } = await import("./SettingsWindow");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(SettingsWindow)));
  (document.querySelector("[role=dialog]") as HTMLElement).focus();
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  fixture.anchor = null;
  fixture.narrow = false;
  fixture.section = "overview";
  fixture.dispatch.mockReset();
  vi.clearAllMocks();
});

const search = () => host.querySelector<HTMLInputElement>("[data-settings-search]")!;
const press = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  flushSync(() => { window.dispatchEvent(event); });
  return event;
};

const overview = () => host.querySelector<HTMLButtonElement>('[data-settings-page="overview"]')!;
const back = () => host.querySelector<HTMLButtonElement>("[data-settings-back]")!;

function openNarrowPage() {
  fixture.narrow = true;
  flushSync(() => root.render(createElement(SettingsWindow)));
  overview().focus();
  flushSync(() => overview().click());
}

describe("the Settings search shortcut", () => {
  it("focuses the page heading when a focused search result disappears, even on the same page", () => {
    fixture.dispatch.mockImplementation(({ section }: { section: string }) => { fixture.section = section; });
    const pane = host.querySelector<HTMLElement>("[data-settings-scroll]")!;
    for (const from of ["overview", "general"]) {
      expect(fixture.section).toBe(from);
      pane.scrollTop = 200;
      search().focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search(), "General");
      flushSync(() => search().dispatchEvent(new Event("input", { bubbles: true })));
      const result = host.querySelector<HTMLButtonElement>('[data-settings-hit="page:general"]')!;
      result.focus();
      flushSync(() => result.click());
      expect(result.isConnected).toBe(false);
      const heading = host.querySelector("#settings-page-title")!;
      expect(heading.textContent).toBe("general");
      expect(document.activeElement).toBe(heading);
      expect(pane.scrollTop).toBe(0);
    }
  });

  it.each([{ key: "/" }, { key: "f", ctrlKey: true }, { key: "f", metaKey: true }])("opens search from a narrow detail page with %o", (shortcut) => {
    openNarrowPage();
    expect(search()).toBeNull();
    expect(press(shortcut).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(search());
  });

  it("keeps focus inside the sheet on narrow navigation and restores it on Back", () => {
    openNarrowPage();
    expect(document.activeElement).toBe(back());
    flushSync(() => back().click());
    expect(document.activeElement).toBe(overview());
  });

  it("keeps the slash key available while the user types in a narrow page", () => {
    openNarrowPage();
    const input = document.createElement("textarea");
    host.querySelector("[data-settings-page-body]")!.append(input);
    input.focus();
    expect(press({ key: "/" }).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(search()).toBeNull();
  });

  it("switches to the computer for a result there instead of opening the current place's automations", () => {
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-other]")!.click());
    expect(fixture.switchPlace).toHaveBeenCalledOnce();
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("waits for a deferred row and focuses the selected radio on a narrow page", async () => {
    openNarrowPage();
    const block = document.createElement("div");
    block.dataset.settingsBlock = "look";
    block.style.display = "contents";
    host.querySelector("[data-settings-page-body]")!.append(block);
    fixture.anchor = "look";
    flushSync(() => root.render(createElement(SettingsWindow)));
    await new Promise(requestAnimationFrame);
    const row = document.createElement("div");
    row.innerHTML = '<button role="radio" aria-checked="false"></button><button role="radio" aria-checked="true"></button>';
    block.append(row);
    await vi.waitFor(() => expect(document.activeElement).toBe(row.lastElementChild));
    expect(row.hasAttribute("data-settings-highlight")).toBe(true);
  });

  it("focuses the group heading when a result opens a section without a selected radio", async () => {
    const group = document.createElement("section");
    group.dataset.settingsBlock = "notifications";
    group.innerHTML = "<h3>Notifications</h3><button>Manage</button>";
    host.querySelector("[data-settings-page-body]")!.append(group);
    fixture.anchor = "notifications";
    flushSync(() => root.render(createElement(SettingsWindow)));
    await vi.waitFor(() => expect(document.activeElement).toBe(group.firstElementChild));
    expect(group.firstElementChild?.getAttribute("tabindex")).toBe("-1");
  });

  it("reveals a control when a slow Settings page finishes loading", async () => {
    fixture.anchor = "more-ways";
    flushSync(() => root.render(createElement(SettingsWindow)));
    await new Promise(requestAnimationFrame);
    const button = document.createElement("button");
    button.dataset.settingsBlock = "more-ways";
    button.dataset.settingRow = "";
    host.querySelector("[data-settings-page-body]")!.appendChild(button);
    await vi.waitFor(() => expect(document.activeElement).toBe(button));
    expect(button.hasAttribute("data-settings-highlight")).toBe(true);
    search().focus();
    button.append("Updated");
    await new Promise(requestAnimationFrame);
    expect(document.activeElement).toBe(search());
  });

  it("focuses the search field on Ctrl+а, the F key of a Russian layout", () => {
    search().blur();
    const event = press({ key: "а", code: "KeyF", ctrlKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(search());
  });

  it("ignores а without Ctrl, because it types", () => {
    search().blur();
    const event = press({ key: "а", code: "KeyF" });
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(search());
  });

  it("ignores AltGr text typed on the F key", () => {
    search().blur();
    const event = press({ key: "ƒ", code: "KeyF", ctrlKey: true, altKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(search());
  });
});
