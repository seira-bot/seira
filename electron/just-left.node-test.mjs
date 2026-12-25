import assert from "node:assert/strict";
import { test } from "node:test";
import { BACK_HEADER, BACK_WITHIN_MS } from "./just-left.mjs";
import { createSavedCopies } from "./saved-copies.mjs";

const A = "https://a.example.test", B = "https://b.example.test", C = "https://c.example.test", LOCAL = "http://127.0.0.1:8799", CLOUD = "https://cloud.example.test";

/** One run of the app, with three servers connected by hand. `kept` is what an earlier run left on disk. */
function run(kept = null) {
  const state = { kept, at: 1_000_000, servers: [A, B, C], local: LOCAL };
  const copies = createSavedCopies({
    store: { read: () => { if (!state.kept) throw new Error("ENOENT"); return state.kept; }, write: (value) => { state.kept = structuredClone(value); } },
    clear: async () => {}, saved: () => ({ environments: state.servers.map((origin) => ({ id: origin, origin })) }),
    localOrigin: () => state.local, localDir: () => "/data", exists: () => true, now: () => state.at,
  });
  const { justLeft } = copies;
  /** The window loads the page at `url`: whether it opens at once, as its worker and then the page itself learn it. */
  const load = async (url) => {
    const { extraHeaders } = justLeft.loadOptions(url);
    assert.ok(extraHeaders === undefined || extraHeaders === `${BACK_HEADER}: ${state.at}`);
    await copies.navigated(url);
    return [extraHeaders !== undefined, justLeft.cameBack(new URL(url).origin)];
  };
  /** The same, and the server names the person: the page has its files and its copy. */
  const visit = async (origin) => {
    const opened = await load(`${origin}/`);
    justLeft.answered(origin, true);
    copies.opensAlone(origin, true);
    return opened;
  };
  return { state, copies, justLeft, load, visit };
}

const AT_ONCE = [true, true], WAITS = [false, false];

test("a server that the window left a moment ago opens at once, and a second load of it waits", async () => {
  const { copies, justLeft, visit } = run();
  assert.deepEqual([await visit(A), await visit(B)], [WAITS, WAITS]);
  assert.deepEqual([await visit(A), await visit(B), await visit(A)], [AT_ONCE, AT_ONCE, AT_ONCE]);
  await copies.navigated(`${A}/`);
  assert.equal(justLeft.cameBack(A), false, "the page loaded itself again");
  await visit(B);
  assert.notDeepEqual(justLeft.loadOptions(`${A}/`), {});
  await copies.navigated(`${A}/`);
  await copies.navigated(`${A}/`);
  assert.equal(justLeft.cameBack(A), false, "also when the first load never asked");
});

test("only the last server, and only for five minutes", async () => {
  const { state, copies, justLeft, load, visit } = run();
  for (const origin of [A, B, C]) await visit(origin);
  assert.deepEqual(await load(`${A}/`), WAITS, "the window was at another one since");

  for (const [later, opened] of [[BACK_WITHIN_MS - 1, AT_ONCE], [BACK_WITHIN_MS, WAITS], [-1, WAITS]]) {
    await visit(A);
    await visit(B);
    state.at += later;
    assert.deepEqual(await load(`${A}/`), opened, `${later} ms later`);
  }

  await visit(A);
  await visit(B);
  assert.notDeepEqual(justLeft.loadOptions(`${A}/`), {});
  state.at += BACK_WITHIN_MS;
  await copies.navigated(`${A}/`);
  assert.equal(justLeft.cameBack(A), false, "that load failed, and the page came with a later one");
});

test("never after the server or the person ended it, until the server names a person again", async () => {
  const ends = {
    "its page heard that nobody is signed in, or something else answered": ({ justLeft }) => justLeft.answered(A, false),
    "the person signed out, or another one signed in": ({ copies }) => copies.opensAlone(A, false),
    "the session ended while the window was elsewhere": ({ justLeft }) => justLeft.responded({ url: `${A}/api/auth/session`, statusCode: 403 }),
    "another request was refused": ({ justLeft }) => justLeft.responded({ url: `${A}/api/inbox/count`, statusCode: 401 }),
    "it was removed from the list": ({ state, copies }) => { state.servers = [B, C]; return copies.listChanged(); },
  };
  for (const [what, end] of Object.entries(ends)) {
    const app = run();
    await app.visit(A);
    await app.visit(B);
    await end(app);
    assert.deepEqual(await app.load(`${A}/`), WAITS, what);
    app.state.servers = [A, B, C];
    await app.visit(B);
    assert.deepEqual(await app.load(`${A}/`), WAITS, `${what}, and it named nobody since`);
    await app.visit(A);
    await app.visit(B);
    assert.deepEqual(await app.load(`${A}/`), AT_ONCE);

    await app.visit(B);
    assert.notDeepEqual(app.justLeft.loadOptions(`${A}/`), {});
    await end(app);
    await app.copies.navigated(`${A}/`);
    assert.equal(app.justLeft.cameBack(A), false, `${what}, while its page was loading`);
  }

  const { justLeft, load, visit } = run();
  await visit(A);
  await visit(B);
  justLeft.responded({ url: `${B}/api/auth/session`, statusCode: 403 });
  justLeft.responded({ url: `${A}/api/settings`, statusCode: 403 });
  justLeft.responded({ url: `${A}/api/auth/session`, statusCode: 200 });
  assert.deepEqual(await load(`${A}/`), AT_ONCE, "another server's session, or a right that this person does not have");
});

test("not from an earlier run of the app, nor when this run's server has not answered", async () => {
  const before = run();
  await before.visit(A);
  await before.visit(B);
  const { copies, load, visit } = run(before.state.kept);
  assert.equal(copies.opens(A), true, "it still opens without its server");
  await load(`${A}/`);
  await visit(B);
  assert.deepEqual(await load(`${A}/`), WAITS);
});

test("never the app's own address, though a server that was added through a tunnel had it and left its files there", async () => {
  const { state, copies, load, visit } = run();
  state.servers.push(LOCAL);
  state.local = "http://127.0.0.1:18799";
  await visit(LOCAL);
  await visit(B);
  assert.deepEqual(await visit(LOCAL), AT_ONCE, "a server like any other while the app has another address");
  await visit(B);
  state.local = LOCAL;
  assert.equal(copies.opens(LOCAL), true, "its files are still there");
  assert.deepEqual(await load(`${LOCAL}/`), WAITS);
});

test("nor while that tunnel still answers at the app's own address", async () => {
  const { state, copies, load, visit } = run({ opened: [{ origin: LOCAL, dir: null, at: 1, opens: true }] });
  state.servers.push(LOCAL);
  await visit(LOCAL);
  await visit(B);
  assert.equal(copies.opens(LOCAL), true);
  assert.deepEqual(await load(`${LOCAL}/`), WAITS);
});

test("never this computer, a Cloud, or another page than the server's own", async () => {
  const { load, visit } = run();
  for (const origin of [LOCAL, CLOUD]) {
    await visit(origin);
    await visit(B);
    assert.deepEqual(await load(`${origin}/`), WAITS);
  }
  await visit(A);
  await visit(B);
  assert.deepEqual(await load(`${A}/pair#code=1`), WAITS);
});
