// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ calls: [] as Array<{ path: string; body?: unknown }>, view: null as unknown, answer: null as unknown }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("../../state/api", () => ({
  api: vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") server.calls.push({ path, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return path.startsWith("/api/bots/") ? server.answer : path.startsWith("/api/notifications") ? { ok: true } : server.view;
  }),
}));

import { reducer, initialState, StoreContext, type Action, type AppState, type Bot, type Group, type Task } from "@/state/store";
import { setNeedsYou } from "@/state/needs-you";
import { closeInbox, currentInboxPanel, openInbox, setInboxView } from "@/state/inbox";
import { setInboxEveryEvent } from "@/lib/notification-preferences";
import { setAdvancedMode } from "@/lib/interface-mode";
import { INBOX_NOW, approvalRow, inboxView, questionRow, reportRow } from "@/testing/inbox-fixture";
import type { NotificationLogEntry } from "../../../shared/notification";
import { SidebarInboxRow } from "../SidebarInboxRow";
import { InboxPanel } from "./InboxPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REPLIED = INBOX_NOW - 30 * 60_000;
const tasks = (unread: boolean): Task[] => [
  { threadId: "scout-main", title: "Launch page", createdAt: 1 },
  { threadId: "scout-work", title: "Speed check", createdAt: 1, updatedAt: REPLIED, unread },
];
const scout = (unread: boolean) => ({ id: "scout", name: "Scout", threadId: "scout-main", color: "green", tasks: tasks(unread), messages: [] }) as unknown as Bot;
const room = (unread: boolean) => ({ id: "room", name: "Launch room", threadId: "room-main", memberIds: ["scout"], messages: [], unread, createdAt: 1,
  tasks: [{ threadId: "room-main", title: "Kickoff", createdAt: 1, updatedAt: REPLIED - 60_000, unread }] }) as unknown as Group;
const finished: NotificationLogEntry = { id: "finished", kind: "done", at: REPLIED, read: false, botId: "scout", botName: "Scout", threadId: "scout-work", title: "Scout finished", body: "Two pages are slow." };

let root: Root, state: AppState;
const actions: Action[] = [];
const dispatch = (action: Action) => { actions.push(action); state = reducer(state, action); };
const draw = (child: ReactElement = createElement(InboxPanel)) => act(async () => {
  root.render(createElement(StoreContext.Provider, { value: { state, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, child));
});
const click = async (selector: string) => { await act(async () => { document.querySelector<HTMLElement>(selector)!.click(); }); await draw(); };
const news = () => [...document.querySelectorAll<HTMLElement>('[data-tab="info"]')].map((row) => row.dataset.inboxRow ?? row.dataset.inboxEvent ?? row.dataset.inboxThread);
const waiting = async () => {
  await draw(createElement(SidebarInboxRow, { icons: false, large: false, running: false }));
  const count = document.querySelector<HTMLElement>("[data-sidebar-inbox]")!.dataset.sidebarInbox;
  await draw();
  return [count, document.querySelector("[data-inbox-tab-count]")!.textContent];
};

beforeEach(() => {
  localStorage.clear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  server.calls.length = 0;
  server.answer = {};
  actions.length = 0;
  state = { ...initialState, bots: [scout(true)], groups: [] };
  const view = inboxView([approvalRow, questionRow, reportRow]);
  server.view = view;
  setInboxView(view);
  openInbox();
});
afterEach(() => {
  act(() => root.unmount());
  setInboxEveryEvent(false);
  setAdvancedMode(false);
  closeInbox();
  setInboxView(null);
  setNeedsYou(null);
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("a thread with an unread reply under For your info", () => {
  it.each([false, true])("appears by its time, opens its thread and leaves once read (advanced %s)", async (advanced) => {
    setAdvancedMode(advanced);
    state = { ...state, bots: [scout(false)] };
    await draw();
    expect(news()).toEqual([reportRow.id]);
    state = { ...state, bots: [scout(true)] };
    await draw();
    expect(news()).toEqual(["scout-work", reportRow.id]);
    const row = document.querySelector<HTMLElement>("[data-inbox-thread]")!;
    expect(row.textContent).toContain("Scout");
    expect(row.textContent).toContain("Speed check");
    await click("[data-inbox-thread]");
    expect(actions).toContainEqual({ type: "switchTask", botId: "scout", threadId: "scout-work" });
    state = { ...state, bots: [scout(false)] };
    await draw();
    expect(news()).toEqual([reportRow.id]);
  });

  it("never adds to the Needs you number", async () => {
    expect(await waiting()).toEqual(["2", "2"]);
    state = { ...state, bots: [scout(false)] };
    expect(await waiting()).toEqual(["2", "2"]);
  });

  it("is one row for one reply with Show every event on, and none once it is read", async () => {
    state = { ...state, notifications: [finished] };
    await draw();
    expect(news()).toEqual(["scout-work", reportRow.id]);
    setInboxEveryEvent(true);
    await draw();
    expect(news()).toEqual(["finished", reportRow.id]);
    state = { ...state, notifications: [{ ...finished, read: true }] };
    await draw();
    expect(news(), "its event read on another device").toEqual(["finished", reportRow.id]);
    expect(document.querySelector('[data-inbox-event="finished"]')!.hasAttribute("data-unread")).toBe(true);
    state = { ...state, bots: [scout(false)] };
    await draw();
    expect(news()).toEqual(["finished", reportRow.id]);
    expect(document.querySelector("[data-inbox-panel] [data-unread]:not([data-tab=needs-you])")).toBeNull();
    state = { ...state, bots: [scout(true)], notifications: [] };
    await draw();
    expect(news(), "a reply with no event, as from a muted bot").toEqual(["scout-work", reportRow.id]);
  });

  it("covers group chats, and the bot filter and the search find a thread", async () => {
    state = { ...state, groups: [room(true)] };
    setInboxEveryEvent(true);
    await draw();
    expect(news()).toEqual(["scout-work", "room-main", reportRow.id]);
    const select = document.querySelector<HTMLSelectElement>("[data-inbox-bot-filter]")!;
    await act(async () => { select.value = "scout"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(news()).toEqual(["scout-work"]);
    await act(async () => { select.value = "all"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    const search = document.querySelector<HTMLInputElement>("input[type=search]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "kickoff");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(news()).toEqual(["room-main"]);
    await click("[data-inbox-thread]");
    expect(actions).toContainEqual({ type: "select", id: "room", thread: "room-main" });
  });

  it("is read by Mark all as read, which goes away with the last unread thing", async () => {
    act(() => setInboxView(inboxView([questionRow, reportRow])));
    server.answer = { bot: { id: "scout", tasks: tasks(false), unread: false } };
    await draw();
    await click("[data-inbox-mark-all]");
    expect(server.calls).toEqual([{ path: "/api/bots/scout/read", body: { threadId: "scout-work" } }]);
    expect(news()).toEqual([reportRow.id]);
    expect(document.querySelector("[data-inbox-mark-all]")).toBeNull();
  });

  it("closes the sheet on a phone, so the thread shows", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} }));
    await draw();
    expect(document.querySelector('[data-inbox-panel="sheet"] [data-inbox-thread]')).not.toBeNull();
    await click("[data-inbox-thread]");
    expect(currentInboxPanel().open).toBe(false);
  });
});

it("lists what needs a fix under Needs you, above For your info", async () => {
  setNeedsYou([{ kind: "failed-run", id: "run", at: INBOX_NOW, botId: "scout", routineId: "weekly", threadId: "run-1", text: "Weekly report" }]);
  act(() => setInboxView(inboxView([reportRow])));
  await draw();
  const order = [...document.querySelectorAll<HTMLElement>("[data-inbox-section], [data-inbox-fixes], [data-inbox-row], [data-inbox-thread]")]
    .map((one) => one.dataset.inboxSection ?? (one.matches("[data-inbox-fixes]") ? "fixes" : "row"));
  expect(order).toEqual(["decisions", "fixes", "news", "row", "row"]);
});
