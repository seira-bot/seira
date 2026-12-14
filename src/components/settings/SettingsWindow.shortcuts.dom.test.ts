// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/state/store", () => ({
  api: vi.fn(),
  useStore: () => ({ state: { bots: [], selectedId: null, appSettingsSection: "overview", appSettingsAnchor: null, config: {} }, dispatch: vi.fn() }),
}));
vi.mock("../Layer", () => ({ useIsTopLayer: () => () => true }));
vi.mock("../LicenseExpiryBanner", () => ({ LicenseExpiryBanner: () => null }));
vi.mock("./pages/SettingsPageBody", () => ({ SettingsPageBody: () => null }));
vi.mock("./SettingsPageHeader", () => ({ SettingsPageHeader: () => null }));
vi.mock("./SettingsStates", () => ({ SettingsSkeletonCard: () => null, SettingsUnreachable: () => null }));
vi.mock("./inert", () => ({ useSwitchToComputer: () => ({}) }));
vi.mock("./settings-context", () => ({ useSettingsContext: () => ({ client: false, desktop: true }), useSettingsPlace: () => ({ name: "This computer" }) }));
vi.mock("./settings-index", () => ({
  needsAdvanced: () => false,
  pageById: () => ({ id: "overview", owner: "app", when: () => true }),
  resolveSettingsTarget: () => ({ page: "overview", anchor: null }),
  searchSettings: () => [],
  visiblePages: () => [],
}));
vi.mock("./SettingsNav", () => ({
  SettingsNav: () => createElement("input", { "data-settings-search": "" }),
  hitLabel: () => "",
  pageLabel: () => "",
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
});

const search = () => host.querySelector<HTMLInputElement>("[data-settings-search]")!;
const press = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  flushSync(() => { window.dispatchEvent(event); });
  return event;
};

describe("the Settings search shortcut", () => {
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
