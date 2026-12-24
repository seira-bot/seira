// @vitest-environment happy-dom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { WhatsAppLinkControls } from "@/lib/whatsapp-link";
import { initialLinkSetup } from "../../shared/whatsapp-link-setup";
import type { WhatsAppNumberView } from "../../shared/whatsapp-numbers";

const { WhatsAppLinkDialog } = await import("./WhatsAppLinkDialog");

const BOTS = [{ id: "b1", name: "Kiri" }, { id: "b2", name: "Rhea" }, { id: "b3", name: "Milo" }];
const DEPARTMENTS = [{ id: "d1", name: "Customer service", members: ["Theo", "Kiri"] }, { id: "d2", name: "Finance", members: ["Rhea", "Milo"] }];

let host: HTMLDivElement;
let root: Root;
const body = () => document.body;
const text = () => document.body.textContent ?? "";
const buttons = () => [...document.body.querySelectorAll("button")].map((button) => button.textContent);

const baseLink = (over: Partial<WhatsAppLinkControls> = {}): WhatsAppLinkControls => ({
  method: "qr",
  setMethod: () => {},
  qr: { value: "made-up-qr", secondsLeft: 14 },
  phone: "",
  setPhone: () => {},
  phoneInvalid: false,
  code: null,
  getCode: () => {},
  waiting: false,
  problem: null,
  problemName: undefined,
  linkedAgain: false,
  newQr: () => {},
  stage: "link",
  linkedPhone: "",
  setup: initialLinkSetup("Corner shop", BOTS, DEPARTMENTS),
  bots: BOTS,
  departments: DEPARTMENTS,
  changeSetup: () => {},
  setupReady: true,
  saving: false,
  saveProblem: null,
  finish: async () => null,
  ...over,
});

async function show(link: WhatsAppLinkControls, onClose: () => void = () => {}, open = true, onDone: () => void = () => {}, again?: string) {
  await act(async () => { root.render(createElement(WhatsAppLinkDialog, { open, link, onClose, onDone, ...(again === undefined ? {} : { again }) })); });
}

const linked = { id: "n-linked-1", name: "Corner shop", phone: "+1 555 0100 505", status: { state: "connected" }, holders: [], rules: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 } as const satisfies WhatsAppNumberView;
const whoLink = (over: Partial<WhatsAppLinkControls> = {}) => baseLink({ stage: "who", finish: async () => linked, ...over });
const radios = () => [...body().querySelectorAll<HTMLInputElement>("input[type=radio]")];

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

describe("the Link a number dialog", () => {
  it("shows nothing while closed", async () => {
    await show(baseLink(), () => {}, false);
    expect(body().querySelector("[role=dialog]")).toBeNull();
  });

  it("opens on the QR code with the three phone steps and the countdown", async () => {
    await show(baseLink());
    const dialog = body().querySelector("[role=dialog]");
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(body().querySelector("#whatsapp-link-title")?.textContent).toBe("Link a number");
    expect(body().querySelector("[aria-label='QR code to scan'] svg")).not.toBeNull();
    expect(text()).toContain("New code in 14 s");
    expect(text()).toContain("In WhatsApp, tap Linked devices, then Link a device.");
    const pressed = [...body().querySelectorAll("[aria-pressed=true]")].map((node) => node.textContent);
    expect(pressed).toEqual(["Scan a QR code"]);
  });

  it("moves the focus into the dialog and closes on Escape and on Cancel", async () => {
    const onClose = vi.fn();
    await show(baseLink(), onClose);
    expect(body().querySelector("[role=dialog]")?.contains(document.activeElement)).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    [...body().querySelectorAll("button")].find((button) => button.textContent === "Cancel")?.click();
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("keeps Tab inside the dialog", async () => {
    await show(baseLink());
    const controls = [...body().querySelectorAll<HTMLElement>("[role=dialog] button")];
    controls[controls.length - 1]?.focus();
    const event = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(controls[0]);
  });

  it("keeps Escape and Tab from reaching a window listener that was added before it opened", async () => {
    const onClose = vi.fn();
    const behind = vi.fn();
    window.addEventListener("keydown", behind);
    try {
      await show(baseLink(), onClose);
      const target = document.activeElement ?? document.body;
      for (const key of ["Escape", "Tab"]) {
        target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      }
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(behind).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", behind);
    }
  });

  it("ignores Escape while a text composition is open", async () => {
    const onClose = vi.fn();
    await show(baseLink(), onClose);
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("asks to switch to the code method", async () => {
    const setMethod = vi.fn();
    await show(baseLink({ setMethod }));
    [...body().querySelectorAll("button")].find((button) => button.textContent === "Use a code")?.click();
    expect(setMethod).toHaveBeenCalledWith("code");
  });

  it("asks for the phone number and sends it on Get code", async () => {
    const getCode = vi.fn();
    await show(baseLink({ method: "code", getCode }));
    expect(text()).toContain("Phone number");
    expect(text()).toContain("Link with phone number instead");
    expect(body().querySelector("[aria-label='QR code to scan']")).toBeNull();
    const form = body().querySelector("form");
    await act(async () => { form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(getCode).toHaveBeenCalledTimes(1);
  });

  it("says what is wrong with the number in an alert", async () => {
    await show(baseLink({ method: "code", phoneInvalid: true }));
    expect(body().querySelector("[role=alert]")?.textContent).toBe("Enter the number with its country code.");
    expect(body().querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
  });

  it("shows the code in two groups of four with a Copy button, and reads it one character at a time", async () => {
    await show(baseLink({ method: "code", phone: "+1 555 010 0100", code: "K7QD-2PXM" }));
    expect(text()).toContain("K7QD-2PXM");
    expect(body().querySelector("[role=img]")?.getAttribute("aria-label")).toBe("K 7 Q D , 2 P X M");
    expect(buttons()).toContain("Copy");
  });

  it("never names the engine, a process, a port, a session or an internal id", async () => {
    for (const link of [baseLink(), baseLink({ method: "code" }), baseLink({ method: "code", code: "K7QD-2PXM", phone: "+1 555 010 0100" }), baseLink({ method: "code", phoneInvalid: true })]) {
      await show(link);
      expect(text()).not.toMatch(/engine|sidecar|binary|process|session|\bJID\b|device id|\bport\b|server|whatsmeow|seira-wa/i);
    }
  });

  it("shows that a code is on its way, and no old one", async () => {
    await show(baseLink({ qr: null, waiting: true }));
    expect(body().querySelector("[role=status]")?.textContent).toBe("One moment…");
    expect(body().querySelector("[aria-label='QR code to scan']")).toBeNull();
    await show(baseLink({ method: "code", qr: null, waiting: true }));
    expect(body().querySelector("[role=status]")?.textContent).toBe("One moment…");
  });

  it.each([
    ["expired", "Time ran out before a phone used the code."],
    ["failed", "Couldn't link the number. Try again."],
    ["busy", "Other numbers are being linked now. Try again in a few minutes."],
    ["not_running", "WhatsApp isn't ready yet. Try again in a moment."],
  ] as const)("says in an alert that the link ended (%s), and offers a new code", async (problem, words) => {
    const newQr = vi.fn();
    await show(baseLink({ qr: null, problem, newQr }));
    expect(body().querySelector("[role=alert]")?.textContent).toBe(words);
    [...body().querySelectorAll("button")].find((button) => button.textContent === "New code")?.click();
    expect(newQr).toHaveBeenCalledOnce();
    await show(baseLink({ method: "code", qr: null, problem }));
    expect(body().querySelector("[role=alert]")?.textContent).toBe(words);
    expect(buttons()).toContain("Get code");
  });

  it("keeps the focus in the dialog when New code goes away", async () => {
    await show(baseLink({ qr: null, problem: "expired" }));
    [...body().querySelectorAll("button")].find((button) => button.textContent === "New code")?.focus();
    expect(document.activeElement?.textContent).toBe("New code");
    await show(baseLink({ qr: null, waiting: true }));
    expect(document.activeElement?.textContent).toBe("Scan a QR code");
  });

  it("announces the pairing code in the place that said that it was on its way", async () => {
    await show(baseLink({ method: "code", qr: null, waiting: true }));
    const status = body().querySelector("[role=status]");
    await show(baseLink({ method: "code", qr: null, code: "K7QD-2PXM" }));
    expect(body().querySelector("[role=status]")).toBe(status);
    expect(status?.textContent).toBe("Your code: K 7 Q D , 2 P X M");
  });

  it("offers no new code where WhatsApp cannot work", async () => {
    await show(baseLink({ qr: null, problem: "not_available_here" }));
    expect(body().querySelector("[role=alert]")?.textContent).toBe("WhatsApp works only on a Seira that one person uses.");
    expect(buttons()).not.toContain("New code");
  });

  it("says which step it is on", async () => {
    await show(baseLink());
    expect(text()).toContain("Step 1 of 2");
    await show(whoLink());
    expect(text()).toContain("Step 2 of 2");
  });
});

describe("the step after the number is linked", () => {
  it("asks for the name, who handles it, which chats, and says WhatsApp may block bulk messages", async () => {
    await show(whoLink());
    expect((body().querySelector("#whatsapp-link-name") as HTMLInputElement).value).toBe("Corner shop");
    expect(body().querySelector("legend")?.textContent).toBe("Who handles it");
    expect(radios().map((radio) => radio.closest("label")?.textContent)).toEqual([
      "One botOne bot answers every chat.",
      "A departmentBots in one department share the chats.",
      "Several botsPick bots one by one, each with a role.",
    ]);
    expect(radios().map((radio) => radio.checked)).toEqual([false, true, false]);
    expect(body().querySelector("label[for=whatsapp-link-scope]")?.textContent).toBe("Which chats");
    expect([...body().querySelectorAll("#whatsapp-link-scope option")].map((option) => option.textContent)).toEqual(["All chats", "New chats only", "Chosen chats"]);
    expect(text()).toContain("WhatsApp may block numbers that send bulk messages. Bots stay under a daily limit.");
    expect(body().querySelector("[aria-label='QR code to scan']")).toBeNull();
    expect(buttons()).toEqual(["Whoever is free", "Take turns", "Done"]);
  });

  it("opens the choice of the chosen card only: a department with how to pick a bot", async () => {
    await show(whoLink());
    expect([...body().querySelectorAll("select[aria-label=Department] option")].map((option) => option.textContent)).toEqual(["Customer service · Theo, Kiri", "Finance · Rhea, Milo"]);
    expect(body().querySelector("select[aria-label=Bot]")).toBeNull();
    expect([...body().querySelectorAll("[aria-pressed=true]")].map((node) => node.textContent)).toEqual(["Whoever is free"]);
  });

  it("shows the bot list for One bot, and a note instead of a list for Several bots", async () => {
    const base = initialLinkSetup("Corner shop", BOTS, DEPARTMENTS);
    await show(whoLink({ setup: { ...base, choice: "bot" } }));
    expect([...body().querySelectorAll("select[aria-label=Bot] option")].map((option) => option.textContent)).toEqual(["Kiri", "Rhea", "Milo"]);
    await show(whoLink({ setup: { ...base, choice: "several" } }));
    expect(text()).toContain("You choose each role on the next page.");
    expect(body().querySelector("select")).toBeNull();
    expect(body().querySelector("#whatsapp-link-scope")).toBeNull();
  });

  it("sends each change to the setup", async () => {
    const changeSetup = vi.fn();
    await show(whoLink({ changeSetup }));
    await act(async () => { radios()[0]?.click(); });
    expect(changeSetup).toHaveBeenLastCalledWith({ choice: "bot" });
    [...body().querySelectorAll("button")].find((button) => button.textContent === "Take turns")?.click();
    expect(changeSetup).toHaveBeenLastCalledWith({ pick: "turns" });
    const scope = body().querySelector("#whatsapp-link-scope") as HTMLSelectElement;
    await act(async () => { scope.value = "new"; scope.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(changeSetup).toHaveBeenLastCalledWith({ scope: "new" });
  });

  it("tells the person that the chosen chats are set on the number page", async () => {
    const base = initialLinkSetup("Corner shop", BOTS, DEPARTMENTS);
    await show(whoLink({ setup: { ...base, scope: "chosen" } }));
    expect(text()).toContain("You choose the chats on the number page.");
  });

  it("moves the focus to the name when the step opens", async () => {
    await show(baseLink());
    await show(whoLink());
    expect(document.activeElement?.id).toBe("whatsapp-link-name");
  });

  it("names the number that is linked again, and is done as soon as it is linked", async () => {
    const onDone = vi.fn();
    await show(baseLink(), () => {}, true, onDone, "Corner shop");
    expect(body().querySelector("#whatsapp-link-title")?.textContent).toBe("Link Corner shop again");
    expect(text()).not.toContain("Step 1");
    expect(onDone).not.toHaveBeenCalled();
    await show(baseLink({ linkedAgain: true }), () => {}, true, onDone, "Corner shop");
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("says which number has the phone already, and when it is not the phone of the number", async () => {
    await show(baseLink({ qr: null, problem: "already_linked", problemName: "Corner shop" }));
    expect(body().querySelector("[role=alert]")?.textContent).toBe("This phone is already here as Corner shop. If that number is signed out, open it and choose Link again.");
    await show(baseLink({ qr: null, problem: "other_phone" }), () => {}, true, () => {}, "Corner shop");
    expect(body().querySelector("[role=alert]")?.textContent).toBe("That phone has a different number. Use the phone that this number belongs to.");
  });

  it("says that it is done on Done, and does not close by itself", async () => {
    const onDone = vi.fn();
    const onClose = vi.fn();
    const finish = vi.fn(async () => linked);
    await show(whoLink({ finish }), onClose, true, onDone);
    await act(async () => { [...body().querySelectorAll("button")].find((button) => button.textContent === "Done")?.click(); });
    expect(finish).toHaveBeenCalledWith(false);
    expect(onDone).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("stays open and says why when the step was not saved", async () => {
    const onDone = vi.fn(), onClose = vi.fn();
    await show(whoLink({ finish: async () => null, saveProblem: "gone" }), onClose, true, onDone);
    await act(async () => { [...body().querySelectorAll("button")].find((button) => button.textContent === "Done")?.click(); });
    expect(body().querySelector("[role=alert]")?.textContent).toBe("That bot or department isn't there any more. Choose another one.");
    expect([onDone, onClose].flatMap((fn) => fn.mock.calls)).toEqual([]);
    await show(whoLink({ saveProblem: "failed" }));
    expect(body().querySelector("[role=alert]")?.textContent).toBe("Couldn't save. Try again.");
  });

  it("keeps Done off while it saves", async () => {
    await show(whoLink({ saving: true }));
    expect([...body().querySelectorAll("button")].find((button) => button.textContent === "Done")?.hasAttribute("disabled")).toBe(true);
  });

  it("shows the linked phone number until the person gives a name", async () => {
    await show(whoLink({ linkedPhone: "+15550100505" }));
    expect(body().querySelector("#whatsapp-link-name")?.getAttribute("placeholder")).toBe("+15550100505");
  });

  it("keeps Done off while a bot or a department is still to choose", async () => {
    await show(whoLink({ setupReady: false }));
    expect([...body().querySelectorAll("button")].find((button) => button.textContent === "Done")?.hasAttribute("disabled")).toBe(true);
  });

  it("keeps the linked number with nobody to handle it when Escape closes the step", async () => {
    const onDone = vi.fn();
    const finish = vi.fn(async () => linked);
    await show(whoLink({ finish }), () => {}, true, onDone);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(finish).toHaveBeenCalledWith(true);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("keeps Tab inside the step, selects included", async () => {
    await show(whoLink());
    const controls = [...body().querySelectorAll<HTMLElement>("[role=dialog] button, [role=dialog] input, [role=dialog] select")].filter((node) => !node.hasAttribute("disabled"));
    controls[controls.length - 1]?.focus();
    const event = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(controls[0]);
  });

  it("never names the engine, a process, a port, a session or an internal id", async () => {
    const base = initialLinkSetup("Corner shop", BOTS, DEPARTMENTS);
    for (const choice of ["bot", "department", "several"] as const) {
      await show(whoLink({ setup: { ...base, choice } }));
      expect(text()).not.toMatch(/engine|sidecar|binary|process|session|\bJID\b|device id|\bport\b|server|whatsmeow|seira-wa/i);
    }
  });
});
