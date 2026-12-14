// Sign-in paths beyond a plain password or a picked key: a second step the server asks for, the person's
// ~/.ssh/config, and the default key files of this computer.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { resolveSshConfig } from "./vps-install-ssh-config.mjs";
import { harness, keyPair, request, toChecks, until, world } from "./vps-install.test.fixture.mjs";

test("a verification code the server asks for after the password is asked from the person and passed on", async () => {
  const w = await world({ password: "pw", otp: "123456" });
  try {
    const h = harness(w);
    void h.session.start(request(w));
    await h.wait("hostKey");
    h.session.acceptHostKey();
    const asked = await h.wait("askPrompt");
    assert.deepEqual(asked.prompts, [{ text: "Verification code:", echo: true }]);
    assert.equal(h.session.answerPrompt(["1", "2"]), false);
    assert.equal(h.session.answerPrompt(["123456"]), true);
    assert.equal(h.session.answerPrompt(["123456"]), false);
    await h.wait("checks");
    await h.session.cancel();
  } finally { await w.close(); }
});

test("a wrong verification code never gets past sign-in", async () => {
  const w = await world({ password: "pw", otp: "123456" });
  try {
    const h = harness(w);
    void h.session.start(request(w));
    await h.wait("hostKey");
    h.session.acceptHostKey();
    await h.wait("askPrompt");
    h.session.answerPrompt(["000000"]);
    await until(() => h.events.filter((event) => event.type === "askPrompt").length > 1 || h.events.some((event) => event.type === "failed" && event.reason === "auth"), "the code asked again or a refused sign-in");
    assert.equal(h.events.some((event) => event.type === "checks"), false);
    await h.session.cancel();
  } finally { await w.close(); }
});

test("a host alias from ~/.ssh/config gives the real address, port and user", async () => {
  const w = await world({ password: "pw" });
  try {
    const config = path.join(w.root, "ssh_config");
    writeFileSync(config, `Host myserver\n  HostName 127.0.0.1\n  Port ${w.port}\n  User alice\n`);
    const h = harness(w, { sshConfigFile: config });
    await toChecks(w, h, { address: "myserver", user: "" });
    assert.equal(h.events.find((event) => event.type === "hostKey").host, "127.0.0.1");
    await h.session.cancel();
  } finally { await w.close(); }
});

test("a port typed with the address wins over the one in ~/.ssh/config", () => {
  const found = resolveSshConfig("Host a b\n  Port 2222\nHost *\n  Port 22\n  User = deploy\n  IdentityFile ~/.ssh/work\n", "b", "/home/someone");
  assert.deepEqual(found, { hostName: null, port: 2222, user: "deploy", identityFiles: [path.join("/home/someone", ".ssh", "work")] });
  assert.equal(resolveSshConfig("Host *.prod !db.prod\n  User ops\nMatch all\n  User other\n", "db.prod").user, null);
});

test("The keys on this computer uses a default key file without a password when there is no agent", async () => {
  const pair = keyPair("ed25519");
  const w = await world({ publicKey: pair.public });
  try {
    const file = path.join(w.root, "id_ed25519");
    writeFileSync(file, pair.private, { mode: 0o600 });
    const h = harness(w, { keyFiles: [path.join(w.root, "missing"), file], agent: null, sshConfigFile: path.join(w.root, "none") });
    await toChecks(w, h, { method: "agent", password: "" });
    await h.session.cancel();
    const none = harness(w, { keyFiles: [path.join(w.root, "missing")], agent: null, sshConfigFile: path.join(w.root, "none") });
    await none.session.start(request(w, { method: "agent", password: "" }));
    assert.equal(none.events.at(-1).reason, "auth");
  } finally { await w.close(); }
});
