// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ calls: [] as Array<{ path: string; method: string; body?: any }>, answer: null as unknown, refusal: null as null | { status: number } }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("../../state/api", () => ({
  api: vi.fn(async (path: string, init?: RequestInit) => {
    server.calls.push({ path, method: init?.method ?? "GET", ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (server.refusal) throw Object.assign(new Error("There is no inbox here."), server.refusal);
    return server.answer;
  }),
}));

import { initialState, StoreContext, useStore, type AppState, type Bot } from "@/state/store";
import { closeInbox, currentInboxPanel, openInbox, readInboxLine, refreshInbox, setInboxView } from "@/state/inbox";
import { setTeamPeople } from "@/state/team-people";
import type { InboxRow, InboxView } from "../../../shared/inbox";
import { SidebarActiveThreads } from "../SidebarActiveThreads";
import { NeedsYouButton } from "../TeamOwner";
import { SidebarInboxRow } from "../SidebarInboxRow";
import { setAttentionPinned } from "./attention-pinned";
import { InboxPanel } from "./InboxPanel";
import { setAdvancedMode } from "@/lib/interface-mode";
import { useInboxRecentThreads } from "./recent-threads";
import { setNeedsYou } from "@/state/needs-you";
import { senderLabel, waitingCount } from "./inbox-view";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AT = Date.now() - 60_000;
const approval: InboxRow = {
  id: "card-a", kind: "ask", tab: "needs-you", unread: true, at: AT, from: { name: "Eli", botId: "eli" }, workingFor: { botId: "mira", name: "Mira" },
  origin: { botId: "eli", threadId: "eli-pricing", title: "Pricing work", messageId: "card-a" }, text: "Run: rm -rf ./build",
  card: { title: "Approval needed", subtitle: "Run: rm -rf ./build", options: ["Allow", "Deny"], requestId: "req-a", tool: "Bash", requestType: "permission" },
};
const question: InboxRow = {
  id: "card-q", kind: "ask", tab: "needs-you", unread: false, at: AT - 1, from: { name: "Eli", botId: "eli" },
  origin: { botId: "eli", threadId: "eli-launch", title: "Launch work", messageId: "card-q" }, text: "Which page?",
  card: { title: "A question", subtitle: "Which page?", options: ["Home", "Pricing"], requestId: "req-q", requestType: "question" },
};
const news: InboxRow = {
  id: "line-n", kind: "message", tab: "info", unread: true, replies: true, at: AT - 2, from: { name: "Noa", botId: "noa" },
  origin: { botId: "noa", threadId: "noa-main", title: "Noa", messageId: "line-n" }, text: "The report is ready.",
};
const roomNews: InboxRow = { ...news, id: "line-r", origin: { botId: "noa", threadId: "room-thread", groupId: "room", title: "Launch room", messageId: "line-r" } };
const read: InboxRow = { ...news, id: "line-read", unread: false };
const settled: InboxRow = { ...news, id: "line-done", tab: "done", unread: false };
const placeView = (rows: InboxRow[]): InboxView => ({ botId: null, threadId: null, rows, anchor: null });

let root: Root;
const dispatch = vi.fn();
const bot = (over: Partial<Bot>): Bot => ({ id: "eli", name: "Eli", threadId: "eli-main", tasks: [], ...over } as Bot);
const mount = (child: ReactElement, bots: Bot[] = [], state: Partial<AppState> = {}) => act(async () => {
  root.render(createElement(StoreContext.Provider,
    { value: { state: { ...initialState, bots, ...state } as AppState, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, child));
});
const click = (selector: string) => act(async () => { document.querySelector<HTMLElement>(selector)!.click(); });
const row = (props: Partial<Parameters<typeof SidebarInboxRow>[0]> = {}) => createElement(SidebarInboxRow, { icons: false, large: false, running: false, ...props });
const inboxButton = () => document.querySelector<HTMLElement>("[data-sidebar-inbox]");

beforeEach(() => {
  sessionStorage.clear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  server.calls.length = 0;
  server.refusal = null;
  server.answer = placeView([]);
  dispatch.mockClear();
  setTeamPeople(null);
  setAttentionPinned(false);
});
afterEach(() => {
  act(() => root.unmount());
  closeInbox();
  setInboxView(null);
  setNeedsYou(null);
  setTeamPeople(null);
  document.body.innerHTML = "";
  vi.useRealTimers();
  setAdvancedMode(false);
});

describe("the Inbox row", () => {
  it("counts what waits on the person, not news or anything settled", async () => {
    setInboxView(placeView([approval, question, news, read, settled]));
    await mount(row());
    expect(document.querySelector("[data-inbox-count]")?.textContent).toBe("2");
    expect(inboxButton()!.getAttribute("aria-label")).toBe("Inbox, 2 waiting");
    expect(waitingCount(null, placeView([approval, question, news, read, settled]))).toBe(2);
  });

  it("stays with no count when nothing waits, and before the list arrives", async () => {
    await mount(row());
    expect(inboxButton()!.textContent).toContain("Inbox");
    expect(document.querySelector("[data-inbox-count]")).toBeNull();
    setInboxView(placeView([read, settled]));
    await mount(row());
    expect(inboxButton()!.getAttribute("aria-label")).toBe("Inbox");
    expect(document.querySelector("[data-inbox-count]")).toBeNull();
  });

  it("opens and closes the inbox, and shows a dot while a bot is at work", async () => {
    setInboxView(placeView([]));
    await mount(row({ running: true }));
    expect(document.querySelector("[data-inbox-running]")).not.toBeNull();
    await click("[data-sidebar-inbox]");
    expect(currentInboxPanel().open).toBe(true);
    await click("[data-sidebar-inbox]");
    expect(currentInboxPanel().open).toBe(false);
    await mount(row({ running: false }));
    expect(document.querySelector("[data-inbox-running]")).toBeNull();
  });

  it("is a tile with the same count among the avatars", async () => {
    setInboxView(placeView([approval]));
    await mount(row({ icons: true }));
    expect(document.querySelector("[data-inbox-count]")?.textContent).toBe("1");
    setInboxView(placeView(Array.from({ length: 12 }, (_, index) => ({ ...approval, id: `a${index}`, card: { ...approval.card!, requestId: `req-${index}` } }))));
    await mount(row({ icons: true }));
    expect(document.querySelector("[data-inbox-count]")?.textContent).toBe("9+");
  });

  it("counts the server's list, and shows what has no line in the inbox", async () => {
    setInboxView(placeView([question]));
    setNeedsYou([
      { kind: "signed-out", id: "s", at: AT, instanceId: "claude", botIds: ["eli"] },
      { kind: "question", id: "same", at: AT, botId: "eli", threadId: "eli-launch", text: "Which page?" },
      { kind: "question", id: "own", at: AT, botId: "eli", threadId: "eli-main", text: "In their own chat" },
      { kind: "message", id: "m", at: AT, botId: "eli", threadId: "t", from: "Ada", text: "An inbox line" },
    ]);
    await mount(row());
    expect(document.querySelector("[data-inbox-count]")?.textContent).toBe("3");
    server.answer = placeView([question]);
    openInbox();
    await mount(createElement(InboxPanel), [bot({})]);
    expect(document.querySelector("[data-inbox-fixes]")?.textContent).toContain("Eli needs a fix");
    expect(document.querySelector("[data-inbox-fixes]")?.textContent).toContain("In their own chat");
    expect(document.querySelector("[data-inbox-fixes]")?.textContent).not.toContain("Which page?");
  });
});

describe("an older server, with no inbox off a team", () => {
  beforeEach(() => { server.refusal = { status: 404 }; });

  it("falls back to the tray and Needs you it showed before, and is not asked again", async () => {
    await refreshInbox();
    await mount(createElement("div", null, row(), createElement(SidebarActiveThreads, { entries: [], icons: false, phone: false, dispatch: vi.fn() })));
    expect(inboxButton(), "no row where there is no inbox").toBeNull();
    await click('[aria-label="Active Threads"]');
    expect(document.body.textContent).toContain("No active threads");
    setTeamPeople({ people: [], me: null, admin: true, needsYou: [{ kind: "question", id: "q", at: AT, botId: "eli", threadId: "t", text: "Which?" }] });
    await mount(createElement(NeedsYouButton));
    expect(document.querySelector("[data-needs-you]"), "Needs you stays on an older team's Cloud").not.toBeNull();
  });

  it("keeps the row when the server merely can't be reached", async () => {
    server.refusal = { status: 503 };
    await refreshInbox();
    await mount(row());
    expect(inboxButton()).not.toBeNull();
  });
});

describe("a place's inbox in the panel", () => {
  const panel = async (rows: InboxRow[], bots: Bot[] = []) => {
    server.answer = placeView(rows);
    setInboxView(placeView(rows));
    openInbox();
    await mount(createElement(InboxPanel), bots);
  };

  it.each([false, true])("keeps a read thread in its position until the Inbox closes (advanced %s)", async (advanced) => {
    setAdvancedMode(advanced);
    const first = { threadId: "first", title: "First thread", createdAt: 2, unread: true };
    const second = { threadId: "second", title: "Second thread", createdAt: 1, unread: true };
    await panel([], [bot({ tasks: [first, second] })]);
    const labels = () => Array.from(document.querySelectorAll<HTMLButtonElement>("[data-inbox-active] button:not([data-inbox-pin])"), (row) => row.getAttribute("aria-label"));
    expect(document.querySelector("[data-inbox-empty]")).toBeNull();
    expect(labels()).toEqual(["First thread · Eli · Unread", "Second thread · Eli · Unread"]);
    await click('[aria-label="First thread · Eli · Unread"]');
    await mount(createElement(InboxPanel), [bot({ tasks: [{ ...first, unread: false }, second] })]);
    expect(labels()).toEqual(["First thread · Eli · Read", "Second thread · Eli · Unread"]);
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "eli", threadId: "first" });

    await act(async () => closeInbox());
    await mount(createElement("div"));
    await panel([], [bot({ tasks: [{ ...first, unread: false }, second] })]);
    expect(labels()).toEqual(["Second thread · Eli · Unread"]);
  });

  it("shows the empty state when there are no decisions, news, active or recent threads", async () => {
    await panel([]);
    expect(document.querySelector("[data-inbox-empty]")?.textContent).toContain("Nothing for you yet.");
  });

  it("opens the exact thread from Recent and omits threads that are gone", async () => {
    server.answer = placeView([]);
    setInboxView(placeView([]));
    openInbox();
    await mount(createElement(InboxPanel, { recent: [
      { botId: "eli", threadId: "eli-recent" }, { botId: "eli", threadId: "deleted" },
    ] }), [bot({ tasks: [{ threadId: "eli-recent", title: "Recently opened", createdAt: 1 }] })]);
    const section = document.querySelector("[data-inbox-recent]")!;
    expect(section.querySelectorAll("button")).toHaveLength(1);
    expect(section.textContent).toContain("Recently opened");
    expect(document.querySelector("[data-inbox-empty]")).toBeNull();
    await click("[data-inbox-recent] button");
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "eli", threadId: "eli-recent" });
  });

  it("records the last ten opened bot or room threads once per session and excludes unfinished switches", async () => {
    function RecentProbe() {
      const recent = useInboxRecentThreads(useStore().state);
      return createElement("output", null, recent.map((target) => target.threadId).join(","));
    }
    const opened = () => document.querySelector("output")!.textContent!.split(",");
    for (let index = 0; index < 11; index++) {
      await mount(createElement(RecentProbe), [bot({ threadId: `thread-${index}` })], { selectedId: "eli", hydrated: true });
    }
    expect(opened()).toEqual(["thread-10", "thread-9", "thread-8", "thread-7", "thread-6", "thread-5", "thread-4", "thread-3", "thread-2", "thread-1"]);
    await mount(createElement(RecentProbe), [bot({ threadId: "unfinished", switchingTo: "thread-9" })], { selectedId: "eli", hydrated: true });
    expect(opened()[0]).toBe("thread-10");
    await mount(createElement(RecentProbe), [bot({ threadId: "thread-9" })], { selectedId: "eli", hydrated: true });
    expect(opened().slice(0, 3)).toEqual(["thread-9", "thread-10", "thread-8"]);
    const group = { id: "room", name: "Room", threadId: "room-thread", messages: [], memberIds: [], defaultResponder: { kind: "everyone" } as const, bulletin: "", unread: false, createdAt: 1 };
    await mount(createElement(RecentProbe), [], { selectedId: group.id, hydrated: true, groups: [group] });
    expect(opened().slice(0, 3)).toEqual(["room-thread", "thread-9", "thread-10"]);
    await mount(createElement("div"));
    await mount(createElement(RecentProbe));
    expect(opened().slice(0, 3)).toEqual(["room-thread", "thread-9", "thread-10"]);
  });

  it("labels who a line is from, who that bot worked for, and which conversation it came from", async () => {
    await panel([approval, question, news]);
    const line = (id: string) => document.querySelector(`[data-inbox-row="${id}"]`)!;
    expect(line("card-a").querySelector("[data-inbox-from]")!.textContent).toBe("Eli, working for Mira");
    expect(line("card-a").querySelector("[data-inbox-place]")!.textContent).toContain("in Pricing work");
    expect(line("card-q").querySelector("[data-inbox-from]")!.textContent).toBe("Eli");
    expect(line("card-q").querySelector("[data-inbox-place]")!.textContent).toContain("in Launch work");
    expect(senderLabel({ from: { name: "Eli" }, askedBy: { name: "Sam" } })).toBe("Eli, asked by Sam");
    expect(senderLabel({ from: { name: "Eli" }, askedBy: { name: "" } })).toBe("Eli, asked by someone else");
  });

  it("marks what waits on the person with a dot, on asks only", async () => {
    await panel([approval, news]);
    expect([...document.querySelectorAll("[data-inbox-waits]")].map((dot) => dot.closest<HTMLElement>("[data-inbox-row]")!.dataset.inboxRow)).toEqual(["card-a"]);
  });

  it("answers an ask from its row where it was asked, since there is no copy", async () => {
    await panel([approval, question]);
    await click('[data-inbox-row="card-a"] [data-inbox-action="allow"]');
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "eli-pricing", requestId: "req-a", behavior: "allow" }));
    await click('[data-inbox-row="card-q"] [data-inbox-action="close"]');
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "eli-launch", requestId: "req-q", behavior: "answer" }));
  });

  it("answers a question from the line read in full, where it was asked", async () => {
    await panel([question]);
    await act(async () => { readInboxLine("card-q"); });
    await mount(createElement(InboxPanel));
    await click('[data-inbox-reading] [data-inbox-option="Pricing"]');
    expect(dispatch, "a tick alone sends nothing").not.toHaveBeenCalled();
    await click("[data-inbox-reading] [data-inbox-send]");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "eli-launch", requestId: "req-q", behavior: "answer", message: "Pricing" }));
  });

  it("sends a reply to the conversation the message came from, in a bot's chat or a room", async () => {
    await panel([news, roomNews]);
    for (const [id, path, threadId] of [["line-n", "/api/bots/noa/messages", "noa-main"], ["line-r", "/api/groups/room/messages", "room-thread"]] as const) {
      await act(async () => { readInboxLine(id); });
      await mount(createElement(InboxPanel));
      const box = document.querySelector<HTMLTextAreaElement>("[data-inbox-reading] textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Thanks");
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => { box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })); });
      const send = [...document.querySelectorAll<HTMLElement>("[data-inbox-reading] form button")].find((button) => /send/i.test(button.getAttribute("aria-label") ?? button.textContent ?? ""));
      if (!server.calls.some((call) => call.path === path)) await act(async () => { send?.click(); });
      expect(server.calls.find((call) => call.path === path), path).toMatchObject({ method: "POST", body: { text: "Thanks", threadId, replyToId: id } });
    }
  });

  it("opens a line where it came from: that bot, that thread and that message, from its row or read in full", async () => {
    const eli = bot({ tasks: [{ threadId: "eli-pricing", title: "Pricing work", createdAt: 1 }, { threadId: "eli-launch", title: "Launch work", createdAt: 2 }] as Bot["tasks"] });
    const noa = bot({ id: "noa", name: "Noa", threadId: "noa-main", tasks: [{ threadId: "noa-main", title: "Noa", createdAt: 1 }] as Bot["tasks"] });
    await panel([question, news], [eli, noa]);
    await click('[data-inbox-row="line-n"] [data-inbox-action="open"]');
    expect(dispatch).toHaveBeenCalledWith({ type: "revealThread", threadId: "noa-main" });
    expect(dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "noa-main", messageId: "line-n" });
    dispatch.mockClear();
    await act(async () => { readInboxLine("card-q"); });
    await mount(createElement(InboxPanel), [eli, noa]);
    await click('[data-inbox-reading] [data-inbox-action="open"]');
    expect(dispatch).toHaveBeenCalledWith({ type: "revealThread", threadId: "eli-launch" });
    expect(dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "eli-launch", messageId: "card-q" });
    expect(dispatch.mock.calls.map(([action]) => action.threadId).filter(Boolean).every((threadId) => threadId === "eli-launch"), "nothing opens another of the bot's threads").toBe(true);
  });

  it("lists the conversations at work with a jump to each and the pin, leaving out what the inbox already asks", async () => {
    const working = { threadId: "eli-work", title: "Writing the page", createdAt: 1, busy: true, activity: "working" as const };
    const asking = { threadId: "eli-pricing", title: "Pricing work", createdAt: 2, activity: "waiting-on-you" as const };
    const told = { threadId: "noa-main", title: "Told already", createdAt: 3, unread: true };
    const toldAndWorking = { threadId: "line-thread", title: "Told and still working", createdAt: 4, unread: true, busy: true };
    const lineThere = { ...news, id: "line-t", origin: { botId: "eli", threadId: "line-thread", title: "Told and still working" } };
    await panel([approval, news, lineThere], [bot({ tasks: [working, asking, told, toldAndWorking] as Bot["tasks"] })]);
    const section = document.querySelector<HTMLElement>("[data-inbox-active]")!;
    expect(section.textContent).toContain("Writing the page");
    expect(section.textContent).not.toContain("Pricing work");
    expect(section.textContent, "unread news is already a line above").not.toContain("Told already");
    expect(section.textContent, "work still going stays reachable").toContain("Told and still working");
    await act(async () => { [...section.querySelectorAll<HTMLElement>("button")].find((one) => one.textContent?.includes("Writing the page"))!.click(); });
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "eli", threadId: "eli-work" });
    await click("[data-inbox-pin]");
    expect(document.querySelector("[data-inbox-pin]")!.getAttribute("aria-label")).toBe("Unpin");
  });
});
