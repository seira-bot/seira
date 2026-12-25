import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createSavedCopies, SAVED_SERVERS_MAX } from "./saved-copies.mjs";

const LOCAL = "http://127.0.0.1:8799";
const server = (name) => ({ id: name, origin: `https://${name}.example.test` });

function fixture(environments = [], kept = null) {
  const state = { environments, dir: "/data/main", dirs: new Set(["/data/main", "/data/side"]), kept, cleared: [], at: 1, fails: false };
  const copies = createSavedCopies({
    store: { read: () => { if (!state.kept) throw new Error("ENOENT"); return state.kept; }, write: (value) => { state.kept = structuredClone(value); } },
    clear: async (origin) => { state.cleared.push(origin); if (state.hangs) await (state.hangs === true ? new Promise(() => {}) : state.hangs); else if (state.fails) throw new Error("busy"); },
    saved: () => ({ environments: state.environments }), localOrigin: () => LOCAL, localDir: () => state.dir, exists: (dir) => state.dirs.has(dir), now: () => state.at++,
  });
  return { state, copies, origins: () => state.kept.opened.map((entry) => entry.origin) };
}

test("a server that leaves the list loses its copy at once, and again when the window has left its page", async () => {
  const f = fixture([server("a"), server("b")]);
  await f.copies.navigated("https://a.example.test/chat");
  assert.deepEqual(f.state.cleared, []);
  f.state.environments = [server("b")];
  await f.copies.listChanged();
  assert.deepEqual(f.state.cleared, ["https://a.example.test"]);
  await f.copies.navigated("https://b.example.test/");
  assert.deepEqual(f.state.cleared, ["https://a.example.test", "https://a.example.test"]);
  await f.copies.navigated("https://b.example.test/");
  assert.equal(f.state.cleared.length, 2, "and only once");
  assert.deepEqual(f.origins(), ["https://b.example.test"]);
});

test("a server that left while the app was closed is cleared at the next opening", async () => {
  const f = fixture([], { opened: [{ origin: "https://a.example.test", dir: null, at: 1 }] });
  await f.copies.navigated(`${LOCAL}/`);
  assert.deepEqual(f.state.cleared, ["https://a.example.test"]);
});

test("the sixth server opened takes the copy of the least recently opened one", async () => {
  const servers = ["a", "b", "c", "d", "e", "f"].map(server), f = fixture(servers);
  for (const one of servers.slice(0, SAVED_SERVERS_MAX)) await f.copies.navigated(`${one.origin}/`);
  await f.copies.navigated("https://a.example.test/");
  assert.deepEqual(f.state.cleared, []);
  await f.copies.navigated("https://f.example.test/");
  assert.deepEqual(f.state.cleared, ["https://b.example.test"]);
  assert.equal(f.origins().length, SAVED_SERVERS_MAX);
});

test("a workspace of this computer that goes takes the local address's copies, and one that stays takes none", async () => {
  const f = fixture([{ id: "side", dataDir: "/data/side" }]);
  await f.copies.navigated(`${LOCAL}/`);
  f.state.dir = "/data/side";
  await f.copies.navigated(`${LOCAL}/`);
  f.state.dir = "/data/main";
  await f.copies.navigated(`${LOCAL}/`);
  await f.copies.listChanged();
  assert.deepEqual(f.state.cleared, []);
  f.state.environments = [];
  await f.copies.listChanged();
  assert.deepEqual(f.state.cleared, [LOCAL]);
  assert.deepEqual(f.state.kept.opened, []);
});

test("a workspace whose folder is gone counts as removed", async () => {
  const f = fixture();
  f.state.dir = "/data/side";
  await f.copies.navigated(`${LOCAL}/`);
  f.state.dirs.delete("/data/side");
  await f.copies.listChanged();
  assert.deepEqual(f.state.cleared, [LOCAL]);
});

test("a page that is no server of the list, a waiting screen and a damaged record are left out", async () => {
  const f = fixture([server("a")], { opened: [{ origin: 5 }, null, { origin: "https://a.example.test", dir: null, at: "x" }] });
  await f.copies.navigated("https://other.example.test/");
  await f.copies.navigated("not an address");
  await f.copies.navigated(`${LOCAL}/home`);
  assert.deepEqual(f.state.cleared, []);
  assert.deepEqual(f.state.kept?.opened.filter((entry) => entry?.origin === LOCAL), []);
});

test("ending the pairing with another computer clears the local address, and a clear that fails breaks nothing", async () => {
  const f = fixture();
  f.state.fails = true;
  await f.copies.navigated(`${LOCAL}/`);
  await f.copies.unpaired();
  assert.deepEqual(f.state.cleared, [LOCAL]);
});

const later = async (f) => createSavedCopies({
  store: { read: () => structuredClone(f.state.kept), write: (value) => { f.state.kept = structuredClone(value); } }, clear: async (origin) => { f.state.cleared.push(origin); },
  saved: () => ({ environments: f.state.environments }), localOrigin: () => LOCAL, localDir: () => f.state.dir, exists: (dir) => f.state.dirs.has(dir),
}).navigated(`${LOCAL}/`);

test("a clear that failed for a removed workspace is tried once at each later event, until it works", async () => {
  const f = fixture([{ id: "side", dataDir: "/data/side" }]);
  f.state.dir = "/data/side";
  await f.copies.navigated(`${LOCAL}/`);
  f.state.environments = [];
  f.state.dir = "/data/main";
  f.state.fails = true;
  await f.copies.listChanged();
  assert.deepEqual(f.state.cleared, [LOCAL]);
  await f.copies.navigated(`${LOCAL}/`);
  assert.deepEqual(f.state.cleared, [LOCAL, LOCAL], "one try for one event");
  f.state.fails = false;
  await f.copies.listChanged();
  assert.equal(f.state.cleared.length, 3);
  await f.copies.listChanged();
  await f.copies.navigated(`${LOCAL}/`);
  assert.equal(f.state.cleared.length, 3, "and never after it worked");
});

test("a clear that failed for the sixth server is tried again, and takes no place among the five", async () => {
  const servers = ["a", "b", "c", "d", "e", "f"].map(server), f = fixture(servers);
  for (const one of servers.slice(0, SAVED_SERVERS_MAX)) await f.copies.navigated(`${one.origin}/`);
  f.state.fails = true;
  await f.copies.navigated("https://f.example.test/");
  assert.deepEqual(f.state.cleared, ["https://a.example.test"]);
  assert.equal(f.origins().length, SAVED_SERVERS_MAX);
  f.state.fails = false;
  await f.copies.navigated("https://f.example.test/");
  assert.deepEqual(f.state.cleared, ["https://a.example.test", "https://a.example.test"]);
  await f.copies.navigated("https://f.example.test/");
  assert.equal(f.state.cleared.length, 2);
});

test("a clear the app's end cut off is done at the next start", async () => {
  for (const end of ["listChanged", "unpaired"]) {
    const f = fixture([{ id: "side", dataDir: "/data/side" }]);
    f.state.dir = "/data/side";
    await f.copies.navigated(`${LOCAL}/`);
    f.state.environments = [];
    f.state.hangs = true;
    void f.copies[end]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.state.cleared, [LOCAL]);
    f.state.dir = "/data/main";
    await later(f);
    assert.deepEqual(f.state.cleared, [LOCAL, LOCAL], end);
    await later(f);
    assert.equal(f.state.cleared.length, 2);
  }
});

test("a clear that works does not settle a newer one that failed", async () => {
  const f = fixture([server("a"), server("b")]);
  await f.copies.navigated("https://a.example.test/");
  f.state.environments = [server("b")];
  let finish;
  f.state.hangs = new Promise((resolve) => { finish = resolve; });
  const first = f.copies.listChanged();
  await new Promise((resolve) => setImmediate(resolve));
  Object.assign(f.state, { hangs: false, fails: true });
  await f.copies.navigated("https://b.example.test/");
  finish();
  await first;
  f.state.fails = false;
  await f.copies.listChanged();
  assert.equal(f.state.cleared.length, 3);
});

test("the app tells it about every page, every change of the list and every end of a pairing", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(main, /on\("did-navigate", [^\n]*savedCopies\(\)\.navigated\(url\)/);
  assert.match(main, /function persistEnvironments\(next\) \{\n(?: {2}.*\n)*? {2}.*savedCopies\(\)\.listChanged\(\)/);
  assert.match(main, /createLocalProfiles\(\{[^\n]*savedCopies\(\)\.listChanged\(\)/);
  assert.equal(main.match(/desktopRemoteAccess = null; await savedCopies\(\)\.unpaired\(\);/g)?.length, 2);
});

test("a server opens without its answer only while it is in the list and its page said so", async () => {
  const servers = ["a", "b", "c", "d", "e", "f"].map(server), f = fixture(servers), a = "https://a.example.test", page = `${a}/`;
  f.copies.opensAlone(a, true);
  assert.equal(f.copies.opens(a), false, "never opened");
  const ready = async () => { await f.copies.navigated(page); f.copies.opensAlone(a, true); assert.equal(f.copies.opens(a), true); };
  await ready();
  await f.copies.navigated("https://b.example.test/");
  assert.equal(f.copies.opens("https://b.example.test"), false);
  await f.copies.navigated(page);
  assert.equal(f.copies.opens(a), true, "opened again: still so");
  assert.equal(fixture(servers, f.state.kept).copies.opens(a), true, "after a restart too");
  f.copies.opensAlone(a, false);
  assert.equal(f.copies.opens(a), false, "signed out");

  await ready();
  for (const one of servers.slice(1)) await f.copies.navigated(`${one.origin}/`);
  assert.equal(f.copies.opens(a), false, "the sixth server took its place");

  await ready();
  f.state.fails = true;
  f.state.environments = servers.slice(1);
  await f.copies.listChanged();
  f.state.environments = servers;
  assert.equal(f.copies.opens(a), false, "removed, and the clear is still owed");
  assert.equal(fixture(servers, f.state.kept).copies.opens(a), false);
  await f.copies.navigated(page);
  assert.equal(f.copies.opens(a), false, "the list again, but not its word");
});

test("a clear takes the kept app files and their worker too", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(main, /createSavedCopies\(\{[^\n]*storages: \["indexdb", "cachestorage", "serviceworkers"\]/);
});
