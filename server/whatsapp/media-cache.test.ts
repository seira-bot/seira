import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { type ChatStore, type MessageKey, openChatStore } from "./chat-store.ts";
import type { WhatsAppRequest, WhatsAppRequestResult } from "./driver.ts";
import { MEDIA_CACHE_HIGH_BYTES, MEDIA_CACHE_LOW_BYTES, type MediaCache, type MediaCacheOptions, openMediaCache } from "./media-cache.ts";
import { deleteMediaFiles } from "./media-files.ts";

type Download = Extract<WhatsAppRequest, { type: "download" }>;

const person = "1555010001@s.whatsapp.net";
const posix = process.platform !== "win32";
const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const refused = (error: Extract<WhatsAppRequestResult, { ok: false }>["error"]): WhatsAppRequestResult => ({ ok: false, error, uncertain: false });

const folders: string[] = [];
const stores: ChatStore[] = [];
const caches: MediaCache[] = [];

afterEach(() => {
  for (const cache of caches.splice(0)) cache.close();
  for (const store of stores.splice(0)) store.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** An engine that writes the `ref` of a file as its bytes. `answer` takes its place. */
function setup(options: Partial<MediaCacheOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-cache-"));
  folders.push(dir);
  const state = {
    time: 1_700_000_000_000,
    isPrivate: false,
    answer: (request: Download): WhatsAppRequestResult | Promise<WhatsAppRequestResult> => {
      writeFileSync(request.path, request.ref, { flag: "r+" });
      return { ok: true };
    },
  };
  const now = () => state.time;
  const store = openChatStore({ dir: join(dir, "wa"), keepPrivate: () => state.isPrivate, now });
  stores.push(store);
  const requests: Download[] = [];
  const lines: string[] = [];
  const openCache = () => {
    const cache = openMediaCache({
      store,
      driver: {
        request: async (request) => {
          if (request.type !== "download") throw new Error("not a download");
          requests.push(request);
          return state.answer(request);
        },
      },
      now,
      log: (line) => lines.push(line),
      ...options,
    });
    caches.push(cache);
    return cache;
  };
  /** Stores a message with a file that has these bytes. */
  const receive = (id: string, bytes: string, extra: Partial<WaMessage> = {}, media: Partial<NonNullable<WaMessage["media"]>> = {}): MessageKey => {
    const file = { mime: "image/jpeg", size: bytes.length, sha256: sha(bytes), ref: bytes, ...media };
    store.store("n1", { chat: person, id, sender: person, from_me: false, at: state.time, kind: "image", media: file, ...extra }, "live");
    return { numberId: "n1", chat: person, id, sender: person };
  };
  const erase = (id: string) =>
    store.store("n1", { chat: person, id, sender: person, from_me: false, at: state.time, kind: "text", change: "delete" }, "live");
  const files = () => readdirSync(store.mediaDir).sort();
  return { state, store, requests, lines, openCache, receive, erase, files };
}

/** A promise that the test ends itself. */
function gate() {
  let open = () => {};
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, passed };
}

describe("a file is downloaded on demand", () => {
  it("downloads a file once, keeps it under its hash, and gives it from the cache after that", async () => {
    const { store, requests, openCache, receive, files } = setup();
    const key = receive("M1", "garden", {}, { name: "../garden.jpg" });
    const cache = openCache();
    expect(requests).toEqual([]);

    const path = join(store.mediaDir, sha("garden"));
    const want = { ok: true, path, mime: "image/jpeg", name: "../garden.jpg" };
    await expect(cache.file(key)).resolves.toEqual(want);
    expect(readFileSync(path, "utf8")).toBe("garden");
    if (posix) expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(requests).toEqual([{ type: "download", number: "n1", ref: "garden", path: expect.stringMatching(/[\\/]media[\\/][0-9a-f]{32}\.part$/) }]);

    await expect(cache.file(key)).resolves.toEqual(want);
    expect(requests).toHaveLength(1);
    expect(files()).toEqual([sha("garden")]);
  });

  it("gives the engine an empty file, so that a late write cannot bring back a deleted one", async () => {
    const { state, openCache, receive } = setup();
    let size = -1;
    state.answer = ({ path }) => {
      size = statSync(path).size;
      return refused("failed");
    };
    await openCache().file(receive("M1", "garden"));
    expect(size).toBe(0);
  });

  it("downloads a cached file again when its bytes have changed", async () => {
    const { store, requests, openCache, receive } = setup();
    const key = receive("M1", "garden");
    const cache = openCache();
    await cache.file(key);
    const path = join(store.mediaDir, sha("garden"));
    writeFileSync(path, "broken");
    await expect(cache.file(key)).resolves.toMatchObject({ ok: true });
    expect(readFileSync(path, "utf8")).toBe("garden");
    expect(requests).toHaveLength(2);
  });

  it("deletes a cached file whose bytes have changed, also when it cannot be downloaded again", async () => {
    const { state, store, openCache, receive, files } = setup();
    const key = receive("M1", "garden");
    const cache = openCache();
    writeFileSync(join(store.mediaDir, sha("garden")), "broken");
    state.answer = () => refused("not_found");
    await expect(cache.file(key)).resolves.toEqual({ ok: false, error: "not_found" });
    expect(files()).toEqual([]);
  });

  it.runIf(posix)("does not give a link in the place of a cached file", async () => {
    const { store, requests, openCache, receive } = setup();
    const key = receive("M1", "garden");
    const outside = join(store.mediaDir, "..", "outside");
    writeFileSync(outside, "garden");
    const path = join(store.mediaDir, sha("garden"));
    symlinkSync(outside, path);
    await expect(openCache().file(key)).resolves.toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(lstatSync(path).isFile()).toBe(true);
  });

  it("does not follow a folder in the place of a file", async () => {
    const { store, openCache, receive } = setup();
    const key = receive("M1", "garden");
    const cache = openCache();
    mkdirSync(join(store.mediaDir, sha("garden")));
    await expect(cache.file(key)).resolves.toMatchObject({ ok: false });
  });

  it("asks for nothing when a message has no file that can be downloaded", async () => {
    const { requests, openCache, receive } = setup();
    const cache = openCache();
    const plain = receive("M1", "", { kind: "text", text: "hi", media: undefined });
    await expect(cache.file(plain)).resolves.toEqual({ ok: false, error: "not_found" });
    await expect(cache.file({ ...plain, id: "OTHER" })).resolves.toEqual({ ok: false, error: "not_found" });
    await expect(cache.file(receive("M2", "a", {}, { ref: undefined }))).resolves.toEqual({ ok: false, error: "no_media" });
    await expect(cache.file(receive("M3", "a", {}, { sha256: undefined }))).resolves.toEqual({ ok: false, error: "no_media" });
    expect(requests).toEqual([]);
  });

  it("never downloads or gives a file of a chat in Keep private (AC-31)", async () => {
    const { state, requests, openCache, receive } = setup();
    const key = receive("M1", "garden");
    const other = receive("M2", "pond");
    const cache = openCache();
    await cache.file(key);
    state.isPrivate = true;
    await expect(cache.file(key)).resolves.toEqual({ ok: false, error: "not_found" });
    await expect(cache.file(other)).resolves.toEqual({ ok: false, error: "not_found" });
    expect(requests).toHaveLength(1);
  });
});

describe("a download that fails leaves nothing behind", () => {
  it("refuses bytes that do not match the hash of the message", async () => {
    const { openCache, receive, files } = setup();
    const key = receive("M1", "garden", {}, { ref: "gardem" });
    await expect(openCache().file(key)).resolves.toEqual({ ok: false, error: "wrong_hash" });
    expect(files()).toEqual([]);
  });

  it("refuses a file over the limit: by the size of the message, and by the bytes that came", async () => {
    const { requests, openCache, receive, files } = setup({ maxFileBytes: 6 });
    const cache = openCache();
    await expect(cache.file(receive("M1", "seven77"))).resolves.toEqual({ ok: false, error: "too_large" });
    expect(requests).toEqual([]);
    await expect(cache.file(receive("M2", "seven77", {}, { size: 1 }))).resolves.toEqual({ ok: false, error: "too_large" });
    expect(requests).toHaveLength(1);
    expect(files()).toEqual([]);
    await expect(cache.file(receive("M3", "garden"))).resolves.toMatchObject({ ok: true });
  });

  it.each(["not_connected", "not_found", "too_large", "timeout", "child_exited"] as const)("passes on `%s` and can try again", async (error) => {
    const { state, openCache, receive, files } = setup();
    const { answer } = state;
    const key = receive("M1", "garden");
    const cache = openCache();
    state.answer = (request) => {
      writeFileSync(request.path, "gar", { flag: "r+" });
      return refused(error);
    };
    await expect(cache.file(key)).resolves.toEqual({ ok: false, error });
    expect(files()).toEqual([]);
    state.answer = answer;
    await expect(cache.file(key)).resolves.toMatchObject({ ok: true });
  });

  it("deletes the files of running downloads when it closes, and starts no other one", async () => {
    const { state, requests, openCache, receive, files } = setup();
    const { open, passed } = gate();
    const { answer } = state;
    state.answer = async (request) => {
      await passed;
      expect(() => answer(request)).toThrow();
      return { ok: true };
    };
    const cache = openCache();
    const results = ["a", "b", "c", "d", "e"].map((bytes) => cache.file(receive(bytes, bytes)));
    await expect.poll(() => requests.length).toBe(4);
    expect(files()).toHaveLength(4);
    cache.close();
    expect(files()).toEqual([]);
    open();
    const closed = { ok: false, error: "closed" };
    await expect(Promise.all(results)).resolves.toEqual([closed, closed, closed, closed, closed]);
    await expect(cache.file(receive("f", "f"))).resolves.toEqual(closed);
    expect(requests).toHaveLength(4);
    expect(files()).toEqual([]);
  });

  it("deletes what an ended process left: unfinished downloads and files that no message uses", async () => {
    const { store, openCache, receive, files } = setup();
    receive("M1", "garden");
    for (const name of [sha("garden"), sha("pond"), `${"a".repeat(32)}.part`, "other.txt"]) writeFileSync(join(store.mediaDir, name), "x");
    openCache();
    expect(files()).toEqual([sha("garden"), "other.txt"].sort());
  });
});

describe("the downloaded files", () => {
  it("reports their bytes and clears them, including unfinished downloads", async () => {
    const { store, openCache, receive, files } = setup();
    const key = receive("M1", "garden");
    const cache = openCache();
    expect(cache.downloadedBytes()).toBe(0);
    await expect(cache.file(key)).resolves.toMatchObject({ ok: true });
    expect(cache.downloadedBytes()).toBe(6);
    writeFileSync(join(store.mediaDir, `${"a".repeat(32)}.part`), "123");
    expect(cache.clear()).toBe(true);
    expect(files()).toEqual([]);
    expect(cache.downloadedBytes()).toBe(0);
    await expect(cache.file(key)).resolves.toMatchObject({ ok: true });
    expect(files()).toEqual([sha("garden")]);
  });

  it("does not keep a download that runs when the files are cleared", async () => {
    const { state, requests, openCache, receive, files } = setup();
    const { open, passed } = gate();
    const { answer } = state;
    state.answer = async (request) => {
      await passed;
      return answer(request);
    };
    const cache = openCache();
    const key = receive("M1", "garden");
    const result = cache.file(key);
    await expect.poll(() => requests.length).toBe(1);
    cache.clear();
    open();
    await expect(result).resolves.toEqual({ ok: false, error: "cleared" });
    expect(files()).toEqual([]);
    expect(cache.downloadedBytes()).toBe(0);
    state.answer = answer;
    await expect(cache.file(key)).resolves.toMatchObject({ ok: true });
    expect(requests).toHaveLength(2);
  });

  it("downloads again for a request that comes right after the files are cleared", async () => {
    const { state, requests, openCache, receive, files } = setup();
    const { open, passed } = gate();
    const { answer } = state;
    state.answer = async (request) => {
      await passed;
      return answer(request);
    };
    const cache = openCache();
    const key = receive("M1", "garden");
    const first = cache.file(key);
    await expect.poll(() => requests.length).toBe(1);
    cache.clear();
    const after = cache.file(key);
    open();
    await expect(first).resolves.toEqual({ ok: false, error: "cleared" });
    await expect(after).resolves.toMatchObject({ ok: true });
    expect(requests).toHaveLength(2);
    expect(files()).toEqual([sha("garden")]);
  });
});

describe("a file that cannot be deleted", () => {
  // A folder stands for a file that Windows does not delete.
  it("does not stop the cache from opening, or from deleting the other files", async () => {
    const { store, lines, openCache, receive, files } = setup();
    const stuck = [`${"0".repeat(32)}.part`, "0".repeat(64)];
    for (const name of stuck) mkdirSync(join(store.mediaDir, name));
    for (const name of [`${"a".repeat(32)}.part`, "a".repeat(64)]) writeFileSync(join(store.mediaDir, name), "x");
    const cache = openCache();
    expect(files()).toEqual(stuck.toSorted());
    expect(lines).toEqual(["a file could not be deleted"]);
    await expect(cache.file(receive("M1", "garden"))).resolves.toMatchObject({ ok: true });
  });

  it("does not keep the other files of the same messages", () => {
    const { store, files } = setup();
    mkdirSync(join(store.mediaDir, "0".repeat(64)));
    writeFileSync(join(store.mediaDir, "a".repeat(64)), "x");
    expect(() => deleteMediaFiles(store.mediaDir, ["0".repeat(64), "a".repeat(64)])).toThrow();
    expect(files()).toEqual(["0".repeat(64)]);
  });

  it("says when clearing did not finish because a file cannot be deleted, and clears the others", async () => {
    const { store, lines, openCache, receive, files } = setup();
    const cache = openCache();
    await expect(cache.file(receive("M1", "garden"))).resolves.toMatchObject({ ok: true });
    // A folder stands for a file that Windows does not delete.
    mkdirSync(join(store.mediaDir, `${"0".repeat(32)}.part`));
    writeFileSync(join(store.mediaDir, `${"a".repeat(32)}.part`), "x");
    expect(cache.clear()).toBe(false);
    expect(files()).toEqual([`${"0".repeat(32)}.part`]);
    expect(lines).toEqual(["a file could not be deleted"]);
    expect(cache.downloadedBytes()).toBe(0);
  });
});

describe("requests that run together", () => {
  it("shares one download between two requests for the same file", async () => {
    const { requests, openCache, receive } = setup();
    const cache = openCache();
    const key = receive("M1", "garden");
    const forwarded = receive("M2", "garden", {}, { ref: "another handle" });
    const results = await Promise.all([cache.file(key), cache.file(key), cache.file(forwarded)]);
    expect(results.map((result) => result.ok)).toEqual([true, true, true]);
    expect(requests).toHaveLength(1);
  });

  it("shares a failure, but tries the handle of another message with the same file", async () => {
    const { state, requests, openCache, receive, files } = setup();
    const { answer } = state;
    state.answer = async (request) => (request.ref === "old" ? refused("not_found") : answer(request));
    const cache = openCache();
    const old = receive("M1", "garden", {}, { ref: "old" });
    const fresh = receive("M2", "garden");
    const results = await Promise.all([cache.file(old), cache.file(old), cache.file(fresh)]);
    expect(results.map((result) => result.ok)).toEqual([false, false, true]);
    expect(requests.map((request) => request.ref)).toEqual(["old", "garden"]);
    expect(files()).toEqual([sha("garden")]);
  });

  it("runs four downloads at a time", async () => {
    const { state, requests, openCache, receive } = setup();
    const { answer } = state;
    let running = 0;
    let most = 0;
    state.answer = async (request) => {
      most = Math.max(most, (running += 1));
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      return answer(request);
    };
    const cache = openCache();
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => cache.file(receive(`M${i}`, `file ${i}`))));
    expect(results.every((result) => result.ok)).toBe(true);
    expect(requests).toHaveLength(10);
    expect(most).toBe(4);
  });
});

describe("a message that goes away during its download", () => {
  const cases: [string, (rig: ReturnType<typeof setup>) => void][] = [
    ["is deleted for everyone", ({ erase }) => erase("M1")],
    ["expires", ({ state }) => (state.time += 10_000)],
    ["gets Keep private", ({ state }) => (state.isPrivate = true)],
  ];
  it.each(cases)("leaves no file when it %s", async (_, change) => {
    const rig = setup();
    const { answer } = rig.state;
    rig.state.answer = (request) => {
      change(rig);
      return answer(request);
    };
    const key = rig.receive("M1", "garden", { expires_at: rig.state.time + 5_000 });
    await expect(rig.openCache().file(key)).resolves.toEqual({ ok: false, error: "not_found" });
    expect(rig.files()).toEqual([]);
  });

  it("keeps the file for another message that waits for it", async () => {
    const rig = setup();
    const { answer } = rig.state;
    rig.state.answer = (request) => {
      rig.erase("M1");
      return answer(request);
    };
    const cache = rig.openCache();
    const results = await Promise.all([cache.file(rig.receive("M1", "garden")), cache.file(rig.receive("M2", "garden"))]);
    expect(results).toMatchObject([{ ok: false, error: "not_found" }, { ok: true }]);
    expect(rig.files()).toEqual([sha("garden")]);
  });

  it("gives nothing to a second request whose own message goes away while it shares the download", async () => {
    const rig = setup();
    const { answer } = rig.state;
    rig.state.answer = (request) => {
      rig.erase("M2");
      return answer(request);
    };
    const cache = rig.openCache();
    const results = await Promise.all([cache.file(rig.receive("M1", "garden")), cache.file(rig.receive("M2", "garden"))]);
    expect(results).toMatchObject([{ ok: true }, { ok: false, error: "not_found" }]);
    expect(rig.requests).toHaveLength(1);
  });

  it("starts no download for a message that went away while it waited for its turn", async () => {
    const rig = setup();
    const { answer } = rig.state;
    const { open, passed } = gate();
    rig.state.answer = async (request) => {
      await passed;
      return answer(request);
    };
    const cache = rig.openCache();
    const first = ["a", "b", "c", "d"].map((bytes) => cache.file(rig.receive(bytes, bytes)));
    await expect.poll(() => rig.requests.length).toBe(4);
    const last = cache.file(rig.receive("M1", "garden"));
    rig.erase("M1");
    open();
    await Promise.all(first);
    await expect(last).resolves.toEqual({ ok: false, error: "not_found" });
    expect(rig.requests).toHaveLength(4);
  });
});

describe("the size of the cache (AC-42)", () => {
  it("has a high limit of 2 GB, a low one of 1.5 GB, and 16 MB for each file", async () => {
    expect([MEDIA_CACHE_HIGH_BYTES, MEDIA_CACHE_LOW_BYTES]).toEqual([2_147_483_648, 1_610_612_736]);
    const { openCache, receive } = setup();
    const cache = openCache();
    await expect(cache.file(receive("M1", "a", {}, { size: 16_777_217 }))).resolves.toEqual({ ok: false, error: "too_large" });
    await expect(cache.file(receive("M2", "b", {}, { size: 16_777_216 }))).resolves.toMatchObject({ ok: true });
  });

  it("deletes the least recently used files when the folder is above the high limit, until it is below the low one", async () => {
    const { state, openCache, receive, files } = setup({ highBytes: 40, lowBytes: 30 });
    const cache = openCache();
    const bytes = ["a", "b", "c", "d", "e"].map((letter) => letter.repeat(10));
    const keys = bytes.map((content) => receive(content[0]!, content));
    for (const key of keys.slice(0, 4)) {
      state.time += 1_000;
      await cache.file(key);
    }
    expect(files()).toHaveLength(4);
    // The first file is used again, so the second one is now the oldest.
    state.time += 1_000;
    await cache.file(keys[0]!);
    state.time += 1_000;
    await expect(cache.file(keys[4]!)).resolves.toMatchObject({ ok: true });
    expect(files()).toEqual([sha(bytes[0]!), sha(bytes[4]!)].sort());
  });

  it("trims when it opens, and never deletes the file that was just asked for", async () => {
    const { store, openCache, receive, files } = setup({ highBytes: 5, lowBytes: 5 });
    for (const [index, bytes] of ["old", "new"].entries()) {
      receive(bytes, bytes);
      writeFileSync(join(store.mediaDir, sha(bytes)), bytes);
      utimesSync(join(store.mediaDir, sha(bytes)), index + 1, index + 1);
    }
    const cache = openCache();
    expect(files()).toEqual([sha("new")]);
    await expect(cache.file(receive("M1", "larger than all"))).resolves.toMatchObject({ ok: true });
    expect(existsSync(join(store.mediaDir, sha("larger than all")))).toBe(true);
    expect(files()).toHaveLength(1);
  });
});
