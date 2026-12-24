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
