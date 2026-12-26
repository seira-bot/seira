// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GuestEditing, GuestSessionStatus } from "../../../shared/document-guests";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DOC = "doc_0123456789abcdef", PATH = `/api/documents/${DOC}/guests`;
const fixture = vi.hoisted(() => ({
  on: true, admin: true as boolean | null, calls: [] as Array<{ method: string; path: string; body: Record<string, unknown> }>, frames: new Set<(frame: object) => void>(),
  answer: (_method: string, _path: string, _body: Record<string, unknown>): unknown => null,
}));
class FakeApiError extends Error {
  status: number; body?: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) { super("server words"); this.status = status; this.body = body; }
}
const api = async (path: string, init?: { method?: string; body?: string }) => {
  const method = init?.method ?? "GET", body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
  fixture.calls.push({ method, path, body });
  return fixture.answer(method, path, body);
};
vi.mock("../../../shared/document-guests", async (original) => {
  const real = await original<object>();
  return { ...real, get GUEST_EDITING() { return fixture.on; } };
});
vi.mock("@/state/api", () => ({ api, ApiError: FakeApiError }));
vi.mock("@/state/store", () => ({ api, ApiError: FakeApiError, useStore: () => ({ state: { config: {} }, dispatch: () => {} }) }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/lib/live-events", () => ({ listenLiveFrames: ({ onFrame }: { onFrame: (frame: object) => void }) => { fixture.frames.add(onFrame); return () => fixture.frames.delete(onFrame); } }));

const { ShareCopy } = await import("./ShareCopy");
const { GuestEditingLine } = await import("./GuestEditing");
const { GuestEditingHint } = await import("../onboarding/GuidedTour");

const open = (more: Partial<GuestSessionStatus> = {}): GuestSessionStatus => ({ state: "open", connected: true, editors: 0, ...more });
const found = (...texts: string[]) => texts.map((text, at) => ({ block: `b${at}`, text }));
let host: HTMLElement, root: Root, state: GuestEditing, change: (method: string, path: string, body: Record<string, unknown>) => unknown;
beforeEach(() => {
  Object.assign(fixture, { on: true, admin: true, calls: [] });
  state = { offered: true, team: false, checking: false, status: null };
  change = () => state;
  fixture.answer = (method, path, body) => {
    if (path.endsWith("/share")) return { copy: null, choices: ["link"] };
    if (!path.startsWith(PATH)) throw new Error(`unexpected ${method} ${path}`);
    return method === "GET" ? state : change(method, path, body);
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); fixture.frames.clear(); vi.useRealTimers(); });

const button = (name: string) => [...document.body.querySelectorAll("button")].find((one) => one.textContent === name || one.getAttribute("aria-label") === name);
const click = (name: string) => act(async () => { button(name)!.click(); });
const share = async (kind: "document" | "sheet" = "document") => {
  await act(async () => root.render(createElement(ShareCopy, { origin: { kind, id: DOC }, title: "Brief", seq: 3 })));
  await click("Share");
};
const section = () => document.body.querySelector<HTMLElement>("[data-guest-editing]");
const line = () => act(async () => root.render(createElement(GuestEditingLine, { documentId: DOC })));
const tell = () => act(async () => { for (const listener of fixture.frames) listener({ kind: "document.guests", documentId: DOC, threadId: "t" }); });
const guestCalls = () => fixture.calls.filter((one) => one.path.startsWith(PATH));
const posts = () => guestCalls().filter((one) => one.method !== "GET");

describe("Let people edit in Share", () => {
  it("is not there, and asks the server nothing, while the constant is off", async () => {
    fixture.on = false;
    state = { ...state, status: open() };
    await share();
    expect(section()).toBeNull();
    expect(document.body.textContent).not.toContain("Let people edit");
    await click("Close");
    await line();
    expect(host.textContent).toBe("");
    await act(async () => root.render(createElement(GuestEditingHint)));
    expect(host.textContent).toBe("");
    expect(guestCalls()).toEqual([]);
  });

  it("is not there for a sheet, and not where the server doesn't offer it", async () => {
    await share("sheet");
    expect(guestCalls()).toEqual([]);
    await click("Close");
    state = { ...state, offered: false };
    await share();
    expect(section()).toBeNull();
  });

  it("says what a guest's text means for the bots before it starts, then shows that it is on, and stops", async () => {
    await share();
    expect(section()!.textContent).toContain("The hosting service can read the document");
    expect(section()!.textContent).toContain("a bot with Full access keeps it");
    change = () => (state = { ...state, status: open({ editors: 2 }) });
    await click("Let people edit");
    expect(posts()).toEqual([{ method: "POST", path: PATH, body: { seq: 3 } }]);
    expect(section()!.textContent).toContain("People you invited can edit now. 2 people are editing.");
    change = () => (state = { ...state, status: open({ state: "ending" }) });
    await click("Stop editing");
    expect(posts().at(-1)).toMatchObject({ method: "DELETE", path: PATH });
    expect(section()!.textContent).toContain("The page may still show until the service confirms it.");
    state = { ...state, status: null };
    await tell();
    expect(section()!.textContent).not.toContain("Editing by guests has ended.");
    expect(button("Let people edit")).toBeDefined();
  });

  it("says what it means on a Team Cloud", async () => {
    state = { ...state, team: true };
    await share();
    expect(section()!.textContent).toContain("bots in this chat can no longer change documents");
    expect(section()!.textContent).not.toContain("Full access");
  });

  it("names what was found, starts only after the person allows it, and keeps what they allowed before", async () => {
    await share();
    const answers = [{ found: found("hunter2hunter2"), more: 1 }, { found: found("-----BEGIN PRIVATE KEY-----"), more: 0 }];
    change = () => { const next = answers.shift(); if (next) throw new FakeApiError(409, { code: "secrets", ...next }); return (state = { ...state, status: open() }); };
    await click("Let people edit");
    expect(section()!.querySelector('[role="alert"]')!.textContent).toContain("hunter2hunter2");
    expect(section()!.textContent).toContain("And 1 more");
    expect(section()!.textContent).not.toContain("private key");
    await click("Allow this text and start");
    expect(section()!.textContent).toContain("Remove the whole key instead of allowing it");
    await click("Allow this text and start");
    expect(posts().map((one) => one.body.allow)).toEqual([undefined, ["hunter2hunter2"], ["hunter2hunter2", "-----BEGIN PRIVATE KEY-----"]]);
    expect(section()!.dataset.guestEditing).toBe("open");
  });

  it("shows a held version when the server tells of it, and that it is checked again once allowed", async () => {
    state = { ...state, status: open() };
    await share();
    state = { ...state, status: open({ held: { found: found("hunter2hunter2"), more: 0, failed: false } }) };
    await tell();
    expect(section()!.textContent).toContain("Your last change waits, because it adds what looks like a password or key.");
    change = () => (state = { ...state, status: open({ held: { found: [], more: 0, failed: false } }) });
    await click("Allow this text");
    expect(posts()).toEqual([{ method: "POST", path: `${PATH}/allow`, body: { allow: ["hunter2hunter2"] } }]);
    expect(section()!.textContent).toContain("Checking your last change again…");
    expect(button("Allow this text")).toBeUndefined();
    state = { ...state, status: open() };
    await tell();
    expect(section()!.textContent).not.toContain("Checking");
    state = { ...state, status: open({ held: { found: found("hunter2hunter2"), more: 0, failed: false } }) };
    await tell();
    expect(button("Allow this text"), "what the server doesn't count as allowed can be allowed again").toBeDefined();
  });

  it("shows a check that began elsewhere, with a way to cancel it, and sees when it is over", async () => {
    vi.useFakeTimers();
    state = { ...state, checking: true };
    await share();
    expect(section()!.textContent).toContain("Looking for passwords and keys…");
    expect(button("Let people edit")!.disabled).toBe(true);
    expect(button("Cancel")).toBeDefined();
    state = { ...state, checking: false, status: open() };
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(section()!.dataset.guestEditing).toBe("open");
    expect(button("Cancel")).toBeUndefined();
  });

  it("says why a version waits when the check itself failed, with nothing to allow", async () => {
    state = { ...state, status: open({ held: { found: [], more: 0, failed: true } }) };
    await share();
    expect(section()!.textContent).toContain("make the document shorter or stop editing");
    expect(button("Allow this text")).toBeUndefined();
    expect(button("Stop editing")).toBeDefined();
  });

  it("can be cancelled while it checks", async () => {
    await share();
    const answer = Promise.withResolvers<unknown>();
    change = (method) => (method === "POST" ? answer.promise : state);
    await click("Let people edit");
    expect(section()!.textContent).toContain("Looking for passwords and keys…");
    await click("Cancel");
    expect(posts().at(-1)!.method).toBe("DELETE");
    await act(async () => answer.reject(new FakeApiError(409, { code: "cancelled" })));
    expect(section()!.dataset.guestEditing).toBe("off");
    expect(button("Let people edit")!.disabled).toBe(false);
  });

  it("says in its own words why something didn't work", async () => {
    await share();
    for (const [code, words] of [["guest_limit", "5 documents at a time"], ["document_changed", "The document changed."], ["check_failed", "couldn't be checked"], ["odd", "That didn't work."]] as const) {
      change = () => { throw new FakeApiError(409, { code }); };
      await click("Let people edit");
      expect(section()!.textContent, code).toContain(words);
    }
    state = { ...state, status: open() };
    await tell();
    change = () => { state = { ...state, status: open({ state: "ending" }) }; throw new FakeApiError(500, { code: "stop_unsaved" }); };
    await click("Stop editing");
    expect(section()!.textContent).toContain("couldn't save that");
    expect(button("Stop editing")!.disabled).toBe(false);
  });

  it("reads the state again now and then while editing is on", async () => {
    vi.useFakeTimers();
    state = { ...state, status: open() };
    await share();
    state = { ...state, status: open({ connected: false }) };
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(section()!.textContent).toContain("the service can't be reached");
  });
});

it("shows a line over the open document while guests can edit it, when a change waits, and when the service ended it", async () => {
  await line();
  expect(host.textContent).toBe("");
  state = { ...state, status: open() };
  await tell();
  expect(host.textContent).toBe("Invited people can edit this document.");
  state = { ...state, status: open({ held: { found: found("x"), more: 0, failed: false } }) };
  await tell();
  expect(host.textContent).toContain("Open Share to look at it.");
  state = { ...state, status: null };
  await tell();
  expect(host.textContent).toBe("Editing by guests has ended.");
});

it("tells an admin in the tour, and only an admin", async () => {
  const hint = () => act(async () => root.render(createElement(GuestEditingHint, { key: String(fixture.admin) })));
  await hint();
  expect(host.textContent).toContain("then Let people edit");
  fixture.admin = false;
  await hint();
  expect(host.textContent).toBe("");
});
