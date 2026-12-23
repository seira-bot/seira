// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ClonePasskey, CloneSourceView } from "../../shared/clone";
import { setLocale } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { CloneServerSettings } from "./CloneServerSettings";

const fixture = vi.hoisted(() => ({ api: vi.fn(), signIn: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...(await original<typeof import("@/state/store")>()), api: fixture.api }));
vi.mock("@/lib/passkeys", () => ({ signInWithPasskey: fixture.signIn }));

const NEW = "https://new.example.test";
const base: CloneSourceView = { operation: "op1", state: "reserved", address: NEW, target: "staged", waitsFor: [], copy: null, needs: [] };
const frozen: CloneSourceView = { ...base, state: "frozen" };
/** What the server holds. A step changes it, as the real one does. */
let clone: CloneSourceView | null;
let passkey: ClonePasskey;
let steps: Record<string, () => unknown>;
let reading: () => unknown;
let host: HTMLDivElement;
let root: Root;

const refused = (status: number, error: string) => new ApiError(error, status, { error });
const open = (props: { sought?: boolean; quiet?: boolean } = {}) => act(async () => { root.render(createElement(CloneServerSettings, props)); });
const text = () => document.body.textContent ?? "";
const button = (name: string) => [...document.querySelectorAll("button")].find((one) => one.textContent === name);
const press = (name: string) => act(async () => { expect(button(name), name).toBeTruthy(); button(name)!.click(); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const answer = async (name: string) => { await wait(600); await press(name); };
const sent = () => fixture.api.mock.calls.filter(([, init]) => init?.method === "POST").map(([path, init]) => [path.replace("/api/clone/", ""), JSON.parse(init.body)]);
const reads = () => fixture.api.mock.calls.filter(([path, init]) => path === "/api/clone" && !init?.method).length;
const type = (selector: string, value: string) => act(async () => {
  const field = document.querySelector<HTMLInputElement>(selector)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  clone = null;
  passkey = "ready";
  steps = {};
  reading = () => ({ clone, passkey });
  fixture.signIn.mockReset().mockImplementation(async () => { passkey = "ready"; return { ok: true, value: null }; });
  fixture.api.mockReset().mockImplementation(async (path: string) => {
    if (path === "/api/workspace-backup/sizes") return { parts: { chats: 3 * 1024 ** 3 }, total: 3 * 1024 ** 3, canLeaveOut: [] };
    if (path === "/api/clone") return reading();
    steps[path.replace("/api/clone/", "")]?.();
    return { clone };
  });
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

describe("before a clone", () => {
  it("stays away in the simple look and where the server has no such route, unless the person looks for it", async () => {
    await open({ quiet: true });
    expect(host.innerHTML).toBe("");
    reading = () => { throw refused(404, "not found"); };
    await act(async () => root.unmount());
    root = createRoot(host);
    await open();
    expect(host.innerHTML).toBe("");
    await open({ sought: true });
    expect(text()).toContain("can't be cloned from here");
  });

  it("sends a person without an admin's browser sign-in to the browser", async () => {
    reading = () => { throw refused(403, "Only an admin"); };
    await open();
    expect(text()).toContain(`Open ${window.location.origin} in your browser`);
    expect(document.querySelectorAll("button")).toHaveLength(0);
  });

  it("asks the new server with its address and code, and keeps the form with the reason when that fails", async () => {
    await open();
    await press("Clone…");
    expect(text()).toContain("at least 24 hours ago");
    await type("[data-clone-address]", ` ${NEW} `);
    await type("[data-clone-code]", "ABCD-EFGH-JKLM");
    steps.reserve = () => { throw refused(409, "The new server isn't empty: it holds 2 bots."); };
    await press("Next");
    expect(document.querySelector("[role=dialog] [role=alert]")?.textContent).toContain("isn't empty");
    steps.reserve = () => { clone = base; };
    await press("Next");
    expect(sent().at(-1)).toEqual(["reserve", { address: NEW, code: "ABCD-EFGH-JKLM" }]);
    expect(document.querySelector("[role=dialog]")).toBeNull();
    for (const said of [`${NEW} is ready`, "Nothing has stopped yet", "About 3.0 GB", "AI accounts, saved credentials, connected apps", "arrive paused", "go back to their first values"]) expect(text()).toContain(said);
  });
});

describe("before the old server stops", () => {
  it("asks first, takes the passkey and only then stops", async () => {
    clone = base;
    passkey = "sign-in";
    await open();
    await press("Stop and copy…");
    expect(text()).toContain("Your browser asks for your passkey first.");
    await press("Stop and copy");
    expect(sent()).toEqual([]);
    steps.confirm = () => { clone = { ...frozen, copy: { step: "export", sent: 0, total: null } }; };
    await answer("Stop and copy");
    expect(fixture.signIn).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual([["confirm", { operation: "op1", leaveOut: false }]]);
    expect(text()).toContain("Making the copy");
  });

  it("says plainly that a passkey is too new, or wasn't used, and stops nothing", async () => {
    clone = base;
    passkey = "sign-in";
    fixture.signIn.mockImplementationOnce(async () => { passkey = "new"; return { ok: true, value: null }; });
    await open();
    await press("Stop and copy…");
    await answer("Stop and copy");
    expect(document.querySelector("[role=alert]")?.textContent).toContain("24 hours after you added it");
    fixture.signIn.mockResolvedValueOnce({ ok: false, cancelled: true });
    await press("Stop and copy…");
    await answer("Stop and copy");
    expect(document.querySelector("[role=alert]")?.textContent).toContain("nothing changed");
    expect(sent()).toEqual([]);
  });

  it("offers only a cancel, without a passkey, once the new server doesn't wait any more", async () => {
    clone = { ...base, target: "expired" };
    passkey = "sign-in";
    await open();
    expect(text()).toContain("doesn't wait for this clone any more");
    expect(button("Stop and copy…")).toBeUndefined();
    steps.undo = () => { clone = { ...base, state: "cancelled", target: null }; };
    await press("Cancel");
    expect(fixture.signIn).not.toHaveBeenCalled();
    expect(sent()).toEqual([["undo", { operation: "op1" }]]);
    expect(text()).toContain("The last clone was cancelled.");
  });
});

describe("while it copies", () => {
  it("shows each step and how far it is, also in the simple look, and says when the new server is silent", async () => {
    clone = { ...frozen, copy: { step: "send", sent: 512 * 1024 ** 2, total: 1024 ** 3 } };
    await open({ quiet: true });
    expect(document.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow")).toBe("50");
    expect(text()).toContain("512.0 MB of 1.0 GB (50%)");
    clone = { ...frozen, target: "unreachable", copy: { step: "install", sent: 1, total: 1 } };
    await wait(2_000);
    expect(text()).toContain("puts the data in place");
    expect(text()).toContain("Check that it runs");
    clone = { ...frozen, target: "committed", committed: true, needs: [{ kind: "routines-on", count: 3 }, { kind: "webhooks-on", count: 1 }] };
    await wait(2_000);
    expect(text()).toContain(`${NEW} works now`);
    expect(text()).toContain("Routines to turn on again there: 3");
    expect(text()).toContain("Webhooks to turn on again there: 1");
    // It worked for weeks, and is silent for a moment: an undo still leaves that work behind.
    clone = { ...frozen, target: "unreachable", committed: true };
    await wait(10_000);
    expect(text()).toContain(`${NEW} works now`);
    expect(text()).toContain("Check that it runs");
    await press("Undo…");
    expect(text()).toContain("What happened on the new server since then is not copied back");
  });

  it("keeps what it knew when this server doesn't answer", async () => {
    clone = { ...frozen, copy: { step: "export", sent: 0, total: null } };
    await open();
    reading = () => { throw new TypeError("Failed to fetch"); };
    await wait(2_000);
    expect(text()).toContain("Making the copy");
    expect(text()).toContain("This is how it was last.");
    reading = () => ({ clone, passkey });
    await wait(2_000);
    expect(text()).not.toContain("This is how it was last.");
  });

  it("says of an undo that it waits for the new server, and may leave work behind", async () => {
    clone = { ...frozen, target: "unreachable", copy: { step: "start", sent: 1, total: 1 } };
    await open();
    await press("Undo…");
    expect(text()).toContain("once the new one says that it stopped");
    expect(text()).toContain("If the new one worked already");
  });

  it("drops the word of a lost answer once the clone went on", async () => {
    clone = base;
    await open();
    await press("Stop and copy…");
    steps.confirm = () => { throw new TypeError("Failed to fetch"); };
    await answer("Stop and copy");
    expect(text()).toContain("No answer came");
    clone = { ...frozen, copy: { step: "export", sent: 0, total: null } };
    await wait(10_000);
    expect(text()).toContain("Making the copy");
    expect(text()).not.toContain("No answer came");
  });

  it("goes on after a stop, and leaves files out only when the person says so", async () => {
    clone = { ...frozen, copy: { step: "export", sent: 0, total: null }, problem: "1 item cannot be backed up:\n- Cannot read file: notes/a.txt", canLeaveOut: true };
    await open();
    expect(document.querySelector("[role=alert]")?.textContent).toContain("notes/a.txt");
    await press("Go on");
    await press("Leave them out");
    expect(sent()).toEqual([["confirm", { operation: "op1", leaveOut: false }], ["confirm", { operation: "op1", leaveOut: true }]]);
    clone = { ...clone, canLeaveOut: undefined };
    await wait(10_000);
    expect(button("Leave them out")).toBeUndefined();
  });
});

describe("the undo", () => {
  it("says what is lost, and shows why the new server hasn't stopped until it has", async () => {
    clone = { ...frozen, target: "committed", committed: true };
    await open();
    await press("Undo…");
    expect(text()).toContain("is not copied back");
    steps.undo = () => { clone = { ...frozen, undoing: true, target: "unreachable", problem: "The new server didn't answer." }; };
    await answer("Undo the clone");
    clone = { ...clone, problem: undefined };
    await wait(2_000);
    expect(document.querySelector("[role=alert]")?.textContent).toBe("The new server didn't answer.");
    steps.undo = () => { clone = { ...frozen, state: "resumed", target: null }; };
    await press("Finish the undo");
    expect(text()).toContain("This server works again.");
    expect(document.querySelector("[role=alert]")).toBeNull();
    const before = reads();
    await wait(60_000);
    expect(reads()).toBe(before);
  });

  it("shows the outcome when only the answer was lost", async () => {
    clone = { ...frozen, target: "committed", committed: true };
    await open();
    await press("Undo…");
    steps.undo = () => { clone = { ...frozen, state: "resumed", target: null }; throw new TypeError("Failed to fetch"); };
    await answer("Undo the clone");
    expect(text()).toContain("This server works again.");
    expect(text()).not.toContain("No answer came");
  });
});
