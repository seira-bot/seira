// Seira downloads the WhatsApp program when a person installs it. A package that carries it would ship it to everyone.
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The archive library of electron-builder, so it always reads what electron-builder wrote. */
export function asarLibrary() {
  const builder = createRequire(createRequire(import.meta.url).resolve("electron-builder/package.json"));
  return createRequire(builder.resolve("app-builder-lib"))("@electron/asar");
}

const isHelper = (entry) => /^seira[-_]wa/i.test(entry.split(/[\\/]/).at(-1));

/** Throws when a file or folder under `folder`, or in an Electron archive there, is the WhatsApp program or its source. */
export function assertNoWhatsAppHelper(folder) {
  const entries = readdirSync(folder, { recursive: true });
  const archived = entries.filter((entry) => entry.endsWith(".asar"))
    .flatMap((archive) => asarLibrary().listPackage(join(folder, archive)).map((entry) => `${archive}${entry}`));
  const found = [...entries, ...archived].filter(isHelper);
  if (found.length) throw new Error(`The package contains the WhatsApp program, which Seira must download: ${found.slice(0, 5).join(", ")}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assertNoWhatsAppHelper(resolve(process.argv[2]));
  console.log("The package does not contain the WhatsApp program.");
}
