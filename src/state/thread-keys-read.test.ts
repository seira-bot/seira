// @vitest-environment happy-dom
import { createElement, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleThreadKey } from "@/lib/thread-keys";
import type { Action, AppState, Bot, Group } from "./store";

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
  return null;
}
let root: Root;
let calls: Array<[string, RequestInit | undefined]> = [];
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

async function mount(bots: Bot[], groups: Group[]) {
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    calls.push([path, init]);
    if (path.startsWith("/api/bots?")) return Promise.resolve(new Response(JSON.stringify({ bots, groups })));
    if (/\/tasks\/|\/read$/.test(path)) return new Promise<Response>(() => {});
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
  flushSync(() => { handleThreadKey(event, { state: seen, dispatch, sidebar: null }); });
  await settle();
};
const reads = () => calls.filter(([path]) => path.endsWith("/read"));
const unreadOf = (owner: Bot | Group, threadId: string) => owner.tasks?.find((task) => task.threadId === threadId)?.unread;

beforeEach(() => { calls = []; FixtureEventSource.opened = []; });
afterEach(() => { root.unmount(); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

describe("a thread key changes the read state of the target thread only", () => {
  const scout = () => bot("scout", "s1", tasks(["s1", false]));
  const writer = () => bot("writer", "w1", tasks(["w1", true], ["w2", true]));

  it("keeps the unread thread a bot has open when a jump opens another of its threads", async () => {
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

  it("keeps the unread thread a room has open when a jump opens another of its threads", async () => {
    await mount([scout()], [room("war", "r1", tasks(["r1", true], ["r2", true]))]);
    await press("ArrowDown");
    const next = seen.groups.find((candidate) => candidate.id === "war")!;
    expect(seen.selectedId).toBe("war");
    expect(next.switchingTo).toBe("r2");
    expect(calls.some(([path]) => path === "/api/groups/war/tasks/r2?messages=80")).toBe(true);
    expect(unreadOf(next, "r1")).toBe(true);
    expect(next.unread).toBe(true);
    expect(reads()).toEqual([]);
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
