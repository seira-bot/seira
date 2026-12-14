// @vitest-environment happy-dom
import { createElement, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openChatLink } from "@/components/ThreadRefs";
import { attentionJumpActions } from "@/components/SidebarBotActivity";
import { useReadShownChatOnFocus } from "@/hooks/use-read-shown-chat";
import { rememberLastThread } from "@/lib/last-thread";
import { handleThreadKey } from "@/lib/thread-keys";
import { threadLinkFromSearch } from "@/lib/thread-refs";
import type { Action, AppState, Bot, Group } from "./store";
import { openRoomRow, openRoomThread } from "./thread-navigation";

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}

const tasks = (...rows: Array<[string, boolean]>) => rows.map(([threadId, unread], index) => ({ threadId, title: threadId, createdAt: index + 1, unread }));
const bot = (id: string, threadId: string, list: ReturnType<typeof tasks>) =>
  ({ id, name: id, threadId, mainThreadId: threadId, tasks: list, unread: list.some((task) => task.unread), messages: [] }) as unknown as Bot;
const room = (id: string, threadId: string, list: ReturnType<typeof tasks>) =>
  ({ id, threadId, name: id, memberIds: [], defaultResponder: { kind: "mentions" }, bulletin: "", unread: list.some((task) => task.unread), createdAt: 1, tasks: list, messages: [] }) as unknown as Group;

const { StoreProvider, useStore } = await import("./store");

let seen!: AppState;
let dispatch!: Dispatch<Action>;
function Probe() {
  ({ state: seen, dispatch } = useStore());
  useReadShownChatOnFocus();
  return null;
}
let root: Root;
let calls: Array<[string, RequestInit | undefined]> = [];
let hold = false;
/** Threads whose switch answers wait until the test calls their entry in `release`. */
const heldThreads = new Set<string>();
const release = new Map<string, () => void>();
let reject = false;
const readThreads = new Set<string>();
let cursor = 0;
const line = (id: string, threadId: string) => ({ id, role: "bot", kind: "text", text: `${threadId} ${id}`, at: 1 });
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

async function mount(bots: Bot[], groups: Group[]) {
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    calls.push([path, init]);
    if (path.startsWith("/api/bots?")) return Promise.resolve(new Response(JSON.stringify({ bots, groups })));
    if (path.endsWith("/read")) {
      readThreads.add(JSON.parse(String(init?.body)).threadId);
      return Promise.resolve(new Response("{}"));
    }
    const switched = /^\/api\/(bots|groups)\/([^/]+)\/tasks\/([^/?]+)/.exec(path);
    if (switched) {
      if (hold) return new Promise<Response>(() => {});
      if (reject) return Promise.resolve(new Response(JSON.stringify({ error: "gone" }), { status: 500 }));
      const [, kind, id, threadId] = switched;
      const answer = () => {
        const owner = [...bots, ...groups].find((candidate) => candidate.id === id)!;
        const tasks = owner.tasks?.map((task) => ({ ...task, unread: task.unread && !readThreads.has(task.threadId) }));
        const body = { ...owner, tasks, threadId, messages: [line(`${threadId}-m`, threadId!)] };
        return new Response(JSON.stringify(kind === "bots" ? { bot: body } : { group: body }));
      };
      if (heldThreads.has(threadId!)) return new Promise<Response>((resolve) => { release.set(threadId!, () => resolve(answer())); });
      return Promise.resolve(answer());
    }
    return Promise.resolve(new Response(JSON.stringify({ instances: [], routines: [], runs: [], webhooks: [], attempts: [] })));
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await settle();
  FixtureEventSource.opened.at(-1)!.send({ kind: "hello", resumed: false, cursor: "run:0" });
  await settle();
}
const press = async (name: string, shiftKey = true) => {
  const event = { key: name, altKey: true, shiftKey, ctrlKey: false, metaKey: false, defaultPrevented: false, isComposing: false, target: null } as KeyboardEvent;
  flushSync(() => { handleThreadKey(event, { state: seen, dispatch, showThreads: true, sidebar: null }); });
  await settle();
};
const reads = () => calls.filter(([path]) => path.endsWith("/read"));
const unreadOf = (owner: Bot | Group, threadId: string) => owner.tasks?.find((task) => task.threadId === threadId)?.unread;

beforeEach(() => { calls = []; hold = false; reject = false; readThreads.clear(); heldThreads.clear(); release.clear(); FixtureEventSource.opened = []; });
afterEach(() => { root.unmount(); vi.restoreAllMocks(); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

describe("a thread key changes the read state of the target thread only", () => {
  const scout = () => bot("scout", "s1", tasks(["s1", false]));
  const writer = () => bot("writer", "w1", tasks(["w1", true], ["w2", true]));

  it("keeps the unread thread a bot has open when a jump opens another of its threads", async () => {
    hold = true;
    await mount([scout(), writer()], []);
    expect(seen.selectedId).toBe("scout");
    await press("ArrowDown");
    const next = seen.bots.find((candidate) => candidate.id === "writer")!;
    expect(seen.selectedId).toBe("writer");
    expect(next.switchingTo).toBe("w2");
    expect(calls.some(([path]) => path === "/api/bots/writer/tasks/w2?messages=80")).toBe(true);
    expect(unreadOf(next, "w1")).toBe(true);
    expect(reads()).toEqual([]);
  });

  it("shows the target transcript once the bot's switch answers, and the other thread stays unread", async () => {
    await mount([scout(), writer()], []);
    await press("ArrowDown");
    const next = seen.bots.find((candidate) => candidate.id === "writer")!;
    expect(next.threadId).toBe("w2");
    expect(next.switchingTo).toBeUndefined();
    expect(next.messages.map((message) => message.id)).toEqual(["w2-m"]);
    expect(unreadOf(next, "w1")).toBe(true);
    expect(unreadOf(next, "w2")).toBe(false);
    expect(reads().filter(([, init]) => String(init?.body).includes("w1"))).toEqual([]);
  });

  it("shows the target transcript once the room's switch answers, and reads only that thread", async () => {
    await mount([scout()], [room("war", "r1", tasks(["r1", true], ["r2", true]))]);
    await press("ArrowDown");
    const next = seen.groups.find((candidate) => candidate.id === "war")!;
    expect(next.threadId).toBe("r2");
    expect(next.switchingTo).toBeUndefined();
    expect(next.messages.map((message) => message.id)).toEqual(["r2-m"]);
    expect(unreadOf(next, "r1")).toBe(true);
    expect(unreadOf(next, "r2")).toBe(false);
    expect(reads().map(([path, init]) => [path, JSON.parse(String(init?.body))])).toEqual([["/api/groups/war/read", { threadId: "r2" }]]);
  });

  it("history to a thread of another bot reads that thread only", async () => {
    await mount([scout(), writer()], []);
    const link = threadLinkFromSearch("?bot=writer&thread=w2")!;
    flushSync(() => { openChatLink(dispatch, link, seen, true); });
    await settle();
    const next = seen.bots.find((candidate) => candidate.id === "writer")!;
    expect(seen.selectedId).toBe("writer");
    expect(next.threadId).toBe("w2");
    expect(next.messages.map((message) => message.id)).toEqual(["w2-m"]);
    expect(unreadOf(next, "w1")).toBe(true);
    expect(reads().map(([, init]) => JSON.parse(String(init?.body)).threadId)).toEqual(["w2"]);
  });

  it("history to a thread of another room reads that thread only", async () => {
    await mount([scout()], [room("war", "r1", tasks(["r1", true], ["r2", true]))]);
    flushSync(() => { openChatLink(dispatch, threadLinkFromSearch("?bot=war&thread=r2")!, seen, true); });
    await settle();
    const next = seen.groups.find((candidate) => candidate.id === "war")!;
    expect(next.threadId).toBe("r2");
    expect(unreadOf(next, "r1")).toBe(true);
    expect(reads().map(([, init]) => JSON.parse(String(init?.body)).threadId)).toEqual(["r2"]);
  });

  it("never reads the previous conversation of a room while its switch is pending", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    await mount([scout()], [room("war", "r1", tasks(["r1", true], ["r2", false]))]);
    hold = true;
    flushSync(() => { dispatch({ type: "select", id: "war", thread: "r2" }); dispatch({ type: "switchGroupTask", groupId: "war", threadId: "r2" }); });
    await settle();
    expect(seen.groups.find((candidate) => candidate.id === "war")!.switchingTo).toBe("r2");
    window.dispatchEvent(new Event("focus"));
    await settle();
    FixtureEventSource.opened.at(-1)!.send({ kind: "group", group: { id: "war", tasks: tasks(["r1", true], ["r2", false]) } }, `run:${++cursor}`);
    await settle();
    const war = seen.groups.find((candidate) => candidate.id === "war")!;
    expect(unreadOf(war, "r1")).toBe(true);
    expect(reads()).toEqual([]);
  });

  it("keeps the unread thread a room has open when a jump opens another of its threads", async () => {
    hold = true;
    await mount([scout()], [room("war", "r1", tasks(["r1", true], ["r2", true]))]);
    await press("ArrowDown");
    const next = seen.groups.find((candidate) => candidate.id === "war")!;
    expect(seen.selectedId).toBe("war");
    expect(next.switchingTo).toBe("r2");
    expect(calls.some(([path]) => path === "/api/groups/war/tasks/r2?messages=80")).toBe(true);
    expect(unreadOf(next, "r1")).toBe(true);
    expect(unreadOf(next, "r2")).toBe(true);
    expect(next.unread).toBe(true);
    expect(reads()).toEqual([]);
  });

  it("keeps the target and the previous thread unread when a room switch is rejected, and a retry reads the target only", async () => {
    await mount([scout()], [room("war", "r1", tasks(["r1", true], ["r2", true]))]);
    reject = true;
    flushSync(() => { dispatch({ type: "select", id: "war", thread: "r2" }); dispatch({ type: "switchGroupTask", groupId: "war", threadId: "r2" }); });
    await settle();
    const failed = seen.groups.find((candidate) => candidate.id === "war")!;
    expect(failed.threadId).toBe("r1");
    expect(failed.switchingTo).toBeUndefined();
    expect(unreadOf(failed, "r1")).toBe(true);
    expect(unreadOf(failed, "r2")).toBe(true);
    expect(reads()).toEqual([]);
    reject = false;
    flushSync(() => { dispatch({ type: "select", id: "war", thread: "r2" }); dispatch({ type: "switchGroupTask", groupId: "war", threadId: "r2" }); });
    await settle();
    const opened = seen.groups.find((candidate) => candidate.id === "war")!;
    expect(opened.threadId).toBe("r2");
    expect(opened.messages.map((message) => message.id)).toEqual(["r2-m"]);
    expect(unreadOf(opened, "r1")).toBe(true);
    expect(unreadOf(opened, "r2")).toBe(false);
    expect(reads().map(([path, init]) => [path, JSON.parse(String(init?.body))])).toEqual([["/api/groups/war/read", { threadId: "r2" }]]);
  });

  it("still marks the thread read when the target is the one the owner has open", async () => {
    await mount([scout(), bot("writer", "w1", tasks(["w1", true]))], []);
    await press("ArrowDown");
    expect(unreadOf(seen.bots.find((candidate) => candidate.id === "writer")!, "w1")).toBe(false);
    expect(reads().map(([path]) => path)).toEqual(["/api/bots/writer/read"]);
  });

  it("leaves a plain select as it was: the open thread is read", async () => {
    await mount([scout(), writer()], []);
    flushSync(() => dispatch({ type: "select", id: "writer" }));
    await settle();
    expect(unreadOf(seen.bots.find((candidate) => candidate.id === "writer")!, "w1")).toBe(false);
    expect(reads().map(([path]) => path)).toEqual(["/api/bots/writer/read"]);
  });
});

describe("opening a side thread of a room from a list reads that thread only", () => {
  const war = () => room("war", "r1", tasks(["r1", true], ["r2", true]));
  const listed = { kind: "group" as const, groupId: "war", groupName: "war", groupThreadId: "r1", task: { threadId: "r2", title: "r2", createdAt: 2, queued: false } };
  const openers: Array<[string, () => void]> = [
    ["Active Threads and pinned threads", () => attentionJumpActions(listed).forEach((action) => dispatch(action))],
    ["the command palette and a hand-off chip", () => openRoomThread(dispatch, { groupId: "war", threadId: "r2" }, seen.groups)],
    ["the room's row in the Panel layout", () => { rememberLastThread("war", "r2"); openRoomRow(dispatch, seen.groups.find((group) => group.id === "war")!); }],
  ];

  afterEach(() => { localStorage.clear(); });

  it.each(openers)("from %s, the room shows the target thread and the thread it had open stays unread", async (_from, open) => {
    await mount([bot("scout", "s1", tasks(["s1", false]))], [war()]);
    expect(seen.selectedId).toBe("scout");
    flushSync(open);
    await settle();
    const opened = seen.groups.find((candidate) => candidate.id === "war")!;
    expect(seen.selectedId).toBe("war");
    expect(opened.threadId).toBe("r2");
    expect(opened.messages.map((message) => message.id)).toEqual(["r2-m"]);
    expect(unreadOf(opened, "r1")).toBe(true);
    expect(unreadOf(opened, "r2")).toBe(false);
    expect(reads().map(([path, init]) => [path, JSON.parse(String(init?.body))])).toEqual([["/api/groups/war/read", { threadId: "r2" }]]);
  });
});

describe("opening the thread a room still shows while it switches to another", () => {
  const openers: Array<[string, (room: Group) => void]> = [
    ["Active Threads and pinned threads", (room) => attentionJumpActions({
      kind: "group", groupId: room.id, groupName: room.name, groupThreadId: room.threadId, groupSwitchingTo: room.switchingTo,
      task: { threadId: "r1", title: "r1", createdAt: 1, queued: false },
    }).forEach((action) => dispatch(action))],
    ["the room's row in the Panel layout", (room) => { rememberLastThread("war", "r1"); openRoomRow(dispatch, room); }],
  ];

  afterEach(() => { localStorage.clear(); });

  it.each(openers)("from %s, the room ends on that thread and the late answer for the other neither opens nor reads it", async (_from, open) => {
    await mount([bot("scout", "s1", tasks(["s1", false]))], [room("war", "r1", tasks(["r1", false], ["r2", true]))]);
    flushSync(() => dispatch({ type: "select", id: "war" }));
    await settle();
    heldThreads.add("r2");
    flushSync(() => { dispatch({ type: "select", id: "war", thread: "r2" }); dispatch({ type: "switchGroupTask", groupId: "war", threadId: "r2" }); });
    await settle();
    expect(seen.groups.find((candidate) => candidate.id === "war")!.switchingTo).toBe("r2");

    flushSync(() => open(seen.groups.find((candidate) => candidate.id === "war")!));
    await settle();
    release.get("r2")!();
    await settle();

    const war = seen.groups.find((candidate) => candidate.id === "war")!;
    expect(seen.selectedId).toBe("war");
    expect(war.threadId).toBe("r1");
    expect(war.switchingTo).toBeUndefined();
    expect(war.messages.map((message) => message.id)).toEqual(["r1-m"]);
    expect(reads().map(([, init]) => JSON.parse(String(init?.body)).threadId)).not.toContain("r2");
    expect(unreadOf(war, "r2")).toBe(true);
  });
});
