import { describe, expect, it, vi } from "vitest";
import { fakeIndexedDb } from "../testing/fake-indexeddb";
import { SAVED_COPY_FORMAT, savedCopyKey, type SavedCopy, type SavedOwner } from "./saved-copy";
import { holdSavedCopies, SAVED_COPY_DB, SAVED_SERVERS_MAX, wipeSavedCopies } from "./saved-copy-db";

const env = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const local = (n: number): SavedOwner => ({ environmentId: env(n), person: "owner", access: "owner" });
const signedIn = (n: number, id: string): SavedOwner => ({ environmentId: env(n), person: `session:${id}`, access: "[]" });
const copyOf = (owner: SavedOwner, name: string, openedAt = 1): SavedCopy => ({
  key: savedCopyKey(owner), format: SAVED_COPY_FORMAT, ...owner, openedAt, savedAt: openedAt, chat: { ownerId: "b", name, messages: [] },
  sections: [{ name: null, bots: [{ kind: "bot", id: "b", name, color: "chrome", body: null, status: "idle", unread: 0 }], rooms: [] }],
});

describe("the saved copies of one address", () => {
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
