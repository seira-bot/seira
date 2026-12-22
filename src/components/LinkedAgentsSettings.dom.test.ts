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
const OTHER = "fedcba9876543210";
const SEND_TOKEN = "far-agent-token-for-sending";
const MADE_TOKEN = "lsa_made-token-value-1234567890";
const CARD = "https://seira.example/a2a/scout/.well-known/agent-card.json";
let host: HTMLDivElement;
let root: Root;

const agent = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, kind: "a2a", name, state: "online", exposed: [], cap: "ask", bots: [], createdAt: 1, outbound: null, inbound: null, problem: null, ...over,
});
const seiraLink = { id: "aaaaaaaaaaaaaaaa", kind: "seira", name: "Other Seira", role: "joiner", state: "online", exposed: [], cap: "ask", bots: [], createdAt: 1 };

const button = (name: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === name || item.getAttribute("aria-label") === name);
const click = async (name: string) => {
  const target = button(name);
  expect(target, `button ${name}`).toBeTruthy();
  await act(async () => { target!.click(); });
};
const fill = async (selector: string, value: string) => {
  const field = host.querySelector<HTMLInputElement>(selector)!;
  expect(field, selector).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const nameField = 'input[type="text"]:not([placeholder^="https"])';
const addressField = 'input[placeholder^="https"]';
const tokenField = 'input[type="password"]';
const submit = () => act(async () => { host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
const callsTo = (method: string) => fixture.api.mock.calls.filter(([, init]) => init?.method === method);
const refused = (message: string, status: number) => new ApiError(message, status, { error: message });

async function mount(servers: unknown[] = []) {
  fixture.api.mockResolvedValueOnce({ servers });
  await act(async () => { root.render(createElement(LinkedAgentsSettings)); });
  await vi.waitFor(() => expect(host.querySelector('[data-settings-block="linked-agents"]')).not.toBeNull());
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

describe("the list", () => {
  it("keeps Seira servers separate from A2A agents and their controls", async () => {
    await mount([seiraLink, agent(ID, "Partner agent", { outbound: { url: "https://agent.example/rpc", hasToken: true }, inbound: { urls: [] } })]);
    expect(host.textContent).toContain("Partner agent");
    expect(host.textContent).toContain("Online");
    expect(host.textContent).toContain("https://agent.example/rpc");
    expect(host.textContent).toContain("Can call this server");
    const links = host.querySelector('[data-settings-block="linked-servers"]');
    expect(links?.textContent).toContain("Other Seira");
    expect(links?.textContent).toContain("Online");
    expect(links?.textContent).toContain("This server cannot reach any bot here.");
    expect(links?.textContent).not.toContain("Partner agent");
    expect(links?.querySelector("button")).toBeNull();
    expect(host.querySelector('[data-settings-block="linked-agents"]')?.textContent).not.toContain("Other Seira");
    expect(fixture.api).toHaveBeenCalledTimes(1);
  });

  it("shows the state without listing shared bot IDs", async () => {
    await mount([{ ...seiraLink, state: "offline", exposed: ["private-bot-id"] }]);
    const links = host.querySelector('[data-settings-block="linked-servers"]');
    expect(links?.textContent).toContain("Offline");
    expect(links?.textContent).not.toContain("cannot reach");
    expect(links?.innerHTML).not.toContain("private-bot-id");
  });

  it("says why an agent is offline", async () => {
    await mount([agent(ID, "Partner agent", { state: "offline", problem: "The agent did not answer." })]);
    expect(host.textContent).toContain("Offline");
    expect(host.textContent).toContain("The agent did not answer.");
  });

  it("says so when the list is empty and when it cannot load", async () => {
    await mount([]);
    expect(host.textContent).toContain("No linked servers yet.");
    expect(host.textContent).toContain("No linked agents yet.");
    await act(async () => root.unmount());
    root = createRoot(host);
    fixture.api.mockRejectedValueOnce(new Error("boom"));
    await act(async () => { root.render(createElement(LinkedAgentsSettings)); });
    await vi.waitFor(() => expect(host.textContent).toContain("Linked agents could not be loaded."));
    expect(host.textContent).toContain("Linked servers could not be loaded.");
  });
});

describe("add", () => {
  it("sends the name, address and token, shows the made token once, and clears the typed token", async () => {
    await mount([]);
    await click("Add an agent");
    await fill(nameField, "  Partner agent ");
    await fill(addressField, "https://agent.example/rpc");
    await fill(tokenField, SEND_TOKEN);
    fixture.api.mockResolvedValueOnce({ server: agent(ID, "Partner agent", { outbound: { url: "https://agent.example/rpc", hasToken: true }, inbound: { urls: [] } }), token: MADE_TOKEN, urls: [{ bot: "scout", url: CARD }] });
    await submit();
    const [path, init] = callsTo("POST")[0]!;
    expect(path).toBe(`${BASE}/a2a`);
    expect(JSON.parse(init.body)).toEqual({ name: "Partner agent", inbound: true, url: "https://agent.example/rpc", token: SEND_TOKEN });
    const card = host.querySelector("[data-linked-agent-token]")!;
    expect(card.textContent).toContain(MADE_TOKEN);
    expect(card.textContent).toContain(CARD);
    expect(card.textContent).toContain("shown only once");
    expect(host.textContent).not.toContain(SEND_TOKEN);
    expect(host.querySelector('[data-settings-block="linked-agents"]')!.innerHTML).not.toContain(SEND_TOKEN);
    expect(host.querySelector("form")).toBeNull();
    expect(host.textContent).toContain("Partner agent");
  });

  it("hides the made token after Done, and a fresh page load never has it", async () => {
    await mount([]);
    await click("Add an agent");
    await fill(nameField, "Partner agent");
    fixture.api.mockResolvedValueOnce({ server: agent(ID, "Partner agent", { inbound: { urls: [] } }), token: MADE_TOKEN, urls: [] });
    await submit();
    expect(host.textContent).toContain(MADE_TOKEN);
    await click("I copied it");
    expect(host.textContent).not.toContain(MADE_TOKEN);
    expect(host.innerHTML).not.toContain(MADE_TOKEN);
    await act(async () => root.unmount());
    root = createRoot(host);
    await mount([agent(ID, "Partner agent", { inbound: { urls: [] } })]);
    expect(host.textContent).toContain("Partner agent");
    expect(host.innerHTML).not.toContain(MADE_TOKEN);
  });

  it("sends no token when there is no address", async () => {
    await mount([]);
    await click("Add an agent");
    await fill(nameField, "Caller");
    expect(host.querySelector<HTMLInputElement>(tokenField)!.disabled).toBe(true);
    fixture.api.mockResolvedValueOnce({ server: agent(ID, "Caller", { inbound: { urls: [] } }), token: MADE_TOKEN, urls: [] });
    await submit();
    expect(JSON.parse(callsTo("POST")[0]![1].body)).toEqual({ name: "Caller", inbound: true });
  });

  it("shows no token card for an agent this server only calls", async () => {
    await mount([]);
    await click("Add an agent");
    await fill(nameField, "Callee");
    await fill(addressField, "https://agent.example");
    await act(async () => { host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    fixture.api.mockResolvedValueOnce({ server: agent(ID, "Callee", { outbound: { url: "https://agent.example/", hasToken: false } }), urls: [] });
    await submit();
    expect(JSON.parse(callsTo("POST")[0]![1].body).inbound).toBe(false);
    expect(host.querySelector("[data-linked-agent-token]")).toBeNull();
    expect(host.textContent).toContain("Callee");
  });

  it("cannot be sent without a name, or without an address and without letting the agent call in", async () => {
    await mount([]);
    await click("Add an agent");
    const send = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(send().disabled).toBe(true);
    await fill(nameField, "Partner agent");
    expect(send().disabled).toBe(false);
    await act(async () => { host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    expect(send().disabled).toBe(true);
    await fill(addressField, "https://agent.example");
    expect(send().disabled).toBe(false);
    expect(fixture.api).toHaveBeenCalledTimes(1);
  });

  it("shows the server's sentence for a refusal, keeps the form, and clears the typed token", async () => {
    await mount([]);
    await click("Add an agent");
    await fill(nameField, "Partner agent");
    await fill(addressField, "http://agent.example");
    await fill(tokenField, SEND_TOKEN);
    fixture.api.mockRejectedValueOnce(refused("That address cannot be used.", 400));
    await submit();
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("That address cannot be used.");
    expect(host.querySelector("form")).not.toBeNull();
    expect(host.querySelector<HTMLInputElement>(nameField)!.value).toBe("Partner agent");
    expect(host.querySelector<HTMLInputElement>(tokenField)!.value).toBe("");
    expect(host.innerHTML).not.toContain(SEND_TOKEN);
  });

  it("shows a plain line, not the server text, for a server fault or a lost connection", async () => {
    await mount([]);
    await click("Add an agent");
    await fill(nameField, "Partner agent");
    fixture.api.mockRejectedValueOnce(refused("Error: stack trace with internals", 500));
    await submit();
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("That did not work. Try again.");
    fixture.api.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await submit();
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("That did not work. Try again.");
    expect(host.textContent).not.toContain("stack trace");
  });
});

describe("new token", () => {
  it("makes a token for the agent and shows it once", async () => {
    await mount([agent(ID, "Partner agent"), agent(OTHER, "Second agent")]);
    fixture.api.mockResolvedValueOnce({ server: agent(ID, "Partner agent", { inbound: { urls: [] } }), token: MADE_TOKEN, urls: [{ bot: "scout", url: CARD }] });
    await click("Make a new token for Partner agent");
    const [path, init] = callsTo("POST")[0]!;
    expect(path).toBe(`${BASE}/${ID}/token`);
    expect(init.body).toBeUndefined();
    expect(host.querySelector("[data-linked-agent-token]")!.textContent).toContain(MADE_TOKEN);
    expect(host.textContent).toContain("Token for Partner agent");
    expect(host.textContent).toContain("Can call this server");
    await click("I copied it");
    expect(host.innerHTML).not.toContain(MADE_TOKEN);
  });

  it("replaces the shown token when another one is made", async () => {
    await mount([agent(ID, "Partner agent"), agent(OTHER, "Second agent")]);
    fixture.api.mockResolvedValueOnce({ server: agent(ID, "Partner agent", { inbound: { urls: [] } }), token: MADE_TOKEN, urls: [] });
    await click("Make a new token for Partner agent");
    fixture.api.mockResolvedValueOnce({ server: agent(OTHER, "Second agent", { inbound: { urls: [] } }), token: "lsa_second", urls: [] });
    await click("Make a new token for Second agent");
    expect(host.innerHTML).not.toContain(MADE_TOKEN);
    expect(host.textContent).toContain("lsa_second");
  });

  it("shows the server's sentence when it cannot make a token", async () => {
    await mount([agent(ID, "Partner agent")]);
    fixture.api.mockRejectedValueOnce(refused("The A2A agent cannot reach this Seira. Give this Seira a secure public address first.", 409));
    await click("Make a new token for Partner agent");
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("secure public address");
    expect(host.querySelector("[data-linked-agent-token]")).toBeNull();
  });
});

describe("remove", () => {
  it("asks first, then removes the agent and drops its shown token", async () => {
    await mount([agent(ID, "Partner agent")]);
    fixture.api.mockResolvedValueOnce({ server: agent(ID, "Partner agent", { inbound: { urls: [] } }), token: MADE_TOKEN, urls: [] });
    await click("Make a new token for Partner agent");
    await click("Remove Partner agent");
    expect(callsTo("DELETE")).toHaveLength(0);
    expect(host.textContent).toContain("Its tokens stop working at once.");
    fixture.api.mockResolvedValueOnce({ ok: true });
    await click("Remove agent");
    expect(callsTo("DELETE")[0]![0]).toBe(`${BASE}/${ID}`);
    expect(host.textContent).not.toContain("Partner agent");
    expect(host.innerHTML).not.toContain(MADE_TOKEN);
    expect(host.textContent).toContain("Agent removed.");
  });

  it("keeps the agent when the person cancels", async () => {
    await mount([agent(ID, "Partner agent")]);
    await click("Remove Partner agent");
    await click("Cancel");
    expect(callsTo("DELETE")).toHaveLength(0);
    expect(host.textContent).toContain("Partner agent");
  });

  it("keeps the agent and says why when the server refuses", async () => {
    await mount([agent(ID, "Partner agent")]);
    await click("Remove Partner agent");
    fixture.api.mockRejectedValueOnce(refused("That link is not here.", 404));
    await click("Remove agent");
    expect(host.textContent).toContain("Partner agent");
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("That link is not here.");
  });
});

describe("choose the bots an agent may call", () => {
  const box = (name: string) => [...host.querySelectorAll<HTMLInputElement>('[data-linked-agent-bots] input[type="checkbox"]')].find((one) => one.parentElement?.textContent === name)!;
  const caller = (exposed: string[] = []) => agent(ID, "Partner agent", { exposed, inbound: { urls: [] } });
  const tick = async (name: string) => act(async () => { box(name).click(); });

  it("offers visible bots only, with the ones already exposed ticked", async () => {
    await mount([caller(["atlas"])]);
    await click("Choose the bots Partner agent may call");
    expect(box("Scout").checked).toBe(false);
    expect(box("Atlas").checked).toBe(true);
    expect(host.textContent).not.toContain("Secret bot");
  });

  it("saves the picked ids with PATCH and shows the saved list", async () => {
    await mount([caller()]);
    await click("Choose the bots Partner agent may call");
    await tick("Scout");
    await tick("Atlas");
    fixture.api.mockResolvedValueOnce({ server: agent(ID, "Partner agent", { exposed: ["scout", "atlas"] }) });
    await click("Save bots");
    const [path, init] = callsTo("PATCH")[0]!;
    expect(path).toBe(`${BASE}/${ID}`);
    expect(JSON.parse(init.body)).toEqual({ exposed: ["scout", "atlas"] });
    expect(host.textContent).toContain("Bots saved.");
    expect(host.querySelector("[data-linked-agent-bots]")).toBeNull();
  });

  it("saves only bots that are on the list, not a hidden or deleted one the agent still had", async () => {
    await mount([caller(["atlas", "secret", "deleted-bot"])]);
    await click("Choose the bots Partner agent may call");
    await tick("Scout");
    fixture.api.mockResolvedValueOnce({ server: caller(["atlas", "scout"]) });
    await click("Save bots");
    expect(JSON.parse(callsTo("PATCH")[0]![1].body)).toEqual({ exposed: ["atlas", "scout"] });
  });

  it("offers no picker for an agent that does not call in", async () => {
    await mount([agent(ID, "Partner agent", { outbound: { url: "https://agent.example/rpc", hasToken: true } })]);
    expect(button("Choose the bots Partner agent may call")).toBeUndefined();
  });

  it("shows the server's sentence for a refused id and keeps the picker open", async () => {
    await mount([caller()]);
    await click("Choose the bots Partner agent may call");
    await tick("Scout");
    fixture.api.mockRejectedValueOnce(refused("One of those bots is not here.", 400));
    await click("Save bots");
    expect(host.textContent).toContain("One of those bots is not here.");
    expect(host.querySelector("[data-linked-agent-bots]")).not.toBeNull();
  });

  it("shows one plain line for a server fault", async () => {
    await mount([caller()]);
    await click("Choose the bots Partner agent may call");
    await tick("Scout");
    fixture.api.mockRejectedValueOnce(refused("stack trace detail", 500));
    await click("Save bots");
    expect(host.textContent).toContain("That did not work. Try again.");
    expect(host.textContent).not.toContain("stack trace detail");
  });
});

describe("edit an agent", () => {
  const FAR = "https://agent.example/rpc";
  const both = (over: Record<string, unknown> = {}) => agent(ID, "Partner agent", { outbound: { url: FAR, hasToken: true }, inbound: { urls: [] }, ...over });
  const form = () => host.querySelector<HTMLFormElement>("[data-linked-agent-edit]");
  const sent = () => JSON.parse(callsTo("PATCH")[0]![1].body);
  const openEdit = async (server: unknown = both()) => { await mount([server]); await click("Edit Partner agent"); };
  const answer = (over: Record<string, unknown> = {}) => fixture.api.mockResolvedValueOnce({ server: both(over) });

  it("opens with the saved values, an empty token, and nothing to save", async () => {
    await openEdit(both({ cap: "edits" }));
    expect(host.querySelector<HTMLInputElement>(nameField)!.value).toBe("Partner agent");
    expect(host.querySelector<HTMLInputElement>(addressField)!.value).toBe(FAR);
    expect(host.querySelector<HTMLInputElement>(tokenField)!.value).toBe("");
    expect(form()!.querySelector("select")!.value).toBe("edits");
    expect(form()!.textContent).toContain("Leave it empty to keep the saved token.");
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  });

  it("sends only the new name", async () => {
    await openEdit();
    await fill(nameField, "  Research agent ");
    answer({ name: "Research agent" });
    await submit();
    expect(callsTo("PATCH")[0]![0]).toBe(`${BASE}/${ID}`);
    expect(sent()).toEqual({ name: "Research agent" });
    expect(form()).toBeNull();
    expect(host.textContent).toContain("Research agent");
    expect(host.textContent).toContain("Changes saved.");
  });

  it("sends only the new address, and null when the address is emptied", async () => {
    await openEdit();
    await fill(addressField, " https://new.example/ ");
    answer({ outbound: { url: "https://new.example/", hasToken: false } });
    await submit();
    expect(sent()).toEqual({ url: "https://new.example/" });
    await click("Edit Partner agent");
    await fill(addressField, "");
    expect(host.querySelector<HTMLInputElement>(tokenField)!.disabled).toBe(true);
    answer({ outbound: null });
    await submit();
    expect(JSON.parse(callsTo("PATCH")[1]![1].body)).toEqual({ url: null });
  });

  it("sends a typed token once and keeps it out of the page and the browser's storage", async () => {
    await openEdit();
    await fill(tokenField, SEND_TOKEN);
    let finish!: (value: unknown) => void;
    fixture.api.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await submit();
    expect(sent()).toEqual({ url: FAR, token: SEND_TOKEN });
    expect(host.querySelector<HTMLInputElement>(tokenField)!.value).toBe("");
    await act(async () => { finish({ server: both() }); });
    expect(host.innerHTML).not.toContain(SEND_TOKEN);
    expect(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })).not.toContain(SEND_TOKEN);
    await click("Edit Partner agent");
    expect(host.querySelector<HTMLInputElement>(tokenField)!.value).toBe("");
  });

  it("drops a typed token when the form closes or its address is emptied", async () => {
    await openEdit();
    await fill(tokenField, SEND_TOKEN);
    await click("Cancel");
    await click("Edit Partner agent");
    expect(host.querySelector<HTMLInputElement>(tokenField)!.value).toBe("");
    await fill(tokenField, SEND_TOKEN);
    await fill(addressField, "");
    answer({ outbound: null });
    await submit();
    expect(sent()).toEqual({ url: null });
  });

  it("sends only the new approval limit, and never offers full access", async () => {
    await openEdit();
    const select = form()!.querySelector("select")!;
    expect([...select.options].map((one) => one.value)).toEqual(["ask", "edits", "auto"]);
    await act(async () => { select.value = "auto"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    answer({ cap: "auto" });
    await submit();
    expect(sent()).toEqual({ cap: "auto" });
  });

  it("turns calls in off and drops a token on show, which no longer works", async () => {
    await mount([both()]);
    fixture.api.mockResolvedValueOnce({ server: both(), token: MADE_TOKEN, urls: [] });
    await click("Make a new token for Partner agent");
    await click("Edit Partner agent");
    await act(async () => { form()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    expect(form()!.textContent).toContain("the work it started here stop when you save");
    answer({ inbound: null });
    await submit();
    expect(sent()).toEqual({ inbound: false });
    expect(host.innerHTML).not.toContain(MADE_TOKEN);
    expect(host.textContent).not.toContain("Can call this server");
    await click("Edit Partner agent");
    expect(form()!.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it("closes the form for a new token, so a later save does not turn calls in off again", async () => {
    await openEdit(both({ inbound: null }));
    fixture.api.mockResolvedValueOnce({ server: both(), token: MADE_TOKEN, urls: [] });
    await click("Make a new token for Partner agent");
    expect(form()).toBeNull();
    await click("Edit Partner agent");
    await fill(nameField, "Renamed");
    answer({ name: "Renamed" });
    await submit();
    expect(sent()).toEqual({ name: "Renamed" });
    expect(host.innerHTML).toContain(MADE_TOKEN);
  });

  it("says that the saved token goes when the address is emptied", async () => {
    await openEdit();
    await fill(addressField, "");
    expect(form()!.textContent).toContain("Without an address, the saved token is removed when you save.");
    expect(form()!.textContent).not.toContain("keep the saved token");
  });

  it("cannot save an agent without a name, or with no address and no calls in", async () => {
    await openEdit(both({ inbound: null }));
    const send = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await fill(nameField, " ");
    expect(send().disabled).toBe(true);
    await fill(nameField, "Partner agent");
    await fill(addressField, "");
    expect(send().disabled).toBe(true);
  });

  it("shows the server's sentence for a refusal, keeps the other fields, and clears the token", async () => {
    await openEdit();
    await fill(addressField, "http://agent.example");
    await fill(tokenField, SEND_TOKEN);
    fixture.api.mockRejectedValueOnce(refused("That address cannot be used.", 400));
    await submit();
    expect([...host.querySelectorAll('[role="alert"]')].map((one) => one.textContent)).toEqual(["That address cannot be used. The token was not saved. Type it again."]);
    expect(host.querySelector<HTMLInputElement>(addressField)!.value).toBe("http://agent.example");
    expect(host.querySelector<HTMLInputElement>(tokenField)!.value).toBe("");
    expect(host.innerHTML).not.toContain(SEND_TOKEN);
  });

  it("shows one plain line for a server fault", async () => {
    await openEdit();
    await fill(nameField, "Research agent");
    fixture.api.mockRejectedValueOnce(refused("stack trace detail", 500));
    await submit();
    expect(host.textContent).toContain("That did not work. Try again.");
    expect(host.textContent).not.toContain("stack trace detail");
  });
});
