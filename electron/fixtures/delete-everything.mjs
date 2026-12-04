import fs, { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { RESET_MARKER_FILE, createResetToken, finishResetArg, resetTargets, writeResetMarker } from "../delete-everything.mjs";
import { LEGACY_APP_NAME, LEGACY_COMPANION_FOLDER, LEGACY_HOME_PREFIX, LEGACY_MEET_FOLDER } from "../legacy-names.mjs";

export const APP = "Seira";
export const TOKEN = createResetToken();

export function sandbox(t, prefix = "seira-reset-") {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const appData = path.join(home, ".config");
  mkdirSync(appData, { recursive: true });
  chmodSync(home, 0o755);
  chmodSync(appData, 0o755);
  return { root, home, appData, markerFile: path.join(appData, RESET_MARKER_FILE), options: { home, appData, appName: APP } };
}

export function entry(file, kind, patch = {}) {
  const stat = lstatSync(file, { bigint: true });
  const link = stat.isSymbolicLink();
  return { path: file, kind, link, canonical: link ? null : realpathSync.native(file), dev: String(stat.dev), ino: String(stat.ino), ...patch };
}

export function folder(dir, files = { "keep.txt": "x" }) {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  return dir;
}

export function everything(box) {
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

export const resetOf = (box, extra = {}) => resetTargets({ ...box.options, userData: path.join(box.appData, APP), dataDir: path.join(box.home, ".seira"), ...extra });
export const targetsOf = (box, extra = {}) => resetOf(box, extra).targets;
export const mark = (box, targets, { after = "start", now = 1_000_000, tokenHash = TOKEN.tokenHash } = {}) => writeResetMarker(box.markerFile, { targets, after, now, tokenHash });
export const realFs = (overrides) => ({ ...fs, ...overrides });
export const busy = (code = "EBUSY") => Object.assign(new Error("busy"), { code });
export const statWith = (stat, patch) => ({ dev: stat.dev, ino: stat.ino, isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink(), isFile: () => stat.isFile(), ...patch });

function clock(start = 1_000_000) {
  const state = { at: start, slept: [] };
  return { state, now: () => state.at, sleep: async (ms) => { state.slept.push(ms); state.at += ms; } };
}

export function finishArgs(box, extra = {}) {
  const time = clock();
  return { argv: ["app", finishResetArg(TOKEN.token)], packaged: true, markerFile: box.markerFile, ...box.options, now: time.now, sleep: time.sleep, ...extra, time };
}

export function fixture(t, prefix) {
  const box = sandbox(t, prefix);
  everything(box);
  const { time, ...args } = finishArgs(box);
  const targets = targetsOf(box);
  mark(box, targets, { now: time.now() });
  return { box, time, args, targets };
}
