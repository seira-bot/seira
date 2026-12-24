// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { WHATSAPP_NUMBERS_POLL_MS } from "@/lib/whatsapp-numbers";
import type { WhatsAppNumberRecord } from "../../../shared/whatsapp-numbers";

type Holder = WhatsAppNumberRecord["holders"][number];

const fixture = vi.hoisted(() => ({
  admin: true as boolean | null,
  state: {
    bots: [{ id: "b1", name: "Kiri", section: "Customer service" }, { id: "b2", name: "Rhea", section: "Customer service" }, { id: "b3", name: "Milo" }],
    sections: ["Customer service"],
    config: undefined as { whatsappPreview?: boolean } | undefined,
  },
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: fixture.state }), api: async () => null }));

const { WhatsAppNumberRows } = await import("./WhatsAppNumberRows");
const { WhatsAppNumberWindow } = await import("../lazy-screens");

let host: HTMLDivElement;
let root: Root;
let requests: { method: string; path: string }[];
let answer: { status: number; body: unknown };

const number = (id: string, name: string | undefined, holders: Holder[]): WhatsAppNumberRecord =>
  ({ id, ...(name === undefined ? {} : { name }), phone: "+15550100101", status: { state: "connected" }, holders, rules: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 });
const bot = (id: string, role: Holder["role"]): Holder => ({ id, kind: "bot", role, scope: "all" });
const department = (members: string[]): Holder => ({ id: "Customer service", kind: "department", role: "answers", scope: "all", pick: "free", members });
const serve = (...numbers: WhatsAppNumberRecord[]) => { answer = { status: 200, body: { numbers } }; };

const rows = () => [...host.querySelectorAll<HTMLButtonElement>('[data-panel-row="whatsapp-number"]')];
const words = () => rows().map((row) => row.textContent);
const page = () => document.querySelector("[data-whatsapp-numbers]");
const mount = (id = "b1", card = false) => act(async () => {
  root.render(createElement(WhatsAppNumberRows, { bot: fixture.state.bots.find((one) => one.id === id)!, card }));
});
const click = (node: Element | null | undefined) => act(async () => { (node as HTMLElement).focus(); (node as HTMLElement).click(); });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.admin = true;
  fixture.state.config = { whatsappPreview: true };
  requests = [];
  serve();
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    requests.push({ method: init.method ?? "GET", path });
    const { status, body } = path === "/api/whatsapp/numbers" ? answer : { status: 200, body: path.includes("/chats?") ? { chats: [], more: false } : { imports: [] } };
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  });
  await WhatsAppNumberWindow.preload();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the WhatsApp number rows in the bot panel", () => {
  it("shows the one number that the bot handles, by name, with its role", async () => {
    serve(number("n1", "Shop support", [bot("b1", "answers")]), number("n2", "Sales", [bot("b3", "answers")]));
    await mount();
    expect(words()).toEqual(["Shop supportWhatsApp number · Answers chats"]);
    expect(requests).toEqual([{ method: "GET", path: "/api/whatsapp/numbers" }]);
  });

  it("shows two numbers, each with its own role", async () => {
    serve(number("n1", "Shop support", [bot("b1", "send")]), number("n2", undefined, [bot("b1", "read")]));
    await mount("b1", true);
    expect(words()).toEqual(["Shop supportWhatsApp number · Can send", "+15550100101WhatsApp number · Can read"]);
  });

  it("names the department that gives the bot a number", async () => {
    serve(number("n1", "Shop support", [department(["b1"])]));
    await mount();
    expect(words()).toEqual(["Shop supportWhatsApp number · Answers chats · Through Customer service"]);
    await mount("b2");
    expect(rows()).toEqual([]);
  });

  it("shows nothing for a bot without a number", async () => {
    serve(number("n1", "Shop support", [bot("b3", "answers")]));
    await mount("b1", true);
    expect(host.innerHTML).toBe("");
  });

  it.each([
    ["the server does not have the preview", 404, "not_available"],
    ["the server refuses this admin", 403, "forbidden"],
    ["WhatsApp does not run", 409, "not_running"],
  ])("shows nothing when %s", async (_why, status, code) => {
    answer = { status, body: { error: "Refused.", code } };
    await mount();
    expect(host.innerHTML).toBe("");
  });

  it.each([false, null])("asks for nothing when the person is not known to be an admin (%s)", async (admin) => {
    fixture.admin = admin;
    serve(number("n1", "Shop support", [bot("b1", "answers")]));
    await mount();
    expect(requests).toEqual([]);
    expect(host.innerHTML).toBe("");
  });

  it.each([undefined, {}, { whatsappPreview: false }])("asks for nothing while the preview is off (%j)", async (config) => {
    fixture.state.config = config;
    serve(number("n1", "Shop support", [bot("b1", "answers")]));
    await mount();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(requests).toEqual([]);
    expect(host.innerHTML).toBe("");
  });

  it("takes its rows away when the person is no admin any more", async () => {
    serve(number("n1", "Shop support", [bot("b1", "answers")]));
    await mount();
    expect(rows()).toHaveLength(1);
    fixture.admin = false;
    await mount();
    expect(host.innerHTML).toBe("");
  });

  it("follows the status of the number while its page is open", async () => {
    serve(number("n1", "Shop support", [bot("b1", "answers")]));
    await mount();
    vi.useFakeTimers();
    try {
      await click(rows()[0]);
      serve({ ...number("n1", "Shop support", [bot("b1", "answers")]), status: { state: "signed_out" } });
      await act(async () => { await vi.advanceTimersByTimeAsync(WHATSAPP_NUMBERS_POLL_MS); });
      expect(page()?.textContent).toContain("Signed out");
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the page of its own number, and gives the focus back when the page closes", async () => {
    serve(number("n1", "Shop support", [bot("b1", "answers")]), number("n2", "Sales", [bot("b1", "answers")]));
    await mount();
    await click(rows()[1]);
    expect(page()?.getAttribute("data-whatsapp-numbers")).toBe("number");
    expect(page()?.querySelector("h3")?.textContent).toBe("Sales");
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(page()).toBeNull();
    expect(document.activeElement).toBe(rows()[1]);
  });

  it("goes from the page of the number to the list of all numbers", async () => {
    serve(number("n1", "Shop support", [bot("b1", "answers")]), number("n2", "Sales", []));
    await mount();
    await click(rows()[0]);
    await click(document.querySelector('[aria-label="Back to numbers"]'));
    expect([...document.querySelectorAll("[data-whatsapp-row]")].map((row) => row.getAttribute("data-whatsapp-row"))).toEqual(["n1", "n2"]);
  });

  it("says WhatsApp number in each row, and never the name of WhatsApp Agents, which is another feature", async () => {
    serve(number("n1", "Shop support", [bot("b1", "answers")]), number("n2", "Sales", [department(["b1"])]));
    await mount();
    expect(rows()).toHaveLength(2);
    for (const row of words()) {
      expect(row).toContain("WhatsApp number");
      expect(row).not.toMatch(/agent/i);
    }
  });
});
