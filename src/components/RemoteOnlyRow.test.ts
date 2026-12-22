// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { RemoteOnlyRow } from "./RemoteOnlyRow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;
let saved: { on: boolean; available: boolean };
const set = vi.fn(async (on: boolean) => { saved = { ...saved, on }; return saved; });

beforeEach(() => {
  setLocale("en");
  saved = { on: false, available: true };
  set.mockClear();
  Object.assign(window, { ogb: { remoteOnly: { state: async () => saved, set } } });
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); delete (window as { ogb?: unknown }).ogb; });

async function mount() {
  root = createRoot(host);
  await act(async () => root!.render(createElement(RemoteOnlyRow)));
  await act(async () => { await Promise.resolve(); });
}
const toggle = () => host.querySelector<HTMLButtonElement>('[aria-label="Use this app only for my servers"]');

describe("Settings' switch for using this app only for its servers", () => {
  it("is off by default and turns on from a click", async () => {
    await mount();
    expect(host.textContent).toContain("Hides This computer from your places.");
    expect(host.textContent).toContain("The next time the app opens, its server doesn't start here.");
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    await act(async () => { toggle()!.click(); await Promise.resolve(); });
    expect(set).toHaveBeenCalledWith(true);
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
  });

  it("stays off, and says why, until a server is saved", async () => {
    saved = { on: false, available: false };
    await mount();
    expect(toggle()?.disabled).toBe(true);
    expect(host.textContent).toContain("Connect to a server first.");
    await act(async () => { toggle()!.click(); await Promise.resolve(); });
    expect(set).not.toHaveBeenCalled();
  });

  it("can always be turned off, even after the last saved server is gone", async () => {
    saved = { on: true, available: false };
    await mount();
    expect(toggle()?.disabled).toBe(false);
    await act(async () => { toggle()!.click(); await Promise.resolve(); });
    expect(set).toHaveBeenCalledWith(false);
  });

  it("is absent on an app without the bridge", async () => {
    delete (window as { ogb?: unknown }).ogb;
    await mount();
    expect(host.textContent).toBe("");
  });
});
