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

async function mount(servers: unknown[] = [], relay?: boolean) {
  fixture.api.mockResolvedValueOnce({ servers, ...(relay === undefined ? {} : { relay }) });
  await act(async () => { root.render(createElement(LinkedAgentsSettings)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

/** The next answer waits until the returned function gives it. */
const later = () => { let answer!: (value: unknown) => void; fixture.api.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; })); return (value: unknown) => act(async () => { answer(value); await Promise.resolve(); }); };
const reloadStarts = async () => {
  fixture.api.mockResolvedValueOnce({ invite: INVITE, expiresAt: Date.now() + 900_000 });
  await click("Make an invite");
  const answer = later();
  await click("Done");
  return answer;
};

/** Edit reads the list again. */
const openEdit = async (now: Record<string, unknown>) => {
  fixture.api.mockResolvedValueOnce({ servers: [now] });
  await click("Edit Other Seira");
};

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

describe("choose how the other server connects", () => {
  const OPEN = "An invite through Seira Relay is still open. Use it, or wait until it expires.";
  const submit = async () => act(async () => { group().querySelector<HTMLButtonElement>('form button[type="submit"]')!.click(); });
  const pick = async (way: string) => act(async () => { group().querySelector<HTMLInputElement>(`input[type="radio"][value="${way}"]`)!.click(); });
  const made = () => fixture.api.mockResolvedValueOnce({ invite: INVITE, expiresAt: Date.now() + 900_000 });

  it("asks nothing when the server cannot use the relay", async () => {
    await mount([], false);
    made();
    await click("Make an invite");
    expect(group().querySelector('input[type="radio"]')).toBeNull();
    expect(callsTo("POST")[0]).toEqual([`${BASE}/invites`, { method: "POST" }]);
    expect(group().textContent).toContain(INVITE);
  });

  it("makes an invite through the relay only when it is chosen, and says what its operator sees", async () => {
    await mount([], true);
    await click("Make an invite");
    expect(callsTo("POST")).toHaveLength(0);
    expect(group().querySelector<HTMLInputElement>('input[value="address"]')!.checked).toBe(true);
    const relay = group().querySelector<HTMLInputElement>('input[value="relay"]')!;
    expect(document.getElementById(relay.getAttribute("aria-describedby")!)?.textContent).toContain("The relay operator sees which server connects");
    await pick("relay");
    made();
    await submit();
    const [path, init] = callsTo("POST")[0]!;
    expect(path).toBe(`${BASE}/invites`);
    expect(JSON.parse(init.body)).toEqual({ relay: true });
    expect(group().textContent).toContain(INVITE);
    expect(group().querySelector("form")).toBeNull();
    expect(document.activeElement).toBe(button("Make an invite"));
  });

  it("sends no body for the public address", async () => {
    await mount([], true);
    await click("Make an invite");
    made();
    await submit();
    expect(callsTo("POST")[0]).toEqual([`${BASE}/invites`, { method: "POST" }]);
  });

  it("shows the server's refusal in the form, and keeps the open relay invite on screen", async () => {
    await mount([], true);
    await click("Make an invite");
    await pick("relay");
    made();
    await submit();
    await click("Make an invite");
    await pick("relay");
    fixture.api.mockRejectedValueOnce(refused(OPEN, 409));
    await submit();
    expect(group().querySelector('form [role="alert"]')?.textContent).toBe(OPEN);
    expect(group().querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(group().textContent).toContain(INVITE);
    await click("Close");
    expect(group().querySelector('[role="alert"]')).toBeNull();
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
    await openEdit(link());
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
    await openEdit(link({ exposed: ["scout", "secret"] }));
    await setValue(group().querySelector("select")!, "edits");
    fixture.api.mockResolvedValueOnce({ server: link({ exposed: ["scout", "secret"], cap: "edits" }) });
    await click("Save changes");
    expect(JSON.parse(callsTo("PATCH")[0]![1].body)).toEqual({ cap: "edits" });
  });

  it("drops deleted bots from a changed list and keeps a hidden one that is still ticked", async () => {
    await mount([link({ exposed: ["secret", "gone", "scout"] })]);
    await openEdit(link({ exposed: ["secret", "gone", "scout"] }));
    await tick("Atlas");
    fixture.api.mockRejectedValueOnce(refused("One of those bots is not here.", 400));
    await click("Save changes");
    expect(JSON.parse(callsTo("PATCH")[0]![1].body)).toEqual({ exposed: ["secret", "scout", "atlas"] });
    expect(group().querySelector('form [role="alert"]')?.textContent).toBe("One of those bots is not here.");
  });
});

describe("who the row says it reaches", () => {
  it("tells a hidden bot from one it can reach now, and lets the admin untick it", async () => {
    await mount([link({ exposed: ["secret"] })]);
    expect(group().textContent).toContain("This server cannot reach any bot here. On its list but hidden, so not reachable now: Secret bot");
    await openEdit(link({ exposed: ["secret"] }));
    await tick("Secret bot (hidden)");
    fixture.api.mockResolvedValueOnce({ server: link() });
    await click("Save changes");
    expect(JSON.parse(callsTo("PATCH")[0]![1].body)).toEqual({ exposed: [] });
    expect(group().textContent).not.toContain("Secret bot");
  });

  it("does not claim that it reaches no bot when the list holds one that is not on this page", async () => {
    await mount([link({ exposed: ["gone"] })]);
    expect(group().textContent).toContain("Its list holds a bot that this page cannot show.");
    expect(group().textContent).not.toContain("cannot reach any bot");
  });

  it("takes such a bot off the list on a save", async () => {
    await mount([link({ exposed: ["gone"] })]);
    await openEdit(link({ exposed: ["gone"] }));
    expect(group().textContent).toContain("Saving also takes a bot that this page cannot show off the list.");
    fixture.api.mockResolvedValueOnce({ server: link() });
    await click("Save changes");
    expect(JSON.parse(callsTo("PATCH")[0]![1].body)).toEqual({ exposed: [] });
  });

  it("never reads a missing list of bots as no bots", async () => {
    await mount([link({ exposed: undefined })]);
    expect(group().textContent).toContain("Linked servers could not be loaded.");
    expect(group().textContent).not.toContain("cannot reach");
  });
});

describe("answers that come late or broken", () => {
  it("starts the form from the bots shared now, not from the list on screen", async () => {
    await mount([link({ exposed: ["scout"], cap: "auto" })]);
    const answer = later();
    await click("Edit Other Seira");
    expect([...group().querySelectorAll<HTMLInputElement>("input, select")].every((field) => field.disabled)).toBe(true);
    await answer({ servers: [link()] });
    expect(group().querySelector("select")!.value).toBe("ask");
    await tick("Atlas");
    fixture.api.mockResolvedValueOnce({ server: link({ exposed: ["atlas"] }) });
    await click("Save changes");
    expect(JSON.parse(callsTo("PATCH")[0]![1].body)).toEqual({ exposed: ["atlas"] });
  });

  it("opens no form when the list cannot be read again", async () => {
    await mount([link({ exposed: ["scout"] })]);
    fixture.api.mockRejectedValueOnce(new Error("offline"));
    await click("Edit Other Seira");
    expect(group().querySelector("form")).toBeNull();
    expect(group().querySelector('[role="alert"]')?.textContent).toBe("Linked servers could not be loaded.");
    expect(group().textContent).toContain("Can reach: Scout");
  });

  it("keeps the form of a second link closed for changes until its own read ends", async () => {
    const other = link({ id: "fedcba9876543210", name: "North Lab" });
    await mount([link(), other]);
    const first = later();
    await click("Edit Other Seira");
    const second = later();
    await click("Edit North Lab");
    await first({ servers: [link(), other] });
    expect(group().querySelector("select")!.disabled).toBe(true);
    await second({ servers: [link(), other] });
    expect(group().querySelector("select")!.disabled).toBe(false);
  });

  it("closes the form of a link that ended meanwhile", async () => {
    await mount([link()]);
    await openEdit(link({ state: "ended" }));
    expect(group().querySelector("form")).toBeNull();
    expect(group().textContent).toContain("The other server ended this link.");
  });

  it("uses only the newest of two reads", async () => {
    await mount([link({ exposed: ["scout"] })]);
    const first = await reloadStarts(), second = await reloadStarts();
    await second({ servers: [link()] });
    await first({ servers: [link({ exposed: ["scout"] })] });
    expect(group().textContent).toContain("cannot reach any bot");
  });

  it("does not bring a removed server back", async () => {
    await mount([link()]);
    const answer = await reloadStarts();
    await click("Remove Other Seira");
    fixture.api.mockResolvedValueOnce({ ok: true });
    await click("Remove server");
    fixture.api.mockResolvedValueOnce({ servers: [] });
    await answer({ servers: [link()] });
    expect(group().textContent).not.toContain("Other Seira");
  });

  it("waits for the first list before it offers an invite", async () => {
    const answer = later();
    await act(async () => { root.render(createElement(LinkedAgentsSettings)); });
    expect(button("Make an invite")!.disabled).toBe(true);
    expect(button("Use an invite")!.disabled).toBe(true);
    await answer({ servers: [] });
    expect(button("Make an invite")!.disabled).toBe(false);
  });

  it("reports an answer that holds no invite or no server", async () => {
    await mount([]);
    fixture.api.mockResolvedValueOnce({});
    await click("Make an invite");
    expect(group().querySelector('[role="alert"]')?.textContent).toBe("That did not work. Try again.");
    expect(group().querySelector("[data-linked-server-invite]")).toBeNull();
    await click("Use an invite");
    await paste(INVITE);
    fixture.api.mockResolvedValueOnce({});
    await click("Link server");
    expect(group().querySelector('form [role="alert"]')?.textContent).toBe("That did not work. Try again.");
  });

  it("clears the load error when a later read works", async () => {
    fixture.api.mockRejectedValueOnce(new Error("boom"));
    await act(async () => { root.render(createElement(LinkedAgentsSettings)); });
    expect(group().textContent).toContain("could not be loaded");
    const answer = await reloadStarts();
    await answer({ servers: [link()] });
    expect(group().textContent).toContain("Other Seira");
    expect(group().textContent).not.toContain("could not be loaded");
  });

  it("drops an invite that comes after the page closed", async () => {
    await mount([]);
    const answer = later();
    await click("Make an invite");
    await act(async () => root.unmount());
    await answer({ invite: INVITE, expiresAt: Date.now() + 900_000 });
    expect(document.body.innerHTML).not.toContain(INVITE);
    root = createRoot(host);
  });
});

describe("focus", () => {
  it("goes to Cancel when Remove asks, back to Remove, and to Make an invite after Done", async () => {
    await mount([link()]);
    await click("Remove Other Seira");
    expect(document.activeElement?.textContent).toBe("Cancel");
    await click("Cancel");
    expect(document.activeElement).toBe(button("Remove Other Seira"));
    const answer = await reloadStarts();
    expect(document.activeElement).toBe(button("Make an invite"));
    await answer({ servers: [] });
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
