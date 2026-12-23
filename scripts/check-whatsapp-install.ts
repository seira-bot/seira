// Installs the WhatsApp program with the installer of Seira on this computer, starts it, and removes it again.
// `--pinned` takes the build that `release-manifest.json` pins, from its public address.
// `--built <file>` takes that file in place of the download, to check a build before it is published.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WA_WIRE_VERSION } from "../shared/whatsapp-wire.ts";
import { standalonePlatformKey } from "../server/engine-standalone.ts";
import { createWhatsAppInstaller } from "../server/whatsapp/install.ts";
import { shippedWhatsAppRelease, WHATSAPP_RELEASE_PREFIX, whatsappReleaseSchema, type WhatsAppRelease } from "../server/whatsapp/release.ts";
import { minimalChildEnv } from "../server/whatsapp/supervisor.ts";

const START_TIMEOUT_MS = 30_000;

function releaseOf(file: string, target: string): { release: WhatsAppRelease; fetchImpl: typeof fetch } {
  const bytes = readFileSync(file);
  const build = { url: `${WHATSAPP_RELEASE_PREFIX}check/seira-wa`, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
  return {
    release: whatsappReleaseSchema.parse({ format: 1, version: "0.0.0-check", builds: { [target]: build }, previous: {} }),
    fetchImpl: async () => new Response(bytes),
  };
}

/** Starts the program with an empty data folder, waits for its first line, and asks it to end. */
async function start(program: string, dataDir: string): Promise<void> {
  const child = spawn(program, [], { cwd: dataDir, env: minimalChildEnv(dataDir), stdio: ["pipe", "pipe", "inherit"], timeout: START_TIMEOUT_MS });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => { output += text; });
  child.stdin.on("error", () => {});
  child.stdin.end('{"type":"shutdown"}\n');
  const code = await new Promise<number | null>((resolve, reject) => child.once("error", reject).once("close", resolve));
  const hello = JSON.stringify({ type: "hello", version: WA_WIRE_VERSION });
  if (code !== 0 || output.trim() !== hello) throw new Error(`the program ended with ${code} and wrote ${JSON.stringify(output.slice(0, 200))}`);
}

const [mode, file, ...more] = process.argv.slice(2);
if (more.length || !(mode === "--pinned" ? file === undefined : mode === "--built" && file)) {
  console.error("Usage: node --experimental-strip-types scripts/check-whatsapp-install.ts --pinned | --built <file>");
  process.exit(2);
}
const target = standalonePlatformKey();
const source = file ? releaseOf(file, target) : { release: shippedWhatsAppRelease() };
if (source.release.version === null) console.log("No WhatsApp build is pinned, so there is nothing to install.");
else {
  const dataDir = mkdtempSync(join(tmpdir(), "seira-wa-install-"));
  try {
    const installer = createWhatsAppInstaller({ dataDir, storeEdition: false, ...source });
    await installer.install();
    const program = installer.verifiedExecutable();
    if (!program) throw new Error("the installer gave no program");
    await start(program, dataDir);
    await installer.uninstall();
    if (existsSync(program)) throw new Error("the program is still there after it was removed");
    console.log(`Installed, started and removed version ${source.release.version} on ${target}.`);
  } finally {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
