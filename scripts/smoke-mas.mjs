import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { OPENCODE_STANDALONE } from "../server/drivers/acp/opencode-release.ts";

export function checkStoreLaunch(result) {
  assert.equal(result.capabilities?.host?.macAppStore, true);
  assert.equal(result.capabilities.remote, false);
  assert.equal(result.capabilities.localComputer.available, false);
  assert.equal(result.health?.static, true);
  assert.ok(Number.isSafeInteger(result.health.pid) && result.health.pid > 0);
  const { openCodeVersion, ...store } = result.macAppStore;
  assert.deepEqual(store, { container: true, updates: "store", serverOwned: true });
  assert.equal(typeof openCodeVersion, "string");
  const version = stripVTControlCharacters(openCodeVersion).trim().replace(/^(?:opencode\s+)?v?/i, "");
  assert.equal(version, OPENCODE_STANDALONE.version, "Unexpected OpenCode version in the app sandbox");
  assert.match(result.location, /^http:\/\/127\.0\.0\.1:(?:38799|48799|58799)\/$/);
}

async function launch() {
  const executable = resolve("release/mas-dev-universal/Seira Desktop.app/Contents/MacOS/Seira Desktop");
  const child = spawn(executable, [], {
    env: { ...process.env, SEIRA_SMOKE_TEST: "1", SEIRA_SMOKE_KEEP_OPEN: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const timeout = setTimeout(() => child.kill("SIGTERM"), 90_000);
  const kill = setTimeout(() => child.kill("SIGKILL"), 110_000);
  const finished = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const prefix = "[smoke] renderer-ready ";
  let ready = false;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.startsWith(prefix)) continue;
      checkStoreLaunch(JSON.parse(line.slice(prefix.length)));
      ready = true;
      break;
    }
  } finally {
    child.kill("SIGTERM");
    const { code } = await finished;
    clearTimeout(timeout);
    clearTimeout(kill);
    if (ready) assert.equal(code, 0, "Seira Desktop did not exit cleanly.");
  }
  assert.ok(ready, "The local renderer did not start.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.equal(process.platform, "darwin");
  assert.equal(process.env.GITHUB_ACTIONS, "true", "Use a clean Mac runner.");
  const container = join(homedir(), "Library/Containers/bot.seira.desktop");
  assert.ok(!existsSync(container), "The Mac already contains Seira Desktop data.");
  await launch();
  assert.ok(existsSync(container), "Missing Seira Desktop container.");
  await launch();
  console.log("Seira Desktop started and restarted with its own sandboxed server.");
}
