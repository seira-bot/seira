// The install claim client against a fake Cloud and fake timers.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claimCommand, createInstallClaim, installInstallClaim, POLL_MS, SLOW_POLL_MS } from "./install-claim.mjs";

const TOKEN = `sic_${"a".repeat(43)}`;
const created = (extra = {}) => ({ status: 200, data: { claim: { id: "icl_1", status: "waiting", expiresAt: 1_800_000, ...extra }, token: TOKEN } });
const polled = (status, events = [], next = events.at(-1)?.seq ?? 0) => ({ status: 200, data: { claim: { id: "icl_1", status }, events, next } });
const line = (seq, text) => ({ seq, line: text, at: 0 });
const PAIR = "https://c-0123456789abcdef0123456789abcdef.seira.run";

function harness(answers, { add = async () => true } = {}) {
  const calls = [], events = [], timers = [];
  const queue = [...answers];
  const claim = createInstallClaim({
    request: async (call) => {
      calls.push({ method: call.method, path: call.path });
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return typeof next === "function" ? next(call) : next ?? { status: 500 };
    },
    emit: (event) => events.push(event),
    addServer: add,
    setTimer: (work, delay) => { const timer = { work, delay, live: true, unref() {} }; timers.push(timer); return timer; },
    clearTimer: (timer) => { timer.live = false; },
  });
  const fire = async () => { const timer = timers.filter((item) => item.live).at(-1); assert.ok(timer, "a timer waits"); timer.live = false; await timer.work(); await new Promise((resolve) => setImmediate(resolve)); };
  return { claim, calls, events, timers, fire };
}

test("start creates the claim and returns the command with the token", async () => {
  const { claim, calls, timers } = harness([created()]);
  const result = await claim.start();
  assert.deepEqual(result, { ok: true, command: claimCommand(TOKEN), expiresAt: 1_800_000 });
  assert.ok(!/--claim/.test(result.command), "the token is not an option value of any program");
  assert.deepEqual(calls, [{ method: "POST", path: "" }]);
  assert.equal(timers[0].delay, POLL_MS);
});

for (const shell of ["sh", "fish"]) {
  test(`the pasted claim command in ${shell} only starts a compatible installer`, { skip: process.platform === "win32" }, (t) => {
    if (shell === "fish" && spawnSync(shell, ["--version"]).error?.code === "ENOENT") return t.skip("fish is not installed");

    const dir = mkdtempSync(join(tmpdir(), "seira-claim-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const fixture = join(dir, "installer");
    writeFileSync(join(dir, "sh"), '#!/bin/sh\ncase "$*" in *"$TEST_TOKEN"*) exit 1;; esac\nexec /bin/sh "$@"\n', { mode: 0o700 });
    writeFileSync(join(dir, "curl"), '#!/bin/sh\ncat "$INSTALL_FIXTURE"\n', { mode: 0o700 });
    writeFileSync(join(dir, "sudo"), '#!/bin/sh\n[ "$#" -eq 4 ] || exit 1\nexec "$@"\n', { mode: 0o700 });
    const run = (script) => {
      writeFileSync(fixture, script);
      return spawnSync(shell, [], {
        input: claimCommand(TOKEN) + "\n",
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, INSTALL_FIXTURE: fixture, TEST_TOKEN: TOKEN },
      });
    };

    const compatible = run('# seira-install-claim-stdin-v1\nprintf "%s %s\\n" "$1" "$SEIRA_CLAIM_TOKEN"\n');
    assert.equal(compatible.status, 0, compatible.stderr);
    assert.equal(compatible.stdout, `--tunnel ${TOKEN}\n`);

    const legacy = run('printf "Legacy installer started.\\n"\n');
    assert.equal(legacy.status, 1);
    assert.equal(legacy.stdout, "");
    assert.match(legacy.stderr, /does not support install claims/);
  });
}

test("create answers map to a reason, and none of them polls", async () => {
  const cases = [[401, "signedOut"], [501, "unsupported"], [404, "unsupported"], [429, "busy"], [500, "failed"], [403, "failed"]];
  for (const [status, reason] of cases) {
    const { claim, timers } = harness([{ status }]);
    assert.deepEqual(await claim.start(), { ok: false, reason }, String(status));
    assert.equal(timers.length, 0);
  }
  const network = harness([new Error("offline")]);
  assert.deepEqual(await network.claim.start(), { ok: false, reason: "failed" });
  const odd = harness([{ status: 200, data: { claim: { id: "icl_1", expiresAt: 1 }, token: "nope" } }]);
  assert.deepEqual(await odd.claim.start(), { ok: false, reason: "failed" });
});

test("polling sends the cursor, maps the lines to events and reports each status change once", async () => {
  const h = harness([
    created(),
    polled("signed_in", [line(1, "::seira check docker ok Docker is running"), line(2, "::seira checks ok"), line(3, "::seira step docker start")]),
    polled("signed_in", [line(4, "::seira step docker done")]),
  ]);
  await h.claim.start();
  await h.fire();
  assert.equal(h.calls[1].path, "/icl_1?after=0");
  assert.deepEqual(h.events, [
    { type: "claimStatus", status: "signed_in" },
    { type: "check", id: "docker", level: "ok", sentence: "Docker is running" },
    { type: "checks", result: "ok", items: [{ id: "docker", level: "ok", sentence: "Docker is running" }] },
    { type: "step", id: "docker", state: "start", sentence: null },
  ]);
  await h.fire();
  assert.equal(h.calls[2].path, "/icl_1?after=3");
  assert.deepEqual(h.events.at(-1), { type: "step", id: "docker", state: "done", sentence: null });
  assert.equal(h.events.filter((event) => event.type === "claimStatus").length, 1);
  assert.equal(h.timers.filter((timer) => timer.live).at(-1).delay, POLL_MS);
});

test("lines that are not installer lines are ignored", async () => {
  const h = harness([created(), polled("waiting", [line(1, "hello"), line(2, "::seira unknown x"), line(3, 7)])]);
  await h.claim.start();
  await h.fire();
  assert.deepEqual(h.events, []);
});

test("a pair line connects through the app, announces connected and stops polling", async () => {
  const added = [];
  const h = harness([created(), polled("done", [line(1, `::seira address ${PAIR}`), line(2, `::seira pair ${PAIR}/#code=abc`), line(3, "::seira done")])],
    { add: async (url) => { added.push(url); return true; } });
  await h.claim.start();
  await h.fire();
  assert.deepEqual(added, [`${PAIR}/#code=abc`]);
  assert.equal(h.events.at(-1).type, "connected");
  assert.equal(h.timers.some((timer) => timer.live), false);
  await h.claim.cancel();
  assert.equal(h.calls.filter((call) => call.method === "DELETE").length, 0);
});

test("a pair link that fails to connect or does not match the address is a pairing failure", async () => {
  const bad = harness([created(), polled("signed_in", [line(1, `::seira address ${PAIR}`), line(2, "::seira pair https://example.com/#code=abc")])]);
  await bad.claim.start();
  await bad.fire();
  assert.deepEqual(bad.events.at(-1), { type: "failed", reason: "pairFailed", step: "pair", sentence: null });
  const refused = harness([created(), polled("signed_in", [line(1, `::seira address ${PAIR}`), line(2, `::seira pair ${PAIR}/#code=abc`)])], { add: async () => false });
  await refused.claim.start();
  await refused.fire();
  assert.equal(refused.events.at(-1).reason, "pairFailed");
});

test("a fail line stops polling and shows the installer's sentence", async () => {
  const h = harness([created(), polled("signed_in", [line(1, "::seira step image start"), line(2, "::seira fail The image could not be pulled.")])]);
  await h.claim.start();
  await h.fire();
  assert.deepEqual(h.events.at(-1), { type: "failed", reason: "installer", step: "image", sentence: "The image could not be pulled." });
  assert.equal(h.timers.some((timer) => timer.live), false);
});

test("expired, revoked and done stop polling; a missing claim stops it too", async () => {
  for (const status of ["expired", "revoked"]) {
    const h = harness([created(), polled(status)]);
    await h.claim.start();
    await h.fire();
    assert.deepEqual(h.events, [{ type: "claimStatus", status }]);
    assert.equal(h.timers.some((timer) => timer.live), false, status);
  }
  const gone = harness([created(), { status: 404 }]);
  await gone.claim.start();
  await gone.fire();
  assert.deepEqual(gone.events, [{ type: "claimStatus", status: "revoked" }]);
  assert.equal(gone.timers.some((timer) => timer.live), false);
  const out = harness([created(), { status: 401 }]);
  await out.claim.start();
  await out.fire();
  assert.deepEqual(out.events, [{ type: "claimStatus", status: "signed_out" }]);
  const done = harness([created(), polled("done", [line(1, "::seira step docker done")])]);
  await done.claim.start();
  await done.fire();
  assert.equal(done.events.at(-1).reason, "pairFailed");
  assert.equal(done.timers.some((timer) => timer.live), false);
});

test("a claim that is done without a link is installed, with the server's page and the installer's sentence", async () => {
  const said = `To sign in as the first admin, open ${PAIR}/pair and sign in with an emailed code as: owner@example.com`;
  const lines = [line(1, `::seira address ${PAIR}`), line(2, "::seira step pair start"), line(3, `::seira step pair fail ${said}`), line(4, "::seira done")];
  const h = harness([created(), polled("signed_in", lines.slice(0, 2)), polled("done", lines)]);
  await h.claim.start();
  await h.fire();
  await h.fire();
  assert.deepEqual(h.events.at(-1), { type: "installed", address: PAIR, sentence: said });
  assert.equal(h.events.some((event) => event.type === "failed"), false);
  assert.equal(h.timers.some((timer) => timer.live), false);
  const other = harness([created(), polled("done", [line(1, "::seira address https://example.com"), ...lines.slice(1)])]);
  await other.claim.start();
  await other.fire();
  assert.equal(other.events.at(-1).reason, "pairFailed");
});

test("three network errors in a row slow polling to ten seconds, and a good answer speeds it up again", async () => {
  const h = harness([created(), new Error("x"), new Error("x"), new Error("x"), polled("waiting"), polled("waiting")]);
  await h.claim.start();
  const delays = [];
  for (let step = 0; step < 5; step += 1) { await h.fire(); delays.push(h.timers.filter((timer) => timer.live).at(-1).delay); }
  assert.deepEqual(delays, [POLL_MS, POLL_MS, SLOW_POLL_MS, POLL_MS, POLL_MS]);
});

test("cancel revokes an open claim once, stops the timer and is idempotent", async () => {
  const h = harness([created(), { status: 204 }]);
  await h.claim.start();
  await h.claim.cancel();
  await h.claim.cancel();
  assert.deepEqual(h.calls, [{ method: "POST", path: "" }, { method: "DELETE", path: "/icl_1" }]);
  assert.equal(h.timers.some((timer) => timer.live), false);
});

test("cancel does not revoke a claim that is done, and a failed revoke does not throw", async () => {
  const done = harness([created(), polled("done")]);
  await done.claim.start();
  await done.fire();
  await done.claim.cancel();
  assert.equal(done.calls.filter((call) => call.method === "DELETE").length, 0);
  const broken = harness([created(), new Error("offline")]);
  await broken.claim.start();
  await broken.claim.cancel();
  assert.equal(broken.calls.at(-1).method, "DELETE");
});

test("a poll that answers after cancel changes nothing", async () => {
  let release;
  const h = harness([created(), () => new Promise((resolve) => { release = resolve; }), { status: 204 }]);
  await h.claim.start();
  const waiting = h.timers.at(-1);
  waiting.live = false;
  waiting.work();
  await h.claim.cancel();
  release(polled("signed_in", [line(1, "::seira step docker start")]));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.events, []);
  assert.equal(h.timers.some((timer) => timer.live), false);
});

test("the page is watched once per claim, and cancel, a new start or leaving the page stops the watch", async () => {
  const handlers = new Map();
  const listeners = { destroyed: new Set(), "did-start-navigation": new Set() };
  const sender = {
    isDestroyed: () => false,
    send() {},
    once: (name, listener) => listeners[name].add(listener),
    on: (name, listener) => listeners[name].add(listener),
    removeListener: (name, listener) => listeners[name].delete(listener),
  };
  const revoked = [];
  const installClaim = async (method, path) => {
    if (method === "DELETE") { revoked.push(path); return { status: 200, data: null }; }
    return method === "POST" ? created() : polled("waiting");
  };
  installInstallClaim({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, guard: (handler) => handler, account: () => ({ installClaim }), add: async () => true });
  const watched = () => listeners.destroyed.size + listeners["did-start-navigation"].size;
  const start = handlers.get("server-install:claim-start");
  await start({ sender });
  await start({ sender });
  assert.equal(watched(), 2);
  await handlers.get("server-install:claim-cancel")({});
  assert.equal(watched(), 0);
  await start({ sender });
  for (const listener of listeners["did-start-navigation"]) listener({ isMainFrame: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(watched(), 0);
  assert.equal(revoked.length, 3);
});
