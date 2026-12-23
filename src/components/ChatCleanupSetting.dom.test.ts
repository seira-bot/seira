// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { ChatCleanupSetting } from "./ChatCleanupSetting";

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), days: undefined as number | undefined }));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: { threads: { maxConcurrentPerBot: 3, ...(fixture.days ? { cleanupDays: fixture.days } : {}) } } }, dispatch: fixture.dispatch }),
}));

let host: HTMLDivElement, root: Root;
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
const button = (text: string) => [...dialog()!.querySelectorAll("button")].find((one) => one.textContent === text)!;
const choose = async (value: string) => {
  const select = host.querySelector<HTMLSelectElement>("[data-chat-cleanup]")!;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
};
const render = () => flushSync(() => root.render(createElement(ChatCleanupSetting)));
const saves = () => fixture.api.mock.calls.filter(([path]) => path === "/api/config").map(([, init]) => JSON.parse(String(init.body)));

beforeEach(() => {
  vi.clearAllMocks();
  fixture.days = undefined;
  fixture.api.mockImplementation(async (path: string) => (path === "/api/config" ? { saved: true } : { threads: 4, running: 0, bytes: 1024 * 1024, before: 1 }));
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

it("is off, and turns on only after the person saw what goes at once", async () => {
  render();
  expect(host.querySelector<HTMLSelectElement>("[data-chat-cleanup]")!.value).toBe("");
  await choose("90");
  expect(fixture.api.mock.calls).toEqual([["/api/storage/cleanup?days=90"]]);
  expect(dialog()!.textContent).toContain("4 conversations, 1 MB to free.");
  button("Cancel").click();
  await settle();
  expect(dialog()).toBeNull();
  expect(saves()).toEqual([]);
  await choose("90");
  button("Turn on").click();
  await settle();
  expect(saves()).toEqual([{ threads: { cleanupDays: 90 } }]);
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { saved: true } });
});

it("asks again for a shorter age, and turns off or waits longer without asking", async () => {
  fixture.days = 90;
  render();
  await choose("30");
  expect(dialog()).not.toBeNull();
  button("Cancel").click();
  await settle();
  await choose("365");
  await choose("");
  expect(dialog()).toBeNull();
  expect(saves()).toEqual([{ threads: { cleanupDays: 365 } }, { threads: { cleanupDays: null } }]);
});

it("shows why a save failed", async () => {
  fixture.days = 90;
  fixture.api.mockRejectedValue(new Error("Not allowed"));
  render();
  await choose("");
  expect(host.querySelector("[role=alert]")!.textContent).toBe("Not allowed");
});
