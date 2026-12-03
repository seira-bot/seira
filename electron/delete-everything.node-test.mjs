import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  FINISH_RESET_FLAG,
  RESET_MARKER_FILE,
  completeReset,
  createResetToken,
  finishReset,
  finishResetArg,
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
import { LEGACY_APP_NAME, LEGACY_COMPANION_FOLDER, LEGACY_HOME_PREFIX, LEGACY_LEASE_FILE, LEGACY_MEET_FOLDER, LEGACY_OUTPUTS_FOLDER } from "./legacy-names.mjs";
import { chooseSettingsFolder } from "./settings-folder.mjs";

const APP = "Seira";
const TOKEN = createResetToken();

function sandbox(t, prefix = "seira-reset-") {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const appData = path.join(home, ".config");
  mkdirSync(appData, { recursive: true });
  chmodSync(home, 0o755);
  chmodSync(appData, 0o755);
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
const mark = (box, targets, { after = "start", now = 1_000_000, tokenHash = TOKEN.tokenHash } = {}) => writeResetMarker(box.markerFile, { targets, after, now, tokenHash });
const realFs = (overrides) => ({ ...fs, ...overrides });
const busy = (code = "EBUSY") => Object.assign(new Error("busy"), { code });
const statWith = (stat, patch) => ({ dev: stat.dev, ino: stat.ino, isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink(), isFile: () => stat.isFile(), ...patch });

function clock(start = 1_000_000) {
  const state = { at: start, slept: [] };
  return { state, now: () => state.at, sleep: async (ms) => { state.slept.push(ms); state.at += ms; } };
}

const listing = (list, box) => list.map((target) => `${target.kind}:${path.relative(box.home, target.path)}`);

test("the default targets are every Seira folder that exists, and never the work folders", (t) => {
  const box = sandbox(t);
  everything(box);
  const { targets, unverified } = resetOf(box);
  assert.deepEqual(listing(targets, box), [
    "data:.seira",
    "settings:.config/Seira",
    `legacy-settings:.config/${LEGACY_APP_NAME}`,
    `legacy-data:${LEGACY_HOME_PREFIX}`,
    `companion:${LEGACY_COMPANION_FOLDER}`,
    "companion:.seira-companion",
    `meet:${LEGACY_MEET_FOLDER}`,
    "meet:.seira-meet",
  ]);
  assert.deepEqual(unverified, []);
});

test("a folder that is not there is not listed", (t) => {
  const box = sandbox(t);
  folder(path.join(box.home, ".seira"));
  assert.deepEqual(listing(targetsOf(box), box), ["data:.seira"]);
});

test("a custom data folder, the folders next to it and other local environments stay, each listed with its full path (AC-09)", (t) => {
  const box = sandbox(t);
  const data = folder(path.join(box.root, "mine"), { "bots.json": "[]" });
  folder(`${data}-clean`, { "bots.json": "[]" });
  folder(`${data}-profiles`);
  const names = [".seira-team", ".seira-named", "projects", ".seira-work"];
  for (const name of names) folder(path.join(box.home, name), { "bots.json": "[]" });
  const environments = [...names.map((name) => ({ kind: "local", dataDir: path.join(box.home, name) })), { kind: "remote", origin: "https://example.test" }];
  const { targets, unverified } = resetOf(box, { dataDir: data, environments });
  assert.deepEqual(targets, []);
  assert.deepEqual(unverified, [data, `${data}-clean`, `${data}-profiles`, ...names.map((name) => path.join(box.home, name))]);
});

test("a custom data folder stays even when it holds Seira files, and a marker that names it is refused (AC-10)", async (t) => {
  const box = sandbox(t);
  for (const file of ["bots.json", "groups.json", "seira-server.lease", LEGACY_LEASE_FILE, "config.json"]) {
    const dir = folder(path.join(box.root, `data-${file}`), { [file]: "{}" });
    assert.deepEqual(resetOf(box, { dataDir: dir }), { targets: [], unverified: [dir] }, file);
    assert.equal(targetAllowed(entry(dir, "data"), box.options), false, file);
  }
  const dir = path.join(box.root, "data-bots.json");
  const { time, ...args } = finishArgs(box);
  mark(box, [entry(dir, "data")], { now: time.now() });
  assert.equal((await finishReset(args)).reason, "invalid");
  assert.equal(existsSync(path.join(dir, "bots.json")), true);
});

test("a folder in a default place needs no Seira file, and isDefaultTarget names exactly those places", (t) => {
  const box = sandbox(t);
  folder(path.join(box.home, ".seira"), { "x.txt": "x" });
  folder(path.join(box.home, ".seira-team"));
  assert.equal(targetsOf(box).length, 1);
  assert.equal(isDefaultTarget({ path: path.join(box.home, ".seira"), kind: "data" }, box.options), true);
  assert.equal(isDefaultTarget({ path: path.join(box.home, ".seira-team"), kind: "environment" }, box.options), false);
  assert.equal(isDefaultTarget({ path: path.join(box.home, ".seira"), kind: "environment" }, box.options), false);
  assert.equal(isDefaultTarget({ path: path.join(box.home, ".seira-meet"), kind: "meet" }, box.options), false, "a default place with no folder in it");
  assert.equal(isDefaultTarget({ path: path.join(box.home, ".seira-meet"), kind: "meet", link: true }, box.options), true, "a link counts by its path");
});

test("a default place counts only when its canonical path is that place in the canonical home (AC-20)", (t) => {
  const box = sandbox(t);
  const data = folder(path.join(box.home, ".seira"));
  const alias = path.join(box.root, "alias");
  symlinkSync(box.home, alias, "dir");
  const through = resetTargets({ home: alias, appData: path.join(alias, ".config"), appName: APP, userData: path.join(alias, ".config", APP), dataDir: path.join(alias, ".seira") });
  assert.deepEqual(through.targets.map((target) => [target.path, target.canonical]), [[path.join(alias, ".seira"), realpathSync.native(data)]], "a home reached through a link");
  const elsewhere = realpathSync.native(folder(path.join(box.root, "mnt", ".seira")));
  const native = (file) => (file === data ? elsewhere : realpathSync.native(file));
  const fsApi = realFs({ realpathSync: Object.assign((file, options) => realpathSync(file, options), { native }) });
  assert.deepEqual(resetOf(box, { fsApi }), { targets: [], unverified: [data] });
  assert.equal(targetAllowed({ ...entry(data, "data"), canonical: elsewhere }, box.options), false);
  mark(box, [{ ...entry(data, "data"), canonical: elsewhere }]);
  assert.equal(readResetMarker(box.markerFile, { ...box.options, now: 1_000_000 }), null);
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
  for (const [dir, kind] of [[path.join(box.home, ".seira"), "data"], [path.join(box.appData, APP), "settings"], [path.join(box.appData, LEGACY_APP_NAME), "legacy-settings"]]) {
    assert.equal(targetAllowed({ path: folder(dir), kind }, box.options), true, dir);
  }
});

test("two default places that overlap or name the same folder are both left and listed (AC-21)", (t) => {
  const box = sandbox(t);
  const data = folder(path.join(box.home, ".seira"));
  const inner = folder(path.join(data, "inner"));
  const nested = resetTargets({ home: box.home, appData: box.home, appName: path.join(".seira", "inner"), userData: inner, dataDir: data });
  assert.deepEqual(nested, { targets: [], unverified: [data, inner] });
  const alias = path.join(box.root, "alias");
  symlinkSync(box.home, alias, "dir");
  const twice = resetTargets({ home: box.home, appData: alias, appName: ".seira", userData: path.join(alias, ".seira"), dataDir: data });
  assert.deepEqual(twice, { targets: [], unverified: [data, path.join(alias, ".seira")] });
});

test("a marker with overlapping or duplicate targets is refused (AC-21)", (t) => {
  const box = sandbox(t);
  const data = folder(path.join(box.home, ".seira"));
  const inner = folder(path.join(data, "inner"));
  const options = { home: box.home, appData: box.home, appName: path.join(".seira", "inner") };
  const read = (targets) => {
    mark(box, targets);
    return readResetMarker(box.markerFile, { ...options, now: 1_000_000 });
  };
  assert.notEqual(read([entry(data, "data")]), null);
  assert.equal(read([entry(data, "data"), entry(inner, "settings")]), null, "nested");
  assert.equal(read([entry(inner, "settings"), entry(data, "data")]), null, "nested in the other order");
  assert.equal(read([entry(data, "data"), entry(data, "data")]), null, "same folder twice");
});

test("a folder that a moved folder holds is not listed, and a link in it that points elsewhere is (AC-23)", (t) => {
  const box = sandbox(t);
  folder(path.join(box.home, ".seira"), { "bots.json": "[]" });
  const profiles = folder(path.join(box.home, ".seira-profiles"));
  const inside = folder(path.join(profiles, "abc"));
  const linked = path.join(profiles, "linked");
  symlinkSync(folder(path.join(box.root, "outside-env")), linked, "dir");
  const { targets, unverified } = resetOf(box, { environments: [inside, linked].map((dataDir) => ({ kind: "local", dataDir })) });
  assert.deepEqual(listing(targets, box), ["data:.seira", "environment:.seira-profiles"]);
  assert.deepEqual(unverified, [linked]);
});

test("on macOS and Windows the guard compares folder names without case", (t) => {
  const box = sandbox(t);
  folder(path.join(box.home, ".seira"));
  const protect = [path.join(box.home, ".SEIRA", "app")];
  assert.equal(targetsOf(box, { protect, platform: "linux" }).length, 1);
  for (const platform of ["darwin", "win32"]) assert.deepEqual(resetOf(box, { protect, platform }), { targets: [], unverified: [path.join(box.home, ".seira")] }, platform);
  const link = { path: path.join(box.home, ".SEIRA"), kind: "data", link: true };
  assert.equal(isDefaultTarget(link, { ...box.options, platform: "linux" }), false);
  assert.equal(isDefaultTarget(link, { ...box.options, platform: "darwin" }), true);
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
  assert.deepEqual(first.buttons, ["native.dialog.deleteEverything.restart", "native.dialog.deleteEverything.quit", "native.common.cancel"]);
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
  const { deps: d, log } = deps({ dialog, leave: ["/data/my-seira"] });
  assert.equal(await startDeleteEverything(d), "cancelled");
  assert.equal(dialog.calls.length, 2);
  assert.deepEqual(log, []);
});

test("every folder that stays is named with its full path before anything changes (AC-09)", async () => {
  const dialog = fakeDialog([1, 0]);
  const { deps: d, log } = deps({ dialog, leave: ["/data/my-seira", "/data/odd"] });
  assert.equal(await startDeleteEverything(d), "started");
  const second = dialog.calls[1];
  assert.equal(second.message, "native.dialog.deleteEverythingOther.title");
  assert.equal(second.detail, `native.dialog.deleteEverythingOther.leave|${JSON.stringify({ paths: "/data/my-seira\n/data/odd" })}`);
  assert.deepEqual(second.buttons, ["native.dialog.deleteEverythingOther.button", "native.common.cancel"]);
  assert.equal(second.defaultId, 1);
  assert.equal(second.cancelId, 1);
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

test("each relaunch carries a new one-time token, and the marker gets only its hash (AC-31)", async () => {
  const runs = [];
  for (let run = 0; run < 2; run += 1) {
    const { deps: d } = deps({ dialog: fakeDialog([0]), writeMarker: ({ tokenHash }) => runs.push({ tokenHash }), relaunch: (_after, token) => Object.assign(runs.at(-1), { token }) });
    await startDeleteEverything(d);
  }
  for (const { token, tokenHash } of runs) {
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(createHash("sha256").update(token).digest("hex"), tokenHash);
  }
  assert.notEqual(runs[0].token, runs[1].token);
});

test("a sign-out that fails or hangs does not stop the reset", async () => {
  const dialog = fakeDialog([0]);
  const { deps: d, log } = deps({ dialog, timeoutMs: 20, signOut: [async () => { throw new Error("offline"); }, () => new Promise(() => {})] });
  assert.equal(await startDeleteEverything(d), "started");
  assert.deepEqual(log, ["login", "marker:start", "relaunch:start", "quit"]);
});

test("a marker survives a round trip, keeps the order of the folders and never holds the token", (t) => {
  const box = sandbox(t);
  everything(box);
  const targets = targetsOf(box);
  mark(box, targets, { after: "quit", now: 5_000 });
  assert.deepEqual(readResetMarker(box.markerFile, { ...box.options, now: 5_000 + 60_000 }), { targets, after: "quit", tokenHash: TOKEN.tokenHash });
  assert.equal(readFileSync(box.markerFile, "utf8").includes(TOKEN.token), false);
  assert.throws(() => writeResetMarker(box.markerFile, { targets, after: "quit" }), /token hash/);
});

test("a marker that is old, from another version, odd or missing is not used", (t) => {
  const box = sandbox(t);
  everything(box);
  const targets = targetsOf(box);
  const read = (now = 1_000) => readResetMarker(box.markerFile, { ...box.options, now });
  assert.equal(read(), null, "missing");

  mark(box, targets, { now: 1_000 });
  assert.notEqual(read(1_000 + 10 * 60 * 1000), null, "ten minutes is still fresh");
  assert.equal(read(1_000 + 10 * 60 * 1000 + 1), null, "too old");
  assert.equal(read(999), null, "from the future");

  const write = (patch) => writeFileSync(box.markerFile, JSON.stringify({ version: 3, createdAt: 1_000, after: "start", tokenHash: TOKEN.tokenHash, targets, ...patch }));
  for (const [patch, why] of [
    [{ version: 2 }, "an earlier version"],
    [{ tokenHash: undefined }, "no token hash"],
    [{ tokenHash: "abc" }, "an odd token hash"],
    [{ after: "explode" }, "bad after"],
    [{ targets: [] }, "no targets"],
    [{ targets: [...targets, entry(box.home, "data")] }, "one bad target spoils the marker"],
    [{ targets: [entry(path.join(box.home, "Documents"), "data")] }, "Documents"],
    [{ targets: targets.map((target) => ({ ...target, dev: Number(target.dev) })) }, "a number for the device"],
  ]) {
    write(patch);
    assert.equal(read(), null, why);
  }
  write({});
  assert.notEqual(read(), null, "the plain marker reads");
  writeFileSync(box.markerFile, "not json");
  assert.equal(read(), null, "garbage");
});

/** Every path under a folder with its content, to prove a folder did not change. */
function snapshot(dir) {
  const out = {};
  const walk = (current) => {
    for (const item of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, item.name);
      out[path.relative(dir, full)] = item.isDirectory() ? "dir" : readFileSync(full, "utf8");
      if (item.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

function finishArgs(box, extra = {}) {
  const time = clock();
  return { argv: ["app", finishResetArg(TOKEN.token)], packaged: true, markerFile: box.markerFile, ...box.options, now: time.now, sleep: time.sleep, ...extra, time };
}

function fixture(t, prefix) {
  const box = sandbox(t, prefix);
  everything(box);
  const { time, ...args } = finishArgs(box);
  const targets = targetsOf(box);
  mark(box, targets, { now: time.now() });
  return { box, time, args, targets };
}

test("the finish flag without a token, or no flag, does nothing", async (t) => {
  const { box, args } = fixture(t);
  const before = snapshot(box.root);
  for (const argv of [["app", FINISH_RESET_FLAG], ["app", `${FINISH_RESET_FLAG}=`], ["app"]]) assert.equal(await finishReset({ ...args, argv }), null, argv.join(" "));
  assert.deepEqual(snapshot(box.root), before);
});

test("an app that is not packaged ignores the finish token and keeps the marker (AC-30)", async (t) => {
  const { box, args } = fixture(t);
  const before = snapshot(box.root);
  for (const packaged of [false, undefined]) assert.equal(await finishReset({ ...args, packaged }), null);
  assert.deepEqual(snapshot(box.root), before);
});

test("a wrong token, a linked marker, or a marker of another user or open to others moves nothing (AC-31)", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  const targets = targetsOf(box);
  const kept = path.join(box.root, "kept.json");
  const cases = {
    "a wrong token": () => ({ argv: ["app", finishResetArg(createResetToken().token)] }),
    "a token that is not hex": () => ({ argv: ["app", finishResetArg("zz")] }),
    "a marker that is a link": () => {
      renameSync(box.markerFile, kept);
      symlinkSync(kept, box.markerFile);
      return {};
    },
    "a marker of another user": () => ({ uid: process.getuid() + 1 }),
    "a marker that others can write": () => {
      chmodSync(box.markerFile, 0o666);
      return {};
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    rmSync(box.markerFile, { force: true });
    rmSync(kept, { force: true });
    mark(box, targets, { now: time.now() });
    const patch = change();
    const before = snapshot(box.root);
    assert.equal((await finishReset({ ...args, ...patch })).reason, "invalid", name);
    assert.deepEqual(snapshot(box.root), before, name);
  }
  rmSync(kept, { force: true });
  rmSync(box.markerFile, { force: true });
  mark(box, targets, { now: time.now() });
  const outcome = await finishReset({ ...args, uid: process.getuid() + 1, platform: "win32" });
  assert.equal(outcome.moved.length, targets.length, "Windows has no owner or mode bits to check");
});

test("a token with a marker that is not valid starts as usual and says that nothing moved (AC-12, AC-32)", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box);
  const attempts = [
    { targets: targetsOf(box), now: time.now() - 11 * 60 * 1000 },
    { targets: [entry(box.home, "data")], now: time.now() },
    { targets: [entry(path.join(box.home, "Documents", "Seira"), "data")], now: time.now() },
  ];
  for (const attempt of attempts) {
    mark(box, attempt.targets, { now: attempt.now });
    const before = snapshot(box.root);
    const outcome = await finishReset(args);
    assert.deepEqual(outcome, { after: "start", reason: "invalid", moved: [], unlinked: [], failed: [] });
    assert.equal(resetOutcome(), outcome);
    assert.deepEqual(snapshot(box.root), before);
  }
  const dialog = resultDialog();
  await completeReset({ outcome: resetOutcome(), trashItem: async () => {}, dialog, t: fakeT });
  assert.equal(dialog.calls[0].detail, "native.dialog.deleteEverythingFailed.nothing");
  rmSync(box.markerFile);
  assert.equal(await finishReset(args), null, "a token whose marker is gone, as after a later restart with the same arguments, changes nothing and says nothing");
});

test("a valid marker moves every target aside before anything else runs and is claimed", async (t) => {
  const { box, args } = fixture(t);
  const targets = targetsOf(box);
  const outcome = await finishReset(args);
  assert.equal(outcome.after, "start");
  assert.deepEqual(outcome.failed, []);
  assert.equal(outcome.moved.length, targets.length);
  assert.equal(existsSync(box.markerFile), false, "the marker is claimed");
  for (const target of targets) assert.equal(existsSync(target.path), false, target.path);
  for (const [index, moved] of outcome.moved.entries()) {
    assert.equal(path.dirname(moved.aside), path.dirname(moved.path));
    assert.match(path.basename(moved.aside), /^\.deleted-/);
    assert.deepEqual([moved.dev, moved.ino], [targets[index].dev, targets[index].ino]);
  }
  assert.equal(readFileSync(path.join(box.home, "Documents", "Seira", "work.txt"), "utf8"), "bot output");
  assert.equal(readFileSync(path.join(box.home, ".seira-work", "work.txt"), "utf8"), "bot output");
  assert.equal(resetOutcome(), outcome);
  assert.equal(await finishReset(args), null, "a second process finds no marker");
});

test("a link is removed, the folder it points to stays, and the result dialog names that folder (AC-11, AC-33)", async (t) => {
  const box = sandbox(t);
  const real = folder(path.join(box.root, "real-data"), { "config.json": "{}", "mine.txt": "mine" });
  const link = path.join(box.home, ".seira");
  symlinkSync(path.relative(box.home, real), link, "dir");
  const { time, ...args } = finishArgs(box);
  const targets = targetsOf(box);
  assert.equal(targets[0].link, true);
  mark(box, targets, { after: "quit", now: time.now() });
  const outcome = await finishReset(args);
  assert.deepEqual(outcome.unlinked, [{ path: link, target: real }]);
  assert.deepEqual(outcome.moved, []);
  assert.throws(() => lstatSync(link));
  assert.equal(readFileSync(path.join(real, "mine.txt"), "utf8"), "mine");
  const dialog = resultDialog();
  const status = await completeReset({ outcome, trashItem: async () => {}, dialog, t: fakeT });
  assert.equal(dialog.calls[0].detail, `native.dialog.deleteEverythingFailed.linked|${paths([`${link} → ${real}`])}`);
  assert.deepEqual(status.unlinked, outcome.unlinked);
});

test("a data folder that an earlier server still holds is not touched after the wait", async (t) => {
  const box = sandbox(t);
  everything(box);
  const { time, ...args } = finishArgs(box, { leaseHeld: () => true });
  mark(box, targetsOf(box), { now: time.now() });
  const before = snapshot(box.root);
  delete before[path.relative(box.root, box.markerFile)];
  const outcome = await finishReset(args);
  assert.equal(outcome.reason, "busy");
  assert.deepEqual(outcome.moved, []);
  assert.deepEqual(snapshot(box.root), before);
  assert.ok(time.state.at - 1_000_000 >= 20_000, "it waited the full time");
});

test("a server that lets go during the wait does not stop the reset", async (t) => {
  const { args } = fixture(t);
  let polls = 0;
  const outcome = await finishReset({ ...args, leaseHeld: () => ++polls < 6 });
  assert.equal(outcome.reason, undefined);
  assert.ok(outcome.moved.length > 0);
});

test("a folder that cannot be moved is reported and the others still move", async (t) => {
  const { box, args, targets } = fixture(t);
  const victim = path.join(box.appData, APP);
  const fsApi = realFs({ renameSync: (from, to) => (from === victim ? (() => { throw busy(); })() : renameSync(from, to)) });
  const outcome = await finishReset({ ...args, fsApi });
  assert.deepEqual(outcome.failed, [{ path: victim, code: "EBUSY" }]);
  assert.equal(outcome.moved.length, targets.length - 1);
});

test("a folder that is busy for a moment is moved after a retry", async (t) => {
  const { box, time, args } = fixture(t);
  const targets = targetsOf(box);
  let refusals = 0;
  const fsApi = realFs({ renameSync: (from, to) => {
    if (from === path.join(box.appData, APP) && refusals < 2) {
      refusals += 1;
      throw busy();
    }
    return renameSync(from, to);
  } });
  const before = time.state.slept.length;
  const outcome = await finishReset({ ...args, fsApi });
  assert.deepEqual(outcome.failed, []);
  assert.equal(outcome.moved.length, targets.length);
  assert.equal(refusals, 2);
  assert.equal(time.state.slept.length - before, 2);
});

test("a folder that stays blocked is reported with its code after the deadline", async (t) => {
  const { box, time, args } = fixture(t);
  const start = time.now();
  const fsApi = realFs({ renameSync: (from, to) => (from === path.join(box.appData, APP) ? (() => { throw busy("EPERM"); })() : renameSync(from, to)) });
  const outcome = await finishReset({ ...args, fsApi });
  assert.deepEqual(outcome.failed, [{ path: path.join(box.appData, APP), code: "EPERM" }]);
  assert.ok(time.now() - start >= 15_000);
});

test("another rename error fails at once without a retry", async (t) => {
  const { box, time, args } = fixture(t);
  let calls = 0;
  const fsApi = realFs({ renameSync: (from, to) => {
    if (from === path.join(box.appData, APP)) {
      calls += 1;
      throw busy("EXDEV");
    }
    return renameSync(from, to);
  } });
  const before = time.state.slept.length;
  const outcome = await finishReset({ ...args, fsApi });
  assert.deepEqual(outcome.failed, [{ path: path.join(box.appData, APP), code: "EXDEV" }]);
  assert.equal(calls, 1);
  assert.equal(time.state.slept.length, before);
});

test("a folder whose identity changes between two rename attempts is not moved (AC-28)", async (t) => {
  const { box, args } = fixture(t);
  const victim = path.join(box.appData, APP);
  let calls = 0;
  const fsApi = realFs({ renameSync: (from, to) => {
    if (from !== victim) return renameSync(from, to);
    calls += 1;
    renameSync(victim, path.join(box.root, "first"));
    folder(victim, { "new.txt": "new" });
    throw busy();
  } });
  const outcome = await finishReset({ ...args, fsApi });
  assert.deepEqual(outcome.failed, [{ path: victim, code: "CHANGED" }]);
  assert.equal(calls, 1, "no second rename");
  assert.equal(readFileSync(path.join(victim, "new.txt"), "utf8"), "new");
});

test("a set-aside name that appears between two attempts is not used (AC-28)", async (t) => {
  const { box, args } = fixture(t);
  const victim = path.join(box.appData, APP);
  const taken = [];
  const fsApi = realFs({ renameSync: (from, to) => {
    if (from !== victim || taken.length > 0) return renameSync(from, to);
    mkdirSync(to);
    taken.push(to);
    throw busy();
  } });
  const outcome = await finishReset({ ...args, fsApi });
  const moved = outcome.moved.find((entry) => entry.path === victim);
  assert.notEqual(moved.aside, taken[0]);
  assert.deepEqual(readdirSync(taken[0]), [], "the folder that took the name is left as it was");
  assert.equal(existsSync(path.join(moved.aside, "credentials.bin")), true);
});

test("a folder that another one replaces during the rename is renamed back, or named, and reported (AC-28)", async (t) => {
  for (const blocked of [false, true]) {
    const { box, args } = fixture(t);
    const victim = path.join(box.appData, APP);
    const original = path.join(box.root, "original");
    const fsApi = realFs({ renameSync: (from, to) => {
      if (from !== victim || existsSync(original)) return renameSync(from, to);
      renameSync(victim, original);
      folder(victim, { "other.txt": "other" });
      renameSync(from, to);
      if (blocked) folder(victim, { "third.txt": "third" });
    } });
    const outcome = await finishReset({ ...args, fsApi });
    assert.equal(existsSync(path.join(original, "credentials.bin")), true);
    if (!blocked) {
      assert.deepEqual(outcome.failed, [{ path: victim, code: "CHANGED" }]);
      assert.equal(readFileSync(path.join(victim, "other.txt"), "utf8"), "other", "the other folder is back under its own name");
      continue;
    }
    const [failure] = outcome.failed;
    assert.deepEqual([failure.path, failure.code], [victim, "CHANGED"]);
    assert.equal(readFileSync(path.join(failure.aside, "other.txt"), "utf8"), "other");
    const dialog = resultDialog();
    const status = await completeReset({ outcome, trashItem: async () => {}, dialog, t: fakeT });
    assert.deepEqual(status.notMoved, []);
    assert.deepEqual(status.keptAside, [{ path: victim, aside: failure.aside }]);
    assert.equal(dialog.calls[0].detail, `native.dialog.deleteEverythingFailed.notTrashed|${paths([failure.aside])}`);
  }
});

test("a folder on another file system than its parent, or with one inside it, is not moved (AC-27)", async (t) => {
  for (const where of ["parent", "inside"]) {
    const { box, args, targets } = fixture(t);
    const data = path.join(box.home, ".seira");
    const mount = folder(path.join(data, "bots", "mnt"));
    symlinkSync(box.root, path.join(data, "outside"), "dir");
    const other = where === "parent" ? realpathSync.native(box.home) : mount;
    const fsApi = realFs({ lstatSync: (file, options) => {
      const stat = lstatSync(file, options);
      return file === other && options?.bigint ? statWith(stat, { dev: stat.dev + 1n }) : stat;
    } });
    const outcome = await finishReset({ ...args, fsApi });
    const refused = targets.filter((target) => (where === "parent" ? path.dirname(target.path) === box.home : target.path === data));
    assert.ok(refused.length > 1 || where === "inside", "the home folder holds more than one target");
    assert.deepEqual(outcome.failed, refused.map((target) => ({ path: target.path, code: "MOUNT" })), where);
    assert.equal(existsSync(path.join(data, "bots.json")), true, where);
    assert.equal(outcome.moved.length, targets.length - refused.length, where);
    assert.ok(outcome.moved.length > 0, where);
  }
});

test("a folder whose identity changed after the marker was written is not moved (AC-19)", async (t) => {
  const { box, args, targets } = fixture(t);
  const victim = path.join(box.home, ".seira");
  renameSync(victim, path.join(box.root, "earlier"));
  folder(victim, { "bots.json": "[]", "new.txt": "new" });
  const outcome = await finishReset(args);
  assert.deepEqual(outcome.failed, [{ path: victim, code: "CHANGED" }]);
  assert.equal(readFileSync(path.join(victim, "new.txt"), "utf8"), "new");
  assert.equal(outcome.moved.length, targets.length - 1);
});

test("a folder that became a link is not moved and its target stays (AC-19)", async (t) => {
  const { box, args } = fixture(t);
  const victim = path.join(box.appData, APP);
  const outside = folder(path.join(box.root, "outside"), { "mine.txt": "mine" });
  rmSync(victim, { recursive: true });
  symlinkSync(outside, victim, "dir");
  const outcome = await finishReset(args);
  assert.deepEqual(outcome.failed, [{ path: victim, code: "CHANGED" }]);
  assert.equal(readFileSync(path.join(outside, "mine.txt"), "utf8"), "mine");
  assert.equal(lstatSync(victim).isSymbolicLink(), true);
});

test("a folder whose parent became a link after the marker was read is not moved (AC-19)", async (t) => {
  const { box, args } = fixture(t);
  const moved = path.join(box.root, "elsewhere-config");
  let swapped = false;
  const leaseHeld = () => {
    if (!swapped) {
      swapped = true;
      renameSync(box.appData, moved);
      symlinkSync(moved, box.appData, "dir");
    }
    return false;
  };
  const outcome = await finishReset({ ...args, leaseHeld });
  assert.deepEqual(outcome.failed, [{ path: path.join(box.appData, APP), code: "CHANGED" }, { path: path.join(box.appData, LEGACY_APP_NAME), code: "CHANGED" }]);
  assert.equal(existsSync(path.join(moved, APP, "credentials.bin")), true);
});

test("a folder that vanished before the move is skipped without a failure", async (t) => {
  const { box, args } = fixture(t);
  const meet = path.join(box.home, ".seira-meet");
  rmSync(meet, { recursive: true });
  const outcome = await finishReset(args);
  assert.deepEqual(outcome.failed, []);
  assert.equal(outcome.moved.some((moved) => moved.path === meet), false);
});

test("the guard also checks the real path and refuses a folder that holds the app itself", (t) => {
  const box = sandbox(t);
  const data = folder(path.join(box.home, ".seira"));
  const app = folder(path.join(data, "app"));
  const target = entry(data, "data");
  assert.equal(targetAllowed(target, box.options), true);
  assert.equal(targetAllowed(target, { ...box.options, protect: [app] }), false);
  assert.equal(targetAllowed(target, { ...box.options, protect: [path.join(box.root, "other")] }), true);
  assert.deepEqual(resetOf(box, { protect: [app] }), { targets: [], unverified: [data] });
  assert.equal(targetAllowed({ ...target, canonical: box.home }, box.options), false, "the recorded real path is the home folder");
  assert.equal(targetAllowed({ ...target, canonical: path.join(box.home, "Documents") }, box.options), false, "the recorded real path is Documents");
});

test("the Trash gets each moved folder, and a refusal keeps the folder under its new name (AC-22)", async (t) => {
  const { args } = fixture(t);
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

test("a set-aside folder that is not the folder that was moved is not sent to the Trash (AC-29)", async (t) => {
  const { box, args } = fixture(t);
  const outcome = await finishReset(args);
  const [replaced, gone, linked] = outcome.moved;
  renameSync(replaced.aside, path.join(box.root, "was"));
  folder(replaced.aside);
  renameSync(gone.aside, path.join(box.root, "gone"));
  renameSync(linked.aside, path.join(box.root, "linked"));
  symlinkSync(path.join(box.root, "linked"), linked.aside, "dir");
  const trashed = [];
  const lines = [];
  const result = await trashMoved(outcome, { trashItem: async (folderPath) => { trashed.push(folderPath); }, log: (line) => lines.push(line) });
  assert.deepEqual(result.keptAside.map((entry) => entry.aside), [replaced.aside, gone.aside, linked.aside]);
  assert.deepEqual(trashed, outcome.moved.slice(3).map((entry) => entry.aside));
  assert.deepEqual(lines.map((line) => /\(([^)]+)\)/.exec(line)[1]), ["another folder", "missing", "link"]);
});

const source = readFileSync(new URL("./delete-everything.mjs", import.meta.url), "utf8");
test("the reset never deletes a folder permanently", () => {
  assert.doesNotMatch(source, /\brmSync\b|\brmdirSync\b\([^)]*recursive/);
});

test("after the reset the earlier settings folder is not copied back", async (t) => {
  const { box, args } = fixture(t);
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
const asideFs = { lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true, dev: 1n, ino: 2n, uid: 0, mode: 0o40755 }), readdirSync: () => [] };
const moved = (name) => ({ path: `/${name}`, aside: `/.deleted-${name}`, kind: "data", dev: "1", ino: "2" });

test("a finished reset with nothing left shows no dialog (AC-24)", async () => {
  const dialog = resultDialog();
  const outcome = { after: "start", moved: [moved("a")], unlinked: [], failed: [] };
  const status = await completeReset({ outcome, trashItem: async () => {}, dialog, t: fakeT, fsApi: asideFs });
  assert.equal(dialog.calls.length, 0);
  assert.deepEqual(status, { after: "start", trashed: ["/.deleted-a"], keptAside: [], notMoved: [], unlinked: [], reason: null });
});

for (const after of ["start", "quit"]) {
  test(`the result dialog after "${after}" names each cause and lists the folders that remain (AC-24)`, async () => {
    const dialog = resultDialog();
    const outcome = { after, moved: [moved("a"), moved("b")], unlinked: [], failed: [{ path: "/c", code: "EBUSY" }, { path: "/d", code: "CHANGED" }] };
    const status = await completeReset({ outcome, trashItem: async (folderPath) => { if (folderPath === "/.deleted-b") throw new Error("no trash"); }, dialog, t: fakeT, fsApi: asideFs });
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
  const outcome = { after: "start", moved: [moved("a")], unlinked: [], failed: [] };
  await completeReset({ outcome, trashItem: async () => { throw new Error("no"); }, dialog, t: fakeT, fsApi: asideFs });
  assert.doesNotMatch(dialog.calls[0].detail, /running/);
  assert.match(dialog.calls[0].detail, /notTrashed/);
});

const escapeMount = (point) => point.replace(/[\\ \t\n]/g, (char) => `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`);
const mountTable = (...points) => ["/", ...points].map((point, index) => `${20 + index} 1 8:1 / ${escapeMount(point)} rw,relatime shared:1 - ext4 /dev/sda1 rw`).join("\n") + "\n";
const withMountTable = (text) => realFs({ readFileSync: (file, options) => (file === "/proc/self/mountinfo" ? text : readFileSync(file, options)) });

test("AC-35: a mount point in the Linux mount table at or in a folder on the same device stops its move", async (t) => {
  for (const where of ["at", "inside"]) {
    const { box, args, targets } = fixture(t, "seira reset\\");
    const data = path.join(box.home, ".seira");
    const point = where === "at" ? realpathSync.native(data) : path.join(realpathSync.native(data), "bots");
    assert.match(point, / /, "the escapes in the table must be decoded to match");
    const outcome = await finishReset({ ...args, platform: "linux", fsApi: withMountTable(mountTable(point)) });
    assert.deepEqual(outcome.failed, [{ path: data, code: "MOUNT" }], where);
    assert.equal(existsSync(path.join(data, "bots.json")), true, where);
    assert.equal(outcome.moved.length, targets.length - 1, where);
  }
});

test("AC-35: an unreadable or unknown Linux mount table moves nothing, and macOS and Windows do not read it", async (t) => {
  const broken = {
    unreadable: { mounts: () => { throw Object.assign(new Error("no table"), { code: "EACCES" }); } },
    empty: { mounts: () => [] },
    garbled: { fsApi: withMountTable("garbage\n") },
    "no mount point": { fsApi: withMountTable("20 1 8:1 / rw - ext4 /dev/sda1 rw\n") },
  };
  for (const [name, extra] of Object.entries(broken)) {
    const { box, args, targets } = fixture(t);
    const outcome = await finishReset({ ...args, platform: "linux", ...extra });
    assert.deepEqual(outcome.failed, targets.map((target) => ({ path: target.path, code: "MOUNT" })), name);
    assert.deepEqual(outcome.moved, [], name);
    assert.equal(existsSync(path.join(box.home, ".seira", "bots.json")), true, name);
  }
  for (const platform of ["darwin", "win32"]) {
    const { args, targets } = fixture(t);
    const outcome = await finishReset({ ...args, platform, mounts: () => { throw new Error("read"); } });
    assert.equal(outcome.moved.length, targets.length, platform);
  }
});

test("AC-35: the mount check runs at each move attempt and sees a mount that appears during a retry", async (t) => {
  for (const change of ["table", "device"]) {
    const { box, args, targets } = fixture(t);
    const victim = path.join(box.appData, APP);
    const inner = folder(path.join(victim, "inner"));
    const points = ["/"];
    let blocked = false;
    let reads = 0;
    const fsApi = realFs({
      renameSync: (from, to) => {
        if (from !== victim || blocked) return renameSync(from, to);
        blocked = true;
        if (change === "table") points.push(inner);
        throw busy();
      },
      lstatSync: (file, options) => {
        const stat = lstatSync(file, options);
        return change === "device" && blocked && file === inner && options?.bigint ? statWith(stat, { dev: stat.dev + 1n }) : stat;
      },
    });
    const outcome = await finishReset({ ...args, platform: "linux", fsApi, mounts: () => { reads += 1; return points; } });
    assert.deepEqual(outcome.failed, [{ path: victim, code: "MOUNT" }], change);
    assert.equal(existsSync(path.join(victim, "credentials.bin")), true, change);
    assert.equal(outcome.moved.length, targets.length - 1, change);
    assert.equal(reads, targets.length + 1, `${change}: one read of the table per attempt`);
  }
});

test("AC-35: a Windows volume mount point, listed as a link but a folder on another volume, stops the move", async (t) => {
  const { box, args, targets } = fixture(t);
  const data = path.join(box.home, ".seira");
  const volume = folder(path.join(data, "volume"));
  const asLink = (name) => ({ name, isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true });
  const fsApi = realFs({
    readdirSync: (dir, options) => readdirSync(dir, options).map((item) => (dir === data && item.name === "volume" ? asLink(item.name) : item)),
    lstatSync: (file, options) => {
      const stat = lstatSync(file, options);
      return file === volume && options?.bigint ? statWith(stat, { dev: stat.dev + 1n }) : stat;
    },
  });
  const outcome = await finishReset({ ...args, platform: "win32", fsApi });
  assert.deepEqual(outcome.failed, [{ path: data, code: "MOUNT" }]);
  assert.equal(existsSync(path.join(data, "bots.json")), true);
  assert.equal(outcome.moved.length, targets.length - 1);
});

function setAside(t) {
  const box = sandbox(t);
  const aside = folder(path.join(box.home, ".deleted-abc-seira"), { "bots.json": "[]" });
  const inner = folder(path.join(aside, "inner"));
  const stat = lstatSync(aside, { bigint: true });
  const outcome = { after: "start", moved: [{ path: path.join(box.home, ".seira"), aside, kind: "data", dev: String(stat.dev), ino: String(stat.ino) }], unlinked: [], failed: [] };
  return { box, aside, inner, outcome, home: realpathSync.native(box.home) };
}

const OWNER = 4242;

/** The real folders, with the owner and mode that the path check reads replaced: OWNER and closed to others, unless patched. */
function chainFs(patch = {}, { onChainStat = () => {}, ...base } = {}) {
  return realFs({ ...base, lstatSync: (file, options) => {
    if (!options?.bigint) onChainStat(file);
    const stat = lstatSync(file, options);
    return options?.bigint ? stat : statWith(stat, { uid: OWNER, mode: stat.mode & ~0o022, ...patch[file] });
  } });
}

async function trashWith(outcome, options) {
  const calls = [];
  const lines = [];
  const result = await trashMoved(outcome, { trashItem: async (folderPath) => { calls.push(folderPath); }, log: (line) => lines.push(line), uid: OWNER, platform: "linux", ...options });
  return { ...result, calls, lines };
}

test("AC-35: a mount in a set-aside folder keeps it out of the Trash", async (t) => {
  for (const kind of ["table", "device"]) {
    const { aside, inner, outcome } = setAside(t);
    const fsApi = chainFs();
    const shifted = { ...fsApi, lstatSync: (file, options) => {
      const stat = fsApi.lstatSync(file, options);
      return file === inner && options?.bigint ? statWith(stat, { dev: stat.dev + 1n }) : stat;
    } };
    const result = await trashWith(outcome, kind === "table" ? { fsApi, mounts: () => ["/", inner] } : { fsApi: shifted, mounts: () => ["/"] });
    assert.deepEqual(result.calls, [], kind);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], kind);
    assert.match(result.lines[0], /MOUNT/, kind);
  }
  const { aside, outcome } = setAside(t);
  assert.deepEqual((await trashWith(outcome, { fsApi: chainFs(), mounts: () => ["/"] })).calls, [aside], "the same folder without a mount goes to the Trash");
});

test("AC-36: a folder on the path that others can write keeps the set-aside folder out of the Trash", async (t) => {
  for (const mode of [0o40775, 0o40757, 0o40777]) {
    for (const which of ["parent", "higher"]) {
      const { box, aside, outcome, home } = setAside(t);
      const dir = which === "parent" ? home : realpathSync.native(box.root);
      const result = await trashWith(outcome, { fsApi: chainFs({ [dir]: { mode } }) });
      const name = `${which} ${mode.toString(8)}`;
      assert.deepEqual(result.calls, [], name);
      assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], name);
      assert.equal(existsSync(path.join(aside, "bots.json")), true, name);
    }
  }
  const { aside, outcome } = setAside(t);
  assert.deepEqual((await trashWith(outcome, { fsApi: chainFs() })).calls, [aside], "the same folder on a closed path goes to the Trash");
});

test("AC-36: a folder on the path that another account owns keeps the set-aside folder out of the Trash; the system account does not", async (t) => {
  for (const [owner, trashed] of [[OWNER + 1, false], [0, true], [OWNER, true]]) {
    const { box, aside, outcome } = setAside(t);
    const result = await trashWith(outcome, { fsApi: chainFs({ [realpathSync.native(box.root)]: { uid: owner } }) });
    assert.deepEqual(result.calls, trashed ? [aside] : [], `owner ${owner}`);
  }
});

test("AC-36: a sticky folder that others can write is safe only when the next folder below it is the person's or the system's", async (t) => {
  for (const [owner, trashed] of [[OWNER, true], [0, true], [OWNER + 1, false]]) {
    const { aside, outcome, home } = setAside(t);
    const result = await trashWith(outcome, { fsApi: chainFs({ [home]: { uid: 0, mode: 0o41777 }, [aside]: { uid: owner } }) });
    assert.deepEqual(result.calls, trashed ? [aside] : [], `set-aside folder owner ${owner}`);
  }
});

test("AC-36: the Trash gets the canonical path when the home is reached through a link", async (t) => {
  const { box, aside, outcome } = setAside(t);
  const alias = path.join(box.root, "alias");
  symlinkSync(box.home, alias, "dir");
  const through = { ...outcome, moved: outcome.moved.map((entry) => ({ ...entry, path: path.join(alias, ".seira"), aside: path.join(alias, path.basename(entry.aside)) })) };
  const result = await trashWith(through, { fsApi: chainFs() });
  assert.deepEqual(result.calls, [realpathSync.native(aside)]);
  assert.deepEqual(result.trashed, [realpathSync.native(aside)]);
  assert.notEqual(through.moved[0].aside, result.calls[0]);
});

const USER_SID = "S-1-5-21-1-2-3-1001";
const FULL = 0x1f01ff;

function aclReader(change = () => {}) {
  const calls = [];
  const read = async (dirs) => {
    calls.push(dirs);
    const listed = dirs.map(() => ({ owner: USER_SID, rules: [{ sid: "S-1-5-18", allow: true, rights: FULL, inheritOnly: false }, { sid: USER_SID, allow: true, rights: FULL, inheritOnly: false }] }));
    change(listed, dirs);
    return { user: USER_SID, dirs: listed };
  };
  return { calls, read };
}

test("AC-36: on Windows the owner and access rules of each folder on the path decide, from one read for every folder", async (t) => {
  const deleteChild = { sid: "S-1-5-32-545", allow: true, rights: 0x40, inheritOnly: false };
  const at = (target, apply) => (listed, dirs) => apply(listed[dirs.indexOf(target)]);
  const cases = [
    ["only trusted accounts", () => () => {}, true],
    ["FILE_DELETE_CHILD for Users on the parent", ({ home }) => at(home, (dir) => dir.rules.push(deleteChild)), false],
    ["the same rule only for the folders below", ({ home }) => at(home, (dir) => dir.rules.push({ ...deleteChild, inheritOnly: true })), true],
    ["a Deny rule", ({ home }) => at(home, (dir) => dir.rules.push({ ...deleteChild, allow: false })), true],
    ["GENERIC_WRITE for Everyone on the root", () => at("/", (dir) => dir.rules.push({ sid: "S-1-1-0", allow: true, rights: 0x40000000, inheritOnly: false })), false],
    ["DELETE for Everyone on the set-aside folder", ({ aside }) => at(aside, (dir) => dir.rules.push({ sid: "S-1-1-0", allow: true, rights: 0x10000, inheritOnly: false })), false],
    ["an owner that is not trusted", ({ home }) => at(home, (dir) => { dir.owner = "S-1-5-32-545"; }), false],
    ["the system accounts as owners", () => (listed) => listed.forEach((dir, index) => { dir.owner = ["S-1-5-18", "S-1-5-32-544", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"][index % 3]; }), true],
    ["one rule written as an object", () => (listed) => listed.forEach((dir) => { dir.rules = dir.rules[0]; }), true],
    ["a rule without its rights", ({ home }) => at(home, (dir) => { delete dir.rules[0].rights; }), false],
    ["a folder missing from the answer", () => (listed) => { listed.pop(); }, false],
  ];
  for (const [name, make, trashed] of cases) {
    const fixtureAside = setAside(t);
    const reader = aclReader(make(fixtureAside));
    const result = await trashWith(fixtureAside.outcome, { platform: "win32", readAcl: reader.read });
    assert.deepEqual(result.calls, trashed ? [fixtureAside.aside] : [], name);
    assert.equal(reader.calls.length, 1, name);
    assert.deepEqual(reader.calls[0], [fixtureAside.home, ...chainAbove(fixtureAside.home), fixtureAside.aside], name);
  }
  for (const failure of [async () => { throw new Error("powershell failed"); }, async () => "not an answer", async () => ({ user: USER_SID })]) {
    const { aside, outcome } = setAside(t);
    const result = await trashWith(outcome, { platform: "win32", readAcl: failure });
    assert.deepEqual(result.calls, []);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }]);
  }
  const { box, outcome } = setAside(t);
  const second = folder(path.join(box.appData, ".deleted-abc-Seira"));
  const stat = lstatSync(second, { bigint: true });
  const two = { ...outcome, moved: [...outcome.moved, { path: path.join(box.appData, APP), aside: second, kind: "settings", dev: String(stat.dev), ino: String(stat.ino) }] };
  const reader = aclReader();
  const result = await trashWith(two, { platform: "win32", readAcl: reader.read });
  assert.equal(result.calls.length, 2);
  assert.equal(reader.calls.length, 1, "one read for every folder");
});

function chainAbove(dir) {
  const list = [];
  for (let current = path.dirname(dir); ; current = path.dirname(current)) {
    list.push(current);
    if (path.dirname(current) === current) return list;
  }
}

test("AC-36: the identity check runs after the path and mount checks, right before the Trash", async (t) => {
  for (const during of ["path", "mount"]) {
    const { box, aside, outcome, home } = setAside(t);
    const first = path.join(box.root, "first");
    let swapped = false;
    const swap = () => {
      if (swapped) return;
      swapped = true;
      renameSync(aside, first);
      folder(aside, { "other.txt": "other" });
    };
    const fsApi = chainFs({}, during === "path"
      ? { onChainStat: (file) => { if (file === home) swap(); } }
      : { readdirSync: (dir, options) => { if (dir === aside) swap(); return readdirSync(dir, options); } });
    const result = await trashWith(outcome, { fsApi, mounts: () => ["/"] });
    assert.equal(swapped, true, during);
    assert.deepEqual(result.calls, [], during);
    assert.deepEqual(result.keptAside, [{ path: outcome.moved[0].path, aside }], during);
    assert.match(result.lines.at(-1), /another folder/, during);
    assert.equal(existsSync(path.join(first, "bots.json")), true, during);
    assert.equal(existsSync(path.join(aside, "other.txt")), true, during);
  }
});

test("AC-37: the marker is read through the checked descriptor, and a marker replaced before the open moves nothing", async (t) => {
  const { box, args } = fixture(t);
  const before = snapshot(box.root);
  const copy = path.join(box.root, "copy.json");
  const closed = [];
  const fsApi = realFs({
    openSync: (file, flags, mode) => {
      if (file === box.markerFile) {
        writeFileSync(copy, readFileSync(file), { mode: 0o600 });
        renameSync(copy, file);
      }
      return fs.openSync(file, flags, mode);
    },
    closeSync: (fd) => {
      closed.push(fd);
      return fs.closeSync(fd);
    },
  });
  const outcome = await finishReset({ ...args, fsApi });
  assert.equal(outcome.reason, "invalid");
  assert.deepEqual(outcome.moved, []);
  assert.equal(closed.length, 1, "the descriptor is closed");
  assert.deepEqual(snapshot(box.root), before);

  const other = fixture(t);
  const byName = realFs({ readFileSync: (file, options) => {
    if (file === other.box.markerFile) throw new Error("the marker was read again by its name");
    return readFileSync(file, options);
  } });
  const moved = await finishReset({ ...other.args, fsApi: byName });
  assert.equal(moved.moved.length, other.targets.length);
});
