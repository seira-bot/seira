// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { LinkedAgentsSettings } from "./LinkedAgentsSettings";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  bots: [{ id: "scout", name: "Scout" }, { id: "atlas", name: "Atlas" }, { id: "secret", name: "Secret bot", hidden: true }] as Array<{ id: string; name: string; hidden?: boolean }>,
}));
vi.mock("@/state/store", () => ({ api: fixture.api, useStore: () => ({ state: { bots: fixture.bots } }) }));

const BASE = "/api/linked-servers";
const ID = "0123456789abcdef";
const INVITE = "seira-link:made-invite-value";
let host: HTMLDivElement;
let root: Root;

const link = (over: Record<string, unknown> = {}) => ({ id: ID, kind: "seira", name: "Other Seira", role: "joiner", state: "online", exposed: [], cap: "ask", bots: [], createdAt: 1, ...over });
const group = () => host.querySelector<HTMLElement>('[data-settings-block="linked-servers"]')!;
const button = (name: string) => [...group().querySelectorAll("button")].find((item) => item.textContent === name || item.getAttribute("aria-label") === name);
const click = async (name: string) => {
  const target = button(name);
  expect(target, `button ${name}`).toBeTruthy();
  await act(async () => { target!.click(); });
};
const setValue = async (field: HTMLInputElement | HTMLSelectElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
});
const paste = async (value: string) => setValue(group().querySelector<HTMLInputElement>('input[type="text"]')!, value);
const tick = async (name: string) => act(async () => { [...group().querySelectorAll("label")].find((item) => item.textContent === name)!.querySelector("input")!.click(); });
const callsTo = (method: string) => fixture.api.mock.calls.filter(([, init]) => init?.method === method);
const refused = (message: string, status: number) => new ApiError(message, status, { error: message });

async function mount(servers: unknown[] = []) {
  fixture.api.mockResolvedValueOnce({ servers });
  await act(async () => { root.render(createElement(LinkedAgentsSettings)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.api.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("make an invite", () => {
  it("shows it once with its expiry, drops it at Done, and reads the list again", async () => {
    await mount([]);
    fixture.api.mockResolvedValueOnce({ invite: INVITE, expiresAt: Date.now() + 900_000 });
    await click("Make an invite");
    expect(callsTo("POST")[0]![0]).toBe(`${BASE}/invites`);
    expect(group().textContent).toContain(INVITE);
    expect(group().textContent).toContain("works once, and expires at");
    expect(button("Copy invite")).toBeTruthy();
    fixture.api.mockResolvedValueOnce({ servers: [link()] });
    await click("Done");
    expect(host.innerHTML).not.toContain(INVITE);
    expect(group().textContent).toContain("Other Seira");
  });

  it("drops the old invite when a new one is asked for, and says why the server refused", async () => {
    await mount([]);
    fixture.api.mockResolvedValueOnce({ invite: INVITE, expiresAt: Date.now() + 900_000 });
    await click("Make an invite");
    fixture.api.mockRejectedValueOnce(refused("Another Seira cannot reach this one. Give it a secure public address first.", 409));
    await click("Make an invite");
    expect(host.innerHTML).not.toContain(INVITE);
    expect(group().querySelector('[role="alert"]')?.textContent).toContain("secure public address");
  });

  it("keeps the list when it cannot be read again", async () => {
    await mount([link()]);
    fixture.api.mockResolvedValueOnce({ invite: INVITE, expiresAt: Date.now() + 900_000 });
    await click("Make an invite");
    fixture.api.mockRejectedValueOnce(new Error("offline"));
    await click("Done");
    expect(group().textContent).toContain("Other Seira");
  });
});

describe("use an invite", () => {
  it("sends the pasted invite, lists the other server by name, and says that it reaches no bot", async () => {
    await mount([]);
    await click("Use an invite");
    expect(button("Link server")!.disabled).toBe(true);
    await paste(`  ${INVITE} `);
    fixture.api.mockResolvedValueOnce({ server: link() });
    await click("Link server");
    const [path, init] = callsTo("POST")[0]!;
    expect(path).toBe(`${BASE}/join`);
    expect(JSON.parse(init.body)).toEqual({ invite: INVITE });
    expect(group().textContent).toContain("Linked to Other Seira.");
    expect(group().textContent).toContain("This server cannot reach any bot here.");
    expect(group().textContent).toContain("Approval limit: Ask for approval");
    expect(group().querySelector("form")).toBeNull();
  });

  it("shows a refusal, and a closed form forgets the invite", async () => {
    await mount([]);
    await click("Use an invite");
    await paste(INVITE);
    fixture.api.mockRejectedValueOnce(refused("That invite is not valid. Copy the whole invite and try again.", 400));
    await click("Link server");
    expect(group().querySelector('[role="alert"]')?.textContent).toContain("That invite is not valid.");
    await click("Close");
    expect(group().textContent).not.toContain("not valid");
    await click("Use an invite");
    expect(group().querySelector<HTMLInputElement>('input[type="text"]')!.value).toBe("");
  });
});

describe("edit a link", () => {
  it("sends the ticked bots and names them in the row", async () => {
    await mount([link()]);
    await click("Edit Other Seira");
    expect(group().textContent).not.toContain("Secret bot");
    expect(button("Save changes")!.disabled).toBe(true);
    await tick("Atlas");
    fixture.api.mockResolvedValueOnce({ server: link({ exposed: ["atlas"] }) });
    await click("Save changes");
    const [path, init] = callsTo("PATCH")[0]!;
    expect(path).toBe(`${BASE}/${ID}`);
    expect(JSON.parse(init.body)).toEqual({ exposed: ["atlas"] });
    expect(group().textContent).toContain("Can reach: Atlas");
    expect(group().textContent).not.toContain("cannot reach any bot");
  });

  it("sends a new limit without the list of bots", async () => {
    await mount([link({ exposed: ["scout", "secret"] })]);
    await click("Edit Other Seira");
    await setValue(group().querySelector("select")!, "edits");
    fixture.api.mockResolvedValueOnce({ server: link({ exposed: ["scout", "secret"], cap: "edits" }) });
    await click("Save changes");
    expect(JSON.parse(callsTo("PATCH")[0]![1].body)).toEqual({ cap: "edits" });
  });

  it("drops hidden and deleted bots from a changed list", async () => {
    await mount([link({ exposed: ["secret", "gone", "scout"] })]);
    await click("Edit Other Seira");
    await tick("Atlas");
    fixture.api.mockRejectedValueOnce(refused("One of those bots is not here.", 400));
    await click("Save changes");
    expect(JSON.parse(callsTo("PATCH")[0]![1].body)).toEqual({ exposed: ["scout", "atlas"] });
    expect(group().querySelector('form [role="alert"]')?.textContent).toBe("One of those bots is not here.");
  });
});

describe("remove a link", () => {
  it("asks first, then removes the server from the list", async () => {
    await mount([link()]);
    await click("Remove Other Seira");
    expect(group().textContent).toContain("The link ends on both sides");
    expect(callsTo("DELETE")).toHaveLength(0);
    await click("Cancel");
    expect(group().textContent).toContain("Other Seira");
    await click("Remove Other Seira");
    fixture.api.mockResolvedValueOnce({ ok: true });
    await click("Remove server");
    expect(callsTo("DELETE")[0]![0]).toBe(`${BASE}/${ID}`);
    expect(group().textContent).not.toContain("Other Seira");
    expect(group().textContent).toContain("Server removed.");
  });

  it("offers only Remove for a link that the other server ended", async () => {
    await mount([link({ state: "ended" })]);
    expect(group().textContent).toContain("The other server ended this link.");
    expect(button("Edit Other Seira")).toBeUndefined();
    expect(button("Remove Other Seira")).toBeTruthy();
  });
});
