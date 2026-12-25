// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
  vi.resetModules();
  vi.useFakeTimers();
  [page, lib, server] = [await import("./saved-copy-page"), await import("./open-without-server"), await import("./server-answer")];
  await page.openSavedCopies();
  reloads = 0; signedIn = [];
  vi.stubGlobal("fetch", () => new Promise((done, fail) => { answer = (response) => (response ? done(response) : fail(new TypeError("Failed to fetch"))); }));
});
afterEach(() => {
  vi.useRealTimers();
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
  expect([reloads, signedIn]).toEqual([1, []]);
  stop();
});

it("loads again when the live data comes before any try found the server", async () => {
  const opening = open();
  answer(null);
  await opening;
  server.noteLiveData();
  expect(reloads).toBe(1);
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

it.each([["another person", session("ben")], ["other rights", session("anna", ["admin"])]])("loads again for %s", async (_what, found) => {
  const opening = open();
  await late();
  await opening;
  says(found);
  await vi.advanceTimersByTimeAsync(0);
  expect([signedIn, reloads]).toEqual([[], 1]);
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
