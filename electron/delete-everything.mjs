import fs from "node:fs";
import path from "node:path";

import { LEASE_NAME } from "./data-dir-lease.mjs";
import { HOME_PREFIX, LEGACY_APP_NAME, LEGACY_COMPANION_FOLDER, LEGACY_HOME_PREFIX, LEGACY_LEASE_FILE, LEGACY_MEET_FOLDER, LEGACY_OUTPUTS_FOLDER, LEGACY_PROFILES_FOLDER, MEET_FOLDER } from "./legacy-names.mjs";

export const FINISH_RESET_FLAG = "--seira-finish-reset";
export const RESET_MARKER_FILE = "seira-reset.json";

const MARKER_VERSION = 2;
const MARKER_MAX_AGE_MS = 10 * 60 * 1000;
const LEASE_WAIT_MS = 20_000;
const LEASE_POLL_MS = 250;
const RENAME_WAIT_MS = 15_000;
const RENAME_POLL_MS = 250;
const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const SIGN_OUT_TIMEOUT_MS = 5_000;
const KINDS = new Set(["data", "settings", "legacy-settings", "legacy-data", "companion", "meet", "environment"]);
const AFTER = new Set(["start", "quit"]);
const OWNER_FILES = ["bots.json", "groups.json", LEASE_NAME, LEGACY_LEASE_FILE];
const OUTPUT_FOLDERS = new Set(["seira", LEGACY_OUTPUTS_FOLDER.toLowerCase()]);
const DIGITS = /^\d+$/;

const fold = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
const inside = (parent, child) => fold(child).startsWith(fold(parent.endsWith(path.sep) ? parent : parent + path.sep));
const same = (a, b) => fold(a) === fold(b);
const unique = (list) => list.filter((value, index) => typeof value === "string" && list.findIndex((other) => typeof other === "string" && same(other, value)) === index);

function present(fsApi, file) {
  try {
    fsApi.lstatSync(file);
    return true;
  } catch (error) {
    return !(error?.code === "ENOENT" || error?.code === "ENOTDIR");
  }
}

function canonical(fsApi, file) {
  try {
    return (fsApi.realpathSync?.native ?? fs.realpathSync.native)(file);
  } catch {
    return null;
  }
}

function hasOwnerFile(fsApi, dir) {
  return OWNER_FILES.some((name) => {
    try {
      return fsApi.lstatSync(path.join(dir, name)).isFile();
    } catch {
      return false;
    }
  });
}

/** True when the data folder is not the default one in the home folder. */
export function customDataDir({ home, dataDir }) {
  return !same(path.resolve(dataDir), path.join(path.resolve(home), HOME_PREFIX));
}

/** The only exact paths that count as places Seira itself uses, by kind. */
function defaultPlaces({ home, appData, appName }) {
  const homeFolder = path.resolve(home);
  const inHome = (name) => path.join(homeFolder, name);
  return {
    data: [inHome(HOME_PREFIX)],
    environment: [inHome(`${HOME_PREFIX}-clean`), inHome(`${HOME_PREFIX}-profiles`)],
    settings: [path.join(path.resolve(appData), appName)],
    "legacy-settings": [path.join(path.resolve(appData), LEGACY_APP_NAME)],
    "legacy-data": [inHome(LEGACY_HOME_PREFIX), inHome(LEGACY_PROFILES_FOLDER), inHome(`${LEGACY_HOME_PREFIX}-clean`)],
    companion: [inHome(LEGACY_COMPANION_FOLDER), inHome(`${HOME_PREFIX}-companion`)],
    meet: [inHome(LEGACY_MEET_FOLDER), inHome(MEET_FOLDER)],
  };
}

/** True when the target is one of the exact places Seira itself uses. */
export function isDefaultTarget(target, options) {
  return Boolean(target && (defaultPlaces(options)[target.kind] ?? []).some((place) => same(place, target.path)));
}

function context({ home, appData, appName, protect = [], fsApi = fs, owner = true }) {
  const homeFolder = path.resolve(home);
  const dataRoot = path.resolve(appData);
  return {
    fsApi, appName, owner, home, appData,
    homes: unique([homeFolder, canonical(fsApi, homeFolder)]),
    dataRoots: unique([dataRoot, canonical(fsApi, dataRoot)]),
    protect: unique(protect.filter((entry) => typeof entry === "string" && entry).flatMap((entry) => [path.resolve(entry), canonical(fsApi, entry)])),
  };
}

/** True when the folder is somewhere that the reset must never move, whatever its kind. */
function structureRefused(folder, ctx) {
  if (!path.isAbsolute(folder) || path.resolve(folder) !== folder) return true;
  if (path.parse(folder).root === folder) return true;
  for (const root of [...ctx.homes, ...ctx.dataRoots, ...ctx.protect]) if (same(folder, root) || inside(folder, root)) return true;
  const name = path.basename(folder).toLowerCase();
  if (name === "documents" || name.endsWith("-work")) return true;
  return path.basename(path.dirname(folder)).toLowerCase() === "documents" && OUTPUT_FOLDERS.has(name);
}

/** Why a target may not be moved: "structure" (where it is), "kind" (what it claims to be), "owner" (no Seira file in it), or null. */
export function targetRefusal(target, options) {
  const ctx = options.fsApi && options.homes ? options : context(options);
  if (!target || typeof target.path !== "string" || !KINDS.has(target.kind)) return "kind";
  if (structureRefused(target.path, ctx)) return "structure";
  if (!target.link) {
    const real = typeof target.canonical === "string" ? target.canonical : canonical(ctx.fsApi, target.path);
    if (real !== null && structureRefused(real, ctx)) return "structure";
  }
  if (isDefaultTarget(target, ctx)) return null;
  if (target.kind !== "data" && target.kind !== "environment") return "kind";
  return !ctx.owner || hasOwnerFile(ctx.fsApi, target.path) ? null : "owner";
}

/** Every rule a folder must pass before the reset moves it. */
export const targetAllowed = (target, options) => targetRefusal(target, options) === null;

function describeTarget(fsApi, folder, kind) {
  let stat;
  try {
    stat = fsApi.lstatSync(folder, { bigint: true });
  } catch {
    return null;
  }
  const link = stat.isSymbolicLink();
  const real = link ? null : canonical(fsApi, folder);
  if (!link && real === null) return null;
  return { path: folder, kind, link, canonical: real, dev: String(stat.dev), ino: String(stat.ino) };
}

const overlaps = (a, b) => same(a.canonical, b.canonical) || inside(a.canonical, b.canonical) || inside(b.canonical, a.canonical);

/** The folders that exist and pass the guard, in the order they are moved, and the other-place folders that Seira cannot show are its own. */
export function resetTargets({ home, appData, userData, appName, dataDir, environments = [], protect = [], fsApi = fs }) {
  const ctx = context({ home, appData, appName, protect, fsApi });
  const homeFolder = path.resolve(home);
  const data = path.resolve(dataDir);
  const seen = [];
  const listed = [];
  const unverified = [];
  const add = (folder, kind) => {
    if (typeof folder !== "string" || !path.isAbsolute(folder)) return;
    const resolved = path.resolve(folder);
    if (seen.some((entry) => same(entry, resolved)) || !present(fsApi, resolved)) return;
    seen.push(resolved);
    const target = describeTarget(fsApi, resolved, kind);
    if (!target) return;
    if (targetAllowed(target, ctx)) listed.push(target);
    else if ((kind === "data" || kind === "environment") && !isDefaultTarget(target, ctx)) unverified.push(resolved);
  };
  add(data, "data");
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
  const targets = listed.filter((target, index) => target.link || !listed.some((other, at) => at !== index && !other.link && (same(other.canonical, target.canonical) ? at < index : inside(other.canonical, target.canonical))));
  return { targets, unverified };
}

export function writeResetMarker(file, { targets, after, now = Date.now(), fsApi = fs }) {
  fsApi.mkdirSync(path.dirname(file), { recursive: true });
  const pending = `${file}.${process.pid}.tmp`;
  fsApi.writeFileSync(pending, `${JSON.stringify({ version: MARKER_VERSION, createdAt: now, after, targets })}\n`, { mode: 0o600 });
  fsApi.renameSync(pending, file);
}

function markerTarget(target) {
  if (!target || typeof target !== "object" || typeof target.path !== "string" || typeof target.link !== "boolean") return null;
  if (!DIGITS.test(target.dev ?? "") || !DIGITS.test(target.ino ?? "")) return null;
  if (!target.link && (typeof target.canonical !== "string" || !path.isAbsolute(target.canonical))) return null;
  return { path: target.path, kind: target.kind, link: target.link, canonical: target.link ? null : target.canonical, dev: target.dev, ino: target.ino };
}

/**
 * The marker's content, or null when the file is absent, unreadable, old, from another version, or names a folder that
 * fails the guard or overlaps another folder. Ownership is checked again, on the live folder, just before each move.
 */
export function readResetMarker(file, { now = Date.now(), home, appData, appName, protect = [], fsApi = fs }) {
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
  const targets = marker.targets.map((target) => ({ ...markerTarget(target), kind: target?.kind }));
  if (targets.some((target) => target.path === undefined)) return null;
  const ctx = context({ home, appData, appName, protect, fsApi, owner: false });
  if (!targets.every((target) => targetAllowed(target, ctx))) return null;
  const folders = targets.filter((target) => !target.link);
  if (folders.some((target, index) => folders.some((other, at) => at !== index && overlaps(target, other)))) return null;
  return { targets, after: marker.after };
}

function withTimeout(task, ms) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); });
  return Promise.race([Promise.resolve().then(task), limit]).finally(() => clearTimeout(timer));
}

/**
 * The running app's part. Nothing changes until the person has confirmed every dialog. Sign-outs are best effort.
 * `move` lists the full path of each folder in another place that the reset moves, `leave` each one it leaves alone.
 */
export async function startDeleteEverything({ dialog, t, move = [], leave = [], signOut = [], openAtLoginOff, writeMarker, relaunch, quit, log = () => {}, timeoutMs = SIGN_OUT_TIMEOUT_MS }) {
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
  if (move.length > 0 || leave.length > 0) {
    const paragraphs = [];
    if (move.length > 0) paragraphs.push(t("native.dialog.deleteEverythingOther.move", { paths: move.join("\n") }));
    if (leave.length > 0) paragraphs.push(t("native.dialog.deleteEverythingOther.leave", { paths: leave.join("\n") }));
    const second = await dialog.showMessageBox({
      type: "warning",
      buttons: [t("native.dialog.deleteEverythingOther.button"), t("native.common.cancel")],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      message: t("native.dialog.deleteEverythingOther.title"),
      detail: paragraphs.join("\n\n"),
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

/** Checks one marker target against the live disk just before it is moved. Returns a failure code, "gone", or null when it may go. */
function recheck(target, ctx) {
  let stat;
  try {
    stat = ctx.fsApi.lstatSync(target.path, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return "gone";
    return error?.code ?? "ERROR";
  }
  if (String(stat.dev) !== target.dev || String(stat.ino) !== target.ino) return "CHANGED";
  if (target.link) return stat.isSymbolicLink() ? null : "CHANGED";
  if (stat.isSymbolicLink() || !stat.isDirectory()) return "CHANGED";
  const live = canonical(ctx.fsApi, target.path);
  if (live === null || !same(live, target.canonical)) return "CHANGED";
  const refusal = targetRefusal({ ...target, canonical: live }, ctx);
  if (refusal === null) return null;
  return refusal === "owner" ? "NOT_OWNED" : "CHANGED";
}

/**
 * The new process's part. Returns null, and changes nothing, unless the flag is there and the marker is valid and fresh.
 * The marker is deleted first, so two processes never both act on it.
 */
export async function finishReset({ argv, markerFile, home, appData, appName, protect = [], fsApi = fs, leaseHeld = () => false, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now, log = () => {} }) {
  if (!argv.includes(FINISH_RESET_FLAG)) return null;
  const marker = readResetMarker(markerFile, { now: now(), home, appData, appName, protect, fsApi });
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

  const ctx = context({ home, appData, appName, protect, fsApi });
  const stamp = now().toString(36);
  const renameDeadline = now() + RENAME_WAIT_MS;
  for (const target of marker.targets) {
    const verdict = recheck(target, ctx);
    if (verdict === "gone") continue;
    if (verdict !== null) {
      outcome.failed.push({ path: target.path, code: verdict });
      log(`reset: a folder was left alone (${verdict})`);
      continue;
    }
    try {
      if (target.link) {
        removeLink(fsApi, target.path);
        outcome.unlinked.push(target.path);
      } else {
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
      }
    } catch (error) {
      outcome.failed.push({ path: target.path, code: error?.code ?? "ERROR" });
      log(`reset: could not move a folder (${error?.code ?? error?.message})`);
    }
  }
  return outcome;
}

/** Moves each folder that finishReset set aside to the system Trash. A folder that the Trash refuses stays under its new name. */
export async function trashMoved(outcome, { trashItem, log = () => {} }) {
  const result = { trashed: [], keptAside: [] };
  for (const { path: original, aside: folder } of outcome?.moved ?? []) {
    try {
      await trashItem(folder);
      result.trashed.push(folder);
    } catch (error) {
      result.keptAside.push({ path: original, aside: folder });
      log(`reset: the Trash refused a folder (${error?.message ?? error}); it stays where it is`);
    }
  }
  return result;
}

/** True when the lease check cannot say that a data folder is free: a failed check counts as held. */
export function leaseHeldBy(describe) {
  return (dir) => {
    try {
      const { state } = describe(dir);
      return state !== "none" && state !== "dead";
    } catch {
      return true;
    }
  };
}

/** Puts the folders that this start set aside into the Trash, then tells the person about everything that is still on this computer. */
export async function completeReset({ outcome, trashItem, dialog, t, log = () => {} }) {
  const trash = await trashMoved(outcome, { trashItem, log });
  const status = {
    after: outcome.after,
    trashed: trash.trashed,
    keptAside: trash.keptAside,
    notMoved: outcome.failed.map((entry) => entry.path),
    reason: outcome.reason ?? null,
  };
  log(`reset: trashed ${status.trashed.length}, not moved ${status.notMoved.length}, kept aside ${status.keptAside.length}${status.reason ? `, ${status.reason}` : ""}`);
  const paragraphs = [];
  if (status.reason) paragraphs.push(t("native.dialog.deleteEverythingFailed.running"));
  if (status.notMoved.length > 0) paragraphs.push(t("native.dialog.deleteEverythingFailed.notMoved", { paths: status.notMoved.join("\n") }));
  if (status.keptAside.length > 0) paragraphs.push(t("native.dialog.deleteEverythingFailed.notTrashed", { paths: status.keptAside.map((entry) => entry.aside).join("\n") }));
  if (paragraphs.length > 0) {
    await dialog.showMessageBox({
      type: "warning",
      buttons: [t("native.common.ok")],
      defaultId: 0,
      noLink: true,
      message: t("native.dialog.deleteEverythingFailed.title"),
      detail: paragraphs.join("\n\n"),
    });
  }
  return status;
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
      const options = { home, appData, appName: app.getName() };
      const { targets, unverified } = resetTargets({ ...options, userData: app.getPath("userData"), dataDir: path.resolve(dataDir()), environments: environments(), protect: [app.getAppPath(), path.dirname(process.execPath)] });
      result = await startDeleteEverything({
        dialog, t, signOut, openAtLoginOff, log,
        move: targets.filter((target) => !isDefaultTarget(target, options)).map((target) => target.path),
        leave: unverified,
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

/** Once the app is ready: puts the folders that this start set aside into the Trash, and says so when something is left. */
export function settleReset({ trashItem, dialog, t, log = () => {} }) {
  const outcome = lastOutcome;
  if (!outcome) return;
  void completeReset({ outcome, trashItem, dialog, t, log }).catch((error) => log(`reset: ${error?.message ?? error}`));
}
