import { describe, expect, it } from "vitest";
import {
  openPanelSlots, PANEL_CHAT_MIN, PANEL_PANE_VIEWS, PANEL_PANE_WIDTH, PANEL_THREADS_WIDTH, panelFoldsPlaces, panelPaneTier, slotsToClose,
  type PanelColumns,
} from "./panel-pane";

/** The sidebar's widest rail of avatars. */
const RAIL_WIDTH = 92;

/** What the layout in App draws: pane 1 (or its rail), pane 2, the chat and, docked, pane 4. Below 1024 px the chat
 * is a step of its own, so null. */
function chatWidth(columns: Omit<PanelColumns, "tier">): number | null {
  const tier = panelPaneTier(columns.width);
  if (tier === "step" || tier === "sheet") return null;
  const places = panelFoldsPlaces({ ...columns, tier }) ? RAIL_WIDTH : columns.placesWidth;
  return columns.width - places - columns.threadsWidth - (tier === "dock" && columns.paneOpen ? PANEL_PANE_WIDTH : 0);
}

describe("pane 4's width rules", () => {
  it("docks from 1280 px, lies over the chat from 1024 px, is its own step below and a sheet on a phone", () => {
    expect([1440, 1280, 1279, 1024, 1023, 800, 768, 767, 390].map(panelPaneTier)).toEqual(["dock", "dock", "overlay", "overlay", "step", "step", "step", "sheet", "sheet"]);
  });

  it.each([1280, 1024, 800])("keeps the chat at least 480 px at %i px with every view, or shows the drill-down", (width) => {
    for (const placesWidth of [240, 320, 480]) {
      for (const paneOpen of [false, ...PANEL_PANE_VIEWS.map(() => true)]) {
        const chat = chatWidth({ width, placesWidth, threadsWidth: PANEL_THREADS_WIDTH, paneOpen });
        if (width < 1024) expect(chat).toBeNull();
        else expect(chat).toBeGreaterThanOrEqual(PANEL_CHAT_MIN);
      }
    }
  });

  it("folds pane 1 to its rail below 1280 px, and above it only while the docked pane would squeeze the chat", () => {
    const at = (width: number, paneOpen: boolean, placesWidth = 320) => panelFoldsPlaces({ tier: panelPaneTier(width), width, placesWidth, threadsWidth: PANEL_THREADS_WIDTH, paneOpen });
    expect(at(1100, false)).toBe(true);
    expect(at(1280, false)).toBe(false);
    expect(at(1280, true)).toBe(true);
    expect(at(1440, true)).toBe(false);
    expect(at(1590, true, 480)).toBe(true);
    expect(at(1600, true, 480)).toBe(false);
  });
});

describe("one slot at a time", () => {
  const none = { computer: false, settings: false, room: false, inspector: false, activity: false, files: false, preview: false, inbox: false, notifications: false };

  it("maps today's side panels to the view the spec names", () => {
    expect(openPanelSlots({ ...none, computer: true })).toEqual(["screen"]);
    expect(openPanelSlots({ ...none, preview: true })).toEqual(["files"]);
    expect(openPanelSlots({ ...none, settings: true })).toEqual(["details"]);
    expect(openPanelSlots({ ...none, room: true })).toEqual(["details"]);
    expect(openPanelSlots({ ...none, inspector: true })).toEqual(["log"]);
    expect(openPanelSlots({ ...none, activity: true })).toEqual(["log"]);
    expect(openPanelSlots({ ...none, inbox: true })).toEqual(["inbox"]);
    expect(openPanelSlots({ ...none, notifications: true })).toEqual(["notifications"]);
  });

  it("keeps the slot opened last and closes the rest", () => {
    expect(slotsToClose(["screen"], ["screen", "details"])).toEqual(["screen"]);
    expect(slotsToClose(["details"], ["screen", "details"])).toEqual(["details"]);
    expect(slotsToClose([], ["screen", "log"])).toEqual(["log"]);
    expect(slotsToClose(["screen"], ["screen"])).toEqual([]);
  });
});
