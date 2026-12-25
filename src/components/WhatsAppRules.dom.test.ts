// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { WhatsAppRuleProblem } from "@/lib/whatsapp-numbers";
import { APP_FEATURES } from "../../shared/app-features";
import type { WhatsAppRuleChange } from "../../shared/whatsapp-number-settings";
import type { WhatsAppNumberView, WhatsAppRule } from "../../shared/whatsapp-numbers";
import type { WhatsAppPeople } from "./WhatsAppHolders";

const advanced = vi.hoisted(() => ({ on: true }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => advanced.on }));
const { WhatsAppHoldersTab } = await import("./WhatsAppHolders");

const CHAT = "c_00000000000000000001", GONE_CHAT = "c_00000000000000000009";
const PEOPLE: WhatsAppPeople = { bots: [{ id: "b1", name: "Rhea" }, { id: "b2", name: "Milo" }, { id: "b3", name: "Kiri" }], departments: [{ id: "Care", name: "Care", members: ["Kiri"] }] };
const NUMBER: WhatsAppNumberView = {
  id: "n1", name: "Shop", phone: "+15550100101", status: { state: "connected" }, groups: "mentioned", privateCount: 0, dailyLimit: 30,
  holders: [
    { id: "b1", name: "Rhea", kind: "bot", role: "answers", scope: "all" },
    { id: "b2", name: "Milo", kind: "bot", role: "read", scope: "all" },
    { id: "b9", name: "Removed bot", kind: "bot", role: "answers", scope: "all" },
    { id: "Care", name: "Care", kind: "department", role: "answers", scope: "all", pick: "free" },
  ],
  rules: [{ id: "r1", holder: "b1", chats: [CHAT, GONE_CHAT] }, { id: "r2", holder: "Care", mentions: ["Ana", "Ben"] }, { id: "r3", holder: "b9", mentions: ["Cy"], skipped: true }],
};

let host: HTMLDivElement;
let root: Root;
let connection: object | null;
let listed: string[];
let requests: { method: string; path: string }[];
let clearFailure: { status: number; body: unknown } | null;
/** What the server has, and how it answers the next changes. */
let answer: (change: WhatsAppRuleChange) => Promise<WhatsAppRuleProblem | null>;
const setRule = vi.fn<(id: string, change: WhatsAppRuleChange) => Promise<WhatsAppRuleProblem | null>>();

const text = () => host.textContent ?? "";
const button = (label: string) => [...host.querySelectorAll<HTMLElement>("button")].find((node) => node.textContent === label || node.getAttribute("aria-label") === label);
const click = async (node: Element | null | undefined) => { await act(async () => { (node as HTMLElement).click(); }); };
const order = () => [...host.querySelectorAll<HTMLElement>("[data-whatsapp-rule]")].map((node) => node.dataset.whatsappRule);
const field = <T extends HTMLElement>(id: string) => host.querySelector<T>(`#${id}`)!;
const type = async (input: HTMLInputElement | HTMLSelectElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input) as object, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
};

/** The tab with a stand-in server that moves, changes and removes rules. */
async function show(over: Partial<WhatsAppNumberView> = {}) {
  function Live() {
    const [rules, setRules] = useState<readonly WhatsAppRule[]>(over.rules ?? NUMBER.rules);
    setRule.mockImplementation(async (_id, change) => {
      const problem = await answer(change);
      if (problem) return problem;
      setRules((now) => {
        if (change.action === "add") return [...now, { id: "new", holder: change.holder }];
        const rest = now.filter(({ id }) => id !== change.rule);
        if (change.action === "remove") return rest;
        const rule = now.find(({ id }) => id === change.rule)!;
        if (change.action === "change") return now.map((one) => (one === rule ? { ...rule, id: `${rule.id}-changed` } : one));
        const at = change.before === null ? rest.length : rest.findIndex(({ id }) => id === change.before);
        return rest.toSpliced(at, 0, rule);
      });
      return null;
    });
    return createElement(WhatsAppHoldersTab, { number: { ...NUMBER, ...over, rules }, people: PEOPLE, controls: { change: async () => true, setHolder: async () => null, setRule } });
  }
  await act(async () => { root.render(createElement(Live)); });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  advanced.on = true;
  answer = async () => null;
  listed = [CHAT];
  setRule.mockReset();
  connection = { lastSeenAt: Date.UTC(2026, 0, 5, 12), storageBytes: 3 * 1024 * 1024, downloadedBytes: 2 * 1024 * 1024 };
  requests = [];
  clearFailure = null;
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    requests.push({ method, path: input });
    if (input.endsWith("/media") && method === "DELETE") {
      if (clearFailure) return Response.json(clearFailure.body, { status: clearFailure.status });
      if (connection) connection = { ...connection, downloadedBytes: 0 };
      return Response.json({ ok: true });
    }
    if (input.includes("/connection")) return connection === null ? new Response("{}", { status: 409 }) : Response.json(connection);
    return Response.json({ chats: listed.map((id) => ({ id, kind: "direct", phoneEnd: "0001", at: 0, unread: 0, waiting: false, private: false })), more: false });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("who answers first", () => {
  it("is in Advanced only, with the connection", async () => {
    advanced.on = false;
    await show();
    expect(text()).not.toContain("Who answers first");
    expect(text()).not.toContain("Linked as");
    advanced.on = true;
    await show();
    expect(text()).toContain("Who answers first");
    expect(APP_FEATURES.find(({ id }) => id === "whatsapp-rules")?.place).toContain("Advanced");
  });

  it("shows the rules in their order, what each one looks for, and who gets the rest", async () => {
    await show();
    expect(order()).toEqual(["r1", "r2", "r3"]);
    expect(host.querySelector("[data-whatsapp-rule=r1]")!.textContent).toBe("1RheaChosen chats · 2");
    expect(host.querySelector("[data-whatsapp-rule=r2]")!.textContent).toBe("2CareMessage with Ana, Ben");
    expect(host.querySelector("[data-whatsapp-rule=r3]")!.textContent).toBe("3Removed botMessage with CySkipped: it can't answer chats now.");
    expect(text()).toContain("When no rule matches, no bot answers");
    await click(button("Move rule 3 up"));
    expect(text()).toContain("When no rule matches, Care answers.");
  });

  it("says who answers when there are no rules", async () => {
    await show({ rules: [] });
    expect(text()).toContain("No rules yet.");
    expect(text()).not.toContain("When no rule matches");
  });

  it("moves a rule with the keyboard: the focus stays on the button, also at the end of the list", async () => {
    await show();
    // A browser takes the focus from an element that moves in the page. The test page does not.
    const list = host.querySelector("ol")!, insert = list.insertBefore.bind(list), append = list.appendChild.bind(list);
    const leave = (node: Node) => { if (node.contains(document.activeElement)) (document.activeElement as HTMLElement).blur(); };
    list.insertBefore = ((node: Node, before: Node | null) => { leave(node); return insert(node, before); }) as typeof list.insertBefore;
    list.appendChild = ((node: Node) => { leave(node); return append(node); }) as typeof list.appendChild;
    const down = button("Move rule 1 down")!;
    down.focus();
    await click(document.activeElement);
    expect(order()).toEqual(["r2", "r1", "r3"]);
    expect(setRule.mock.calls).toEqual([["n1", { action: "move", rule: "r1", before: "r3" }]]);
    expect(document.activeElement).toBe(button("Move rule 2 down"));
    expect(host.querySelector("[role=status].sr-only")!.textContent).toBe("Rule moved to place 2 of 3.");
    await click(document.activeElement);
    expect(order()).toEqual(["r2", "r3", "r1"]);
    expect(setRule.mock.calls[1]).toEqual(["n1", { action: "move", rule: "r1", before: null }]);
    expect(document.activeElement).toBe(button("Move rule 3 down"));
    expect(document.activeElement!.getAttribute("aria-disabled")).toBe("true");
    await click(document.activeElement);
    expect(setRule).toHaveBeenCalledTimes(2);
    expect(button("Move rule 1 up")!.getAttribute("aria-disabled")).toBe("true");
  });

  it("shows quick moves at once and sends them one after another", async () => {
    const waiting: (() => void)[] = [];
    answer = () => new Promise((done) => { waiting.push(() => done(null)); });
    await show();
    await click(button("Move rule 3 up"));
    await click(button("Move rule 2 up"));
    expect(order()).toEqual(["r3", "r1", "r2"]);
    expect(setRule.mock.calls).toEqual([["n1", { action: "move", rule: "r3", before: "r2" }]]);
    await act(async () => waiting[0]!());
    expect(order()).toEqual(["r3", "r1", "r2"]);
    expect(setRule.mock.calls[1]).toEqual(["n1", { action: "move", rule: "r3", before: "r1" }]);
    await act(async () => waiting[1]!());
    expect(order()).toEqual(["r3", "r1", "r2"]);
  });

  it("goes back to the order of the server when a move fails, and does not send the later ones", async () => {
    const waiting: (() => void)[] = [];
    answer = () => new Promise((done) => { waiting.push(() => done("gone")); });
    await show();
    await click(button("Move rule 3 up"));
    await click(button("Move rule 2 up"));
    await act(async () => waiting[0]!());
    expect(setRule).toHaveBeenCalledOnce();
    expect(order()).toEqual(["r1", "r2", "r3"]);
    expect(host.querySelector("[role=alert]")!.textContent).toBe("This rule was changed or removed. Look at the rules again.");
    answer = async () => null;
    await click(button("Move rule 3 up"));
    expect(order()).toEqual(["r1", "r3", "r2"]);
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("adds a rule by names, only for one that answers chats and is there", async () => {
    await show();
    await click(button("Add a rule"));
    expect(document.activeElement).toBe(button("Back to who handles it"));
    expect([...field<HTMLSelectElement>("whatsapp-rule-holder").options].map(({ value }) => value)).toEqual(["b1", "Care"]);
    expect(button("Save")).toHaveProperty("disabled", true);
    await click(host.querySelector("input[value=mentions]"));
    await type(field<HTMLInputElement>("whatsapp-rule-names"), " , @");
    expect(button("Save")).toHaveProperty("disabled", true);
    await type(field<HTMLInputElement>("whatsapp-rule-names"), Array.from({ length: 11 }, (_, index) => `n${index}`).join());
    expect(button("Save")).toHaveProperty("disabled", true);
    expect(field("whatsapp-rule-names").getAttribute("aria-invalid")).toBe("true");
    await type(field<HTMLInputElement>("whatsapp-rule-names"), "@Ana,  Shop  desk, ana,");
    await type(field<HTMLSelectElement>("whatsapp-rule-holder"), "Care");
    await click(button("Save"));
    expect(setRule.mock.calls).toEqual([["n1", { action: "add", holder: "Care", mentions: ["Ana", "Shop desk"] }]]);
    expect(host.querySelector("[data-whatsapp-rule-sheet]")).toBeNull();
    expect(document.activeElement).toBe(host.querySelector('[data-whatsapp-rule-row="3"]'));
  });

  it("changes the chats of a rule, keeps one that the list does not have, and goes back to its row", async () => {
    await show();
    await click(host.querySelector("[data-whatsapp-rule-row='0']"));
    const box = host.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    expect(box.checked).toBe(true);
    await click(box);
    await click(button("Save"));
    expect(setRule.mock.calls).toEqual([["n1", { action: "change", rule: "r1", holder: "b1", chats: [GONE_CHAT] }]]);
    expect(document.activeElement).toBe(host.querySelector("[data-whatsapp-rule='r1-changed'] [data-whatsapp-rule-row]"));
  });

  it("reads the chats again after one was refused, drops what is not there, and lets the person save", async () => {
    const old = "c_00000000000000000005";
    listed = [old];
    await show();
    await click(host.querySelector("[data-whatsapp-rule-row='0']"));
    await click(host.querySelector("input[type=checkbox]"));
    expect(text()).toContain("Chosen chats · 3");
    listed = [CHAT];
    answer = async () => "no_chat";
    await click(button("Save"));
    expect(host.querySelector("[role=alert]")!.textContent).toContain("Choose the chats again.");
    expect(text()).toContain("Chosen chats · 2");
    answer = async () => null;
    await click(button("Save"));
    expect(setRule.mock.calls.map(([, change]) => "chats" in change && change.chats)).toEqual([[CHAT, GONE_CHAT, old], [CHAT, GONE_CHAT]]);
    expect(host.querySelector("[data-whatsapp-rule-sheet]")).toBeNull();
  });

  it("asks for another one when the bot of the rule is gone, and removes such a rule", async () => {
    await show();
    await click(host.querySelector("[data-whatsapp-rule-row='2']"));
    expect(field<HTMLSelectElement>("whatsapp-rule-holder").value).toBe("");
    expect(button("Save")).toHaveProperty("disabled", true);
    await click(button("Remove rule"));
    expect(setRule.mock.calls).toEqual([["n1", { action: "remove", rule: "r3" }]]);
    expect(order()).toEqual(["r1", "r2"]);
    expect(document.activeElement).toBe(button("Add a rule"));
  });

  it("stays open and says why a rule was not saved, and Escape closes only the sheet", async () => {
    await show();
    await click(host.querySelector("[data-whatsapp-rule-row='1']"));
    expect(field<HTMLInputElement>("whatsapp-rule-names").value).toBe("Ana, Ben");
    for (const [problem, words] of [["no_holder", "Choose another one."], ["taken", "there already"], ["gone", "changed or removed"], ["no_chat", "Choose the chats again."], ["full", "can have 50 rules"], ["failed", "Couldn't save."]] as const) {
      answer = async () => problem;
      await click(button("Save"));
      expect(host.querySelector("[role=alert]")!.textContent).toContain(words);
    }
    const outside = vi.fn();
    document.body.addEventListener("keydown", outside);
    await act(async () => { button("Save")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    document.body.removeEventListener("keydown", outside);
    expect(host.querySelector("[data-whatsapp-rule-sheet]")).toBeNull();
    expect(document.activeElement).toBe(host.querySelector("[data-whatsapp-rule-row='1']"));
  });

  it("says what to do first when nobody answers chats", async () => {
    await show({ holders: [NUMBER.holders[1]!], rules: [] });
    await click(button("Add a rule"));
    expect(text()).toContain("Give a bot or department the role Answers chats first.");
    expect(button("Save")).toBeUndefined();
  });
});

describe("the connection", () => {
  const rows = () => Object.fromEntries([...host.querySelectorAll("[data-whatsapp-connection] > div > div")].map((row) => [...row.children].map((cell) => cell.textContent ?? "")));

  it("says as what the number is linked, that it is connected, and how much storage and downloaded files there are", async () => {
    await show();
    expect(rows()).toEqual({
      "Linked as": "+15550100101",
      "Last seen": "Now",
      "StorageChats and files of all your numbers": "3.0 MB",
      "Downloaded filesFiles of chats from all your numbers, saved to open them here": "2.0 MBClear",
    });
  });

  it("clears the downloaded files and reads their size again", async () => {
    await show();
    await click(button("Clear"));
    await act(async () => {});
    expect(requests.filter(({ method }) => method === "DELETE")).toEqual([{ method: "DELETE", path: "/api/whatsapp/numbers/n1/media" }]);
    expect(rows()["Downloaded filesFiles of chats from all your numbers, saved to open them here"]).toBe("0 BClear");
    clearFailure = { status: 409, body: { error: "WhatsApp is not running.", code: "not_running" } };
    await click(button("Clear"));
    await act(async () => {});
    expect(host.querySelector("[role=alert]")?.textContent).toBe("WhatsApp isn't running now. Try again later.");
  });

  it("shows how much is left when only some downloaded files could be cleared, and brings the reason in view", async () => {
    const brought = vi.spyOn(Element.prototype, "scrollIntoView");
    await show();
    connection = { storageBytes: 2 * 1024 * 1024, downloadedBytes: 1024 * 1024 };
    clearFailure = { status: 500, body: { error: "No.", code: "failed" } };
    await click(button("Clear"));
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Couldn't clear the downloaded files. Try again.");
    expect(rows()["StorageChats and files of all your numbers"]).toBe("2.0 MB");
    expect(rows()["Downloaded filesFiles of chats from all your numbers, saved to open them here"]).toBe("1.0 MBClear");
    expect(brought.mock.contexts).toEqual([host.querySelector("[role=alert]")]);
    brought.mockRestore();
  });

  it("says when a number that is not connected was last seen", async () => {
    await show({ status: { state: "signed_out" } });
    expect(rows()["Last seen"]).toMatch(/2026/);
  });

  it("leaves out what nobody knows", async () => {
    connection = {};
    await show({ phone: "", status: { state: "reconnecting" } });
    expect(host.querySelector("[data-whatsapp-connection]")).toBeNull();
    connection = null;
    await act(async () => root.render(null));
    await show({ status: { state: "reconnecting" } });
    expect(rows()).toEqual({ "Linked as": "+15550100101" });
  });
});
