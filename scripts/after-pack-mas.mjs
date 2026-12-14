import { lstat, open, readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { isMachO } from "./mac-thin.mjs";
import { checkOpenCodeInputs } from "./mas-opencode.mjs";

const forbidden = /(?:^|\/)(?:app-update\.yml|electron-updater\.cjs|opencode|cloudflared|browser-engine|android-platform-tools|cua-driver|cua-sdk|duckdb|installer|node_modules|app\.asar\.unpacked)(?:\/|$)|\.(?:map|node|dylib|exe|pkg|sh|app)$/i;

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
    if (entry.isSymbolicLink() || forbidden.test(name) || (entry.isFile() && await isMachO(file))) {
      throw new Error(`Unexpected Mac App Store resource: ${name}`);
    }
  }
}

export async function verifyMasResources(resources, extraResources) {
  await checkResources(resources, extraResources);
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
  await checkOpenCodeInputs(contents, Arch[arch]);
  if (arch === Arch.universal) await embedMasProfile(contents, packager.config.mas.provisioningProfile);
}
