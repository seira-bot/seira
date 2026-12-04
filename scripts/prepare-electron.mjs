import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const loadElectron = () =>
  spawnSync(process.execPath, ["--input-type=commonjs", "-e", "require('electron')"], { stdio: "inherit" }).status ?? 1;

// The electron package downloads its runtime on the first import, and the download host can fail one request.
export async function prepareElectron({
  attempts = 3,
  delaysMs = [10_000, 20_000],
  run = loadElectron,
  sleep = delay,
  log = console.warn,
} = {}) {
  let status = 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    status = run();
    if (status === 0) return 0;
    if (attempt === attempts) break;
    const wait = delaysMs[Math.min(attempt - 1, delaysMs.length - 1)];
    log(`Electron download attempt ${attempt}/${attempts} failed; trying again in ${wait / 1000} s`);
    await sleep(wait);
  }
  log(`Electron download failed in all ${attempts} attempts`);
  return status;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exit(await prepareElectron());
}
