import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { freeUpdateDownloads } from "./update-downloads.mjs";
import { deferred, downloadInto, found, harness, settle } from "./updater-test-fixture.mjs";

function folder(t, info) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "seira-downloads-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "seira-updater"), put = (name, bytes) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), bytes); };
  put("installer.exe", Buffer.alloc(100));
  put("pending/Seira-1.2.3-x64.AppImage", Buffer.alloc(50));
  if (info !== undefined) put("pending/update-info.json", info);
  return { root, dir };
}

test("empties the folder once the update in it is installed, and keeps a newer one", async (t) => {
  const info = JSON.stringify({ fileName: "Seira-1.2.3-x64.AppImage" }), bytes = 150 + info.length;
  for (const version of ["1.2.3", "1.3.0"]) {
    const { dir } = folder(t, info);
    assert.deepEqual(await freeUpdateDownloads({ dir, version }), { freedBytes: bytes, leftBytes: 0 });
    assert.deepEqual(fs.readdirSync(dir), []);
  }
  for (const [text, version] of [[info, "1.2.2"], ["{ broken", "9.0.0"], ["null", "9.0.0"], [JSON.stringify({ fileName: "Seira.AppImage" }), "9.0.0"], [JSON.stringify({ fileName: "Seira-1.2.3-beta.2-setup.exe" }), "1.2.3-beta.1"]]) {
    const { dir } = folder(t, text);
    assert.deepEqual(await freeUpdateDownloads({ dir, version }), { waiting: true }, text);
    assert.equal(fs.existsSync(path.join(dir, "installer.exe")), true);
  }
});

test("takes a download that broke off, and is fine without a folder", async (t) => {
  const { root, dir } = folder(t);
  assert.deepEqual(await freeUpdateDownloads({ dir, version: "1.0.0" }), { freedBytes: 150, leftBytes: 0 });
  assert.deepEqual(await freeUpdateDownloads({ dir: path.join(root, "none"), version: "1.0.0" }), { freedBytes: 0, leftBytes: 0 });
});

test("removes a link and never what it points at", { skip: process.platform === "win32" }, async (t) => {
  const { root, dir } = folder(t), theirs = path.join(root, "theirs");
  fs.mkdirSync(theirs);
  fs.writeFileSync(path.join(theirs, "photo"), "mine");
  fs.symlinkSync(theirs, path.join(dir, "linked"));
  await freeUpdateDownloads({ dir, version: "1.0.0" });
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.rmSync(dir, { recursive: true });
  fs.symlinkSync(theirs, dir);
  assert.deepEqual(await freeUpdateDownloads({ dir, version: "1.0.0" }), { freedBytes: 0, leftBytes: 0 });
  assert.equal(fs.readFileSync(path.join(theirs, "photo"), "utf8"), "mine");
});

test("nothing is deleted while an update downloads or waits for a restart", async () => {
  const h = harness(), download = deferred();
  const work = () => assert.fail("the folder is in use");
  h.updater.downloadUpdate = () => download.promise;
  await found(h);
  assert.equal(await h.coordinator.whileIdle(work), null);
  h.updater.emit("update-downloaded", { version: "2.0.0" });
  download.resolve(["/x"]);
  await settle();
  assert.equal(h.getState().status, "downloaded");
  assert.equal(await h.coordinator.whileIdle(work), null);
  const staged = harness();
  await downloadInto(staged);
  assert.equal(await staged.coordinator.whileIdle(work), null);
});

test("a check that runs already is waited for, and the download it starts keeps the folder", async () => {
  const h = harness(), feed = deferred();
  h.updater.downloadUpdate = () => new Promise(() => {});
  h.updater.checkForUpdates = async () => { await feed.promise; h.updater.emit("update-available", { version: "2.0.0" }); };
  void h.coordinator.check();
  const answer = h.coordinator.whileIdle(() => assert.fail("the folder is in use"));
  feed.resolve();
  assert.equal(await answer, null);
});

test("a check waits until the folder is empty, also when that fails", async () => {
  for (const fails of [false, true]) {
    const h = harness(), deleting = deferred();
    let checks = 0;
    h.updater.checkForUpdates = async () => { checks += 1; h.updater.emit("update-not-available"); };
    const answer = h.coordinator.whileIdle(() => deleting.promise);
    await settle();
    const check = h.coordinator.check();
    await settle();
    assert.equal(checks, 0);
    if (fails) { deleting.reject(new Error("disk")); await assert.rejects(answer, /disk/); } else { deleting.resolve("done"); assert.equal(await answer, "done"); }
    await check;
    assert.equal(checks, 1);
  }
});
