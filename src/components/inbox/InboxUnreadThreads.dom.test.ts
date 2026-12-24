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
import { api } from "@/state/api";
import { closeInbox, currentInboxPanel, doneAllInboxNews, doneInboxRow, openInbox, setInboxView } from "@/state/inbox";
import { setInboxEveryEvent } from "@/lib/notification-preferences";
import { setAdvancedMode, setInterfaceMode } from "@/lib/interface-mode";
import { INBOX_NOW, approvalRow, inboxView, questionRow, reportRow } from "@/testing/inbox-fixture";
import type { NotificationLogEntry } from "../../../shared/notification";
import type { InboxRow } from "../../../shared/inbox";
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
const search = (words: string) => act(async () => {
  const box = document.querySelector<HTMLInputElement>("input[type=search]")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, words);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});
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
    await search("kickoff");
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

  it("is also read by Mark all as read when a line stands for it, once for two clicks, but not a thread that is listed nowhere", async () => {
    const chief = { id: "chief", name: "Chief", threadId: "inbox", color: "red", tasks: [{ threadId: "inbox", title: "Inbox", createdAt: 1, updatedAt: REPLIED, unread: true }], messages: [] } as unknown as Bot;
    state = { ...state, bots: [scout(true), chief] };
    const about: InboxRow = { ...reportRow, id: "about", unread: true, beside: "nothing", origin: { botId: "scout", threadId: "scout-work", title: "Speed check" } };
    const show = (rows: InboxRow[]) => act(() => setInboxView({ ...inboxView(rows), unreadReply: false }));
    const reads = () => server.calls.filter((call) => call.path.startsWith("/api/bots/"));
    show([about]);
    await draw();
    expect(news()).toEqual(["about"]);
    await act(async () => { for (let click = 0; click < 2; click++) document.querySelector<HTMLElement>("[data-inbox-mark-all]")!.click(); });
    expect(reads()).toEqual([
      { path: "/api/bots/scout/read", body: { threadId: "scout-work" } }, { path: "/api/bots/chief/read", body: { threadId: "inbox" } },
    ]);
    server.calls.length = 0;
    show([{ ...about, tab: "done" }]);
    await draw();
    expect(news()).toEqual(["scout-work"]);
    await click("[data-inbox-mark-all]");
    expect(reads().map((call) => call.path)).toEqual(["/api/bots/scout/read"]);
  });

  it("reads the thread of a line marked done only when the server says that nothing else is unread there", async () => {
    const about = (beside: InboxRow["beside"]): InboxRow => ({ ...reportRow, id: "about", beside, origin: { botId: "scout", threadId: "scout-work", title: "Speed check" } });
    for (const [beside, paths] of [["nothing", ["/api/inbox/about/done", "/api/bots/scout/read"]], ["more", ["/api/inbox/about/done"]], ["reply", ["/api/inbox/about/done"]]] as const) {
      server.calls.length = 0;
      act(() => setInboxView(inboxView([about("nothing")])));
      server.view = inboxView([{ ...about(beside), tab: "done" }]);
      await act(async () => { doneInboxRow({ id: "about" }); });
      expect(server.calls.map((call) => call.path), beside).toEqual(paths);
    }
    server.calls.length = 0;
    const room: InboxRow = { ...about("nothing"), id: "room-line", origin: { botId: "scout", threadId: "room-main", groupId: "room", title: "Launch room" } };
    act(() => setInboxView(inboxView([about("nothing"), room])));
    server.view = inboxView([{ ...about("nothing"), tab: "done" }, { ...room, tab: "done" }]);
    await act(async () => { doneAllInboxNews(); });
    expect(server.calls.map((call) => call.path)).toEqual(["/api/inbox/done-all", "/api/bots/scout/read", "/api/groups/room/read"]);
  });

  it("asks for the lines again when a reply reaches a thread that was unread already", async () => {
    await draw();
    const reads = () => vi.mocked(api).mock.calls.filter(([path]) => path === "/api/inbox").length;
    const before = reads();
    state = { ...state, bots: [{ ...scout(true), tasks: tasks(true).map((task) => ({ ...task, updatedAt: REPLIED + 60_000 })) }] };
    await draw();
    expect(reads()).toBe(before + 1);
  });

  it("can be searched when only threads are listed, and says when none matches", async () => {
    act(() => setInboxView(inboxView([])));
    await draw();
    expect(document.querySelector("[data-inbox-empty]")).toBeNull();
    await search("speed");
    expect(news()).toEqual(["scout-work"]);
    await search("zebra");
    expect(news()).toEqual([]);
    expect(document.body.textContent).toContain("Nothing in the inbox matches.");
    expect(document.querySelector("[data-inbox-empty]")).toBeNull();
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
  await search("daily");
  expect(document.querySelector("[data-inbox-fixes]"), "a search looks through what is listed by its words").toBeNull();
  expect(news()).toEqual([reportRow.id]);
});

it("shows no empty state under a summary", async () => {
  state = { ...state, bots: [scout(false)] };
  const summary = { id: "sum", at: INBOX_NOW, by: { botId: "scout", name: "Scout" }, covers: [], items: [{ botId: "scout", threadId: "scout-main", title: "Launch", text: "It moved.", important: false, rowIds: [] }] };
  act(() => setInboxView({ ...inboxView([]), summary }));
  await draw();
  expect(document.querySelector("[data-inbox-empty]")).toBeNull();
  act(() => setInboxView(inboxView([])));
  await draw();
  expect(document.querySelector("[data-inbox-empty]")).not.toBeNull();
});

it.each([["simple", true], ["advanced", true], ["panel", false]] as const)("offers Active Threads in the sidebar where the sidebar has them (%s: %s)", async (mode, offered) => {
  setInterfaceMode(mode);
  await draw();
  await click('button[aria-label="Inbox options"]');
  expect(document.querySelector('[data-menu-key="every-event"]')).not.toBeNull();
  expect(document.querySelector('[data-menu-key="active-threads"]') !== null).toBe(offered);
});
