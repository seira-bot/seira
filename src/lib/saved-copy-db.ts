import { randomUuid } from "./random-uuid";
import { LOCAL_PERSON, readSavedCopy, savedCopyKey, type SavedCopy, type SavedOwner } from "./saved-copy";
import { QUEUE_MAX, QUEUE_TEXT_MAX, readQueuedMessage, type NewQueuedMessage, type QueuedMessage } from "./saved-queue";

export const SAVED_COPY_DB = "seira-saved-copy";
export const SAVED_SERVERS_MAX = 5;
const VERSION = 2;
const META = "meta", COPIES = "copies", QUEUE = "queue", EPOCH = "epoch";

/** One page's hold on the saved copies. A wipe starts a new epoch, so a page that opened before it, in this window or
 * another, can neither read nor write from then on. The epoch is checked inside the transaction that does the work. */
export interface SavedCopyHold {
  read(owner: SavedOwner): Promise<SavedCopy | null>;
  /** The copy of who signed in here last, for a page whose server does not answer. Never one of this computer's own
   * workspaces, and none when more than one person has a copy: nothing here says which of them is signed in. */
  newest(): Promise<SavedCopy | null>;
  /** False when a wipe came first; this page then saves nothing more. */
  write(copy: SavedCopy): Promise<boolean>;
  /** The messages that wait with `owner`'s copy, in the order they were typed. */
  queued(owner: SavedOwner): Promise<QueuedMessage[]>;
  /** False when `owner` has no copy here any more, or the queue is full: then nothing was kept. */
  enqueue(owner: SavedOwner, message: NewQueuedMessage): Promise<boolean>;
  /** Changes one waiting message in the same transaction that reads it: null deletes it, undefined leaves it. Resolves to
   * the changed message, else null; false when a wipe came first, so nothing was changed. */
  changeQueued(owner: SavedOwner, id: string, change: (message: QueuedMessage) => QueuedMessage | null | undefined): Promise<QueuedMessage | null | false>;
  close(): void;
}

const settled = (tx: IDBTransaction) => new Promise<void>((done, fail) => {
  tx.oncomplete = () => done();
  tx.onabort = () => fail(tx.error ?? new Error("saved copy: aborted"));
  tx.onerror = () => fail(tx.error ?? new Error("saved copy: failed"));
});

function open(factory: IDBFactory, onLost: () => void = () => {}): Promise<IDBDatabase> {
  return new Promise((done, fail) => {
    const request = factory.open(SAVED_COPY_DB, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result, has = db.objectStoreNames;
      if (!has.contains(META)) db.createObjectStore(META);
      if (!has.contains(COPIES)) db.createObjectStore(COPIES, { keyPath: "key" });
      if (!has.contains(QUEUE)) db.createObjectStore(QUEUE, { keyPath: "id" });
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

/** Deletes the messages of every copy that is not in `kept`: a queue never outlives its copy. */
function dropQueuesBut(kept: ReadonlySet<string | undefined>, queue: IDBObjectStore): void {
  const all = queue.getAll();
  all.onsuccess = () => { for (const entry of all.result as Array<Partial<QueuedMessage>>) if (entry.id !== undefined && !kept.has(entry.key)) queue.delete(entry.id); };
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
  const inEpoch = async (work: (copies: IDBObjectStore, queue: IDBObjectStore) => void): Promise<boolean> => {
    const tx = db.transaction([META, COPIES, QUEUE], "readwrite"), now = tx.objectStore(META).get(EPOCH);
    let current = false;
    now.onsuccess = () => { if ((current = now.result === mine)) work(tx.objectStore(COPIES), tx.objectStore(QUEUE)); };
    await settled(tx);
    return current;
  };

  return {
    async read(owner) {
      let copy: SavedCopy | null = null;
      const current = await inEpoch((copies, queue) => {
        const all = copies.getAll();
        all.onsuccess = () => {
          const kept = new Set<string | undefined>();
          for (const entry of all.result as Array<Partial<SavedCopy>>) {
            if (entry.key === savedCopyKey(owner)) {
              copy = readSavedCopy(entry, owner);
              if (copy) kept.add(entry.key);
              else copies.delete(entry.key);
            } else if (entry.key !== undefined && !(entry.person === LOCAL_PERSON && owner.person === LOCAL_PERSON && entry.environmentId !== owner.environmentId)) {
              // One address signs in one person at a time, so another sign-in's copy is left over. Only this computer's
              // own workspaces share an address.
              copies.delete(entry.key);
            } else kept.add(entry.key);
          }
          dropQueuesBut(kept, queue);
        };
      });
      return current ? copy : null;
    },
    async newest() {
      let found: SavedCopy[] = [];
      const current = await inEpoch((copies) => {
        const all = copies.getAll();
        all.onsuccess = () => {
          found = (all.result as Array<Partial<SavedCopy>>).flatMap((entry) => {
            const { environmentId, person, access } = entry;
            return environmentId && person && access && person !== LOCAL_PERSON ? readSavedCopy(entry, { environmentId, person, access }) ?? [] : [];
          });
        };
      });
      return current && found.length === 1 ? found[0]! : null;
    },
    write: (copy) => inEpoch((copies, queue) => {
      copies.put(copy);
      const all = copies.getAll();
      all.onsuccess = () => {
        const newest = (all.result as SavedCopy[]).sort((a, b) => (Number(b.openedAt) || 0) - (Number(a.openedAt) || 0));
        const others = newest.filter((entry) => entry.key !== copy.key), kept = others.slice(0, SAVED_SERVERS_MAX - 1);
        for (const gone of others.slice(SAVED_SERVERS_MAX - 1)) copies.delete(gone.key);
        dropQueuesBut(new Set([copy.key, ...kept.map((entry) => entry.key)]), queue);
      };
    }),
    async queued(owner) {
      let messages: QueuedMessage[] = [];
      const current = await inEpoch((_copies, queue) => {
        const all = queue.getAll();
        all.onsuccess = () => { messages = all.result.flatMap((entry: unknown) => readQueuedMessage(entry, owner) ?? []).sort((a, b) => a.seq - b.seq); };
      });
      return current ? messages : [];
    },
    async enqueue(owner, message) {
      const key = savedCopyKey(owner);
      let kept = false;
      const current = await inEpoch((copies, queue) => {
        const copy = copies.get(key);
        copy.onsuccess = () => {
          if (message.text.length > QUEUE_TEXT_MAX || !readSavedCopy(copy.result, owner)) return;
          const all = queue.getAll();
          all.onsuccess = () => {
            const rows = all.result as QueuedMessage[];
            if (rows.filter((row) => row.key === key).length >= QUEUE_MAX || rows.some((row) => row.id === message.id)) return;
            const seq = rows.reduce((last, row) => Math.max(last, Number(row.seq) || 0), 0) + 1;
            queue.put({ ...message, key, access: owner.access, seq, askedAt: 0, agreed: [], state: "waiting" } satisfies QueuedMessage);
            kept = true;
          };
        };
      });
      return current && kept;
    },
    async changeQueued(owner, id, change) {
      let made: QueuedMessage | null = null;
      const current = await inEpoch((_copies, queue) => {
        const found = queue.get(id);
        found.onsuccess = () => {
          const message = readQueuedMessage(found.result, owner), next = message && change(message);
          if (!message || next === undefined) return;
          if (next === null) queue.delete(id);
          else queue.put(made = next);
        };
      });
      return current && made;
    },
    close: () => db.close(),
  };
}

/** Deletes every saved copy this address holds, with the messages that wait in it. */
export async function wipeSavedCopies(factory: IDBFactory, newEpoch: () => string = randomUuid): Promise<void> {
  try {
    const db = await open(factory);
    try {
      const tx = db.transaction([META, COPIES, QUEUE], "readwrite");
      tx.objectStore(COPIES).clear();
      tx.objectStore(QUEUE).clear();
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
