// Installs only Electron, at the version that pnpm-lock.yaml resolves, into a folder, and prints the path of the binary.
// Usage: node install-electron.mjs <folder>
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const folder = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!folder) {
  console.error("Usage: node install-electron.mjs <folder>");
  process.exit(2);
}

const match = /^ {2}electron@(\d+\.\d+\.\d+):/m.exec(readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8"));
if (!match) {
  console.error("install-electron: no electron version in pnpm-lock.yaml");
  process.exit(1);
}

mkdirSync(folder, { recursive: true });
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const install = spawnSync(npm, ["install", "--prefix", folder, "--no-save", "--no-package-lock", "--no-audit", "--no-fund", `electron@${match[1]}`], {
  stdio: ["ignore", process.stderr, process.stderr],
  shell: process.platform === "win32",
});
if (install.status !== 0) process.exit(install.status ?? 1);

console.log(createRequire(path.join(folder, "package.json"))("electron"));
