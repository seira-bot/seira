// A child of the old app. It outlives its parent for a short time and holds either the data-folder lease or an open file.
import { mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [mode, dataDir, repoRoot, afterMs] = process.argv.slice(2);

const parent = process.ppid;
const parentAlive = () => {
  try {
    process.kill(parent, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

if (mode === "lease") {
  const { acquireDataDirLease } = await import(pathToFileURL(join(repoRoot, "electron", "data-dir-lease.mjs")).href);
  acquireDataDirLease(dataDir);
} else {
  mkdirSync(join(dataDir, "logs"), { recursive: true });
  writeSync(openSync(join(dataDir, "logs", "held.log"), "a"), "held\n");
}

while (parentAlive()) await new Promise((resolve) => setTimeout(resolve, 100));
await new Promise((resolve) => setTimeout(resolve, Number(afterMs)));
process.exit(0);
