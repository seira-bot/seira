// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { WHATSAPP_CHATS_FIXTURE, whatsappMessagesFixture } from "@/lib/whatsapp-chats-fixture";
import { WHATSAPP_NUMBERS_FIXTURE, type WhatsAppNumbersControls } from "@/lib/whatsapp-numbers-fixture";

const { WhatsAppNumbersPage } = await import("./WhatsAppNumbersPage");

let host: HTMLDivElement;
let root: Root;
const body = () => document.body;
const text = () => body().textContent ?? "";
const buttonWith = (label: string) => [...body().querySelectorAll<HTMLElement>("button, [role=menuitem]")].find((node) => node.textContent === label || node.getAttribute("aria-label") === label);

const tab = (label: string) => [...body().querySelectorAll<HTMLElement>("[role=tab]")].find((node) => node.textContent === label);
const chatRow = (id: string) => body().querySelector<HTMLElement>(`[data-whatsapp-chat="${id}"]`);
const chip = (label: string) => [...body().querySelectorAll<HTMLElement>("[aria-pressed]")].find((node) => node.textContent === label);
const rows = () => [...body().querySelectorAll<HTMLElement>("[data-whatsapp-chat]")].map((node) => node.dataset.whatsappChat);
async function openNumber(index: number) {
  await click([...body().querySelectorAll("li button")][index]);
}

const controls = (over: Partial<WhatsAppNumbersControls> = {}): WhatsAppNumbersControls => ({
  numbers: WHATSAPP_NUMBERS_FIXTURE,
  removed: null,
  chats: WHATSAPP_CHATS_FIXTURE,
  messages: whatsappMessagesFixture,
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
const click = async (node: Element | null | undefined) => { await act(async () => { (node as HTMLElement).click(); }); };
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
    await click(tab("Who handles it"));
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
    await click(tab("Who handles it"));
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

describe("the Chats tab of a number", () => {
  it("opens on Chats and keeps Who handles it one tab away", async () => {
    await show(controls());
    await openNumber(0);
    expect(tab("Chats")?.getAttribute("aria-selected")).toBe("true");
    expect(tab("Who handles it")?.getAttribute("aria-selected")).toBe("false");
    expect(text()).toContain("Ines");
    expect(text()).not.toContain("Daily limit for new chats");
    await click(tab("Who handles it"));
    expect(text()).toContain("Daily limit for new chats");
    expect(body().querySelector("[data-whatsapp-chats]")).toBeNull();
    await click(tab("Chats"));
    expect(text()).toContain("Ines");
  });

  it("moves between the tabs with the arrow keys", async () => {
    await show(controls());
    await openNumber(0);
    const first = tab("Chats")!;
    await act(async () => { first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
    expect(tab("Who handles it")?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Who handles it"));
  });

  it("lists only the chats of the open number, newest first", async () => {
    await show(controls());
    await openNumber(1);
    expect(rows()).toEqual(["c8", "c9"]);
    expect(text()).not.toContain("Ines");
  });

  it("shows who handles a chat, a lock for a private chat and the unread count", async () => {
    await show(controls());
    await openNumber(0);
    expect(chatRow("c1")?.querySelector("[role=img]")?.getAttribute("aria-label")).toBe("Handled by Customer service");
    expect(chatRow("c1")?.querySelector("[aria-label='2 unread']")).not.toBeNull();
    expect(chatRow("c3")?.querySelector("[aria-label='Kept private']")).not.toBeNull();
    expect(chatRow("c2")?.querySelector("[aria-label='Kept private']")).toBeNull();
  });

  it("filters with the chips and says so when a chip has no chat", async () => {
    await show(controls());
    await openNumber(0);
    await click(chip("Waiting for you"));
    expect(chip("Waiting for you")?.getAttribute("aria-pressed")).toBe("true");
    expect(rows()).toEqual(["c1"]);
    await click(chip("Groups"));
    expect(rows()).toEqual(["c4"]);
    await click(chip("Channels"));
    expect(rows()).toEqual(["c7"]);
    await click(chip("All"));
    expect(rows()).toContain("c2");
  });

  it("says one line when a number has no chat", async () => {
    await show(controls());
    await openNumber(3);
    expect(text()).toContain("No chats yet.");
  });

  it("says one line when a chip has no chat", async () => {
    await show(controls({ chats: WHATSAPP_CHATS_FIXTURE.filter((chat) => chat.id === "c2") }));
    await openNumber(0);
    await click(chip("Waiting for you"));
    expect(text()).toContain("Nothing is waiting for you.");
    await click(chip("Groups"));
    expect(text()).toContain("No groups yet.");
    await click(chip("Channels"));
    expect(text()).toContain("No channels yet.");
  });

  it("folds the groups of a community into a folder that opens and closes", async () => {
    await show(controls());
    await openNumber(0);
    const folder = () => body().querySelector<HTMLElement>("[data-whatsapp-folder='Market square']")!;
    expect(folder().getAttribute("aria-expanded")).toBe("false");
    expect(folder().textContent).toContain("Chats: 2");
    expect(folder().textContent).toContain("Waiting for you");
    expect(chatRow("c5")).toBeNull();
    await click(folder());
    expect(folder().getAttribute("aria-expanded")).toBe("true");
    expect(chatRow("c5")).not.toBeNull();
    expect(chatRow("c6")).not.toBeNull();
    await click(folder());
    expect(chatRow("c5")).toBeNull();
  });

  it("reads a chat with sender names, a mention, and the deleted, view-once and missed call stubs", async () => {
    await show(controls());
    await openNumber(0);
    await click(chatRow("c4"));
    const view = body().querySelector("[data-whatsapp-chat-view=c4]")!;
    expect(view).not.toBeNull();
    expect(view.textContent).toContain("Tomas");
    expect(view.textContent).toContain("Amira");
    expect([...view.querySelectorAll("strong")].map((node) => node.textContent)).toEqual(["@Rhea"]);
    expect(view.textContent).toContain("This message was deleted");
    expect(view.textContent).toContain("View-once message");
    expect(view.textContent).toContain("Sure. I sent it to Tomas and Amira.");
    await click(buttonWith("Back to chats"));
    await click(chatRow("c2"));
    expect(body().querySelector("[data-whatsapp-chat-view=c2]")?.textContent).toContain("Missed voice call");
  });

  it("says one line for a chat without messages", async () => {
    await show(controls());
    await openNumber(0);
    await click(chatRow("c3"));
    expect(text()).toContain("No messages yet.");
  });

  it("moves focus into a chat and back to its row, and keeps the chip", async () => {
    await show(controls());
    await openNumber(0);
    await click(chip("Waiting for you"));
    await click(chatRow("c1"));
    expect(document.activeElement).toBe(buttonWith("Back to chats"));
    await click(buttonWith("Back to chats"));
    expect(document.activeElement).toBe(chatRow("c1"));
    expect(chip("Waiting for you")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("never names the engine, a process, a port, a session or an internal id", async () => {
    await show(controls());
    const seen: string[] = [];
    for (let index = 0; index < WHATSAPP_NUMBERS_FIXTURE.length; index += 1) {
      await openNumber(index);
      for (const label of ["All", "Waiting for you", "Groups", "Channels"]) {
        await click(chip(label));
        seen.push(text());
      }
      for (const id of rows()) {
        await click(chatRow(id!));
        seen.push(text());
        await click(buttonWith("Back to chats"));
      }
      await click(buttonWith("Back to numbers"));
    }
    expect(seen.join(" ")).not.toMatch(/\b(engine|sidecar|binary|session|jid|device id|server|port|process)\b/i);
  });
});
