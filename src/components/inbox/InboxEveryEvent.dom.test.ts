// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ calls: [] as string[], view: null as unknown }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("../../state/api", () => ({
  api: vi.fn(async (path: string, init?: RequestInit) => {
    server.calls.push(`${init?.method ?? "GET"} ${path}`);
    return path.startsWith("/api/notifications") ? { ok: true } : server.view;
  }),
}));

import { reducer, initialState, StoreContext, type Action, type AppState, type Bot } from "@/state/store";
import { setNeedsYou } from "@/state/needs-you";
import { closeInbox, currentInboxPanel, openInbox, setInboxView } from "@/state/inbox";
import { setInboxEveryEvent } from "@/lib/notification-preferences";
import { INBOX_NOW, approvalRow, inboxView, questionRow, reportRow } from "@/testing/inbox-fixture";
import type { NotificationLogEntry, NotifyKind } from "../../../shared/notification";
import type { InboxRow } from "../../../shared/inbox";
import { SidebarInboxRow } from "../SidebarInboxRow";
import { InboxPanel } from "./InboxPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const event = (id: string, kind: NotifyKind, minutes: number, over: Partial<NotificationLogEntry> = {}): NotificationLogEntry =>
  ({ id, kind, at: INBOX_NOW - minutes * 60_000, read: false, botId: "scout", botName: "Scout", threadId: "scout-work", title: "Scout finished", body: `Body ${id}`, ...over });
const messageRow: InboxRow = { id: "line-message", kind: "message", tab: "info", unread: true, at: INBOX_NOW - 65 * 60_000, replies: true, from: { name: "Scout", botId: "scout" },
  origin: { botId: "scout", threadId: "scout-main", title: "Launch page" }, text: "The launch moved to Friday." };
const EVENTS = [
  event("asked", "question", 20, { threadId: "scout-main", title: "Scout has a question", body: "Which landing page should I rewrite?", requestId: "req-question" }),
  event("finished", "done", 30, { body: "**Two pages** are slow." }),
  event("told", "mention", 65, { threadId: "scout-main", title: "Message from Scout", body: "The launch moved to Friday." }),
  event("reported", "done", 180, { botId: "reporter", botName: "Reporter", threadId: "rep-daily", title: "Reporter finished", body: "Daily digest: 3 new leads, 1 reply waiting." }),
  event("failed", "turn-failed", 200, { botId: "reporter", botName: "Reporter", threadId: "rep-main", title: "Reporter failed", read: true }),
];
const bot = (id: string, name: string, tasks: Array<{ threadId: string; title: string; unread?: boolean }>) => ({ id, name, threadId: tasks[0]!.threadId, color: "green", tasks: tasks.map((task) => ({ createdAt: 1, ...task })), messages: [] }) as unknown as Bot;

let root: Root, state: AppState;
const actions: Action[] = [];
const dispatch = (action: Action) => { actions.push(action); state = reducer(state, action); };
const draw = (child: ReactElement = createElement(InboxPanel)) => act(async () => {
  root.render(createElement(StoreContext.Provider, { value: { state, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, child));
});
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const click = async (selector: string) => { await act(async () => { document.querySelector<HTMLElement>(selector)!.click(); }); await draw(); };
const listed = () => all("[data-inbox-row], [data-inbox-event], [data-inbox-thread]").map((row) => row.dataset.inboxRow ?? row.dataset.inboxEvent ?? row.dataset.inboxThread);
const pick = async (botId: string) => {
  const select = document.querySelector<HTMLSelectElement>("[data-inbox-bot-filter]")!;
  await act(async () => { select.value = botId; select.dispatchEvent(new Event("change", { bubbles: true })); });
};

beforeEach(() => {
  localStorage.clear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  server.calls.length = 0;
  actions.length = 0;
  state = { ...initialState, notifications: EVENTS, bots: [
    bot("scout", "Scout", [{ threadId: "scout-main", title: "Launch page" }, { threadId: "scout-work", title: "Speed check", unread: true }]),
    bot("reporter", "Reporter", [{ threadId: "rep-main", title: "Weekly" }, { threadId: "rep-daily", title: "Daily digest" }]),
  ] };
  const view = inboxView([approvalRow, questionRow, messageRow, reportRow]);
  server.view = view;
  setInboxView(view);
  openInbox();
});
afterEach(() => {
  act(() => root.unmount());
  setInboxEveryEvent(false);
  closeInbox();
  setInboxView(null);
  setNeedsYou(null);
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("every event under For your info", () => {
  const LINES = [approvalRow.id, questionRow.id, messageRow.id, reportRow.id, "scout-work"];

  it("lists the Inbox's lines and unread threads while it is off", async () => {
    await draw();
    expect(listed()).toEqual(LINES);
    expect(document.querySelector("[data-inbox-bot-filter]")).toBeNull();
    expect(document.body.textContent).not.toContain("Two pages are slow.");
  });

  it("is on for a person who had the notification feed on", async () => {
    setInboxEveryEvent(false);
    localStorage.clear();
    localStorage.setItem("seira-notification-feed", "1");
    await draw();
    expect(document.querySelector('[data-inbox-event="finished"]')).not.toBeNull();
  });

  it("adds each event once, newest first, and none that the Inbox already lists", async () => {
    setInboxEveryEvent(true);
    await draw();
    expect(listed()).toEqual([approvalRow.id, questionRow.id, "finished", messageRow.id, reportRow.id, "failed"]);
    const row = document.querySelector<HTMLElement>('[data-inbox-event="finished"]')!;
    expect(row.textContent).toContain("in Speed check");
    expect(row.textContent).toContain("Two pages are slow.");
    expect(row.textContent).not.toContain("**");
    expect(row.textContent).toContain("Done");
    expect(all("[data-inbox-section]").map((label) => label.textContent)).toEqual(["Needs your decision", "For your info"]);
  });

  it("shows a reply in a group chat's thread under its writer's name and opens that thread", async () => {
    setInboxEveryEvent(true);
    state = { ...state, groups: [{ id: "room", name: "Launch", threadId: "room-thread", memberIds: ["scout"], messages: [], tasks: [] }] as unknown as AppState["groups"],
      notifications: [event("replied", "thread-reply", 1, { threadId: "room-thread", groupId: "room", threadRootId: "root", fromPerson: "Ada", title: "Ada replied in a thread in Launch", body: "Ready." })] };
    await draw();
    const row = document.querySelector<HTMLElement>('[data-inbox-event="replied"]')!;
    expect(row.textContent).toContain("Ada");
    expect(row.textContent).not.toContain("Scout");
    expect(row.textContent).toContain("Thread reply");
    await click('[data-inbox-event="replied"]');
    expect(state.roomThreadRoot).toEqual({ threadId: "room-thread", rootId: "root" });
    expect(server.calls).toContain("POST /api/notifications/replied/read");
  });

  it("never changes what needs the person", async () => {
    const row = () => createElement(SidebarInboxRow, { icons: false, large: false, running: false });
    const count = () => document.querySelector<HTMLElement>("[data-sidebar-inbox]")!.dataset.sidebarInbox;
    await draw(row());
    expect(count()).toBe("2");
    setInboxEveryEvent(true);
    await draw(row());
    expect(count()).toBe("2");
    await draw();
    expect(document.querySelector("[data-inbox-tab-count]")!.textContent).toBe("2");
  });

  it("filters For your info to one bot and leaves the decisions", async () => {
    setInboxEveryEvent(true);
    await draw();
    expect(all("[data-inbox-bot-filter] option").map((option) => option.textContent)).toEqual(["All bots", "Reporter", "Scout"]);
    await pick("reporter");
    expect(listed()).toEqual([approvalRow.id, questionRow.id, reportRow.id, "failed"]);
    await pick("scout");
    expect(listed()).toEqual([approvalRow.id, questionRow.id, "finished", messageRow.id]);
    await pick("all");
    expect(listed()).toHaveLength(6);
  });

  it("finds an event by its words and its conversation", async () => {
    setInboxEveryEvent(true);
    await draw();
    const search = document.querySelector<HTMLInputElement>("input[type=search]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "speed slow");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(listed()).toEqual(["finished"]);
  });

  it("opens an event's conversation and marks it read", async () => {
    setInboxEveryEvent(true);
    await draw();
    await click('[data-inbox-event="finished"]');
    expect(server.calls).toContain("POST /api/notifications/finished/read");
    expect(actions).toContainEqual({ type: "switchTask", botId: "scout", threadId: "scout-work" });
    expect(document.querySelector('[data-inbox-event="finished"]')!.hasAttribute("data-unread")).toBe(false);
    server.calls.length = 0;
    await click('[data-inbox-event="failed"]');
    expect(server.calls.filter((call) => call.startsWith("POST")), "one that is read already is only opened").toEqual([]);
  });

  it("closes the sheet on a phone, so the conversation shows", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} }));
    setInboxEveryEvent(true);
    await draw();
    await click('[data-inbox-event="finished"]');
    expect(currentInboxPanel().open).toBe(false);
  });

  it("says so when an event's conversation is gone", async () => {
    setInboxEveryEvent(true);
    state = { ...state, notifications: [event("gone", "done", 1, { threadId: "deleted" })] };
    await draw();
    expect(document.querySelector('[data-inbox-event="gone"]')!.textContent).toContain("Scout finished");
    await click('[data-inbox-event="gone"]');
    expect(actions).toContainEqual({ type: "notice", notice: { kind: "thread-gone", botName: "Scout" } });
  });

  it("marks events read with the lines, and touches no event while they are not shown", async () => {
    await draw();
    await click("[data-inbox-mark-all]");
    expect(server.calls).toContain("POST /api/inbox/read-all");
    expect(server.calls).not.toContain("POST /api/notifications/read-all");
    setInboxEveryEvent(true);
    server.calls.length = 0;
    act(() => setInboxView(inboxView([{ ...messageRow, unread: false }])));
    await draw();
    await click("[data-inbox-mark-all]");
    expect(server.calls, "the lines are read already").not.toContain("POST /api/inbox/read-all");
    expect(server.calls).toContain("POST /api/notifications/read-all");
    expect(state.notifications.every((one) => one.read)).toBe(true);
  });

  it("offers Mark all as read while an answered ask is the only event the server has unread", async () => {
    state = { ...state, bots: state.bots.map((one) => ({ ...one, tasks: one.tasks!.map((task) => ({ ...task, unread: false })) })), notifications: [event("answered", "question", 5, { requestId: "req-answered" })] };
    act(() => { setInboxView(inboxView([])); setNeedsYou([]); });
    await draw();
    expect(document.querySelector("[data-inbox-mark-all]"), "events are not shown").toBeNull();
    setInboxEveryEvent(true);
    await draw();
    expect(document.querySelector('[data-inbox-event="answered"]')!.hasAttribute("data-unread")).toBe(false);
    await click("[data-inbox-mark-all]");
    expect(server.calls).toContain("POST /api/notifications/read-all");
    expect(document.querySelector("[data-inbox-mark-all]")).toBeNull();
  });

  it("turns on and off from Inbox options", async () => {
    await draw();
    const toggle = async () => { await click('button[aria-label="Inbox options"]'); await click('[data-menu-key="every-event"]'); };
    await toggle();
    expect(localStorage.getItem("seira-inbox-every-event")).toBe("1");
    expect(listed()).toContain("finished");
    await click('button[aria-label="Inbox options"]');
    expect(document.querySelector('[data-menu-key="every-event"][role="menuitemcheckbox"][aria-checked="true"] svg')).not.toBeNull();
    await click('[data-menu-key="every-event"]');
    expect(listed()).toEqual(LINES);
  });
});
