// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerFrame } from "../../shared/wire";
import { draftWorkspace, getDraft, setDraft } from "@/lib/drafts";
import { optimisticUserMessage } from "./optimistic-send";
import { reduceLatestMessages } from "./message-history";
import { StoreProvider, useStore, type AppState, type Bot, type Group, type Message } from "./store";

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {
    FixtureEventSource.opened.push(this);
  }

  send(frame: object, lastEventId?: string) {
    this.onmessage?.({ data: JSON.stringify(frame), lastEventId });
  }

  fail() {
    this.onerror?.();
  }
}

const msg = (id: string, at: number, extra: Partial<Message> = {}): Message => ({
  id,
  at,
  role: "bot",
  kind: "text",
  text: id,
  ...extra,
} as Message);

const makeBot = (id: string, threadId: string, messages: Message[] = [], hasMore = true): Bot => ({
  id,
  name: id,
  title: id,
  description: "",
  color: "blue",
  notifications: true,
  unread: false,
  modelSelection: { instanceId: "claude", model: "sonnet" },
  threadId,
  messages,
  hasMore,
  activeLeafId: messages.at(-1)?.id ?? null,
} as Bot);

const makeGroup = (id: string, threadId: string, messages: Message[] = [], hasMore = true): Group => ({
  id,
  name: id,
  memberIds: ["alpha", "beta"],
  threadId,
  messages,
  hasMore,
} as Group);

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const settle = async (ticks = 6) => {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

let seen: AppState;
let dispatchFn: ReturnType<typeof useStore>["dispatch"];
function Probe() {
  const store = useStore();
  seen = store.state;
  dispatchFn = store.dispatch;
  return null;
}

describe("roster-first hydrate and cursor resume", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  beforeEach(() => {
    FixtureEventSource.opened = [];
    localStorage.clear();
    vi.stubGlobal("EventSource", FixtureEventSource);
  });

  afterEach(() => {
    if (root) {
      root.unmount();
      root = null;
    }
    container?.remove();
    container = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function mount() {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root!.render(createElement(StoreProvider, null, createElement(Probe))));
  }

  it("loads the roster first (/api/bots?messages=1) and then only the active chat's latest page", async () => {
    const requested: string[] = [];
    const activePage = deferred<Response>();

    vi.stubGlobal("fetch", (path: string) => {
      requested.push(path);
      if (path === "/api/bots?messages=1") {
        return Promise.resolve(json({
          bots: [
            makeBot("alpha", "t-alpha", [msg("a2", 20, { parentId: "a1" })], true),
            makeBot("beta", "t-beta", [msg("b2", 20, { parentId: "b1" })], true),
          ],
          groups: [makeGroup("room", "t-room", [msg("r1", 10)], true)],
        }));
      }
      if (path === "/api/threads/t-alpha/messages?limit=200") {
        return activePage.promise;
      }
      if (path === "/api/threads/t-beta/messages?limit=200") {
        return Promise.resolve(json({
          messages: [msg("b1", 10), msg("b2", 20, { parentId: "b1" })],
          hasMore: false,
          activeLeafId: "b2",
        }));
      }
      return Promise.resolve(json({}));
    });

    mount();
    await settle();
    FixtureEventSource.opened[0]!.send({ kind: "hello", resumed: false, cursor: "run:10" });
    await settle();

    // Sidebar is already hydrated with each chat's preview message before the active chat page resolves.
    expect(seen.hydrated).toBe(true);
    expect(seen.bots.map((b) => b.id)).toEqual(["alpha", "beta"]);
    expect(seen.groups.map((g) => g.id)).toEqual(["room"]);
    expect(seen.bots.find((b) => b.id === "alpha")!.messages.map((m) => m.id)).toEqual(["a2"]);
    expect(seen.bots.find((b) => b.id === "beta")!.messages.map((m) => m.id)).toEqual(["b2"]);
    expect(requested).toContain("/api/bots?messages=1");
    expect(requested.some((p) => p.startsWith("/api/bots?messages=200"))).toBe(false);
    expect(requested).toContain("/api/threads/t-alpha/messages?limit=200");
    expect(requested).not.toContain("/api/threads/t-beta/messages?limit=200");
    expect(requested).not.toContain("/api/threads/t-room/messages?limit=200");

    // Live frame arrives for both active alpha and unloaded beta while alpha's page is in flight.
    FixtureEventSource.opened[0]!.send(
      { kind: "message", threadId: "t-alpha", message: msg("a2", 20, { parentId: "a1" }) } satisfies ServerFrame,
      "run:11",
    );
    FixtureEventSource.opened[0]!.send(
      { kind: "message", threadId: "t-alpha", message: msg("a3", 30, { parentId: "a2" }) } satisfies ServerFrame,
      "run:12",
    );
    FixtureEventSource.opened[0]!.send(
      { kind: "message", threadId: "t-beta", message: msg("b3", 30, { parentId: "b2" }) } satisfies ServerFrame,
      "run:13",
    );
    await settle();

    // Active page finishes with a1 and overlapping a2.
    activePage.resolve(json({
      messages: [msg("a1", 10), msg("a2", 20, { parentId: "a1" })],
      hasMore: false,
      activeLeafId: "a2",
    }));
    await settle();

    const alpha = seen.bots.find((b) => b.id === "alpha")!;
    expect(alpha.messages.map((m) => m.id)).toEqual(["a1", "a2", "a3"]);
    expect(alpha.hasMore).toBe(false);
    expect(alpha.activeLeafId).toBe("a3");

    // Selecting unloaded beta still fetches its full latest page even after a live frame arrived.
    dispatchFn({ type: "select", id: "beta" });
    await settle();
    expect(requested.filter((p) => p === "/api/threads/t-beta/messages?limit=200")).toHaveLength(1);
    expect(seen.bots.find((b) => b.id === "beta")!.messages.map((m) => m.id)).toEqual(["b1", "b2", "b3"]);
    expect(seen.bots.find((b) => b.id === "beta")!.activeLeafId).toBe("b3");
  });

  it("opens the drafts of the server that answered, with what was typed before it did", async () => {
    const environmentId = "00000000-0000-4000-8000-00000000000a";
    vi.stubGlobal("fetch", (path: string) => Promise.resolve(json(path === "/api/bots?messages=1"
      ? { bots: [makeBot("alpha", "t-alpha")], groups: [], servedFor: { environmentId, sessionId: null } }
      : { messages: [], hasMore: false })));
    mount();
    setDraft(localStorage, "bot:alpha:t-alpha", "typed early");
    await settle();
    expect(draftWorkspace()).toBeNull();
    FixtureEventSource.opened[0]!.send({ kind: "hello", resumed: false, cursor: "run:10" });
    await settle();
    expect(seen.hydrated).toBe(true);
    expect(draftWorkspace()).toBe(environmentId);
    expect(getDraft(localStorage, "bot:alpha:t-alpha")).toBe("typed early");
  });

  it("resumes from the cursor without refetching the roster and falls back on non-resumable hello", async () => {
    const requested: string[] = [];

    vi.stubGlobal("fetch", (path: string) => {
      requested.push(path);
      if (path === "/api/bots?messages=1") {
        return Promise.resolve(json({ bots: [makeBot("alpha", "t-alpha", [], true)], groups: [] }));
      }
      if (path === "/api/threads/t-alpha/messages?limit=200") {
        return Promise.resolve(json({
          messages: [msg("a1", 10), msg("a2", 20, { parentId: "a1" })],
          hasMore: false,
          activeLeafId: "a2",
        }));
      }
      return Promise.resolve(json({}));
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const realSettle = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };

    mount();
    await realSettle();
    FixtureEventSource.opened[0]!.send({ kind: "hello", resumed: false, cursor: "run:10" });
    await realSettle();

    expect(requested.filter((p) => p === "/api/bots?messages=1")).toHaveLength(1);
    expect(seen.bots[0]!.messages.map((m) => m.id)).toEqual(["a1", "a2"]);

    // Drop the stream and reconnect with cursor.
    FixtureEventSource.opened[0]!.fail();
    await vi.advanceTimersByTimeAsync(600);
    await realSettle();

    expect(FixtureEventSource.opened).toHaveLength(2);
    expect(FixtureEventSource.opened[1]!.url).toContain("since=run%3A10");

    // Server resumes: no roster refetch, replayed frames deduplicate cleanly with no gaps.
    FixtureEventSource.opened[1]!.send({ kind: "hello", resumed: true, cursor: "run:12" });
    FixtureEventSource.opened[1]!.send(
      { kind: "message", threadId: "t-alpha", message: msg("a2", 20, { parentId: "a1" }) } satisfies ServerFrame,
      "run:11",
    );
    FixtureEventSource.opened[1]!.send(
      { kind: "message", threadId: "t-alpha", message: msg("a3", 30, { parentId: "a2" }) } satisfies ServerFrame,
      "run:12",
    );
    await realSettle();

    expect(requested.filter((p) => p === "/api/bots?messages=1")).toHaveLength(1);
    expect(seen.bots[0]!.messages.map((m) => m.id)).toEqual(["a1", "a2", "a3"]);

    // Second drop where server cannot resume: falls back to roster-first hydrate + active chat page.
    FixtureEventSource.opened[1]!.fail();
    await vi.advanceTimersByTimeAsync(1_200);
    await realSettle();

    expect(FixtureEventSource.opened).toHaveLength(3);
    expect(FixtureEventSource.opened[2]!.url).toContain("since=run%3A12");
    FixtureEventSource.opened[2]!.send({ kind: "hello", resumed: false, cursor: "run:20" });
    await realSettle();

    expect(requested.filter((p) => p === "/api/bots?messages=1")).toHaveLength(2);
    expect(requested.filter((p) => p === "/api/threads/t-alpha/messages?limit=200")).toHaveLength(2);
  });

  it("replaces optimistic sends confirmed in the page and ignores stale transcript generations", () => {
    const optimistic = optimisticUserMessage("hello", "send-1", undefined, "m1");
    const base = {
      bots: [makeBot("alpha", "t-alpha", [optimistic, msg("live-3", 30, { parentId: "m2" })], true)],
      groups: [],
      transcriptGeneration: { "t-alpha": 2 },
      unreadDivider: null,
    } as unknown as AppState;

    const stale = reduceLatestMessages(base, {
      type: "latestMessages",
      threadId: "t-alpha",
      generation: 1,
      messages: [msg("m1", 10)],
      hasMore: false,
      activeLeafId: "m1",
    });
    expect(stale).toBe(base);

    const merged = reduceLatestMessages(base, {
      type: "latestMessages",
      threadId: "t-alpha",
      generation: 2,
      messages: [
        msg("m1", 10),
        msg("m2", 25, { role: "user", text: "hello", sendId: "send-1", parentId: "m1" }),
      ],
      hasMore: false,
      activeLeafId: "m2",
    });
    expect(merged.bots[0]!.messages.map((m) => m.id)).toEqual(["m1", "m2", "live-3"]);
    expect(merged.bots[0]!.hasMore).toBe(false);
    expect(merged.bots[0]!.activeLeafId).toBe("live-3");
  });
});
