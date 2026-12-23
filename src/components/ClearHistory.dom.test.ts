// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ answer: (_path: string, _init?: RequestInit): unknown => null, sent: [] as Array<{ path: string; body?: unknown }> }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: async (path: string, init?: RequestInit) => {
    fixture.sent.push({ path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const answer = fixture.answer(path, init);
    if (answer instanceof Error) throw answer;
    return answer;
  },
}));
const { ClearBotButton, ClearHistoryButton } = await import("./ClearHistory");

const MB = 1024 * 1024;
let host: HTMLDivElement, root: Root, cleared: number;
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
const button = (text: string) => [...dialog()!.querySelectorAll("button")].find((one) => one.textContent === text)!;
const openFor = async (bot: { id: string; name: string } | null) => {
  flushSync(() => root.render(createElement(ClearHistoryButton, { bot, onCleared: () => { cleared++; } })));
  host.querySelector<HTMLButtonElement>("[data-clear-history]")!.click();
  await settle();
};

beforeEach(() => {
  setLocale("en");
  fixture.sent = [];
  cleared = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

it("shows the space to be freed before anything goes, then what was freed", async () => {
  fixture.answer = (path) => path.endsWith("/clear") ? { cleared: 3, running: 1, filesLeft: 0, pending: 0, freedBytes: 12 * MB } : { threads: 3, running: 1, bytes: 12 * MB, before: 77 };
  await openFor({ id: "scout", name: "Scout" });
  expect(dialog()!.textContent).toContain("Clear Scout's chat history?");
  expect(dialog()!.querySelector("[data-clear-history-preview]")!.textContent).toBe("3 conversations, 12 MB to free. 1 running conversation stays.");
  expect(fixture.sent).toEqual([{ path: "/api/storage/history?bot=scout" }]);
  button("Clear for good").click();
  await settle();
  expect(fixture.sent[1]).toEqual({ path: "/api/storage/history/clear", body: { bot: "scout", before: 77 } });
  expect(dialog()).toBeNull();
  expect(host.querySelector("[role=status]")!.textContent).toBe("3 conversations cleared, 12 MB freed. 1 running conversation stays.");
  expect(cleared).toBe(1);
});

it("asks again for another age, for every bot, and offers no clear when nothing matches", async () => {
  fixture.answer = (path) => ({ threads: path.includes("days=30") ? 0 : 2, running: 0, bytes: 0, before: 5 });
  await openFor(null);
  expect(button("Clear for good").disabled).toBe(false);
  const select = dialog()!.querySelector("select")!;
  select.value = "30";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  expect(fixture.sent.map((one) => one.path)).toEqual(["/api/storage/history?", "/api/storage/history?days=30"]);
  expect(dialog()!.textContent).toContain("No conversation to clear.");
  expect(button("Clear for good").disabled).toBe(true);
});

it("stays open with the server's reason when the clear fails, and says when files stayed", async () => {
  let fail = true;
  fixture.answer = (path) => !path.endsWith("/clear") ? { threads: 1, running: 0, bytes: 10, before: 5 } : fail ? new Error("Already clearing") : { cleared: 1, running: 0, filesLeft: 1, pending: 0, freedBytes: 0 };
  await openFor(null);
  button("Clear for good").click();
  await settle();
  expect(dialog()!.querySelector("[role=alert]")!.textContent).toBe("Already clearing");
  expect(cleared).toBe(0);
  fail = false;
  button("Clear for good").click();
  await settle();
  expect(host.querySelector("[role=alert]")!.textContent).toBe("1 conversation cleared, 0 B freed. Some files of 1 conversation could not be removed.");
});

const type = (value: string) => {
  const field = dialog()!.querySelector<HTMLInputElement>("[data-clear-bot-name]")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  flushSync(() => field.dispatchEvent(new Event("input", { bubbles: true })));
};

it("clears everything of a bot only once its name is typed, and says what happened to its memory", async () => {
  let memory = "kept";
  fixture.answer = (path) => path.endsWith("/clear") ? { cleared: 1, running: 0, filesLeft: 0, pending: 0, freedBytes: MB, memory } : { threads: 1, running: 0, bytes: MB, before: 77 };
  flushSync(() => root.render(createElement(ClearBotButton, { bot: { id: "scout", name: "Scout" }, onCleared: () => { cleared++; } })));
  for (const [state, role, text] of [["kept", "alert", "so its memory and skills stay"], ["partly", "alert", "could not be removed"], ["cleared", "status", "Memory and skills cleared. 1 conversation cleared, 1 MB freed."]] as const) {
    memory = state;
    fixture.sent = [];
    host.querySelector<HTMLButtonElement>("[data-clear-bot]")!.click();
    await settle();
    expect(dialog()!.textContent).toContain("Clear everything for Scout?");
    expect(button("Clear everything").disabled).toBe(true);
    type("scout");
    expect(button("Clear everything").disabled).toBe(true);
    type("Scout");
    button("Clear everything").click();
    await settle();
    expect(fixture.sent).toEqual([{ path: "/api/storage/bot?bot=scout" }, { path: "/api/storage/bot/clear", body: { bot: "scout", before: 77, name: "Scout" } }]);
    expect(host.querySelector(`[role=${role}]`)!.textContent).toContain(text);
  }
  expect(cleared).toBe(3);
});
