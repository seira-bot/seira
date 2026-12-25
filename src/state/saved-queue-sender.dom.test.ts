// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { savedOwnerOf, type ServedFor } from "@/lib/saved-copy";
import { SAVED_COPY_DB } from "@/lib/saved-copy-db";
import type { QueuedMessage } from "@/lib/saved-queue";
import { fakeIndexedDb } from "@/testing/fake-indexeddb";
import type { Action, AppState, Bot, Group } from "./store";

const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b";
const HOUR = 60 * 60 * 1_000;
type Send = Extract<Action, { type: "send" | "sendGroup" }>;

let db: ReturnType<typeof fakeIndexedDb>;
let closers: Array<() => void> = [];
/** What each server took, once per sendId as the real one does. */
let taken: Record<string, Array<{ id: string; text: string; to: string }>>;
/** Every request that left a page, repeats too. */
let requests: Send[];

/** Both servers have the same ids, like a workspace and its copy. */
const bot = (extra: Partial<Bot> = {}) => ({
  id: "nova", threadId: "main", name: "Nova", title: "", description: "", notifications: true, color: "chrome", unread: false,
  modelSelection: { instanceId: "i", model: "m" }, messages: [{ id: "m1", role: "bot", kind: "text", text: "Hello", at: 1 }], ...extra,
}) as Bot;
const servedBy = (environmentId: string, sessionId: string | null = null): ServedFor => ({ environmentId, sessionId });
const queue = () => db.rows(SAVED_COPY_DB, "queue") as QueuedMessage[];
const settle = () => vi.advanceTimersByTimeAsync(0);

type Answer = (send: Send) => Promise<void> | void;
const accept = (server: string): Answer => (send) => {
  const list = taken[server] ??= [];
  if (!list.some((message) => message.id === send.sendId)) list.push({ id: send.sendId!, text: send.text, to: send.type === "send" ? send.botId : send.groupId });
  send.onSent?.();
};

/** One page load at the shared address: its own modules, like a new document. `close` is a reload or a switch away. */
async function openPage(environmentId: string, sessionId: string | null = null, answer: Answer = accept(environmentId), keeper = true) {
  vi.resetModules();
  const page = await import("@/lib/saved-copy-page"), { keepSavedCopy } = await import("./saved-copy-keeper"), { sendSavedQueue } = await import("./saved-queue-sender");
  const { initialState, StoreContext } = await import("./store"), { SavedQueueStrip } = await import("@/components/SavedQueue"), { SavedServerView } = await import("@/components/SavedServerView");
  await page.openSavedCopies();
  await page.showSavedCopy(savedOwnerOf(sessionId === null ? { kind: "loopback", environmentId } : { kind: "session", environmentId, id: sessionId, label: "", scopes: [], expiresAt: 0 }));
  let state: AppState = { ...initialState }, open = true;
  const listeners = new Set<() => void>(), respond = { answer };
  const source = {
    getState: () => state, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispatch: (action: Action) => {
      if (!open || (action.type !== "send" && action.type !== "sendGroup")) return;
      requests.push(action);
      void respond.answer(action);
    },
  };
  const ends = [sendSavedQueue(source), ...(keeper ? [keepSavedCopy(source)] : [])];
  const close = () => { if (open) for (const end of ends) end(); open = false; };
  closers.push(close);
  const draw = (Shown: ComponentType) => {
    const host = document.createElement("div"), root = createRoot(host);
    flushSync(() => root.render(createElement(Shown)));
    closers.push(() => root.unmount());
    return host;
  };
  return {
    page, close, respond, api: () => import("./api"),
    type: (text: string, extra: Partial<QueuedMessage> = {}) => page.queueMessage({ id: `send-${text}`, text, at: Date.now(), ownerId: "nova", threadId: "main", room: false, chatName: "Nova", ...extra }),
    live: async (next: Partial<AppState> = {}, from = servedBy(environmentId, sessionId)) => {
      state = { ...state, hydrated: true, bots: [bot()], selectedId: "nova", servedFor: from, ...next };
      for (const listener of listeners) listener();
      await settle();
    },
    savedView: () => draw(() => { const copy = page.useSavedCopy(); return copy ? createElement(SavedServerView, { copy, notice: null }) : null; }),
    strip: () => draw(() => createElement(StoreContext.Provider, { value: { state, dispatch: source.dispatch } as never }, createElement(SavedQueueStrip))),
  };
}
const press = async (host: HTMLElement, label: string) => {
  const button = [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
  expect(button, `a "${label}" button`).toBeDefined();
  button!.click();
  await settle();
};
/** A server this device opened before: its copy is saved. */
async function visited(environmentId: string, sessionId: string | null = null) {
  const page = await openPage(environmentId, sessionId);
  await page.live();
  await vi.advanceTimersByTimeAsync(1_000);
  page.close();
}
const texts = (server: string) => (taken[server] ?? []).map((message) => message.text);

beforeEach(() => {
  vi.useFakeTimers();
  db = fakeIndexedDb();
  taken = {};
  requests = [];
  vi.stubGlobal("indexedDB", db.factory);
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  Object.assign(window, { ogb: {} });
});
afterEach(() => {
  for (const close of closers) close();
  closers = [];
  localStorage.clear();
  Reflect.deleteProperty(window, "ogb");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("messages typed before Seira connects", () => {
  it("wait for the live data, then arrive once each and in order", async () => {
    await visited(A);
    const page = await openPage(A);
    await page.type("one");
    await page.type("two");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toEqual([]);
    await page.live();
    expect(texts(A)).toEqual(["one", "two"]);
    expect(requests.map((send) => send.waitedFor)).toEqual([servedBy(A), servedBy(A)]);
    expect(queue()).toEqual([]);
    await page.live({}, servedBy(A));
    expect(requests).toHaveLength(2);
  });

  it("the second goes out only after the server took the first", async () => {
    await visited(A);
    let take = () => {};
    const page = await openPage(A, null, (send) => { take = () => void accept(A)(send); });
    await page.type("one");
    await page.type("two");
    await page.live();
    expect(requests.map((send) => send.text)).toEqual(["one"]);
    take();
    await settle();
    expect(requests.map((send) => send.text)).toEqual(["one", "two"]);
  });

  it("survive a reload before they go out, and one in the middle of sending", async () => {
    await visited(A);
    const first = await openPage(A);
    await first.type("one");
    await first.type("two");
    first.close();
    const second = await openPage(A, null, (send) => { accept(A)({ ...send, onSent: undefined }); });
    expect(second.savedView().textContent).toContain("one");
    await second.live();
    expect(texts(A)).toEqual(["one"]);
    second.close();
    await (await openPage(A)).live();
    expect(texts(A)).toEqual(["one", "two"]);
    expect(requests.map((send) => send.sendId)).toEqual(["send-one", "send-one", "send-two"]);
    expect(queue()).toEqual([]);
  });

  it("two windows send them once each", async () => {
    await visited(A);
    const typing = await openPage(A);
    await typing.type("one");
    await typing.type("two");
    const other = await openPage(A);
    await Promise.all([typing.live(), other.live()]);
    expect(texts(A)).toEqual(["one", "two"]);
    expect(queue()).toEqual([]);
  });

  it("one that is cancelled does not go out, also when another window still shows it", async () => {
    await visited(A);
    const other = await openPage(A), page = await openPage(A);
    await page.type("one");
    await page.type("two");
    await other.page.readQueue();
    const view = page.savedView();
    expect(view.textContent).toContain("Sending…");
    await press(view, "Cancel");
    expect(view.textContent).not.toContain("one");
    await other.live();
    expect(texts(A)).toEqual(["two"]);
  });

  it("one that is on its way can't be cancelled", async () => {
    await visited(A);
    const page = await openPage(A, null, () => {});
    await page.type("one");
    await page.live();
    await page.page.cancelQueuedMessage("send-one");
    expect(queue().map((message) => message.state)).toEqual(["sending"]);
    await vi.advanceTimersByTimeAsync(2_000);
    const strip = page.strip();
    expect(strip.textContent).toBe("");
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    await act(() => vi.advanceTimersByTimeAsync(1_100));
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    expect(strip.textContent).toContain("Sending…");
    expect(strip.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("whose messages they are", () => {
  it("a switch before they go out: the other server gets none, and they go out on the way back", async () => {
    await visited(A);
    await visited(B);
    const page = await openPage(A);
    await page.type("for A");
    page.close();
    const other = await openPage(B);
    expect(other.savedView().textContent).not.toContain("for A");
    await other.live();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests).toEqual([]);
    other.close();
    await (await openPage(A)).live();
    expect(taken).toEqual({ [A]: [expect.objectContaining({ text: "for A" })] });
  });

  it.each([["another server", servedBy(B)], ["another person", servedBy(A, "ben")]])("nothing goes out when %s answers at the same address", async (_name, from) => {
    await visited(A);
    const page = await openPage(A, null, accept(A), false);
    await page.type("for A");
    await page.live({}, from);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests).toEqual([]);
    expect(queue()).toHaveLength(1);
  });

  it("a switch in the middle of sending: the rest stay, and nothing is tried again on the other server", async () => {
    await visited(A);
    const page = await openPage(A);
    const { ApiError } = await page.api();
    page.respond.answer = (send) => send.onError?.(new ApiError("elsewhere", 409, { code: "waited_elsewhere" }));
    await page.type("one");
    await page.type("two");
    await page.live();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests).toHaveLength(1);
    expect(queue().map((message) => message.state)).toEqual(["waiting", "waiting"]);
    page.close();
    await (await openPage(A)).live();
    expect(texts(A)).toEqual(["one", "two"]);
  });

  it("another sign-in at the address deletes them", async () => {
    await visited(A, "anna");
    await (await openPage(A, "anna")).type("Private");
    await (await openPage(A, "ben")).live();
    expect(requests).toEqual([]);
    expect(queue()).toEqual([]);
  });
});

describe("a wipe of the copy", () => {
  it("a sign-out deletes them, and a page that was sending goes no further", async () => {
    await visited(A, "anna");
    let take = () => {};
    const page = await openPage(A, "anna", (send) => { take = () => void accept(A)(send); });
    await page.type("one");
    await page.type("two");
    await page.live();
    await page.page.endSavedCopies();
    expect(queue()).toEqual([]);
    take();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests.map((send) => send.text)).toEqual(["one"]);
    expect(await page.type("late")).toBe(false);
    await (await openPage(A, "anna")).live();
    expect(requests).toHaveLength(1);
  });

  it("Remove from list, which clears the address, deletes them", async () => {
    await visited(A);
    const page = await openPage(A);
    await page.type("one");
    db.clearFromOutside(SAVED_COPY_DB);
    await page.live();
    await (await openPage(A)).live();
    expect(requests).toEqual([]);
    expect(queue()).toEqual([]);
  });

  it("a session the server ended deletes them", async () => {
    await visited(A, "anna");
    const page = await openPage(A, "anna");
    await page.type("one");
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }));
    const { noteRefusedRequest, sessionCheck } = await import("@/lib/session-ended");
    noteRefusedRequest();
    await sessionCheck();
    await vi.advanceTimersByTimeAsync(10);
    await page.live();
    expect(queue()).toEqual([]);
    expect(requests).toEqual([]);
  });
});

describe("what does not go out by itself", () => {
  it("a failed one holds back the rest until Retry", async () => {
    await visited(A);
    const page = await openPage(A, null, (send) => send.onError?.(new Error("offline")));
    await page.type("one");
    await page.type("two");
    await page.live();
    expect(requests.map((send) => send.text)).toEqual(["one"]);
    const strip = page.strip();
    expect([...strip.querySelectorAll("li")].map((row) => row.dataset.queueVerdict)).toEqual(["failed", "send"]);
    page.respond.answer = accept(A);
    await press(strip, "Retry");
    expect(texts(A)).toEqual(["one", "two"]);
    expect(strip.textContent).toBe("");
  });

  it.each([["Send now", ["old", "new"]], ["Cancel", ["new"]]])("after 24 hours it asks: %s", async (choice, arrive) => {
    await visited(A);
    const before = await openPage(A);
    await before.type("old");
    before.close();
    await vi.advanceTimersByTimeAsync(24 * HOUR + 1);
    const page = await openPage(A);
    await page.type("new");
    await page.live();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests).toEqual([]);
    const strip = page.strip();
    expect(strip.textContent).toContain("Waited more than 24 hours");
    await press(strip, choice);
    expect(texts(A)).toEqual(arrive);
  });

  it("goes out by itself up to 24 hours", async () => {
    await visited(A);
    const before = await openPage(A);
    await before.type("old");
    before.close();
    await vi.advanceTimersByTimeAsync(23 * HOUR);
    await (await openPage(A)).live();
    expect(texts(A)).toEqual(["old"]);
  });

  it.each([
    ["bot", { bots: [bot({ id: "pepper", threadId: "pepper-main" })], selectedId: "pepper" }],
    ["conversation", { bots: [bot({ threadId: "new-thread" })] }],
  ])("a deleted %s ends it as Not sent, for good, and the next one still goes out", async (_name, gone) => {
    await visited(A);
    const page = await openPage(A);
    await page.type("one");
    await page.type("two", { ownerId: "pepper", threadId: "pepper-main" });
    const pepper = bot({ id: "pepper", threadId: "pepper-main" });
    await page.live({ ...gone, bots: [...gone.bots.filter((one) => one.id !== "pepper"), pepper] });
    expect(taken[A]).toEqual([{ id: "send-two", text: "two", to: "pepper" }]);
    expect(page.strip().textContent).toContain("Not sent. This chat is gone.");
    await page.live({ bots: [bot(), pepper] }, servedBy(A));
    expect(requests).toHaveLength(1);
    await press(page.strip(), "Dismiss");
    expect(queue()).toEqual([]);
  });

  it("asks before a room line that wakes more than five bots", async () => {
    await visited(A);
    const bots = Array.from({ length: 6 }, (_, n) => bot({ id: `b${n}`, threadId: `t${n}`, name: `Bot${n}` }));
    const room = { id: "room", threadId: "rt", name: "Team", memberIds: bots.map((one) => one.id), defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages: [] } as unknown as Group;
    const page = await openPage(A);
    await page.type("@room hi", { ownerId: "room", threadId: "rt", room: true, chatName: "Team" });
    await page.live({ bots, groups: [room] });
    expect(requests).toEqual([]);
    await press(page.strip(), "Send now");
    expect(requests).toMatchObject([{ type: "sendGroup", groupId: "room", threadId: "rt", text: "@room hi" }]);
  });

  const TEAM = Array.from({ length: 6 }, (_, n) => bot({ id: `b${n}`, threadId: `t${n}`, name: `Bot${n}` }));
  const teamRoom = (extra: Partial<Group> = {}) => ({ id: "room", threadId: "rt", name: "Team", memberIds: TEAM.map((one) => one.id), defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages: [], ...extra }) as unknown as Group;
  const toTeam = { ownerId: "room", threadId: "rt", room: true, chatName: "Team" };

  it("a late room line says that it wakes many bots, too, before Send now", async () => {
    await visited(A);
    const before = await openPage(A);
    await before.type("@room hi", toTeam);
    before.close();
    await vi.advanceTimersByTimeAsync(24 * HOUR + 1);
    const page = await openPage(A);
    await page.live({ bots: TEAM, groups: [teamRoom()] });
    const strip = page.strip();
    expect(strip.textContent).toContain("Waited more than 24 hours. Wakes more than 5 bots.");
    await press(strip, "Send now");
    expect(texts(A)).toEqual(["@room hi"]);
  });

  it("a yes to the wait is no yes to waking many bots, when that comes up after it", async () => {
    await visited(A);
    const before = await openPage(A);
    await before.type("@room hi", toTeam);
    before.close();
    await vi.advanceTimersByTimeAsync(24 * HOUR + 1);
    const page = await openPage(A, null, () => {});
    await page.live({ bots: TEAM, groups: [teamRoom({ memberIds: ["b0"] })] });
    const strip = page.strip();
    expect(strip.textContent).not.toContain("Wakes");
    await page.live({ bots: TEAM, groups: [teamRoom()] });
    await press(strip, "Send now");
    expect(requests).toEqual([]);
    const again = page.strip();
    expect(again.textContent).toContain("Wakes more than 5 bots.");
    expect(again.textContent).not.toContain("Waited");
  });

  it.each([
    ["a stop in a chat", "Stop now please", {}],
    ["a stop that tags the bot", "@Nova stop", {}],
    ["a line that holds a bot of a room", "stop @Bot1", toTeam],
    ["a line that lets a held bot answer again", "@Bot2 go on", toTeam],
  ])("asks before %s", async (_name, text, to) => {
    await visited(A);
    const page = await openPage(A);
    await page.type(text, to);
    await page.type("after", to);
    await page.live({ bots: [bot(), ...TEAM], groups: [teamRoom({ holds: { b2: { at: 1 } } })] });
    expect(requests).toEqual([]);
    const strip = page.strip();
    expect(strip.textContent).toContain("Can stop bots or let them answer again.");
    await press(strip, "Send now");
    expect(texts(A)).toEqual([text, "after"]);
  });

  it.each([["Don't stop the import", {}], ["hello @Bot1", toTeam]])("sends %j without a question", async (text, to) => {
    await visited(A);
    const page = await openPage(A);
    await page.type(text, to);
    await page.live({ bots: [bot(), ...TEAM], groups: [teamRoom()] });
    expect(texts(A)).toEqual([text]);
  });

  it("asks nothing about holds in a room between two bots, which has none", async () => {
    await visited(A);
    const page = await openPage(A);
    await page.type("stop @Bot1", toTeam);
    await page.live({ bots: TEAM, groups: [teamRoom({ dm: true, memberIds: ["b0", "b1"] })] });
    expect(texts(A)).toEqual(["stop @Bot1"]);
  });

  it("a hidden bot counts as gone; a conversation that is not the bot's current one does not", async () => {
    await visited(A);
    const page = await openPage(A);
    await page.type("one", { ownerId: "pepper", threadId: "p" });
    await page.type("two", { threadId: "older" });
    await page.live({ bots: [bot({ tasks: [{ threadId: "older" }, { threadId: "main" }] } as Partial<Bot>), bot({ id: "pepper", threadId: "p", hidden: true })] });
    expect(requests).toMatchObject([{ botId: "nova", threadId: "older", text: "two" }]);
    expect(queue().map((message) => message.state)).toEqual(["gone"]);
  });

  it("does not ask about one that had arrived", async () => {
    await visited(A);
    const before = await openPage(A, null, () => {});
    await before.type("one");
    await before.live();
    before.close();
    await vi.advanceTimersByTimeAsync(25 * HOUR);
    const page = await openPage(A);
    await page.live({ bots: [bot({ messages: [{ id: "m2", role: "user", kind: "text", text: "one", at: 2, sendId: "send-one" }] })] });
    expect(requests).toHaveLength(1);
    expect(queue()).toEqual([]);
  });
});

describe("when things change under the sender", () => {
  it.each(["the write that marks it", "the delete after it"])("one try only when this device can't make %s", async (when) => {
    await visited(A);
    const page = await openPage(A);
    await page.type("one");
    await page.type("two");
    const full = (on: boolean) => db.full(SAVED_COPY_DB, "queue", on);
    let writes = 0;
    db.watch(SAVED_COPY_DB, (store, kind) => { if (store === "queue" && kind !== "read") full((writes += 1) < 50 && (kind === "write") === (when === "the write that marks it")); });
    await page.live();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests.map((send) => send.text)).toEqual(when === "the write that marks it" ? [] : ["one"]);
    expect(queue()).toHaveLength(2);
    expect(writes).toBeLessThan(5);
    db.watch(SAVED_COPY_DB);
    full(false);
    page.respond.answer = accept(A);
    await page.live({}, servedBy(A));
    expect(texts(A)).toEqual(["one", "two"]);
    expect(queue()).toEqual([]);
  });

  it("a server that changes while the message is marked gets nothing", async () => {
    await visited(A);
    const page = await openPage(A, null, accept(A), false);
    await page.type("one");
    db.watch(SAVED_COPY_DB, (store, kind) => { if (store === "queue" && kind === "write") { db.watch(SAVED_COPY_DB); void page.live({}, servedBy(B)); } });
    await page.live();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requests).toEqual([]);
    expect(queue().map((message) => message.state)).toEqual(["waiting"]);
  });

  it.each(["failed", "gone"] as const)("one that another window found %s in the meantime does not go out", async (state) => {
    await visited(A);
    const page = await openPage(A, null, accept(A), false), other = await openPage(A);
    await page.type("one");
    db.watch(SAVED_COPY_DB, (store, kind) => { if (store === "queue" && kind === "read") { db.watch(SAVED_COPY_DB); void other.page.changeQueuedMessage("send-one", (message) => ({ ...message, state })); } });
    await page.live();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requests).toEqual([]);
    expect(queue().map((message) => message.state)).toEqual([state]);
  });
});

describe("a device that is slow or full", () => {
  /** A page that gave up waiting for its database. `arrive` opens it. */
  const slowPage = async (sessionId: string | null = null) => {
    let open = () => {}, page: Awaited<ReturnType<typeof openPage>> | undefined;
    db.openAfter(new Promise((done) => { open = done; }));
    void openPage(A, sessionId).then((made) => { page = made; });
    await vi.waitFor(async () => { await vi.advanceTimersByTimeAsync(100); expect(page).toBeDefined(); }, { timeout: 10_000, interval: 1 });
    db.openAfter(Promise.resolve());
    return { ...page!, arrive: async () => { open(); await vi.advanceTimersByTimeAsync(100); } };
  };

  it("messages of a database that opens late still show and go out, before or after the live data", async () => {
    await visited(A);
    for (const text of ["one", "two"]) {
      const before = await openPage(A);
      await before.type(text);
      before.close();
      const page = await slowPage();
      if (text === "one") await page.live();
      expect(requests.map((send) => send.text)).not.toContain(text);
      await page.arrive();
      if (text === "two") {
        expect(page.page.queuedMessages()).toHaveLength(1);
        await page.live();
      }
      expect(queue()).toEqual([]);
      page.close();
    }
    expect(texts(A)).toEqual(["one", "two"]);
  });

  it("a page whose database opened late, after a sign-out, saves nothing", async () => {
    await visited(A, "anna");
    await (await openPage(A, "anna")).type("Private");
    const { wipeSavedCopies } = await import("@/lib/saved-copy-db");
    const page = await slowPage("anna");
    await page.live();
    await wipeSavedCopies(db.factory);
    await page.arrive();
    await page.live({ bots: [bot({ name: "Nova two" })] });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(page.page.savedCopyOwner()).not.toBeNull();
    expect(await page.type("late")).toBe(false);
    expect(db.rows(SAVED_COPY_DB, "copies")).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("messages stay on screen when the copy can't be saved, and Retry sends them", async () => {
    await visited(A);
    const page = await openPage(A, null, (send) => send.onError?.(new Error("offline")));
    await page.type("one");
    await page.live();
    db.full(SAVED_COPY_DB, "copies", true);
    await vi.advanceTimersByTimeAsync(20_000);
    const strip = page.strip();
    page.respond.answer = accept(A);
    await press(strip, "Retry");
    expect(texts(A)).toEqual(["one"]);
  });
});

describe("the strip", () => {
  it("gives the text of a failed message back, and names each button's message", async () => {
    await visited(A);
    const page = await openPage(A, null, (send) => send.onError?.(new Error("refused")));
    await page.type("one");
    await page.type("two");
    await page.live();
    const strip = page.strip(), writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await press(strip, "Copy");
    expect(writeText).toHaveBeenCalledWith("one");
    const names = [...strip.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));
    expect(names).toEqual(["Copy (Nova: one)", "Retry (Nova: one)", "Cancel (Nova: one)", "Cancel (Nova: two)"]);
  });

  it("tells a screen reader what changed, and only that", async () => {
    await visited(A);
    const page = await openPage(A), view = page.savedView();
    const news = () => view.querySelector("[data-queue-news]")!.textContent;
    const region = view.querySelector("[data-queue-news]");
    expect(news()).toBe("");
    await page.type("one");
    await vi.advanceTimersByTimeAsync(10);
    expect(news()).toBe("Sending… (Nova: one)");
    await page.type("two");
    await vi.advanceTimersByTimeAsync(10);
    expect(news()).toBe("Sending… (Nova: two)");
    expect(view.querySelector("[data-queue-news]")).toBe(region);
    expect([...view.querySelectorAll("[data-saved-waiting] button")].map((button) => button.getAttribute("aria-label"))).toEqual(["Cancel (Nova: one)", "Cancel (Nova: two)"]);
  });
});

describe("a server that does not answer", () => {
  const place = (name: string) => Object.assign(window, { ogb: { workspaces: { state: async () => ({ local: false, name }) } } });
  /** The saved view of a server that this device knows as Studio VPS, and what it answers now. */
  async function opened(extra: Record<string, unknown> = {}) {
    await visited(A);
    place("Studio VPS");
    Object.assign(window.ogb!, extra);
    const server = { up: false };
    vi.stubGlobal("fetch", async () => { if (!server.up) throw new TypeError("Failed to fetch"); return new Response(JSON.stringify({ environmentId: A })); });
    const page = await openPage(A), answers = await import("@/lib/server-answer"), view = page.savedView();
    closers.push(answers.watchServer());
    await settle();
    return { server, page, answers, view, lose: async () => { answers.noteStreamLost(); await settle(); } };
  }
  const chip = (view: HTMLElement) => view.querySelector("[data-saved-syncing]")!.textContent;
  const banner = (view: HTMLElement) => view.querySelector("[data-server-down]")?.textContent ?? null;

  it("is named over the saved copy, and the banner goes when it is back", async () => {
    const { server, view, lose } = await opened();
    expect([chip(view), banner(view)]).toEqual(["Syncing…", null]);
    await lose();
    expect(chip(view)).toBe("Offline · saved copy");
    expect(banner(view)).toContain("Studio VPS isn’t answering. This is your saved copy from ");
    expect(banner(view)).toContain("Seira keeps trying.");
    server.up = true;
    await press(view, "Try again");
    expect([chip(view), banner(view)]).toEqual(["Syncing…", null]);
  });

  it("keeps what was typed, which goes out once when it is back, with nothing pressed", async () => {
    const { server, page, view, lose } = await opened();
    await lose();
    await page.type("one");
    await page.type("two");
    const line = view.querySelector("[data-saved-waiting]")!;
    expect(line.textContent).toContain("Waiting for Studio VPS");
    expect(line.querySelector("button")!.textContent).toBe("Cancel");
    server.up = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(line.textContent).toContain("Sending…");
    expect(requests).toEqual([]);
    await page.live();
    expect(requests.map((send) => send.text)).toEqual(["one", "two"]);
    expect(queue()).toEqual([]);
  });

  it("is said once: the chip is the only live region that changes, and no try changes it", async () => {
    const { page, view, lose } = await opened();
    await page.type("one");
    await vi.advanceTimersByTimeAsync(10);
    const heard: string[] = [];
    const watch = new MutationObserver(() => {
      const now = [...view.querySelectorAll("[role=status]")].map((region) => region.textContent).join(" | ");
      if (heard.at(-1) !== now) heard.push(now);
    });
    watch.observe(view, { subtree: true, childList: true, characterData: true });
    await lose();
    await vi.advanceTimersByTimeAsync(180_000);
    watch.disconnect();
    expect(heard).toEqual([expect.stringMatching(/^Offline · saved copy \| Sending…/)]);
    expect(view.querySelector("[data-server-down] [role=status], [data-server-down] [role=alert]")).toBeNull();
  });

  it("leaves a local workspace that is still starting to its own words", async () => {
    let start = (_place: { name: string | null } | null) => {};
    const { view, lose } = await opened({ environments: { onStarting: (listener: typeof start) => { start = listener; return () => {}; } } });
    const { watchStartingWorkspace } = await import("@/lib/workspace-starting");
    closers.push(watchStartingWorkspace());
    start({ name: "Side project" });
    await lose();
    expect([chip(view), banner(view)]).toEqual(["Syncing…", null]);
  });
});
