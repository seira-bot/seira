// @vitest-environment happy-dom
// Settings → Bot access on a Team Cloud: what one member can use, changing it, and setting it for an address that has not joined.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AccessGrant } from "@/lib/department-access";
import type { Bot } from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Call = { path: string; method?: string; body?: Record<string, unknown> };
const server = vi.hoisted(() => ({
  calls: [] as Call[],
  bots: [] as unknown[],
  people: {} as Record<string, unknown>,
  unreadable: false,
  putError: null as string | null,
}));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    const call: Call = { path, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    server.calls.push(call);
    if (path === "/api/department-access" && init?.method === "PUT") {
      if (server.putError) throw new Error(server.putError);
      const { entry, access } = call.body as { entry: string; access: unknown };
      if (access) server.people[entry] = access; else delete server.people[entry];
      return {};
    }
    if (path === "/api/department-access") return { available: true, people: server.people, unreadable: server.unreadable };
    if (path === "/api/sidebar-sections") return { sections: ["Sales", "Finance"] };
    if (path === "/api/department-folders") return { departments: {} };
    return {};
  }),
  useStore: () => ({ state: { config: { team: { id: "team-acme", name: "Acme" } }, bots: server.bots }, dispatch: vi.fn() }),
}));
vi.mock("../Avatar", () => ({ BotAvatar: () => null }));

const { setTeamPeople } = await import("@/state/team-people");
const { AccessOverview } = await import("./AccessOverview");

const ADA = { email: "ada@acme.test", name: "Ada", role: "admin" };
const BOB = { email: "bob@acme.test", name: "Bob", role: "member" };
const CARA = { email: "cara@acme.test", name: "Cara", role: "member" };
const bot = (fields: Partial<Bot>): Bot => ({
  id: "x", threadId: "t", name: "X", title: "", description: "", notifications: true, color: "teal", unread: false, messages: [],
  modelSelection: { instanceId: "claude", model: "claude-opus-5-5" }, yourAccess: "edit", createdBy: ADA.email, ...fields,
});
const payroll = bot({ id: "payroll", name: "Payroll", section: "Finance", access: { everyone: "none", people: { [BOB.email]: "view" } } });
const helpdesk = bot({ id: "helpdesk", name: "Helpdesk", section: "Sales", access: { everyone: "chat", people: {} } });
const quotes = bot({ id: "quotes", name: "Quotes", section: "Sales", access: { everyone: "none", people: {} } });
const bobsOwn = bot({ id: "bobs", name: "Seira", defaultBot: { person: BOB.email } });
const salesOnly: AccessGrant = { departments: [{ name: "Sales", level: "chat" }], bots: [] };

let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const click = async (node: Element | null | undefined) => { await act(async () => { (node as HTMLElement).click(); }); await settle(); };
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const overview = async () => { await act(async () => { root.render(createElement(AccessOverview)); }); await settle(); };
const byPerson = () => click(document.querySelector('[data-access-listing="person"]'));
const openPerson = async (email: string) => { await byPerson(); await click(document.querySelector(`[data-access-person="${email}"]`)); };
const dialog = () => document.body.querySelector<HTMLElement>("[data-invite-dialog]");
const inDialog = () => dialog()!;
const page = () => host.querySelector("[data-access-overview]")!;
const kind = (label: string) => [...inDialog().querySelectorAll("label")].find((node) => node.querySelector("[data-invite-kind]")?.textContent?.trim() === label)!.querySelector("input")!;
const tick = (key: string) => click(inDialog().querySelector(`[data-invite-item="${key}"] input`));
const itemKeys = () => [...inDialog().querySelectorAll("[data-invite-item]")].map((node) => node.getAttribute("data-invite-item"));
const saveButton = () => [...inDialog().querySelectorAll("button")].find((node) => node.textContent?.trim() === "Save")!;
const puts = () => server.calls.filter((call) => call.method === "PUT");
const grantItems = () => [...page().querySelectorAll("[data-access-grant-item]")].map((node) => [node.getAttribute("data-access-grant-item"), node.textContent]);

beforeEach(() => {
  server.calls = [];
  server.bots = [payroll, helpdesk, quotes, bobsOwn];
  server.people = {};
  server.unreadable = false;
  server.putError = null;
  setTeamPeople({ people: [{ ...ADA, you: true }, BOB, CARA], me: { ...ADA, you: true }, admin: true, needsYou: [] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  setTeamPeople(null);
});

it("AC-20 shows Whole team for a member with no choice", async () => {
  await overview();
  await openPerson(BOB.email);
  expect(page().querySelector("[data-access-grant]")!.getAttribute("data-access-grant")).toBe("whole");
  expect(page().querySelector("[data-access-grant]")!.textContent).toBe("Whole team");
  expect(page().querySelector("[data-access-change]")!.textContent).toBe("Change access");
});

it("AC-20 shows each chosen department and bot with its level", async () => {
  server.people[BOB.email] = { departments: [{ name: "Finance", level: "chat" }, { name: "", level: "view" }], bots: [{ id: "helpdesk", level: "view" }, { id: "gone", level: "chat" }] };
  await overview();
  await openPerson(BOB.email);
  expect(page().querySelector("[data-access-grant]")!.getAttribute("data-access-grant")).toBe("limited");
  expect(grantItems()).toEqual([
    ["department:Finance", "FinanceCan chat"],
    ["department:", "GeneralCan view"],
    ["bot:helpdesk", "HelpdeskCan view"],
    ["bot:gone", "A bot that was removed" + "Can chat"],
  ]);
});

it("AC-20 marks a member with a choice as Limited access in the list, and nobody else", async () => {
  server.people[BOB.email] = salesOnly;
  await overview();
  await byPerson();
  expect(document.querySelector(`[data-access-person="${BOB.email}"] [data-access-limited]`)!.textContent).toBe("Limited access");
  expect(document.querySelector(`[data-access-person="${CARA.email}"] [data-access-limited]`)).toBeNull();
});

it("AC-22 offers every department and only the bots shared with that member, never their own Seira", async () => {
  await overview();
  await openPerson(BOB.email);
  await click(page().querySelector("[data-access-change]"));
  expect(inDialog().querySelector("h2")!.textContent).toBe("Change access");
  await click(kind("Chosen departments"));
  expect(itemKeys()).toEqual(["general", "Sales", "Finance"]);
  await click(kind("Chosen bots"));
  expect(itemKeys()).toEqual(["helpdesk", "payroll"]);
  expect(inDialog().querySelector("[data-invite-address]")).toBeNull();
});

it("AC-22 hides the folder warning, which does not apply on a team", async () => {
  await overview();
  await openPerson(BOB.email);
  await click(page().querySelector("[data-access-change]"));
  await click(kind("Chosen departments"));
  await tick("Sales");
  expect(inDialog().querySelector("[data-invite-summary]")!.textContent).toContain("Sales");
  expect([...inDialog().querySelectorAll("[role=note]")].some((node) => node.textContent?.includes("outside their own folders"))).toBe(false);
});

it("AC-21 saves the chosen bots without admitting anyone, and shows the new access without a reload", async () => {
  await overview();
  await openPerson(BOB.email);
  await click(page().querySelector("[data-access-change]"));
  await click(kind("Chosen bots"));
  await tick("payroll");
  await click(saveButton());
  expect(puts()).toEqual([{ path: "/api/department-access", method: "PUT", body: { entry: BOB.email, access: { departments: [], bots: [{ id: "payroll", level: "chat" }] } } }]);
  expect(dialog()).toBeNull();
  expect(grantItems()).toEqual([["bot:payroll", "PayrollCan chat"]]);
});

it("AC-21 gives a member the whole team again", async () => {
  server.people[BOB.email] = salesOnly;
  await overview();
  await openPerson(BOB.email);
  expect(grantItems()).toEqual([["department:Sales", "SalesCan chat"]]);
  await click(page().querySelector("[data-access-change]"));
  await click(kind("Whole team"));
  await click(saveButton());
  expect(puts().map((call) => call.body)).toEqual([{ entry: BOB.email, access: null }]);
  expect(page().querySelector("[data-access-grant]")!.getAttribute("data-access-grant")).toBe("whole");
});

it("AC-23 keeps the old access on screen and shows the server's error when saving fails", async () => {
  server.people[BOB.email] = salesOnly;
  server.putError = "Share Quotes with this person first.";
  await overview();
  await openPerson(BOB.email);
  await click(page().querySelector("[data-access-change]"));
  await tick("Finance");
  await click(saveButton());
  expect(inDialog().querySelector("[role=alert]")!.textContent).toBe("Share Quotes with this person first.");
  expect(inDialog().querySelector<HTMLInputElement>('[data-invite-item="Finance"] input')!.checked).toBe(true);
  expect(grantItems()).toEqual([["department:Sales", "SalesCan chat"]]);
});

it("AC-24 saves chosen access for an address that has not joined, then lists it", async () => {
  await overview();
  await byPerson();
  await click(page().querySelector("[data-access-add-address]"));
  expect(inDialog().querySelector("h2")!.textContent).toBe("Set access before they join");
  const field = inDialog().querySelector<HTMLInputElement>("[data-invite-address]")!;
  expect(inDialog().querySelector("[data-invite-reason]")!.textContent).toBe("Enter their email address.");
  await type(field, "nobody");
  expect(inDialog().querySelector("[data-invite-reason]")!.textContent).toContain("full email address");
  await type(field, "@acme.test");
  expect(inDialog().querySelector("[data-invite-reason]")!.textContent).toContain("full email address");
  await type(field, BOB.email);
  expect(inDialog().querySelector("[data-invite-reason]")!.textContent).toBe("bob@acme.test is already in the team. Change their access from the list.");
  expect(saveButton().disabled).toBe(true);
  await type(field, " New@Acme.test ");
  expect(inDialog().querySelector("[data-invite-reason]")).toBeNull();
  await click(kind("Chosen bots"));
  expect(itemKeys(), "only bots shared with that address").toEqual(["helpdesk"]);
  await click(kind("Chosen departments"));
  await tick("Sales");
  await click(saveButton());
  expect(puts().map((call) => call.body)).toEqual([{ entry: "new@acme.test", access: { departments: [{ name: "Sales", level: "chat" }], bots: [] } }]);
  expect(dialog()).toBeNull();
  expect(page().querySelector('[data-access-address="new@acme.test"]')!.textContent).toContain("Limited access");
});

it("AC-24 saves nothing for Whole team on an address with no choice", async () => {
  await overview();
  await byPerson();
  await click(page().querySelector("[data-access-add-address]"));
  await type(inDialog().querySelector<HTMLInputElement>("[data-invite-address]")!, "new@acme.test");
  await click(saveButton());
  expect(puts()).toEqual([]);
  expect(dialog()).toBeNull();
});

it("AC-24 lets an admin clear the choice of an address that has not joined", async () => {
  server.people["new@acme.test"] = salesOnly;
  await overview();
  await byPerson();
  await click(page().querySelector('[data-access-address="new@acme.test"]'));
  expect(inDialog().querySelector("[data-invite-address]")).toBeNull();
  await click(kind("Whole team"));
  await click(saveButton());
  expect(puts().map((call) => call.body)).toEqual([{ entry: "new@acme.test", access: null }]);
  expect(page().querySelector('[data-access-address="new@acme.test"]')).toBeNull();
});

it("warns once and pauses every change while the saved choices cannot be read", async () => {
  server.unreadable = true;
  await overview();
  await byPerson();
  expect(page().querySelectorAll("[data-access-unreadable]")).toHaveLength(1);
  expect(page().querySelector<HTMLButtonElement>("[data-access-add-address]")!.disabled).toBe(true);
  await click(page().querySelector(`[data-access-person="${BOB.email}"]`));
  expect(page().querySelector<HTMLButtonElement>("[data-access-change]")!.disabled).toBe(true);
  expect(page().querySelector("[data-access-change]")!.getAttribute("title")).toBe(page().querySelector("[data-access-unreadable]")!.textContent);
});
