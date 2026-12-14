// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePaletteFacts } from "./palette-facts";
import { goToItems } from "./palette-places";

const session = vi.hoisted(() => ({ access: null as boolean | null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => session.access }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { activeView: "board", config: {}, instances: [], bots: [], groups: [] } }) }));
vi.mock("@/state/team-people", () => ({ useTeamPeople: () => null }));
vi.mock("@/state/inbox", () => ({ useInboxSupport: () => "no", openInbox: vi.fn() }));
vi.mock("@/state/workflows", () => ({ useWorkflowsUnavailable: () => false }));
vi.mock("@/components/settings/settings-place", () => ({ useSettingsPlace: () => ({ name: "This computer" }) }));
vi.mock("@/components/CloudUsageMeter", () => ({ useSettingsUsage: () => ({ usage: null }) }));
vi.mock("@/components/PlacesTogetherSwitch", () => ({ canSwitchPlacesTogether: () => false }));
vi.mock("@/lib/share-computer", () => ({ useShareComputer: () => ({ share: null }) }));

function PaletteRows() {
  const facts = usePaletteFacts();
  return goToItems(facts).map((item) => item.id).join("\n");
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  session.access = null;
  vi.stubGlobal("ogb", {});
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  vi.unstubAllGlobals();
});

function rows() {
  flushSync(() => root.render(createElement(PaletteRows)));
  return host.textContent?.split("\n") ?? [];
}

it("updates non-team results when a pending administrator check returns a denial", () => {
  const restricted = ["setting:page:ai", "setting:providers", "setting:spending", "setting:page:transfer", "setting:backup-export", "setting:desktop-kinds", "setting:private-desktop"];
  expect(rows()).toEqual(expect.arrayContaining(restricted));
  session.access = false;
  const denied = rows();
  expect(denied).toContain("setting:theme");
  for (const id of restricted) expect(denied).not.toContain(id);
  session.access = true;
  expect(rows()).toEqual(expect.arrayContaining(restricted));
});

it("updates the text size result when desktop support changes", () => {
  expect(rows()).not.toContain("setting:text-size");
  vi.stubGlobal("ogb", { textSize: {} });
  expect(rows()).toContain("setting:text-size");
  vi.stubGlobal("ogb", {});
  expect(rows()).not.toContain("setting:text-size");
});

it("lists the talk shortcut only when the desktop reports that it is available", async () => {
  const state = vi.fn(async () => ({ available: true }));
  vi.stubGlobal("ogb", { platform: "linux", companion: {}, talkShortcut: { state } });
  expect(rows()).not.toContain("setting:talk");
  expect(state).not.toHaveBeenCalled();
  vi.stubGlobal("ogb", { platform: "darwin", companion: {}, talkShortcut: { state } });
  expect(rows()).not.toContain("setting:talk");
  await vi.waitFor(() => expect(host.textContent?.split("\n")).toContain("setting:talk"));
  vi.stubGlobal("ogb", { platform: "darwin", companion: {}, talkShortcut: { state: async () => ({ available: false }) } });
  expect(rows()).not.toContain("setting:talk");
  await new Promise(requestAnimationFrame);
  expect(rows()).not.toContain("setting:talk");
});
