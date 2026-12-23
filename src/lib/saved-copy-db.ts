import { randomUuid } from "./random-uuid";
import { LOCAL_PERSON, readSavedCopy, savedCopyKey, type SavedCopy, type SavedOwner } from "./saved-copy";

export const SAVED_COPY_DB = "seira-saved-copy";
export const SAVED_SERVERS_MAX = 5;
const META = "meta", COPIES = "copies", EPOCH = "epoch";

/** One page's hold on the saved copies. A wipe starts a new epoch, so a page that opened before it, in this window or
 * another, can neither read nor write from then on. The epoch is checked inside the transaction that does the work. */
export interface SavedCopyHold {
  read(owner: SavedOwner): Promise<SavedCopy | null>;
  /** False when a wipe came first; this page then saves nothing more. */
  write(copy: SavedCopy): Promise<boolean>;
  close(): void;
}

const settled = (tx: IDBTransaction) => new Promise<void>((done, fail) => {
  tx.oncomplete = () => done();
  tx.onabort = () => fail(tx.error ?? new Error("saved copy: aborted"));
  tx.onerror = () => fail(tx.error ?? new Error("saved copy: failed"));
});

function open(factory: IDBFactory, onLost: () => void = () => {}): Promise<IDBDatabase> {
  return new Promise((done, fail) => {
    const request = factory.open(SAVED_COPY_DB, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(META);
      request.result.createObjectStore(COPIES, { keyPath: "key" });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); onLost(); };
      // The desktop app cleared this address, which closes the database under the page.
      db.onclose = onLost;
      done(db);
    };
    request.onerror = () => fail(request.error ?? new Error("saved copy: could not open"));
  });
}

/** Await this before the session is read. The other way round, a sign-out between the two would hand its new epoch to a
 * page that still counts as signed in, and that page could save again. `onLost`: the copies went from outside this page. */
export async function holdSavedCopies(factory: IDBFactory, onLost: () => void = () => {}, newEpoch: () => string = randomUuid): Promise<SavedCopyHold> {
  const db = await open(factory, onLost);
  let mine = "";
  const begin = db.transaction(META, "readwrite"), kept = begin.objectStore(META).get(EPOCH);
  kept.onsuccess = () => {
    if (typeof kept.result === "string") mine = kept.result;
    else begin.objectStore(META).put(mine = newEpoch(), EPOCH);
  };
  await settled(begin);

  /** Runs `work` only while this page's epoch is still the current one. */
  const inEpoch = async (work: (copies: IDBObjectStore) => void): Promise<boolean> => {
    const tx = db.transaction([META, COPIES], "readwrite"), now = tx.objectStore(META).get(EPOCH);
    let current = false;
    now.onsuccess = () => { if ((current = now.result === mine)) work(tx.objectStore(COPIES)); };
    await settled(tx);
    return current;
  };

  return {
    async read(owner) {
      let copy: SavedCopy | null = null;
      const current = await inEpoch((copies) => {
        const all = copies.getAll();
        all.onsuccess = () => {
          for (const entry of all.result as Array<Partial<SavedCopy>>) {
            if (entry.key === savedCopyKey(owner)) {
              copy = readSavedCopy(entry, owner);
              if (!copy) copies.delete(entry.key);
            } else if (entry.key !== undefined && !(entry.person === LOCAL_PERSON && owner.person === LOCAL_PERSON && entry.environmentId !== owner.environmentId)) {
              // One address signs in one person at a time, so another sign-in's copy is left over. Only this computer's
              // own workspaces share an address.
              copies.delete(entry.key);
            }
          }
        };
      });
      return current ? copy : null;
    },
    write: (copy) => inEpoch((copies) => {
      copies.put(copy);
      const all = copies.getAll();
      all.onsuccess = () => {
        const newest = (all.result as SavedCopy[]).sort((a, b) => (Number(b.openedAt) || 0) - (Number(a.openedAt) || 0));
        for (const gone of newest.filter((entry) => entry.key !== copy.key).slice(SAVED_SERVERS_MAX - 1)) copies.delete(gone.key);
      };
    }),
    close: () => db.close(),
  };
}

/** Deletes every saved copy this address holds. */
export async function wipeSavedCopies(factory: IDBFactory, newEpoch: () => string = randomUuid): Promise<void> {
  try {
    const db = await open(factory);
    try {
      const tx = db.transaction([META, COPIES], "readwrite");
      tx.objectStore(COPIES).clear();
      tx.objectStore(META).put(newEpoch(), EPOCH);
      await settled(tx);
    } finally { db.close(); }
  } catch {
    // A damaged database: it goes as a whole. Open pages close theirs on `versionchange`, and a closed one cannot write.
    await new Promise<void>((done) => {
      const request = factory.deleteDatabase(SAVED_COPY_DB);
      request.onsuccess = request.onerror = request.onblocked = () => done();
    });
  }
}
