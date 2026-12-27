import assert from "node:assert/strict";
import test from "node:test";

import localOrigin from "./local-origin.cjs";
import { installAppFiles, keptPageFailed, reopenSavedServer, serverAnswers, serverOpens } from "./saved-server.mjs";

const office = { kind: "remote", id: "vps", name: "pro cloud", origin: "https://seira-u-gone.fly.dev" };
const answering = (status) => async () => new Response("{}", { status });
const gone = async () => { throw new TypeError("fetch failed"); };
const asked = (responses) => {
  const shown = [];
  return { shown, dialog: { showMessageBox: async (options) => { shown.push(options); return { response: responses.shift() ?? 2 }; } } };
};

test("a server answers with any status but a proxy's 5xx; a name that doesn't resolve, a refused or a slow one doesn't", async () => {
  for (const status of [200, 401, 404]) assert.equal(await serverAnswers(office.origin, answering(status)), true, String(status));
  for (const status of [502, 503]) assert.equal(await serverAnswers(office.origin, answering(status)), false, String(status));
  assert.equal(await serverAnswers(office.origin, gone), false);
  const slow = (_url, init) => new Promise((_, fail) => init.signal.addEventListener("abort", () => fail(init.signal.reason)));
  assert.equal(await serverAnswers(office.origin, slow, 20), false, "no answer within the look");
});

test("the window goes to a server that answers without asking anything", async () => {
  const { shown, dialog } = asked([]);
  assert.equal(await serverOpens(office, { fetch: answering(200), dialog, forget: () => assert.fail("nothing to forget") }), true);
  assert.deepEqual(shown, []);
});

test("one that doesn't answer is the person's choice: Cancel stays put, Remove forgets it, Try again looks once more", async () => {
  const cancel = asked([2]);
  assert.equal(await serverOpens(office, { fetch: gone, dialog: cancel.dialog, forget: () => assert.fail("not asked to") }), false);
  assert.equal(cancel.shown[0].message, "pro cloud isn't answering");
  assert.match(cancel.shown[0].detail, /seira-u-gone\.fly\.dev/);
  assert.deepEqual(cancel.shown[0].buttons, ["Try again", "Remove from list", "Cancel"]);

  const forgotten = [];
  const remove = asked([1]);
  assert.equal(await serverOpens(office, { fetch: gone, dialog: remove.dialog, forget: (id) => forgotten.push(id) }), false);
  assert.deepEqual(forgotten, ["vps"]);

  let tries = 0;
  const back = async () => (++tries < 2 ? gone() : new Response("{}", { status: 200 }));
  const retry = asked([0]);
  assert.equal(await serverOpens(office, { fetch: back, dialog: retry.dialog, forget: () => assert.fail("not asked to") }), true, "it answered the second time");
  assert.equal(retry.shown.length, 1);
});

const failing = (code) => async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code } }); };
const plainDetail = (host) => `Nothing answers at ${host}. If that server is gone for good, remove it from your list. Your bots elsewhere aren't affected.`;
async function detailFor(origin, deps) {
  const { shown, dialog } = asked([2]);
  const quiet = { tailnet: () => true, magicDns: async () => assert.fail("Tailscale is not asked"), forget: () => assert.fail("not asked to") };
  assert.equal(await serverOpens({ ...office, origin }, { ...quiet, dialog, ...deps }), false);
  assert.equal(shown.length, 1);
  return shown[0].detail;
}
const tailnetName = "https://office.example-tailnet.ts.net";

test("a tailnet server while Tailscale is off here: the dialog says so, and that the server may be down too", async () => {
  for (const code of ["ENOTFOUND", "ETIMEDOUT", "ENETUNREACH"]) {
    const detail = await detailFor(tailnetName, { fetch: failing(code), tailnet: () => false });
    assert.match(detail, /^office\.example-tailnet\.ts\.net is on a Tailscale network, and Tailscale isn't connected on this computer\./, code);
    assert.match(detail, /The server itself may also be down, so remove it from your list only if it's gone for good\./, code);
  }
});

test("a tailnet server when the check can't confirm the cause: Tailscale is only a possible one", async () => {
  const maybe = /^Nothing answers at .*\. Tailscale may be off or disconnected on this computer, or the server itself may be down\. Check Tailscale here and try again before you remove/;
  for (const address of ["http://100.101.102.103:8799", "http://[fd7a:115c:a1e0::1]:8799"]) assert.match(await detailFor(address, { fetch: failing("ETIMEDOUT"), tailnet: () => false }), maybe, "the range alone proves no tailnet");
  assert.match(await detailFor(tailnetName, { fetch: failing("ECONNREFUSED"), tailnet: () => false }), maybe, "a machine there refused, so there was a way to it");
  assert.match(await detailFor(tailnetName, { fetch: answering(502), tailnet: () => false }), maybe);
  assert.match(await detailFor(tailnetName, { fetch: gone, tailnet: () => { throw new Error("no interfaces"); } }), maybe);
});

test("a tailnet server that is down while Tailscale is connected here: Tailscale here is not blamed", async () => {
  const connected = /^Tailscale is connected on this computer, but nothing answers at .*\. The server may be down or disconnected from Tailscale, or this computer may be signed in to a different tailnet\./;
  for (const fetch of [failing("ETIMEDOUT"), failing("ECONNREFUSED"), failing("EHOSTUNREACH"), answering(502)]) assert.match(await detailFor(tailnetName, { fetch }), connected);
  assert.match(await detailFor("http://100.101.102.103:8799", { fetch: failing("ETIMEDOUT") }), connected);
  for (const magicDns of [async () => true, async () => null, async () => { throw new Error("no tool"); }]) assert.match(await detailFor(tailnetName, { fetch: failing("ENOTFOUND"), magicDns }), connected);
});

test("MagicDNS is named only when Tailscale says it is off, and a Tailscale that hangs doesn't hold the dialog", { timeout: 5_000 }, async () => {
  const off = await detailFor(tailnetName, { fetch: failing("ENOTFOUND"), magicDns: async () => false });
  assert.match(off, /can't be found because MagicDNS is off for your tailnet\..* The server itself may also be down/);
  assert.match(await detailFor(tailnetName, { fetch: failing("ENOTFOUND"), magicDns: () => new Promise(() => {}), tailscaleTimeoutMs: 20 }), /^Tailscale is connected on this computer, but nothing answers/);
});

test("an address no tailnet owns keeps its words, and Tailscale isn't looked at", async () => {
  const tailnet = () => assert.fail("Tailscale is not looked at");
  for (const host of ["seira-u-gone.fly.dev", "192.168.1.20:8799", "ts.net.example.com"]) assert.equal(await detailFor(`http://${host}`, { fetch: failing("ENOTFOUND"), tailnet }), plainDetail(host));
});

test("Try again checks Tailscale anew", async () => {
  const { shown, dialog } = asked([0, 2]);
  const states = [false, true];
  await serverOpens({ ...office, origin: tailnetName }, { fetch: failing("ETIMEDOUT"), dialog, forget: () => assert.fail("not asked to"), tailnet: () => states.shift() });
  assert.match(shown[0].detail, /Tailscale isn't connected on this computer/);
  assert.match(shown[1].detail, /^Tailscale is connected on this computer/);
});

test("the way back opens a saved server that answers, and gives up on one that left the list or a newer show() took over", async () => {
  const entry = { id: "vps", origin: office.origin };
  let opened = null;
  const open = (more = {}) => ({ saved: () => [entry], fetch: answering(200), opened: (found) => { opened = found; return true; }, ...more });
  assert.equal(await reopenSavedServer({ origin: office.origin }, open()), true, "saved here and answering: it opens");
  assert.equal(opened.id, "vps");
  assert.equal(await reopenSavedServer({ origin: "https://elsewhere.example.test" }, open()), false, "not saved here any more");
  assert.equal(await reopenSavedServer({ origin: office.origin }, open({ fetch: gone })), false, "nothing answers at it");
  assert.equal(await reopenSavedServer({ origin: office.origin }, open({ still: () => false })), false, "a newer show() took over");
  assert.equal(await reopenSavedServer({ origin: null }, open()), false, "no server named");
  let looks = 0;
  opened = null;
  const left = () => { looks += 1; return looks === 1 ? [entry] : []; };
  assert.equal(await reopenSavedServer({ origin: office.origin }, { saved: left, fetch: answering(200), opened: (found) => { opened = found; return true; } }), false, "forgotten while it was asked");
  assert.equal(opened, null, "never opened the environment that is now active");
});

test("a server whose page opens from this device opens at once: no look, no dialog", async () => {
  const { shown, dialog } = asked([]);
  const deps = { fetch: async () => assert.fail("no look"), dialog, forget: () => assert.fail("nothing to forget") };
  assert.equal(await serverOpens(office, { ...deps, opens: (origin) => origin === office.origin }), true);
  assert.deepEqual(shown, []);
  const other = asked([2]);
  assert.equal(await serverOpens(office, { ...deps, fetch: gone, dialog: other.dialog, opens: () => false }), false);
  assert.equal(other.shown.length, 1, "without it: today's dialog");
});

test("only the page of a server connected by hand may keep its files, under its own address", async () => {
  const handlers = {}, said = [], answered = [];
  installAppFiles({ ipcMain: { handle: (channel, handler) => { handlers[channel] = handler; } }, saved: () => [office, { ...office, id: "cloud", origin: "https://my-cloud.example.test", cloud: { id: "c" } }],
    workspaceOnly: (handler) => (event, ...args) => { if (event.other) throw new Error("not the main window"); return handler(event, ...args); },
    copies: () => ({ opensAlone: (...args) => said.push(args), justLeft: { answered: (...args) => answered.push(args), cameBack: (origin) => origin === office.origin } }) });
  const from = (origin, more = {}) => ({ senderFrame: { url: `${origin}/` }, ...more });
  assert.equal(handlers["app-files:allowed"](from(office.origin)), true);
  for (const origin of ["http://127.0.0.1:8799", "https://my-cloud.example.test"]) {
    assert.equal(handlers["app-files:allowed"](from(origin)), false);
    assert.equal(handlers["app-files:came-back"](from(origin)), false);
    handlers["app-files:ready"](from(origin), true);
    handlers["app-files:answered"](from(origin), true);
  }
  assert.deepEqual([said, answered], [[], []]);
  assert.equal(handlers["app-files:came-back"](from(office.origin)), true);
  handlers["app-files:answered"](from(office.origin), true, "https://elsewhere.example.test");
  handlers["app-files:answered"](from(office.origin), "yes");
  assert.deepEqual(answered, [[office.origin, true], [office.origin, false]]);
  handlers["app-files:ready"](from(office.origin), true, "https://elsewhere.example.test");
  handlers["app-files:ready"](from(office.origin), "yes");
  assert.deepEqual(said, [[office.origin, true], [office.origin, false]]);
  localOrigin.setLocalOrigin(office.origin);
  try {
    assert.equal(handlers["app-files:allowed"](from(office.origin)), false, "this computer's own server answers there now");
    assert.equal(handlers["app-files:came-back"](from(office.origin)), false);
    said.length = answered.length = 0;
    handlers["app-files:ready"](from(office.origin), true);
    handlers["app-files:answered"](from(office.origin), true);
    assert.deepEqual([said, answered], [[[office.origin, false]], [[office.origin, false]]]);
  } finally { localOrigin.setLocalOrigin(null); }
  for (const channel of Object.keys(handlers)) assert.throws(() => handlers[channel](from(office.origin, { other: true }), true));
});

test("a page that said it opens and did not: the person is asked, and it is not believed again", async () => {
  let believed = true;
  const went = [], copies = { opens: () => believed, opensAlone: (_origin, ready) => { believed = ready; } };
  const failed = (ask, active = office.id) => keptPageFailed(office, { copies, ask, active: () => active, load: () => went.push("load"), leave: () => went.push("leave") });
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  assert.equal(keptPageFailed({ ...office, cloud: { id: "c" } }, { copies }), false, "a Cloud has its own words for this");
  assert.equal(failed(async () => true), true);
  assert.equal(believed, false);
  await settled();
  assert.equal(failed(async () => assert.fail("not asked")), false, "the usual message follows");
  believed = true;
  failed(async () => false);
  await settled();
  believed = true;
  failed(async () => true, "another");
  await settled();
  assert.deepEqual(went, ["load", "leave"], "and nothing when the window went elsewhere meanwhile");
});
