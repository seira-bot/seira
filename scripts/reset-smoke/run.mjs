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

function trashNames() {
  try {
    if (process.platform === "linux") return fs.readdirSync(path.join(env.XDG_DATA_HOME, "Trash", "files"));
    if (process.platform === "darwin") return fs.readdirSync(path.join(home, ".Trash"));
    const listing = spawnSync("powershell", ["-NoProfile", "-Command", "(New-Object -ComObject Shell.Application).NameSpace(10).Items() | ForEach-Object { $_.Name }"], { encoding: "utf8", timeout: 30_000 });
    if (listing.status !== 0) throw new Error(listing.stderr || "powershell failed");
    return listing.stdout.split(/\r?\n/).filter(Boolean);
  } catch (error) {
    console.warn(`reset-smoke: warning: the Trash cannot be read (${error?.message})`);
    return null;
  }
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

const names = trashNames();
if (names) {
  for (const entry of info.targets) {
    const base = path.basename(entry.path).replace(/^\./, "");
    const hit = names.some((name) => name.includes(base));
    console.log(`reset-smoke: ${path.basename(entry.path)} -> ${hit ? "in the Trash" : "deleted"}`);
  }
}
fs.rmSync(scratch, { recursive: true, force: true });
