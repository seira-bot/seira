// A clone's new server over the fake SSH server of vps-install.test.fixture.mjs, and an old server that is a function.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createCloneStart } from "./vps-clone.mjs";
import { defaultCreateClient, installVpsInstall } from "./vps-install.mjs";
import { harness, INSTALLER, keyPair, request, toChecks, until, world } from "./vps-install.test.fixture.mjs";

const OLD = "https://old.example.test", NEW = "https://c-0123456789abcdef0123456789abcdef.example.test";
const PASSWORD = "pw-UNIQ-4f8e1c7a", CODE = "48151623";
/** The stand-in installer, made to keep the promises of --new-only and --uninstall. */
const CLONE_INSTALLER = INSTALLER
  .replace('mode=install; email=""', 'mode=install; email=""; new=""; dir="$SEIRA_INSTALL_DIR"')
  .replace("--check) mode=check;;", '--check) mode=check;; --uninstall) echo stopped >> "$BOX/uninstall.log"; exit 0;; --new-only) shift; new="$1";;')
  .replace('if [ "$mode" = check ]; then', 'if [ "$mode" = check ]; then\n  if [ -e "$dir" ]; then echo "::seira check occupied fix Seira is on this computer already"; echo "::seira checks fix"; exit 1; fi')
  .replace('echo "::seira step docker start"', 'mkdir "$dir" || { echo "::seira fail Seira is on this computer already"; exit 1; }\necho "$new" > "$dir/.new-install"; echo x > "$dir/compose.yaml"\necho "::seira step docker start"');

/** The old server: `answers` hold what it says to each path, and `calls` what it was sent. */
function oldServer(answers = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const { pathname, origin } = new URL(url);
    calls.push({ origin, pathname, method: init.method, headers: init.headers, credentials: init.credentials, body: init.body });
    const answer = await (pathname === "/api/clone" ? answers.look : answers.reserve)?.(init);
    if (answer === null) throw new TypeError("fetch failed");
    if (answer) return Response.json(answer.body, { status: answer.status ?? 200 });
    return Response.json({ clone: pathname === "/api/clone" ? null : { operation: "op", state: "reserved", address: JSON.parse(init.body).address }, passkey: "sign-in" });
  };
  const environments = [
    { id: "old", kind: "remote", origin: OLD, name: "Office" }, { id: "local", kind: "local", name: "Here" },
    { id: "cloud", kind: "remote", origin: "https://cloud.example.test", cloud: true }, { id: "plain", kind: "remote", origin: "http://203.0.113.9", name: "Open" },
  ];
  return { calls, start: createCloneStart({ fetch, environments: () => environments }) };
}

async function setUp({ answers, world: options, id = "old", ...extra } = {}) {
  const w = await world({ password: PASSWORD, installer: CLONE_INSTALLER, ...options });
  const old = oldServer(answers), clone = old.start.of(id), clients = [], keys = [];
  const createClient = () => {
    const link = defaultCreateClient(), connect = link.connect.bind(link);
    link.connect = (config) => { if (config.privateKey) keys.push(config.privateKey); return connect(config); };
    clients.push(link);
    return link;
  };
  const h = harness(w, { clone, addServer: clone.reserve, createClient, reconnectGapMs: 20, reconnectTries: 2, ...extra });
  const dir = path.join(w.box, "opt-seira");
  return { w, h, old, clone, dir, clients, keys,
    install: async () => { await toChecks(w, h, { password: PASSWORD }); const done = h.session.install({}); await h.wait("askCode"); return { done }; },
    /** Nothing of the person's sign-in is left in the session, in its connections, on the page or at the old server. */
    async signInGone() {
      await until(() => !h.session.holdsSignIn(), "the sign-in to be forgotten");
      assert.equal(h.session.sendCode(CODE), false);
      for (const link of clients) for (const field of ["password", "privateKey", "passphrase"]) assert.equal(link.config?.[field], undefined, field);
      for (const key of keys) assert.ok(key.every((byte) => byte === 0), "the key file's bytes");
      const said = JSON.stringify([h.events, old.calls, w.log]);
      for (const secret of [PASSWORD, "me@example.com"]) assert.equal(JSON.stringify(old.calls).includes(secret), false);
      assert.equal(said.includes(PASSWORD), false);
      if (existsSync(path.join(w.box, "runs.log"))) assert.equal(readFileSync(path.join(w.box, "runs.log"), "utf8").includes(PASSWORD), false);
    } };
}

test("the new server goes to the old one with its one-time code, and this app doesn't open it", async () => {
  const s = await setUp();
  try {
    const { done } = await s.install();
    s.h.session.sendCode(CODE);
    await done;
    assert.deepEqual(await s.h.wait("connected"), { type: "connected", address: NEW });
    assert.deepEqual(s.old.calls.map(({ origin, method, pathname }) => `${method} ${origin}${pathname}`), [`GET ${OLD}/api/clone`, `POST ${OLD}/api/clone/reserve`]);
    assert.deepEqual(JSON.parse(s.old.calls[1].body), { address: NEW, code: "PAIR-CODE-1" });
    assert.equal(s.old.calls[1].headers.origin, OLD);
    assert.deepEqual(s.h.added, []);
    assert.deepEqual(s.w.folders(), []);
    assert.ok(existsSync(s.dir), "the new server stays");
    assert.equal(existsSync(path.join(s.dir, ".new-install")), false, "it is the person's now");
    const runs = readFileSync(path.join(s.w.box, "runs.log"), "utf8").trim().split("\n");
    assert.equal(runs.length, 2);
    for (const line of runs) assert.ok(line.includes(`--new-only ${s.clone.attempt}`), line);
    assert.equal(s.h.events.filter((event) => event.type === "phase").at(-1).phase, "handover");
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("Cancel stops the install and removes what this attempt made", async () => {
  const s = await setUp();
  try {
    await s.install();
    assert.ok(existsSync(s.dir));
    await s.h.session.cancel();
    assert.equal(s.h.events.at(-1).type, "cancelled");
    assert.equal(existsSync(s.dir), false);
    assert.equal(readFileSync(path.join(s.w.box, "uninstall.log"), "utf8"), "stopped\n");
    assert.deepEqual(s.w.folders(), []);
    assert.equal(s.old.calls.length, 1, "the old server hears nothing more");
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("Cancel removes it with an administrator password too, which no command holds", async () => {
  const s = await setUp({ world: { uid: "1000", sudo: "password", sudoPassword: PASSWORD } });
  try {
    await s.install();
    await s.h.session.cancel();
    assert.equal(s.h.events.at(-1).type, "cancelled");
    assert.equal(existsSync(s.dir), false);
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("Cancel while the installer starts leaves nothing running and nothing behind", async () => {
  const s = await setUp();
  try {
    await toChecks(s.w, s.h, { password: PASSWORD });
    void s.h.session.install({});
    await until(() => s.w.log.some((entry) => entry.command?.includes("--detach")), "the start", 10_000);
    await s.h.session.cancel();
    assert.equal(s.h.events.at(-1).type, "cancelled");
    assert.equal(existsSync(s.dir), false);
    assert.deepEqual(s.w.folders(), []);
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("Cancel while the connection is lost says that some of it may be left", async () => {
  const s = await setUp({ reconnectGapMs: 1_000 });
  try {
    await s.install();
    s.w.state.refuse = true;
    for (const client of s.w.state.clients) client.end();
    await until(() => s.h.events.some((event) => event.type === "link" && event.state === "lost"), "the link to drop");
    await s.h.session.cancel();
    assert.deepEqual(s.h.events.at(-1), { type: "failed", reason: "clone.left", step: null, sentence: null, left: true });
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("Cancel leaves a folder that this attempt didn't make", async () => {
  const s = await setUp();
  try {
    await s.install();
    writeFileSync(path.join(s.dir, ".new-install"), `${"0".repeat(32)}\n`);
    await s.h.session.cancel();
    assert.ok(existsSync(path.join(s.dir, "compose.yaml")));
    assert.equal(existsSync(path.join(s.w.box, "uninstall.log")), false);
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("Cancel before the install changes nothing on the computer", async () => {
  const s = await setUp();
  try {
    await toChecks(s.w, s.h, { password: PASSWORD });
    await s.h.session.cancel();
    assert.equal(s.h.events.at(-1).type, "cancelled");
    assert.equal(s.h.events.some((event) => event.phase === "removing"), false);
    assert.deepEqual(s.w.folders(), []);
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("a failed install is taken back before it is shown", async () => {
  const s = await setUp();
  try {
    writeFileSync(path.join(s.w.box, "image-fails"), "");
    const { done } = await s.install();
    s.h.session.sendCode(CODE);
    await done;
    const failed = await s.h.wait("failed");
    assert.equal(failed.reason, "installer");
    assert.equal(failed.left, undefined);
    assert.equal(existsSync(s.dir), false);
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("an installer whose link doesn't fit its address is taken back, and isn't called installed", async () => {
  const s = await setUp();
  try {
    writeFileSync(path.join(s.w.box, "other-origin"), "");
    const { done } = await s.install();
    s.h.session.sendCode(CODE);
    await done;
    assert.equal((await s.h.wait("failed")).reason, "installer");
    assert.equal(existsSync(s.dir), false);
    assert.equal(s.old.calls.length, 1);
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("an installer that makes no link is taken back, because the old server needs one", async () => {
  const s = await setUp();
  try {
    writeFileSync(path.join(s.w.box, "no-link"), "");
    const { done } = await s.install();
    s.h.session.sendCode(CODE);
    await done;
    assert.equal((await s.h.wait("failed")).reason, "installer");
    assert.equal(s.h.events.some((event) => event.type === "installed"), false);
    assert.equal(existsSync(s.dir), false);
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("a connection that stays lost during the install says that some of it may be left", async () => {
  const s = await setUp();
  try {
    await s.install();
    s.w.state.refuse = true;
    for (const client of s.w.state.clients) client.end();
    const failed = await s.h.wait("failed", 20_000);
    assert.equal(failed.reason, "dropped");
    assert.equal(failed.left, true);
    assert.equal(s.old.calls.length, 1);
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("a connection that comes back goes on with the same install", async () => {
  const s = await setUp();
  try {
    const { done } = await s.install();
    for (const client of s.w.state.clients) client.end();
    await until(() => s.h.events.some((event) => event.type === "link" && event.state === "back"), "the link to come back");
    s.h.session.sendCode(CODE);
    await done;
    assert.equal((await s.h.wait("connected")).address, NEW);
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("a host key that changes during the install stops it, and nothing is sent to that computer", async () => {
  const s = await setUp({ reconnectGapMs: 300 });
  try {
    await s.install();
    const before = s.w.log.length, asked = s.w.state.authMethods.length;
    await s.w.restart(keyPair("ed25519"));
    assert.deepEqual(await s.h.wait("failed", 20_000), { type: "failed", reason: "clone.hostKey", step: null, sentence: null, left: true });
    assert.ok(existsSync(s.dir));
    assert.equal(s.w.log.length, before);
    assert.equal(s.w.state.authMethods.length, asked);
    assert.equal(s.old.calls.length, 1);
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("a computer with a Seira on it is refused, and stays as it is", async () => {
  const s = await setUp();
  try {
    mkdirSync(s.dir);
    writeFileSync(path.join(s.dir, "compose.yaml"), "theirs");
    const checks = await toChecks(s.w, s.h, { password: PASSWORD });
    assert.equal(checks.result, "fix");
    assert.equal(checks.items[0].id, "occupied");
    assert.equal(await s.h.session.install({ installDocker: true, installApparmor: true, allowUntestedOs: true }), false);
    await s.h.session.cancel();
    assert.equal(readFileSync(path.join(s.dir, "compose.yaml"), "utf8"), "theirs");
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("a key file's bytes are wiped after a cancel", async () => {
  const pair = keyPair("ed25519");
  const s = await setUp({ world: { password: undefined, publicKey: pair.public } });
  try {
    void s.h.session.start(request(s.w, { method: "key", password: "", keyBuffer: Buffer.from(pair.private) }));
    await s.h.wait("hostKey");
    s.h.session.acceptHostKey();
    await s.h.wait("checks");
    assert.ok(s.keys.length > 0 && s.keys[0].some((byte) => byte !== 0));
    await s.h.session.cancel();
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("an old server that can't be cloned now is found out before anything is sent to the new computer", async () => {
  const cases = [
    ["clone.silent", () => null], ["clone.silent", () => ({ status: 502, body: {} })], ["clone.signedOut", () => ({ status: 401, body: {} })],
    ["clone.signedOut", () => ({ status: 403, body: {} })], ["clone.unsupported", () => ({ status: 404, body: {} })], ["clone.unsupported", () => ({ body: { ok: true } })],
    ...["reserved", "frozen", "resuming"].map((state) => ["clone.busy", () => ({ body: { clone: { state } } })]),
  ];
  const w = await world({ password: PASSWORD, installer: CLONE_INSTALLER });
  try {
    for (const [reason, look] of cases) {
      const clone = oldServer({ look }).start.of("old"), h = harness(w, { clone, addServer: clone.reserve });
      await h.session.start(request(w));
      assert.equal(h.events.at(-1).reason, reason);
      assert.equal(h.session.holdsSignIn(), false);
    }
    for (const id of ["cloud", "plain", "local", "missing"]) assert.equal(await oldServer().start.of(id).refusal(), "clone.unknown");
    for (const state of ["cancelled", "resumed"]) assert.equal(await oldServer({ look: () => ({ body: { clone: { state } } }) }).start.of("old").refusal(), null);
    assert.equal(w.state.connections, 0);
  } finally { await w.close(); }
});

test("when the old server refuses the new one, its words and the address are shown and the new server stays", async () => {
  const s = await setUp({ answers: { reserve: () => ({ status: 409, body: { error: "The new server runs an older\u0007version." } }) } });
  try {
    const { done } = await s.install();
    s.h.session.sendCode(CODE);
    await done;
    assert.deepEqual(await s.h.wait("failed"), { type: "failed", reason: "clone.refused", step: "pair", sentence: "The new server runs an older version.", address: NEW });
    assert.deepEqual(s.old.calls.slice(1).map((call) => JSON.parse(call.body).code), ["PAIR-CODE-1", "PAIR-CODE-2"]);
    assert.ok(existsSync(s.dir));
    await s.signInGone();
  } finally { await s.w.close(); }
});

test("an answer that got lost counts when the old server says that it waits for this new one", async () => {
  let reserved = null;
  const old = oldServer({ look: () => ({ body: { clone: reserved } }), reserve: (init) => { reserved = { state: "reserved", address: JSON.parse(init.body).address }; return null; } });
  assert.deepEqual(await old.start.of("old").reserve(`${NEW}/pair#code=ABC`), { outcome: "connected", said: { address: NEW } });
  const other = oldServer({ look: () => ({ body: { clone: { state: "reserved", address: "https://other.example.test" } } }), reserve: () => null });
  assert.equal((await other.start.of("old").reserve(`${NEW}/pair#code=ABC`)).outcome, "problem");
});

test("the page chooses among the servers connected by hand, and names one by its id only", async () => {
  const handlers = new Map(), sent = [], added = [];
  const w = await world({ password: PASSWORD, installer: CLONE_INSTALLER });
  const calls = [];
  try {
    installVpsInstall({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, guard: (fn) => fn, dialog: {}, add: async (url) => { added.push(url); }, dataDir: w.dataDir, resourcesPath: "", packaged: false,
      clones: { fetch: async (url) => { calls.push(url); return Response.json({}, { status: 404 }); }, environments: () => [{ id: "old", kind: "remote", origin: OLD, name: "Office" }, { id: "team", kind: "remote", origin: "https://team.example.test", team: true }] } });
    const event = { sender: { isDestroyed: () => false, once() {}, on() {}, removeListener() {}, send: (_channel, message) => sent.push(message) } };
    assert.deepEqual(await handlers.get("server-install:clone-places")(event), [{ id: "old", name: "Office", origin: OLD }]);
    for (const [clone, reason] of [["old", "clone.unsupported"], ["https://evil.example.test", "clone.unknown"], ["", "clone.unknown"]]) {
      sent.length = 0;
      await handlers.get("server-install:start")(event, request(w, { clone }));
      assert.equal((await until(() => sent.find((message) => message.type === "failed"), "a refusal")).reason, reason);
    }
    assert.deepEqual(calls, [`${OLD}/api/clone`]);
    assert.deepEqual(added, []);
    assert.equal(w.state.connections, 0);
  } finally { await w.close(); }
});
