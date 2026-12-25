// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDb } from "@/testing/fake-indexeddb";
import { SAVED_COPY_FORMAT, savedCopyKey, savedOwnerOf, type SavedCopy, type SavedOwner } from "./saved-copy";

const session = (id: string, scopes: string[] = []) => ({ kind: "session" as const, environmentId: "00000000-0000-4000-8000-000000000001", id, label: "", scopes, expiresAt: 0 });
const anna = savedOwnerOf(session("anna"))!;
const copyOf = (owner: SavedOwner): SavedCopy => ({ key: savedCopyKey(owner), format: SAVED_COPY_FORMAT, ...owner, openedAt: 1, savedAt: 1, sections: [], chat: null });

let db: ReturnType<typeof fakeIndexedDb>, page: typeof import("./saved-copy-page"), lib: typeof import("./open-without-server"), server: typeof import("./server-answer");
let answer: (response: Response | null) => void, reloads: number, signedIn: string[];
const says = (body: unknown, status = 200) => answer(new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
const open = () => lib.readSessionOrCopy((found) => { signedIn.push(found.kind); }, () => { reloads += 1; });
const late = () => vi.advanceTimersByTimeAsync(lib.SESSION_WITHIN_MS);
/** A new page of the same window: what the one before kept in memory is gone. */
const newPage = async () => {
  vi.resetModules();
  [page, lib, server] = [await import("./saved-copy-page"), await import("./open-without-server"), await import("./server-answer")];
  await page.openSavedCopies();
};

beforeEach(async () => {
  db = fakeIndexedDb();
  vi.stubGlobal("indexedDB", db.factory);
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("caches", { keys: async () => [], delete: async () => true });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { controller: {}, getRegistration: async () => undefined } });
  Object.assign(window, { ogb: { appFiles: { allowed: async () => true, ready: async () => {} } } });
  vi.resetModules();
  page = await import("./saved-copy-page");
  await page.openSavedCopies();
  await page.showSavedCopy(anna);
  await page.writeSavedCopy(copyOf(anna));
  vi.useFakeTimers();
  await newPage();
  reloads = 0; signedIn = [];
  vi.stubGlobal("fetch", () => new Promise((done, fail) => { answer = (response) => (response ? done(response) : fail(new TypeError("Failed to fetch"))); }));
});
afterEach(() => {
  vi.useRealTimers();
  sessionStorage.clear();
  Reflect.deleteProperty(window, "ogb");
  Reflect.deleteProperty(navigator, "serviceWorker");
  vi.unstubAllGlobals();
});

it("waits for the server's word on a page that did not come from kept files", async () => {
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { controller: null } });
  const opening = open();
  await late();
  says({ ...session("anna") });
  expect(await opening).toMatchObject({ session: { kind: "session" } });
});

it("takes the server's word when it comes in time", async () => {
  const opening = open();
  says(session("ben"));
  expect(await opening).toMatchObject({ session: { id: "ben" } });
});

it.each([["no answer", null], ["a page in the server's place", "<html>Sign in to this network</html>"], ["a proxy's 502", 502]])("shows the copy on %s, and loads again when the server is back", async (_what, reply) => {
  const opening = open();
  if (reply === null) answer(null); else if (reply === 502) says("", 502); else says(reply);
  expect(await opening).toEqual({ withoutServer: anna });
  await vi.advanceTimersByTimeAsync(0);
  expect(server.serverDown()).toBe(true);
  await page.writeSavedCopy({ ...copyOf(anna), savedAt: 99 });
  expect(db.rows("seira-saved-copy", "copies")).toMatchObject([{ savedAt: 1 }]);
  expect(await page.queueMessage({ id: "q", text: "Hi", at: 1, ownerId: "b", threadId: "t", room: false, chatName: "B" })).toBe(true);
  const stop = server.watchServer();
  server.noteStreamOpen();
  server.noteLiveData();
  says(session("anna"));
  await vi.advanceTimersByTimeAsync(0);
  expect([reloads, signedIn]).toEqual([1, []]);
  stop();
});

it("loads again when the live data comes before any try found the server", async () => {
  const opening = open();
  answer(null);
  await opening;
  server.noteLiveData();
  says(session("anna"));
  await vi.advanceTimersByTimeAsync(0);
  expect(reloads).toBe(1);
});

it.each([["knows no sessions", () => says("{}")], ["fails", () => says("", 502)]])("does not load again for live data while the session read %s, and does once it names the person", async (_what, reply) => {
  const opening = open();
  reply();
  await opening;
  server.noteLiveData();
  for (const wait of [0, lib.ASK_AGAIN_MS, lib.ASK_AGAIN_MS]) {
    await vi.advanceTimersByTimeAsync(wait);
    reply();
    await vi.advanceTimersByTimeAsync(0);
    expect(reloads).toBe(0);
  }
  await vi.advanceTimersByTimeAsync(lib.ASK_AGAIN_MS);
  says(session("anna"));
  await vi.advanceTimersByTimeAsync(lib.ASK_AGAIN_MS * 2);
  expect(reloads).toBe(1);
});

describe.each([["an app from before the kept files", undefined], ["an app that does not allow them here", { allowed: async () => false, ready: async () => {} }]])("in %s", (_app, appFiles) => {
  let dropped: string[];
  beforeEach(() => {
    dropped = [];
    Object.assign(window, { ogb: { appFiles } });
    vi.stubGlobal("caches", { keys: async () => ["seira-app-files:a"], delete: async (name: string) => dropped.push(name) });
  });

  it("removes them and never shows the copy; the next load fails as it does there", async () => {
    const opening = open();
    await vi.advanceTimersByTimeAsync(0);
    answer(null);
    expect(await opening).toMatchObject({ session: { kind: "unreachable" } });
    expect([dropped, reloads]).toEqual([["seira-app-files:a"], 1]);
  });

  it("removes them and goes on when the server answers", async () => {
    const opening = open();
    await vi.advanceTimersByTimeAsync(5_000);
    says("{}");
    expect(await opening).toMatchObject({ session: { kind: "loopback" } });
    expect([dropped, reloads]).toEqual([["seira-app-files:a"], 0]);
  });
});

describe("when the app gives no answer about the kept files", () => {
  let dropped: string[];
  beforeEach(() => {
    dropped = [];
    Object.assign(window, { ogb: { appFiles: { allowed: async () => { throw new Error("switching"); }, ready: async () => {} } } });
    vi.stubGlobal("caches", { keys: async () => ["seira-app-files:a"], delete: async (name: string) => dropped.push(name) });
  });

  it.each([["does not answer", () => answer(null)], ["never answers", () => {}]])("leaves them and shows no copy while the server %s", async (_what, reply) => {
    const opening = open();
    await vi.advanceTimersByTimeAsync(0);
    reply();
    await vi.advanceTimersByTimeAsync(lib.SESSION_AT_LAST_MS);
    expect(await opening).toMatchObject({ session: { kind: "unreachable" } });
    expect([dropped, reloads]).toEqual([[], 0]);
  });

  it("leaves them and goes on when the server names someone", async () => {
    const opening = open();
    await vi.advanceTimersByTimeAsync(5_000);
    says(session("ben"));
    expect(await opening).toMatchObject({ session: { id: "ben" } });
    expect([dropped, reloads]).toEqual([[], 0]);
  });
});

it("goes on in place when the same person is named late", async () => {
  const opening = open();
  await late();
  expect(await opening).toEqual({ withoutServer: anna });
  says(session("anna"));
  await vi.advanceTimersByTimeAsync(0);
  server.noteLiveData();
  expect([signedIn, reloads]).toEqual([["session"], 0]);
  await page.writeSavedCopy({ ...copyOf(anna), savedAt: 99 });
  expect(db.rows("seira-saved-copy", "copies")).toMatchObject([{ savedAt: 99 }]);
});

it.each([["another person", session("ben"), 0], ["other rights", session("anna", ["admin"]), 1], ["a session that does not say of which server", { ...session("anna"), environmentId: undefined }, 1]])("loads again for %s, and that load waits for the server", async (_what, found, copies) => {
  const opening = open();
  await late();
  await opening;
  says(found);
  await vi.advanceTimersByTimeAsync(4_000);
  expect([signedIn, reloads]).toEqual([[], 1]);
  expect(db.rows("seira-saved-copy", "copies")).toHaveLength(copies);
  await newPage();
  const again = open();
  await vi.advanceTimersByTimeAsync(10_000);
  says(found);
  expect(await again).toMatchObject({ session: { kind: "session" } });
  expect(reloads).toBe(1);
});

it("shows the copy after all when the server is gone again on that load", async () => {
  sessionStorage.setItem("seira.server-was-there", "1");
  const opening = open();
  answer(null);
  expect(await opening).toEqual({ withoutServer: anna });
});

it("does not take something without sessions for the server that is back", async () => {
  const opening = open();
  says("<html>Sign in to this network</html>");
  await opening;
  const stop = server.watchServer();
  server.askServerNow();
  says("<html>Sign in to this network</html>");
  await vi.advanceTimersByTimeAsync(0);
  expect([server.serverDown(), reloads]).toEqual([true, 0]);
  stop();
});

it.each([["does not answer", null, []], ["never answers", undefined, []], ["is gone behind a proxy that answers", 502, [false]]])("keeps no files that open to nothing: without a copy, when the server %s", async (_what, reply, tells) => {
  await page.endSavedCopies();
  const dropped: string[] = [], told: boolean[] = [];
  vi.stubGlobal("caches", { keys: async () => ["seira-app-files:a"], delete: async (name: string) => dropped.push(name) });
  Object.assign(window, { ogb: { appFiles: { allowed: async () => true, ready: async (ready: boolean) => { told.push(ready); } } } });
  const opening = open();
  if (reply === null) answer(null); else if (reply) says("Bad gateway", reply); else await vi.advanceTimersByTimeAsync(lib.SESSION_WITHIN_MS + lib.SESSION_AT_LAST_MS);
  expect(await opening).toMatchObject({ session: { kind: "unreachable" } });
  expect([dropped, told, reloads]).toEqual([["seira-app-files:a"], tells, 1]);
});

it("without a copy, waits for a slow server", async () => {
  await page.endSavedCopies();
  const opening = open();
  await vi.advanceTimersByTimeAsync(10_000);
  says(session("ben"));
  expect(await opening).toMatchObject({ session: { id: "ben" } });
  expect(reloads).toBe(0);
});

it("deletes the copy when the server refuses late", async () => {
  const opening = open();
  await late();
  await opening;
  says({ error: "no" }, 401);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(db.rows("seira-saved-copy", "copies")).toEqual([]);
  expect((await import("./session-ended")).sessionEnded()).toBe(true);
});

describe("when the app brought the window back a moment after it left", () => {
  let told: boolean[];
  const app = (cameBack?: () => Promise<boolean>) => {
    told = [];
    Object.assign(window, { ogb: { appFiles: { allowed: async () => true, ready: async () => {}, answered: async (person: boolean) => { told.push(person); }, cameBack } } });
  };
  const atOnce = async () => {
    const opening = open();
    await vi.advanceTimersByTimeAsync(0);
    expect(await opening).toEqual({ withoutServer: anna });
  };
  beforeEach(() => { app(async () => true); });

  it("shows the copy before the server answers, and goes on in place when it names the same person", async () => {
    await atOnce();
    expect(told).toEqual([]);
    says(session("anna"));
    await vi.advanceTimersByTimeAsync(0);
    server.noteLiveData();
    expect([signedIn, reloads, told]).toEqual([["session"], 0, [true]]);
  });

  it("deletes the copy at once when the server ended that session", async () => {
    await atOnce();
    says({ error: "no" }, 403);
    await vi.advanceTimersByTimeAsync(0);
    expect(page.savedCopyOwner()).toBeNull();
    expect(db.rows("seira-saved-copy", "copies")).toEqual([]);
    expect((await import("./session-ended")).sessionEnded()).toBe(true);
    expect([reloads, told]).toEqual([0, [false]]);
  });

  it.each([["another person", session("ben"), 0], ["other rights", session("anna", ["admin"]), 1]])("loads again once for %s, and that load waits for the server whatever the app says", async (_what, found, copies) => {
    await atOnce();
    says(found);
    await vi.advanceTimersByTimeAsync(0);
    expect([signedIn, reloads]).toEqual([[], 1]);
    expect(db.rows("seira-saved-copy", "copies")).toHaveLength(copies);
    await newPage();
    const again = open();
    await vi.advanceTimersByTimeAsync(10_000);
    says(found);
    expect(await again).toMatchObject({ session: { kind: "session" } });
    expect(reloads).toBe(1);
  });

  it.each([["nothing when no answer comes", () => answer(null), []], ["that nobody was named when something else answers in the server's place", () => says("<html>Sign in to this network</html>"), [false]]])("tells the app %s", async (_what, reply, tells) => {
    await atOnce();
    reply();
    await vi.advanceTimersByTimeAsync(0);
    expect([told, reloads, server.serverDown()]).toEqual([tells, 0, true]);
  });

  it("waits for the server when this device has no copy", async () => {
    await page.endSavedCopies();
    const opening = open();
    await vi.advanceTimersByTimeAsync(10_000);
    says(session("ben"));
    expect(await opening).toMatchObject({ session: { id: "ben" } });
  });

  it.each([["is from before this", undefined], ["says no", async () => false], ["gives no answer", async () => { throw new Error("switching"); }]])("gives the server its time when the app %s", async (_what, cameBack) => {
    app(cameBack);
    let opened = false;
    const opening = open().finally(() => { opened = true; });
    await vi.advanceTimersByTimeAsync(lib.SESSION_WITHIN_MS - 1);
    expect(opened).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await opening).toEqual({ withoutServer: anna });
  });
});

it("does not open for a session that was signed out while the server was down", async () => {
  localStorage.setItem("seira.sign-out-pending", anna.person);
  const opening = open();
  says(session("anna"));
  await vi.advanceTimersByTimeAsync(0);
  answer(new Response("{}"));
  expect(await opening).toMatchObject({ session: { kind: "unauthenticated" } });
  expect(localStorage.getItem("seira.sign-out-pending")).toBeNull();
});
