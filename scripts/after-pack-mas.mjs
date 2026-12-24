import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { lstat, open, readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { isMachO } from "./mac-thin.mjs";

const forbidden = /(?:^|\/)(?:app-update\.yml|electron-updater\.cjs|opencode|cloudflared|browser-engine|android-platform-tools|cua-driver|cua-sdk|duckdb|installer|node_modules|app\.asar\.unpacked|seira-wa[^/]*)(?:\/|$)|\.(?:map|node|dylib|exe|pkg|sh|app)$/i;

export function checkArchive(paths) {
  const names = new Set(paths.map(file => file.replace(/^\//, "")));
  for (const name of names) {
    if (forbidden.test(name)) throw new Error(`Unexpected Mac App Store archive entry: ${name}`);
  }
  for (const name of ["electron/boot.mjs", "electron/main.mjs", "electron/mac-app-store.mjs", "electron/preload.cjs", "src/locales/en.json"]) {
    if (!names.has(name)) throw new Error(`Missing Mac App Store archive entry: ${name}`);
  }
}

export async function checkResources(resources, extraResources) {
  if ((await readdir(dirname(resources))).some(name => name.toLowerCase() === "helpers")) {
    throw new Error("Unexpected Mac App Store directory: Contents/Helpers");
  }
  if (!(await lstat(resources)).isDirectory() || !(await lstat(join(resources, "ai"))).isDirectory()) {
    throw new Error("Expected a Mac App Store resource directory: Resources/ai");
  }
  const entries = await readdir(join(resources, "ai"));
  if (entries.length !== 1 || entries[0] !== "opencode.mjs") {
    throw new Error("Unexpected Mac App Store resource in Resources/ai");
  }
  const worker = join(resources, "ai", "opencode.mjs");
  const info = await lstat(worker);
  if (!info.isFile() || info.size === 0 || (process.platform !== "win32" && (info.mode & 0o111))) {
    throw new Error("Expected a regular, non-executable OpenCode worker file");
  }
  const source = await readFile(worker);
  if (!isUtf8(source) || source.includes(0) || !source.includes("worker_threads")) {
    throw new Error("Expected a JavaScript OpenCode worker");
  }
  const required = [
    "app.asar", "ui/index.html", "ui/rail.html", "server/index.js", "server/desktop-entry.mjs",
    "server/model-catalog/models-dev.snapshot.json", "companion/index.js",
    ...extraResources.map(resource => resource.to).filter(file => file.startsWith("licenses/")),
  ];
  for (const name of required) {
    const info = await lstat(join(resources, name));
    if (!info.isFile() || !info.size) throw new Error(`Expected a regular nonempty file: ${name}`);
  }
  for (const tree of ["server", "companion"]) {
    const manifest = JSON.parse(await readFile(join(resources, tree, "package.json"), "utf8"));
    if (manifest.type !== "module") throw new Error(`Invalid module type in ${tree}/package.json`);
  }
  for (const entry of await readdir(resources, { withFileTypes: true, recursive: true })) {
    const file = join(entry.parentPath, entry.name);
    const name = relative(resources, file);
    if ((!entry.isFile() && !entry.isDirectory()) || forbidden.test(name) || (entry.isFile() && await isMachO(file))) {
      throw new Error(`Unexpected Mac App Store resource: ${name}`);
    }
  }
}

export async function verifyMasResources(resources, extraResources) {
  await checkResources(resources, extraResources);
  const worker = extraResources.find(resource => resource.to === "ai/opencode.mjs");
  if (!worker || !(await lstat(worker.from)).isFile()
    || !(await readFile(join(resources, worker.to))).equals(await readFile(worker.from))) {
    throw new Error("The packaged OpenCode worker does not match the build output");
  }
  execFileSync(process.execPath, ["--check", join(resources, worker.to)]);
  const builder = createRequire(import.meta.resolve("electron-builder"));
  const { listPackage } = createRequire(builder.resolve("app-builder-lib"))("@electron/asar");
  checkArchive(listPackage(join(resources, "app.asar")));
}

// @electron/osx-sign 1.3.3 keeps an embedded profile. Otherwise it copies the private source permissions into the app.
export async function embedMasProfile(contents, source) {
  if (!(await lstat(contents)).isDirectory() || !(await lstat(source)).isFile()) {
    throw new Error("Invalid Mac App Store profile path");
  }
  const bytes = await readFile(source);
  const file = await open(join(contents, "embedded.provisionprofile"), "wx", 0o600);
  try {
    await file.writeFile(bytes);
    await file.chmod(0o644);
  } finally {
    await file.close();
  }
}

export default async function afterPack({ electronPlatformName, appOutDir, packager, arch }) {
  if (electronPlatformName !== "mas") throw new Error("Seira Desktop requires the Mac App Store build of Electron.");
  const { Arch } = createRequire(import.meta.url)("electron-builder");
  const resources = packager.getResourcesDir(appOutDir);
  await verifyMasResources(resources, packager.config.extraResources);
  const contents = dirname(resources);
  if (arch === Arch.universal) await embedMasProfile(contents, packager.config.mas.provisioningProfile);
}
