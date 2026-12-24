// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { useWhatsAppChatsFixture, WHATSAPP_CHATS_AT_REST, WHATSAPP_CHATS_FIXTURE, whatsappMessagesFixture } from "@/lib/whatsapp-chats-fixture";
import { WHATSAPP_NUMBERS_FIXTURE } from "@/lib/whatsapp-numbers-fixture";
import { APP_FEATURES } from "../../shared/app-features";
import type { WhatsAppPageControls } from "./WhatsAppNumbersPage";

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

const NO_ACTIONS = { letBotsAnswer: () => {}, handTo: () => {}, unsend: () => {} };
const controls = (over: Partial<WhatsAppPageControls> = {}): WhatsAppPageControls => ({
  numbers: WHATSAPP_NUMBERS_FIXTURE,
  removed: null,
  problem: null,
  ...WHATSAPP_CHATS_AT_REST,
  chats: WHATSAPP_CHATS_FIXTURE,
  messages: whatsappMessagesFixture,
  actions: NO_ACTIONS,
  botName: (id) => id,
  rename: () => {},
  remove: () => {},
  undoRemove: () => {},
  ...over,
});

async function show(c: WhatsAppPageControls, handlers: { onLink?: (again?: { id: string; name: string }) => void; onClose?: () => void; suspended?: boolean; open?: boolean } = {}) {
  await act(async () => {
    root.render(createElement(WhatsAppNumbersPage, { open: handlers.open ?? true, controls: c, suspended: handlers.suspended ?? false, onLink: handlers.onLink ?? (() => {}), onClose: handlers.onClose ?? (() => {}) }));
  });
}
/** The page with made-up chats that change, so a click shows its result. */
async function showLive() {
  function Live() {
    return createElement(WhatsAppNumbersPage, { open: true, controls: { ...controls(), ...useWhatsAppChatsFixture() }, onLink: () => {}, onClose: () => {} });
  }
  await act(async () => {
    root.render(createElement(Live));
  });
}
const click = async (node: Element | null | undefined) => { await act(async () => { (node as HTMLElement).click(); }); };
/** A key pressed where focus is, which is where a person presses it. */
const pressHere = async (key: string) => { await act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); }); };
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
  vi.unstubAllGlobals();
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

  it("AC-28: offers Rename… and Remove number in the menu, and Link again only for a signed out number", async () => {
    const menu = async (index: number) => {
      await openNumber(index);
      await click(buttonWith("Number options"));
      const items = [...body().querySelectorAll("[role=menuitem]")].map((node) => node.textContent!);
      await click(buttonWith("Back to numbers"));
      return items;
    };
    await show(controls());
    expect(await menu(0)).toEqual(["Rename…", "Remove number"]);
    const signedOut = await menu(3);
    expect(signedOut).toEqual(["Rename…", "Link again", "Remove number"]);
    // What bots tell people about this page.
    const feature = APP_FEATURES.find(({ id }) => id === "whatsapp-numbers")!;
    for (const word of [...signedOut, "Undo", "who handles it", "In groups", "Keep private"]) expect(feature.does).toContain(word);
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
    await openNumber(3);
    expect(text()).toContain("This number is signed out, so bots get no new messages.");
    await click(buttonWith("Link again"));
    await click(buttonWith("Number options"));
    await click([...body().querySelectorAll("[role=menuitem]")].find((node) => node.textContent === "Link again"));
    const { id, name } = WHATSAPP_NUMBERS_FIXTURE[3]!;
    expect(onLink.mock.calls).toEqual([[{ id, name }], [{ id, name }]]);
  });

  it("AC-24: shows each status on the list and on the open number", async () => {
    const statuses = [
      [{ state: "connected" }, "Connected"],
      [{ state: "linking" }, "Linking"],
      [{ state: "reconnecting" }, "Reconnecting"],
      [{ state: "updating" }, "Updating"],
      [{ state: "signed_out" }, "Signed out"],
      [{ state: "connected", phoneOfflineDays: 11, unlinkInDays: 3 }, "Phone offline for 11 days"],
    ] as const;
    for (const [status, words] of statuses) {
      await show(controls({ numbers: [{ ...WHATSAPP_NUMBERS_FIXTURE[0]!, status }] }));
      expect(text(), words).toContain(words);
      await openNumber(0);
      expect(body().querySelector("[data-whatsapp-number]")!.textContent, words).toContain(words);
      expect(text().includes("bots get no new messages"), words).toBe(status.state === "signed_out");
      await click(buttonWith("Back to numbers"));
    }
  });

  it("waits for the first list, and says why there is none", async () => {
    await show(controls({ numbers: null }));
    expect(body().querySelector("[role=status]")).not.toBeNull();
    expect(text()).not.toContain("No numbers linked yet.");
    await show(controls({ numbers: null, problem: { kind: "list" } }));
    expect(body().querySelector("[role=status]")).toBeNull();
    expect(body().querySelector("[role=alert]")?.textContent).toBe("Couldn't show the numbers yet. Trying again…");
  });

  it("says when a number could not be renamed or removed", async () => {
    await show(controls({ problem: { kind: "rename", name: "Sales" } }));
    expect(body().querySelector("[role=alert]")?.textContent).toBe("Couldn't rename Sales. Try again.");
    await show(controls({ problem: { kind: "remove", name: "Sales" } }));
    expect(body().querySelector("[role=alert]")?.textContent).toBe("Couldn't remove Sales. Try again.");
  });

  it("shows the phone number once when it is the name too", async () => {
    await show(controls({ numbers: [{ ...WHATSAPP_NUMBERS_FIXTURE[0]!, name: "+15550100101", phone: "+15550100101" }] }));
    expect(text().split("+15550100101")).toHaveLength(2);
  });

  it("goes back to the list when another window removed the open number", async () => {
    await show(controls());
    await openNumber(0);
    await show(controls({ numbers: WHATSAPP_NUMBERS_FIXTURE.slice(1) }));
    expect(body().querySelector("[data-whatsapp-number]")).toBeNull();
    expect(document.activeElement).toBe(body().querySelector("[data-whatsapp-list]"));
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

  it("moves between the three tabs with the arrow keys, Home and End (AC-28)", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ lines: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    await show(controls());
    await openNumber(0);
    const press = async (node: HTMLElement | undefined, key: string) => {
      await act(async () => { node!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
    };
    await press(tab("Chats"), "ArrowRight");
    expect(tab("Who handles it")?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Who handles it"));
    await press(tab("Who handles it"), "ArrowRight");
    expect(tab("Activity")?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Activity"));
    expect(body().querySelector("[role=tabpanel]")?.getAttribute("aria-labelledby")).toBe(tab("Activity")?.id);
    expect(body().querySelector("[role=tabpanel]")?.textContent).toContain("Nothing yet.");
    await press(tab("Activity"), "ArrowRight");
    expect(document.activeElement).toBe(tab("Chats"));
    await press(tab("Chats"), "ArrowLeft");
    expect(document.activeElement).toBe(tab("Activity"));
    await press(tab("Activity"), "ArrowLeft");
    await press(tab("Who handles it"), "ArrowLeft");
    expect(tab("Chats")?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Chats"));
    await press(tab("Chats"), "End");
    expect(tab("Activity")?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Activity"));
    await press(tab("Activity"), "Home");
    expect(tab("Chats")?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Chats"));
    await press(tab("Chats"), "a");
    expect(tab("Chats")?.getAttribute("aria-selected")).toBe("true");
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
    expect(chatRow("c1")?.querySelector(".sr-only")?.textContent).toBe("2 unread");
    expect(chatRow("c1")?.querySelector("[aria-label='2 unread']")).toBeNull();
    expect(chatRow("c3")?.querySelector("svg[role=img][aria-label='Kept private']")).not.toBeNull();
    expect(chatRow("c2")?.querySelector("[aria-label='Kept private']")).toBeNull();
  });

  it("names one holder for a chat, never a list", async () => {
    await show(controls());
    await openNumber(0);
    expect(chatRow("c4")?.querySelectorAll("[role=img][aria-label^='Handled by']")).toHaveLength(1);
    expect(chatRow("c4")?.querySelector("[role=img][aria-label^='Handled by']")?.getAttribute("aria-label")).toBe("Handled by Customer service");
  });

  it("shows one fixed line in place of the preview for a private chat", async () => {
    await show(controls());
    await openNumber(0);
    expect(chatRow("c3")?.textContent).toContain("Keep private · Bots never open this chat");
    expect(chatRow("c1")?.textContent).toContain("Is my order still on the way?");
    expect(text()).not.toContain("Call me when you can.");
  });

  it("shows no text of any private chat of the third number", async () => {
    await show(controls());
    await openNumber(2);
    for (const id of ["c10", "c11", "c12"]) {
      expect(chatRow(id)?.textContent).toContain("Keep private · Bots never open this chat");
    }
    expect(text()).not.toContain("Dinner at seven?");
    expect(text()).not.toContain("Happy birthday");
    expect(text()).not.toContain("See the photos");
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
    const folder = () => body().querySelector<HTMLElement>("[data-whatsapp-folder=k1]")!;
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
    await click(chatRow("c7"));
    expect(text()).toContain("No messages yet.");
  });

  it("opens a private chat without asking for its messages and says Seira does not save them", async () => {
    const messages = vi.fn(whatsappMessagesFixture);
    await show(controls({ messages }));
    await openNumber(0);
    await click(chatRow("c3"));
    const view = body().querySelector("[data-whatsapp-chat-view=c3]")!;
    expect(view).not.toBeNull();
    expect(view.textContent).toContain("Seira does not save the messages of this chat.");
    expect(view.textContent).not.toContain("No messages yet.");
    expect(view.querySelector("ul")).toBeNull();
    expect(messages.mock.calls.map(([id]) => id)).not.toContain("c3");
    await click(buttonWith("Back to chats"));
    await click(chatRow("c1"));
    expect(messages).toHaveBeenCalledWith("c1");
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

describe("a chat where the person wrote from the phone", () => {
  it("says bots are quiet and offers Let bots answer now and Hand to…", async () => {
    await show(controls());
    await openNumber(0);
    await click(chatRow("c2"));
    const banner = body().querySelector("[data-whatsapp-quiet]")!;
    expect(banner.textContent).toContain("You wrote from your phone. Bots stay quiet in this chat until");
    expect(buttonWith("Let bots answer now")).toBeDefined();
    expect(buttonWith("Hand to…")).toBeDefined();
  });

  it("shows no banner in a chat that is not quiet, nor in a private chat", async () => {
    await show(controls());
    await openNumber(0);
    await click(chatRow("c1"));
    expect(body().querySelector("[data-whatsapp-quiet]")).toBeNull();
    await click(buttonWith("Back to chats"));
    await click(chatRow("c3"));
    expect(body().querySelector("[data-whatsapp-quiet]")).toBeNull();
  });

  it("shows no banner once the quiet period is over", async () => {
    const ended = WHATSAPP_CHATS_FIXTURE.map((chat) => (chat.id === "c2" && !chat.private ? { ...chat, quietUntil: Date.now() - 1000 } : chat));
    await show(controls({ chats: ended }));
    await openNumber(0);
    await click(chatRow("c2"));
    expect(body().querySelector("[data-whatsapp-quiet]")).toBeNull();
  });

  it("ends the quiet period at once with Let bots answer now and keeps focus in the chat", async () => {
    await showLive();
    await openNumber(0);
    await click(chatRow("c2"));
    await click(buttonWith("Let bots answer now"));
    expect(body().querySelector("[data-whatsapp-quiet]")).toBeNull();
    expect(document.activeElement).toBe(buttonWith("Back to chats"));
  });

  it("asks the controls to end the quiet period for this chat only", async () => {
    const letBotsAnswer = vi.fn();
    await show(controls({ actions: { ...NO_ACTIONS, letBotsAnswer } }));
    await openNumber(0);
    await click(chatRow("c2"));
    await click(buttonWith("Let bots answer now"));
    expect(letBotsAnswer).toHaveBeenCalledWith("c2");
  });

  it("hands the chat to another holder that answers, never to the one that has it or one that only reads", async () => {
    await showLive();
    await openNumber(0);
    await click(chatRow("c2"));
    expect(text()).toContain("Handled by Rhea");
    await click(buttonWith("Hand to…"));
    const group = body().querySelector("[aria-label='Hand this chat to']")!;
    expect([...group.querySelectorAll("button")].map((node) => node.textContent)).toEqual(["Customer service"]);
    await click(buttonWith("Customer service"));
    expect(body().querySelector("[aria-label='Hand this chat to']")).toBeNull();
    expect(text()).toContain("Handled by Customer service");
    expect(document.activeElement).toBe(buttonWith("Hand to…"));
    await click(buttonWith("Hand to…"));
    expect([...body().querySelectorAll("[aria-label='Hand this chat to'] button")].map((node) => node.textContent)).toEqual(["Rhea"]);
  });

  it("closes only the Hand to list on Escape", async () => {
    const onClose = vi.fn();
    await show(controls(), { onClose });
    await openNumber(0);
    await click(chatRow("c2"));
    await click(buttonWith("Hand to…"));
    expect(document.activeElement).toBe(buttonWith("Customer service"));
    await pressHere("Escape");
    expect(body().querySelector("[aria-label='Hand this chat to']")).toBeNull();
    expect(document.activeElement).toBe(buttonWith("Hand to…"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("hides Hand to… when no other holder answers the number", async () => {
    await show(controls());
    await openNumber(1);
    await click(chatRow("c8"));
    expect(body().querySelector("[data-whatsapp-quiet]")).toBeNull();
    const quiet = WHATSAPP_CHATS_FIXTURE.map((chat) => (chat.id === "c8" && !chat.private ? { ...chat, quietUntil: Date.now() + 60_000 } : chat));
    await show(controls({ chats: quiet }));
    expect(buttonWith("Let bots answer now")).toBeDefined();
    expect(buttonWith("Hand to…")).toBeUndefined();
  });
});

describe("unsending a bot message", () => {
  const unsendButton = (view: Element) => [...view.querySelectorAll<HTMLElement>("button")].filter((node) => node.textContent === "Unsend");

  it("offers Unsend on the messages of a bot only", async () => {
    await show(controls());
    await openNumber(0);
    await click(chatRow("c4"));
    const view = body().querySelector("[data-whatsapp-chat-view=c4]")!;
    expect(unsendButton(view)).toHaveLength(1);
    await click(buttonWith("Back to chats"));
    await click(chatRow("c1"));
    expect(unsendButton(body().querySelector("[data-whatsapp-chat-view=c1]")!)).toHaveLength(1);
  });

  it("asks first and keeps the message when the person cancels", async () => {
    const unsend = vi.fn();
    await show(controls({ actions: { ...NO_ACTIONS, unsend } }));
    await openNumber(0);
    await click(chatRow("c4"));
    await click(unsendButton(body())[0]);
    expect(text()).toContain("Unsend this message for everyone?");
    expect(unsend).not.toHaveBeenCalled();
    await click(buttonWith("Cancel"));
    expect(text()).not.toContain("Unsend this message for everyone?");
    expect(text()).toContain("Sure. I sent it to Tomas and Amira.");
    expect(unsend).not.toHaveBeenCalled();
  });

  it("unsends for everyone after the person confirms and leaves a deleted stub", async () => {
    await showLive();
    await openNumber(0);
    await click(chatRow("c4"));
    await click(unsendButton(body())[0]);
    const confirm = unsendButton(body().querySelector("[role=group]")!)[0];
    expect(document.activeElement).toBe(confirm);
    await click(confirm);
    expect(text()).not.toContain("Sure. I sent it to Tomas and Amira.");
    expect(text()).toContain("This message was deleted");
    expect(unsendButton(body())).toHaveLength(0);
  });

  it("offers no Unsend on a message that WhatsApp no longer lets the person unsend", async () => {
    const old = (chatId: string) => whatsappMessagesFixture(chatId).map((message) => ({ ...message, at: Date.now() - 3 * 24 * 60 * 60 * 1000 }));
    await show(controls({ messages: old }));
    await openNumber(0);
    await click(chatRow("c4"));
    expect(unsendButton(body())).toHaveLength(0);
  });

  it("closes only the question on Escape", async () => {
    const onClose = vi.fn();
    await show(controls(), { onClose });
    await openNumber(0);
    await click(chatRow("c4"));
    await click(unsendButton(body())[0]);
    await pressHere("Escape");
    expect(text()).not.toContain("Unsend this message for everyone?");
    expect(onClose).not.toHaveBeenCalled();
  });
});
