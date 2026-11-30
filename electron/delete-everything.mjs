// "Delete everything on this computer" runs in two processes. The running app asks, signs out and writes a marker, then
// restarts with FINISH_RESET_FLAG. The new process moves the folders aside before the settings folder is chosen and before
// a server starts: Chromium holds its settings folder while the app runs, and Windows locks files in it.
import fs from "node:fs";
import path from "node:path";

import { HOME_PREFIX, LEGACY_APP_NAME, LEGACY_COMPANION_FOLDER, LEGACY_HOME_PREFIX, LEGACY_MEET_FOLDER, LEGACY_OUTPUTS_FOLDER, LEGACY_PROFILES_FOLDER, MEET_FOLDER } from "./legacy-names.mjs";

export const FINISH_RESET_FLAG = "--seira-finish-reset";
export const RESET_MARKER_FILE = "seira-reset.json";

const MARKER_VERSION = 1;
const MARKER_MAX_AGE_MS = 10 * 60 * 1000;
const LEASE_WAIT_MS = 20_000;
const LEASE_POLL_MS = 250;
const RENAME_WAIT_MS = 15_000;
const RENAME_POLL_MS = 250;
const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const SIGN_OUT_TIMEOUT_MS = 5_000;
const KINDS = new Set(["data", "settings", "legacy-settings", "legacy-data", "companion", "meet", "environment"]);
const HOME_KINDS = new Set(["legacy-data", "companion", "meet"]);
const AFTER = new Set(["start", "quit"]);
const NAME_PREFIXES = [HOME_PREFIX, LEGACY_HOME_PREFIX, LEGACY_MEET_FOLDER];
const DATA_FILES = ["config.json", "bots.json", "groups.json"];
const OUTPUT_FOLDERS = new Set(["seira", LEGACY_OUTPUTS_FOLDER.toLowerCase()]);

const fold = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
const inside = (parent, child) => fold(child).startsWith(fold(parent.endsWith(path.sep) ? parent : parent + path.sep));
const same = (a, b) => fold(a) === fold(b);

function present(fsApi, file) {
  try {
    fsApi.lstatSync(file);
    return true;
  } catch (error) {
    return !(error?.code === "ENOENT" || error?.code === "ENOTDIR");
  }
}

function hasDataFile(fsApi, dir) {
  return DATA_FILES.some((name) => present(fsApi, path.join(dir, name)));
}

/** True when the data folder is not the default one in the home folder. */
export function customDataDir({ home, dataDir }) {
  return !same(path.resolve(dataDir), path.join(path.resolve(home), HOME_PREFIX));
}

/** Every rule a folder must pass before the reset moves it, both when it is listed and again when the marker is read. */
export function targetAllowed(target, { home, appData, appName, fsApi = fs }) {
  if (!target || typeof target.path !== "string" || !KINDS.has(target.kind)) return false;
  const folder = target.path;
  if (!path.isAbsolute(folder) || path.resolve(folder) !== folder) return false;
  const homeFolder = path.resolve(home);
  const dataRoot = path.resolve(appData);
  if (path.parse(folder).root === folder) return false;
  if (same(folder, homeFolder) || inside(folder, homeFolder)) return false;
  if (same(folder, dataRoot) || inside(folder, dataRoot)) return false;
  const name = path.basename(folder);
  if (fold(name) === "documents" || name.endsWith("-work")) return false;
  if (fold(path.basename(path.dirname(folder))) === "documents" && OUTPUT_FOLDERS.has(fold(name))) return false;
  const prefixed = NAME_PREFIXES.some((prefix) => name.startsWith(prefix));
  switch (target.kind) {
    case "settings":
    case "legacy-settings":
      return same(path.dirname(folder), dataRoot) && (name === appName || name === LEGACY_APP_NAME);
    case "data":
      return prefixed || hasDataFile(fsApi, folder);
    case "environment":
      return prefixed;
    default:
      return HOME_KINDS.has(target.kind) && same(path.dirname(folder), homeFolder) && prefixed;
  }
}

/** The folders that exist and pass the guard, in the order they are moved. */
export function resetTargets({ home, appData, userData, appName, dataDir, environments = [], fsApi = fs }) {
  const options = { home, appData, appName, fsApi };
  const homeFolder = path.resolve(home);
  const data = path.resolve(dataDir);
  const listed = [];
  const add = (folder, kind) => {
    if (typeof folder !== "string" || !path.isAbsolute(folder)) return;
    const target = { path: path.resolve(folder), kind };
    if (listed.some((entry) => same(entry.path, target.path))) return;
    if (present(fsApi, target.path) && targetAllowed(target, options)) listed.push(target);
  };
  if (!customDataDir({ home, dataDir }) || hasDataFile(fsApi, data)) add(data, "data");
  add(`${data}-clean`, "environment");
  add(`${data}-profiles`, "environment");
  add(userData, "settings");
  add(path.join(appData, appName), "settings");
  add(path.join(appData, LEGACY_APP_NAME), "legacy-settings");
  add(path.join(homeFolder, LEGACY_HOME_PREFIX), "legacy-data");
  add(path.join(homeFolder, LEGACY_PROFILES_FOLDER), "legacy-data");
  add(path.join(homeFolder, `${LEGACY_HOME_PREFIX}-clean`), "legacy-data");
  add(path.join(homeFolder, LEGACY_COMPANION_FOLDER), "companion");
  add(path.join(homeFolder, `${HOME_PREFIX}-companion`), "companion");
  add(path.join(homeFolder, LEGACY_MEET_FOLDER), "meet");
  add(path.join(homeFolder, MEET_FOLDER), "meet");
  for (const environment of environments) if (environment?.kind === "local" && typeof environment.dataDir === "string") add(environment.dataDir, "environment");
  return listed;
}

export function writeResetMarker(file, { targets, after, now = Date.now(), fsApi = fs }) {
  fsApi.mkdirSync(path.dirname(file), { recursive: true });
  const pending = `${file}.${process.pid}.tmp`;
  fsApi.writeFileSync(pending, `${JSON.stringify({ version: MARKER_VERSION, createdAt: now, after, targets })}\n`, { mode: 0o600 });
  fsApi.renameSync(pending, file);
}

/** The marker's content, or null when the file is absent, unreadable, old, from another version, or names a folder that fails the guard. */
export function readResetMarker(file, { now = Date.now(), home, appData, appName, fsApi = fs }) {
  let marker;
  try {
    marker = JSON.parse(fsApi.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!marker || typeof marker !== "object" || marker.version !== MARKER_VERSION || !AFTER.has(marker.after)) return null;
  if (!Number.isFinite(marker.createdAt)) return null;
  const age = now - marker.createdAt;
  if (age < 0 || age > MARKER_MAX_AGE_MS) return null;
  if (!Array.isArray(marker.targets) || marker.targets.length === 0) return null;
  const targets = marker.targets.map((target) => ({ path: target?.path, kind: target?.kind }));
  if (!targets.every((target) => targetAllowed(target, { home, appData, appName, fsApi }))) return null;
  return { targets, after: marker.after };
}

function withTimeout(task, ms) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); });
  return Promise.race([Promise.resolve().then(task), limit]).finally(() => clearTimeout(timer));
}

/**
 * The running app's part. Nothing changes until the person has confirmed every dialog. Sign-outs are best effort.
 * `custom` is the full path of a data folder that is not the default one, or null.
 */
export async function startDeleteEverything({ dialog, t, custom = null, signOut = [], openAtLoginOff, writeMarker, relaunch, quit, log = () => {}, timeoutMs = SIGN_OUT_TIMEOUT_MS }) {
  const first = await dialog.showMessageBox({
    type: "warning",
    buttons: [t("native.dialog.deleteEverything.restart"), t("native.dialog.deleteEverything.quit"), t("native.common.cancel")],
    defaultId: 2,
    cancelId: 2,
    noLink: true,
    message: t("native.dialog.deleteEverything.title"),
    detail: t("native.dialog.deleteEverything.detail"),
  });
  if (first.response !== 0 && first.response !== 1) return "cancelled";
  const after = first.response === 0 ? "start" : "quit";
  if (custom) {
    const second = await dialog.showMessageBox({
      type: "warning",
      buttons: [t("native.dialog.deleteEverythingFolder.button"), t("native.common.cancel")],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      message: t("native.dialog.deleteEverythingFolder.title"),
      detail: t("native.dialog.deleteEverythingFolder.detail", { path: custom }),
    });
    if (second.response !== 0) return "cancelled";
  }
  await Promise.all(signOut.map((out) => withTimeout(out, timeoutMs).catch((error) => log(`delete everything: sign-out skipped (${error?.message ?? error})`))));
  try {
    openAtLoginOff();
  } catch (error) {
    log(`delete everything: open at login stays as it is (${error?.message ?? error})`);
  }
  writeMarker({ after });
  relaunch(after);
  quit();
  return "started";
}

let lastOutcome = null;
/** What the start of this process did, for the code that runs after the app is ready. */
export const resetOutcome = () => lastOutcome;

function aside(fsApi, folder, stamp) {
  const base = `.deleted-${stamp}-${path.basename(folder).replace(/^\./, "")}`;
  for (let attempt = 0; ; attempt += 1) {
    const candidate = path.join(path.dirname(folder), attempt === 0 ? base : `${base}-${attempt}`);
    if (!present(fsApi, candidate)) return candidate;
  }
}

function removeLink(fsApi, link) {
  try {
    fsApi.unlinkSync(link);
  } catch (error) {
    // A Windows junction refuses unlink.
    if (error?.code !== "EPERM" && error?.code !== "EISDIR") throw error;
    fsApi.rmdirSync(link);
  }
}

/**
 * The new process's part. Returns null, and changes nothing, unless the flag is there and the marker is valid and fresh.
 * The marker is deleted first, so two processes never both act on it.
 */
export async function finishReset({ argv, markerFile, home, appData, appName, fsApi = fs, leaseHeld = () => false, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now, log = () => {} }) {
  if (!argv.includes(FINISH_RESET_FLAG)) return null;
  const marker = readResetMarker(markerFile, { now: now(), home, appData, appName, fsApi });
  if (!marker) {
    log("reset: the finish flag came without a valid marker; nothing is moved");
    return null;
  }
  try {
    fsApi.unlinkSync(markerFile);
  } catch {
    return null;
  }
  const outcome = { after: marker.after, moved: [], unlinked: [], failed: [] };
  lastOutcome = outcome;

  const leased = marker.targets.filter((target) => target.kind === "data" || target.kind === "environment");
  const deadline = now() + LEASE_WAIT_MS;
  while (leased.some((target) => present(fsApi, target.path) && leaseHeld(target.path))) {
    if (now() >= deadline) {
      outcome.reason = "busy";
      log("reset: an earlier server still holds a data folder; nothing is moved");
      return outcome;
    }
    await sleep(LEASE_POLL_MS);
  }

  const stamp = now().toString(36);
  const renameDeadline = now() + RENAME_WAIT_MS;
  for (const target of marker.targets) {
    let stat;
    try {
      stat = fsApi.lstatSync(target.path);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") continue;
      outcome.failed.push({ path: target.path, code: error?.code ?? "ERROR" });
      continue;
    }
    try {
      if (stat.isSymbolicLink()) {
        removeLink(fsApi, target.path);
        outcome.unlinked.push(target.path);
      } else if (stat.isDirectory()) {
        const destination = aside(fsApi, target.path, stamp);
        for (;;) {
          try {
            fsApi.renameSync(target.path, destination);
            break;
          } catch (error) {
            if (!RENAME_RETRY_CODES.has(error?.code) || now() >= renameDeadline) throw error;
            await sleep(RENAME_POLL_MS);
          }
        }
        outcome.moved.push({ path: target.path, aside: destination, kind: target.kind });
      } else {
        outcome.failed.push({ path: target.path, code: "ENOTDIR" });
      }
    } catch (error) {
      outcome.failed.push({ path: target.path, code: error?.code ?? "ERROR" });
      log(`reset: could not move a folder (${error?.code ?? error?.message})`);
    }
  }
  return outcome;
}

/** Moves each folder that finishReset set aside to the system Trash, and deletes it only when the Trash refuses. */
export async function trashMoved(outcome, { trashItem, fsApi = fs, log = () => {} }) {
  const result = { trashed: [], deleted: [], failed: [] };
  for (const { aside: folder } of outcome?.moved ?? []) {
    try {
      await trashItem(folder);
      result.trashed.push(folder);
      continue;
    } catch (error) {
      log(`reset: the Trash refused a folder (${error?.message ?? error}); deleting it`);
    }
    try {
      fsApi.rmSync(folder, { recursive: true, force: true });
      result.deleted.push(folder);
    } catch (error) {
      result.failed.push({ path: folder, code: error?.code ?? "ERROR" });
    }
  }
  return result;
}

/** True when the reset left something that the person must hear about. */
export const resetIncomplete = (outcome) => Boolean(outcome && (outcome.reason || outcome.failed.length > 0));

export function showResetFailure({ dialog, t }) {
  return dialog.showMessageBox({
    type: "warning",
    buttons: [t("native.common.ok")],
    defaultId: 0,
    noLink: true,
    message: t("native.dialog.deleteEverythingFailed.title"),
    detail: t("native.dialog.deleteEverythingFailed.detail"),
  });
}

/** The IPC channel of the row in Settings. `guard` wraps a handler so that only the main window's own page reaches it. */
export function installDeleteEverything({ ipcMain, guard, app, dialog, t, allowed, dataDir, environments, signOut, openAtLoginOff, relaunch, quit, log = () => {} }) {
  let busy = false;
  ipcMain.handle("desktop:delete-everything", guard("desktop:delete-everything", async () => {
    if (busy || !allowed()) return "cancelled";
    busy = true;
    let result = "cancelled";
    try {
      const home = app.getPath("home");
      const appData = app.getPath("appData");
      const data = path.resolve(dataDir());
      const targets = resetTargets({ home, appData, userData: app.getPath("userData"), appName: app.getName(), dataDir: data, environments: environments() });
      const custom = customDataDir({ home, dataDir: data }) ? targets.find((target) => target.kind === "data")?.path ?? null : null;
      result = await startDeleteEverything({
        dialog, t, custom, signOut, openAtLoginOff, log,
        writeMarker: ({ after }) => writeResetMarker(path.join(appData, RESET_MARKER_FILE), { targets, after }),
        relaunch: () => relaunch([...process.argv.slice(1).filter((arg) => arg !== FINISH_RESET_FLAG), FINISH_RESET_FLAG]),
        quit,
      });
    } finally {
      if (result !== "started") busy = false;
    }
    return result;
  }));
}

/** Once the app is ready: puts the folders that this start set aside into the Trash, and says so when the reset did not finish. */
export function settleReset({ trashItem, dialog, t, log = () => {} }) {
  const outcome = lastOutcome;
  if (!outcome) return;
  void trashMoved(outcome, { trashItem, log }).catch((error) => log(`reset: ${error?.message ?? error}`));
  if (resetIncomplete(outcome)) void showResetFailure({ dialog, t });
}
