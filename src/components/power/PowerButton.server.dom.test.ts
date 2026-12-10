// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  restart: null as unknown,
  update: null as unknown,
  dispatch: vi.fn(),
}));
vi.mock("@/state/api", () => {
  class ApiError extends Error {
    constructor(message: string, readonly status: number, readonly body?: unknown) {
      super(message);
    }
  }
  return {
    ApiError,
    api: async (path: string) => {
      const answer = path === "/api/server/restart" ? fixture.restart : fixture.update;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
});
vi.mock("@/state/store", () => ({ api: vi.fn(), useStore: () => ({ state: { config: { pausedByPerson: { bots: [], departments: [] } }, bots: [], groups: [] }, dispatch: fixture.dispatch }) }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/updater", () => ({ useUpdaterState: () => null }));

import { resetPowerForTest } from "@/lib/power";
import { PowerButton } from "./PowerButton";

let container: HTMLDivElement, root: Root;
const button = () => container.querySelector<HTMLButtonElement>("[data-power-button]");
const item = (kind: string) => document.querySelector<HTMLButtonElement>(`[data-power-action="${kind}"]`);
const kinds = () => [...document.querySelectorAll("[role=menuitem]")].map((n) => n.getAttribute("data-power-action"));
const mount = async () => {
  await act(async () => root.render(createElement(PowerButton)));
  await act(async () => { await Promise.resolve(); });
};
const open = async () => { await act(async () => button()!.click()); };
const refused = () => Object.assign(new Error("This session lacks the admin scope"), { status: 403 });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  resetPowerForTest();
  fixture.dispatch.mockClear();
  fixture.restart = { offered: true, startedAt: 1 };
  fixture.update = { mode: "button", current: "1.0.0", available: false, activeTurns: 0 };
  delete (window as unknown as { ogb?: unknown }).ogb;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetPowerForTest();
  vi.unstubAllGlobals();
});

describe("the power button on a server's page", () => {
  it("offers Restart and Pause to an admin", async () => {
    await mount();
    expect(button()).not.toBeNull();
    await open();
    expect(kinds()).toEqual(["restart", "pause"]);
  });

  it("adds Update when the server has one", async () => {
    fixture.update = { mode: "button", current: "1.0.0", latest: "1.1.0", available: true, activeTurns: 0 };
    await mount();
    expect(container.querySelector("[data-power-update]")).not.toBeNull();
    await open();
    expect(kinds()).toEqual(["restart", "update", "pause"]);
  });

  it("is absent when the server does not offer a restart", async () => {
    fixture.restart = { offered: false, startedAt: 1 };
    await mount();
    expect(button()).toBeNull();
  });

  it("opens Settings from Update when the person must run a command", async () => {
    fixture.update = { mode: "command", current: "1.0.0", latest: "1.1.0", available: true, command: "x", activeTurns: 0 };
    await mount();
    await open();
    await act(async () => item("update")!.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "overview" });
  });

  it("keeps Shut down on this computer's page", async () => {
    (window as unknown as { ogb: unknown }).ogb = { relaunch: vi.fn(), quit: vi.fn(), updater: { install: vi.fn() } };
    await mount();
    await open();
    expect(kinds()).toEqual(["shutdown", "restart", "pause"]);
  });

  it("is absent, and stays so, when the session lacks the admin scope", async () => {
    fixture.restart = refused();
    await mount();
    expect(button()).toBeNull();
  });
});
