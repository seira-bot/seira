// Seira downloads the WhatsApp program when a person installs it. A package that carries it would ship it to everyone.
import { readdirSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Throws when a file or folder under `folder` is the WhatsApp program or its source. */
export function assertNoWhatsAppHelper(folder) {
  const found = readdirSync(folder, { recursive: true }).filter((entry) => /^seira[-_]wa/i.test(basename(entry)));
  if (found.length) throw new Error(`The package contains the WhatsApp program, which Seira must download: ${found.slice(0, 5).join(", ")}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assertNoWhatsAppHelper(resolve(process.argv[2]));
  console.log("The package does not contain the WhatsApp program.");
}
