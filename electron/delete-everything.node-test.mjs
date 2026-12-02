import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  FINISH_RESET_FLAG,
  RESET_MARKER_FILE,
  completeReset,
  customDataDir,
  finishReset,
  isDefaultTarget,
  leaseHeldBy,
  readResetMarker,
  resetOutcome,
  resetTargets,
  startDeleteEverything,
  targetAllowed,
  trashMoved,
  writeResetMarker,
} from "./delete-everything.mjs";
import { LEASE_NAME } from "./data-dir-lease.mjs";
import { LEGACY_APP_NAME, LEGACY_COMPANION_FOLDER, LEGACY_HOME_PREFIX, LEGACY_LEASE_FILE, LEGACY_MEET_FOLDER, LEGACY_OUTPUTS_FOLDER } from "./legacy-names.mjs";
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

function entry(file, kind, patch = {}) {
  const stat = lstatSync(file, { bigint: true });
  const link = stat.isSymbolicLink();
  return { path: file, kind, link, canonical: link ? null : realpathSync.native(file), dev: String(stat.dev), ino: String(stat.ino), ...patch };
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

const resetOf = (box, extra = {}) => resetTargets({ ...box.options, userData: path.join(box.appData, APP), dataDir: path.join(box.home, ".seira"), ...extra });
const targetsOf = (box, extra = {}) => resetOf(box, extra).targets;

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

test("another local environment is listed only when it holds a Seira-only file", (t) => {
  const box = sandbox(t);
  folder(path.join(box.home, ".seira-team"), { "bots.json": "[]" });
  folder(path.join(box.home, ".seira-named"));
  folder(path.join(box.home, "projects"));
  folder(path.join(box.home, ".seira-work"), { "bots.json": "[]" });
  const environments = [
    { kind: "local", dataDir: path.join(box.home, ".seira-team") },
    { kind: "local", dataDir: path.join(box.home, ".seira-named") },
    { kind: "local", dataDir: path.join(box.home, "projects") },
    { kind: "local", dataDir: path.join(box.home, ".seira-work") },
    { kind: "remote", origin: "https://example.test" },
  ];
  const { targets, unverified } = resetOf(box, { environments });
  assert.deepEqual(listing(targets, box), ["environment:.seira-team"]);
  assert.deepEqual(unverified.map((folderPath) => path.relative(box.home, folderPath)).sort(), [".seira-named", ".seira-work", "projects"]);
});

test("customDataDir tells the default folder from another one", (t) => {
  const box = sandbox(t);
  assert.equal(customDataDir({ home: box.home, dataDir: path.join(box.home, ".seira") }), false);
  assert.equal(customDataDir({ home: box.home, dataDir: path.join(box.home, "elsewhere") }), true);
});

test("a custom data folder is listed only when it holds a Seira-only file, and config.json alone does not count (AC-20)", (t) => {
  const box = sandbox(t);
  const empty = folder(path.join(box.root, "empty-data"));
  assert.deepEqual(resetOf(box, { dataDir: empty }), { targets: [], unverified: [empty] });
  assert.equal(existsSync(path.join(empty, "keep.txt")), true);
  const generic = folder(path.join(box.root, "generic"), { "config.json": "{}" });
  assert.deepEqual(resetOf(box, { dataDir: generic }), { targets: [], unverified: [generic] });
  for (const file of ["bots.json", "groups.json", LEASE_NAME, LEGACY_LEASE_FILE]) {
    const dir = folder(path.join(box.root, `data-${file}`), { [file]: "{}" });
    const { targets, unverified } = resetOf(box, { dataDir: dir });
    assert.deepEqual(targets.map((target) => [target.path, target.kind]), [[dir, "data"]]);
    assert.deepEqual(unverified, []);
  }
});

test("a clean or profiles folder next to a custom data folder needs a Seira-only file too (AC-20)", (t) => {
  const box = sandbox(t);
  const data = folder(path.join(box.root, "mine"), { "bots.json": "[]" });
  folder(`${data}-clean`, { "bots.json": "[]" });
  folder(`${data}-profiles`, { "x.txt": "x" });
  const { targets, unverified } = resetOf(box, { dataDir: data });
  assert.deepEqual(targets.map((target) => [target.path, target.kind]), [[data, "data"], [`${data}-clean`, "environment"]]);
  assert.deepEqual(unverified, [`${data}-profiles`]);
});

test("a folder in a default place needs no Seira-only file, and isDefaultTarget names exactly those places", (t) => {
  const box = sandbox(t);
  folder(path.join(box.home, ".seira"), { "x.txt": "x" });
  assert.equal(targetsOf(box).length, 1);
  assert.equal(isDefaultTarget({ path: path.join(box.home, ".seira"), kind: "data" }, box.options), true);
  assert.equal(isDefaultTarget({ path: path.join(box.home, ".seira-team"), kind: "environment" }, box.options), false);
  assert.equal(isDefaultTarget({ path: path.join(box.home, ".seira"), kind: "environment" }, box.options), false);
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
    { path: path.join(box.home, "plain"), kind: "meet" },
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

test("Cancel in the second dialog changes nothing (AC-02)", async () => {
  const dialog = fakeDialog([0, 1]);
  const { deps: d, log } = deps({ dialog, move: ["/data/my-seira"] });
  assert.equal(await startDeleteEverything(d), "cancelled");
  assert.equal(dialog.calls.length, 2);
  assert.deepEqual(log, []);
});

test("every folder in another place is named with its full path before anything changes (AC-23)", async () => {
  const dialog = fakeDialog([1, 0]);
  const { deps: d, log } = deps({ dialog, move: ["/data/my-seira", "/data/team"], leave: ["/data/odd"] });
  assert.equal(await startDeleteEverything(d), "started");
  const second = dialog.calls[1];
  assert.equal(second.message, "native.dialog.deleteEverythingOther.title");
  assert.equal(second.detail, [
    `native.dialog.deleteEverythingOther.move|${JSON.stringify({ paths: "/data/my-seira\n/data/team" })}`,
    `native.dialog.deleteEverythingOther.leave|${JSON.stringify({ paths: "/data/odd" })}`,
  ].join("\n\n"));
  assert.deepEqual(second.buttons, ["native.dialog.deleteEverythingOther.button", "native.common.cancel"]);
  assert.equal(second.defaultId, 1);
  assert.equal(second.cancelId, 1);
  assert.deepEqual(log.slice(-4), ["login", "marker:quit", "relaunch:quit", "quit"]);
});

test("a folder that Seira leaves alone also opens the second dialog, with only the leave paragraph", async () => {
  const dialog = fakeDialog([0, 0]);
  const { deps: d } = deps({ dialog, leave: ["/data/odd"] });
  await startDeleteEverything(d);
  assert.equal(dialog.calls.length, 2);
  assert.equal(dialog.calls[1].detail, `native.dialog.deleteEverythingOther.leave|${JSON.stringify({ paths: "/data/odd" })}`);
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

  const write = (patch) => writeFileSync(box.markerFile, JSON.stringify({ version: 2, createdAt: 1_000, after: "start", targets, ...patch }));
  write({ version: 1 });
  assert.equal(read(), null, "bad version");
  write({ version: 1, targets: targets.map(({ path: folderPath, kind }) => ({ path: folderPath, kind })) });
  assert.equal(read(), null, "a version 1 marker");
  write({ after: "explode" });
  assert.equal(read(), null, "bad after");
  write({ targets: [] });
  assert.equal(read(), null, "no targets");
  write({ targets: [...targets, entry(box.home, "data")] });
  assert.equal(read(), null, "one bad target spoils the marker");
  write({ targets: [entry(path.join(box.home, "Documents"), "data")] });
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
    { targets: [entry(box.home, "data")], after: "start", now: time.now() },
    { targets: [entry(path.join(box.home, "Documents", "Seira"), "data")], after: "start", now: time.now() },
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
  const targets = targetsOf(box);
  assert.equal(targets[0].link, true);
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
});

test("a folder that cannot be moved is reported and the others still move", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  const targets = targetsOf(box);
  writeResetMarker(box.markerFile, { targets, after: "start", now: time.now() });
  const fsApi = {
    lstatSync: (file, options) => lstatSync(file, options),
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
});

function renameFs(box, renameSync_) {
  return {
    lstatSync: (file, options) => lstatSync(file, options),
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

test("the Trash gets each moved folder, and a refusal keeps the folder under its new name (AC-22)", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  writeResetMarker(box.markerFile, { targets: targetsOf(box), after: "start", now: time.now() });
  const outcome = await finishReset(args);
  const refused = outcome.moved[1];
  const trashed = [];
  const result = await trashMoved(outcome, {
    trashItem: async (folderPath) => {
      if (folderPath === refused.aside) throw new Error("no trash here");
      trashed.push(folderPath);
    },
  });
  assert.equal(result.trashed.length, outcome.moved.length - 1);
  assert.deepEqual(result.keptAside, [{ path: refused.path, aside: refused.aside }]);
  assert.equal(existsSync(refused.aside), true, "the folder is not deleted");
  assert.deepEqual(trashed, result.trashed);
  assert.equal("deleted" in result, false);
});

const source = readFileSync(new URL("./delete-everything.mjs", import.meta.url), "utf8");
test("the reset never deletes a folder permanently", () => {
  assert.doesNotMatch(source, /\brmSync\b|\brmdirSync\b\([^)]*recursive/);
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

function fixture(t) {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  return { box, time, args };
}

function written(box, time, targets) {
  writeResetMarker(box.markerFile, { targets, after: "start", now: time.now() });
}

test("a folder whose identity changed after the marker was written is not moved (AC-19)", async (t) => {
  const { box, time, args } = fixture(t);
  const targets = targetsOf(box);
  written(box, time, targets);
  const victim = path.join(box.home, ".seira");
  rmSync(victim, { recursive: true });
  folder(victim, { "bots.json": "[]", "new.txt": "new" });
  const outcome = await finishReset(args);
  assert.deepEqual(outcome.failed, [{ path: victim, code: "CHANGED" }]);
  assert.equal(readFileSync(path.join(victim, "new.txt"), "utf8"), "new");
  assert.equal(outcome.moved.length, targets.length - 1);
});

test("a folder that became a link is not moved and its target stays (AC-19)", async (t) => {
  const { box, time, args } = fixture(t);
  written(box, time, targetsOf(box));
  const victim = path.join(box.appData, APP);
  const outside = folder(path.join(box.root, "outside"), { "mine.txt": "mine" });
  rmSync(victim, { recursive: true });
  symlinkSync(outside, victim, "dir");
  const outcome = await finishReset(args);
  assert.deepEqual(outcome.failed, [{ path: victim, code: "CHANGED" }]);
  assert.equal(readFileSync(path.join(outside, "mine.txt"), "utf8"), "mine");
  assert.equal(lstatSync(victim).isSymbolicLink(), true);
});

test("a folder whose parent became a link, so its real path changed, is not moved (AC-19)", async (t) => {
  const { box, time, args } = fixture(t);
  const holder = path.join(box.home, "holder");
  const data = folder(path.join(holder, "data"), { "bots.json": "[]" });
  written(box, time, resetOf(box, { dataDir: data }).targets.filter((target) => target.kind === "data"));
  const moved = path.join(box.root, "elsewhere-holder");
  renameSync(holder, moved);
  symlinkSync(moved, holder, "dir");
  const outcome = await finishReset(args);
  assert.deepEqual(outcome.failed, [{ path: data, code: "CHANGED" }]);
  assert.equal(outcome.moved.length, 0);
  assert.equal(existsSync(path.join(moved, "data", "bots.json")), true);
});

test("a custom folder that lost its Seira-only file is not moved (AC-19, AC-20)", async (t) => {
  const { box, time, args } = fixture(t);
  const data = folder(path.join(box.root, "custom"), { "bots.json": "[]", "keep.txt": "x" });
  written(box, time, resetOf(box, { dataDir: data }).targets.filter((target) => target.kind === "data"));
  rmSync(path.join(data, "bots.json"));
  const outcome = await finishReset(args);
  assert.deepEqual(outcome.failed, [{ path: data, code: "NOT_OWNED" }]);
  assert.equal(existsSync(path.join(data, "keep.txt")), true);
});

test("a folder that vanished before the move is skipped without a failure", async (t) => {
  const { box, time, args } = fixture(t);
  const data = folder(path.join(box.root, "custom"), { "bots.json": "[]" });
  written(box, time, resetOf(box, { dataDir: data }).targets);
  rmSync(data, { recursive: true });
  const outcome = await finishReset(args);
  assert.deepEqual(outcome.failed, []);
  assert.equal(outcome.moved.some((moved) => moved.path === data), false);
});

test("the guard also checks the real path and refuses a folder that holds the app itself", (t) => {
  const box = sandbox(t);
  const data = folder(path.join(box.root, "elsewhere", "data"), { "bots.json": "[]" });
  const app = path.join(data, "app");
  mkdirSync(app, { recursive: true });
  const target = entry(data, "data");
  assert.equal(targetAllowed(target, box.options), true);
  assert.equal(targetAllowed(target, { ...box.options, protect: [app] }), false);
  assert.equal(targetAllowed(target, { ...box.options, protect: [path.join(box.root, "elsewhere", "other")] }), true);
  assert.deepEqual(resetOf(box, { dataDir: data, protect: [app] }), { targets: [], unverified: [data] });
  assert.equal(targetAllowed({ ...entry(data, "data"), canonical: box.home }, box.options), false, "the recorded real path is the home folder");
  assert.equal(targetAllowed({ ...entry(data, "data"), canonical: path.join(box.home, "Documents") }, box.options), false, "the recorded real path is Documents");
});

test("a data folder that holds another target is listed once, as the outer folder (AC-21)", (t) => {
  const box = sandbox(t);
  const outer = folder(path.join(box.root, "outer"), { "bots.json": "[]" });
  const inner = folder(path.join(outer, "inner"), { "bots.json": "[]" });
  const environments = [{ kind: "local", dataDir: inner }, { kind: "local", dataDir: outer }];
  const targets = resetOf(box, { dataDir: outer, environments }).targets;
  assert.deepEqual(targets.map((target) => target.path), [outer]);
  const alias = path.join(box.root, "alias");
  symlinkSync(outer, alias, "dir");
  const named = resetOf(box, { dataDir: path.join(box.root, "other"), environments: [{ kind: "local", dataDir: outer }, { kind: "local", dataDir: alias }] });
  assert.equal(named.targets.filter((target) => !target.link).length, 1);
});

test("a marker with overlapping or duplicate targets is refused (AC-21)", (t) => {
  const box = sandbox(t);
  const outer = folder(path.join(box.root, "outer"), { "bots.json": "[]" });
  const inner = folder(path.join(outer, "inner"), { "bots.json": "[]" });
  const read = (targets) => {
    writeResetMarker(box.markerFile, { targets, after: "start", now: 1_000 });
    return readResetMarker(box.markerFile, { ...box.options, now: 1_000 });
  };
  assert.notEqual(read([entry(outer, "data")]), null);
  assert.equal(read([entry(outer, "data"), entry(inner, "environment")]), null, "nested");
  assert.equal(read([entry(inner, "environment"), entry(outer, "data")]), null, "nested in the other order");
  assert.equal(read([entry(outer, "data"), entry(outer, "environment")]), null, "same folder twice");
});

test("a failed lease check counts as held, a free or dead one does not (AC-25)", () => {
  const state = (value) => leaseHeldBy(() => ({ state: value }));
  assert.equal(leaseHeldBy(() => { throw new Error("cannot read"); })("/x"), true);
  for (const held of ["alive", "invalid", "other-machine"]) assert.equal(state(held)("/x"), true, held);
  for (const free of ["none", "dead"]) assert.equal(state(free)("/x"), false, free);
});

function resultDialog() {
  const calls = [];
  return { calls, showMessageBox: async (options) => { calls.push(options); return { response: 0 }; } };
}

const paths = (list) => JSON.stringify({ paths: list.join("\n") });

test("a finished reset with nothing left shows no dialog (AC-24)", async () => {
  const dialog = resultDialog();
  const outcome = { after: "start", moved: [{ path: "/a", aside: "/.deleted-a", kind: "data" }], unlinked: [], failed: [] };
  const status = await completeReset({ outcome, trashItem: async () => {}, dialog, t: fakeT });
  assert.equal(dialog.calls.length, 0);
  assert.deepEqual(status, { after: "start", trashed: ["/.deleted-a"], keptAside: [], notMoved: [], reason: null });
});

for (const after of ["start", "quit"]) {
  test(`the result dialog after "${after}" names each cause and lists the folders that remain (AC-24)`, async () => {
    const dialog = resultDialog();
    const outcome = {
      after,
      moved: [{ path: "/a", aside: "/.deleted-a", kind: "data" }, { path: "/b", aside: "/.deleted-b", kind: "data" }],
      unlinked: [],
      failed: [{ path: "/c", code: "EBUSY" }, { path: "/d", code: "CHANGED" }],
    };
    const status = await completeReset({ outcome, trashItem: async (folderPath) => { if (folderPath === "/.deleted-b") throw new Error("no trash"); }, dialog, t: fakeT });
    assert.equal(dialog.calls.length, 1);
    const [shown] = dialog.calls;
    assert.equal(shown.message, "native.dialog.deleteEverythingFailed.title");
    assert.equal(shown.detail, [
      `native.dialog.deleteEverythingFailed.notMoved|${paths(["/c", "/d"])}`,
      `native.dialog.deleteEverythingFailed.notTrashed|${paths(["/.deleted-b"])}`,
    ].join("\n\n"));
    assert.deepEqual(status.notMoved, ["/c", "/d"]);
    assert.deepEqual(status.keptAside, [{ path: "/b", aside: "/.deleted-b" }]);
    assert.deepEqual(status.trashed, ["/.deleted-a"]);
  });
}

test("a reset that waited for a running server says so and nothing else (AC-24)", async () => {
  const dialog = resultDialog();
  const status = await completeReset({ outcome: { after: "quit", moved: [], unlinked: [], failed: [], reason: "busy" }, trashItem: async () => {}, dialog, t: fakeT });
  assert.equal(dialog.calls[0].detail, "native.dialog.deleteEverythingFailed.running");
  assert.equal(status.reason, "busy");
});

test("a refused Trash alone does not claim that Seira was running (AC-24)", async () => {
  const dialog = resultDialog();
  const outcome = { after: "start", moved: [{ path: "/a", aside: "/.deleted-a", kind: "data" }], unlinked: [], failed: [] };
  await completeReset({ outcome, trashItem: async () => { throw new Error("no"); }, dialog, t: fakeT });
  assert.doesNotMatch(dialog.calls[0].detail, /running/);
  assert.match(dialog.calls[0].detail, /notTrashed/);
});
