import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  FINISH_RESET_FLAG,
  RESET_MARKER_FILE,
  customDataDir,
  finishReset,
  readResetMarker,
  resetIncomplete,
  resetOutcome,
  resetTargets,
  startDeleteEverything,
  targetAllowed,
  trashMoved,
  writeResetMarker,
} from "./delete-everything.mjs";
import { LEGACY_APP_NAME, LEGACY_COMPANION_FOLDER, LEGACY_HOME_PREFIX, LEGACY_MEET_FOLDER, LEGACY_OUTPUTS_FOLDER } from "./legacy-names.mjs";
import { chooseSettingsFolder } from "./settings-folder.mjs";

const APP = "Seira";

function sandbox(t) {
  const root = mkdtempSync(path.join(tmpdir(), "seira-reset-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const appData = path.join(home, ".config");
  mkdirSync(appData, { recursive: true });
  return { root, home, appData, markerFile: path.join(appData, RESET_MARKER_FILE), options: { home, appData, appName: APP } };
}

function folder(dir, files = { "keep.txt": "x" }) {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  return dir;
}

function everything(box) {
  const { home, appData } = box;
  folder(path.join(home, ".seira"), { "config.json": "{}", "bots.json": "[]" });
  folder(path.join(appData, APP), { "credentials.bin": "secret" });
  folder(path.join(appData, LEGACY_APP_NAME), { "old.txt": "old" });
  folder(path.join(home, LEGACY_HOME_PREFIX), { "config.json": "{}" });
  folder(path.join(home, LEGACY_COMPANION_FOLDER));
  folder(path.join(home, LEGACY_MEET_FOLDER));
  folder(path.join(home, ".seira-companion"), { "devices.json": "[]" });
  folder(path.join(home, ".seira-meet"));
  folder(path.join(home, "Documents", "Seira"), { "work.txt": "bot output" });
  folder(path.join(home, ".seira-work"), { "work.txt": "bot output" });
}

const targetsOf = (box, extra = {}) => resetTargets({ ...box.options, userData: path.join(box.appData, APP), dataDir: path.join(box.home, ".seira"), ...extra });

function clock(start = 1_000_000) {
  const state = { at: start, slept: [] };
  return { state, now: () => state.at, sleep: async (ms) => { state.slept.push(ms); state.at += ms; } };
}

const listing = (list, box) => list.map((target) => `${target.kind}:${path.relative(box.home, target.path)}`);

test("the default targets are every Seira folder that exists, and never the work folders", (t) => {
  const box = sandbox(t);
  everything(box);
  assert.deepEqual(listing(targetsOf(box), box), [
    "data:.seira",
    "settings:.config/Seira",
    `legacy-settings:.config/${LEGACY_APP_NAME}`,
    `legacy-data:${LEGACY_HOME_PREFIX}`,
    `companion:${LEGACY_COMPANION_FOLDER}`,
    "companion:.seira-companion",
    `meet:${LEGACY_MEET_FOLDER}`,
    "meet:.seira-meet",
  ]);
});

test("a folder that is not there is not listed", (t) => {
  const box = sandbox(t);
  folder(path.join(box.home, ".seira"));
  assert.deepEqual(listing(targetsOf(box), box), ["data:.seira"]);
});

test("other local environments with a Seira name are listed, others are not", (t) => {
  const box = sandbox(t);
  folder(path.join(box.home, ".seira-team"));
  folder(path.join(box.home, "projects"));
  folder(path.join(box.home, ".seira-work"));
  const environments = [
    { kind: "local", dataDir: path.join(box.home, ".seira-team") },
    { kind: "local", dataDir: path.join(box.home, "projects") },
    { kind: "local", dataDir: path.join(box.home, ".seira-work") },
    { kind: "remote", origin: "https://example.test" },
  ];
  assert.deepEqual(listing(targetsOf(box, { environments }), box), ["environment:.seira-team"]);
});

test("customDataDir tells the default folder from another one", (t) => {
  const box = sandbox(t);
  assert.equal(customDataDir({ home: box.home, dataDir: path.join(box.home, ".seira") }), false);
  assert.equal(customDataDir({ home: box.home, dataDir: path.join(box.home, "elsewhere") }), true);
});

test("a custom data folder is listed only when it holds a Seira data file", (t) => {
  const box = sandbox(t);
  const empty = folder(path.join(box.root, "empty-data"));
  assert.deepEqual(targetsOf(box, { dataDir: empty }), []);
  assert.equal(existsSync(path.join(empty, "keep.txt")), true);
  for (const file of ["config.json", "bots.json", "groups.json"]) {
    const dir = folder(path.join(box.root, `data-${file}`), { [file]: "{}" });
    assert.deepEqual(targetsOf(box, { dataDir: dir }), [{ path: dir, kind: "data" }]);
  }
});

test("the guard refuses a root, the home folder, its parents, Documents and the work folders", (t) => {
  const box = sandbox(t);
  const docs = folder(path.join(box.home, "Documents"));
  const refused = [
    { path: path.parse(box.home).root, kind: "data" },
    { path: box.home, kind: "data" },
    { path: path.dirname(box.home), kind: "data" },
    { path: box.appData, kind: "data" },
    { path: docs, kind: "data" },
    { path: path.join(docs, "Seira"), kind: "data" },
    { path: path.join(docs, LEGACY_OUTPUTS_FOLDER), kind: "environment" },
    { path: path.join(box.home, ".seira-work"), kind: "environment" },
    { path: path.join(box.home, `${LEGACY_HOME_PREFIX}-work`), kind: "legacy-data" },
    { path: "relative/.seira", kind: "data" },
    { path: `${path.join(box.home, ".seira")}${path.sep}..${path.sep}.seira`, kind: "data" },
    { path: path.join(box.home, ".seira"), kind: "something-else" },
    { path: path.join(box.home, "plain"), kind: "legacy-data" },
    { path: path.join(box.root, "other", LEGACY_HOME_PREFIX), kind: "legacy-data" },
    { path: path.join(box.appData, "Chrome"), kind: "settings" },
    { path: path.join(box.root, "elsewhere", APP), kind: "settings" },
    { path: path.join(box.home, "plain"), kind: "environment" },
    { path: path.join(box.home, "plain"), kind: "data" },
    null,
    { kind: "data" },
  ];
  for (const target of refused) assert.equal(targetAllowed(target, box.options), false, JSON.stringify(target));
  assert.equal(targetAllowed({ path: path.join(box.home, ".seira"), kind: "data" }, box.options), true);
  assert.equal(targetAllowed({ path: path.join(box.appData, APP), kind: "settings" }, box.options), true);
  assert.equal(targetAllowed({ path: path.join(box.appData, LEGACY_APP_NAME), kind: "legacy-settings" }, box.options), true);
});

function fakeDialog(responses) {
  const calls = [];
  return { calls, showMessageBox: async (options) => { calls.push(options); return { response: responses.shift() ?? 0 }; } };
}
const fakeT = (key, params) => (params ? `${key}|${JSON.stringify(params)}` : key);

function deps(overrides = {}) {
  const log = [];
  return {
    log,
    deps: {
      t: fakeT,
      custom: null,
      signOut: [async () => log.push("cloud"), async () => log.push("companion")],
      openAtLoginOff: () => log.push("login"),
      writeMarker: ({ after }) => log.push(`marker:${after}`),
      relaunch: (after) => log.push(`relaunch:${after}`),
      quit: () => log.push("quit"),
      ...overrides,
    },
  };
}

test("the first dialog names what goes, and Cancel is the default button", async () => {
  const dialog = fakeDialog([2]);
  const { deps: d } = deps({ dialog });
  await startDeleteEverything(d);
  const [first] = dialog.calls;
  assert.deepEqual(first.buttons, [
    "native.dialog.deleteEverything.restart",
    "native.dialog.deleteEverything.quit",
    "native.common.cancel",
  ]);
  assert.equal(first.defaultId, 2);
  assert.equal(first.cancelId, 2);
  assert.equal(first.message, "native.dialog.deleteEverything.title");
  assert.equal(first.detail, "native.dialog.deleteEverything.detail");
});

test("Cancel in the first dialog changes nothing", async () => {
  const dialog = fakeDialog([2]);
  const { deps: d, log } = deps({ dialog });
  assert.equal(await startDeleteEverything(d), "cancelled");
  assert.deepEqual(log, []);
});

test("Cancel in the folder dialog changes nothing", async () => {
  const dialog = fakeDialog([0, 1]);
  const { deps: d, log } = deps({ dialog, custom: "/data/my-seira" });
  assert.equal(await startDeleteEverything(d), "cancelled");
  assert.equal(dialog.calls.length, 2);
  assert.deepEqual(log, []);
});

test("a custom data folder gets a second dialog with its full path", async () => {
  const dialog = fakeDialog([1, 0]);
  const { deps: d, log } = deps({ dialog, custom: "/data/my-seira" });
  assert.equal(await startDeleteEverything(d), "started");
  const second = dialog.calls[1];
  assert.equal(second.detail, `native.dialog.deleteEverythingFolder.detail|${JSON.stringify({ path: "/data/my-seira" })}`);
  assert.deepEqual(second.buttons, ["native.dialog.deleteEverythingFolder.button", "native.common.cancel"]);
  assert.equal(second.defaultId, 1);
  assert.deepEqual(log.slice(-4), ["login", "marker:quit", "relaunch:quit", "quit"]);
});

test("the default data folder gets no second dialog", async () => {
  const dialog = fakeDialog([0]);
  const { deps: d } = deps({ dialog });
  await startDeleteEverything(d);
  assert.equal(dialog.calls.length, 1);
});

test("a confirmed reset signs out, turns open at login off, writes the marker, relaunches and quits in that order", async () => {
  const dialog = fakeDialog([0]);
  const { deps: d, log } = deps({ dialog });
  assert.equal(await startDeleteEverything(d), "started");
  assert.deepEqual(log.slice().sort().slice(0, 2), ["cloud", "companion"]);
  assert.deepEqual(log.slice(2), ["login", "marker:start", "relaunch:start", "quit"]);
});

test("a sign-out that fails or hangs does not stop the reset", async () => {
  const dialog = fakeDialog([0]);
  const { deps: d, log } = deps({ dialog, timeoutMs: 20, signOut: [async () => { throw new Error("offline"); }, () => new Promise(() => {})] });
  assert.equal(await startDeleteEverything(d), "started");
  assert.deepEqual(log, ["login", "marker:start", "relaunch:start", "quit"]);
});

test("a marker survives a round trip and keeps the order of the folders", (t) => {
  const box = sandbox(t);
  everything(box);
  const targets = targetsOf(box);
  writeResetMarker(box.markerFile, { targets, after: "quit", now: 5_000 });
  assert.deepEqual(readResetMarker(box.markerFile, { ...box.options, now: 5_000 + 60_000 }), { targets, after: "quit" });
});

test("a marker that is old, from another version, odd or missing is not used", (t) => {
  const box = sandbox(t);
  everything(box);
  const targets = targetsOf(box);
  const read = (now = 1_000) => readResetMarker(box.markerFile, { ...box.options, now });
  assert.equal(read(), null, "missing");

  writeResetMarker(box.markerFile, { targets, after: "start", now: 1_000 });
  assert.notEqual(read(1_000 + 10 * 60 * 1000), null, "ten minutes is still fresh");
  assert.equal(read(1_000 + 10 * 60 * 1000 + 1), null, "too old");
  assert.equal(read(999), null, "from the future");

  const write = (patch) => writeFileSync(box.markerFile, JSON.stringify({ version: 1, createdAt: 1_000, after: "start", targets, ...patch }));
  write({ version: 2 });
  assert.equal(read(), null, "bad version");
  write({ after: "explode" });
  assert.equal(read(), null, "bad after");
  write({ targets: [] });
  assert.equal(read(), null, "no targets");
  write({ targets: [...targets, { path: box.home, kind: "data" }] });
  assert.equal(read(), null, "one bad target spoils the marker");
  write({ targets: [{ path: path.join(box.home, "Documents"), kind: "data" }] });
  assert.equal(read(), null, "Documents");
  write({});
  assert.notEqual(read(), null, "the plain marker reads");
  writeFileSync(box.markerFile, "not json");
  assert.equal(read(), null, "garbage");
});

/** Every path under a folder with its content, to prove a folder did not change. */
function snapshot(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      out[path.relative(dir, full)] = entry.isDirectory() ? "dir" : readFileSync(full, "utf8");
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

function finishArgs(box, extra = {}) {
  const time = clock();
  return { argv: ["app", FINISH_RESET_FLAG], markerFile: box.markerFile, ...box.options, now: time.now, sleep: time.sleep, ...extra, time };
}

test("the finish flag alone does nothing", async (t) => {
  const box = sandbox(t);
  everything(box);
  const before = snapshot(box.root);
  const { time, ...args } = finishArgs(box);
  assert.equal(await finishReset(args), null);
  assert.deepEqual(snapshot(box.root), before);
  assert.ok(time);
});

test("a marker without the flag does nothing", async (t) => {
  const box = sandbox(t);
  everything(box);
  const time = clock();
  writeResetMarker(box.markerFile, { targets: targetsOf(box), after: "start", now: time.now() });
  const before = snapshot(box.root);
  assert.equal(await finishReset({ argv: ["app"], markerFile: box.markerFile, ...box.options, now: time.now, sleep: time.sleep }), null);
  assert.deepEqual(snapshot(box.root), before);
});

test("an old, wrong or unsafe marker leaves every file as it was", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  const targets = targetsOf(box);
  const attempts = [
    { targets, after: "start", now: time.now() - 11 * 60 * 1000 },
    { targets: [{ path: box.home, kind: "data" }], after: "start", now: time.now() },
    { targets: [{ path: path.join(box.home, "Documents", "Seira"), kind: "data" }], after: "start", now: time.now() },
  ];
  for (const attempt of attempts) {
    writeResetMarker(box.markerFile, attempt);
    const before = snapshot(box.root);
    assert.equal(await finishReset(args), null);
    assert.deepEqual(snapshot(box.root), before);
  }
});

test("a valid marker moves every target aside before anything else runs and is claimed", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  const targets = targetsOf(box);
  writeResetMarker(box.markerFile, { targets, after: "start", now: time.now() });
  const outcome = await finishReset(args);
  assert.equal(outcome.after, "start");
  assert.deepEqual(outcome.failed, []);
  assert.equal(outcome.moved.length, targets.length);
  assert.equal(existsSync(box.markerFile), false, "the marker is claimed");
  for (const target of targets) assert.equal(existsSync(target.path), false, target.path);
  for (const { aside, path: original } of outcome.moved) {
    assert.equal(path.dirname(aside), path.dirname(original));
    assert.match(path.basename(aside), /^\.deleted-/);
    assert.equal(existsSync(aside), true);
  }
  assert.equal(readFileSync(path.join(box.home, "Documents", "Seira", "work.txt"), "utf8"), "bot output");
  assert.equal(readFileSync(path.join(box.home, ".seira-work", "work.txt"), "utf8"), "bot output");
  assert.equal(resetOutcome(), outcome);
  assert.equal(await finishReset(args), null, "a second process finds no marker");
});

test("a link is removed and the folder it points to stays", async (t) => {
  const box = sandbox(t);
  const real = folder(path.join(box.root, "real-data"), { "config.json": "{}", "mine.txt": "mine" });
  symlinkSync(real, path.join(box.home, ".seira"), "dir");
  const { time, ...args } = finishArgs(box);
  const targets = [{ path: path.join(box.home, ".seira"), kind: "data" }];
  writeResetMarker(box.markerFile, { targets, after: "quit", now: time.now() });
  const outcome = await finishReset(args);
  assert.deepEqual(outcome.unlinked, [path.join(box.home, ".seira")]);
  assert.deepEqual(outcome.moved, []);
  assert.throws(() => lstatSync(path.join(box.home, ".seira")));
  assert.equal(readFileSync(path.join(real, "mine.txt"), "utf8"), "mine");
});

test("a data folder that an earlier server still holds is not touched after the wait", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box, { leaseHeld: () => true });
  writeResetMarker(box.markerFile, { targets: targetsOf(box), after: "start", now: time.now() });
  const before = snapshot(box.root);
  delete before[path.relative(box.root, box.markerFile)];
  const outcome = await finishReset(args);
  assert.equal(outcome.reason, "busy");
  assert.deepEqual(outcome.moved, []);
  assert.equal(resetIncomplete(outcome), true);
  assert.deepEqual(snapshot(box.root), before);
  assert.ok(time.state.at - 1_000_000 >= 20_000, "it waited the full time");
});

test("a server that lets go during the wait does not stop the reset", async (t) => {
  const box = sandbox(t);
  everything(box);
  let polls = 0;
  const { time, ...args } = finishArgs(box, { leaseHeld: () => ++polls < 6 });
  writeResetMarker(box.markerFile, { targets: targetsOf(box), after: "start", now: time.now() });
  const outcome = await finishReset(args);
  assert.equal(outcome.reason, undefined);
  assert.ok(outcome.moved.length > 0);
  assert.equal(resetIncomplete(outcome), false);
});

test("a folder that cannot be moved is reported and the others still move", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  const targets = targetsOf(box);
  writeResetMarker(box.markerFile, { targets, after: "start", now: time.now() });
  const fsApi = {
    lstatSync: (file) => lstatSync(file),
    readFileSync: (...rest) => readFileSync(...rest),
    unlinkSync: (file) => rmSync(file),
    renameSync: (from, to) => {
      if (from === path.join(box.appData, APP)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return renameSync(from, to);
    },
  };
  const outcome = await finishReset({ ...args, fsApi });
  assert.deepEqual(outcome.failed, [{ path: path.join(box.appData, APP), code: "EBUSY" }]);
  assert.equal(outcome.moved.length, targets.length - 1);
  assert.equal(resetIncomplete(outcome), true);
});

function renameFs(box, renameSync_) {
  return {
    lstatSync: (file) => lstatSync(file),
    readFileSync: (...rest) => readFileSync(...rest),
    unlinkSync: (file) => rmSync(file),
    renameSync: renameSync_,
  };
}

test("a folder that is busy for a moment is moved after a retry", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  const targets = targetsOf(box);
  writeResetMarker(box.markerFile, { targets, after: "start", now: time.now() });
  let refusals = 0;
  const fsApi = renameFs(box, (from, to) => {
    if (from === path.join(box.appData, APP) && refusals < 2) {
      refusals += 1;
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return renameSync(from, to);
  });
  const before = time.state.slept.length;
  const outcome = await finishReset({ ...args, fsApi });
  assert.deepEqual(outcome.failed, []);
  assert.equal(outcome.moved.length, targets.length);
  assert.equal(refusals, 2);
  assert.equal(time.state.slept.length - before, 2);
});

test("a folder that stays blocked is reported with its code after the deadline", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  writeResetMarker(box.markerFile, { targets: targetsOf(box), after: "start", now: time.now() });
  const start = time.now();
  const fsApi = renameFs(box, (from, to) => {
    if (from === path.join(box.appData, APP)) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return renameSync(from, to);
  });
  const outcome = await finishReset({ ...args, fsApi });
  assert.deepEqual(outcome.failed, [{ path: path.join(box.appData, APP), code: "EPERM" }]);
  assert.ok(time.now() - start >= 15_000);
});

test("another rename error fails at once without a retry", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  writeResetMarker(box.markerFile, { targets: targetsOf(box), after: "start", now: time.now() });
  let calls = 0;
  const fsApi = renameFs(box, (from, to) => {
    if (from === path.join(box.appData, APP)) {
      calls += 1;
      throw Object.assign(new Error("cross"), { code: "EXDEV" });
    }
    return renameSync(from, to);
  });
  const before = time.state.slept.length;
  const outcome = await finishReset({ ...args, fsApi });
  assert.deepEqual(outcome.failed, [{ path: path.join(box.appData, APP), code: "EXDEV" }]);
  assert.equal(calls, 1);
  assert.equal(time.state.slept.length, before);
});

test("the Trash gets each moved folder, and a refusal falls back to deleting it", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  writeResetMarker(box.markerFile, { targets: targetsOf(box), after: "start", now: time.now() });
  const outcome = await finishReset(args);
  const refused = outcome.moved[1].aside;
  const trashed = [];
  const result = await trashMoved(outcome, {
    trashItem: async (folderPath) => {
      if (folderPath === refused) throw new Error("no trash here");
      trashed.push(folderPath);
    },
  });
  assert.equal(result.trashed.length, outcome.moved.length - 1);
  assert.deepEqual(result.deleted, [refused]);
  assert.equal(existsSync(refused), false);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(trashed, result.trashed);
});

test("after the reset the earlier settings folder is not copied back", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  writeResetMarker(box.markerFile, { targets: targetsOf(box), after: "start", now: time.now() });
  await finishReset(args);
  const choice = chooseSettingsFolder({ appData: box.appData, name: APP });
  assert.equal(choice.copied, false);
  assert.equal(existsSync(path.join(box.appData, APP)), false);
  assert.equal(existsSync(path.join(box.appData, LEGACY_APP_NAME)), false);
});

test("without the reset the earlier settings folder is copied, so the targets matter", (t) => {
  const box = sandbox(t);
  folder(path.join(box.appData, LEGACY_APP_NAME), { "credentials.bin": "secret" });
  assert.equal(chooseSettingsFolder({ appData: box.appData, name: APP }).copied, true);
});
