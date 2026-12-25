// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { WhatsAppAgentRow } from "./WhatsAppAgentRow";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/state/store", () => ({ api: fixture.api }));

const BASE = "/api/bots/scout/whatsapp-agent";
const SECRET = "wa-secret-key-1234567890";
let host: HTMLDivElement;
let root: Root;

const button = (name: string) => [...host.querySelectorAll("button")].find((item) => item.textContent === name);
const click = async (name: string) => {
  const target = button(name);
  expect(target, `button ${name}`).toBeTruthy();
  await act(async () => { target!.click(); });
};
const typeKey = async (value: string) => {
  const field = host.querySelector<HTMLInputElement>('input[name="whatsapp-agent-key"]')!;
  expect(field).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const submit = () => act(async () => { host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(); });
const refused = (message: string, status: number, code: string, errorCode?: string) => new ApiError(message, status, { error: message, code, errorCode });
const callsTo = (method: string) => fixture.api.mock.calls.filter(([, init]) => init?.method === method);

/** Mounts the entry with the first status read answered as `first`, then opens its panel. */
async function open(first: Record<string, unknown>) {
  fixture.api.mockResolvedValueOnce({ available: true, ...first });
  await act(async () => { root.render(createElement(WhatsAppAgentRow, { botId: "scout" })); });
  await vi.waitFor(() => expect(host.querySelector('[data-panel-row="whatsapp-agent"]')).not.toBeNull());
  await click(first.state === "not_set_up" ? "Set up" : "Manage");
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("WhatsApp Agents actions in Bot Settings", () => {
  it("connects with a pasted key, clears the field and never shows the key again", async () => {
    await open({ state: "not_set_up", canUndo: false });
    expect(button("Connect")!.disabled).toBe(true);
    fixture.api.mockResolvedValueOnce({ available: true, state: "waiting_first_message", keyTail: "7890", canUndo: false });
    await typeKey(SECRET);
    await submit();
    expect(fixture.api).toHaveBeenLastCalledWith(BASE, { method: "PUT", body: JSON.stringify({ key: SECRET }) });
    expect(host.textContent).toContain("Waiting for your first message in WhatsApp");
    expect(host.textContent).toContain("Key saved.");
    expect(host.innerHTML).not.toContain(SECRET);
    expect(host.innerHTML).not.toContain("7890");
    expect(host.querySelector('input[name="whatsapp-agent-key"]')).toBeNull();
  });

  it("shows a plain reason when the key is refused, and keeps the key out of the page", async () => {
    await open({ state: "not_set_up", canUndo: false });
    fixture.api.mockRejectedValueOnce(refused(`Rejected ${SECRET}`, 422, "key_rejected"));
    await typeKey(SECRET);
    await submit();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("WhatsApp did not accept this key. Make a new key in WhatsApp and paste it here.");
    expect(host.innerHTML).not.toContain(SECRET);
    expect(host.querySelector<HTMLInputElement>('input[name="whatsapp-agent-key"]')!.value).toBe("");
  });

  it("shows the server's code after its own reason, for a connect and for a test message", async () => {
    await open({ state: "not_set_up", canUndo: false });
    fixture.api.mockRejectedValueOnce(refused(`Rejected ${SECRET}`, 422, "key_rejected", "SEI-TOOL-214"));
    await typeKey(SECRET);
    await submit();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("WhatsApp did not accept this key. Make a new key in WhatsApp and paste it here. (SEI-TOOL-214)");
    expect(host.innerHTML).not.toContain(SECRET);
    fixture.api.mockResolvedValueOnce({ available: true, state: "connected", canUndo: false });
    await typeKey(SECRET);
    await submit();
    fixture.api.mockRejectedValueOnce(refused("x", 422, "too_big", "SEI-TOOL-310"));
    await click("Send test message");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Something went wrong. Try again. (SEI-TOOL-310)");
  });

  it("shows nothing for a code that is not a Seira code", async () => {
    await open({ state: "connected", canUndo: false });
    fixture.api.mockRejectedValueOnce(refused("x", 422, "unreachable", SECRET));
    await click("Send test message");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Seira could not reach WhatsApp. Check the connection and try again.");
  });

  it("answers an unknown failure with one generic line that has no server text", async () => {
    await open({ state: "not_set_up", canUndo: false });
    fixture.api.mockRejectedValueOnce(new ApiError(`boom ${SECRET}`, 500));
    await typeKey(SECRET);
    await submit();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Something went wrong. Try again.");
    expect(host.innerHTML).not.toContain(SECRET);
  });

  it("replaces the key and can cancel the replacement", async () => {
    await open({ state: "connected", canUndo: false });
    await click("Replace key");
    await click("Cancel");
    expect(host.querySelector('input[name="whatsapp-agent-key"]')).toBeNull();
    expect(button("Replace key")).toBeTruthy();
    await click("Replace key");
    fixture.api.mockResolvedValueOnce({ available: true, state: "waiting_first_message", canUndo: false });
    await typeKey(SECRET);
    await submit();
    expect(callsTo("PUT")).toHaveLength(1);
    expect(host.textContent).toContain("Waiting for your first message in WhatsApp");
    expect(host.innerHTML).not.toContain(SECRET);
  });

  it("checks the connection and shows the new state", async () => {
    await open({ state: "checking", canUndo: false });
    fixture.api.mockResolvedValueOnce({ available: true, state: "connected", canUndo: false });
    await click("Check connection");
    expect(fixture.api).toHaveBeenLastCalledWith(`${BASE}/check`, { method: "POST" });
    expect(host.querySelector('[data-panel-row="whatsapp-agent"]')?.textContent).toContain("Connected");
  });

  it("sends a test message, and explains when no one has written to the agent yet", async () => {
    await open({ state: "waiting_first_message", canUndo: false });
    fixture.api.mockRejectedValueOnce(refused("x", 409, "not_connected"));
    await click("Send test message");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Send a message to the agent in WhatsApp first, then try again.");
    fixture.api.mockResolvedValueOnce({ sent: true });
    await click("Send test message");
    expect(fixture.api).toHaveBeenLastCalledWith(`${BASE}/test`, { method: "POST" });
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Test message sent. Look for it in WhatsApp.");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("tells a person who is not the owner that only the owner can change WhatsApp", async () => {
    await open({ state: "connected", canUndo: false });
    fixture.api.mockRejectedValueOnce(refused("x", 403, "forbidden"));
    await click("Send test message");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Only the owner of this Seira can change WhatsApp.");
  });

  it("removes the key and brings it back with Undo", async () => {
    await open({ state: "connected", canUndo: false });
    fixture.api.mockResolvedValueOnce({ removed: true, undoMs: 60_000 });
    await click("Remove");
    expect(fixture.api).toHaveBeenLastCalledWith(BASE, { method: "DELETE" });
    expect(host.querySelector('[data-panel-row="whatsapp-agent"]')?.textContent).toContain("Not set up");
    expect(button("Undo")).toBeTruthy();
    fixture.api.mockResolvedValueOnce({ available: true, state: "connected", canUndo: false });
    await click("Undo");
    expect(fixture.api).toHaveBeenLastCalledWith(`${BASE}/restore`, { method: "POST" });
    expect(host.querySelector('[data-panel-row="whatsapp-agent"]')?.textContent).toContain("Connected");
    expect(button("Undo")).toBeUndefined();
  });

  it("hides Undo when its time runs out", async () => {
    await open({ state: "connected", canUndo: false });
    vi.useFakeTimers();
    fixture.api.mockResolvedValueOnce({ removed: true, undoMs: 5_000 });
    await click("Remove");
    expect(button("Undo")).toBeTruthy();
    await act(async () => { vi.advanceTimersByTime(5_001); });
    expect(button("Undo")).toBeUndefined();
  });

  it("explains an Undo that came too late", async () => {
    await open({ state: "not_set_up", canUndo: true });
    fixture.api.mockRejectedValueOnce(refused("x", 410, "undo_expired"));
    await click("Undo");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("It is too late to undo. Connect WhatsApp again.");
  });
});
