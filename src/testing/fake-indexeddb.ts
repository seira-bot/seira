type Handler = ((event?: unknown) => void) | null;
interface FakeRequest { result: unknown; error: unknown; onsuccess: Handler; onerror: Handler; run: () => unknown }
interface Data { version: number; stores: Map<string, { keyPath?: string; rows: Map<string, unknown> }>; connections: Set<FakeDb>; tail: Promise<void> }

const soon = () => new Promise<void>((done) => queueMicrotask(done));

class FakeDb {
  onversionchange: Handler = null;
  onclose: Handler = null;
  closed = false;
  constructor(readonly data: Data) { data.connections.add(this); }
  get objectStoreNames() { return { contains: (name: string) => this.data.stores.has(name) }; }
  close() { this.closed = true; this.data.connections.delete(this); }
  createObjectStore(name: string, options?: { keyPath?: string }) { this.data.stores.set(name, { keyPath: options?.keyPath, rows: new Map() }); }
  transaction(_names: string | string[], _mode?: string) {
    if (this.closed) throw new DOMException("The database connection is closing.", "InvalidStateError");
    const queue: FakeRequest[] = [], data = this.data;
    const ask = (run: () => unknown) => {
      const request: FakeRequest = { result: undefined, error: null, onsuccess: null, onerror: null, run };
      queue.push(request);
      return request;
    };
    const tx = {
      oncomplete: null as Handler, onabort: null as Handler, onerror: null as Handler, error: null,
      objectStore: (name: string) => {
        const rows = () => data.stores.get(name)!.rows, keyPath = data.stores.get(name)!.keyPath;
        return {
          get: (key: string) => ask(() => structuredClone(rows().get(key))),
          getAll: () => ask(() => structuredClone([...rows().values()])),
          put: (value: unknown, key?: string) => { const copy = structuredClone(value); return ask(() => { rows().set(key ?? (copy as Record<string, string>)[keyPath!]!, copy); }); },
          delete: (key: string) => ask(() => { rows().delete(key); }),
          clear: () => ask(() => { rows().clear(); }),
        };
      },
    };
    data.tail = data.tail.then(async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        next.result = next.run();
        await soon();
        next.onsuccess?.();
      }
      tx.oncomplete?.();
    });
    return tx;
  }
}

/** IndexedDB as the saved copies use it: transactions of one database run one after another, in the order they were made. */
export function fakeIndexedDb() {
  const all = new Map<string, Data>();
  const lose = (name: string) => {
    const gone = all.get(name);
    all.delete(name);
    return gone;
  };
  return {
    factory: {
      open(name: string, version = 1) {
        const request = { result: null as unknown, error: null, onsuccess: null as Handler, onerror: null as Handler, onupgradeneeded: null as Handler };
        void soon().then(() => {
          if (!all.has(name)) all.set(name, { version: 0, stores: new Map(), connections: new Set(), tail: Promise.resolve() });
          const data = all.get(name)!, upgrade = data.version < version;
          if (upgrade) for (const db of data.connections) db.onversionchange?.();
          request.result = new FakeDb(data);
          data.version = Math.max(data.version, version);
          if (upgrade) request.onupgradeneeded?.();
          request.onsuccess?.();
        });
        return request;
      },
      deleteDatabase(name: string) {
        const request = { onsuccess: null as Handler, onerror: null as Handler, onblocked: null as Handler };
        void soon().then(() => {
          for (const db of all.get(name)?.connections ?? []) db.onversionchange?.();
          lose(name);
          request.onsuccess?.();
        });
        return request;
      },
    } as unknown as IDBFactory,
    /** What Electron's `clearStorageData` does: the database goes and each open connection is closed under its page. */
    clearFromOutside(name: string) {
      for (const db of lose(name)?.connections ?? []) { db.close(); db.onclose?.(); }
    },
    rows: (name: string, store: string) => [...(all.get(name)?.stores.get(store)?.rows.values() ?? [])],
    put: (name: string, store: string, key: string, value: unknown) => { all.get(name)!.stores.get(store)!.rows.set(key, value); },
  };
}
