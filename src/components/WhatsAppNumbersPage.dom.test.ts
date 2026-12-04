// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { WHATSAPP_NUMBERS_FIXTURE, type WhatsAppNumbersControls } from "@/lib/whatsapp-numbers-fixture";

const { WhatsAppNumbersPage } = await import("./WhatsAppNumbersPage");

let host: HTMLDivElement;
let root: Root;
const body = () => document.body;
const text = () => body().textContent ?? "";
const buttonWith = (label: string) => [...body().querySelectorAll<HTMLElement>("button, [role=menuitem]")].find((node) => node.textContent === label || node.getAttribute("aria-label") === label);

const controls = (over: Partial<WhatsAppNumbersControls> = {}): WhatsAppNumbersControls => ({
  numbers: WHATSAPP_NUMBERS_FIXTURE,
  removed: null,
  rename: () => {},
  remove: () => {},
  undoRemove: () => {},
  ...over,
});

async function show(c: WhatsAppNumbersControls, handlers: { onLink?: () => void; onClose?: () => void; suspended?: boolean; open?: boolean } = {}) {
  await act(async () => {
    root.render(createElement(WhatsAppNumbersPage, { open: handlers.open ?? true, controls: c, suspended: handlers.suspended ?? false, onLink: handlers.onLink ?? (() => {}), onClose: handlers.onClose ?? (() => {}) }));
  });
}
const click = async (node: Element | undefined) => { await act(async () => { (node as HTMLElement).click(); }); };
const press = async (key: string) => { await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); }); };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("the WhatsApp numbers page", () => {
  it("shows nothing while closed", async () => {
    await show(controls(), { open: false });
    expect(body().querySelector("[role=dialog]")).toBeNull();
  });

  it("lists each number with its status and who handles it", async () => {
    await show(controls());
    expect(body().querySelector("#whatsapp-numbers-title")?.textContent).toBe("WhatsApp");
    expect(text()).toContain("Shop support");
    expect(text()).toContain("Customer service, Rhea, Seira");
    expect(text()).toContain("Phone offline for 11 days");
    expect(text()).toContain("Signed out");
  });

  it("shows one line and one action when there are no numbers", async () => {
    const onLink = vi.fn();
    await show(controls({ numbers: [] }), { onLink });
    expect(text()).toContain("No numbers linked yet.");
    await click([...body().querySelectorAll("button")].filter((node) => node.textContent === "Link a number").at(-1));
    expect(onLink).toHaveBeenCalledTimes(1);
  });

  it("opens a number on who handles it, with roles and the three settings", async () => {
    await show(controls());
    await click(buttonWith("Shop support") ?? [...body().querySelectorAll("li button")][0]);
    expect(body().querySelector("[data-whatsapp-number=n1]")).not.toBeNull();
    expect(text()).toContain("Who handles it");
    expect(text()).toContain("Answers chats · All chats · Whoever is free");
    expect(text()).toContain("Answers chats · Chosen chats · 3");
    expect(text()).toContain("Can read · All chats");
    expect(text()).toContain("In groups");
    expect(text()).toContain("Only when mentioned");
    expect(text()).toContain("Keep private");
    expect(text()).toContain("Chats: 1");
    expect(text()).toContain("Daily limit for new chats");
    expect(text()).toContain("30");
  });

  it("goes back to the list", async () => {
    await show(controls());
    await click([...body().querySelectorAll("li button")][0]);
    await click(buttonWith("Back to numbers"));
    expect(body().querySelector("[data-whatsapp-number]")).toBeNull();
    expect(body().querySelector("[data-whatsapp-numbers=list]")).not.toBeNull();
  });

  it("offers Rename…, Link again and Remove number in the menu", async () => {
    await show(controls());
    await click([...body().querySelectorAll("li button")][0]);
    await click(buttonWith("Number options"));
    expect([...body().querySelectorAll("[role=menuitem]")].map((node) => node.textContent)).toEqual(["Rename…", "Link again", "Remove number"]);
  });

  it("renames with the typed name", async () => {
    const rename = vi.fn();
    await show(controls({ rename }));
    await click([...body().querySelectorAll("li button")][1]);
    await click(buttonWith("Number options"));
    await click(buttonWith("Rename…"));
    const input = body().querySelector<HTMLInputElement>("input[aria-label='Number name']")!;
    expect(input.value).toBe("Sales");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Sales team");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(buttonWith("Save"));
    expect(rename).toHaveBeenCalledWith("n2", "Sales team");
  });

  it("Escape cancels a rename before it closes the page", async () => {
    const onClose = vi.fn();
    await show(controls(), { onClose });
    await click([...body().querySelectorAll("li button")][0]);
    await click(buttonWith("Number options"));
    await click(buttonWith("Rename…"));
    const input = body().querySelector<HTMLInputElement>("input[aria-label='Number name']")!;
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(body().querySelector("input[aria-label='Number name']")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("Link again opens the link dialog", async () => {
    const onLink = vi.fn();
    await show(controls(), { onLink });
    await click([...body().querySelectorAll("li button")][3]);
    await click(buttonWith("Number options"));
    await click(buttonWith("Link again"));
    expect(onLink).toHaveBeenCalledTimes(1);
  });

  it("removes the number and goes back to the list", async () => {
    const remove = vi.fn();
    await show(controls({ remove }));
    await click([...body().querySelectorAll("li button")][2]);
    await click(buttonWith("Number options"));
    await click(buttonWith("Remove number"));
    expect(remove).toHaveBeenCalledWith("n3");
    expect(body().querySelector("[data-whatsapp-number]")).toBeNull();
  });

  it("shows Undo after a removal", async () => {
    const undoRemove = vi.fn();
    await show(controls({ removed: WHATSAPP_NUMBERS_FIXTURE[1]!, undoRemove }));
    expect(body().querySelector("[role=status]")?.textContent).toContain("Sales removed");
    await click(buttonWith("Undo"));
    expect(undoRemove).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape and on the close button, but not while the link dialog is on top", async () => {
    const onClose = vi.fn();
    await show(controls(), { onClose, suspended: true });
    await press("Escape");
    expect(onClose).not.toHaveBeenCalled();
    await show(controls(), { onClose, suspended: false });
    await press("Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
    await click(buttonWith("Close"));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("says New chats only for a holder that takes new chats", async () => {
    await show(controls());
    const index = WHATSAPP_NUMBERS_FIXTURE.findIndex((item) => item.holders.some((holder) => holder.scope === "new"));
    expect(index).toBeGreaterThanOrEqual(0);
    await click([...body().querySelectorAll("li button")][index]);
    expect(text()).toContain("Answers chats · New chats only");
    expect(text()).not.toContain("New numbers only");
  });

  it("moves focus to Back when a number opens", async () => {
    await show(controls());
    await click([...body().querySelectorAll("li button")][0]);
    expect(document.activeElement).toBe(buttonWith("Back to numbers"));
  });

  it("returns focus to the same row on Back", async () => {
    await show(controls());
    await click([...body().querySelectorAll("li button")][1]);
    await click(buttonWith("Back to numbers"));
    expect(document.activeElement).toBe(body().querySelector("[data-whatsapp-row=n2]"));
  });

  it("returns focus to the list after Remove number", async () => {
    await show(controls());
    await click([...body().querySelectorAll("li button")][0]);
    await click(buttonWith("Number options"));
    await click(buttonWith("Remove number"));
    expect(document.activeElement).toBe(body().querySelector("[data-whatsapp-list]"));
  });

  it("never names the engine, a process, a port, a session or an internal id", async () => {
    await show(controls({ removed: WHATSAPP_NUMBERS_FIXTURE[1]! }));
    const seen = [text()];
    for (let index = 0; index < WHATSAPP_NUMBERS_FIXTURE.length; index += 1) {
      await click([...body().querySelectorAll("li button")][index]);
      await click(buttonWith("Number options"));
      seen.push(text());
      await click(buttonWith("Back to numbers"));
    }
    expect(seen.join(" ")).not.toMatch(/\b(engine|sidecar|binary|session|jid|device id|server|port|process)\b/i);
  });

  it("keeps Tab inside the page", async () => {
    await show(controls());
    const all = [...body().querySelectorAll<HTMLElement>("button")];
    all.at(-1)!.focus();
    await press("Tab");
    expect(document.activeElement).toBe(all[0]);
  });
});
