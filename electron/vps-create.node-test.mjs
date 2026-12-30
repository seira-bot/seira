// "Create a server for me" against a fake provider API, and its install against the fake SSH server of the flow tests.
import assert from "node:assert/strict";
import { createPublicKey } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { cloudInit, createCloudRun, CreateFailure, hetzner, makeKeyPair } from "./vps-create.mjs";
import { createInstallSession } from "./vps-install.mjs";
import { ROTATE_HOST_KEYS } from "./vps-install-scripts.mjs";
import { createSavedHosts, fingerprint } from "./vps-install-hosts.mjs";
import { until, utils, world } from "./vps-install.test.fixture.mjs";

const json = (status, body) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const price = (location, gross) => ({ location, price_monthly: { gross } });

test("plans keep only the types that meet the installer's needs, cheapest first, with the locations that offer them", async () => {
  const seen = [];
  const api = hetzner({ token: "t".repeat(64), base: "https://api.test/v1", fetchImpl: async (url, init) => {
    seen.push({ url, auth: init.headers.authorization });
    if (url.includes("/server_types")) return json(200, { server_types: [
      { name: "tiny", cores: 1, memory: 2, disk: 20, architecture: "x86", prices: [price("fsn1", "4.00")] },
      { name: "old", cores: 2, memory: 4, disk: 40, architecture: "x86", deprecation: { announced: "2026-01-01" }, prices: [price("fsn1", "3.00")] },
      { name: "big", cores: 4, memory: 8, disk: 80, architecture: "x86", prices: [price("fsn1", "9.00"), price("ash", "10.00")] },
      { name: "arm", cores: 2, memory: 4, disk: 40, architecture: "arm", prices: [price("fsn1", "4.50")] },
    ] });
    return json(200, { locations: [{ name: "fsn1", city: "Falkenstein", country: "DE" }, { name: "ash", city: "Ashburn", country: "US" }, { name: "sin", city: "Singapore", country: "SG" }] });
  } });
  const plans = await api.plans();
  assert.deepEqual(plans.plans.map((plan) => plan.name), ["arm", "big"]);
  assert.equal(plans.plans[0].architecture, "arm");
  assert.deepEqual(plans.plans[1].prices, { fsn1: "9.00", ash: "10.00" });
  assert.deepEqual(plans.locations.map((place) => place.name), ["fsn1", "ash"]);
  assert.ok(seen.every((call) => call.auth === `Bearer ${"t".repeat(64)}`));
});

test("provider errors come back as reasons the page words itself", async () => {
  const answer = (status, code) => hetzner({ token: "x", fetchImpl: async () => json(status, { error: { code, message: "no" } }) });
  const reason = async (api) => { try { await api.plans(); } catch (error) { assert.ok(error instanceof CreateFailure); return error.reason; } return null; };
  assert.equal(await reason(answer(401, "unauthorized")), "token");
  assert.equal(await reason(answer(403, "forbidden")), "tokenReadOnly");
  assert.equal(await reason(answer(403, "resource_limit_exceeded")), "tokenReadOnly");
  assert.equal(await reason(answer(422, "resource_limit_exceeded")), "limit");
  assert.equal(await reason(hetzner({ token: "x", fetchImpl: async () => { throw new Error("offline"); } })), "providerUnreachable");
});

test("cloud-init gives the new server the host key made here and no other", () => {
  const key = makeKeyPair();
  const text = cloudInit(key);
  assert.match(text, /^#cloud-config\nssh_deletekeys: true\nssh_genkeytypes: \[\]\n/);
  assert.ok(text.includes(`  ed25519_public: ${key.publicKey.trim()}`));
  assert.ok(text.includes(`    ${key.privateKey.trim().split("\n")[1]}`));
  assert.match(key.fingerprint, /^SHA256:/);
});

test("every made pair reads back in ssh2, also when the public key starts with a zero byte", () => {
  let leadingZero = 0;
  for (let index = 0; index < 5000; index += 1) {
    const key = makeKeyPair();
    const pub = utils.parseKey(key.publicKey);
    const priv = utils.parseKey(key.privateKey);
    assert.ok(!(pub instanceof Error) && !(priv instanceof Error), `pair ${index} does not parse: ${pub.message ?? priv.message}`);
    const blob = pub.getPublicSSH();
    assert.deepEqual(priv.getPublicSSH(), blob);
    assert.equal(key.fingerprint, fingerprint(blob));
    const raw = Buffer.from(createPublicKey(pub.getPublicPEM()).export({ format: "jwk" }).x, "base64url");
    assert.deepEqual(blob.subarray(blob.length - 32), raw);
    if (raw[0] === 0) leadingZero += 1;
    const data = Buffer.from(`pair ${index}`);
    assert.equal(pub.verify(data, priv.sign(data)), true);
  }
  assert.ok(leadingZero > 0, "the run covered no public key that starts with a zero byte");
});

function fakeApi(overrides = {}) {
  const calls = [];
  return { calls, api: {
    addKey: async (name, publicKey) => { calls.push(["addKey", name, publicKey.split(" ")[0]]); return 11; },
    removeKey: async (id) => { calls.push(["removeKey", id]); },
    createServer: async (options) => { calls.push(["createServer", options.plan, options.location, options.keyId]); return { id: 22, name: options.name }; },
    server: async () => ({ status: "running", ip: "127.0.0.1" }),
    removeServer: async (id) => { calls.push(["removeServer", id]); },
    ...overrides,
  } };
}

async function cloudWorld(hostKey = makeKeyPair()) {
  const access = makeKeyPair();
  const w = await world({ login: "root", publicKey: access.publicKey, hostKeyPair: { private: hostKey.privateKey, public: hostKey.publicKey } });
  return { w, access, hostKey };
}

function run(w, keys, api, extra = {}, rotated = makeKeyPair(), command) {
  const events = [];
  const sessions = [];
  const cloud = createCloudRun({
    api, emit: (event) => events.push(event), sshPort: w.port, pollMs: 20, waitMs: 3_000, keyPairs: () => keys,
    startInstall: (request, onEvent) => {
      const session = createInstallSession({ installer: w.installer, savedHosts: createSavedHosts({ dir: w.dataDir }), knownHostsFile: w.knownHosts, agent: null,
        rotateHostKeysCommand: command ?? `echo rotated >> "$BOX/rotations.log"; echo '${rotated.publicKey.trim()}'`, reconnectGapMs: 20, reconnectTries: 3,
        addServer: async () => ({ outcome: "connected" }), emit: (event) => { if (onEvent(event)) events.push(event); } });
      sessions.push(session);
      void session.start(request);
      return session;
    },
    ...extra,
  });
  return { cloud, events, sessions };
}

test("a created server is reached with its own host key, without a question, and runs the checks", async () => {
  const { w, access, hostKey } = await cloudWorld();
  try {
    const { api, calls } = fakeApi();
    const r = run(w, [access, hostKey], api);
    void r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    await until(() => r.events.find((event) => event.type === "checks"), () => JSON.stringify(r.events));
    assert.deepEqual(r.events.filter((event) => event.type === "phase").map((event) => event.phase).slice(0, 3), ["creating", "booting", "connecting"]);
    assert.equal(r.events.some((event) => event.type === "hostKey"), false);
    assert.equal(r.events.find((event) => event.type === "created").server, r.cloud.serverName());
    assert.deepEqual(calls.map((call) => call[0]), ["addKey", "createServer", "removeKey"]);
    assert.deepEqual(calls[1].slice(1), ["cx23", "fsn1", 11]);
    await r.cloud.cancel();
    assert.equal(calls.some((call) => call[0] === "removeServer"), false);
  } finally { await w.close(); }
});

test("a server whose host key is not the one made here is never trusted", async () => {
  const { w, access } = await cloudWorld();
  try {
    const { api } = fakeApi();
    const r = run(w, [access, makeKeyPair()], api, { tries: 2 });
    void r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    const failed = await until(() => r.events.find((event) => event.type === "failed"), "a failure");
    assert.equal(failed.reason, "hostKeyChanged");
    assert.equal(r.sessions.length, 2);
    assert.equal(r.events.some((event) => event.type === "checks"), false);
  } finally { await w.close(); }
});

test("Cancel while the server boots removes the server again", async () => {
  const { w, access, hostKey } = await cloudWorld();
  try {
    const { api, calls } = fakeApi({ server: async () => ({ status: "initializing", ip: null }) });
    const r = run(w, [access, hostKey], api);
    void r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    await until(() => r.events.find((event) => event.type === "phase" && event.phase === "booting"), "booting");
    await r.cloud.cancel();
    assert.deepEqual(calls.at(-1), ["removeServer", 22]);
  } finally { await w.close(); }
});

test("a provider refusal names the reason, and the one-time key is still removed", async () => {
  const { w, access, hostKey } = await cloudWorld();
  try {
    const { api, calls } = fakeApi({ createServer: async () => { throw new CreateFailure("limit"); } });
    const r = run(w, [access, hostKey], api);
    await r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    assert.equal(r.events.at(-1).reason, "create.limit");
    assert.deepEqual(calls.map((call) => call[0]), ["addKey", "removeKey"]);
  } finally { await w.close(); }
});

test("a server that never boots fails with the server's name so the person can remove it", async () => {
  const { w, access, hostKey } = await cloudWorld();
  try {
    const { api, calls } = fakeApi({ server: async () => ({ status: "initializing", ip: null }) });
    const r = run(w, [access, hostKey], api, { waitMs: 100 });
    await r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    const failed = r.events.at(-1);
    assert.equal(failed.reason, "create.bootTimeout");
    assert.equal(failed.server, r.cloud.serverName());
    assert.equal(await r.cloud.removeServer(), true);
    assert.deepEqual(calls.at(-1), ["removeServer", 22]);
  } finally { await w.close(); }
});

test("Cancel while the server is being created waits for it and removes it", async () => {
  const { w, access, hostKey } = await cloudWorld();
  try {
    let finish = () => {};
    const { api, calls } = fakeApi({ createServer: () => new Promise((resolve) => { finish = () => resolve({ id: 33, name: "seira-late" }); }) });
    const r = run(w, [access, hostKey], api);
    const started = r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    await until(() => calls.some((call) => call[0] === "addKey"), "the key to be added");
    const cancelling = r.cloud.cancel();
    finish();
    assert.equal(await cancelling, null);
    await started;
    assert.deepEqual(calls.filter((call) => call[0] === "removeServer"), [["removeServer", 33]]);
    assert.equal(r.events.some((event) => event.type === "created" || event.phase === "booting"), false);
  } finally { await w.close(); }
});

test("Cancel answers the name of a server it could not remove, and of one whose install had started", async () => {
  const { w, access, hostKey } = await cloudWorld();
  try {
    const { api } = fakeApi({ server: async () => ({ status: "initializing", ip: null }), removeServer: async () => { throw new CreateFailure("provider"); } });
    const r = run(w, [access, hostKey], api);
    void r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    await until(() => r.events.find((event) => event.type === "phase" && event.phase === "booting"), "booting");
    assert.equal(await r.cloud.cancel(), r.cloud.serverName());
    const second = run(w, [access, hostKey], fakeApi().api);
    void second.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    await until(() => second.events.find((event) => event.type === "checks"), "the checks");
    assert.equal(await second.cloud.cancel(), second.cloud.serverName());
  } finally { await w.close(); }
});

test("the first-boot host key is replaced before the install, and only the new key is trusted after a drop", async () => {
  const { w, access, hostKey } = await cloudWorld();
  try {
    const fresh = makeKeyPair();
    const { api } = fakeApi();
    const r = run(w, [access, hostKey], api, {}, fresh);
    void r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    await until(() => r.events.find((event) => event.type === "checks"), "the checks");
    assert.equal(readFileSync(path.join(w.box, "rotations.log"), "utf8"), "rotated\n");
    assert.ok(createSavedHosts({ dir: w.dataDir }).read().some((entry) => entry.fingerprint === fresh.fingerprint));
    void r.sessions[0].install({});
    await until(() => r.events.find((event) => event.type === "askCode"), "the code question");
    await w.restart({ private: fresh.privateKey, public: fresh.publicKey });
    await until(() => r.events.some((event) => event.type === "link" && event.state === "back"), "the link back on the new key");
    assert.equal(r.sessions[0].sendCode("12345678"), true);
    await until(() => r.events.find((event) => event.type === "connected"), "connected");
    assert.equal(r.cloud.serverName(), null);
    assert.equal(await r.cloud.removeServer(), false);
  } finally { await w.close(); }
});

test("a created server that installs without a link ends the run and is kept", async () => {
  const { w, access, hostKey } = await cloudWorld();
  try {
    writeFileSync(path.join(w.box, "no-link"), "");
    const { api } = fakeApi();
    const r = run(w, [access, hostKey], api);
    const ran = r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    await until(() => r.events.find((event) => event.type === "checks"), "the checks");
    void r.sessions[0].install({});
    await until(() => r.events.find((event) => event.type === "askCode"), "the code question");
    r.sessions[0].sendCode("12345678");
    await until(() => r.events.find((event) => event.type === "installed"), "installed");
    await ran;
    assert.equal(r.cloud.serverName(), null);
    assert.equal(await r.cloud.removeServer(), false);
  } finally { await w.close(); }
});

test("after a drop, a server still showing the first-boot key is refused", async () => {
  const { w, access, hostKey } = await cloudWorld();
  try {
    const { api } = fakeApi();
    const r = run(w, [access, hostKey], api, {}, makeKeyPair());
    void r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    await until(() => r.events.find((event) => event.type === "checks"), "the checks");
    void r.sessions[0].install({});
    await until(() => r.events.find((event) => event.type === "askCode"), "the code question");
    for (const client of w.state.clients) { client.end(); client._sock?.destroy(); }
    const failed = await until(() => r.events.find((event) => event.type === "failed"), "a failure");
    assert.equal(failed.reason, "hostKeyChanged");
  } finally { await w.close(); }
});

test("a finished install removes the one-time access key from root's authorized keys", async () => {
  const { w, access, hostKey } = await cloudWorld();
  try {
    mkdirSync(path.join(w.box, ".ssh"));
    writeFileSync(path.join(w.box, ".ssh", "authorized_keys"), `ssh-ed25519 AAAAothers person@laptop\n${access.publicKey.trim()}\n`);
    const { api } = fakeApi();
    const r = run(w, [access, hostKey], api);
    void r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    await until(() => r.events.find((event) => event.type === "checks"), "the checks");
    void r.sessions[0].install({});
    await until(() => r.events.find((event) => event.type === "askCode"), "the code question");
    r.sessions[0].sendCode("12345678");
    await until(() => r.events.find((event) => event.type === "connected"), "connected");
    assert.equal(readFileSync(path.join(w.box, ".ssh", "authorized_keys"), "utf8"), "ssh-ed25519 AAAAothers person@laptop\n");
  } finally { await w.close(); }
});

for (const fault of ["generation", "reload", "unchanged"]) {
  test(`a host key rotation failure stops the install without saving a key: ${fault}`, async () => {
    const { w, access, hostKey } = await cloudWorld();
    try {
      const bin = path.join(w.root, "bin");
      const keys = path.join(w.box, "keys");
      mkdirSync(keys);
      writeFileSync(path.join(keys, "ssh_host_ed25519_key.pub"), hostKey.publicKey);
      const rotated = fault === "unchanged" ? hostKey : makeKeyPair();
      writeFileSync(path.join(bin, "ssh-keygen"), `#!/bin/sh
${fault === "generation" ? "exit 1" : ""}
echo fixture > "$3/etc/ssh/ssh_host_ed25519_key"
echo '${rotated.publicKey.trim()}' > "$3/etc/ssh/ssh_host_ed25519_key.pub"
`, { mode: 0o755 });
      for (const name of ["systemctl", "service"]) {
        writeFileSync(path.join(bin, name), `#!/bin/sh\nexit ${fault === "reload" ? 1 : 0}\n`, { mode: 0o755 });
      }
      const command = ROTATE_HOST_KEYS.replace("keys=/etc/ssh", 'keys="$BOX/keys"');
      assert.ok(command.startsWith('keys="$BOX/keys"'));
      const r = run(w, [access, hostKey], fakeApi().api, {}, rotated, command);
      void r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
      const failure = await until(() => r.events.find((event) => event.type === "failed"), "rotation failure");
      assert.equal(failure.reason, "hostKeyChanged");
      assert.equal(r.sessions.length, 1);
      assert.deepEqual(createSavedHosts({ dir: w.dataDir }).read(), []);
      assert.equal(readdirSync(keys).some((name) => name.startsWith(".seira-keys.")), false);
      if (fault === "generation") assert.equal(readFileSync(path.join(keys, "ssh_host_ed25519_key.pub"), "utf8"), hostKey.publicKey);
    } finally { await w.close(); }
  });
}

test("a lost connection during key rotation does not start another install", async () => {
  const { w, access, hostKey } = await cloudWorld();
  try {
    const r = run(w, [access, hostKey], fakeApi().api, {}, makeKeyPair(), "echo rotating; sleep 2");
    void r.cloud.start({ plan: "cx23", location: "fsn1", email: "me@example.com" });
    await until(() => w.log.some((event) => event.command?.includes("echo rotating")), "rotation");
    for (const client of w.state.clients) { client.end(); client._sock?.destroy(); }
    await until(() => r.events.find((event) => event.type === "failed"), "lost connection");
    assert.equal(r.sessions.length, 1);
    assert.deepEqual(createSavedHosts({ dir: w.dataDir }).read(), []);
  } finally { await w.close(); }
});
