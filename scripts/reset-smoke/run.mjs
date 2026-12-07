// Runs the two-process reset with a real Electron: old-app.mjs makes fake folders and restarts the app, and the restarted
// process (electron/boot.mjs) must delete them. The restarted process runs from a copy of the Electron binary with another
// name, so that it starts as a packaged app. Usage: node run.mjs <electron binary or package folder>
// On Windows and macOS it runs only in GitHub Actions, on a runner that nobody else uses. On Linux it always uses a new
// temporary home, so a real Seira install is never touched.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readWindowsAcl } from "../../electron/delete-everything-access.mjs";
import { confirmArrival } from "../../electron/delete-everything.mjs";
import { arrivalVerdict, systemTrashFolders } from "../../electron/delete-everything-trash-check.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const WAIT_MS = 90_000;
const FIXTURE_WAIT_MS = 120_000;

const inActions = process.env.GITHUB_ACTIONS === "true";
if (process.platform !== "linux" && !inActions) {
  console.error("reset-smoke: on this system the smoke runs only in GitHub Actions, because it would use the real home folder");
  process.exit(2);
}

const target = process.argv[2];
if (!target) {
  console.error("Usage: node run.mjs <electron binary or package folder>");
  process.exit(2);
}
const electron = fs.statSync(target).isDirectory() ? createRequire(path.join(path.resolve(target), "package.json"))("electron") : path.resolve(target);

const scratch = fs.mkdtempSync(path.join(inActions && process.env.RUNNER_TEMP ? process.env.RUNNER_TEMP : os.tmpdir(), "seira-reset-smoke-"));
const report = path.join(scratch, "report.json");
const logFile = path.join(scratch, "electron.log");
const env = { ...process.env, ELECTRON_ENABLE_LOGGING: "1", ELECTRON_LOG_FILE: logFile };
let home = os.homedir();
if (process.platform === "linux") {
  home = path.join(scratch, "home");
  fs.mkdirSync(home, { recursive: true });
  Object.assign(env, { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share") });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const gone = (file) => {
  try {
    fs.lstatSync(file);
    return false;
  } catch {
    return true;
  }
};

function leftovers(info) {
  const left = [];
  if (!gone(info.markerFile)) left.push(info.markerFile);
  for (const entry of info.targets) {
    const folder = entry.path;
    if (!gone(folder)) left.push(folder);
    try {
      for (const name of fs.readdirSync(path.dirname(folder))) if (name.startsWith(".deleted-")) left.push(path.join(path.dirname(folder), name));
    } catch { /* the parent is gone */ }
  }
  return [...new Set(left)];
}

/**
 * The check that the restarted app runs after each Trash call, run again here with the real readers: the folder left
 * its path, every Trash folder was skipped or read in full, and exactly one entry has the device and inode of the
 * folder. Only a macOS result whose every failed read was refused gives a warning. Returns the folders that failed.
 */
async function trashCheck(info) {
  const proof = {};
  if (process.platform === "win32") {
    const acl = await readWindowsAcl([home]);
    Object.assign(proof, { userSid: acl.user, driveFormat: acl.drive?.format });
  }
  const trashFolders = systemTrashFolders({ home, env });
  const log = (line) => console.log(`reset-smoke: ${line}`);
  const folders = info.targets.filter((entry) => !entry.link);
  const counts = { confirmed: 0, warning: 0, failed: 0 };
  const failed = [];
  for (const entry of folders) {
    const cause = await confirmArrival({ bound: entry.path, dev: entry.dev, ino: entry.ino, proof: { ...proof } }, { trashFolders, log });
    const verdict = arrivalVerdict(cause, process.platform);
    counts[verdict] += 1;
    if (verdict === "failed") failed.push(entry.path);
    console.log(`reset-smoke: ${path.basename(entry.path)} -> ${cause === null ? "in the Trash (confirmed)" : `not confirmed (${cause.code}: ${cause.detail})`}`);
  }
  console.log(`reset-smoke: Trash check: ${counts.confirmed} confirmed, ${folders.length - counts.confirmed} not confirmed`);
  if (counts.warning > 0) console.warn(`reset-smoke: warning: macOS refused every failed read of the Trash for ${counts.warning} folders, so they are not confirmed`);
  return failed;
}

// Electron 43 sets app.isPackaged to false only for an executable named electron, electron.exe or Electron.
function packagedCopy(binary) {
  const name = process.platform === "darwin" ? "Seira Smoke" : process.platform === "win32" ? "seira-smoke.exe" : "seira-smoke";
  return path.join(path.dirname(binary), name);
}

const finishExec = packagedCopy(electron);
fs.copyFileSync(electron, finishExec);
fs.chmodSync(finishExec, 0o755);
process.on("exit", () => {
  try {
    fs.rmSync(finishExec, { force: true });
  } catch (error) {
    console.warn(`reset-smoke: warning: the copy of Electron stays at ${finishExec} (${error?.code})`);
  }
});

const linuxArgs = process.platform === "linux" ? ["--no-sandbox"] : [];
const probeReport = path.join(scratch, "probe.json");
const probe = spawnSync(finishExec, [path.join(here, "packaged-probe.mjs"), `--report=${probeReport}`, ...linuxArgs], { env, stdio: "inherit", timeout: 60_000 });
let probed = null;
try {
  probed = JSON.parse(fs.readFileSync(probeReport, "utf8"));
} catch { /* the probe wrote no report */ }
if (probed?.packaged !== true) {
  console.error(`reset-smoke: the copy of Electron does not start as a packaged app (exit ${probe.status ?? probe.error?.message}, report ${JSON.stringify(probed)})`);
  process.exit(1);
}
console.log(`reset-smoke: the finish phase starts as a packaged app (${path.basename(probed.execPath)})`);

console.log(`reset-smoke: electron ${electron}`);
const old = spawn(electron, [path.join(here, "old-app.mjs"), `--report=${report}`, `--finish-exec=${finishExec}`], { env, stdio: "inherit" });
const code = await new Promise((resolve) => {
  const timer = setTimeout(() => { old.kill(); resolve("timeout"); }, FIXTURE_WAIT_MS);
  old.on("exit", (status) => { clearTimeout(timer); resolve(status); });
  old.on("error", () => { clearTimeout(timer); resolve("spawn error"); });
});
if (code !== 0) {
  console.error(`reset-smoke: the old app did not finish (${code})`);
  process.exit(1);
}

const info = JSON.parse(fs.readFileSync(report, "utf8"));
console.log(`reset-smoke: ${info.targets.length} targets: ${info.targets.map((entry) => `${entry.kind}:${path.basename(entry.path)}`).join(", ")}`);

const started = Date.now();
let left = leftovers(info);
while (left.length > 0 && Date.now() - started < WAIT_MS) {
  await sleep(500);
  left = leftovers(info);
}
if (left.length > 0) {
  console.error(`reset-smoke: after ${WAIT_MS / 1000} s these paths are still here:`);
  for (const file of left) console.error(`  ${file}`);
  if (fs.existsSync(logFile)) console.error(`reset-smoke: log of the restarted app:\n${fs.readFileSync(logFile, "utf8")}`);
  else console.error("reset-smoke: the restarted app left no log");
  process.exit(1);
}
console.log(`reset-smoke: every target is gone after ${((Date.now() - started) / 1000).toFixed(1)} s`);

if (!fs.existsSync(info.keepFile)) {
  console.error(`reset-smoke: the folder that must stay was deleted: ${info.keepFile}`);
  process.exit(1);
}
console.log("reset-smoke: the folder that must stay is still there");

let unconfirmed;
try {
  unconfirmed = await trashCheck(info);
} catch (error) {
  console.error(`reset-smoke: the Trash check stopped with an error: ${error?.stack ?? error}`);
  process.exit(1);
}
if (unconfirmed.length > 0) {
  console.error("reset-smoke: the Trash check cannot confirm these folders:");
  for (const folder of unconfirmed) console.error(`  ${folder}`);
  process.exit(1);
}
fs.rmSync(scratch, { recursive: true, force: true });
