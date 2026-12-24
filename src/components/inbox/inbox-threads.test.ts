import { afterEach, describe, expect, it, vi } from "vitest";
import type { InboxRow, InboxView } from "../../../shared/inbox";
import type { NotificationLogEntry } from "../../../shared/notification";
import type { NeedsYouItem } from "../../../shared/today";
import type { Bot, Group, Task } from "@/state/store";
import { readThreads, threadsBesideEvents, unreadThreads } from "./inbox-threads";

const AT = 1_800_000_000_000, MINUTE = 60_000;
const task = (threadId: string, over: Partial<Task> = {}): Task => ({ threadId, title: threadId, createdAt: AT - 90 * MINUTE, updatedAt: AT, unread: true, ...over });
const bot = (tasks: Task[], over: Partial<Bot> = {}) => ({ id: "eli", name: "Eli", threadId: tasks[0]!.threadId, tasks, messages: [], ...over }) as unknown as Bot;
const room = (tasks: Task[], over: Partial<Group> = {}) => ({ id: "room", name: "Launch room", threadId: tasks[0]!.threadId, memberIds: ["eli"], messages: [], unread: true, createdAt: 1, tasks, ...over }) as unknown as Group;
const line = (threadId: string, over: Partial<InboxRow> = {}): InboxRow =>
  ({ id: "line", kind: "message", tab: "info", from: { name: "Eli", botId: "eli" }, origin: { botId: "eli", threadId, title: "Pricing" }, text: "Ready.", at: AT, unread: true, ...over });
const view = (rows: InboxRow[], threadId: string | null = null): InboxView => ({ botId: threadId && "eli", threadId, rows, anchor: null });
const event = (id: string, over: Partial<NotificationLogEntry> = {}): NotificationLogEntry =>
  ({ id, at: AT, read: false, kind: "done", botId: "eli", botName: "Eli", threadId: "work", title: "Eli finished", body: "Ready.", ...over });
const ids = (threads: ReturnType<typeof unreadThreads>) => threads.map((thread) => thread.task.threadId);
const beside = (rows: InboxView | null, events: NotificationLogEntry[] = [], one = task("work")) => {
  const { threads, events: shown } = threadsBesideEvents(unreadThreads({ bots: [bot([one])], groups: [] }, rows, []), rows, events);
  return { threads: ids(threads), events: shown.map((entry) => [entry.id, entry.read]) };
};

describe("threads with an unread reply", () => {
  it("are those of bots, a muted one too, and of group chats, also while more work runs there", () => {
    const state = { bots: [bot([task("one"), task("busy", { busy: true }), task("read", { unread: false })], { notifications: false })], groups: [room([task("room-one"), task("room-read", { unread: false })])] };
    expect(ids(unreadThreads(state, null, null)).sort()).toEqual(["busy", "one", "room-one"]);
  });

  it("leave out a hidden bot, talk between bots, a routine's run and an archived thread", () => {
    const state = {
      bots: [bot([task("hidden")], { hidden: true }), bot([task("run", { routineRunId: "r" }), task("old", { archivedAt: 0 })], { id: "ava" })],
      groups: [room([task("between")], { dm: true }), room([task("room-old", { archivedAt: 1 })], { id: "other" })],
    };
    expect(unreadThreads(state, null, null)).toEqual([]);
  });

  it("leave out what is under Needs you, but not a message that only informs", () => {
    const state = { bots: [bot([task("waits", { activity: "waiting-on-you" }), task("asked"), task("failed"), task("told")])], groups: [] };
    const needs = [
      { kind: "failed-run", id: "f", at: AT, botId: "eli", routineId: "r", threadId: "failed", text: "Weekly" },
      { kind: "message", id: "m", at: AT, botId: "eli", threadId: "told", from: "Ada", text: "Hi" },
    ] as NeedsYouItem[];
    expect(ids(unreadThreads(state, view([line("asked", { kind: "ask", tab: "needs-you" })]), needs))).toEqual(["told"]);
  });
});

describe("one row for one reply", () => {
  it("leaves the reply to a line about it, read or done included, and lists a later one", () => {
    expect(beside(view([line("work")])).threads).toEqual([]);
    expect(beside(view([line("work", { unread: false, at: AT - MINUTE })])).threads).toEqual([]);
    expect(beside(view([line("work", { unread: false, tab: "done", at: AT - MINUTE })])).threads).toEqual([]);
    expect(beside(view([line("work", { unread: false, at: AT - 60 * MINUTE })])).threads).toEqual(["work"]);
    expect(beside(view([line("elsewhere")])).threads).toEqual(["work"]);
  });

  it("does not list the conversation that holds the Inbox beside its lines", () => {
    const own = line("elsewhere");
    expect(beside(view([own], "work")).threads).toEqual([]);
    expect(beside(view([{ ...own, unread: false, at: AT - 60 * MINUTE }], "work")).threads).toEqual(["work"]);
  });

  it("leaves the reply to its event, which shows unread as long as the thread is", () => {
    expect(beside(view([]), [event("told")])).toEqual({ threads: [], events: [["told", false]] });
    expect(beside(view([]), [event("told", { read: true }), event("before", { read: true, at: AT - 5 * MINUTE })])).toEqual({ threads: [], events: [["told", false], ["before", true]] });
  });

  it("lists the thread beside an older event, an answered ask or another thread's event", () => {
    const others = [event("old", { read: true, at: AT - 60 * MINUTE }), event("ask", { read: true, kind: "question" }), event("other", { threadId: "elsewhere" })];
    expect(beside(view([]), others)).toEqual({ threads: ["work"], events: [["old", true], ["ask", true], ["other", false]] });
  });
});

describe("readThreads", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads each thread through its bot or its room, and goes on after a failure", async () => {
    const calls: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
      calls.push([path, JSON.parse(String(init.body))]);
      if (calls.length === 1) throw new Error("down");
      return { ok: true, json: async () => ({ group: { id: "room", unread: false } }) };
    }));
    const dispatch = vi.fn();
    const threads = [
      ...unreadThreads({ bots: [bot([task("one")])], groups: [] }, null, null),
      ...unreadThreads({ bots: [], groups: [room([task("room-one")])] }, null, null),
    ];
    await readThreads(threads, dispatch);
    expect(calls).toEqual([["/api/bots/eli/read", { threadId: "one" }], ["/api/groups/room/read", { threadId: "room-one" }]]);
    expect(dispatch.mock.calls).toEqual([[{ type: "groupPatched", group: { id: "room", unread: false } }]]);
  });
});
