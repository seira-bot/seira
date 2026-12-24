// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeIndexedDb } from "@/testing/fake-indexeddb";
import { SAVED_COPY_FORMAT, savedCopyKey, type SavedOwner } from "./saved-copy";
import { SAVED_COPY_DB } from "./saved-copy-db";
import type { QueuedMessage } from "./saved-queue";

const owner: SavedOwner = { environmentId: "00000000-0000-4000-8000-000000000001", person: "owner", access: "owner" };
let db: ReturnType<typeof fakeIndexedDb>, page: typeof import("./saved-copy-page");
const onDisk = () => (db.rows(SAVED_COPY_DB, "queue") as QueuedMessage[])[0];

beforeEach(async () => {
  db = fakeIndexedDb();
  vi.stubGlobal("indexedDB", db.factory);
  vi.stubGlobal("BroadcastChannel", undefined);
  Object.assign(window, { ogb: {} });
  vi.resetModules();
  page = await import("./saved-copy-page");
  await page.openSavedCopies();
  await page.showSavedCopy(owner);
  await page.writeSavedCopy({ key: savedCopyKey(owner), format: SAVED_COPY_FORMAT, ...owner, openedAt: 1, savedAt: 1, sections: [], chat: null });
  await page.queueMessage({ id: "one", text: "One", at: Date.now(), ownerId: "b", threadId: "t", room: false, chatName: "B" });
});
afterEach(() => {
  Reflect.deleteProperty(window, "ogb");
  vi.unstubAllGlobals();
});

it("a page that stopped while it read or changed the queue shows nothing and gets nothing", async () => {
  expect(page.queuedMessages()).toHaveLength(1);
  const read = page.readQueue(), change = page.changeQueuedMessage("one", (message) => ({ ...message, state: "sending" }));
  page.stopSavedCopies();
  expect(await read).toEqual([]);
  expect(await change).toBe(false);
  expect(page.queuedMessages()).toEqual([]);
});

it("says when a change could not be written", async () => {
  db.full(SAVED_COPY_DB, "queue", true);
  expect(await page.changeQueuedMessage("one", () => null)).toBe(false);
  expect(onDisk()).toMatchObject({ id: "one", state: "waiting" });
  db.full(SAVED_COPY_DB, "queue", false);
  expect(await page.changeQueuedMessage("one", () => null)).toBeNull();
  expect(onDisk()).toBeUndefined();
});

it("one whose chat is gone can't be sent again", async () => {
  await page.changeQueuedMessage("one", (message) => ({ ...message, state: "gone" }));
  expect(await page.releaseQueuedMessage("one", ["late"])).toBeNull();
  expect(onDisk()).toMatchObject({ state: "gone", askedAt: 0 });
});

/** The page again, with a database that has not opened yet. `arrive` opens it. */
async function latePage() {
  let arrive = () => {};
  db.openAfter(new Promise((done) => { arrive = done; }));
  const opened: IDBOpenDBRequest[] = [];
  vi.stubGlobal("indexedDB", { ...db.factory, open: (name: string, version?: number) => { const request = db.factory.open(name, version); opened.push(request); return request; } });
  vi.resetModules();
  page = await import("./saved-copy-page");
  await page.openSavedCopies();
  await page.showSavedCopy(owner);
  return { arrive, hold: () => opened[0]!.result as unknown as { closed: boolean } | null };
}

it("a page whose database opens late shows what waits, and keeps no new message", async () => {
  const late = await latePage();
  late.arrive();
  await vi.waitFor(() => expect(page.queuedMessages().map((message) => message.id)).toEqual(["one"]));
  expect(late.hold()!.closed).toBe(false);
  expect(await page.queueMessage({ id: "two", text: "Two", at: Date.now(), ownerId: "b", threadId: "t", room: false, chatName: "B" })).toBe(false);
  expect(db.rows(SAVED_COPY_DB, "queue")).toHaveLength(1);
});

it("closes a database that opens after a sign-out", async () => {
  const late = await latePage();
  await page.endSavedCopies();
  late.arrive();
  await vi.waitFor(() => expect(late.hold()?.closed).toBe(true));
  expect(page.savedCopyOwner()).toBeNull();
  expect(page.queuedMessages()).toEqual([]);
});
