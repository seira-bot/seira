import { describe, expect, it, vi } from "vitest";
import { fakeIndexedDb } from "../testing/fake-indexeddb";
import { SAVED_COPY_FORMAT, savedCopyKey, type SavedCopy, type SavedOwner } from "./saved-copy";
import { holdSavedCopies, SAVED_COPY_DB, SAVED_SERVERS_MAX, wipeSavedCopies } from "./saved-copy-db";
import { QUEUE_MAX, QUEUE_TEXT_MAX } from "./saved-queue";

const env = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const local = (n: number): SavedOwner => ({ environmentId: env(n), person: "owner", access: "owner" });
const signedIn = (n: number, id: string): SavedOwner => ({ environmentId: env(n), person: `session:${id}`, access: "[]" });
const copyOf = (owner: SavedOwner, name: string, openedAt = 1): SavedCopy => ({
  key: savedCopyKey(owner), format: SAVED_COPY_FORMAT, ...owner, openedAt, savedAt: openedAt, chat: { ownerId: "b", threadId: "t", name, messages: [] },
  sections: [{ name: null, bots: [{ kind: "bot", id: "b", name, color: "chrome", body: null, status: "idle", unread: 0 }], rooms: [] }],
});

const message = (id: string) => ({ id, text: `Text ${id}`, at: 1, ownerId: "b", threadId: "t", room: false, chatName: "B" });

describe("the messages that wait with a copy", () => {
  it("keeps them apart per server, in order, and none without a copy", async () => {
    const { factory } = fakeIndexedDb(), hold = await holdSavedCopies(factory);
    await hold.write(copyOf(local(1), "Alpha"));
    await hold.write(copyOf(local(2), "Beta"));
    for (const id of ["z", "a"]) expect(await hold.enqueue(local(1), message(id))).toBe(true);
    expect(await hold.enqueue(local(1), message("a"))).toBe(false);
    expect(await hold.enqueue(local(3), message("none"))).toBe(false);
    expect((await hold.queued(local(1))).map((entry) => entry.id)).toEqual(["z", "a"]);
    expect(await hold.queued(local(2))).toEqual([]);
    expect(await hold.changeQueued(local(2), "z", () => null)).toBeNull();
    expect(await hold.queued(local(1))).toHaveLength(2);
  });

  it("lets them go with the copy: other rights, another sign-in, and the sixth server", async () => {
    const db = fakeIndexedDb(), hold = await holdSavedCopies(db.factory), admin = { ...signedIn(1, "anna"), access: '["admin"]' };
    const left = () => db.rows(SAVED_COPY_DB, "queue").length;
    await hold.write(copyOf(admin, "Admin only"));
    await hold.enqueue(admin, message("one"));
    const member = { ...admin, access: '["member"]' };
    expect(await hold.queued(member)).toEqual([]);
    expect(await hold.enqueue(member, message("two"))).toBe(false);
    await hold.read(member);
    expect(left()).toBe(0);

    await hold.write(copyOf(admin, "Again"));
    await hold.enqueue(admin, message("one"));
    await hold.read(signedIn(1, "ben"));
    expect(left()).toBe(0);

    for (let n = 1; n <= SAVED_SERVERS_MAX; n += 1) {
      await hold.write(copyOf(local(n), `S${n}`, n));
      await hold.enqueue(local(n), message(`m${n}`));
    }
    await hold.write(copyOf(local(6), "S6", 11));
    expect(await hold.queued(local(1))).toEqual([]);
    expect(left()).toBe(SAVED_SERVERS_MAX - 1);
  });

  it("a wipe deletes them, and refuses one that a page still open adds", async () => {
    const db = fakeIndexedDb(), hold = await holdSavedCopies(db.factory);
    await hold.write(copyOf(local(1), "Before"));
    await hold.enqueue(local(1), message("one"));
    const [, , late] = await Promise.all([hold.enqueue(local(1), message("racing")), wipeSavedCopies(db.factory), hold.enqueue(local(1), message("late"))]);
    expect(db.rows(SAVED_COPY_DB, "queue")).toHaveLength(0);
    expect(await hold.enqueue(local(1), message("later"))).toBe(false);
    expect(late).toBe(true);
    expect(await hold.queued(local(1))).toEqual([]);
  });

  it("takes at most 50 for one server, and no text over the limit", async () => {
    const db = fakeIndexedDb(), hold = await holdSavedCopies(db.factory);
    for (const n of [1, 2]) await hold.write(copyOf(local(n), "S", n));
    expect(await hold.enqueue(local(1), { ...message("long"), text: "a".repeat(QUEUE_TEXT_MAX + 1) })).toBe(false);
    expect(await hold.enqueue(local(1), { ...message("0"), text: "a".repeat(QUEUE_TEXT_MAX) })).toBe(true);
    for (let n = 1; n < QUEUE_MAX; n += 1) expect(await hold.enqueue(local(1), message(`${n}`))).toBe(true);
    expect(await hold.enqueue(local(1), message("one too many"))).toBe(false);
    expect(await hold.enqueue(local(2), message("elsewhere"))).toBe(true);
    expect(await hold.queued(local(1))).toHaveLength(QUEUE_MAX);
  });

  it("says when a change was not made: a wipe came first", async () => {
    const db = fakeIndexedDb(), hold = await holdSavedCopies(db.factory);
    await hold.write(copyOf(local(1), "S"));
    await hold.enqueue(local(1), message("one"));
    expect(await hold.changeQueued(local(1), "one", () => undefined)).toBeNull();
    await wipeSavedCopies(db.factory);
    expect(await hold.changeQueued(local(1), "one", () => null)).toBe(false);
  });

  it("keeps the copies of a database from before there was a queue", async () => {
    const db = fakeIndexedDb();
    await new Promise<void>((done) => {
      const request = db.factory.open(SAVED_COPY_DB, 1);
      request.onupgradeneeded = () => { request.result.createObjectStore("meta"); request.result.createObjectStore("copies", { keyPath: "key" }); };
      request.onsuccess = () => done();
    });
    db.put(SAVED_COPY_DB, "copies", savedCopyKey(local(1)), copyOf(local(1), "Kept"));
    const hold = await holdSavedCopies(db.factory);
    expect((await hold.read(local(1)))?.chat?.name).toBe("Kept");
    expect(await hold.enqueue(local(1), message("one"))).toBe(true);
  });
});

describe("the saved copies of one address", () => {
  it("names who signed in here last only when there is no doubt, and never this computer's own workspaces", async () => {
    const { factory } = fakeIndexedDb(), hold = await holdSavedCopies(factory);
    await hold.write(copyOf(local(1), "Local"));
    expect(await hold.newest()).toBeNull();
    await hold.write(copyOf(signedIn(2, "anna"), "Anna", 5));
    expect(await hold.newest()).toMatchObject({ person: "session:anna" });
    await hold.write(copyOf(signedIn(2, "ben"), "Ben", 9));
    expect(await hold.newest()).toBeNull();
    await wipeSavedCopies(factory);
    expect(await hold.newest()).toBeNull();
  });

  it("keeps each workspace's copy apart while they share one address", async () => {
    const { factory } = fakeIndexedDb(), hold = await holdSavedCopies(factory);
    await hold.write(copyOf(local(1), "Alpha"));
    expect(await hold.read(local(2))).toBeNull();
    await hold.write(copyOf(local(2), "Beta"));
    expect((await hold.read(local(1)))?.chat?.name).toBe("Alpha");
    expect((await hold.read(local(2)))?.chat?.name).toBe("Beta");
  });

  it("never gives one person's copy to another, and removes it when another signs in", async () => {
    const db = fakeIndexedDb(), hold = await holdSavedCopies(db.factory);
    await hold.write(copyOf(signedIn(1, "anna"), "Private"));
    expect(await hold.read(signedIn(1, "ben"))).toBeNull();
    expect(db.rows(SAVED_COPY_DB, "copies")).toEqual([]);
  });

  it("removes what a pairing with another computer left when this computer's own page opens", async () => {
    const db = fakeIndexedDb(), hold = await holdSavedCopies(db.factory);
    await hold.write(copyOf(signedIn(1, "anna"), "Other computer"));
    expect(await hold.read(local(2))).toBeNull();
    expect(db.rows(SAVED_COPY_DB, "copies")).toEqual([]);
  });

  it("discards a copy saved under other rights", async () => {
    const db = fakeIndexedDb(), hold = await holdSavedCopies(db.factory), admin = { ...signedIn(1, "anna"), access: '["admin"]' };
    await hold.write(copyOf(admin, "Admin only"));
    expect(await hold.read({ ...admin, access: '["member"]' })).toBeNull();
    expect(db.rows(SAVED_COPY_DB, "copies")).toEqual([]);
  });

  it("holds five servers and lets the least recently opened one go", async () => {
    const { factory } = fakeIndexedDb(), hold = await holdSavedCopies(factory);
    for (let n = 1; n <= SAVED_SERVERS_MAX; n += 1) await hold.write(copyOf(local(n), `S${n}`, n));
    await hold.write(copyOf(local(1), "S1", 10));
    await hold.write(copyOf(local(6), "S6", 11));
    expect(await hold.read(local(2))).toBeNull();
    for (const n of [1, 3, 4, 5, 6]) expect(await hold.read(local(n))).not.toBeNull();
  });

  it("discards a damaged record and one of another format", async () => {
    const db = fakeIndexedDb(), hold = await holdSavedCopies(db.factory);
    for (const broken of [{ ...copyOf(local(1), "Old"), format: 0 }, { ...copyOf(local(1), "Bad"), sections: "none" }, { key: savedCopyKey(local(1)) }]) {
      db.put(SAVED_COPY_DB, "copies", savedCopyKey(local(1)), broken);
      expect(await hold.read(local(1))).toBeNull();
      expect(db.rows(SAVED_COPY_DB, "copies")).toEqual([]);
    }
  });

  it("a wipe refuses the late write of every page that was open, whichever comes first", async () => {
    const db = fakeIndexedDb(), here = await holdSavedCopies(db.factory), otherWindow = await holdSavedCopies(db.factory);
    await here.write(copyOf(local(1), "Before"));
    const racing = [here.write(copyOf(local(1), "Racing")), wipeSavedCopies(db.factory), otherWindow.write(copyOf(local(1), "Late"))];
    await Promise.all(racing);
    expect(await otherWindow.write(copyOf(local(1), "Later"))).toBe(false);
    expect(await here.read(local(1))).toBeNull();
    expect(db.rows(SAVED_COPY_DB, "copies")).toEqual([]);
    const next = await holdSavedCopies(db.factory);
    expect(await next.write(copyOf(local(1), "Next page"))).toBe(true);
  });

  it("a page cannot save after the app cleared its address", async () => {
    const db = fakeIndexedDb(), lost = vi.fn(), hold = await holdSavedCopies(db.factory, lost);
    await hold.write(copyOf(local(1), "Before"));
    db.clearFromOutside(SAVED_COPY_DB);
    expect(lost).toHaveBeenCalledOnce();
    await expect(hold.write(copyOf(local(1), "Late"))).rejects.toThrow();
    expect(db.rows(SAVED_COPY_DB, "copies")).toEqual([]);
  });
});
